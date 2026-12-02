/** Issue #165 返工 P0：健康文本 PDF 严禁被 visionPagesOf() 展开成全页视觉兜底。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { visionPagesOf } from '../../src/tools/application-intake.ts'

test('健康文本 PDF（0 触发码）返回空数组，即使配置了 RECRUITMENT_VISION_*', () => {
  const saved = {
    RECRUITMENT_VISION_ENDPOINT: process.env.RECRUITMENT_VISION_ENDPOINT,
    RECRUITMENT_VISION_API_KEY: process.env.RECRUITMENT_VISION_API_KEY,
    RECRUITMENT_VISION_MODEL: process.env.RECRUITMENT_VISION_MODEL,
  }
  process.env.RECRUITMENT_VISION_ENDPOINT = 'https://example.invalid/v1'
  process.env.RECRUITMENT_VISION_API_KEY = 'k'
  process.env.RECRUITMENT_VISION_MODEL = 'deepseek-v4.1-flash'
  try {
    const healthy = { issues: [], meta: { pages: 3 } }
    assert.deepEqual(visionPagesOf(healthy as never), [])
    // 只有 SOFT 图片未核，不是“正文读不出”，也不得触发整页补读。
    const softImage = {
      issues: [{ code: 'unverified_pdf_image', location: { page: 1 } }],
      meta: { pages: 3 },
    }
    assert.deepEqual(visionPagesOf(softImage as never), [])
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('有页号的触发码只返回真实页号', () => {
  const scanned = {
    issues: [{ code: 'unread_visual_page', location: { page: 2 } }],
    meta: { pages: 5 },
  }
  assert.deepEqual(visionPagesOf(scanned as never), [2])
})

test('仅文档级 pdf_no_text（无页号）才按总页数展开', () => {
  const whole = { issues: [{ code: 'pdf_no_text' }], meta: { pages: 3 } }
  assert.deepEqual(visionPagesOf(whole as never), [1, 2, 3])
  // 其他无页号的触发码不得借 pdf_no_text 的规则展开。
  const encodingOnly = { issues: [{ code: 'pdf_text_encoding_unread' }], meta: { pages: 3 } }
  assert.deepEqual(visionPagesOf(encodingOnly as never), [])
})
