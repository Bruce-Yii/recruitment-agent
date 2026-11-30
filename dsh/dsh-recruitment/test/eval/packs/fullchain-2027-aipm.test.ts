// 2027 届本科校招 AI 产品经理 6 阶段全链路测评集契约单测：
// 直接调用产品真实校验函数 validateDimensions() 与 validateBriefText()，
// 确保 Step 1–Step 6 所有 JSON 与长篇逐字稿在 CI 中持续保持零漂移。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { validateBriefText } from '../../../src/domain/interview-brief.ts'
import { validateDimensions } from '../../../src/tools/screening-evaluate.ts'

const PACK_ROOT = join(dirname(fileURLToPath(import.meta.url)), 'fullchain-2027-aipm')

function readJson(relPath: string): Record<string, any> {
  const raw = readFileSync(join(PACK_ROOT, relPath), 'utf-8')
  assert.equal(raw.includes('证据'), false, `${relPath} 不得出现禁用 UI 词`)
  return JSON.parse(raw)
}

describe('2027 届本科校招 AI PM 全链路测评集（Step 1–Step 6 生产契约校验）', () => {
  test('Step 1：5 套 2027 校招 AI PM 岗标全部通过产品 validateDimensions() 零违规，且无社招年限门槛', () => {
    const step01 = readJson('step01-job-and-rubric-2027-campus.json')
    assert.equal(step01.real_world_job_packs.length, 5)
    for (const job of step01.real_world_job_packs) {
      const violations = validateDimensions(job.rubric.dimensions)
      assert.deepEqual(violations, [], `岗位 ${job.code} 岗标存在 R-VAL 违规: ${JSON.stringify(violations)}`)
      for (const dim of job.rubric.dimensions) {
        assert.notEqual(
          dim.field,
          'timeline.covered_months_closed',
          `2027 校招岗位 ${job.code} 不得包含社招全职年限机械门槛`,
        )
      }
    }
    assert.equal(step01.job_draft_eval_cases.length, 6)
    assert.equal(step01.lifecycle_and_immutability_cases.length, 3)
    assert.equal(step01.r_val_negative_cases.length, 8)
  })

  test('Step 2 & Step 3：本地简历分档、P1 解析/S6 归并与 S7 初筛三态用例结构完整', () => {
    const step02 = readJson('step02-resume-intake-and-parse-2027-campus.json')
    assert.equal(step02.local_corpus_stratification_plan.buckets.length, 4)
    assert.equal(step02.p1_parse_and_sniff_eval_cases.length, 6)
    assert.equal(step02.s6_intake_identity_and_version_cases.length, 7)

    const step03 = readJson('step03-screening-2027-campus.json')
    assert.equal(step03.golden_screening_cases.length, 8)
    assert.equal(step03.criterion_override_cases.length, 2)
    assert.equal(step03.followup_question_quality_rubric.length, 4)
    assert.equal(step03.s7_negative_guardrails.length, 4)
  })

  test('Step 4：4 份事前 Brief 全部通过产品 validateBriefText()，3 条负向反例精准命中对应错误码', () => {
    const step04 = readJson('step04-scheduling-and-briefs-2027-campus.json')
    assert.equal(step04.interviewer_pre_briefs.length, 4)
    for (const brief of step04.interviewer_pre_briefs) {
      const res = validateBriefText(brief.briefing_md)
      assert.equal(res.ok, true, `Brief ${brief.brief_id} 未通过 validateBriefText: ${JSON.stringify(res)}`)
    }
    assert.equal(step04.negative_brief_guardrails.length, 3)
    for (const neg of step04.negative_brief_guardrails) {
      const res = validateBriefText(neg.bad_briefing_md)
      assert.equal(res.ok, false, `负向用例 ${neg.case_id} 应被 validateBriefText 拦截`)
      if (!res.ok) {
        assert.equal(res.code, neg.expected_error_code)
      }
    }
  })

  test('Step 5：4 份长篇口语逐字稿均存在、无禁用词且含 >=20 轮时间戳对话', () => {
    const step05 = readJson('step05-transcripts/step05-transcript-and-verify-2027-campus.json')
    assert.equal(step05.transcripts.length, 4)
    assert.equal(step05.s9_eval_cases.length, 6)
    for (const t of step05.transcripts) {
      const text = readFileSync(join(PACK_ROOT, 'step05-transcripts', t.file), 'utf-8')
      assert.equal(text.includes('证据'), false, `逐字稿 ${t.file} 不得出现禁用 UI 词`)
      const turns = text.match(/\*\*\[\d{2}:\d{2}:\d{2}\]/g) ?? []
      assert.ok(turns.length >= 20, `逐字稿 ${t.file} 对话轮次不足: ${turns.length}`)
    }
  })

  test('Step 6：4 位候选人 BARS 面评维度键与 Step 1 AIPM-2027-GEN-001 岗标严格一致，且满足 SC-32/REJECT 规则', () => {
    const step01 = readJson('step01-job-and-rubric-2027-campus.json')
    const genJob = step01.real_world_job_packs.find((j: any) => j.code === 'AIPM-2027-GEN-001')
    assert.ok(genJob, 'Step 1 缺少 AIPM-2027-GEN-001')
    const rubricKeys = new Set<string>(genJob.rubric.dimensions.map((d: any) => d.key))
    const expectedItemKeys = new Set<string>([...rubricKeys, 'transcript_basis'])

    const step06 = readJson('step06-scorecards-and-decisions-2027-campus.json')
    assert.equal(step06.candidate_scorecards_and_decisions.length, 4)
    assert.equal(step06.horizontal_ranking_pk.expected_ranking.length, 4)
    assert.equal(step06.s10_negative_guardrails.length, 6)

    for (const cand of step06.candidate_scorecards_and_decisions) {
      const p = cand.scorecard_progress
      assert.equal(p.required, p.submitted + p.waived + p.pending)
      for (const sc of cand.round_scorecards) {
        assert.deepEqual(new Set(Object.keys(sc.items)), expectedItemKeys)
        for (const k of rubricKeys) {
          const item = sc.items[k]
          if (sc.overall === 'ADVANCE') {
            assert.notEqual(item.assessment, 'NOT_OBSERVED')
          }
          if (item.assessment === 'MET') {
            assert.ok(typeof item.basis === 'string' && item.basis.trim().length > 0)
          }
        }
        if (sc.overall === 'REJECT') {
          assert.ok(Array.isArray(sc.reject_reasons) && sc.reject_reasons.length >= 1)
          for (const rr of sc.reject_reasons) {
            assert.equal(sc.items[rr.dimension_key]?.assessment, 'NOT_MET')
          }
        }
      }
    }
  })
})
