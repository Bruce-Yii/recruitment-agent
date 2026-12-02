"""Subprocess bridge between the DSH plugin and ``converter/fallback`` (D-81).

Why this file exists
--------------------
D-81 splits the fallback path by *who is the model*:

* the **reading** is done by the calling agent (it is a model, it has vision,
  and it is already in the session) — the plugin must not call a model;
* the **render** (step A), the **verification** (step D) and the **merge**
  (step E) stay here, because they are deterministic and already implemented.

So this bridge is only plumbing: it maps one JSON request on stdin to one call
into ``converter/fallback`` and prints one JSON response.  It deliberately does
**not** re-implement any rendering, any verification rule, or any merge
semantics — those live in ``page_image.py`` / ``verify_model_text.py`` /
``merge.py`` and are imported as-is.

Requests (stdin, UTF-8 JSON)::

    {"op": "page-image", "pdf": "<abs path>", "page": 2, "dpi": 200}
    {"op": "merge", "pdf": "<abs path>", "page": 2, "text": "...", "model": "beam-free"}

Responses (stdout, UTF-8 JSON)::

    {"ok": true, "render": {image_path, page, page_count, dpi, pixel_size, page_size_pt,
                            source_sha256, oversampled}}
    {"ok": true, "merge": {accepted, rejections[], blocks_before, blocks_after}}
    {"ok": false, "code": "<stable code>", "message": "<one line>"}

R7 (never leak candidate text)
------------------------------
The transcription is **never** echoed: not on success, not in a rejection, not
in an exception message.  A rejection carries a stable code plus a message that
is either purely numeric or redacted; the two messages that embed a fragment of
the reading are replaced with fixed text (see ``_FIXED_MESSAGES``).

stdin is used instead of argv on purpose: a transcription on a command line is
visible to every process on the box.
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import uuid
from pathlib import Path

# py3.12 on Windows defaults stdio to the ANSI code page; the request and the
# response are both UTF-8 JSON and contain CJK text.
STDIN_ENCODING = "utf-8"
MAX_MESSAGE = 600

# Codes whose default message embeds a slice of the reading ("preamble line
# '张三 138…'") or the model's own words.  Replaced by fixed text: a rejection
# must never carry candidate text out of this process (R7).  The code itself
# still tells the caller exactly which check failed.
_FIXED_MESSAGES = {
    "OUTPUT_WRAPPED": (
        "the reading is wrapped in a code fence / JSON / a preamble line; "
        "the fixed transcription prompt forbids it (the wrapper text is redacted)"
    ),
    "META_DISCOURSE": (
        "the reading talks about the model (refusal / apology / AI self-reference) "
        "instead of transcribing the page (the matched fragment is redacted)"
    ),
}

# Quoted fragments that leaked into an otherwise numeric message (Python's !r
# uses single quotes; JSON-ish debug text uses double quotes).  Belt and braces
# for codes added later: a new message that embeds text is redacted even if it
# is not listed in _FIXED_MESSAGES.
_QUOTED_RE = re.compile(r"'[^']*'|\"[^\"]*\"")

# Issues that mean "the converter could not read this file at all".  Merging a
# model reading onto a result with no baseline would create a block for a file
# we never actually opened; fail closed instead.
_FATAL_READER_CODES = {"reader_failed", "reader_timeout"}

# Converter issue code -> the module error it degrades to in the plugin.
_READER_ERROR_CODES = {
    "pdf_missing": "pdf_missing",
    "page_invalid": "page_invalid",
    "page_out_of_range": "page_out_of_range",
    "dpi_invalid": "dpi_invalid",
    "dpi_out_of_range": "dpi_out_of_range",
    "render_path_in_repo": "render_path_in_repo",
    "pdf_open_failed": "pdf_open_failed",
    "encrypted_pdf": "encrypted_pdf",
    "render_failed": "render_failed",
    "png_write_failed": "png_write_failed",
}


def _redact(message) -> str:
    """Strip any quoted fragment from a message and bound its length."""
    text = _QUOTED_RE.sub("<redacted>", str(message))
    return text.replace("\r", " ").replace("\n", " ")[:MAX_MESSAGE]


def _fail(code: str, message) -> dict:
    return {"ok": False, "code": str(code), "message": _redact(message)}


def _require_str(request: dict, key: str) -> str:
    value = request.get(key)
    if not isinstance(value, str):
        raise ValueError(f"{key} must be a string")
    return value


def _require_page(request: dict) -> int:
    value = request.get("page")
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError("page must be a positive integer (1-based)")
    return value


def _load_modules(converter_dir: str):
    """Import the existing fallback modules from ``converter_dir``.

    The modules are used exactly as they are: ``fallback.merge`` pulls in
    ``fallback.page_image`` and ``fallback.verify_model_text`` itself, so the
    bridge cannot accidentally run a different verification path than the one
    the package's own tests cover.
    """
    root = str(Path(converter_dir).resolve())
    if root not in sys.path:
        sys.path.insert(0, root)
    from fallback import merge as merge_module
    from fallback import page_image as page_image_module
    from src import cli as cli_module

    return page_image_module, merge_module, cli_module


def _op_page_image(page_image_module, request: dict) -> dict:
    pdf = _require_str(request, "pdf")
    page = _require_page(request)
    dpi = request.get("dpi")
    if dpi is not None and (isinstance(dpi, bool) or not isinstance(dpi, int)):
        return _fail("dpi_invalid", "dpi must be an integer when given")
    try:
        record = page_image_module.render_page(pdf, page, dpi=dpi)
    except page_image_module.RenderError as exc:
        return _fail(_READER_ERROR_CODES.get(exc.code, "render_failed"), exc.message)
    return {
        "ok": True,
        "render": {
            # Absolute path of the PNG under the OS temp dir.  The file is left
            # in place: the agent still has to read it (D-81).
            "image_path": record["png_path"],
            "page": record["page"],
            # Native document page count (fitz.Document.page_count).  The HTTP
            # caller uses this for X-Page-Count; it must never need a second
            # sentinel-page (1_000_000) render to discover the total.
            "page_count": record["page_count"],
            "dpi": record["dpi"],
            "pixel_size": list(record["pixel_size"]),
            "page_size_pt": list(record["page_size_pt"]),
            "source_sha256": record["source_sha256"],
            "oversampled": bool(record["oversampled"]),
        },
    }


def _op_merge(page_image_module, merge_module, cli_module, request: dict) -> dict:
    pdf = _require_str(request, "pdf")
    page = _require_page(request)
    text = _require_str(request, "text")
    model = request.get("model")
    if not isinstance(model, str):
        model = ""
    try:
        read_timeout = float(request.get("read_timeout") or 45.0)
    except (TypeError, ValueError):
        read_timeout = 45.0
    read_timeout = max(5.0, min(120.0, read_timeout))

    # The native baseline comes from the converter's own read path (same entry
    # the plugin's resume_read tool uses), never from a second PDF parser here.
    result = cli_module.read_any(pdf, timeout=read_timeout, isolated=True)
    issues = [i for i in (result.get("issues") or []) if isinstance(i, dict)]
    fatal = sorted({i.get("code") for i in issues if i.get("code") in _FATAL_READER_CODES})
    if fatal:
        return _fail(
            "reader_failed",
            "the converter could not read this PDF, so nothing was merged (issues: "
            + ", ".join(str(code) for code in fatal)
            + ")",
        )
    pages = (result.get("meta") or {}).get("pages")
    if isinstance(pages, int) and not isinstance(pages, bool) and pages >= 1 and page > pages:
        return _fail("page_out_of_range", f"page {page} is beyond the page count {pages}")

    read = {"page": page, "text": text, "source": "MODEL", "model": model}
    source_sha = (result.get("meta") or {}).get("source_sha256")
    if isinstance(source_sha, str) and source_sha:
        read["source_sha256"] = source_sha

    merged = merge_module.merge_model_reads(result, [read], run_id=uuid.uuid4().hex)
    applied = merged.get("model_read_applied") or []
    rejected = merged.get("model_read_rejected") or []
    skipped = merged.get("model_read_skipped") or []

    rejections: list[dict] = []
    for record in rejected:
        for reason in record.get("reasons") or []:
            code = str(reason.get("code") or "UNKNOWN")
            message = _FIXED_MESSAGES.get(code)
            if message is None:
                message = _redact(reason.get("message") or "")
            rejections.append({"code": code, "message": message})
    for record in skipped:
        rejections.append({
            "code": str(record.get("reason") or "SKIPPED"),
            "message": (f"page {record.get('page')} already carries a model_read block "
                        "from an earlier merge; nothing was appended"),
        })
    if not applied and not rejections:
        rejections.append({
            "code": "NOT_APPLIED",
            "message": "merge returned neither an applied nor a rejected record; treated as rejected",
        })

    return {
        "ok": True,
        "merge": {
            "accepted": bool(applied),
            "rejections": rejections,
            "blocks_before": len(result.get("blocks") or []),
            "blocks_after": len(merged.get("blocks") or []),
        },
    }




# ============================== fallback op (Issue #165 PR-B) ==============================
#
# ``{"op": "fallback", "pdf": "...", "pages": [2,3], "dpi": 200}`` runs the real
# chain (plan -> render -> model -> verify -> merge) using the env-configured
# vision model, then returns a *recovered view*: pages whose model reading passed
# verification have their page-scoped trigger issues downgraded to a SOFT
# ``pdf_page_recovered_by_model_read`` marker. Native blocks, fields and
# ``text`` are never rewritten; model text only ever appears as an appended
# ``provenance="model_read"`` block.
_TRIGGER_CODES = {"unread_visual_page", "pdf_no_text", "pdf_text_encoding_unread"}
_RECOVERED_CODE = "pdf_page_recovered_by_model_read"


def _recovered_document(result: dict, applied_pages, model: str) -> dict:
    import copy

    out = copy.deepcopy(result)
    pages = {int(p) for p in applied_pages if isinstance(p, int) and not isinstance(p, bool)}
    new_issues = []
    for issue in out.get("issues") or []:
        if not isinstance(issue, dict):
            new_issues.append(issue)
            continue
        code = issue.get("code")
        location = issue.get("location") if isinstance(issue.get("location"), dict) else {}
        page = location.get("page")
        recovered = code in _TRIGGER_CODES and (
            (isinstance(page, int) and page in pages)
            or (page is None and code == "pdf_no_text" and bool(pages))
        )
        if recovered:
            clone = dict(issue)
            clone["code"] = _RECOVERED_CODE
            clone["message"] = (
                "page content recovered by model_read after independent verification; "
                "provenance=model_read (not native_text)"
            )
            new_issues.append(clone)
        else:
            new_issues.append(issue)
    out["issues"] = new_issues
    out["needs_visual"] = any(
        isinstance(i, dict) and i.get("code") in _TRIGGER_CODES for i in new_issues
    )
    if not out["needs_visual"] and out.get("completeness") == "unverified":
        out["completeness"] = "partial"
    _derive_contacts_from_model_read(out, pages)
    out["fallback"] = {"recovered_pages": sorted(pages), "model": model}
    return out


_PHONE_RE = re.compile(r"(?<!\d)(?:\+?86[\s-]?)?(?:1[3-9]\d{9}|\d{10,15})(?!\d)")
_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")


def _derive_contacts_from_model_read(result: dict, pages: set) -> None:
    """After a verified model read, surface contacts as ``provenance=model_read``.

    D-67 still applies: these values must never auto-merge/link an existing
    candidate (S6 treats non-native provenance as weak). This helper only makes
    the *reading* visible instead of pretending the contact was never read.
    """
    blocks = result.get("blocks") or []
    model_blocks = [
        b for b in blocks
        if isinstance(b, dict) and b.get("provenance") == "model_read"
    ]
    if not model_blocks:
        return
    found = {}
    for block in model_blocks:
        text = block.get("text") or ""
        if not isinstance(text, str):
            continue
        page = (block.get("location") or {}).get("page") if isinstance(block.get("location"), dict) else None
        for kind, pattern in (("phone", _PHONE_RE), ("email", _EMAIL_RE)):
            if kind in found:
                continue
            match = pattern.search(text)
            if match:
                found[kind] = {
                    "value": match.group(0),
                    "page": page if isinstance(page, int) else None,
                    "quote": match.group(0),
                }
    if not found:
        return
    fields = result.get("fields") or {}
    screening = result.get("screening") or {}
    for kind, hit in found.items():
        current = fields.get(kind) if isinstance(fields.get(kind), dict) else {}
        if current.get("state") == "present" and current.get("provenance") == "native_text":
            continue  # native reading wins; never overwrite it
        fields[kind] = {
            "state": "present",
            "value": hit["value"],
            "evidence": [{
                "page": hit["page"],
                "bbox": None,
                "text": hit["quote"],
            }],
            "provenance": "model_read",
            "reason": "read_by_vision_fallback",
        }
    result["fields"] = fields
    eligible = []
    manual = []
    for kind in ("phone", "email"):
        entry = fields.get(kind)
        if not isinstance(entry, dict) or entry.get("state") != "present":
            continue
        provenance = entry.get("provenance")
        if provenance == "native_text":
            eligible.append(kind)
        else:
            manual.append({"field": kind, "reason": f"provenance={provenance or 'unknown'}"})
    if eligible or manual or "phone" in found or "email" in found:
        screening["identity_merge_eligible"] = eligible
        screening["identity_manual_review"] = manual
        result["screening"] = screening


def _op_fallback(page_image_module, merge_module, cli_module, request: dict) -> dict:
    from fallback import model_reader as model_reader_module
    from fallback import pipeline as pipeline_module

    pdf = _require_str(request, "pdf")
    config = model_reader_module.vision_config_from_env()
    if config is None:
        return _fail(
            "model_unavailable",
            "vision endpoint is not configured (RECRUITMENT_VISION_ENDPOINT / "
            "RECRUITMENT_VISION_API_KEY / RECRUITMENT_VISION_MODEL)",
        )
    pages = request.get("pages")
    if pages is not None:
        if not isinstance(pages, list) or not all(
            isinstance(p, int) and not isinstance(p, bool) and p >= 1 for p in pages
        ):
            return _fail("page_invalid", "pages must be a list of positive integers")
    dpi = request.get("dpi")
    if dpi is not None and (isinstance(dpi, bool) or not isinstance(dpi, int)):
        return _fail("dpi_invalid", "dpi must be an integer when given")
    try:
        read_timeout = float(request.get("read_timeout") or 45.0)
    except (TypeError, ValueError):
        read_timeout = 45.0
    read_timeout = max(5.0, min(120.0, read_timeout))

    result = cli_module.read_any(pdf, timeout=read_timeout, isolated=True)
    issues = [i for i in (result.get("issues") or []) if isinstance(i, dict)]
    fatal = sorted({i.get("code") for i in issues if i.get("code") in _FATAL_READER_CODES})
    if fatal:
        return _fail(
            "reader_failed",
            "the converter could not read this PDF, so no page was recovered (issues: "
            + ", ".join(str(code) for code in fatal)
            + ")",
        )
    model_call = model_reader_module.make_http_model_call()
    outcome = pipeline_module.run_fallback(
        result, pdf, model_call, pages=pages, dpi=dpi, retain_images=False,
    )
    report = outcome["report"]
    merged = outcome["result"]
    applied = [
        record.get("page") for record in (report.get("applied") or [])
        if isinstance(record, dict) and isinstance(record.get("page"), int)
    ]
    document = _recovered_document(merged, applied, config["model"])
    return {
        "ok": True,
        "fallback": {
            "status": report.get("status"),
            "model": config["model"],
            "recovered_pages": sorted(set(applied)),
            "rejected": len(report.get("rejected") or []),
            "unavailable": len(report.get("unavailable") or []),
            "render_errors": len(report.get("render_errors") or []),
            "elapsed_ms": report.get("elapsed_ms"),
            "needs_visual_before": report.get("needs_visual_before"),
            "needs_visual_after": report.get("needs_visual_after"),
        },
        "document": {
            key: document.get(key)
            for key in ("text", "blocks", "issues", "meta", "completeness",
                        "needs_visual", "fields", "screening")
        },
    }


def handle(request: dict, converter_dir: str) -> dict:
    op = request.get("op")
    if op not in ("page-image", "merge", "fallback"):
        return _fail("invalid_request", "op must be 'page-image', 'merge' or 'fallback'")
    page_image_module, merge_module, cli_module = _load_modules(converter_dir)
    if op == "page-image":
        return _op_page_image(page_image_module, request)
    if op == "fallback":
        return _op_fallback(page_image_module, merge_module, cli_module, request)
    return _op_merge(page_image_module, merge_module, cli_module, request)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        prog="fallback_bridge",
        description="render one PDF page or merge one verified model reading",
    )
    parser.add_argument("--converter-dir", required=True,
                        help="absolute path of the converter/ tree (contains fallback/ and src/)")
    args = parser.parse_args(argv)

    sys.stdin.reconfigure(encoding=STDIN_ENCODING, errors="strict")
    sys.stdout.reconfigure(encoding="utf-8")

    try:
        request = json.loads(sys.stdin.read())
        if not isinstance(request, dict):
            raise ValueError("request must be a JSON object")
        response = handle(request, args.converter_dir)
    except ValueError as exc:
        response = _fail("invalid_request", exc)
    except Exception as exc:  # noqa: BLE001 - the caller maps the code
        response = _fail("bridge_failed", f"{type(exc).__name__}: {exc}")

    sys.stdout.write(json.dumps(response, ensure_ascii=False))
    sys.stdout.write("\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
