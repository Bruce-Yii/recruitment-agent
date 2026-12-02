"""Layer 2 + Layer 3 of the minimal 3-layer pipeline (Issue #165 PR-1).

Layer 1 lives in :mod:`src.extract`; this module asks one LLM for strict JSON
understanding, then validates quotes/provenance and returns one terminal state.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
from pathlib import Path

from .extract import PipelineError, extract

MIN_LLM_PROMPT_CHARS = 200

def _llm_prompt(pages: list[dict]) -> str:
    parts = [
        "You parse resume text. Return STRICT JSON only, no markdown, no commentary.",
        "For every core field return {\"value\": string, \"quote\": string, \"page\": integer}.",
        "quote MUST be a verbatim substring of that page's text (whitespace may differ).",
        "If the document is not a resume, set is_resume=false and non_resume_reason.",
        "Schema:",
        "{\"is_resume\": bool, \"document_type\": string, \"non_resume_reason\": string|null,",
        " \"candidate\": {\"name\": field|null, \"phone\": field|null, \"email\": field|null,",
        " \"education\": [{\"summary\": string, \"quote\": string, \"page\": int}],",
        " \"work_experience\": [{\"summary\": string, \"quote\": string, \"page\": int}],",
        " \"skills\": [{\"value\": string, \"quote\": string, \"page\": int}]} | null}",
        "Pages:",
    ]
    for page in pages:
        parts.append(f"<<<PAGE {page['page']} (source={page['source']})>>>")
        parts.append(page["text"])
    return "\n".join(parts)


def parse_with_llm(pages: list[dict], *, max_tokens: int = 16384) -> dict:
    """Layer 2. One text completion; fail-closed, never fabricate a candidate."""
    from fallback import model_reader
    prompt = _llm_prompt(pages)
    if len(prompt) < MIN_LLM_PROMPT_CHARS:
        raise PipelineError("LLM_PROMPT_TOO_SHORT", "not enough extracted text to understand")
    try:
        raw = model_reader.complete_text(prompt, max_tokens=max_tokens)
    except model_reader.ModelUnavailable as exc:
        raise PipelineError("LLM_UNAVAILABLE", f"{exc.code}: {exc.message}") from exc
    text = raw.strip()
    if text.startswith("```"):
        text = re.sub(r"^```[a-zA-Z]*\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    start, end = text.find("{"), text.rfind("}")
    if start < 0 or end <= start:
        raise PipelineError("LLM_INVALID_JSON", "LLM answer does not contain a JSON object")
    try:
        parsed = json.loads(text[start:end + 1])
    except ValueError as exc:
        raise PipelineError("LLM_INVALID_JSON", f"LLM answer is not valid JSON: {exc}") from exc
    if not isinstance(parsed, dict) or not isinstance(parsed.get("is_resume"), bool):
        raise PipelineError("LLM_INVALID_SCHEMA", "LLM answer is missing boolean is_resume")
    return parsed


def _norm(text: str) -> str:
    return re.sub(r"[\s\u00a0\u3000\-–—―－]+", "", (text or "")).lower()


def _quote_ok(quote: str, page_text: str) -> bool:
    q = _norm(quote)
    return bool(q) and q in _norm(page_text)


def _validate_field(raw, *, page_map: dict[int, dict], field: str, errors: list, require: bool) -> dict | None:
    if not isinstance(raw, dict):
        if require:
            errors.append({"field": field, "reason": "missing"})
        return None
    value = raw.get("value")
    quote = raw.get("quote")
    page_no = raw.get("page")
    if not isinstance(value, str) or not value.strip():
        errors.append({"field": field, "reason": "empty_value"})
        return None
    if not isinstance(page_no, int) or page_no not in page_map:
        errors.append({"field": field, "reason": "page_out_of_range"})
        return None
    if not isinstance(quote, str) or not _quote_ok(quote, page_map[page_no]["text"]):
        errors.append({"field": field, "reason": "quote_not_in_page_text"})
        return None
    return {"value": value.strip(), "quote": quote, "page": page_no,
            "source": page_map[page_no]["source"]}


def _validate_entries(raw, *, page_map: dict[int, dict], field: str, errors: list) -> list:
    if not isinstance(raw, list):
        return []
    out = []
    for index, entry in enumerate(raw):
        if not isinstance(entry, dict):
            errors.append({"field": field, "index": index, "reason": "not_object"})
            continue
        quote = entry.get("quote")
        page_no = entry.get("page")
        if not isinstance(page_no, int) or page_no not in page_map or not isinstance(quote, str) \
                or not _quote_ok(quote, page_map[page_no]["text"]):
            errors.append({"field": field, "index": index, "reason": "quote_not_in_page_text"})
            continue
        out.append({"summary": str(entry.get("summary") or entry.get("value") or "").strip(),
                    "quote": quote, "page": page_no, "source": page_map[page_no]["source"]})
    return out


def validate_and_gate(extracted: dict, llm: dict) -> dict:
    """Layer 3. Quote gates + terminal state; no writing, no side effects."""
    page_map = {p["page"]: p for p in extracted["pages"]}
    errors: list[dict] = []
    candidate = None
    terminal = "PENDING_REVIEW"
    if extracted["status"] == "UNREADABLE" or not any(p["text"].strip() for p in extracted["pages"]):
        terminal = "UNREADABLE"
        reason = extracted.get("reason") or "no readable text"
    elif llm.get("is_resume") is not True:
        terminal = "NON_RESUME"
        reason = str(llm.get("non_resume_reason") or "not a resume")
    else:
        reason = "resume"
        raw_candidate = llm.get("candidate") if isinstance(llm.get("candidate"), dict) else {}
        name = _validate_field(raw_candidate.get("name"), page_map=page_map, field="name", errors=errors, require=True)
        # 联系方式不是必填：只有「字段出现但值空 / 页码越界 / quote 不在原文」才算错误。
        # 缺失一个联系方式不再记 missing，否则单联系方式的真简历永远进不了 READY。
        phone = _validate_field(raw_candidate.get("phone"), page_map=page_map, field="phone", errors=errors, require=False)
        email = _validate_field(raw_candidate.get("email"), page_map=page_map, field="email", errors=errors, require=False)
        education = _validate_entries(raw_candidate.get("education"), page_map=page_map, field="education", errors=errors)
        work = _validate_entries(raw_candidate.get("work_experience"), page_map=page_map, field="work_experience", errors=errors)
        skills = _validate_entries(raw_candidate.get("skills"), page_map=page_map, field="skills", errors=errors)
        candidate = {"name": name, "phone": phone, "email": email,
                     "education": education, "work_experience": work, "skills": skills}
        # P1 身份口径：READY = name 存在 + (phone 或 email 至少一个) 且抽出的联系方式
        # 全部是 native、且没有任何 quote 失败。少一个联系方式不再一律 PENDING。
        contact = [field for field in (phone, email) if field]
        contact_errors = [e for e in errors if e.get("field") in ("phone", "email")]
        name_ok = name is not None and not [e for e in errors if e.get("field") == "name"]
        native_contact = bool(contact) and all(field["source"] == "native" for field in contact)
        if name_ok and native_contact and not contact_errors:
            terminal = "READY"
        else:
            terminal = "PENDING_REVIEW"
    return {
        "terminal_state": terminal,
        "reason": reason,
        "candidate": candidate,
        "validation": {"ok": terminal == "READY", "errors": errors},
        "pages": extracted["pages"],
        "status": extracted["status"],
        "media_type": extracted["media_type"],
        "source_sha256": extracted["source_sha256"],
        "page_count": extracted["page_count"],
        "planned_vision_pages": extracted.get("planned_vision_pages", []),
        "actual_vision_pages": extracted.get("actual_vision_pages", []),
        "coverage": {
            "planned_vision_pages": extracted.get("planned_vision_pages", []),
            "actual_vision_pages": extracted.get("actual_vision_pages", []),
            "planned": len(extracted.get("planned_vision_pages", [])),
            "actual": len(extracted.get("actual_vision_pages", [])),
            "ratio": (round(len(extracted.get("actual_vision_pages", []))
                            / len(extracted.get("planned_vision_pages", [])), 4)
                      if extracted.get("planned_vision_pages") else None),
        },
        "elapsed_ms": extracted.get("elapsed_ms", 0),
    }


def run(path: str | Path, *, use_vision: bool = True) -> dict:
    extracted = extract(path, use_vision=use_vision)
    if extracted["status"] == "UNREADABLE":
        return validate_and_gate(extracted, {"is_resume": False, "non_resume_reason": "unreadable"})
    try:
        llm = parse_with_llm(extracted["pages"])
    except PipelineError as exc:
        extracted["status"] = "UNREADABLE"
        extracted["reason"] = f"{exc.code}: {exc.message}"
        return validate_and_gate(extracted, {"is_resume": False, "non_resume_reason": exc.code})
    return validate_and_gate(extracted, llm)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(prog="src.pipeline")
    parser.add_argument("path")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--no-vision", action="store_true")
    args = parser.parse_args(argv)
    try:
        result = run(args.path, use_vision=not args.no_vision)
    except PipelineError as exc:
        result = {"terminal_state": "UNREADABLE", "reason": f"{exc.code}: {exc.message}"}
    sys.stdout.reconfigure(encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=None))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
