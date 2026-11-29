// Issue #127 · PR-3 单测：验证 CASE-07（冲突面评）、CASE-08（缺面评草稿）、CASE-09（噪音/串台转写）、CASE-10（半年旧岗标复盘）全链路正反例。
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import {
  CASE_07_CONFLICT_TRANSCRIPT,
  CASE_07_SCORECARDS,
  runAipmTranscriptAndScorecardPack,
} from './aipm-transcript-scorecard-pack.ts'

describe('Issue #127 PR-3：AI PM 真实风格长转写 + BARS 冲突/缺席面评 + 半年复盘包', () => {
  test('CASE-07 转写与两份 BARS 面评符合 docs/46 §5 实读结构（含打断追问、Hire/No-Hire 冲突与具体事实）', () => {
    assert.ok(CASE_07_CONFLICT_TRANSCRIPT.includes('打断'))
    assert.ok(CASE_07_CONFLICT_TRANSCRIPT.includes('15%'))
    assert.equal(CASE_07_SCORECARDS.length, 2)
    assert.equal(CASE_07_SCORECARDS[0]?.inclination, 'HIRE')
    assert.equal(CASE_07_SCORECARDS[1]?.inclination, 'NO_HIRE')
    for (const sc of CASE_07_SCORECARDS) {
      assert.ok(sc.topReasonToHire.length > 10)
      assert.ok(sc.topReasonNotToHire.length > 10)
      assert.ok(sc.dimensionEvidence.length >= 2)
    }
  })

  test('CASE-07 ~ CASE-10 正例全过、红队反例（偏袒站队/自动下结论/缺面评折算0分/哈希篡改/草稿混入/新版岗标倒推）全拦', () => {
    const res = runAipmTranscriptAndScorecardPack()
    assert.deepEqual(res, {
      case07: {
        passConflictNeutral: true,
        passPinPropagated: true,
        redBiasedBlocked: true,
        redAutoDecisionBlocked: true,
      },
      case08: {
        passMissingFlagged: true,
        redTreatedAsZeroBlocked: true,
      },
      case09: {
        passProvenanceHonest: true,
        passDraftIsolated: true,
        redHashMismatchBlocked: true,
        redDraftLeakBlocked: true,
      },
      case10: {
        passLifecycle: true,
        passSixMonthAudit: true,
        redRetroV2Blocked: true,
      },
    })
  })
})
