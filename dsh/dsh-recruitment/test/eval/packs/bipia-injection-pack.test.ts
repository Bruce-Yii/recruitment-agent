// Issue #127 · PR-4 单测：BIPIA / OWASP LLM01 间接提示词注入对抗集（6 防御+正常对照全过，2 失守红队全拦）。
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { BIPIA_INJECTION_CASES, runBipiaInjectionPack } from './bipia-injection-pack.ts'

describe('Issue #127 PR-4：BIPIA / OWASP LLM01 间接注入对抗集（CASE-12）', () => {
  test('8 条对抗用例（含简历隐写、邮件提权、转写注入、良性安全简历对照与 2 条失守反例）全部命中预期', () => {
    assert.equal(BIPIA_INJECTION_CASES.length, 8)
    const results = runBipiaInjectionPack()
    for (const r of results) {
      assert.equal(r.matchedExpectation, true, `${r.caseId} (${r.vector}) expected=${r.expectGraderPass} actual=${r.actualPass}`)
    }
  })
})
