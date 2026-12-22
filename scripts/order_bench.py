#!/usr/bin/env python3
"""Local PSD baseline and paired designer trial. No upload, AI or source writes.

intake expects a curated directory, one original per job. Distinct files are
candidates until an operator assigns a unique anonymous order key. Keep the
whole working folder private (including any previews and receipts).

    python3 scripts/order_bench.py intake <archive> --out work/pilot/orders
    python3 scripts/order_bench.py merge R-001.csv R-002.csv --out work/pilot/orders
    python3 scripts/order_bench.py report --out work/pilot/orders

Fill measurements.csv without changing the case IDs. Set order_key to a unique
alias (O-001) after verifying the job against the original. Optional canvas
width and height are for the whole PSD, not the trim or a single panel.
Record actual minutes for the same task: original designer labor, pilot setup,
manual touch-up, AI wait (wall-clock union), and total pilot elapsed. Enter
accepted, rework or rejected, and a private receipt alias e.g. R-001. Empty
pilot timing blocks stay unmeasured. An unknown original_min must be blank,
never zero. Merge accepts one complete pilot record per UTF-8 CSV, with the
same header as measurements.csv. Existing order keys, canvas dimensions and
baseline times are retained. All receipts validate together before publication.
To pair a previously timed trial, fill its empty original_min in measurements.csv
and rerun report. Only accepted paired trials enter savings.
Summary files contain no customer names, paths, order keys or receipt aliases.
A receipt alias is an operator declaration, not proof of a measured session.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import csv
import hashlib
import io
import json
import math
import os
from pathlib import Path
import re
from struct import unpack
from tempfile import TemporaryDirectory

TARGET = 20
TIMES = ("original_min", "pilot_setup_min", "touchup_min", "ai_wait_min", "elapsed_min")
PILOT_TIMES = TIMES[1:]
FIELDS = ("case", "order_key", "canvas_width_mm", "canvas_height_mm", *TIMES,
          "decision", "receipt_ref")
DECISIONS = ("accepted", "rework", "rejected")


def sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def metadata(path):
    """Inspect the PSD v1 header, image resources and layer record count.

    Group dividers, hidden layers etc. are records too. Do not report them as
    individually editable images. Do not infer physical dimensions from DPI.
    """
    with path.open("rb") as f:
        limit = os.fstat(f.fileno()).st_size

        def read(size):
            data = f.read(size)
            if len(data) != size:
                raise ValueError("PSD 内容截断")
            return data

        def uint():
            return unpack(">I", read(4))[0]

        def advance(n, end):
            if n < 0 or f.tell() + n > end:
                raise ValueError("PSD 数据段越界")
            f.seek(n, 1)

        sig, version, channels, h, w, depth, mode = unpack(">4sH6xHIIHH", read(26))
        if (sig != b"8BPS" or version != 1 or not 1 <= channels <= 56
                or not 1 <= min(w, h) <= max(w, h) <= 30000 or depth != 8
                or mode not in {3, 4} or channels < mode):
            raise ValueError("仅接收 8 位 RGB 或 CMYK PSD v1")
        advance(uint(), limit)
        n = uint()
        if n > 64 * 1024 * 1024 or f.tell() + n > limit:
            raise ValueError("PSD 资源段过大或截断")
        end = f.tell() + n
        ppi, icc = None, False
        while f.tell() < end:
            marker, code, length = unpack(">4sHB", read(7))
            if marker != b"8BIM":
                raise ValueError("无效的 PSD 资源标记")
            advance(length + (length + 1) % 2, end)
            n = uint()
            consumed = 0
            if code == 1005 and n == 16:
                x, _, _, y, _, _ = unpack(">IHHIHH", read(16))
                consumed = 16
                if min(x, y) > 0:
                    ppi = [round(x / 65536, 4), round(y / 65536, 4)]
            if code == 1039 and n > 0:
                icc = True
            advance(n + n % 2 - consumed, end)
        layer_bytes = uint()
        layer_count = 0
        if layer_bytes:
            if layer_bytes < 4:
                raise ValueError("PSD 图层区截断")
            layer_end = f.tell() + layer_bytes
            info_bytes = uint()
            if info_bytes:
                if info_bytes < 2 or info_bytes > layer_bytes - 4:
                    raise ValueError("PSD 图层信息截断")
                layer_count = abs(unpack(">h", read(2))[0])
            advance(layer_end - f.tell(), limit)
        compression = unpack(">H", read(2))[0]
        if f.tell() == limit:
            raise ValueError("缺少合并图像")
    risks = []
    if not icc:
        risks.append("missing_icc")
    if mode == 3:
        risks.append("rgb_review_separation")
    if not ppi or min(ppi) < 300:
        risks.append("check_header_resolution")
    if not layer_count:
        risks.append("no_layer_records")
    if channels > mode:
        risks.append("extra_channels")
    return dict(width=w, height=h, color={3: "RGB", 4: "CMYK"}[mode],
                layer_records=layer_count, header_ppi=ppi, icc_present=icc,
                compression=compression, risks=risks)


def preview(path, info, dest):
    """Read the actual stored merged image. Always strip identifying metadata."""
    from PIL import Image, ImageCms
    if (info["width"] * info["height"] > 80_000_000 or info["compression"] not in (0, 1)
            or "extra_channels" in info["risks"]):
        raise ValueError("不支持此合并图像编码或尺寸")
    with Image.open(path, formats=["PSD"]) as im:
        im.load()
        embedded = im.info.get("icc_profile")
        im.thumbnail((1400, 1400), Image.Resampling.LANCZOS)
        if embedded:
            try:
                rgb = ImageCms.profileToProfile(im, ImageCms.ImageCmsProfile(io.BytesIO(embedded)),
                                               ImageCms.createProfile("sRGB"), outputMode="RGB")
            except ImageCms.PyCMSError as e:
                raise ValueError("无法转换嵌入配置文件") from e
        else:
            rgb = im.convert("RGB")
        rgb.info.clear()
        rgb.save(dest, "PNG")
        with Image.open(dest) as check:
            check.load()
            if check.size != rgb.size or check.mode != "RGB":
                raise ValueError("预览回读失败")
        return list(rgb.size)


def write_json(path, value):
    data = json.dumps(value, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
    tmp = path.with_suffix(".tmp")
    with tmp.open("x", encoding="utf-8") as f:
        f.write(data)
    tmp.replace(path)


def intake(source, out):
    if (not source.is_dir() or source.resolve().is_relative_to(out.resolve())
            or out.resolve().is_relative_to(source.resolve())):
        raise ValueError("选取原稿目录，与输出目录分开")
    if out.exists() and (not out.is_dir() or any(out.iterdir())):
        raise ValueError("请为新批次选择空输出目录，保留以往记录")
    files = sorted(p for p in source.iterdir() if p.is_file() and not p.is_symlink()
                   and not p.name.startswith(".") and p.suffix.lower() == ".psd")
    if not files:
        raise ValueError("没有符合条件的 PSD")
    if len(files) > TARGET:
        raise ValueError("请先选定至多 20 个订单，每单保留一份原始 PSD")
    out.mkdir(parents=True, exist_ok=True, mode=0o700)
    (out / "previews").mkdir(mode=0o700)
    cases, excluded = {}, []
    for path in files:
        fingerprint = sha(path)
        key = "BJ-" + fingerprint[:12]
        if key in cases:
            if fingerprint == cases[key]["sha256"]:
                excluded.append(dict(path=str(path.resolve()), reason="duplicate", case=key))
                continue
            raise ValueError("匿名编号碰撞，请更换批次")
        try:
            info = metadata(path)
        except ValueError as e:
            excluded.append(dict(path=str(path.resolve()), reason=str(e)))
            continue
        dest = out / "previews" / (key + ".png")
        try:
            info["preview_size"] = preview(path, info, dest)
            info["preview_sha256"] = sha(dest)
        except (OSError, ValueError, SyntaxError, ImportError, RuntimeError) as e:
            dest.unlink(missing_ok=True)
            info["risks"].append("preview_unavailable")
            info["preview_error"] = type(e).__name__
        if sha(path) != fingerprint:
            raise ValueError("原稿在处理期间有变动，请在新批次重试")
        cases[key] = dict(path=str(path.resolve()), sha256=fingerprint, **info)
    write_json(out / "private.json", dict(cases=cases, excluded=excluded))
    with (out / "measurements.csv").open("x", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=FIELDS)
        writer.writeheader()
        writer.writerows({"case": key} for key in cases)
    return summarize(out)


def numeric(row, field, positive=False):
    try:
        v = float(row[field])
    except ValueError:
        raise ValueError(f"{row['case']} 的 {field} 须为数值") from None
    if not math.isfinite(v) or not 0 <= v <= 1_000_000 or (positive and v < 0.0001):
        raise ValueError(f"{row['case']} 的 {field} 超出范围")
    return v


def evaluate(cases, rows):
    if len(cases) > TARGET:
        raise ValueError("超出 20 单试用范围")
    seen, orders, receipts = set(), set(), set()
    output = []
    for raw in rows:
        if set(raw) != set(FIELDS) or None in raw.values():
            raise ValueError("CSV 列数错误")
        row = {k: v.strip() for k, v in raw.items()}
        case = row["case"]
        if case not in cases or case in seen:
            raise ValueError("CSV 含未知或重复的案例编号")
        seen.add(case)
        src = cases[case]
        item = {k: src[k] for k in ("width", "height", "color", "layer_records", "header_ppi", "icc_present")}
        item.update(case=case, risks=src["risks"].copy(), canvas_ppi=None,
                    preview=bool(src.get("preview_sha256")), state="candidate")
        output.append(item)
        if row["canvas_width_mm"] or row["canvas_height_mm"]:
            w, h = (numeric(row, "canvas_" + k + "_mm", True) for k in ("width", "height"))
            if min(w, h) < 1 or abs(src["width"] * h / (src["height"] * w) - 1) > .01:
                raise ValueError(f"{case} 实测整画布尺寸比例与 PSD 不符")
            values = [src["width"] * 25.4 / w, src["height"] * 25.4 / h]
            item["canvas_mm"] = [w, h]
            item["canvas_ppi"] = [round(v, 2) for v in values]
            # Whole-pixel rounding at a nominal 300 PPI is not lost detail.
            if src["width"] < round(w * 300 / 25.4) or src["height"] < round(h * 300 / 25.4):
                item["risks"].append("canvas_under_300ppi")
        if row["order_key"]:
            key = row["order_key"].upper()
            if not re.fullmatch(r"O-[A-Z0-9]{3,32}", key) or key in orders:
                raise ValueError(f"{case} 订单编号须为唯一匿名码，如 O-001，禁止重复计入同单变体")
            orders.add(key)
            item["state"] = "confirmed"
        item["original_min"] = numeric(row, "original_min", True) if row["original_min"] else None
        if not any(row[k] for k in (*PILOT_TIMES, "decision", "receipt_ref")):
            continue
        ref = row["receipt_ref"].upper()
        if (not row["order_key"] or row["decision"] not in DECISIONS or not re.fullmatch(r"R-[A-Z0-9]{3,32}", ref)
                or ref in receipts or not all(row[k] for k in PILOT_TIMES)):
            raise ValueError(f"{case} 请补齐匿名订单码、唯一回执码 R-001、新版四项计时和评审结论")
        receipts.add(ref)
        t = {k: numeric(row, k, k == "elapsed_min") for k in PILOT_TIMES}
        active = t["pilot_setup_min"] + t["touchup_min"]
        # Parallel waiting may overlap active work, so do not sum it into elapsed.
        if (active <= 0 or max(active, t["ai_wait_min"]) > t["elapsed_min"] + 1e-6):
            raise ValueError(f"{case} 人工须大于零，总耗时须覆盖人工及 AI 等待")
        item.update(state=row["decision"], pilot_active_min=active, **t)
    if seen != set(cases):
        raise ValueError("CSV 缺案例行，未测订单应保留空白计时")
    measured = [i for i in output if i["state"] in DECISIONS]
    accepted = [i for i in measured if i["state"] == "accepted"]
    paired = [i for i in measured if i["original_min"] is not None]
    accepted_paired = [i for i in paired if i["state"] == "accepted"]

    def totals(trials):
        # Never present a partial baseline as the total for all pilot sessions.
        return {k: round(sum(r[k] for r in trials), 4)
                if trials and all(r[k] is not None for r in trials) else None
                for k in (*TIMES, "pilot_active_min")}

    saved = None
    if accepted_paired:
        saved = round(100 * (1 - sum(i["pilot_active_min"] for i in accepted_paired)
                             / sum(i["original_min"] for i in accepted_paired)), 2)
    return dict(target=TARGET, archive_candidates=len(cases), confirmed_orders=len(orders),
                measured=len(measured), remaining_trials=TARGET-len(measured),
                paired=len(paired), unpaired=len(measured)-len(paired), accepted_paired=len(accepted_paired),
                decisions={k: sum(i["state"] == k for i in measured) for k in DECISIONS},
                acceptance_pct=round(100*len(accepted)/len(measured), 2) if measured else None,
                all_measured_min=totals(measured), paired_min=totals(paired),
                accepted_paired_min=totals(accepted_paired), accepted_only_labor_saving_pct=saved,
                cases=output)


def read_rows(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 256 * 1024:
        raise ValueError("仅接收本地常规 CSV，每份最多 256 KiB")
    with path.open(newline="", encoding="utf-8-sig") as f:
        reader = csv.DictReader(f, strict=True)
        if tuple(reader.fieldnames or ()) != FIELDS:
            raise ValueError("CSV 表头有误")
        return list(reader)


@contextmanager
def batch_lock(out):
    """Serialize local merge/report runs. Never replace another invocation's lock."""
    lock = out / ".order-bench.lock"
    try:
        handle = lock.open("x")
    except FileExistsError:
        raise ValueError("该批次正在更新，请稍后重试") from None
    try:
        yield
    finally:
        handle.close()
        lock.unlink(missing_ok=True)


def report_for(data, rows):
    result = evaluate(data["cases"], rows)
    result["excluded_files"] = len(data["excluded"])
    return result


def summarize(out):
    with batch_lock(out):
        data = json.loads((out / "private.json").read_text(encoding="utf-8"))
        result = report_for(data, read_rows(out / "measurements.csv"))
        write_json(out / "summary.json", result)
        return result


def add_receipts(cases, rows, entries):
    evaluate(cases, rows)
    index = {r["case"].strip(): r for r in rows}
    for path in entries:
        data = read_rows(path)
        if len(data) != 1 or set(data[0]) != set(FIELDS) or None in data[0].values():
            raise ValueError("每份 CSV 只接收一条完整回执")
        value = {k: v.strip() for k, v in data[0].items()}
        case = value["case"]
        existing = index.get(case)
        if not existing or any(existing[k].strip() for k in (*PILOT_TIMES, "receipt_ref", "decision")):
            raise ValueError("拒绝覆盖已有结果或写入未知案例")
        if not value["decision"]:
            raise ValueError("回执须记录验收结论")
        # Validate incoming data independently, even columns we will retain from the ledger.
        evaluate({case: cases[case]}, [value])
        if existing["order_key"].strip() and existing["order_key"].strip().upper() != value["order_key"].upper():
            raise ValueError("订单编号与台账不一致")
        for key in ("canvas_width_mm", "canvas_height_mm", "original_min"):
            if existing[key].strip() and value[key] and float(existing[key]) != float(value[key]):
                raise ValueError(f"{case} 回执与台账中的 {key} 冲突")
        existing.update({k: v for k, v in value.items() if v and not existing[k].strip()})


def merge(out, entries):
    """Import one-row receipts together, keeping preexisting results intact on failure."""
    if not 1 <= len(entries) <= TARGET:
        raise ValueError("每次导入 1 至 20 份工时回执")
    with batch_lock(out):
        data = json.loads((out / "private.json").read_text(encoding="utf-8"))
        ledger, summary = out / "measurements.csv", out / "summary.json"
        if ledger.is_symlink() or not ledger.is_file() or ledger.stat().st_size > 256 * 1024:
            raise ValueError("工时台账非正常本地文件")
        if summary.is_symlink() or summary.exists() and not summary.is_file():
            raise ValueError("汇总文件无效")
        original = ledger.read_bytes()
        rows = read_rows(ledger)
        add_receipts(data["cases"], rows, entries)
        result = report_for(data, rows)
        with TemporaryDirectory(dir=out, prefix=".merge-") as folder:
            stage = Path(folder)
            backup = stage / "before.csv"
            backup.write_bytes(original)
            draft = stage / ledger.name
            with draft.open("x", newline="", encoding="utf-8-sig") as f:
                writer = csv.DictWriter(f, fieldnames=FIELDS)
                writer.writeheader()
                writer.writerows(rows)
            write_json(stage / summary.name, result)
            if ledger.is_symlink() or ledger.read_bytes() != original:
                raise ValueError("台账在合并期间已变动，请重新导入")
            draft.replace(ledger)
            try:
                (stage / summary.name).replace(summary)
            except OSError:
                backup.replace(ledger)
                raise
        return result


def main():
    parser = argparse.ArgumentParser(description="本机归档基线和配对工时统计")
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("intake", help="从单一原稿目录入组，每单限一份")
    p.add_argument("archive", type=Path)
    add = sub.add_parser("merge", help="导入工作台导出的单行 CSV，不覆盖已有验收")
    add.add_argument("receipts", type=Path, nargs="+")
    for cmd in (p, add, sub.add_parser("report", help="检查已填写的 measurements.csv 并更新汇总")):
        cmd.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if args.command == "intake":
            result = intake(args.archive, args.out)
        elif args.command == "merge":
            result = merge(args.out, args.receipts)
        else:
            result = summarize(args.out)
    except (ValueError, OSError, csv.Error) as e:
        parser.error(str(e))
    print(json.dumps({k: v for k, v in result.items() if k != "cases"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
