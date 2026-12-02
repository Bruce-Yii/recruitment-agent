"""Layer 1: thin extractor for the minimal 3-layer pipeline (Issue #165 PR-1).

Sniffs PDF / DOCX / RTF / PNG / JPG bytes, reads the file at most once, and
turns pages that the native reader cannot read into a real VLM transcription
(reusing page_image + model_reader + verify_model_text). No resume vocabulary.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
import time
from pathlib import Path

from . import cli

MIN_LLM_PROMPT_CHARS = 200
TERMINAL_STATES = ("READY", "PENDING_REVIEW", "NON_RESUME", "UNREADABLE")



class PipelineError(RuntimeError):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def sniff_media(path: Path) -> str:
    data = path.read_bytes()[:16]
    if data.startswith(b"%PDF-"):
        return "application/pdf"
    if data.startswith(b"{\\rtf"):
        return "application/rtf"
    if data.startswith((b"PK\x03\x04", b"PK\x05\x06", b"PK\x07\x08")):
        return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    raise PipelineError("UNSUPPORTED_MEDIA", "unsupported media type (PDF/DOCX/RTF/PNG/JPG only)")


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _vision_call():
    from fallback import model_reader
    return model_reader, model_reader.make_http_model_call()


def _vision_page_text(pdf: Path, page_no: int, native_text: str) -> tuple[str | None, str]:
    """Render one page and read it with the real VLM; returns (text, reason)."""
    from fallback import page_image, model_reader, verify_model_text
    try:
        model_reader_module, model_call = _vision_call()
    except model_reader.ModelUnavailable as exc:
        return None, f"model_unavailable:{exc.code}"
    try:
        render = page_image.render_page(str(pdf), page_no, dpi=140)
        candidate = model_reader.read_page(render["png_path"], page_no, model_call=model_call,
                                           model_id=model_reader.vision_config_from_env()["model"])
    except (page_image.RenderError, model_reader.InputError, model_reader.ModelUnavailable) as exc:
        return None, f"vision_failed:{getattr(exc, 'code', type(exc).__name__)}"
    verdict = verify_model_text.verify(candidate, native_text=native_text, page=page_no,
                                       is_image_page=not native_text.strip())
    if not verdict.get("ok"):
        codes = ",".join(str(r.get("code")) for r in (verdict.get("reasons") or []))
        return None, f"verify_rejected:{codes[:200]}"
    return candidate.get("text", ""), ""


def _vision_image_text(image: Path) -> tuple[str | None, str]:
    from fallback import model_reader, verify_model_text
    from PIL import Image
    try:
        model_reader_module, model_call = _vision_call()
    except model_reader.ModelUnavailable as exc:
        return None, f"model_unavailable:{exc.code}"
    tmp = Path(tempfile.mkdtemp(prefix="dsh-image-parse-")) / "page-1.png"
    try:
        Image.open(image).convert("RGB").save(tmp, format="PNG")
        candidate = model_reader.read_page(str(tmp), 1, model_call=model_call,
                                           model_id=model_reader.vision_config_from_env()["model"])
    except Exception as exc:  # noqa: BLE001 - image decode/call failure is honest unreadable
        return None, f"vision_failed:{getattr(exc, 'code', type(exc).__name__)}"
    verdict = verify_model_text.verify(candidate, native_text="", page=1, is_image_page=True)
    if not verdict.get("ok"):
        codes = ",".join(str(r.get("code")) for r in (verdict.get("reasons") or []))
        return None, f"verify_rejected:{codes[:200]}"
    return candidate.get("text", ""), ""


def _pages_from_result(result: dict) -> list[dict]:
    blocks = [b for b in (result.get("blocks") or []) if isinstance(b, dict)]
    total = int((result.get("meta") or {}).get("pages") or 0)
    pages: dict[int, list[str]] = {}
    for block in blocks:
        loc = block.get("location") if isinstance(block.get("location"), dict) else {}
        page = loc.get("page")
        if not isinstance(page, int) or page < 1:
            page = 1
        text = block.get("text")
        if isinstance(text, str) and text.strip():
            pages.setdefault(page, []).append(text)
    count = max([total, *(pages.keys())] or [1])
    return [{"page": p, "source": "native", "text": "\n".join(pages.get(p, []))}
            for p in range(1, count + 1)]


def extract(path: str | Path, *, use_vision: bool = True) -> dict:
    """Layer 1. Parses the file at most once for text; vision only for unread pages."""
    source = Path(path).resolve()
    if not source.is_file():
        raise PipelineError("FILE_MISSING", f"file not found: {source}")
    media_type = sniff_media(source)
    started = time.perf_counter()
    source_sha = sha256_of(source)
    out = {
        "status": "EXTRACTED", "reason": "", "media_type": media_type,
        "source_sha256": source_sha, "page_count": 0, "pages": [],
        "planned_vision_pages": [], "actual_vision_pages": [], "elapsed_ms": 0,
    }
    try:
        if media_type in ("image/png", "image/jpeg"):
            text, reason = (None, "vision_disabled") if not use_vision else _vision_image_text(source)
            out.update({
                "page_count": 1,
                "pages": [{"page": 1, "source": "vision" if text else "native", "text": text or ""}],
                "planned_vision_pages": [1],
                "actual_vision_pages": [1] if text else [],
                "status": "EXTRACTED" if text else "UNREADABLE",
                "reason": reason or ("ok" if text else "vision_unavailable"),
            })
            return _finish(out, started)
        result = cli.read_any(str(source), timeout=240, isolated=True)
        pages = _pages_from_result(result)
        issues = [i for i in (result.get("issues") or []) if isinstance(i, dict)]
        trigger_pages = set()
        doc_level_unread = False
        for issue in issues:
            code = issue.get("code")
            loc = issue.get("location") if isinstance(issue.get("location"), dict) else {}
            page = loc.get("page")
            if code in ("unread_visual_page", "pdf_text_encoding_unread") and isinstance(page, int):
                trigger_pages.add(page)
            elif code in ("pdf_no_text", "encrypted_pdf", "reader_failed", "reader_timeout"):
                doc_level_unread = True
        if doc_level_unread:
            trigger_pages = set(range(1, len(pages) + 1))
        planned = sorted(trigger_pages) if use_vision else []
        actual: list[int] = []
        reason_bits: list[str] = []
        for page in pages:
            page_no = page["page"]
            if not use_vision or page_no not in trigger_pages:
                continue
            text, reason = _vision_page_text(source, page_no, page["text"])
            if text is not None and text.strip():
                page["text"] = (page["text"] + "\n" + text).strip()
                page["source"] = "vision"
                actual.append(page_no)
            else:
                reason_bits.append(f"page{page_no}:{reason}")
        out.update({"page_count": len(pages), "pages": pages,
                    "planned_vision_pages": planned, "actual_vision_pages": actual})
        if not any(p["text"].strip() for p in pages):
            out["status"] = "UNREADABLE"
            out["reason"] = ";".join(reason_bits) or "no readable text"
        elif reason_bits:
            out["status"] = "PARTIAL"
            out["reason"] = ";".join(reason_bits)
        else:
            out["reason"] = "ok"
        return _finish(out, started)
    except PipelineError:
        raise
    except Exception as exc:  # noqa: BLE001 - converter failures are honest unreadable
        out.update({"status": "UNREADABLE", "reason": f"extract_failed:{type(exc).__name__}:{str(exc)[:200]}"})
        return _finish(out, started)


def _finish(out: dict, started: float) -> dict:
    out["elapsed_ms"] = round((time.perf_counter() - started) * 1000, 1)
    return out


