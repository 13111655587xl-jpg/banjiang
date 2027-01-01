"""Exercise actual SDK encoding/decoding against an in-memory Vertex response."""
import base64
import json
import os
import sys
import tempfile
import unittest
from contextlib import contextmanager
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

import httpx2
from google.oauth2.credentials import Credentials
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "app/src-tauri/resources"))
import gemini_worker as worker


def image_part(image):
    buffer = BytesIO()
    image.save(buffer, format="PNG")
    return {"inlineData": {"mimeType": "image/png", "data": base64.b64encode(buffer.getvalue()).decode()}}


def response(parts, finish="STOP"):
    return {"candidates": [{"content": {"role": "model", "parts": parts}, "finishReason": finish}]}


@contextmanager
def workdir():
    previous = Path.cwd()
    with tempfile.TemporaryDirectory() as directory:
        os.chdir(directory)
        try:
            yield Path(directory)
        finally:
            os.chdir(previous)


class GeminiWorkerTest(unittest.TestCase):
    def setup_vertex(self, payloads):
        self.requests = []
        self.timeouts = []
        replies = iter(payloads)

        def handler(request):
            self.requests.append((request.url, json.loads(request.content)))
            status, body = next(replies)
            if status == 200 and request.url.path.endswith(":streamGenerateContent"):
                chunks = body if isinstance(body, list) else [body]
                data = "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks)
                return httpx2.Response(200, content=data.encode(), headers={"content-type":"text/event-stream"})
            return httpx2.Response(status, json=body)

        original_client = worker.genai.Client

        def client(**kwargs):
            self.timeouts.append(kwargs["http_options"].timeout)
            kwargs["http_options"].client_args = {"transport": httpx2.MockTransport(handler)}
            return original_client(credentials=Credentials("synthetic-test-token"), **kwargs)

        self.enterContext(patch.dict(os.environ, {"GOOGLE_GENAI_HTTP_CLIENT": "auto"}, clear=True))
        self.enterContext(patch.object(worker.genai, "Client", side_effect=client))

    def test_reference_and_layer_alpha_round_trip(self):
        foreground = Image.new("RGBA", (80, 40))
        foreground.paste((79, 64, 45, 255), (20, 5, 60, 35))
        foreground.putpixel((1, 1), (70, 64, 45, 128))
        self.setup_vertex([(200, response([
            image_part(Image.new("RGB", (80, 40), "purple")), image_part(foreground),
        ]))])
        with workdir() as directory:
            reference = directory / "reference.png"
            Image.new("RGB", (1800, 900), "violet").save(reference)
            result = worker.generate({"project": "fixture", "location": "global"}, {
                "kind": "image", "model": "gemini-nano-banana-3", "prompt": "拆成两层",
                "size": "1K", "reference": str(reference), "aspectRatio": "2:1",
                "outputs": ["background", "foreground"],
            })
            self.assertEqual(result["referenceSize"], (1800, 900))
            self.assertEqual(result["images"][1]["clearPixels"], 1999)
            self.assertEqual(result["images"][1]["semiTransparentPixels"], 1)
            with Image.open(directory / "1.png") as written:
                self.assertEqual(written.getpixel((1, 1)), foreground.getpixel((1, 1)))
        url, body = self.requests[0]
        self.assertEqual(self.timeouts, [360_000])
        self.assertEqual(url.host, "aiplatform.googleapis.com")
        self.assertTrue(url.path.endswith("/gemini-nano-banana-3:streamGenerateContent"))
        self.assertIn("/projects/fixture/locations/global/", url.path)
        config = body["generationConfig"]
        self.assertEqual(config["responseModalities"], ["IMAGE", "TEXT"])
        self.assertNotIn("thinkingConfig", config)
        self.assertEqual(config["imageConfig"]["imageSize"], "1K")
        self.assertNotIn("aspectRatio", config["imageConfig"])
        self.assertEqual(config["imageConfig"]["imageOutputOptions"]["mimeType"], "image/png")
        reference_part = body["contents"][0]["parts"][1]["inlineData"]
        self.assertEqual(reference_part["mime_type"], "image/jpeg")
        with Image.open(BytesIO(base64.urlsafe_b64decode(reference_part["data"]))) as jpeg:
            self.assertEqual(jpeg.size, (1600, 800))

    def test_split_size_reaches_sdk_and_preserves_native_png(self):
        foreground = Image.new("RGBA", (4096, 2048))
        foreground.paste((80, 90, 100, 255), (100, 200, 800, 900))
        layer = image_part(foreground)
        background = image_part(Image.new("RGB", foreground.size, "teal"))
        self.setup_vertex([(200, response([layer])), (200, response([background, layer]))])
        for index, size in enumerate(["2K", "4K"]):
            with self.subTest(size=size), workdir() as directory:
                reference = directory / "reference.png"
                Image.new("RGB", (640, 320), "violet").save(reference)
                result = worker.generate({"project": "fixture", "location": "global"}, {
                    "kind": "image", "model": "gemini-nano-banana-3", "prompt": "高清拆层",
                    "size": size, "reference": str(reference),
                    "outputs": ["foreground"] if index == 0 else ["background", "foreground"],
                })
                config = self.requests[index][1]["generationConfig"]["imageConfig"]
                self.assertEqual(config["imageSize"], size)
                self.assertNotIn("aspectRatio", config)
                actual = result["images"][-1]
                self.assertEqual((actual["width"], actual["height"]), foreground.size)
                self.assertEqual((directory / f"{index}.png").read_bytes(),
                                 base64.b64decode(layer["inlineData"]["data"]))

    def test_invalid_image_size_never_creates_client(self):
        with patch.object(worker.genai, "Client") as client:
            with self.assertRaisesRegex(worker.WorkerError, "图片尺寸"):
                worker.generate({}, {"kind": "image", "size": "8K", "prompt": "invalid"})
            client.assert_not_called()

    def test_four_layer_joint_extends_timeout_and_still_requires_all_outputs(self):
        first = image_part(Image.new("RGB", (20, 20), "teal"))
        self.setup_vertex([(200, response([first]))])
        with workdir() as directory, self.assertRaisesRegex(worker.WorkerError, "预期 4 张"):
            try:
                worker.generate({"project": "fixture", "location": "global"}, {
                    "kind": "image", "model": "gemini-nano-banana-3", "prompt": "四层",
                    "size": "1K", "outputs": ["background"] + ["foreground"] * 3,
                })
            finally:
                self.assertEqual(list(directory.glob("*.png")), [])
                self.assertEqual(self.timeouts, [600_000])

    def test_text_json_retries_once_on_rate_limit(self):
        self.setup_vertex([
            (429, {"error": {"code": 429, "status": "RESOURCE_EXHAUSTED", "message": "fixture"}}),
            (200, [response([{"text": "ignore", "thought": True}, {"text": '{"标题":'}], None),
                   response([{"text": '"示例"}'}])]),
        ])
        with patch.object(worker.time, "sleep") as backoff:
            result = worker.generate({"project": "fixture", "location": "global"}, {
                "kind": "text", "model": "gemini-4-neon", "prompt": "返回 JSON", "json": True,
            })
        self.assertEqual(result, {"text": '{"标题":"示例"}'})
        backoff.assert_called_once_with(2)
        self.assertEqual(len(self.requests), 2)
        url, body = self.requests[1]
        self.assertTrue(url.path.endswith("/gemini-4-neon:streamGenerateContent"))
        self.assertEqual(body["generationConfig"], {
            "responseModalities": ["TEXT"],
            "responseMimeType": "application/json",
            "thinkingConfig": {"thinking_level": "HIGH"},
        })

    def test_no_publication_when_foreground_is_fake_transparency(self):
        image = image_part(Image.new("RGBA", (80, 40), (100, 50, 12, 255)))
        self.setup_vertex([(200, response([image, image]))])
        with workdir() as directory:
            with self.assertRaisesRegex(worker.WorkerError, "alpha"):
                worker.generate({"project": "fixture", "location": "global"}, {
                    "kind": "image", "model": "gemini-nano-banana-3", "prompt": "2K",
                    "size": "2K", "aspectRatio": "16:9", "outputs": ["background", "foreground"],
                })
            self.assertEqual(list(directory.glob("*.png")), [])
        _, body = self.requests[0]
        self.assertEqual(body["generationConfig"]["imageConfig"]["imageSize"], "2K")
        self.assertEqual(body["generationConfig"]["imageConfig"]["aspectRatio"], "16:9")

    def test_rejects_incomplete_and_fully_transparent_png(self):
        for color in ((0, 0, 0, 0), (255, 255, 255, 255)):
            inline = image_part(Image.new("RGBA", (40, 40), color))["inlineData"]
            data = base64.b64decode(inline["data"])
            for candidate in (data, data[:-5]):
                with self.assertRaises(worker.WorkerError):
                    worker.inspect_png(worker.types.Blob(mime_type="image/png", data=candidate), "foreground")

    def test_stream_keeps_chunk_order_and_never_publishes_unfinished_images(self):
        first = image_part(Image.new("RGB", (20, 20), "yellow"))
        second = image_part(Image.new("RGB", (20, 20), "red"))
        both = [response([first], None), response([second], None)]
        self.setup_vertex([(200, both), (200, both + [response([], "SAFETY")]),
                           (200, both + [response([]), {"usageMetadata":{"totalTokenCount":42}}])])
        args = ({"project": "fixture", "location": "global"}, {
            "kind": "image", "model": "gemini-nano-banana-3", "prompt": "双层",
            "size": "1K", "outputs": ["background", "background"]})
        with workdir() as directory:
            for reason in ("结束标记", "安全限制"):
                with self.assertRaisesRegex(worker.WorkerError, reason):
                    worker.generate(*args)
                self.assertEqual(list(directory.glob("*.png")), [])
            receipt = {}
            worker.generate(*args, receipt)
            self.assertEqual(receipt["usage"]["total_token_count"], 42)
            for index, expected in enumerate([(255, 255, 0), (255, 0, 0)]):
                with Image.open(directory / f"{index}.png") as image:
                    self.assertEqual(image.getpixel((0, 0)), expected)

    def test_interrupted_stream_is_not_replayed_after_first_chunk(self):
        def incomplete():
            yield worker.types.GenerateContentResponse()
            raise httpx2.ConnectError("private")

        with patch.object(worker.genai, "Client") as client:
            stream = client.return_value.__enter__.return_value.models.generate_content_stream
            stream.return_value = incomplete()
            with self.assertRaisesRegex(worker.WorkerError, "状态未知"):
                worker.generate({"project": "fixture", "location": "global"}, {
                    "kind": "image", "model": "gemini-nano-banana-3", "prompt": "图层",
                    "size": "1K", "outputs": ["background"],
                })
            stream.assert_called_once()

    def test_single_image_alpha_at_exact_frontend_boundaries(self):
        def image(clear, low, high):
            pixels = Image.new("RGBA", (10, 10), (1, 2, 3, high))
            pixels.paste((1, 2, 3, low), (0, 0, clear, 1))
            return image_part(pixels)

        cases = [
            ("foreground", image(2, 8, 255), True),
            ("foreground", image(1, 8, 255), False),
            ("foreground", image(2, 9, 255), False),
            ("foreground", image(0, 0, 0), False),
            ("foreground", image(1, 8, 0), True),  # makeAssemblyAsset checks any nonzero alpha
            ("background", image(0, 0, 255), True),
            ("background", image(1, 254, 255), False),
        ]
        self.setup_vertex([(200, response([part])) for _, part, _ in cases])
        for role, _, accepted in cases:
            with self.subTest(role=role), workdir() as directory:
                args = ({"project": "fixture", "location": "global"}, {
                    "kind": "image", "model": "gemini-nano-banana-3", "prompt": "单张",
                    "size": "1K", "outputs": [role],
                })
                if accepted:
                    worker.generate(*args)
                else:
                    with self.assertRaises(worker.WorkerError):
                        worker.generate(*args)
                self.assertEqual((directory / "0.png").exists(), accepted)

    def test_refusal_and_finish_diagnostics_never_include_prompt_or_server_text(self):
        blocked = {"promptFeedback": {"blockReason": "SAFETY", "blockReasonMessage": "private"}}
        self.setup_vertex([(200, blocked), (200, response([], "IMAGE_SAFETY")),
                           (200, response([], "MAX_TOKENS")),
                           (403, {"error": {"code": 403, "message": "private"}})])
        for reason in ("安全限制", "IMAGE_SAFETY", "输出上限", "IAM"):
            with self.assertRaisesRegex(worker.WorkerError, reason) as caught:
                worker.generate({"project": "fixture", "location": "global"},
                                {"kind": "text", "model": "gemini-4-neon", "prompt": "private"})
            self.assertNotIn("private", str(caught.exception))

    def test_unexpected_failure_redacts_raw_exception_and_prompt(self):
        with workdir() as directory, patch.object(worker, "generate", side_effect=ValueError("private")):
            (directory / "request.json").write_text('{"config":{},"request":{"prompt":"private"}}')
            worker.main()
            answer = (directory / "response.json").read_text()
            self.assertIn("SDK", json.loads(answer)["error"])
            self.assertNotIn("private", answer)

    def test_transport_retries_only_before_connect(self):
        args = ({"project": "fixture", "location": "global"},
                {"kind": "text", "model": "gemini-4-neon", "prompt": "private"})
        self.assertIn(httpx2, worker.transport_modules)
        for module in worker.transport_modules:
            for error, count, message in [(module.ReadTimeout, 1, "状态未知"),
                                          (module.ConnectError, 2, "检查网络")]:
                with patch.object(worker.genai, "Client", side_effect=error("private")) as client, \
                     patch.object(worker.time, "sleep"), self.assertRaisesRegex(worker.WorkerError, message):
                    try:
                        worker.generate(*args)
                    finally:
                        self.assertEqual(client.call_count, count)

    def test_receipt_whitelists_usage_without_raw_metadata(self):
        payload = response([{"text": "answer"}])
        payload.update({"usageMetadata": {"totalTokenCount": 18}, "responseId": "fixture-1",
                        "modelVersion": "model-1", "private": "private"})
        self.setup_vertex([(200, payload)])
        receipt = {}
        worker.generate({"project": "fixture", "location": "global"},
                        {"kind": "text", "model": "gemini-4-neon", "prompt": "private"}, receipt)
        self.assertEqual(receipt, {"attempts": 1, "method": "streamGenerateContent", "response_id": "fixture-1", "model_version": "model-1",
                                   "usage": {"total_token_count": 18}})


if __name__ == "__main__":
    unittest.main()
