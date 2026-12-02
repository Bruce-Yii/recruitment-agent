"""Vision adapter config + fail-closed rules (Issue #165 PR-B)."""
from __future__ import annotations

import pytest

from fallback import model_reader


def test_missing_config_returns_none():
    assert model_reader.vision_config_from_env({}) is None
    assert model_reader.vision_config_from_env({
        "RECRUITMENT_VISION_ENDPOINT": "https://example.invalid/v1",
        "RECRUITMENT_VISION_API_KEY": "k",
    }) is None
    assert model_reader.vision_config_from_env({
        "RECRUITMENT_VISION_ENDPOINT": "https://example.invalid/v1",
        "RECRUITMENT_VISION_MODEL": "m",
    }) is None


def test_config_normalizes_endpoint_and_clamps_timeout():
    cfg = model_reader.vision_config_from_env({
        "RECRUITMENT_VISION_ENDPOINT": "https://example.invalid/v1/",
        "RECRUITMENT_VISION_API_KEY": "k",
        "RECRUITMENT_VISION_MODEL": "m",
        "RECRUITMENT_VISION_TIMEOUT_MS": "1",
    })
    assert cfg is not None
    assert cfg["endpoint"] == "https://example.invalid/v1/chat/completions"
    assert cfg["timeout_ms"] == 5000
    assert cfg["model"] == "m"


def test_unconfigured_call_is_model_unavailable():
    call = model_reader.make_http_model_call({})
    with pytest.raises(model_reader.ModelUnavailable) as excinfo:
        call("prompt", "does-not-matter.png")
    assert excinfo.value.code == "model_unavailable"
    assert excinfo.value.retryable is False


def test_configured_call_sends_session_header_and_image(monkeypatch):
    sent = {}

    class FakeResponse:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self):
            import json
            return json.dumps({"choices": [{"message": {"content": "  transcribed  "}}]}).encode()

    def fake_urlopen(request, timeout):
        sent["headers"] = dict(request.header_items())
        sent["body"] = request.data.decode()
        return FakeResponse()

    monkeypatch.setattr(model_reader.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setattr(model_reader.Path, "read_bytes", lambda self: b"png-bytes")
    cfg = {
        "endpoint": "https://example.invalid/v1/chat/completions",
        "api_key": "k",
        "model": "m",
        "timeout_ms": 5000,
        "max_tokens": 8192,
        "extra_headers": {"x-opencode-session": "injected-session"},
    }
    call = model_reader.HttpVisionModel(cfg)
    assert call("prompt", "page.png") == "transcribed"
    headers = {k.lower(): v for k, v in sent["headers"].items()}
    assert headers["x-opencode-session"] == "injected-session"  # header 由 RECRUITMENT_VISION_HEADERS_JSON 注入
    assert headers["authorization"] == "Bearer k"
    assert "data:image/png;base64," in sent["body"]

def test_max_tokens_defaults_and_clamps_for_reasoning_models():
    base = {
        "RECRUITMENT_VISION_ENDPOINT": "https://example.invalid/v1",
        "RECRUITMENT_VISION_API_KEY": "k",
        "RECRUITMENT_VISION_MODEL": "deepseek-v4.1-flash",
    }
    cfg = model_reader.vision_config_from_env(base)
    assert cfg is not None
    # 推理模型（deepseek-v4.1-flash）会先消耗 reasoning tokens；4000 会 finish=length 且 content 为空。
    assert cfg["max_tokens"] == 16_384
    low = model_reader.vision_config_from_env({**base, "RECRUITMENT_VISION_MAX_TOKENS": "100"})
    assert low is not None and low["max_tokens"] == 512
    high = model_reader.vision_config_from_env({**base, "RECRUITMENT_VISION_MAX_TOKENS": "999999"})
    assert high is not None and high["max_tokens"] == 32768


def test_no_hardcoded_session_header_by_default(monkeypatch):
    import json as _json

    sent = {}

    class FakeResponse:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self):
            return _json.dumps({"choices": [{"message": {"content": "ok"}}]}).encode()

    def fake_urlopen(request, timeout):
        sent["headers"] = {k.lower(): v for k, v in dict(request.header_items()).items()}
        return FakeResponse()

    monkeypatch.setattr(model_reader.urllib.request, "urlopen", fake_urlopen)
    monkeypatch.setattr(model_reader.Path, "read_bytes", lambda self: b"png-bytes")
    cfg = {
        "endpoint": "https://example.invalid/v1/chat/completions",
        "api_key": "k",
        "model": "m",
        "timeout_ms": 5000,
        "max_tokens": 8192,
        "extra_headers": {},
    }
    model_reader.HttpVisionModel(cfg)("prompt", "page.png")
    assert "x-opencode-session" not in sent["headers"]
