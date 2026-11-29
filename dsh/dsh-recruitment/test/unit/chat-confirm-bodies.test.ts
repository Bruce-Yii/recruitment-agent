// 对话确认卡：details 渲染数据源 + 4 个新增 intent 的 body 构造（纯函数级，零网络/零 DOM）。
// 不连真库、不连宿主：只测「确认点击后真正会发出去的 body 形状」与「缺字段零写入」。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  MISSING_INFO_TEXT,
  buildEmailPreviewChatBody,
  buildEmailSendChatBody,
  buildOrgConfigDisableChatBody,
  buildRubricApproveChatBody,
  buildScorecardFormQuery,
  buildScorecardSubmitChatBody,
  findConfigRecordVersion,
  matchEmailTemplateKey,
  selectConfirmDetails,
} from '../../src/app/chat-confirm-bodies.ts'
import type {
  AgentUiWriteIntent,
  AgentUiWriteProposal,
  AgentUiWriteProposalPayload,
} from '../../src/app/api.ts'

const JOB = '11111111-1111-4111-8111-000000000001'
const RUBRIC = '11111111-1111-4111-8111-000000000002'
const APP = '11111111-1111-4111-8111-000000000003'
const INTERVIEW = '11111111-1111-4111-8111-000000000004'
const CONFIG = '11111111-1111-4111-8111-000000000005'

function proposal(
  intent: AgentUiWriteIntent,
  payload: AgentUiWriteProposalPayload,
  overrides: Partial<AgentUiWriteProposal> = {},
): AgentUiWriteProposal {
  return {
    intent,
    application_id: APP,
    title: '确认执行',
    summary: [
      { label: '操作', value: '确认操作' },
      { label: '对象', value: '候选人档案' },
    ],
    payload,
    ...overrides,
  }
}

test('details 渲染：四要素逐条返回，label/value 原样（区块由 app-chat-confirm-details 承载）', () => {
  const details = [
    { label: '操作对象', value: '岗位「高级工程师」v3 评分标准' },
    { label: '具体变更', value: '批准该版本并把 current 指针指向它' },
    { label: '核心依据', value: '招聘负责人已逐条核对评分项' },
    { label: '影响范围', value: '后续初筛/终审都按该版本评' },
  ]
  const rows = selectConfirmDetails(proposal('job_rubric_approve', {}, { details, application_id: undefined }))
  assert.deepEqual(rows, details)
  assert.deepEqual(rows.map((row) => row.label), ['操作对象', '具体变更', '核心依据', '影响范围'])
  assert.equal(selectConfirmDetails(proposal('stage_advance', {})).length, 0)
})

test('job_rubric_approve：body 只有 {job_id, rubric_version_id, reason?}，approval_note → reason，无缺省瞎传', () => {
  const built = buildRubricApproveChatBody(proposal('job_rubric_approve', {
    job_id: JOB,
    rubric_version_id: RUBRIC,
    approval_note: '已核对评分项',
  }, { application_id: undefined }))
  assert.equal(built.ok, true)
  if (!built.ok) return
  assert.deepEqual(built.body, {
    job_id: JOB,
    rubric_version_id: RUBRIC,
    reason: '已核对评分项',
  })
  assert.deepEqual(Object.keys(built.body).sort(), ['job_id', 'reason', 'rubric_version_id'])

  const noNote = buildRubricApproveChatBody(proposal('job_rubric_approve', {
    job_id: JOB, rubric_version_id: RUBRIC,
  }))
  assert.equal(noNote.ok, true)
  if (noNote.ok) assert.deepEqual(Object.keys(noNote.body).sort(), ['job_id', 'rubric_version_id'])

  const missing = buildRubricApproveChatBody(proposal('job_rubric_approve', { job_id: JOB }))
  assert.equal(missing.ok, false)
  if (!missing.ok) assert.equal(missing.reasonText, MISSING_INFO_TEXT)
})

test('email_send：预览只读零写入；发送 body 只给业务语义 + template_key + confirmation_text', () => {
  const preview = buildEmailPreviewChatBody({
    applicationId: APP,
    templateKey: 'INTERVIEW_INVITE',
  })
  assert.equal(preview.ok, true)
  if (preview.ok) {
    assert.deepEqual(preview.body, {
      application_id: APP,
      template_key: 'INTERVIEW_INVITE',
      preview_only: true,
    })
  }

  const send = buildEmailSendChatBody({
    applicationId: APP,
    templateKey: 'SCREENING_RESULT',
    confirmationText: '确认发送初筛结果邮件',
  })
  assert.equal(send.ok, true)
  if (send.ok) {
    assert.deepEqual(send.body, {
      application_id: APP,
      template_key: 'SCREENING_RESULT',
      confirmation_text: '确认发送初筛结果邮件',
    })
    for (const forbidden of ['to', 'subject', 'body', 'recipient', 'idempotency_key', 'recipient_ref']) {
      assert.equal(Object.hasOwn(send.body, forbidden), false, `不得上送 ${forbidden}`)
    }
  }

  const noTemplate = buildEmailSendChatBody({ applicationId: APP, confirmationText: '确认' })
  assert.equal(noTemplate.ok, false)
  if (!noTemplate.ok) assert.equal(noTemplate.reasonText, MISSING_INFO_TEXT)

  const ambiguous = buildEmailSendChatBody({
    applicationId: APP,
    recipientRef: CONFIG,
    templateKey: 'OFFER',
    confirmationText: '确认',
  })
  assert.equal(ambiguous.ok, false)

  const noConfirmation = buildEmailSendChatBody({ applicationId: APP, templateKey: 'OFFER' })
  assert.equal(noConfirmation.ok, false)
})

test('email_send：预览匹配模板唯一才发送；0/多个匹配一律拒绝，不默认模板', () => {
  const previews = [
    { template_key: 'INTERVIEW_INVITE', subject: '面试邀请 · 张三', body_preview: '张三，您好：这是一封面试邀请。' },
    { template_key: 'SCREENING_RESULT', subject: '初筛结果 · 张三', body_preview: '张三，您好：这是您的初筛结果通知。' },
  ]
  assert.equal(
    matchEmailTemplateKey(previews, '面试邀请 · 张三', '张三，您好：这是一封面试邀请。'),
    'INTERVIEW_INVITE',
  )
  assert.equal(matchEmailTemplateKey(previews, '不存在的标题', ''), undefined)
  assert.equal(
    matchEmailTemplateKey([{ template_key: 'OFFER', subject: '同名' }, { template_key: 'INTERVIEW_INVITE', subject: '同名' }], '同名', ''),
    undefined,
  )
})

test('scorecard_submit：dimensions(字符串值) + transcript_basis 映射成表单提交体，rationale 落到 note', () => {
  const query = buildScorecardFormQuery({ interviewId: INTERVIEW, applicationId: APP })
  assert.equal(query, `interview_id=${INTERVIEW}&application_id=${APP}`)

  const built = buildScorecardSubmitChatBody({
    interviewId: INTERVIEW,
    applicationId: APP,
    overall: 'ADVANCE',
    rubricVersionId: RUBRIC,
    dimensions: { communication: 'MET', ownership: 'NOT_OBSERVED' },
    transcriptBasis: 'TRANSCRIPT',
    rationale: '按转写逐条核对',
    nonce: 'nonce-abc',
    idempotencyKey: 'ui-scorecard-123',
  })
  assert.equal(built.ok, true)
  if (built.ok) {
    assert.deepEqual(built.body, {
      interview_id: INTERVIEW,
      application_id: APP,
      rubric_version_id: RUBRIC,
      dimensions: {
        communication: { assessment: 'MET', note: '按转写逐条核对' },
        ownership: { assessment: 'NOT_OBSERVED', note: '按转写逐条核对' },
      },
      transcript_basis: 'TRANSCRIPT',
      overall: 'ADVANCE',
      nonce: 'nonce-abc',
      idempotency_key: 'ui-scorecard-123',
    })
  }

  const noDimensions = buildScorecardSubmitChatBody({
    interviewId: INTERVIEW, overall: 'ADVANCE', transcriptBasis: 'NO_TRANSCRIPT',
    nonce: 'n', idempotencyKey: 'k',
  })
  assert.equal(noDimensions.ok, false)
  if (!noDimensions.ok) assert.equal(noDimensions.reasonText, MISSING_INFO_TEXT)

  const badOverall = buildScorecardSubmitChatBody({
    interviewId: INTERVIEW, overall: '随便写的', transcriptBasis: 'NO_TRANSCRIPT',
    dimensions: { x: 'MET' }, nonce: 'n', idempotencyKey: 'k',
  })
  assert.equal(badOverall.ok, false)

  const noNonce = buildScorecardSubmitChatBody({
    interviewId: INTERVIEW, overall: 'REJECT', transcriptBasis: 'NO_TRANSCRIPT',
    dimensions: { x: 'MET' }, idempotencyKey: 'k',
  })
  assert.equal(noNonce.ok, false)
})

test('org_config_disable：三类实体 id 键 + expected_record_version + is_active:false；reason 不进 body', () => {
  for (const [kind, idKey] of [['role', 'role_id'], ['team', 'team_id'], ['pipeline', 'pipeline_template_id']] as const) {
    const built = buildOrgConfigDisableChatBody({
      configKind: kind,
      configId: CONFIG,
      expectedRecordVersion: 7,
    })
    assert.equal(built.ok, true)
    if (built.ok) {
      assert.deepEqual(built.body, {
        operation: 'update',
        [idKey]: CONFIG,
        expected_record_version: 7,
        is_active: false,
      })
      assert.equal(Object.hasOwn(built.body, 'reason'), false)
    }
  }
  const noVersion = buildOrgConfigDisableChatBody({ configKind: 'role', configId: CONFIG })
  assert.equal(noVersion.ok, false)
  if (!noVersion.ok) assert.equal(noVersion.reasonText, MISSING_INFO_TEXT)
})

test('org_config_disable：从 /api/config/org 只读投影按 kind+id 取行内 record_version', () => {
  const org = {
    roles: [{ role_id: CONFIG, record_version: 3 }],
    hiring_teams: [{ team_id: CONFIG, record_version: 5 }],
    pipeline_templates: [{ pipeline_template_id: CONFIG, record_version: 9 }],
    record_version: 9,
  }
  assert.equal(findConfigRecordVersion(org, 'role', CONFIG), 3)
  assert.equal(findConfigRecordVersion(org, 'team', CONFIG), 5)
  assert.equal(findConfigRecordVersion(org, 'pipeline', CONFIG), 9)
  assert.equal(findConfigRecordVersion(org, 'pipeline', JOB), undefined)
  assert.equal(findConfigRecordVersion(org, 'other', CONFIG), undefined)
})
