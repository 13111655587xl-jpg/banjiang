"""Recheck the public reveal example with Pillow, independently of the UI."""
import base64
import io
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageChops

from psd_local import open_local


def frame(project, mode):
    layers = {}
    for asset in project["assets"]:
        header, encoded = asset["data"].split(",", 1)
        assert header == "data:image/png;base64"
        with Image.open(io.BytesIO(base64.b64decode(encoded, validate=True))) as img:
            assert img.size == (100, 100)
            layers[asset["id"]] = img.convert("RGBA")
    dst = Image.new("RGBA", (100, 100), "white")
    dst.alpha_composite(layers["band"])
    if mode != "hidden":
        dst.alpha_composite(layers["square"], (20 if mode == "right" else 0, 0))
    return dst


def probe(folder):
    projects = [json.loads((folder / (name + ".banjiang.json")).read_text(encoding="utf-8"))
                for name in ("complete", "missing")]
    for mode, count, box in (("original", 0, None), ("hidden", 800, (30, 40, 70, 60)),
                             ("right", 400, (30, 40, 50, 60))):
        a, b = (frame(p, mode) for p in projects)
        delta = ImageChops.difference(a, b)
        # Alpha is unchanged. With RGBA input, getbbox()'s default checks
        # only alpha, which would miss the RGB difference in this example.
        assert delta.getbbox(alpha_only=False) == box
        assert np.any(np.asarray(delta) != 0, axis=2).sum() == count
        print("PASS", mode, count, box)
    for stem in ("after", "old-preview", "old-type-cache"):
        doc = open_local(folder / (stem + ".psd"))
        stored = np.asarray(doc.topil().convert("RGB"), dtype=np.int16)
        built = np.asarray(doc.composite(ignore_preview=True).convert("RGB"))
        d = np.abs(stored - built).max(axis=2)
        print(stem, "psd-tools independently composited", int((d > 0).sum()),
              "max channel", int(d.max()), "over 1", int((d > 1).sum()))
        # Diagnostic only. Different compositors need not round identically.
        # check_psd_revision separately tests stale glyph pixels against the prior PSD.


if __name__ == "__main__":
    probe(Path(sys.argv[1]))
