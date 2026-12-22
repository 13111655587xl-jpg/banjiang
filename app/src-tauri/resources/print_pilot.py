"""Local raster proof. Only a caller-supplied CMYK profile and plates may be used."""
import hashlib
import json
import math
import os
import stat
import sys
import tempfile
from io import BytesIO
from pathlib import Path

from PIL import Image, ImageCms, ImageMath

PPI = 300
MAX_PIXELS = 24_000_000
MAX_EDGE = 16_384
MAX_ICC = 8 * 1024 * 1024
MASKS = ("white", "spot")
REPORT = "print-report.json"
Image.MAX_IMAGE_PIXELS = MAX_PIXELS


class ProofError(Exception):
    pass


def require(ok, message):
    if not ok:
        raise ProofError(message)


def read_file(path, limit, hashes):
    # Restrict even optional inputs to regular files inside the isolated job.
    require(path.is_file() and not path.is_symlink(), f"{path.name} 缺失或不是常规文件")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as f:
        meta = os.fstat(fd)
        require(stat.S_ISREG(meta.st_mode) and 0 < meta.st_size <= limit, f"{path.name} 文件为空或过大")
        data = f.read(limit + 1)
        require(len(data) == meta.st_size, f"{path.name} 读取时发生变化")
    hashes[path.name] = hashlib.sha256(data).hexdigest()
    return data


def unique_keys(items):
    result = dict(items)
    require(len(result) == len(items), "印前参数存在重复字段")
    return result


def check_size(size):
    w, h = size
    require(0 < min(w, h) and max(w, h) <= MAX_EDGE and w * h <= MAX_PIXELS,
            "原稿和含出血输出均须在 2400 万像素及单边 16384 像素内")


def geometry(data):
    request = json.loads(data.decode("utf-8"), object_pairs_hook=unique_keys)
    require(isinstance(request, dict) and set(request) == {"widthMm", "heightMm", "bleedMm", "ppi"},
            "需要明确的成品尺寸、单边出血和目标 PPI")
    require(all(type(value) in (int, float) and math.isfinite(value) for value in request.values()),
            "印前参数必须是有限数值")
    mm = (request["widthMm"], request["heightMm"])
    bleed = request["bleedMm"]
    require(request["ppi"] == PPI and 1 <= min(mm) <= max(mm) <= 2000 and 0 <= bleed <= 20,
            "成品尺寸须在 1–2000 mm，出血须在 0–20 mm，目标须为 300 PPI")
    trim = tuple(math.floor(v * PPI / 25.4 + 0.5) for v in mm)
    border = math.ceil(bleed * PPI / 25.4)
    output = tuple(v + 2 * border for v in trim)
    check_size(output)
    return mm, trim, bleed, border, output


def load_png(data, mask=False):
    require(data[:16] == b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR" and len(data) >= 33,
            "仅支持 PNG")
    size = tuple(int.from_bytes(data[n:n + 4], "big") for n in (16, 20))
    check_size(size)
    require(data[24] == 8 and data[25] in ((0,) if mask else (2, 6)),
            "白墨和专色须为 8 位灰度 PNG" if mask else "成稿须为 8 位 RGB 或 RGBA PNG")
    with Image.open(BytesIO(data), formats=["PNG"]) as test:
        test.verify()
    with Image.open(BytesIO(data), formats=["PNG"]) as img:
        require(not img.is_animated and img.n_frames == 1, "不支持动画或多帧 PNG")
        img.load()
        require("transparency" not in img.info and img.getexif().get(274, 1) == 1,
                "PNG 不应带透明色键或方向变换")
        if mask:
            return img.copy()
        if img.mode == "RGBA":
            require(img.getchannel("A").getextrema() == (255, 255), "成稿必须先拼合为完全不透明的图像")
        return img.convert("RGB")


def open_profile(data, destination):
    require(132 <= len(data) <= MAX_ICC and data[36:40] == b"acsp"
            and int.from_bytes(data[:4], "big") == len(data), "ICC 文件头或长度异常")
    profile = ImageCms.getOpenProfile(BytesIO(data))
    if destination:
        require(profile.profile.xcolor_space == "CMYK" and profile.profile.device_class == "prtr",
                "请选择印厂提供的 CMYK 输出 ICC")
    else:
        require(profile.profile.xcolor_space == "RGB ", "输入 PNG 内嵌 ICC 必须为 RGB")
    return profile


def extend(im, trim, border):
    """Uniformly align all plates to the trim rectangle. Bleed is an edge simulation."""
    if im.size != trim:
        im = im.resize(trim, Image.Resampling.BILINEAR if im.mode == "L" else Image.Resampling.LANCZOS)
    if border == 0:
        return im
    w, h = trim
    out = Image.new(im.mode, (w + border * 2, h + border * 2))
    out.paste(im, (border, border))
    for x, dst in ((0, 0), (w - 1, border + w)):
        edge = im.crop((x, 0, x + 1, h))
        out.paste(edge.resize((border, h), Image.Resampling.NEAREST), (dst, border))
    for y, dst in ((border, 0), (border + h - 1, border + h)):
        edge = out.crop((0, y, out.width, y + 1))
        out.paste(edge.resize((out.width, border), Image.Resampling.NEAREST), (0, dst))
    return out


def ink_stats(proof):
    # Measure actual per-pixel CMYK sum. Adding four independent maxima overstates TAC.
    peak = 0
    totals = dict.fromkeys("CMYK", 0)
    for y in range(0, proof.height, 128):
        strip = proof.crop((0, y, proof.width, min(proof.height, y + 128)))
        channels = dict(zip("CMYK", strip.split()))
        total = ImageMath.lambda_eval(lambda p: p["C"] + p["M"] + p["Y"] + p["K"], **channels)
        peak = max(peak, total.getextrema()[1])
        for name, plane in channels.items():
            totals[name] += sum(v * n for v, n in enumerate(plane.histogram()))
    factor = 100 / (255 * proof.width * proof.height)
    return round(peak * 100 / 255, 3), {k: round(v * factor, 3) for k, v in totals.items()}


def write_proof(folder, name, image, profile, report):
    path = folder / name
    image.info.clear()
    image.save(path, format="TIFF", compression="tiff_lzw", dpi=(PPI, PPI), icc_profile=profile)
    with Image.open(path, formats=["TIFF"]) as check:
        check.load()
        require(check.size == image.size and check.mode == image.mode and check.info.get("dpi") == (PPI, PPI)
                and check.info.get("icc_profile") == profile, "TIFF 回读校验失败")
    with path.open("rb") as f:
        report["outputs"][name] = hashlib.file_digest(f, "sha256").hexdigest()


def build(job, stage):
    inputs = {}
    mm, trim, bleed, border, output = geometry(read_file(job / "request.json", 4096, inputs))
    icc = read_file(job / "profile.icc", MAX_ICC, inputs)
    printer = open_profile(icc, True)
    rgb = load_png(read_file(job / "input.png", 64 << 20, inputs))
    native = rgb.size
    density = [n * 25.4 / m for n, m in zip(native, mm)]
    require(abs(density[0] / density[1] - 1) <= 0.0100000001,
            "图像与成品比例偏差超过 1%，请先调整画布")
    embedded = rgb.info.get("icc_profile")
    source = open_profile(embedded, False) if embedded is not None else ImageCms.createProfile("sRGB")
    flags = ["UNVERIFIED_DIELINE", "PRINTER_APPROVAL_REQUIRED", "INK_LIMIT_UNSPECIFIED",
             "ARTIFICIAL_EDGE_BLEED" if border else "NO_BLEED"]
    # A physical trim rarely maps to an integer number of dots. Compare against
    # the actual target grid, keeping the unrounded density in the report.
    if any(actual < target for actual, target in zip(native, trim)):
        flags.append("SOURCE_UNDER_300_PPI")
    if native != trim:
        flags.append("RESAMPLED")
    report = {
        "schema": "banjiang-print-proof.v1", "status": "NOT_PRODUCTION_APPROVED",
        "productionApproved": False, "trimMm": mm, "nativePx": native,
        "nativePpi": [round(v, 4) for v in density], "targetPpi": PPI,
        "trimPx": trim, "bleedMm": bleed, "bleedPx": border,
        "bleedMethod": "edge-replication" if border else "none", "outputPx": output,
        "sourceColor": "embedded RGB ICC" if embedded is not None else "assumed sRGB",
        "intent": "relative colorimetric + black point compensation",
        "maskConvention": "8-bit grayscale; 255 = ink, 0 = no ink",
        "plates": {}, "inputs": inputs, "outputs": {}, "flags": flags,
    }
    rgb = extend(rgb, trim, border)
    proof = ImageCms.profileToProfile(rgb, source, printer, outputMode="CMYK",
                                      renderingIntent=ImageCms.Intent.RELATIVE_COLORIMETRIC,
                                      flags=ImageCms.Flags.BLACKPOINTCOMPENSATION)
    del rgb
    report["peakTacPct"], report["meanInkPct"] = ink_stats(proof)
    write_proof(stage, "proof-cmyk.tif", proof, icc, report)
    del proof
    for plate in MASKS:
        path = job / f"{plate}.png"
        if not os.path.lexists(path):
            continue
        mask = load_png(read_file(path, 32 << 20, inputs), mask=True)
        require(mask.size == native, "白墨和专色蒙版须与原图像素尺寸一致")
        require(mask.getextrema()[1] > 0, "白墨或专色蒙版为空，请检查白色着墨区域")
        mask = extend(mask, trim, border)
        coverage = sum(v * n for v, n in enumerate(mask.histogram())) / (255 * mask.width * mask.height)
        report["plates"][plate] = {"meanInkPct": round(coverage * 100, 3)}
        write_proof(stage, f"proof-{plate}.tif", mask, None, report)
    if report["plates"]:
        flags.extend(["SUPPLEMENTAL_PLATES_ONLY", "KNOCKOUT_OVERPRINT_TRAPPING_UNVERIFIED"])
    (stage / REPORT).write_text(json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8")
    return [*report["outputs"], REPORT]


def main(job):
    require(job.is_dir() and not job.is_symlink(), "印前任务目录无效")
    for name in [REPORT, "proof-cmyk.tif", "proof-white.tif", "proof-spot.tif"]:
        require(not os.path.lexists(job / name), "任务已有输出，请使用新目录")
    with tempfile.TemporaryDirectory(dir=job, prefix=".proof-") as temp:
        stage = Path(temp)
        outputs = build(job, stage)
        linked = []
        try:
            # Hard-link within the same job, never replace existing files. Report is the commit marker.
            for name in outputs:
                os.link(stage / name, job / name)
                linked.append(name)
        except OSError:
            for name in linked:
                (job / name).unlink(missing_ok=True)
            raise


if __name__ == "__main__":
    try:
        require(len(sys.argv) == 2, "印前任务参数无效")
        main(Path(sys.argv[1]))
    except ProofError as exc:
        sys.exit(str(exc))
    except Exception:
        sys.exit("印前校样生成失败，请检查 PNG、ICC、参数和可用磁盘空间")
