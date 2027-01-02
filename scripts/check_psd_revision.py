"""Read-only comparison of two simple layered RGB PSDs against one copy change.

Use layer numbers only in the result. Never print file names, artwork, text,
font names or arbitrary parser errors. This does not run Photoshop or OCR.
"""
import argparse
import json
import logging
import sys
import warnings
from pathlib import Path

import numpy as np
from psd_tools.constants import BlendMode, ColorMode, Resource, Tag

from psd_local import open_local


class Unverified(Exception):
    """Only fixed diagnostic codes may be passed here."""


def read_order(filename):
    p = Path(filename)
    if not p.is_file() or p.stat().st_size > 32768:
        raise Unverified("order-size")
    data = json.loads(p.read_text(encoding="utf-8-sig"))
    if not isinstance(data, dict) or set(data) != {"layer", "before", "after"}:
        raise Unverified("order-fields")
    if any(not isinstance(s, str) or not s.strip() or len(s) > 1000 for s in data.values()):
        raise Unverified("order-text")
    if data["before"] == data["after"] or any("\n" in s or "\r" in s for s in data.values()):
        raise Unverified("one-single-line-change-required")
    return data


def validate(doc):
    if doc.color_mode != ColorMode.RGB or doc.depth != 8 or doc.channels != 3:
        raise Unverified("requires-rgb8")
    if not doc.has_preview() or not 1 <= len(doc) <= 81 or doc.width * doc.height > 12_000_000:
        raise Unverified("unsupported-canvas-or-preview")
    if len({layer.name for layer in doc}) != len(doc):
        raise Unverified("duplicate-layer-name")
    if sum(layer.width * layer.height for layer in doc) > 80_000_000:
        raise Unverified("pixel-budget")
    for layer in doc:
        if layer.kind not in ("pixel", "type") or not layer.has_pixels():
            raise Unverified("requires-pixel-or-type-layers")
        if (layer.has_mask() or layer.has_vector_mask() or layer.has_effects() or
                layer.clipping or layer.blend_mode != BlendMode.NORMAL or
                layer.opacity != 255 or layer.fill_opacity != 255):
            raise Unverified("unsupported-compositing")
        if set(layer.tagged_blocks) - {Tag.UNICODE_LAYER_NAME, Tag.TYPE_TOOL_OBJECT_SETTING, Tag.LAYER_ID}:
            raise Unverified("unexamined-layer-properties")
        if layer.kind == "type":
            if layer.engine_dict["Editor"]["Text"].value != layer.text + "\r":
                raise Unverified("inconsistent-text-records")
            if len(layer.engine_dict["StyleRun"]["RunArray"]) != 1:
                raise Unverified("mixed-type-styles")
            expected_length = len((layer.text + "\r").encode("utf-16-be")) // 2
            for key in ("StyleRun", "ParagraphRun"):
                if sum(int(n) for n in layer.engine_dict[key]["RunLengthArray"]) != expected_length:
                    raise Unverified("invalid-type-run-length")


def style(layer):
    engine = layer.engine_dict
    desc = layer.tagged_blocks.get_data(Tag.TYPE_TOOL_OBJECT_SETTING).text_data
    return (
        layer.resource_dict.tobytes(), engine["StyleRun"]["RunArray"].tobytes(),
        engine["ParagraphRun"]["RunArray"].tobytes(), layer.warp.tobytes(),
        int(engine["AntiAlias"]), bool(engine["UseFractionalGlyphWidths"]),
        desc[b"Ornt"].tobytes(), desc[b"AntA"].tobytes(), layer.text_type,
    )


def raw_pixels(layer):
    img = layer.topil(apply_icc=False)
    if img is None or img.size != layer.size:
        raise Unverified("layer-pixels-unavailable")
    return np.asarray(img.convert("RGBA"))


def paint(dst, layer, rgba):
    if not layer.visible:
        return
    x, y, right, bottom = layer.bbox
    left, top = max(x, 0), max(y, 0)
    end, last = min(dst.shape[1], right), min(dst.shape[0], bottom)
    if left >= end or top >= last:
        return
    # Match Banjiang's 8-bit source-over at each step. Row bands bound scratch space.
    for row in range(top, last, 256):
        stop = min(row + 256, last)
        src = rgba[row-y:stop-y, left-x:end-x]
        block = dst[row:stop, left:end]
        alpha = src[:, :, 3:].astype(np.uint16)
        block[:] = (src[:, :, :3] * alpha + block * (255 - alpha) + 127) // 255


def pixel_delta(a, b):
    if a.shape != b.shape:
        return {"resized": True}
    count = peak = 0
    for row in range(0, len(a), 256):
        diff = np.abs(a[row:row+256].astype(np.int16) - b[row:row+256])
        count += int(np.count_nonzero(np.any(diff, axis=2)))
        peak = max(peak, int(diff.max()))
    return {"pixels": count, "maxChannel": peak}


def small_type_edge_delta(a, b, count):
    """Classify small edge changes for review. Never convert them to a match."""
    if a.shape != b.shape or count is None or count > max(8, a.shape[0] * a.shape[1] // 200):
        return False
    for row in range(0, len(a), 256):
        old, new = a[row:row+256], b[row:row+256]
        mask = np.any(old != new, axis=2)
        if not mask.any():
            continue
        left, right = old[mask].astype(np.int32), new[mask].astype(np.int32)
        x, y = left[:, 3:], right[:, 3:]
        if np.any((x == 255) & (y == 255)) or np.any(np.abs(x - y) > 2):
            return False
        # Source-over is affine in the background. Check both endpoints.
        black = left[:, :3] * x - right[:, :3] * y
        white = black + 255 * (y - x)
        if np.any(np.abs(black) > 510) or np.any(np.abs(white) > 510):
            return False
    return True


def composite_check(doc, rendered):
    img = doc.topil(apply_icc=False)
    if img is None or img.size != doc.size:
        raise Unverified("preview-unavailable")
    return pixel_delta(rendered, np.asarray(img.convert("RGB")))["pixels"]


def compare(before, after, order):
    for doc in (before, after):
        validate(doc)
    if before.size != after.size:
        raise Unverified("canvas-size-changed")
    names = [l.name for l in before]
    if names != [l.name for l in after]:
        raise Unverified("layer-list-or-order-changed")
    if order["layer"] not in names:
        raise Unverified("target-not-found")
    target = names.index(order["layer"])
    if before[target].kind != "type" or after[target].kind != "type":
        raise Unverified("target-not-live-type")
    if any(doc[0].bbox != (0, 0, *doc.size) or not doc[0].visible for doc in (before, after)):
        raise Unverified("requires-opaque-base")
    bad, review, changes = [], [], []
    for key in (Resource.RESOLUTION_INFO, Resource.ICC_PROFILE):
        x, y = (doc.image_resources.get_data(key) for doc in (before, after))
        if key == Resource.RESOLUTION_INFO:
            if x is None or y is None:
                raise Unverified("resolution-missing")
            x, y = x.tobytes(), y.tobytes()
        if x != y:
            bad.append("resolution-or-profile")
    old, new = (np.zeros((before.height, before.width, 3), dtype=np.uint8) for _ in range(2))
    for index, (a, b) in enumerate(zip(before, after)):
        if a.kind != b.kind or a.layer_id != b.layer_id:
            raise Unverified("layer-identity-changed")
        keys = []
        if a.visible != b.visible:
            keys.append("visibility")
        if a.kind == "type":
            if a.transform != b.transform:
                keys.append("anchor-or-transform")
            if style(a) != style(b):
                keys.append("font-or-style")
            if index != target and a.text != b.text:
                keys.append("other-text")
        if a.bbox != b.bbox and index != target:
            keys.append("bounds")
        aa, bb = raw_pixels(a), raw_pixels(b)
        if index == 0 and (aa[:, :, 3].min() != 255 or bb[:, :, 3].min() != 255):
            raise Unverified("requires-opaque-base")
        paint(old, a, aa)
        paint(new, b, bb)
        delta = pixel_delta(aa, bb)
        if index == target:
            if not a.visible or not b.visible:
                keys.append("target-hidden")
            if a.text != order["before"] or b.text != order["after"]:
                keys.append("order-text")
            if delta.get("pixels") == 0:
                keys.append("unchanged-type-raster")
            if a.bbox[:2] != b.bbox[:2]:
                review.append("glyph-origin-changed")
        elif delta.get("pixels") != 0:
            # Never discard tiny raster changes. They remain visible to the reviewer.
            if a.kind == "type" and small_type_edge_delta(aa, bb, delta.get("pixels")):
                review.append("small-type-raster-delta")
            else:
                keys.append("other-raster")
        if keys or index == target or delta.get("pixels") != 0:
            changes.append({"layer": index + 1, "fields": keys, "raster": delta})
        bad.extend(keys)
    previews = [composite_check(before, old), composite_check(after, new)]
    if any(previews):
        bad.append("stale-or-different-composite")
    if np.array_equal(old, new):
        bad.append("no-visible-change")
    return {"status": "mismatch" if bad else "review" if review else "matched",
            "target": target + 1, "changes": changes, "previewDifferencePixels": previews,
            "issues": sorted(set(bad + review))}


def main():
    parser = argparse.ArgumentParser(description="核对版匠前后两份 PSD 是否只改了指定的一行活字")
    parser.add_argument("before")
    parser.add_argument("after")
    parser.add_argument("--order", required=True)
    args = parser.parse_args()
    logging.disable(logging.CRITICAL)
    warnings.simplefilter("ignore")
    try:
        order = read_order(args.order)
        result = compare(open_local(args.before), open_local(args.after), order)
    except Unverified as exc:
        result = {"status": "unverified", "issues": [str(exc)]}
    except Exception:
        result = {"status": "unverified", "issues": ["read-or-format-error"]}
    result.update(productionApproved=False, scope="single-line-rgb8-stored-pixels",
                  glyphsRerendered=False)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return {"matched": 0, "mismatch": 1, "review": 1, "unverified": 2}[result["status"]]


if __name__ == "__main__":
    sys.exit(main())
