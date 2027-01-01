"""One Vertex streamGenerateContent operation for the desktop studio."""
import json
import os
import re
import sys
import time
import warnings
from importlib import import_module
from io import BytesIO
from pathlib import Path

from google import genai
from google.auth.exceptions import GoogleAuthError
from google.genai import errors, types
from PIL import Image, ImageOps


class WorkerError(Exception):
    pass


transport_modules = []
for module in ("httpx", "httpx2"):
    try:
        transport_modules.append(import_module(module))
    except ImportError:
        pass
connect_errors = tuple(kind for module in transport_modules for kind in (module.ConnectError, module.ConnectTimeout))
transport_errors = tuple(module.TransportError for module in transport_modules)

Image.MAX_IMAGE_PIXELS = 32_000_000
warnings.simplefilter("error", Image.DecompressionBombWarning)


def reference_part(path):
    with Image.open(path) as opened:
        source = ImageOps.exif_transpose(opened)
        size = source.size
        rgb = Image.new("RGB", size, "white")
        rgba = source.convert("RGBA")
        rgb.paste(rgba, mask=rgba.getchannel("A"))
        rgb.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
        output = BytesIO()
        rgb.save(output, format="JPEG", quality=92)
    return types.Part.from_bytes(data=output.getvalue(), mime_type="image/jpeg"), size


def rejection(reason):
    # Never echo finish_message, block_reason_message or unrecognised server values.
    known = {r.value for enum in (types.FinishReason, types.BlockedReason) for r in enum}
    code = getattr(reason, "value", reason)
    if code not in known:
        code = "UNKNOWN"
    advice = {
        "MAX_TOKENS": "达到输出上限，请精简要求或减少图层",
        "NO_IMAGE": "没有返回图片，请检查任务类型和模型",
        "RECITATION": "内容重复受限，请检查参考材料",
        "IMAGE_RECITATION": "图像重复受限，请检查参考材料",
        "SPII": "涉及敏感个人信息，请检查输入",
    }.get(code)
    if code in {"SAFETY", "IMAGE_SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT",
                "IMAGE_PROHIBITED_CONTENT", "MODEL_ARMOR", "JAILBREAK"}:
        advice = "触发安全限制，请检查参考图和描述"
    return WorkerError(f"Vertex 未完成请求（{code}），{advice or '请检查内容或模型限制'}")


def stream_once(responses):
    started = False
    try:
        for chunk in responses:
            started = True
            yield chunk
    except (errors.APIError, *transport_errors):
        if not started:
            raise
        raise WorkerError("Vertex 已开始回传但中途断开，服务端任务状态未知") from None


def collect_parts(responses, receipt):
    parts = []
    complete = False
    for response in responses:
        if receipt is not None:
            for key in ("response_id", "model_version"):
                identifier = getattr(response, key, None)
                if identifier and re.fullmatch(r"[a-zA-Z0-9._=-]{1,160}", identifier):
                    receipt[key] = identifier
            if response.usage_metadata:
                receipt["usage"] = response.usage_metadata.model_dump(exclude_none=True, include={
                    "prompt_token_count", "candidates_token_count", "thoughts_token_count", "total_token_count",
                })
        if response.prompt_feedback and response.prompt_feedback.block_reason:
            raise rejection(response.prompt_feedback.block_reason)
        candidates = response.candidates or []
        if not candidates:  # A usage-only trailer is valid, but cannot complete a stream.
            continue
        if len(candidates) != 1 or candidates[0].index not in (None, 0) or complete:
            raise WorkerError("Vertex 未返回单个完整结果，请检查内容或模型限制")
        candidate = candidates[0]
        if candidate.finish_reason not in (None, "STOP"):
            raise rejection(candidate.finish_reason)
        complete = candidate.finish_reason == "STOP"
        if candidate.content:
            parts.extend(part for part in candidate.content.parts or [] if not part.thought)
    if not complete:
        raise WorkerError("Vertex 未返回完整结束标记，服务端任务状态未知")
    return parts


def generate(config, request, receipt=None):
    if request["kind"] == "image" and request.get("size") not in ("1K", "2K", "4K"):
        raise WorkerError("图片尺寸必须为 1K、2K 或 4K")
    contents = [request["prompt"]]
    reference_size = None
    if request.get("reference"):
        try:
            reference, reference_size = reference_part(request["reference"])
        except (OSError, ValueError, Image.DecompressionBombError, Image.DecompressionBombWarning):
            raise WorkerError("参考图无法解码或像素过大") from None
        contents.append(reference)
    if request["kind"] == "image":
        image_config = {"image_size": request["size"], "output_mime_type": "image/png"}
        if reference_size is None and request.get("aspectRatio"):
            image_config["aspect_ratio"] = request["aspectRatio"]
        options = types.GenerateContentConfig(
            response_modalities=["IMAGE", "TEXT"], automatic_continuation=False,
            image_config=types.ImageConfig(**image_config),
        )
    else:
        thinking_config = None
        if request["model"] == "gemini-4-neon":
            thinking_config = types.ThinkingConfig(thinking_level=types.ThinkingLevel.HIGH)
        options = types.GenerateContentConfig(
            response_modalities=["TEXT"], automatic_continuation=False,
            response_mime_type="application/json" if request.get("json") else None,
            thinking_config=thinking_config,
        )

    for attempt in range(2):
        if receipt is not None:
            receipt.update(attempts=attempt + 1, method="streamGenerateContent")
        try:
            with genai.Client(
                vertexai=True, project=config["project"], location=config["location"],
                http_options=types.HttpOptions(
                    # Four or more joint outputs can exceed the ordinary deadline.
                    timeout=600_000 if len(request.get("outputs", [])) >= 4 else 360_000,
                    retry_options=types.HttpRetryOptions(attempts=1),
                ),
            ) as client:
                responses = client.models.generate_content_stream(
                    model=request["model"], contents=contents, config=options,
                )
                parts = collect_parts(stream_once(responses), receipt)
            break
        except GoogleAuthError:
            raise WorkerError("Vertex 认证失败，请检查 Google ADC 凭证") from None
        except errors.APIError as exc:
            code = exc.code if isinstance(exc.code, int) else 0
            if attempt == 0 and code in (429, 503):
                time.sleep(2)
                continue
            detail = {
                400: "请检查模型参数、画幅和请求内容",
                401: "请检查 Google ADC 凭证",
                403: "请检查 Vertex IAM 权限和项目配置",
                404: "模型在当前 Vertex 项目或地区不可用",
                429: "限流或配额不足，请稍后重试",
                503: "服务暂不可用，请稍后重试",
            }.get(code, "请稍后重试")
            raise WorkerError(f"Vertex 返回 HTTP {code}，{detail}") from None
        except connect_errors:
            if attempt == 0:
                time.sleep(2)
                continue
            raise WorkerError("连接 Vertex 失败，请检查网络") from None
        except transport_errors as exc:
            # The server may already have accepted the request.
            kind = {
                "ReadTimeout": "读取超时", "ReadError": "读取中断",
                "WriteTimeout": "上传超时", "WriteError": "上传中断",
                "RemoteProtocolError": "远端连接中断", "ProxyError": "代理连接异常",
            }.get(type(exc).__name__, "连接中断或超时")
            raise WorkerError(f"Vertex {kind}，服务端任务状态未知") from None

    if request["kind"] == "text":
        answer = "".join(part.text for part in parts if part.text).strip()
        if not answer or len(answer.encode("utf-8")) > 256 * 1024:
            raise WorkerError("Gemini 规划结果为空或超过长度限制")
        return {"text": answer}

    images = [part.inline_data for part in parts if part.inline_data and part.inline_data.data]
    if len(images) != len(request["outputs"]):
        raise WorkerError(f"Nano Banana 返回 {len(images)} 张图，预期 {len(request['outputs'])} 张")
    metadata = [inspect_png(part, role) for part, role in zip(images, request["outputs"])]
    for i, part in enumerate(images):
        Path(f"{i}.png").write_bytes(part.data)
    return {"images": metadata, "referenceSize": reference_size}


def inspect_png(part, role):
    if part.mime_type != "image/png" or len(part.data) > 32 * 1024 * 1024:
        raise WorkerError("Nano Banana 返回的图像格式或大小无效")
    try:
        with Image.open(BytesIO(part.data), formats=["PNG"]) as probe:
            probe.verify()
        if not part.data.endswith(b"\x00\x00\x00\x00IEND\xaeB\x60\x82"):
            raise WorkerError("Nano Banana 返回的 PNG 结束块有误")
        with Image.open(BytesIO(part.data), formats=["PNG"]) as image:
            if getattr(image, "n_frames", 1) != 1:
                raise WorkerError("每个图层必须是单帧 PNG")
            image.load()
            width, height = image.size
            alpha = image.convert("RGBA").getchannel("A").histogram()
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError, Image.DecompressionBombWarning):
        raise WorkerError("Nano Banana 返回的 PNG 无法完整解码") from None
    total = width * height
    clear = sum(alpha[:9])
    if role == "foreground" and (clear * 100 < total * 2 or alpha[0] == total):
        raise WorkerError("前景层缺少有效主体或至少 2% 的低 alpha 像素")
    if role == "background" and alpha[255] != total:
        raise WorkerError("补全底图必须完全不透明")
    return {
        "width": width, "height": height,
        "clearPixels": clear, "semiTransparentPixels": sum(alpha[1:255]),
    }


def main():
    receipt = {}
    try:
        envelope = json.loads(Path("request.json").read_text(encoding="utf-8"))
        response = generate(envelope["config"], envelope["request"], receipt)
    except WorkerError as exc:
        response = {"error": str(exc)}
    except OSError:
        response = {"error": "Gemini 无法读写任务文件，请检查目录权限和磁盘空间"}
    except (TypeError, ValueError, AttributeError, KeyError):
        response = {"error": "Gemini 请求或响应格式异常，请检查模型配置及 SDK 版本"}
    except Exception:
        response = {"error": "Gemini worker 运行异常，请检查本机依赖，服务端任务状态未知"}
    response["receipt"] = receipt
    Path("response.json").write_text(json.dumps(response, ensure_ascii=False), encoding="utf-8")


if __name__ == "__main__":
    # Explicit Vertex project and ADC only, including when run outside Tauri.
    for key in ("GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_VERTEX_BASE_URL"):
        os.environ.pop(key, None)
    if sys.argv[1:] == ["--check"]:
        types.ThinkingConfig(thinking_level=types.ThinkingLevel.HIGH)
        types.ImageConfig(image_size="2K", output_mime_type="image/png")
        print("gemini-worker-ready")
    else:
        main()
