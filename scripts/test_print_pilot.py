"""Offline checks for the embedded proof worker. Set BANJIANG_TEST_CMYK_ICC outside macOS."""
import hashlib
import json
import math
import os
import runpy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from PIL import Image, ImageCms

WORKER = Path(__file__).resolve().parents[1] / "app/src-tauri/resources/print_pilot.py"
API = runpy.run_path(str(WORKER))
ICC = Path(os.environ.get("BANJIANG_TEST_CMYK_ICC",
                          "/Library/Application Support/Adobe/Color/Profiles/Recommended/CoatedFOGRA39.icc"))
PARAMS = dict(widthMm=25.4, heightMm=12.7, bleedMm=3, ppi=300)
SRGB = ImageCms.ImageCmsProfile(ImageCms.createProfile("sRGB")).tobytes()


@unittest.skipUnless(ICC.is_file(), "set BANJIANG_TEST_CMYK_ICC to a licensed CMYK ICC profile")
class PrintPilot(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.job = Path(temp.name)
        self.request()
        (self.job / "profile.icc").write_bytes(ICC.read_bytes())
        self.input = self.job / "input.png"
        Image.new("RGBA", (150, 75), (240, 90, 30, 255)).save(self.input)

    def request(self, **overrides):
        (self.job / "request.json").write_text(json.dumps(PARAMS | overrides), encoding="utf-8")

    def run_worker(self, ok):
        result = subprocess.run(
            [sys.executable, "-E", "-P", "-B", "-W", "error::DeprecationWarning",
             "-c", WORKER.read_text(encoding="utf-8"), str(self.job)],
            text=True, capture_output=True, timeout=30, check=False,
        )
        self.assertEqual(result.returncode == 0, ok, result.stderr)
        self.assertEqual(result.stdout, "")
        self.assertNotIn(str(self.job), result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        if ok:
            self.assertEqual(result.stderr, "")
            return json.loads((self.job / "print-report.json").read_text(encoding="utf-8"))
        self.assertTrue(result.stderr.strip())
        return result.stderr

    def rejected(self):
        with self.assertRaises(Exception):
            API["main"](self.job)
        for pattern in ("*.tif", "print-report.json", ".proof-*"):
            self.assertFalse(list(self.job.glob(pattern)), pattern)

    def test_cmyk_icc_tac_masks_bleed_hashes_no_overwrite(self):
        mask = Image.new("L", (150, 75), 0)
        mask.paste(255, (0, 0, 75, 75))
        mask.save(self.job / "spot.png")
        Image.new("L", mask.size, 255).save(self.job / "white.png")
        report = self.run_worker(True)
        self.assertEqual(report["status"], "NOT_PRODUCTION_APPROVED")
        self.assertFalse(report["productionApproved"])
        self.assertEqual(report["nativePpi"], [150, 150])
        self.assertIn("SOURCE_UNDER_300_PPI", report["flags"])
        self.assertIn("ARTIFICIAL_EDGE_BLEED", report["flags"])
        self.assertEqual(report["trimPx"], [300, 150])
        self.assertEqual(report["bleedPx"], 36)
        self.assertEqual(report["outputPx"], [372, 222])
        self.assertEqual(report["plates"]["white"]["meanInkPct"], 100)
        self.assertAlmostEqual(report["plates"]["spot"]["meanInkPct"], 50, places=1)
        self.assertEqual(set(report["outputs"]), {"proof-cmyk.tif", "proof-white.tif", "proof-spot.tif"})
        for name, expected in (report["outputs"] | report["inputs"]).items():
            self.assertEqual(hashlib.sha256((self.job / name).read_bytes()).hexdigest(), expected)
        for name in report["outputs"]:
            with Image.open(self.job / name) as image:
                self.assertEqual(image.size, (372, 222))
                self.assertEqual(image.info["dpi"], (300, 300))
                if name == "proof-cmyk.tif":
                    self.assertEqual(image.mode, "CMYK")
                    self.assertEqual(image.info["icc_profile"], ICC.read_bytes())
                    self.assertAlmostEqual(report["peakTacPct"], sum(image.getpixel((0, 0))) / 2.55, places=2)
                else:
                    self.assertEqual(image.mode, "L")
                    self.assertEqual(image.getpixel((0, 0)), 255)
                    self.assertEqual(image.getpixel((371, 221)), 0 if "spot" in name else 255)
        before = (self.job / "print-report.json").read_bytes()
        self.assertIn("已有输出", self.run_worker(False))
        self.assertEqual((self.job / "print-report.json").read_bytes(), before)

    def test_native_rgb_with_profile_no_bleed(self):
        Image.new("RGB", (300, 150), "white").save(self.input, icc_profile=SRGB)
        self.request(bleedMm=0)
        result = self.run_worker(True)
        self.assertEqual(result["nativePpi"], [300, 300])
        self.assertEqual(result["sourceColor"], "embedded RGB ICC")
        self.assertNotIn("RESAMPLED", result["flags"])
        self.assertIn("NO_BLEED", result["flags"])
        self.assertEqual(result["outputPx"], [300, 150])
        self.assertEqual(list(result["outputs"]), ["proof-cmyk.tif"])

    def test_integer_trim_rounding_is_not_missing_resolution(self):
        self.request(widthMm=200, heightMm=100, bleedMm=3)
        Image.new("RGB", (2362, 1181), "white").save(self.input)
        report = self.run_worker(True)
        self.assertEqual(report["nativePpi"], [299.974, 299.974])
        self.assertEqual(report["outputPx"], [2434, 1253])
        self.assertNotIn("SOURCE_UNDER_300_PPI", report["flags"])
        self.assertNotIn("RESAMPLED", report["flags"])

    def test_peak_tac_is_per_pixel(self):
        image = Image.new("CMYK", (2, 129), (255, 0, 0, 0))
        image.putpixel((1, 128), (0, 255, 254, 128))
        peak, means = API["ink_stats"](image)
        self.assertAlmostEqual(peak, 637 / 2.55, places=2)
        self.assertAlmostEqual(means["C"], 100 * 257 / 258, places=2)

    def test_malformed_physical_parameters(self):
        for item in ({"ppi": 72}, {"widthMm": True}, {"widthMm": 0}, {"bleedMm": -1},
                     {"heightMm": math.nan}, {"bleedMm": math.inf}, {"bleedMm": 21},
                     {"widthMm": 1000, "heightMm": 1000}, {"heightMm": 14}, {"widthMm": "25.4"}):
            with self.subTest(item=item):
                self.request(**item)
                self.rejected()
        (self.job / "request.json").write_text('{"widthMm": 25.4, ' + json.dumps(PARAMS)[1:])
        self.rejected()

    def test_bad_plates_leave_no_partial_outputs(self):
        Image.new("L", (150, 75), 255).save(self.job / "white.png")
        for mode, size, value in [("RGB", (150, 75), "white"), ("L", (149, 75), 255),
                                  ("L", (150, 75), 0), ("I;16", (150, 75), 255)]:
            with self.subTest(mode=mode, size=size, value=value):
                Image.new(mode, size, value).save(self.job / "spot.png")
                self.rejected()

    def test_invalid_destination_profiles(self):
        for data in (b"broken", SRGB, ICC.read_bytes()[:-1]):
            (self.job / "profile.icc").write_bytes(data)
            self.rejected()

    def test_reject_unsafe_or_malformed_images(self):
        Image.new("RGBA", (150, 75), (100, 0, 0, 254)).save(self.input)
        self.rejected()
        img = Image.new("RGB", (150, 75), "blue")
        img.save(self.input, save_all=True, append_images=[Image.new("RGB", img.size, "red")])
        self.rejected()
        img.save(self.input)
        valid = self.input.read_bytes()
        for data in (valid[:60], valid[:16] + (99999).to_bytes(4, "big") + valid[20:]):
            self.input.write_bytes(data)
            self.rejected()
        self.input.unlink()
        self.input.symlink_to(self.job / "request.json")
        self.assertIn("常规文件", self.run_worker(False))


if __name__ == "__main__":
    unittest.main()
