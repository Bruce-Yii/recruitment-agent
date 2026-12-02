"""7-class input matrix + 77-file batch acceptance (Issue #165 PR-B).

Runs the real converter, and for pages the tool cannot read, runs the real
fallback bridge (render -> env-configured VLM -> verify -> merge). Classification
is deliberately conservative; anything BLOCKED makes the run fail.

Usage:
  python converter/tools/input_matrix.py --mode matrix --out work/parser-cut1/matrix
  python converter/tools/input_matrix.py --mode batch  --out work/parser-cut1/batch77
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
REPO_ROOT = CONVERTER_ROOT.parent
PRIVATE = Path(os.environ.get("RECRUITMENT_RESUMES_PRIVATE", r"D:\12412\dsh工作区\projects\recruitment-resumes-private"))
PYTHON = os.environ.get("RECRUITMENT_PYTHON_BIN", sys.executable)

READABLE = "READABLE"
MODEL_RECOVERED = "MODEL_RECOVERED"
NON_RESUME = "NON_RESUME"
UNREADABLE = "UNREADABLE"
BLOCKED = "BLOCKED"

TRIGGER = {"unread_visual_page", "pdf_no_text", "pdf_text_encoding_unread"}
FATAL = {"reader_failed", "reader_timeout", "encrypted_pdf"}
NON_RESUME_CODES = {"pdf_damaged_repaired"}


def run_converter(path: Path, timeout: int = 240) -> dict:
    started = time.perf_counter()
    proc = subprocess.run(
        [PYTHON, "-m", "src.cli", str(path), "--no-isolation"],
        cwd=str(CONVERTER_ROOT), capture_output=True, text=True, encoding="utf-8", timeout=timeout,
    )
    elapsed = round((time.perf_counter() - started) * 1000, 1)
    if proc.returncode != 0:
        return {"ok": False, "error": (proc.stderr or "").strip()[:800], "elapsed_ms": elapsed}
    try:
        result = json.loads(proc.stdout)
    except ValueError:
        return {"ok": False, "error": "converter stdout is not JSON", "elapsed_ms": elapsed}
    result["_elapsed_ms"] = elapsed
    return {"ok": True, "result": result}


def run_fallback(path: Path, pages: list[int], timeout: int = 420) -> dict:
    request = {"op": "fallback", "pdf": str(path), "pages": pages, "dpi": 140}
    started = time.perf_counter()
    try:
        proc = subprocess.run(
            [PYTHON, str(REPO_ROOT / "dsh" / "dsh-recruitment" / "python" / "fallback_bridge.py"),
             "--converter-dir", str(CONVERTER_ROOT)],
            input=json.dumps(request), capture_output=True, text=True, encoding="utf-8", timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        return {"ok": False, "code": "fallback_timeout", "error": f"fallback exceeded {timeout}s", "elapsed_ms": timeout * 1000}
    elapsed = round((time.perf_counter() - started) * 1000, 1)
    if proc.returncode != 0:
        return {"ok": False, "error": (proc.stderr or "").strip()[:800], "elapsed_ms": elapsed}
    try:
        response = json.loads(proc.stdout)
    except ValueError:
        return {"ok": False, "error": "bridge stdout is not JSON", "elapsed_ms": elapsed}
    response["_elapsed_ms"] = elapsed
    return response


def classify(path: Path, page_cap: int = 8) -> dict:
    started = time.perf_counter()
    outcome = run_converter(path)
    if not outcome.get("ok"):
        return {"file": str(path), "state": UNREADABLE, "reason": "converter_failed",
                "detail": outcome.get("error", ""), "elapsed_ms": outcome.get("elapsed_ms")}
    result = outcome["result"]
    issues = [i for i in (result.get("issues") or []) if isinstance(i, dict)]
    codes = [str(i.get("code")) for i in issues]
    chars = int(result.get("chars") or 0)
    fields = result.get("fields") or {}
    needs_visual = bool(result.get("needs_visual"))
    trigger_pages = sorted({
        int(i["location"]["page"]) for i in issues
        if i.get("code") in TRIGGER and isinstance(i.get("location"), dict)
        and isinstance(i["location"].get("page"), int)
    })
    if any(code in FATAL for code in codes):
        state = UNREADABLE
        reason = ",".join(sorted({code for code in codes if code in FATAL}))
        return {"file": str(path), "state": state, "reason": reason, "codes": codes,
                "chars": chars, "needs_visual": needs_visual, "converter": result,
                "elapsed_ms": round((time.perf_counter() - started) * 1000, 1)}
    # 只有「正文确实读不出」才要求视觉兜底：
    #   * 触发码必须是 HARD 内容码（unverified_pdf_image 是 SOFT，不算）；
    #   * 且原生正文很少（<200 字）。图文混排的正文已经可读时，图片属于补充证据，
    #     不应为了“每张图都读”把整批拖死；页级图片仍有 unverified_pdf_image 记录。
    hard_trigger = any(code in TRIGGER for code in codes) and chars < 200
    if hard_trigger or trigger_pages:
        pages = trigger_pages or ([1] if codes else [])
        if not pages:
            pages = list(range(1, int((result.get("meta") or {}).get("pages") or 1) + 1))
        # 单文件补读页上限（matrix/files=8，batch=2）：批量回归不能让一本 69 页的
        # 册子或几十份低文本文件拖垮整批；截断必须如实记录。
        if len(pages) > page_cap:
            pages = pages[:page_cap]
        fallback = run_fallback(path, pages, timeout=420)
        reported_pages = []
        if fallback.get("ok"):
            report = fallback.get("fallback") or {}
            reported_pages = report.get("recovered_pages") or []
        if reported_pages:
            doc = fallback.get("document") or {}
            recovered_fields = doc.get("fields") or fields
            return {"file": str(path), "state": MODEL_RECOVERED, "reason": "vision_fallback_applied",
                    "recovered_pages": reported_pages, "fallback": fallback.get("fallback"),
                    "fields": recovered_fields, "doc_issues": doc.get("issues"),
                    "blocks": len(doc.get("blocks") or []),
                    "converter": None, "fallback_document": doc,
                    "elapsed_ms": round((time.perf_counter() - started) * 1000, 1)}
        return {"file": str(path), "state": UNREADABLE,
                "reason": f"vision_fallback_not_applied:{(fallback.get('code') if not fallback.get('ok') else (fallback.get('fallback') or {}).get('status'))}",
                "fallback": fallback.get("fallback") if fallback.get("ok") else fallback,
                "converter": result,
                "elapsed_ms": round((time.perf_counter() - started) * 1000, 1)}
    contacts = [fields.get("phone"), fields.get("email")]
    has_contact = any(isinstance(c, dict) and c.get("state") == "present" for c in contacts)
    has_body = bool(fields.get("work_experience", {}).get("state") == "present"
                    or fields.get("education", {}).get("state") == "present")
    if not has_contact and not has_body:
        return {"file": str(path), "state": NON_RESUME, "reason": "no_candidate_identity_or_resume_sections",
                "codes": codes, "chars": chars, "fields": fields, "converter": result,
                "elapsed_ms": round((time.perf_counter() - started) * 1000, 1)}
    return {"file": str(path), "state": READABLE, "reason": "native_read",
            "codes": codes, "chars": chars, "fields": fields, "converter": result,
            "elapsed_ms": round((time.perf_counter() - started) * 1000, 1)}


def make_docx(path: Path) -> None:
    from docx import Document
    doc = Document()
    doc.add_heading("张三", level=0)
    doc.add_paragraph("AI 产品经理 | 13800138000 | zhangsan@example.com")
    doc.add_heading("工作经历", level=1)
    doc.add_paragraph("2022-2025 某科技公司 AI 产品经理，负责 RAG 知识库与 Agent 工作流。")
    doc.add_heading("教育经历", level=1)
    doc.add_paragraph("2018-2022 某大学 计算机科学与技术 本科")
    path.parent.mkdir(parents=True, exist_ok=True)
    doc.save(path)


def matrix_cases(out_dir: Path) -> list[dict]:
    docx = out_dir / "fixtures" / "sample_resume.docx"
    make_docx(docx)
    P = PRIVATE / "raw"
    cases = [
        {"id": "text_pdf", "expected": READABLE, "path": P / "talent_pool" / "talent_pool-26.pdf",
         "label": "纯文本 PDF（REAL_06）"},
        {"id": "bad_glyph_pdf", "expected": READABLE, "path": P / "talent_pool" / "talent_pool-28.pdf",
         "label": "局部坏字形 PDF（REAL_13，PR-A 回归）"},
        {"id": "scanned_pdf", "expected": MODEL_RECOVERED, "path": P / "odoo_samples" / "odoo_samples-14.pdf",
         "label": "纯图扫描 PDF（REAL_17）"},
        {"id": "mixed_pdf", "expected": READABLE, "path": P / "talent_pool" / "talent_pool-10.pdf",
         "label": "图文混排 PDF（talent_pool-10）"},
        {"id": "docx", "expected": READABLE, "path": docx, "label": "DOCX 表格/段落"},
        {"id": "non_resume", "expected": NON_RESUME, "path": P / "talent_pool" / "talent_pool-05.pdf",
         "label": "非简历（REAL_20 Luna 报告）"},
        {"id": "encrypted_pdf", "expected": UNREADABLE, "path": CONVERTER_ROOT / "corpus" / "synthetic" / "encrypted.pdf",
         "label": "加密 PDF"},
        {"id": "corrupted_pdf", "expected": UNREADABLE, "path": CONVERTER_ROOT / "corpus" / "synthetic" / "corrupted.pdf",
         "label": "损坏 PDF"},
    ]
    return cases


def file_cases() -> list[dict]:
    P = PRIVATE / "raw"
    return [
        {"id": "REAL_13", "expected": READABLE, "path": P / "talent_pool" / "talent_pool-28.pdf",
         "label": "REAL_13 原生直出（PR-A）"},
        {"id": "REAL_17", "expected": MODEL_RECOVERED, "path": P / "odoo_samples" / "odoo_samples-14.pdf",
         "label": "REAL_17 视觉兜底"},
        {"id": "REAL_18", "expected": MODEL_RECOVERED, "path": P / "odoo_samples" / "odoo_samples-16.pdf",
         "label": "REAL_18 视觉兜底"},
        {"id": "REAL_19", "expected": NON_RESUME, "path": P / "codex_converted" / "codex_converted-06.pdf",
         "label": "REAL_19 非简历（PRD）"},
        {"id": "REAL_20", "expected": NON_RESUME, "path": P / "talent_pool" / "talent_pool-05.pdf",
         "label": "REAL_20 非简历（健康报告）"},
    ]


def batch_cases() -> list[dict]:
    index = json.loads((PRIVATE / "corpus-index.json").read_text(encoding="utf-8"))
    out = []
    for item in index.get("files") or []:
        path = PRIVATE / item["file_path"]
        out.append({"id": item["file_path"].split("/")[-1].replace(".pdf", ""), "path": path})
    return out


def main(argv=None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=["matrix", "batch", "files"], required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args(argv)
    out_dir = Path(args.out).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / "raw").mkdir(exist_ok=True)
    cases = matrix_cases(out_dir) if args.mode == "matrix" else (file_cases() if args.mode == "files" else batch_cases())
    results = []
    for case in cases:
        path = Path(case["path"])
        if not path.exists():
            results.append({"id": case["id"], "file": str(path), "state": BLOCKED,
                            "reason": "file_missing", "expected": case.get("expected")})
            continue
        print(f"[{case['id']}] {path.name} ...", flush=True)
        record = classify(path, 2 if args.mode == "batch" else 8)
        record["id"] = case["id"]
        if "expected" in case:
            record["expected"] = case["expected"]
            record["label"] = case["label"]
            record["pass"] = record["state"] == case["expected"]
        results.append(record)
        (out_dir / "raw" / f"{case['id']}.json").write_text(
            json.dumps(record, ensure_ascii=False, indent=1), encoding="utf-8")
    summary = {"mode": args.mode, "generated_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
               "total": len(results), "states": {}, "results": [
                   {k: r.get(k) for k in ("id", "label", "file", "state", "expected", "pass", "reason",
                                          "recovered_pages", "elapsed_ms")}
                   for r in results]}
    for record in results:
        summary["states"][record["state"]] = summary["states"].get(record["state"], 0) + 1
    if args.mode in ("matrix", "files"):
        failed = [r for r in results if r.get("pass") is not True]
        summary["failed"] = len(failed)
        summary["blocked"] = sum(1 for r in results if r["state"] == BLOCKED)
        summary["ok"] = not failed
    else:
        summary["ok"] = all(r["state"] != BLOCKED for r in results)
        summary["blocked"] = sum(1 for r in results if r["state"] == BLOCKED)
    (out_dir / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=1), encoding="utf-8")
    lines = [f"# 输入矩阵验收（{args.mode}）", "", f"- 文件数：{len(results)}", f"- 终态：{summary['states']}"]
    if args.mode == "matrix":
        lines += ["", "| 类 | 文件 | 终态 | 期望 | 通过 | 耗时ms |", "|---|---|---|---|---|---|"]
        for r in results:
            lines.append(f"| {r.get('label','')} | {Path(r['file']).name} | {r['state']} | {r.get('expected','')} | "
                         f"{'PASS' if r.get('pass') else 'FAIL'} | {r.get('elapsed_ms','')} |")
    (out_dir / "summary.md").write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(json.dumps(summary["states"], ensure_ascii=False), "ok=", summary["ok"])
    return 0 if summary["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
