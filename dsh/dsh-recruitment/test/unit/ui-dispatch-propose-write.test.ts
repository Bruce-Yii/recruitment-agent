// recruitment_ui_dispatch / propose_write 的严格 fail-closed 单测（全程零写库、不连模型）。
// 覆盖：9 类 intent 合法草稿 + 不可逆 intent 的 details 四要素强校验 + 非法 UUID / 缺业务字段 /
// summary / details 越界 / 未知 intent / 未知字段一律 INVALID_ARGS。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  normalizeUiAction,
  validateWriteProposal,
  type UiWriteIntent,
  type UiWriteProposal,
  type UiWriteSummaryItem,
} from '../../src/tools/ui-dispatch.ts'
import { RecruitmentToolError } from '../../src/tools/errors.ts'

const APP = '11111111-1111-4111-8111-000000000701'
const INTERVIEWER = '11111111-1111-4111-8111-000000000104'
const JOB = '22222222-2222-4222-8222-000000000201'
const RUBRIC_VERSION = '33333333-3333-4333-8333-000000000301'
const INTERVIEW = '44444444-4444-4444-8444-000000000401'
const CONFIG = '55555555-5555-4555-8555-000000000501'

const SUMMARY: readonly UiWriteSummaryItem[] = [
  { label: '候选人', value: '演示候选人-张样例' },
  { label: '岗位', value: '后端工程师（演示）' },
]

const DETAILS: readonly UiWriteSummaryItem[] = [
  { label: '操作对象', value: '演示候选人-张样例的正式决策' },
  { label: '具体变更', value: '记录为拟录用并通知用人部门' },
  { label: '核心依据', value: '面试评价与岗位标准一致' },
  { label: '影响范围', value: '仅该候选人的录用流程' },
]

const IRREVERSIBLE = new Set<UiWriteIntent>([
  'decision_record', 'job_rubric_approve', 'email_send', 'scorecard_submit', 'org_config_disable',
])

/** 默认给不可逆 intent 附上合法 details；传 null 表示故意省略。 */
function base(
  intent: UiWriteIntent,
  payload: Record<string, unknown>,
  details: readonly UiWriteSummaryItem[] | null | undefined = undefined,
): UiWriteProposal {
  const chosen = details === undefined ? (IRREVERSIBLE.has(intent) ? DETAILS : undefined) : (details ?? undefined)
  return {
    intent,
    application_id: APP,
    title: '确认执行',
    summary: SUMMARY,
    ...(chosen === undefined ? {} : { details: chosen }),
    fallback_modal: intent === 'screening_decide' ? 'screening' : undefined,
    payload,
  } as UiWriteProposal
}

function expectInvalid(fn: () => unknown, message: string): void {
  assert.throws(
    fn,
    (error: unknown) => error instanceof RecruitmentToolError && error.code === 'INVALID_ARGS',
    message,
  )
}

function expectInvalidNaming(fn: () => unknown, label: string): void {
  assert.throws(
    fn,
    (error: unknown) => error instanceof RecruitmentToolError
      && error.code === 'INVALID_ARGS'
      && error.message.includes(label),
    `错误 detail 必须点名「${label}」`,
  )
}

test('5 类既有 intent 合法用例全部通过并保留业务字段', () => {
  const cases: Array<[UiWriteIntent, Record<string, unknown>, Record<string, unknown>]> = [
    ['screening_decide', { decision: 'PASS', rationale: '工作与教育经历符合标准' }, { decision: 'PASS', rationale: '工作与教育经历符合标准' }],
    ['stage_advance', { target_stage: 'S8' }, { target_stage: 'S8' }],
    ['candidate_constraint', { constraint_kind: 'PIN', constraint_text: '二面重点追问带团队细节' }, { constraint_kind: 'PIN', constraint_text: '二面重点追问带团队细节' }],
    ['interview_schedule', {
      interviewer_id: INTERVIEWER,
      scheduled_start: '2026-11-23T10:00:00+08:00',
      scheduled_end: '2026-11-23T11:00:00+08:00',
      round_number: 2,
      timezone: 'Asia/Shanghai',
    }, {
      interviewer_id: INTERVIEWER,
      scheduled_start: '2026-11-23T10:00:00+08:00',
      scheduled_end: '2026-11-23T11:00:00+08:00',
      round_number: 2,
      timezone: 'Asia/Shanghai',
    }],
    ['decision_record', { final_outcome: 'HIRE' }, { final_outcome: 'HIRE' }],
  ]
  for (const [intent, payload, expected] of cases) {
    const parsed = normalizeUiAction({ action: 'propose_write', label: '待确认', proposal: base(intent, payload) })
    assert.equal(parsed.action, 'propose_write')
    assert.equal(parsed.proposal?.intent, intent)
    assert.equal(parsed.proposal?.application_id, APP)
    assert.deepEqual(parsed.proposal?.summary, SUMMARY)
    assert.deepEqual(parsed.proposal?.payload, expected)
    if (intent === 'decision_record') assert.deepEqual(parsed.proposal?.details, DETAILS)
  }
})

test('非法 UUID / 未知 intent / 未知字段 fail-closed', () => {
  expectInvalid(() => normalizeUiAction({ action: 'propose_write' }), 'proposal 必填')
  expectInvalid(() => normalizeUiAction({ action: 'propose_write', proposal: base('screening_decide', { decision: 'PASS' }), route: 'talent' }), '不得混用 route')
  expectInvalid(() => normalizeUiAction({ action: 'suggest_action', modal: 'screening', label: '去初筛', proposal: base('screening_decide', { decision: 'PASS' }) }), '只有 propose_write 允许 proposal')
  expectInvalid(() => validateWriteProposal({ ...base('screening_decide', { decision: 'PASS' }), application_id: 'not-a-uuid' }), '非法 application UUID')
  expectInvalid(() => validateWriteProposal({ ...base('screening_decide', { decision: 'PASS' }), intent: 'unknown' }), '未知 intent')
  expectInvalid(() => validateWriteProposal({ ...base('screening_decide', { decision: 'PASS' }), extra: true }), 'proposal 未知字段')
  expectInvalid(() => validateWriteProposal(base('screening_decide', { decision: 'PASS', unexpected: 1 })), 'payload 未知字段')
})

test('title / summary 越界与机器码 fail-closed', () => {
  const ok = base('screening_decide', { decision: 'PASS' })
  expectInvalid(() => validateWriteProposal({ ...ok, title: '' }), '空 title')
  expectInvalid(() => validateWriteProposal({ ...ok, title: '一'.repeat(25) }), 'title >24')
  expectInvalid(() => validateWriteProposal({ ...ok, title: '11111111-1111-4111-8111-000000000701' }), 'title UUID')
  expectInvalid(() => validateWriteProposal({ ...ok, summary: [{ label: '候选人', value: '张三' }] }), 'summary <2')
  expectInvalid(() => validateWriteProposal({ ...ok, summary: Array.from({ length: 5 }, () => ({ label: '键', value: '值' })) }), 'summary >4')
  expectInvalid(() => validateWriteProposal({ ...ok, summary: [{ label: '一'.repeat(13), value: '值' }, { label: '键', value: '值' }] }), 'label >12')
  expectInvalid(() => validateWriteProposal({ ...ok, summary: [{ label: '键', value: '值'.repeat(49) }, { label: '键', value: '值' }] }), 'value >48')
  expectInvalid(() => validateWriteProposal({
    ...ok,
    summary: [{ label: '候选人', value: APP }, { label: '岗位', value: '后端' }],
  }), 'summary UUID')
  expectInvalid(() => validateWriteProposal({ ...ok, summary: [{ label: '候选人', value: 'PASS' }, { label: '岗位', value: '后端' }] }), 'summary 机器码')
  expectInvalid(() => validateWriteProposal({ ...ok, tone: 'warning' }), 'tone 非法')
  expectInvalid(() => validateWriteProposal({ ...ok, fallback_modal: 'unknown' }), 'fallback_modal 非法')
})

test('各 intent 缺业务字段 / 枚举错误 fail-closed', () => {
  expectInvalid(() => validateWriteProposal(base('screening_decide', {})), '缺 decision')
  expectInvalid(() => validateWriteProposal(base('screening_decide', { decision: 'MAYBE' })), 'decision 非法')
  expectInvalid(() => validateWriteProposal(base('stage_advance', {})), '缺 target_stage')
  expectInvalid(() => validateWriteProposal(base('stage_advance', { target_stage: ' ' })), '空 target_stage')
  expectInvalid(() => validateWriteProposal(base('candidate_constraint', { constraint_kind: 'PIN' })), '缺 constraint_text')
  expectInvalid(() => validateWriteProposal(base('candidate_constraint', { constraint_kind: 'OTHER', constraint_text: '内容' })), 'constraint_kind 非法')
  expectInvalid(() => validateWriteProposal(base('decision_record', {})), '缺 final_outcome')
  expectInvalid(() => validateWriteProposal(base('decision_record', { final_outcome: 'MAYBE' })), 'final_outcome 非法')
  expectInvalid(() => validateWriteProposal(base('interview_schedule', { interviewer_id: INTERVIEWER })), '缺时间')
  expectInvalid(() => validateWriteProposal(base('interview_schedule', {
    interviewer_id: 'not-a-uuid',
    scheduled_start: '2026-11-23T10:00:00+08:00',
    scheduled_end: '2026-11-23T11:00:00+08:00',
  })), 'interviewer 非 UUID')
  expectInvalid(() => validateWriteProposal(base('interview_schedule', {
    interviewer_id: INTERVIEWER,
    scheduled_start: '2026-11-23T10:00:00',
    scheduled_end: '2026-11-23T11:00:00',
  })), '时间缺时区偏移')
  expectInvalid(() => validateWriteProposal(base('interview_schedule', {
    interviewer_id: INTERVIEWER,
    scheduled_start: '2026-11-23T11:00:00+08:00',
    scheduled_end: '2026-11-23T10:00:00+08:00',
  })), '结束早于开始')
  expectInvalid(() => validateWriteProposal(base('interview_schedule', {
    interviewer_id: INTERVIEWER,
    scheduled_start: '2026-11-23T10:00:00+08:00',
    scheduled_end: '2026-11-23T11:00:00+08:00',
    timezone: 'Not/AZone',
  })), '非法 IANA 时区')
})

test('4 个新不可逆 intent：合法 proposal（含 details 四要素）全部通过', () => {
  const cases: Array<[UiWriteIntent, Record<string, unknown>, Record<string, unknown>]> = [
    ['job_rubric_approve', {
      job_id: JOB, rubric_version_id: RUBRIC_VERSION, approval_note: '评分维度经复核可正式启用',
    }, {
      job_id: JOB, rubric_version_id: RUBRIC_VERSION, approval_note: '评分维度经复核可正式启用',
    }],
    ['email_send', {
      template_key: 'INTERVIEW_INVITE', recipient: 'hr@example.com', subject: '面试邀请确认',
      body_preview: '您好，确认您的面试安排如下…',
    }, {
      template_key: 'INTERVIEW_INVITE', recipient: 'hr@example.com', subject: '面试邀请确认',
      body_preview: '您好，确认您的面试安排如下…',
    }],
    ['scorecard_submit', {
      interview_id: INTERVIEW, overall: '符合岗位要求', dimensions: { 技术: '达标', 协作: '良好' },
      transcript_basis: '二面转写', rationale: '技术方案与协作表现均达标',
    }, {
      interview_id: INTERVIEW, overall: '符合岗位要求', dimensions: { 技术: '达标', 协作: '良好' },
      transcript_basis: '二面转写', rationale: '技术方案与协作表现均达标',
    }],
    ['org_config_disable', {
      config_kind: 'team', config_id: CONFIG, reason: '团队已合并，旧配置不再使用',
    }, {
      config_kind: 'team', config_id: CONFIG, reason: '团队已合并，旧配置不再使用',
    }],
  ]
  for (const [intent, payload, expected] of cases) {
    const parsed = normalizeUiAction({ action: 'propose_write', label: '待确认', proposal: base(intent, payload) })
    assert.equal(parsed.action, 'propose_write')
    assert.equal(parsed.proposal?.intent, intent)
    assert.deepEqual(parsed.proposal?.details, DETAILS)
    assert.deepEqual(parsed.proposal?.payload, expected)
  }
})

test('不可逆 intent 缺「影响范围」→ 拒绝且错误 detail 点名该 label', () => {
  // 保持 4 条（先过条数校验），但用「备注」顶替「影响范围」，专门验证缺 label 的点名。
  const missing = [...DETAILS.filter((item) => item.label !== '影响范围'), { label: '备注', value: '仅作占位' }]
  expectInvalidNaming(
    () => validateWriteProposal(base('job_rubric_approve', { job_id: JOB }, missing)),
    '影响范围',
  )
  expectInvalidNaming(
    () => validateWriteProposal(base('decision_record', { final_outcome: 'REJECT' }, missing)),
    '影响范围',
  )
})

test('不可逆 intent 缺 details / details 越界 fail-closed', () => {
  const emailPayload = { template_key: 'INTERVIEW_INVITE', recipient: 'hr@example.com' }
  expectInvalid(() => validateWriteProposal(base('email_send', emailPayload, null)), '缺 details')
  expectInvalid(() => validateWriteProposal(base('email_send', emailPayload, DETAILS.slice(0, 3))), 'details <4')
  expectInvalid(() => validateWriteProposal(base('email_send', emailPayload, [
    ...DETAILS,
    { label: '备注', value: '补充' }, { label: '备注2', value: '补充2' }, { label: '备注3', value: '补充3' },
  ])), 'details >6')
  expectInvalid(() => validateWriteProposal(base('email_send', emailPayload,
    DETAILS.map((item) => ({ label: item.label, value: '长'.repeat(121) })))), 'details value >120')
})

test('email_send.template_key 必填且枚举合法；subject 只是可选展示键', () => {
  const ok = base('email_send', { template_key: 'OFFER', recipient: 'hr@example.com' })
  assert.deepEqual(validateWriteProposal(ok).payload, { template_key: 'OFFER', recipient: 'hr@example.com' })
  expectInvalid(() => validateWriteProposal(base('email_send', { recipient: 'hr@example.com' })), '缺 template_key')
  expectInvalid(() => validateWriteProposal(base('email_send', {
    template_key: 'WELCOME', recipient: 'hr@example.com',
  })), 'template_key 非法')
  // subject 不发送：即使不传也通过。
  assert.equal('subject' in validateWriteProposal(ok).payload, false)
})

test('scorecard_submit.dimensions 只做形状校验（1..40 键、字符串值 ≤40）', () => {
  const ok = base('scorecard_submit', {
    interview_id: INTERVIEW, overall: '符合岗位要求', dimensions: { 技术: '达标' }, transcript_basis: '二面转写',
  })
  assert.deepEqual(validateWriteProposal(ok).payload, {
    interview_id: INTERVIEW, overall: '符合岗位要求', dimensions: { 技术: '达标' }, transcript_basis: '二面转写',
  })
  expectInvalid(() => validateWriteProposal(base('scorecard_submit', {
    interview_id: INTERVIEW, overall: '符合岗位要求', dimensions: {},
  })), 'dimensions 空对象')
  expectInvalid(() => validateWriteProposal(base('scorecard_submit', {
    interview_id: INTERVIEW, overall: '符合岗位要求', dimensions: { 技术: ['达标'] },
  })), 'dimensions 值非字符串')
  expectInvalid(() => validateWriteProposal(base('scorecard_submit', {
    interview_id: INTERVIEW, overall: '符合岗位要求', dimensions: { 技术: '长'.repeat(41) },
  })), 'dimensions 值 >40')
  expectInvalid(() => validateWriteProposal(base('scorecard_submit', {
    interview_id: INTERVIEW, overall: '符合岗位要求', dimensions: Object.fromEntries(
      Array.from({ length: 41 }, (_, i) => [`k${i}`, '值']),
    ),
  })), 'dimensions >40 键')
  expectInvalid(() => validateWriteProposal(base('scorecard_submit', {
    interview_id: INTERVIEW, overall: '符合岗位要求', transcript_basis: '长'.repeat(41),
  })), 'transcript_basis >40')
})

test('job_rubric_approve 无 application_id 但带 job_id → 通过', () => {
  const proposal = {
    ...base('job_rubric_approve', { job_id: JOB }),
    application_id: undefined,
  } as UiWriteProposal
  delete (proposal as { application_id?: string }).application_id
  const parsed = validateWriteProposal(proposal)
  assert.equal(parsed.intent, 'job_rubric_approve')
  assert.equal(parsed.application_id, undefined)
  assert.deepEqual(parsed.payload, { job_id: JOB })
  assert.deepEqual(parsed.details, DETAILS)
})

test('org_config_disable config_kind 非法 → 拒绝', () => {
  expectInvalid(() => validateWriteProposal(base('org_config_disable', {
    config_kind: 'department', config_id: CONFIG, reason: '不再使用',
  })), 'config_kind 非法')
})

test('scorecard_submit 缺 interview_id → 拒绝', () => {
  expectInvalid(() => validateWriteProposal(base('scorecard_submit', {
    overall: '符合要求', rationale: '表现稳定',
  })), '缺 interview_id')
})

test('可逆 intent candidate_constraint 不需要 details，行为不变', () => {
  const proposal = base('candidate_constraint', { constraint_kind: 'HANDOFF', constraint_text: '二面追问项目细节' })
  assert.equal('details' in proposal, false)
  const parsed = validateWriteProposal(proposal)
  assert.equal(parsed.intent, 'candidate_constraint')
  assert.equal(parsed.details, undefined)
  assert.deepEqual(parsed.payload, { constraint_kind: 'HANDOFF', constraint_text: '二面追问项目细节' })
})
