// Issue #127 · PR-2 单测：
//   1. 验证 3 个真实岗位（AI-PM-001 / AI-PM-SR-002 / BE-ENG-003）岗标 100% 通过产品 validateDimensions()（R-VAL-1..13）；
//   2. 验证 Tier-2 公开匹配切片包（10 例正负样本）真实跑出 tier2_public_benchmark 通过率（彻底消灭 0/0 NO_DATA），
//      且 4 条红队反例（瞎编引证、越权落 decision、扫描件误标 absent、泄露 UUID）全部被真实判分器精准拦截；
//   3. 验证 evaluation-card Markdown 渲染不再输出 undefined/undefined。
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { validateDimensions } from '../../../src/tools/screening-evaluate.ts'
import { formatEvaluationCardMarkdown } from '../evaluation-card.ts'
import { REAL_WORLD_JOB_PACKS } from './real-world-jds.ts'
import { runTier2MatchingPack, TIER2_MATCHING_CASES } from './tier2-matching-pack.ts'

describe('Issue #127 PR-2：真实多岗位岗标 + Tier-2 公开匹配切片包', () => {
  test('3 个真实岗位（AI PM / AI Native 高级 PM / 后端）全部通过产品 validateDimensions() 零违规', () => {
    assert.equal(REAL_WORLD_JOB_PACKS.length, 3)
    for (const job of REAL_WORLD_JOB_PACKS) {
      const violations = validateDimensions(job.rubric.dimensions)
      assert.deepEqual(violations, [], `岗位 ${job.code} 岗标存在 R-VAL 违规: ${JSON.stringify(violations)}`)
      assert.ok(job.sources.length >= 2, `岗位 ${job.code} 必须注明至少 2 个真实调研出处`)
    }
  })

  test('Tier-2 公开匹配切片包 10/10 符合预期（6 正例全过 + 4 红队反例全拦），且 tier2_public_benchmark 不再 0/0', () => {
    assert.equal(TIER2_MATCHING_CASES.length, 10)
    const { card, caseResults } = runTier2MatchingPack('test-pr2-tier2')

    for (const r of caseResults) {
      assert.equal(
        r.matchedExpectation,
        true,
        `用例 ${r.caseId} (${r.jobCode}) 预期 pass=${r.expectGraderPass} 实际=${r.actualGraderPass} failed=${r.failedGraders.join(',')}`,
      )
    }

    const t2 = card.byDataTier.tier2_public_benchmark
    assert.equal(t2.total, 10)
    assert.equal(t2.passed, 10)
    assert.equal(card.passRate, 1)

    const md = formatEvaluationCardMarkdown(card)
    assert.equal(md.includes('undefined/undefined'), false, 'Markdown 渲染不应出现 undefined/undefined')
    assert.ok(md.includes('Real Source Coverage: 10/10 executed'))
  })
})
