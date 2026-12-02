"""Real multimodal call (no mock): runs only when the vision endpoint is configured.

CI without credentials reports an **explicit declared skip**, never a fake pass.
"""
from __future__ import annotations

import pytest

from fallback import model_reader, page_image


def test_real_vision_call_reads_a_rendered_page():
    cfg = model_reader.vision_config_from_env()
    if cfg is None:
        pytest.skip("RECRUITMENT_VISION_* not configured: real model call not run (declared skip, not a pass)")
    pdf = "corpus/synthetic/image_only_1.pdf"
    record = page_image.render_page(pdf, 1, dpi=100)
    prompt = model_reader.load_prompt().replace(model_reader.PAGE_PLACEHOLDER, "1")
    text = model_reader.make_http_model_call()(prompt, record["png_path"])
    assert isinstance(text, str)
    assert len(text.strip()) >= 30, "a real model reading must contain some transcribed text"
