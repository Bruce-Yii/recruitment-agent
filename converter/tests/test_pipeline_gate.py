import json
import pytest

from src import pipeline


def _extracted(pages, status="EXTRACTED"):
    return {"status": status, "reason": "ok", "media_type": "application/pdf",
            "source_sha256": "a" * 64, "page_count": len(pages), "pages": pages,
            "planned_vision_pages": [], "actual_vision_pages": [], "elapsed_ms": 1}


def _field(value, quote, page):
    return {"value": value, "quote": quote, "page": page}


def test_validate_and_gate_ready_when_all_core_fields_native_and_quote_present():
    pages = [{"page": 1, "source": "native", "text": "张三 13800138000 zhangsan@example.com"}]
    llm = {"is_resume": True, "candidate": {
        "name": _field("张三", "张三", 1),
        "phone": _field("13800138000", "13800138000", 1),
        "email": _field("zhangsan@example.com", "zhangsan@example.com", 1),
        "education": [], "work_experience": [], "skills": []}}
    out = pipeline.validate_and_gate(_extracted(pages), llm)
    assert out["terminal_state"] == "READY"
    assert out["candidate"]["phone"]["source"] == "native"


def test_validate_and_gate_pending_when_any_core_field_came_from_vision():
    pages = [{"page": 1, "source": "vision", "text": "Sandra 9988774455 sandra@example.com"}]
    llm = {"is_resume": True, "candidate": {
        "name": _field("Sandra", "Sandra", 1),
        "phone": _field("9988774455", "9988774455", 1),
        "email": _field("sandra@example.com", "sandra@example.com", 1)}}
    out = pipeline.validate_and_gate(_extracted(pages), llm)
    assert out["terminal_state"] == "PENDING_REVIEW"
    assert out["candidate"]["phone"]["source"] == "vision"


def test_validate_and_gate_rejects_quote_not_in_page_text():
    pages = [{"page": 1, "source": "native", "text": "张三 13800138000"}]
    llm = {"is_resume": True, "candidate": {
        "name": _field("张三", "张三", 1),
        "phone": _field("13800138000", "13800138000", 1),
        "email": _field("fake@example.com", "fake@example.com", 1)}}
    out = pipeline.validate_and_gate(_extracted(pages), llm)
    assert out["terminal_state"] == "PENDING_REVIEW"
    assert any(e["field"] == "email" and e["reason"] == "quote_not_in_page_text"
               for e in out["validation"]["errors"])


def test_validate_and_gate_non_resume_and_unreadable():
    pages = [{"page": 1, "source": "native", "text": "产品需求文档"}]
    out = pipeline.validate_and_gate(_extracted(pages), {"is_resume": False, "non_resume_reason": "PRD"})
    assert out["terminal_state"] == "NON_RESUME"
    out = pipeline.validate_and_gate(_extracted([], status="UNREADABLE"), {"is_resume": False})
    assert out["terminal_state"] == "UNREADABLE"


def test_parse_with_llm_fails_closed_without_configuration(monkeypatch):
    from fallback import model_reader
    monkeypatch.setattr(model_reader, "vision_config_from_env", lambda env=None: None)
    with pytest.raises(pipeline.PipelineError) as exc:
        pipeline.parse_with_llm([{"page": 1, "source": "native", "text": "x" * 300}])
    assert exc.value.code == "LLM_UNAVAILABLE"

def test_ready_with_native_phone_only():
    """只有原生手机、没有邮箱 -> READY（缺一个联系方式不算错）。"""
    pages = [{"page": 1, "source": "native", "text": "张三 13800138000 后端工程师"}]
    llm = {"is_resume": True, "candidate": {
        "name": _field("张三", "张三", 1),
        "phone": _field("13800138000", "13800138000", 1),
        "email": None}}
    out = pipeline.validate_and_gate(_extracted(pages), llm)
    assert out["terminal_state"] == "READY"
    assert out["candidate"]["email"] is None
    assert out["candidate"]["phone"]["source"] == "native"
    assert [e for e in out["validation"]["errors"] if e.get("field") in ("phone", "email")] == []


def test_ready_with_native_email_only():
    """只有原生邮箱、没有手机 -> READY。"""
    pages = [{"page": 1, "source": "native", "text": "李四 lisi@example.com 产品经理"}]
    llm = {"is_resume": True, "candidate": {
        "name": _field("李四", "李四", 1),
        "phone": None,
        "email": _field("lisi@example.com", "lisi@example.com", 1)}}
    out = pipeline.validate_and_gate(_extracted(pages), llm)
    assert out["terminal_state"] == "READY"
    assert out["candidate"]["phone"] is None
    assert out["candidate"]["email"]["source"] == "native"
    assert [e for e in out["validation"]["errors"] if e.get("field") in ("phone", "email")] == []
