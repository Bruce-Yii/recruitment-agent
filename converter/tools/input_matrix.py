"""7-class / batch acceptance for the minimal 3-layer pipeline (Issue #165 PR-1).

Every case goes through the real product pipeline:
  python -m src.pipeline <file>
i.e. thin extractor -> LLM understanding -> deterministic quote gates.
No test-only classification rules, no local absolute paths.
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from pathlib import Path

CONVERTER_ROOT = Path(__file__).resolve().parents[1]
PYTHON = os.environ.get("RECRUITMENT_PYTHON_BIN", sys.executable)
_private_env = os.environ.get("RECRUITMENT_RESUMES_PRIVATE", "").strip()
if not _private_env:
    raise SystemExit("RECRUITMENT_RESUMES_PRIVATE is required (absolute path to private resume repo)")
PRIVATE = Path(_private_env)

TERMINALS = ("READY", "PENDING_REVIEW", "NON_RESUME", "UNREADABLE")


def run_pipeline(path: Path, timeout: int = 600) -> dict:
    started = time.perf_counter()
    try:
        proc = subprocess.run(
            [PYTHON, "-m", "src.pipeline", str(path)],
            cwd=str(CONVERTER_ROOT), capture_output=True, text=True, encoding="utf-8", timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        return {"terminal_state": "UNREADABLE", "reason": f"pipeline_timeout:{timeout}s",
                "elapsed_ms": timeout * 1000, "coverage": {"planned": 0, "actual": 0}}
    elapsed = round((time.perf_counter() - started) * 1000, 1)
    if proc.returncode != 0:
        return {"terminal_state": "UNREADABLE", "reason": "pipeline_failed",
                "stderr": (proc.stderr or "").strip()[:800], "elapsed_ms": elapsed,
                "coverage": {"planned": 0, "actual": 0}}
    try:
        result = json.loads(proc.stdout)
    except ValueError:
        return {"terminal_state": "UNREADABLE", "reason": "pipeline_stdout_not_json",
                "elapsed_ms": elapsed, "coverage": {"planned": 0, "actual": 0}}
    result["elapsed_ms"] = elapsed
    return result


def _summary_row(name: str, path: Path, expected: tuple[str, ...], result: dict) -> dict:
    coverage = result.get("coverage") or {}
    return {
        "case": name, "file": str(path), "file_name": path.name,
        "terminal_state": result.get("terminal_state"),
        "expected": list(expected), "pass": result.get("terminal_state") in expected,
        "reason": result.get("reason"),
        "page_count": result.get("page_count"),
        "planned_vision_pages": coverage.get("planned_vision_pages", []),
        "actual_vision_pages": coverage.get("actual_vision_pages", []),
        "coverage_ratio": coverage.get("ratio"),
        "candidate": result.get("candidate"),
        "validation": result.get("validation"),
        "elapsed_ms": result.get("elapsed_ms"),
    }


def _fixture_docx(tmp: Path) -> Path:
    from docx import Document
    doc = Document()
    doc.add_heading("李样例", level=0)
    doc.add_paragraph("手机：13800138000")
    doc.add_paragraph("邮箱：li.sample@example.com")
    doc.add_heading("教育经历", level=1)
    doc.add_paragraph("示例大学 2018.09 - 2022.06 计算机科学与技术 本科")
    doc.add_heading("工作经历", level=1)
    doc.add_paragraph("示例科技 2022.07 - 至今 后端工程师")
    path = tmp / "sample_resume.docx"
    doc.save(path)
    return path


def _fixture_rtf(tmp: Path) -> Path:
    text = ("{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Calibri;}}\\f0\\fs24 "
            "John Sample\\par Phone: 13900139000\\par Email: wang.sample@example.com\\par "
            "Education: Example University 2017.09-2021.06 Bachelor\\par "
            "Work Experience: Example Corp 2021.07-Present Product Manager\\par}")
    path = tmp / "sample_resume.rtf"
    path.write_text(text, encoding="ascii")
    return path


def matrix_cases() -> list[tuple[str, Path, tuple[str, ...]]]:
    tmp = CONVERTER_ROOT / ".." / "work" / "parser-cut1" / "pr1" / "fixtures"
    tmp.mkdir(parents=True, exist_ok=True)
    raw = PRIVATE / "raw"
    synthetic = CONVERTER_ROOT / "corpus" / "synthetic"
    return [
        ("text_pdf", raw / "talent_pool" / "talent_pool-26.pdf", ("READY",)),
        ("bad_glyph_pdf_REAL_13", raw / "talent_pool" / "talent_pool-28.pdf", ("READY",)),
        ("scanned_pdf_REAL_17", raw / "odoo_samples" / "odoo_samples-14.pdf", ("PENDING_REVIEW",)),
        ("scanned_pdf_REAL_18", raw / "odoo_samples" / "odoo_samples-16.pdf", ("PENDING_REVIEW",)),
        ("docx", _fixture_docx(tmp), ("READY",)),
        ("rtf", _fixture_rtf(tmp), ("READY",)),
        ("english_resume_odoo11", raw / "odoo_samples" / "odoo_samples-11.pdf", ("READY", "PENDING_REVIEW")),
        ("non_resume_REAL_19", raw / "codex_converted" / "codex_converted-06.pdf", ("NON_RESUME",)),
        ("non_resume_REAL_20", raw / "talent_pool" / "talent_pool-05.pdf", ("NON_RESUME",)),
        ("encrypted_pdf", synthetic / "encrypted.pdf", ("UNREADABLE",)),
        ("corrupted_pdf", synthetic / "corrupted.pdf", ("UNREADABLE",)),
    ]


def files_cases() -> list[tuple[str, Path, tuple[str, ...]]]:
    raw = PRIVATE / "raw"
    return [
        ("REAL_13", raw / "talent_pool" / "talent_pool-28.pdf", ("READY",)),
        ("REAL_17", raw / "odoo_samples" / "odoo_samples-14.pdf", ("PENDING_REVIEW",)),
        ("REAL_18", raw / "odoo_samples" / "odoo_samples-16.pdf", ("PENDING_REVIEW",)),
        ("REAL_19", raw / "codex_converted" / "codex_converted-06.pdf", ("NON_RESUME",)),
        ("REAL_20", raw / "talent_pool" / "talent_pool-05.pdf", ("NON_RESUME",)),
        ("odoo_samples-11", raw / "odoo_samples" / "odoo_samples-11.pdf", ("READY", "PENDING_REVIEW")),
    ]


def batch_files() -> list[Path]:
    index = json.loads((PRIVATE / "corpus-index.json").read_text(encoding="utf-8"))
    return [PRIVATE / item["file_path"] for item in index["files"]]


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="input_matrix")
    parser.add_argument("--mode", choices=["matrix", "files", "batch"], required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    out = Path(args.out)
    (out / "raw").mkdir(parents=True, exist_ok=True)
    if args.mode == "matrix":
        cases = matrix_cases()
    elif args.mode == "files":
        cases = files_cases()
    else:
        cases = [(p.stem, p, TERMINALS) for p in batch_files()]
    rows = []
    for name, path, expected in cases:
        result = run_pipeline(path)
        row = _summary_row(name, path, expected, result)
        rows.append(row)
        (out / "raw" / f"{path.stem}.json").write_text(
            json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
        print(f"[{name}] {path.name} -> {row['terminal_state']} "
              f"vision {row['coverage_ratio']} ({row['elapsed_ms']}ms)", flush=True)
    states: dict[str, int] = {}
    for row in rows:
        states[row["terminal_state"]] = states.get(row["terminal_state"], 0) + 1
    planned = sum(len(r["planned_vision_pages"]) for r in rows)
    actual = sum(len(r["actual_vision_pages"]) for r in rows)
    failed = [r for r in rows if not r["pass"]]
    summary = {
        "mode": args.mode, "total": len(rows), "states": states,
        "vision": {"planned_pages": planned, "actual_pages": actual,
                   "coverage_ratio": (round(actual / planned, 4) if planned else None)},
        "failed": [{"case": r["case"], "terminal_state": r["terminal_state"],
                    "expected": r["expected"], "reason": r["reason"]} for r in failed],
        "results": rows,
    }
    (out / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
    lines = [f"# 3-layer pipeline acceptance ({args.mode})", "",
             f"- files: {len(rows)}", f"- states: {states}",
             f"- vision pages: planned={planned} actual={actual} "
             f"coverage={summary['vision']['coverage_ratio']}", "",
             "| case | file | terminal | expected | vision | ms | pass |",
             "|---|---|---|---|---|---|---|"]
    for row in rows:
        lines.append(f"| {row['case']} | {row['file_name']} | {row['terminal_state']} | "
                     f"{'/'.join(row['expected'])} | {row['coverage_ratio']} | {row['elapsed_ms']} | "
                     f"{'PASS' if row['pass'] else 'FAIL'} |")
    (out / "summary.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(json.dumps({"states": states, "vision": summary["vision"],
                      "failed": len(failed), "ok": not failed}, ensure_ascii=False))
    return 0 if not failed else 1


if __name__ == "__main__":
    raise SystemExit(main())
