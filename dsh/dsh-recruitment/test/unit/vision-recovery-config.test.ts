/** Issue #165 PR-B：视觉端点配置的 fail-closed 判定（不发起真实调用）。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { isVisionConfigured } from '../../src/tools/vision-recovery.ts'

test('vision endpoint 未配齐时必须判未配置', () => {
  assert.equal(isVisionConfigured({}), false)
  assert.equal(isVisionConfigured({
    RECRUITMENT_VISION_ENDPOINT: 'https://example.invalid/v1',
    RECRUITMENT_VISION_API_KEY: 'k',
  }), false)
  assert.equal(isVisionConfigured({
    RECRUITMENT_VISION_ENDPOINT: 'https://example.invalid/v1',
    RECRUITMENT_VISION_API_KEY: ' ',
    RECRUITMENT_VISION_MODEL: 'm',
  }), false)
})

test('vision endpoint 三项齐全时判已配置', () => {
  assert.equal(isVisionConfigured({
    RECRUITMENT_VISION_ENDPOINT: 'https://example.invalid/v1',
    RECRUITMENT_VISION_API_KEY: 'k',
    RECRUITMENT_VISION_MODEL: 'gpt-6-luna',
  }), true)
})
