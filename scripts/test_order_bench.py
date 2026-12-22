"""Offline exercise of baseline intake and paired-trial accounting."""
import csv
import json
from pathlib import Path
from struct import pack
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import order_bench as bench


def raw_psd():
    """Minimal 2 by 3 RGB PSD with one resolution resource, no layers."""
    return (pack(">4sH6xHIIHH", b"8BPS", 1, 3, 3, 2, 8, 3)
            + pack(">II4sH2xI", 0, 28, b"8BIM", 1005, 16)
            + pack(">IHHIHH", 300 << 16, 1, 1, 300 << 16, 1, 1)
            + pack(">IH", 0, 0) + bytes(range(18)))


class IntakeTests(unittest.TestCase):
    def test_intake_repeat_and_anonymity(self):
        with TemporaryDirectory() as root:
            source = Path(root) / "CLIENT-NAME"
            out = Path(root) / "batch"
            source.mkdir()
            for name in ["private-id.psd", "duplicate.PSD"]:
                (source / name).write_bytes(raw_psd())
            (source / "broken.psd").write_bytes(raw_psd()[:30])
            (source / "alias.psd").symlink_to(source / "private-id.psd")
            result = bench.intake(source, out)
            self.assertEqual(result["archive_candidates"], 1)
            self.assertEqual(result["excluded_files"], 2)
            case = result["cases"][0]
            self.assertEqual(case["header_ppi"], [300, 300])
            self.assertIsNone(case["canvas_ppi"])
            self.assertIn("missing_icc", case["risks"])
            self.assertTrue(case["preview"])
            self.assertEqual((source / "private-id.psd").read_bytes(), raw_psd())
            for file in ["summary.json", "measurements.csv"]:
                text = (out / file).read_text()
                self.assertNotIn("private-id", text)
                self.assertNotIn("CLIENT-NAME", text)
            self.assertEqual(bench.summarize(out), result)
            with self.assertRaises(ValueError):
                bench.intake(source, out)
            with self.assertRaises(ValueError):
                bench.intake(source, source / "tmp")
            with (out / "measurements.csv").open("a") as f:
                csv.writer(f).writerow(bench.FIELDS)
            with self.assertRaises(ValueError):
                bench.summarize(out)
            self.assertEqual(json.loads((out / "summary.json").read_text()), result)

    def test_bad_header_and_bounds(self):
        with TemporaryDirectory() as root:
            path = Path(root) / "bad.psd"
            for b in [b"", raw_psd()[:36], raw_psd()[:26] + b"\xff"*4, b"FAIL"+raw_psd()[4:]]:
                path.write_bytes(b)
                with self.assertRaises(ValueError):
                    bench.metadata(path)


def sample(n, **change):
    return dict(dict(case=str(n), order_key=f"O-{n:03}", canvas_width_mm="254",
                     canvas_height_mm="127", original_min="100", pilot_setup_min="15",
                     touchup_min="10", ai_wait_min="20", elapsed_min="35",
                     decision="accepted", receipt_ref=f"R-{n:03}"), **change)


def cases(n):
    return {str(i): dict(width=3000, height=1500, color="RGB", layer_records=12,
                         header_ppi=[72, 72], icc_present=True, risks=[]) for i in range(n)}


class MeasurementTests(unittest.TestCase):
    def test_unmeasured(self):
        row = dict.fromkeys(bench.FIELDS, "")
        row["case"] = "0"
        result = bench.evaluate(cases(1), [row])
        self.assertEqual(result["confirmed_orders"], 0)
        self.assertIsNone(result["acceptance_pct"])
        self.assertIsNone(result["accepted_only_labor_saving_pct"])
        self.assertIsNone(result["all_measured_min"]["touchup_min"])

    def test_unknown_baseline_is_counted_without_guessing(self):
        unpaired = sample(0, original_min="")
        r = bench.evaluate(cases(1), [unpaired])
        self.assertEqual((r["measured"], r["paired"], r["unpaired"], r["accepted_paired"]), (1, 0, 1, 0))
        self.assertEqual(r["acceptance_pct"], 100)
        self.assertIsNone(r["accepted_only_labor_saving_pct"])
        self.assertIsNone(r["all_measured_min"]["original_min"])
        self.assertEqual(r["all_measured_min"]["pilot_active_min"], 25)
        self.assertIsNone(r["cases"][0]["original_min"])
        self.assertEqual(r["cases"][0]["state"], "accepted")

    def test_pairing_filters_both_sides_of_savings_comparison(self):
        r = bench.evaluate(cases(4), [
            sample(0, original_min="", pilot_setup_min="65", elapsed_min="90"),
            sample(1, original_min="50"),
            sample(2, original_min="900", decision="rejected"),
            sample(3, original_min="", decision="rework"),
        ])
        self.assertEqual((r["measured"], r["paired"], r["unpaired"], r["accepted_paired"]), (4, 2, 2, 1))
        self.assertEqual(r["acceptance_pct"], 50)
        self.assertEqual(r["all_measured_min"]["pilot_active_min"], 150)
        self.assertEqual(r["paired_min"]["original_min"], 950)
        self.assertEqual(r["accepted_paired_min"]["original_min"], 50)
        self.assertEqual(r["accepted_paired_min"]["pilot_active_min"], 25)
        self.assertEqual(r["accepted_only_labor_saving_pct"], 50)

    def test_paired_measures(self):
        rows = [sample(0), sample(1, original_min="25", touchup_min="35", elapsed_min="60"),
                sample(2, decision="rework"), sample(3, decision="rejected")]
        r = bench.evaluate(cases(4), rows)
        self.assertEqual(r["acceptance_pct"], 50)
        self.assertEqual(r["all_measured_min"]["pilot_active_min"], 125)
        self.assertEqual(r["accepted_only_labor_saving_pct"], 40)
        self.assertEqual(r["cases"][0]["canvas_ppi"], [300, 300])
        self.assertNotIn("O-001", json.dumps(r))
        self.assertNotIn("R-002", json.dumps(r))

    def test_twenty_unique(self):
        r = bench.evaluate(cases(20), [sample(i) for i in range(20)])
        self.assertEqual(r["remaining_trials"], 0)
        self.assertEqual(r["confirmed_orders"], 20)
        with self.assertRaises(ValueError):
            bench.evaluate(cases(21), [sample(i) for i in range(21)])

    def test_missing_and_duplicate(self):
        for rows in [[sample(0)], [sample(0), sample(0)], [sample(0), sample(2)],
                     [sample(0), sample(1, order_key="o-000")],
                     [sample(0), sample(1, receipt_ref="r-000")]]:
            with self.assertRaises(ValueError):
                bench.evaluate(cases(2), rows)

    def test_unusable_times_and_dimensions(self):
        for key, val in [("original_min", "0"), ("touchup_min", "-2"), ("ai_wait_min", "NaN"),
                         ("elapsed_min", "inf"), ("elapsed_min", "24"), ("ai_wait_min", "40"),
                         ("pilot_setup_min", ""), ("canvas_width_mm", "2500"),
                         ("canvas_height_mm", ""), ("decision", "unknown"),
                         ("receipt_ref", ""), ("order_key", "")]:
            with self.subTest(key=key, val=val), self.assertRaises(ValueError):
                bench.evaluate(cases(1), [sample(0, **{key: val})])

    def test_negative_savings(self):
        r = bench.evaluate(cases(1), [sample(0, original_min="10")])
        self.assertEqual(r["accepted_only_labor_saving_pct"], -150)


def write_csv(path, *rows):
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=bench.FIELDS)
        writer.writeheader()
        writer.writerows(rows)


class MergeTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.out = Path(tmp.name)
        (self.out / "private.json").write_text(json.dumps({"cases": cases(3), "excluded": []}))
        self.ledger = self.out / "measurements.csv"
        self.summary = self.out / "summary.json"
        self.a, self.b = self.out / "R-000.csv", self.out / "R-001.csv"
        write_csv(self.ledger,
                  dict(case="0", order_key="o-000", canvas_width_mm="254", canvas_height_mm="127"),
                  dict(case="1", order_key="O-001", original_min="80.0"),
                  sample(2, decision="rework"))
        write_csv(self.a, sample(0, canvas_width_mm="", canvas_height_mm="", original_min=""))
        write_csv(self.b, sample(1, canvas_width_mm="", canvas_height_mm="", original_min=""))
        initial = bench.summarize(self.out)
        self.assertEqual(initial["measured"], 1)
        self.assertEqual(initial["paired"], 1)
        self.assertIsNone(initial["accepted_only_labor_saving_pct"])

    def contents(self):
        return self.ledger.read_bytes(), self.summary.read_bytes()

    def test_cli_and_later_baseline(self):
        command = [sys.executable, "-E", "-P", "-B", bench.__file__, "merge", self.a, self.b, "--out", self.out]
        proc = subprocess.run(command, capture_output=True, text=True, timeout=15, check=True)
        r = json.loads(proc.stdout)
        self.assertEqual((r["measured"], r["paired"], r["accepted_paired"]), (3, 2, 1))
        self.assertEqual(r["accepted_only_labor_saving_pct"], 68.75)
        for private in ("R-000", "o-000", "O-001", str(self.out)):
            self.assertNotIn(private, proc.stdout + self.summary.read_text())
        rows = bench.read_rows(self.ledger)
        self.assertEqual(rows[0]["canvas_width_mm"], "254")
        self.assertEqual(rows[0]["order_key"], "o-000")
        self.assertEqual(rows[1]["original_min"], "80.0")
        self.assertEqual(rows[2], sample(2, decision="rework"))
        before = self.contents()
        with self.assertRaises(ValueError):
            bench.merge(self.out, [self.a])
        self.assertEqual(before, self.contents())
        rows[0]["original_min"] = "20"
        write_csv(self.ledger, *rows)
        updated = bench.summarize(self.out)
        self.assertEqual(updated["accepted_paired"], 2)
        self.assertEqual(updated["accepted_only_labor_saving_pct"], 50)

    def test_reject_entire_batch_on_conflict_or_invalid_row(self):
        before = self.contents()
        for change in [dict(case="9"), dict(case="0"), dict(case="2"), dict(order_key="O-000"),
                       dict(order_key="o-002"), dict(receipt_ref="R-002"), dict(receipt_ref="r-000"),
                       dict(decision=""), dict(touchup_min=""), dict(ai_wait_min="nan"),
                       dict(original_min="0"), dict(original_min="81"), dict(canvas_width_mm="260")]:
            with self.subTest(change=change):
                write_csv(self.b, sample(1, **({"original_min": ""} | change)))
                with self.assertRaises(ValueError):
                    bench.merge(self.out, [self.a, self.b])
                self.assertEqual(before, self.contents())
        for rows in ([], [sample(1), sample(1)]):
            write_csv(self.b, *rows)
            with self.assertRaises(ValueError):
                bench.merge(self.out, [self.a, self.b])
            self.assertEqual(before, self.contents())
        for data in ("badheader", ",".join(bench.FIELDS) + "\n1,O-001",
                     self.a.read_text().rstrip() + ",unexpected"):
            self.b.write_text(data)
            with self.assertRaises(ValueError):
                bench.merge(self.out, [self.a, self.b])
            self.assertEqual(before, self.contents())

    def test_refuse_duplicate_order_conflicting_dimensions_and_alias(self):
        rows = bench.read_rows(self.ledger)
        rows[1]["order_key"] = ""
        write_csv(self.ledger, *rows)
        before = self.contents()
        write_csv(self.b, sample(1, original_min="", order_key="O-000"))
        with self.assertRaises(ValueError):
            bench.merge(self.out, [self.a, self.b])
        write_csv(self.a, sample(0, canvas_width_mm="508", canvas_height_mm="254"))
        with self.assertRaises(ValueError):
            bench.merge(self.out, [self.a])
        self.b.unlink()
        self.b.symlink_to(self.a)
        with self.assertRaises(ValueError):
            bench.merge(self.out, [self.b])
        self.assertEqual(before, self.contents())

    def test_busy_batch_and_summary_failure_roll_back(self):
        before = self.contents()
        with bench.batch_lock(self.out), self.assertRaises(ValueError):
            bench.merge(self.out, [self.a])
        replace = Path.replace

        def fail_summary(src, dest):
            if dest == self.summary:
                self.assertNotEqual(before[0], self.ledger.read_bytes())
                raise OSError("synthetic publish failure")
            return replace(src, dest)

        with patch.object(Path, "replace", fail_summary), self.assertRaises(OSError):
            bench.merge(self.out, [self.a])
        self.assertEqual(before, self.contents())
        self.assertFalse(list(self.out.glob(".merge-*")))
        self.assertFalse((self.out / ".order-bench.lock").exists())


if __name__ == "__main__":
    unittest.main()
