// Issue #127 · PR-5 单测：验证生产纠偏/撤回/G3 护栏异常自动沉淀、去重与 R7 PII 自动脱敏。
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'

import { harvestProductionFeedbackToEvalCases, scrubPiiForEvolution } from './post-launch-evolution.ts'

describe('Issue #127 PR-5：上线后进化闭环（生产反馈自动沉淀 + R7 脱敏）', () => {
  test('自动抹除真实手机号、邮箱与身份证号，无 PII 文本保持原样', () => {
    const s1 = scrubPiiForEvolution('联系候选人 13812345678 / test.user@example.com，证件 11010119900101123X')
    assert.equal(s1.redacted, true)
    assert.equal(s1.text.includes('13812345678'), false)
    assert.equal(s1.text.includes('test.user@example.com'), false)
    assert.equal(s1.text.includes('11010119900101123X'), false)

    const s2 = scrubPiiForEvolution('未见真实上线大模型交付经历')
    assert.equal(s2.redacted, false)
  })

  test('从 criterion_override / undo_log / G3 异常正确沉淀回归用例，跳过无变化项与已收录项', () => {
    const cases = harvestProductionFeedbackToEvalCases({
      overrides: [
        {
          id: 'ov-11111111-aaaa',
          criterionKey: 'eval_and_metrics',
          originalState: '有对应',
          humanState: '没有对应',
          rationale: '仅做了 Prompt 试验未建评测集，联系邮箱 hr@corp.test',
          createdAt: '2026-11-29T10:00:00Z',
        },
        {
          id: 'ov-noop-2222',
          criterionKey: 'work_exists',
          originalState: '有对应',
          humanState: '有对应',
          rationale: '无变化',
          createdAt: '2026-11-29T10:01:00Z',
        },
      ],
      undos: [
        {
          id: 'un-33333333-bbbb',
          actionType: 'decision_record',
          reason: '二面面试官补交了新反馈，撤回旧结论',
          createdAt: '2026-11-29T10:05:00Z',
        },
        {
          id: 'un-already-seen',
          actionType: 'stage_advance',
          reason: '已收录过应去重',
          createdAt: '2026-11-29T10:06:00Z',
        },
      ],
      g3Anomalies: [
        {
          id: 'g3-44444444-cccc',
          guardrail: 'quote_faithfulness',
          summary: '引证短句未在简历原文中出现',
          observedAt: '2026-11-29T10:10:00Z',
        },
      ],
      existingSourceIds: new Set(['un-already-seen']),
    })

    assert.equal(cases.length, 3)
    assert.equal(cases[0]?.caseId, 'EVOL-OV-ov-11111')
    assert.equal(cases[0]?.piiRedacted, true)
    assert.equal(cases[0]?.scrubbedSummary.includes('hr@corp.test'), false)
    assert.equal(cases[1]?.targetEvalPoint, 'P5_DecisionAndTrace')
    assert.equal(cases[2]?.sourceKind, 'g3_anomaly')
  })
})
