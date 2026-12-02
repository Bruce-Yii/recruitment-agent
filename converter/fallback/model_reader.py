"""Ask an **injected** model to transcribe one rendered page (fallback step B).

The model is injected: ``model_call(prompt, image_path) -> str``.  This module
never imports a provider SDK, never opens a socket, never reads a credential.
That is deliberate — the interface has to be testable and dry-runnable while
the real model is unavailable, and a module that cannot reach the network
cannot accidentally invent a reading.

Contract
--------
``read_page`` returns a **candidate**, never a verdict::

    {"page": 3, "text": "...", "source": "MODEL", "model": "...",
     "confidence": None, ...}

The text is only accepted after :mod:`fallback.verify_model_text` says so.

Failure rules
-------------
* Any exception from ``model_call`` -> :class:`ModelUnavailable`.
* ``None`` / non-``str`` return -> :class:`ModelUnavailable` (an adapter bug is
  not a reading).
* An empty string is **not** ``ModelUnavailable``: the model answered, the
  answer is empty, and the verifier rejects it (``EMPTY_TEXT``).  What is
  forbidden is returning ``""`` *as a success* — so the candidate is marked
  ``status="EMPTY"`` and the docstring of every caller says "verify first".
* ``confidence`` is ``None`` unless the model adapter supplies one; this module
  will not fabricate a number to look more trustworthy.
"""
from __future__ import annotations

import hashlib
import time
from pathlib import Path

PROMPT_PATH = Path(__file__).with_name("prompt.md")
PAGE_PLACEHOLDER = "{{PAGE_NO}}"
MIN_PROMPT_CHARS = 200
SOURCE = "MODEL"


class ModelUnavailable(RuntimeError):
    """The model could not be asked (quota, auth, timeout, crash, bad return).

    Callers must degrade (keep ``needs_visual``, queue for a human) — never
    substitute text of their own.
    """

    def __init__(self, code: str, message: str, *, cause_type: str | None = None,
                 retryable: bool = True):
        super().__init__(message)
        self.code = code
        self.message = message
        self.cause_type = cause_type
        self.retryable = retryable

    def as_dict(self) -> dict:
        return {"code": self.code, "message": self.message,
                "cause_type": self.cause_type, "retryable": self.retryable}


class InputError(ValueError):
    """Our side is wrong (missing png, bad page number, unreadable prompt)."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message

    def as_dict(self) -> dict:
        return {"code": self.code, "message": self.message}


# ============================== prompt ==============================
def load_prompt() -> str:
    """Read the fixed transcription prompt.

    A missing or truncated prompt is an ``InputError``: sending a half prompt
    would produce a reading that no longer matches the acceptance criteria.
    """
    try:
        text = PROMPT_PATH.read_text(encoding="utf-8")
    except OSError as exc:
        raise InputError("prompt_missing", f"prompt file is not readable: {exc}") from exc
    if len(text.strip()) < MIN_PROMPT_CHARS:
        raise InputError("prompt_too_short",
                         f"prompt is only {len(text.strip())} chars; refusing to use it")
    return text


def build_prompt(page_no, prompt: str | None = None) -> str:
    """Fixed prompt + the page number the image belongs to."""
    if isinstance(page_no, bool) or not isinstance(page_no, int) or page_no < 1:
        raise InputError("page_invalid", f"page number must be a positive integer, got {page_no!r}")
    text = load_prompt() if prompt is None else prompt
    if PAGE_PLACEHOLDER in text:
        return text.replace(PAGE_PLACEHOLDER, str(page_no))
    # The prompt file is editable; if the slot disappears the page number is
    # still attached rather than silently dropped.
    return text.rstrip("\n") + f"\n\n（本图是原 PDF 第 {page_no} 页。）\n"


# ============================== model call ==============================
def _classify(exc: BaseException) -> tuple[str, bool]:
    """Map an adapter exception to (code, retryable) for the fallback ladder."""
    detail = f"{type(exc).__name__}: {exc}".lower()
    if any(k in detail for k in ("insufficient balance", "quota", "rate limit",
                                 "too many requests", "429", "余额")):
        return "model_quota", False
    if any(k in detail for k in ("unauthorized", "invalid api key", "401", "403",
                                 "authentication", "permission denied")):
        return "model_auth", False
    if any(k in detail for k in ("timeout", "timed out", "deadline exceeded")):
        return "model_timeout", True
    return "model_call_failed", True


def _model_id(model_call, explicit) -> str:
    if isinstance(explicit, str) and explicit.strip():
        return explicit.strip()
    for attr in ("model_id", "model", "__name__"):
        value = getattr(model_call, attr, None)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return "injected"


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def read_page(png_path, page_no, *, model_call, prompt: str | None = None,
              model_id: str | None = None) -> dict:
    """Ask the injected model to transcribe ``png_path``.

    Returns a candidate dict; **always run** :func:`fallback.verify_model_text.verify`
    before merging.  Raises :class:`ModelUnavailable` when the model cannot be
    asked, and :class:`InputError` when the request itself is malformed.
    """
    if not callable(model_call):
        raise InputError("model_call_not_callable",
                         "model_call must be callable as model_call(prompt, image_path) -> str")
    png = Path(png_path)
    if not png.is_file():
        raise InputError("png_missing", f"rendered page not found: {png}")
    try:
        png_bytes = png.stat().st_size
    except OSError as exc:
        raise InputError("png_unreadable", f"rendered page is not readable: {exc}") from exc
    if png_bytes <= 0:
        raise InputError("png_empty", f"rendered page is empty: {png}")

    text_prompt = build_prompt(page_no, prompt)
    started = time.perf_counter()
    try:
        raw = model_call(text_prompt, str(png))
    except Exception as exc:  # noqa: BLE001 - every adapter failure is a downgrade
        code, retryable = _classify(exc)
        raise ModelUnavailable(
            code,
            f"model could not read page {page_no}: {type(exc).__name__}: {exc}",
            cause_type=type(exc).__name__,
            retryable=retryable,
        ) from exc
    elapsed_ms = round((time.perf_counter() - started) * 1000, 2)

    if raw is None:
        raise ModelUnavailable("model_returned_none",
                               f"model returned None for page {page_no}",
                               cause_type="NoneType", retryable=True)
    if not isinstance(raw, str):
        raise ModelUnavailable("model_bad_return_type",
                               f"model must return str, got {type(raw).__name__} for page {page_no}",
                               cause_type=type(raw).__name__, retryable=True)

    text = raw.strip()  # ends only: inner line breaks and spacing stay untouched
    stripped = len(raw) - len(text)
    model_name = _model_id(model_call, model_id)
    return {
        "page": page_no,
        "text": text,
        "source": SOURCE,
        "model": model_name,
        "confidence": None,
        "confidence_note": ("not provided by model_call; a number here would be "
                            "invented, so none is written"),
        # "the model answered" — NOT "the reading is accepted".  Acceptance is
        # verify_model_text.verify(); an EMPTY answer is a valid answer that the
        # verifier will reject.
        "answer": "TEXT" if text else "EMPTY",
        "chars": len(text),
        "raw_chars": len(raw),
        "stripped_chars": stripped,
        "png_path": str(png),
        "png_bytes": png_bytes,
        "png_sha256": _sha256_of_file(png),
        "prompt_sha256": _sha256_text(text_prompt),
        "elapsed_ms": elapsed_ms,
        "text_sha256": _sha256_text(text),
        # An injected callable that declares itself a test double is recorded as
        # one, all the way into the merged artifact.  A dry run must never be
        # mistakable for a real reading.
        "test_double": bool(getattr(model_call, "test_double", False)),
    }


def _sha256_of_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()

# ============================== real HTTP adapter (Issue #165 PR-B) ==============================
#
# D-81 取消的是「插件内部再调一次模型」，不是「模型永远不能读图」。Issue #165 要求
# 视觉兜底必须真实执行；本适配器把「模型调用」做成可由环境变量配置的 HTTP 适配器：
#   * 端点：RECRUITMENT_VISION_ENDPOINT（OpenAI 兼容 base URL 或完整 /chat/completions）
#   * 凭据：RECRUITMENT_VISION_API_KEY
#   * 模型：RECRUITMENT_VISION_MODEL
#   * 超时：RECRUITMENT_VISION_TIMEOUT_MS（默认 120000，夹在 5000..300000）
#   * 可选：RECRUITMENT_VISION_HEADERS_JSON（额外请求头的 JSON 对象）
#
# 未配置 / 调用失败一律抛 ModelUnavailable（fail-closed），调用方必须降级为
# model_unavailable，绝不能伪造一次读取。

import base64  # noqa: E402  (append-only section; keep imports local to it)
import json  # noqa: E402
import os  # noqa: E402
import urllib.error  # noqa: E402
import urllib.request  # noqa: E402

ENV_ENDPOINT = "RECRUITMENT_VISION_ENDPOINT"
ENV_API_KEY = "RECRUITMENT_VISION_API_KEY"
ENV_MODEL = "RECRUITMENT_VISION_MODEL"
ENV_TIMEOUT_MS = "RECRUITMENT_VISION_TIMEOUT_MS"
ENV_HEADERS_JSON = "RECRUITMENT_VISION_HEADERS_JSON"
ENV_MAX_TOKENS = "RECRUITMENT_VISION_MAX_TOKENS"
DEFAULT_TIMEOUT_MS = 120_000
# Reasoning models (e.g. deepseek-v4.1-flash) spend most tokens on hidden reasoning
# before emitting `content`; 4000 was observed to finish with finish_reason=length and
# an EMPTY content. 8192 leaves room for both the reasoning trace and the transcription.
DEFAULT_MAX_TOKENS = 16_384
VISION_USER_AGENT = "dsh-recruitment-vision/1.0"


def vision_config_from_env(environ=None) -> dict | None:
    """Read the vision endpoint config; ``None`` means "not configured" (fail-closed)."""
    env = os.environ if environ is None else environ
    endpoint = str(env.get(ENV_ENDPOINT) or "").strip()
    api_key = str(env.get(ENV_API_KEY) or "").strip()
    model = str(env.get(ENV_MODEL) or "").strip()
    if not endpoint or not api_key or not model:
        return None
    try:
        timeout_ms = int(str(env.get(ENV_TIMEOUT_MS) or DEFAULT_TIMEOUT_MS).strip())
    except (TypeError, ValueError):
        timeout_ms = DEFAULT_TIMEOUT_MS
    timeout_ms = max(5_000, min(300_000, timeout_ms))
    try:
        max_tokens = int(str(env.get(ENV_MAX_TOKENS) or DEFAULT_MAX_TOKENS).strip())
    except (TypeError, ValueError):
        max_tokens = DEFAULT_MAX_TOKENS
    max_tokens = max(512, min(32_768, max_tokens))
    extra = {}
    raw_headers = str(env.get(ENV_HEADERS_JSON) or "").strip()
    if raw_headers:
        try:
            parsed = json.loads(raw_headers)
            if isinstance(parsed, dict):
                extra = {str(k): str(v) for k, v in parsed.items()}
        except (TypeError, ValueError):
            extra = {}
    if not endpoint.rstrip("/").endswith("/chat/completions"):
        endpoint = endpoint.rstrip("/") + "/chat/completions"
    return {
        "endpoint": endpoint,
        "api_key": api_key,
        "model": model,
        "timeout_ms": timeout_ms,
        "max_tokens": max_tokens,
        "extra_headers": extra,
    }


class HttpVisionModel:
    """OpenAI-compatible multimodal caller (``model_call(prompt, image_path) -> str``)."""

    def __init__(self, config: dict):
        self.config = config

    def __call__(self, prompt: str, image_path) -> str:
        try:
            png = Path(image_path).read_bytes()
        except OSError as exc:
            raise ModelUnavailable("model_call_failed", f"rendered page image is not readable: {exc}") from exc
        if not png:
            raise ModelUnavailable("model_call_failed", "rendered page image is empty")
        data_uri = "data:image/png;base64," + base64.b64encode(png).decode("ascii")
        body = {
            "model": self.config["model"],
            "messages": [{
                "role": "user",
                "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image_url", "image_url": {"url": data_uri}},
                ],
            }],
            "max_tokens": self.config.get("max_tokens", DEFAULT_MAX_TOKENS),
        }
        headers = {
            "Authorization": "Bearer " + self.config["api_key"],
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": VISION_USER_AGENT,
        }
        headers.update(self.config.get("extra_headers") or {})
        request = urllib.request.Request(
            self.config["endpoint"],
            data=json.dumps(body).encode("utf-8"),
            headers=headers,
            method="POST",
        )
        timeout_s = max(5.0, self.config["timeout_ms"] / 1000.0)
        try:
            with urllib.request.urlopen(request, timeout=timeout_s) as response:
                payload = response.read()
        except urllib.error.HTTPError as exc:
            retryable = exc.code in (408, 409, 425, 429) or exc.code >= 500
            raise ModelUnavailable(
                "model_call_failed",
                f"vision endpoint returned HTTP {exc.code}",
                cause_type="HTTPError",
                retryable=retryable,
            ) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise ModelUnavailable(
                "model_timeout" if "timed out" in str(exc).lower() else "model_call_failed",
                f"vision endpoint is not reachable: {exc}",
                cause_type=type(exc).__name__,
            ) from exc
        try:
            decoded = json.loads(payload.decode("utf-8"))
            message = decoded["choices"][0]["message"]
            content = message.get("content")
        except (ValueError, KeyError, IndexError, TypeError) as exc:
            raise ModelUnavailable(
                "model_call_failed",
                "vision endpoint returned a response without choices[0].message.content",
                cause_type=type(exc).__name__,
            ) from exc
        if not isinstance(content, str):
            raise ModelUnavailable("model_call_failed", "vision endpoint returned non-text content")
        return content.strip()


def make_http_model_call(environ=None) -> "callable":
    """Return a real HTTP model_call, or a fail-closed callable when unconfigured."""
    config = vision_config_from_env(environ)
    if config is None:
        def unavailable(prompt: str, image_path) -> str:  # noqa: ARG001
            raise ModelUnavailable(
                "model_unavailable",
                "vision endpoint is not configured (RECRUITMENT_VISION_ENDPOINT / "
                "RECRUITMENT_VISION_API_KEY / RECRUITMENT_VISION_MODEL); refusing to fabricate a reading",
                retryable=False,
            )
        return unavailable
    return HttpVisionModel(config)


def complete_text(prompt: str, *, config: dict | None = None,
                  max_tokens: int | None = None, timeout_ms: int | None = None) -> str:
    """One text-only completion through the same env-configured endpoint.

    Used by the minimal pipeline's Layer 2 (semantic understanding). No image is
    sent; the model must be configured with ``RECRUITMENT_VISION_*`` (same
    endpoint/key/model as the vision adapter) so there is exactly one model
    configuration to audit.
    """
    cfg = config or vision_config_from_env()
    if cfg is None:
        raise ModelUnavailable(
            "model_unavailable",
            "LLM endpoint is not configured (RECRUITMENT_VISION_ENDPOINT / "
            "RECRUITMENT_VISION_API_KEY / RECRUITMENT_VISION_MODEL)",
            retryable=False,
        )
    body = {
        "model": cfg["model"],
        "messages": [{"role": "user", "content": prompt}],
        "max_tokens": max_tokens or cfg.get("max_tokens", DEFAULT_MAX_TOKENS),
    }
    headers = {
        "Authorization": "Bearer " + cfg["api_key"],
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": VISION_USER_AGENT,
    }
    headers.update(cfg.get("extra_headers") or {})
    request = urllib.request.Request(
        cfg["endpoint"], data=json.dumps(body).encode("utf-8"), headers=headers, method="POST",
    )
    timeout_s = max(5.0, (timeout_ms or cfg["timeout_ms"]) / 1000.0)
    payload = None
    last_exc = None
    for attempt in range(2):
        try:
            with urllib.request.urlopen(request, timeout=timeout_s) as response:
                payload = response.read()
            last_exc = None
            break
        except urllib.error.HTTPError as exc:
            # 429/5xx 是网关侧限流或抖动：退避重试一次，仍失败才 fail-closed。
            if (exc.code in (408, 425, 429) or exc.code >= 500) and attempt == 0:
                last_exc = exc
                time.sleep(5.0)
                continue
            raise ModelUnavailable("model_call_failed", f"LLM endpoint returned HTTP {exc.code}",
                                   cause_type="HTTPError", retryable=exc.code in (408, 425, 429) or exc.code >= 500) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            last_exc = exc
            if attempt == 0:
                time.sleep(1.5)
                continue
    if payload is None:
        exc = last_exc
        raise ModelUnavailable("model_timeout" if "timed out" in str(exc).lower() else "model_call_failed",
                               f"LLM endpoint is not reachable: {exc}", cause_type=type(exc).__name__) from exc
    try:
        decoded = json.loads(payload.decode("utf-8"))
        content = decoded["choices"][0]["message"].get("content")
    except (ValueError, KeyError, IndexError, TypeError) as exc:
        raise ModelUnavailable("model_call_failed",
                               "LLM endpoint returned a response without choices[0].message.content",
                               cause_type=type(exc).__name__) from exc
    if not isinstance(content, str):
        raise ModelUnavailable("model_call_failed", "LLM endpoint returned non-text content")
    return content.strip()
