// recruitment_ui_dispatch —— UI 调度工具（本工具自身零写库、零外部读取）。
//
// 为什么存在（design/v4/chat-canvas-interaction-spec.md §2/§3.1）：
// 后端 Agent 已经能真实回答招聘问题，但右侧画布无法响应；产品要求"单轨同源"——
// 快捷 pill 与手打一句话走同一条 `/recruitment/agent/turn` 链路，由 Agent 通过本工具
// 表达"要导航到哪 / 页内聚焦哪一块 / 建议用户点哪个动作 / 提一份待确认的写草稿"，
// 服务端校验后转成 SSE `ui_action`，前端只消费、不针对单个按钮硬编码。
//
// 四层动作（严禁混用）：
//   * navigate       —— 明确的空间/对象切换（人才库、岗位、队列、某申请/某岗位）；
//   * focus_section  —— 当前档案/岗位内的对照阅读，保持页面不切走，滚动+短时高亮；
//   * suggest_action —— 可能触发写操作/表单弹窗的场景，在对话气泡里给建议按钮，**不自动弹窗**；
//   * propose_write  —— 参数齐全的写草稿，前端渲染**详尽确认卡**，真人点击后才由写动作执行。
//
// 不可逆 / 对外触达操作（批准岗标、对外发邮件/邀请、正式提交面评、录用/淘汰拍板、停用组织配置）
// 必须走 `propose_write` 且 `details` 覆盖「操作对象 / 具体变更 / 核心依据 / 影响范围」四要素；
// 可逆/草稿类（置顶提醒、交接追问、初筛建议、草稿保存）可直接调用对应写工具。
// 本工具**只校验并回显 UI 意图**，零写库、零外部读取；真正切画布/确认执行由前端消费 SSE。
import type { ReadonlyToolDefinition, TextBlock } from './definition.ts'
import { RecruitmentToolError } from './errors.ts'

/** 工具名（agent-turn.ts 的 SSE 派发按这个名字识别）。 */
export const UI_DISPATCH_TOOL_NAME = 'recruitment_ui_dispatch'
/** 契约版本。 */
export const UI_DISPATCH_CONTRACT_VERSION = '1.0.0'

export type UiActionType = 'navigate' | 'focus_section' | 'suggest_action' | 'propose_write'
export type UiRouteKind = 'queue' | 'jobs' | 'talent' | 'application' | 'job' | 'interviewer'
export type UiQueueFilter = 'all' | 'screening' | 'interviewing'
export type UiSectionKind = 'summary' | 'criteria' | 'resume' | 'interviews' | 'rubric' | 'candidates'
export type UiModalKind = 'schedule' | 'screening' | 'decision' | 'email' | 'transfer'

/** 对话内确认卡支持的写意图（仅提草稿，绝不落库）。 */
export type UiWriteIntent =
  | 'screening_decide'
  | 'stage_advance'
  | 'candidate_constraint'
  | 'interview_schedule'
  | 'decision_record'
  | 'job_rubric_approve'
  | 'email_send'
  | 'scorecard_submit'
  | 'org_config_disable'

/** 确认卡事实摘要的一行（人话键值，禁止 UUID/机器码）。 */
export interface UiWriteSummaryItem {
  readonly label: string
  readonly value: string
}

/** 各 intent 的业务参数（由现有前端写合同消费）。 */
export interface UiWritePayload {
  readonly decision?: 'PASS' | 'REJECT'
  readonly rationale?: string
  readonly target_stage?: string
  readonly constraint_kind?: 'PIN' | 'HANDOFF'
  readonly constraint_text?: string
  readonly round_number?: number
  readonly interviewer_id?: string
  readonly scheduled_start?: string
  readonly scheduled_end?: string
  readonly timezone?: string
  readonly final_outcome?: 'HIRE' | 'REJECT' | 'HOLD'
  readonly job_id?: string
  readonly rubric_version_id?: string
  readonly approval_note?: string
  readonly template_key?: 'INTERVIEW_INVITE' | 'SCREENING_RESULT' | 'OFFER'
  readonly recipient?: string
  /** 仅展示用可选键；真实 /email/send 禁止传 subject，服务端不会把它发给邮件通道。 */
  readonly subject?: string
  readonly body_preview?: string
  readonly interview_id?: string
  readonly overall?: string
  readonly dimensions?: Readonly<Record<string, string>>
  readonly transcript_basis?: string
  readonly config_kind?: 'role' | 'team' | 'pipeline'
  readonly config_id?: string
  readonly reason?: string
}

/**
 * 一份待真人点击确认的写动作草稿。
 * `details` 对 5 个不可逆 intent 必填（四要素齐全才下发 ui_action）。
 */
export interface UiWriteProposal {
  readonly intent: UiWriteIntent
  readonly application_id?: string
  readonly title: string
  readonly tone?: 'default' | 'danger'
  readonly summary: readonly UiWriteSummaryItem[]
  readonly details?: readonly UiWriteSummaryItem[]
  readonly fallback_modal?: UiModalKind
  readonly payload: UiWritePayload
}

/** 校验后的 UI 动作（服务端原样下发给前端；前端不再猜字段）。 */
export interface UiActionPayload {
  readonly action: UiActionType
  readonly route?: UiRouteKind
  readonly target_id?: string
  readonly filter?: UiQueueFilter
  readonly section?: UiSectionKind
  readonly modal?: UiModalKind
  readonly label?: string
  readonly proposal?: UiWriteProposal
}

const ACTIONS: readonly UiActionType[] = ['navigate', 'focus_section', 'suggest_action', 'propose_write']
const ROUTES: readonly UiRouteKind[] = ['queue', 'jobs', 'talent', 'application', 'job', 'interviewer']
const FILTERS: readonly UiQueueFilter[] = ['all', 'screening', 'interviewing']
const SECTIONS: readonly UiSectionKind[] = ['summary', 'criteria', 'resume', 'interviews', 'rubric', 'candidates']
const MODALS: readonly UiModalKind[] = ['schedule', 'screening', 'decision', 'email', 'transfer']
const WRITE_INTENTS: readonly UiWriteIntent[] = [
  'screening_decide', 'stage_advance', 'candidate_constraint', 'interview_schedule', 'decision_record',
  'job_rubric_approve', 'email_send', 'scorecard_submit', 'org_config_disable',
]
/** 不可逆 / 对外触达：必须给 details 四要素，缺一即 INVALID_ARGS（零写入、不下发 ui_action）。 */
const IRREVERSIBLE_INTENTS: readonly UiWriteIntent[] = [
  'decision_record', 'job_rubric_approve', 'email_send', 'scorecard_submit', 'org_config_disable',
]
/** 允许 application_id 缺省的 intent（改由 payload 里的 job_id / config_kind+config_id 定位对象）。 */
const NO_APPLICATION_INTENTS: readonly UiWriteIntent[] = ['job_rubric_approve', 'org_config_disable']
/** details 必须恰好覆盖这四类（顺序不限、可多不可少）。 */
const DETAIL_LABELS: readonly string[] = ['操作对象', '具体变更', '核心依据', '影响范围']
const TONES: readonly NonNullable<UiWriteProposal['tone']>[] = ['default', 'danger']
const WRITE_PAYLOAD_KEYS: Readonly<Record<UiWriteIntent, readonly string[]>> = {
  screening_decide: ['decision', 'rationale'],
  stage_advance: ['target_stage'],
  candidate_constraint: ['constraint_kind', 'constraint_text'],
  interview_schedule: ['round_number', 'interviewer_id', 'scheduled_start', 'scheduled_end', 'timezone'],
  decision_record: ['final_outcome'],
  job_rubric_approve: ['job_id', 'rubric_version_id', 'approval_note'],
  email_send: ['template_key', 'recipient', 'subject', 'body_preview'],
  scorecard_submit: ['interview_id', 'overall', 'dimensions', 'transcript_basis', 'rationale'],
  org_config_disable: ['config_kind', 'config_id', 'reason'],
}

const PAYLOAD_KEYS = new Set(['action', 'route', 'target_id', 'filter', 'section', 'modal', 'label', 'proposal'])
const PROPOSAL_KEYS = new Set([
  'intent', 'application_id', 'title', 'tone', 'summary', 'details', 'fallback_modal', 'payload',
])
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function invalid(detail: string): never {
  throw new RecruitmentToolError('INVALID_ARGS', detail)
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid('arguments 必须是对象')
  return value as Record<string, unknown>
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string') invalid(`${key} 必须是字符串`)
  const trimmed = value.trim()
  if (trimmed === '') invalid(`${key} 不能为空字符串`)
  return trimmed
}

/** target_id：只允许单段安全标识（UUID / 业务 id），拒绝相对路径与注入。 */
function validateTargetId(value: unknown, field = 'target_id'): string {
  if (typeof value !== 'string') invalid(`${field} 必须是字符串`)
  const trimmed = value.trim()
  if (trimmed === '') invalid(`${field} 不能为空`)
  if (trimmed.length > 128) invalid(`${field} 过长（≤128）`)
  // 只允许字母数字与 - _ .：禁止 / \ # ? 空白 与 .. 路径注入。
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(trimmed) || trimmed.includes('..')) {
    invalid(`${field} 只能是安全 id（不允许路径/相对路径/# 片段）`)
  }
  return trimmed
}

function validateLabel(value: unknown, required: boolean): string | undefined {
  if (value === undefined) {
    if (required) invalid('suggest_action 必须给 label（按钮文案，≤24字）')
    return undefined
  }
  if (typeof value !== 'string') invalid('label 必须是字符串')
  const trimmed = value.trim()
  if (trimmed === '') invalid('label 不能为空')
  if ([...trimmed].length > 24) invalid('label 过长（≤24字）')
  return trimmed
}

function codePointLength(value: string): number {
  return [...value].length
}

/** 禁止把 UUID / 长 hex / 全大写机器码塞进给人看的标题/摘要。 */
function rejectMachineText(value: string, field: string): void {
  if (UUID_RE.test(value) || /[0-9a-f]{32,}/i.test(value) || /^[A-Z][A-Z0-9_]{2,}$/.test(value)) {
    invalid(`${field} 不能是 UUID/机器码（只写人话）`)
  }
}

function requireText(value: unknown, field: string, maxCodePoints: number): string {
  if (typeof value !== 'string') invalid(`${field} 必须是字符串`)
  const trimmed = value.trim()
  if (trimmed === '') invalid(`${field} 不能为空`)
  if (codePointLength(trimmed) > maxCodePoints) invalid(`${field} 过长（≤${maxCodePoints}字）`)
  return trimmed
}

function optionalText(value: unknown, field: string, maxCodePoints: number): string | undefined {
  if (value === undefined) return undefined
  return requireText(value, field, maxCodePoints)
}

function requireUuid(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value.trim())) invalid(`${field} 必须是合法 UUID`)
  return value.trim()
}

function validateSummary(raw: unknown): readonly UiWriteSummaryItem[] {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 4) invalid('proposal.summary 必须是 2..4 条')
  const out: UiWriteSummaryItem[] = []
  for (const item of raw) {
    const record = asRecord(item)
    for (const key of Object.keys(record)) {
      if (key !== 'label' && key !== 'value') invalid(`proposal.summary 不允许字段 ${key}`)
    }
    const label = requireText(record.label, 'proposal.summary.label', 12)
    const value = requireText(record.value, 'proposal.summary.value', 48)
    rejectMachineText(label, 'proposal.summary.label')
    rejectMachineText(value, 'proposal.summary.value')
    out.push({ label, value })
  }
  return out
}

/**
 * 确认卡「详尽四要素」校验：4..6 条，label ≤12 字 / value ≤120 字、禁机器文本。
 * @param raw - 模型给的 details。
 * @param requireFourLabels - 不可逆 intent 必须为四要素各给至少一条；缺失逐个点名。
 */
function validateDetails(raw: unknown, requireFourLabels: boolean): readonly UiWriteSummaryItem[] {
  if (!Array.isArray(raw) || raw.length < 4 || raw.length > 6) invalid('proposal.details 必须是 4..6 条')
  const out: UiWriteSummaryItem[] = []
  const labels = new Set<string>()
  for (const item of raw) {
    const record = asRecord(item)
    for (const key of Object.keys(record)) {
      if (key !== 'label' && key !== 'value') invalid(`proposal.details 不允许字段 ${key}`)
    }
    const label = requireText(record.label, 'proposal.details.label', 12)
    const value = requireText(record.value, 'proposal.details.value', 120)
    rejectMachineText(label, 'proposal.details.label')
    rejectMachineText(value, 'proposal.details.value')
    labels.add(label)
    out.push({ label, value })
  }
  if (requireFourLabels) {
    const missing = DETAIL_LABELS.filter((label) => !labels.has(label))
    if (missing.length > 0) invalid(`proposal.details 缺少必填 label：${missing.join('、')}`)
  }
  return out
}

/**
 * scorecard_submit.dimensions：纯对象（1..40 键，值为字符串 ≤40）。
 * 服务端只做形状校验，不复制任何业务维度规则；空对象/数组/非字符串值一律拒绝。
 */
function validateDimensions(raw: unknown): Readonly<Record<string, string>> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    invalid('scorecard_submit.dimensions 必须是纯对象')
  }
  const record = raw as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length < 1 || keys.length > 40) invalid('scorecard_submit.dimensions 必须有 1..40 个键')
  const out: Record<string, string> = {}
  for (const key of keys) {
    out[key] = requireText(record[key], `scorecard_submit.dimensions.${key}`, 40)
  }
  return out
}

function isOffsetIso(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return false
  return Number.isFinite(Date.parse(value))
}

function validateWritePayload(raw: unknown, intent: UiWriteIntent): UiWritePayload {
  const record = asRecord(raw)
  const allowed = new Set(WRITE_PAYLOAD_KEYS[intent])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) invalid(`proposal.payload 不允许字段 ${key}（intent=${intent}）`)
  }

  if (intent === 'screening_decide') {
    if (record.decision !== 'PASS' && record.decision !== 'REJECT') invalid('screening_decide.decision 必须是 PASS 或 REJECT')
    return {
      decision: record.decision,
      ...(optionalText(record.rationale, 'proposal.payload.rationale', 500) === undefined
        ? {}
        : { rationale: optionalText(record.rationale, 'proposal.payload.rationale', 500) as string }),
    }
  }
  if (intent === 'stage_advance') {
    const target = requireText(record.target_stage, 'stage_advance.target_stage', 64)
    rejectMachineText(target, 'stage_advance.target_stage')
    return { target_stage: target }
  }
  if (intent === 'candidate_constraint') {
    if (record.constraint_kind !== 'PIN' && record.constraint_kind !== 'HANDOFF') {
      invalid('candidate_constraint.constraint_kind 必须是 PIN 或 HANDOFF')
    }
    const text = requireText(record.constraint_text, 'candidate_constraint.constraint_text', 500)
    return { constraint_kind: record.constraint_kind, constraint_text: text }
  }
  if (intent === 'interview_schedule') {
    const interviewerId = requireUuid(record.interviewer_id, 'interview_schedule.interviewer_id')
    const start = requireText(record.scheduled_start, 'interview_schedule.scheduled_start', 64)
    const end = requireText(record.scheduled_end, 'interview_schedule.scheduled_end', 64)
    if (!isOffsetIso(start)) invalid('interview_schedule.scheduled_start 必须是带时区偏移的 ISO-8601')
    if (!isOffsetIso(end)) invalid('interview_schedule.scheduled_end 必须是带时区偏移的 ISO-8601')
    if (Date.parse(start) >= Date.parse(end)) invalid('interview_schedule.scheduled_end 必须晚于 scheduled_start')
    let roundNumber: number | undefined
    if (record.round_number !== undefined) {
      if (typeof record.round_number !== 'number' || !Number.isInteger(record.round_number) || record.round_number < 1 || record.round_number > 20) {
        invalid('interview_schedule.round_number 必须是 1..20 的整数')
      }
      roundNumber = record.round_number
    }
    let timezone: string | undefined
    if (record.timezone !== undefined) {
      timezone = requireText(record.timezone, 'interview_schedule.timezone', 64)
      try {
        new Intl.DateTimeFormat(undefined, { timeZone: timezone })
      } catch {
        invalid('interview_schedule.timezone 必须是合法 IANA 时区')
      }
    }
    return {
      interviewer_id: interviewerId,
      scheduled_start: start,
      scheduled_end: end,
      ...(roundNumber === undefined ? {} : { round_number: roundNumber }),
      ...(timezone === undefined ? {} : { timezone }),
    }
  }
  if (intent === 'job_rubric_approve') {
    const jobId = requireUuid(record.job_id, 'job_rubric_approve.job_id')
    const rubricVersionId = record.rubric_version_id === undefined
      ? undefined
      : requireUuid(record.rubric_version_id, 'job_rubric_approve.rubric_version_id')
    const approvalNote = optionalText(record.approval_note, 'job_rubric_approve.approval_note', 200)
    return {
      job_id: jobId,
      ...(rubricVersionId === undefined ? {} : { rubric_version_id: rubricVersionId }),
      ...(approvalNote === undefined ? {} : { approval_note: approvalNote }),
    }
  }
  if (intent === 'email_send') {
    // 真实 /email/send 只接受 template_key + 展示字段；subject 仅展示用、绝不发给邮件通道。
    if (record.template_key !== 'INTERVIEW_INVITE' && record.template_key !== 'SCREENING_RESULT' && record.template_key !== 'OFFER') {
      invalid('email_send.template_key 必须是 INTERVIEW_INVITE / SCREENING_RESULT / OFFER')
    }
    const recipient = requireText(record.recipient, 'email_send.recipient', 120)
    const subject = optionalText(record.subject, 'email_send.subject', 120)
    const bodyPreview = optionalText(record.body_preview, 'email_send.body_preview', 500)
    return {
      template_key: record.template_key,
      recipient,
      ...(subject === undefined ? {} : { subject }),
      ...(bodyPreview === undefined ? {} : { body_preview: bodyPreview }),
    }
  }
  if (intent === 'scorecard_submit') {
    const interviewId = requireUuid(record.interview_id, 'scorecard_submit.interview_id')
    const overall = requireText(record.overall, 'scorecard_submit.overall', 40)
    const dimensions = record.dimensions === undefined ? undefined : validateDimensions(record.dimensions)
    const transcriptBasis = optionalText(record.transcript_basis, 'scorecard_submit.transcript_basis', 40)
    const rationale = optionalText(record.rationale, 'scorecard_submit.rationale', 500)
    return {
      interview_id: interviewId,
      overall,
      ...(dimensions === undefined ? {} : { dimensions }),
      ...(transcriptBasis === undefined ? {} : { transcript_basis: transcriptBasis }),
      ...(rationale === undefined ? {} : { rationale }),
    }
  }
  if (intent === 'org_config_disable') {
    if (record.config_kind !== 'role' && record.config_kind !== 'team' && record.config_kind !== 'pipeline') {
      invalid('org_config_disable.config_kind 必须是 role / team / pipeline')
    }
    const configId = requireUuid(record.config_id, 'org_config_disable.config_id')
    const reason = requireText(record.reason, 'org_config_disable.reason', 200)
    return { config_kind: record.config_kind, config_id: configId, reason }
  }
  if (record.final_outcome !== 'HIRE' && record.final_outcome !== 'REJECT' && record.final_outcome !== 'HOLD') {
    invalid('decision_record.final_outcome 必须是 HIRE / REJECT / HOLD')
  }
  return { final_outcome: record.final_outcome }
}

/**
 * 校验一份 propose_write 草稿（绝不落库；参数不全一律 INVALID_ARGS）。
 * @param raw - 模型给的 proposal。
 * @returns 已校验的 UiWriteProposal。
 */
export function validateWriteProposal(raw: unknown): UiWriteProposal {
  const record = asRecord(raw)
  for (const key of Object.keys(record)) {
    if (!PROPOSAL_KEYS.has(key)) invalid(`proposal 不允许字段 ${key}`)
  }
  const intentRaw = record.intent
  if (typeof intentRaw !== 'string' || !(WRITE_INTENTS as readonly string[]).includes(intentRaw)) {
    invalid(`proposal.intent 必须是以下之一：${WRITE_INTENTS.join(' / ')}`)
  }
  const intent = intentRaw as UiWriteIntent
  // 岗位标尺批准 / 组织配置停用没有申请对象：application_id 可缺省，对象在 payload 里定位。
  const noApplication = (NO_APPLICATION_INTENTS as readonly string[]).includes(intent)
  const applicationId = record.application_id === undefined && noApplication
    ? undefined
    : requireUuid(record.application_id, 'proposal.application_id')
  const title = requireText(record.title, 'proposal.title', 24)
  rejectMachineText(title, 'proposal.title')
  const summary = validateSummary(record.summary)
  const requireDetails = (IRREVERSIBLE_INTENTS as readonly string[]).includes(intent)
  let details: readonly UiWriteSummaryItem[] | undefined
  if (record.details === undefined) {
    if (requireDetails) invalid('proposal.details 必填（不可逆操作必须列明操作对象/具体变更/核心依据/影响范围）')
  } else {
    details = validateDetails(record.details, requireDetails)
  }
  const payload = validateWritePayload(record.payload, intent)
  let tone: UiWriteProposal['tone']
  if (record.tone !== undefined) {
    if (typeof record.tone !== 'string' || !(TONES as readonly string[]).includes(record.tone)) {
      invalid('proposal.tone 必须是 default 或 danger')
    }
    tone = record.tone as UiWriteProposal['tone']
  }
  let fallbackModal: UiModalKind | undefined
  if (record.fallback_modal !== undefined) {
    if (typeof record.fallback_modal !== 'string' || !(MODALS as readonly string[]).includes(record.fallback_modal)) {
      invalid('proposal.fallback_modal 必须是 schedule / screening / decision / email / transfer')
    }
    fallbackModal = record.fallback_modal as UiModalKind
  }
  return {
    intent,
    ...(applicationId === undefined ? {} : { application_id: applicationId }),
    title,
    ...(tone === undefined ? {} : { tone }),
    summary,
    ...(details === undefined ? {} : { details }),
    ...(fallbackModal === undefined ? {} : { fallback_modal: fallbackModal }),
    payload,
  }
}

/**
 * 校验并归一化 UI 动作（工具 execute 与 SSE 派发共用同一份规则）。
 * @param raw - 模型给的 arguments。
 * @returns 已校验 payload；非法输入抛 `RecruitmentToolError('INVALID_ARGS')`。
 */
export function normalizeUiAction(raw: unknown): UiActionPayload {
  const record = asRecord(raw)
  for (const key of Object.keys(record)) {
    if (!PAYLOAD_KEYS.has(key)) {
      invalid(`未知参数 ${key}（只允许 action/route/target_id/filter/section/modal/label/proposal）`)
    }
  }
  const action = record.action
  if (typeof action !== 'string' || !(ACTIONS as readonly string[]).includes(action)) {
    invalid('action 必须是 navigate / focus_section / suggest_action / propose_write 之一')
  }
  const typedAction = action as UiActionType
  const label = validateLabel(record.label, typedAction === 'suggest_action')

  if (typedAction !== 'propose_write' && record.proposal !== undefined) {
    invalid('只有 action=propose_write 才允许 proposal（动作严禁混用）')
  }
  if (typedAction === 'propose_write') {
    if (
      record.route !== undefined || record.target_id !== undefined || record.filter !== undefined ||
      record.section !== undefined || record.modal !== undefined
    ) {
      invalid('propose_write 不得携带 route/target_id/filter/section/modal')
    }
    return {
      action: 'propose_write',
      ...(label === undefined ? {} : { label }),
      proposal: validateWriteProposal(record.proposal),
    }
  }

  if (typedAction === 'navigate') {
    const route = record.route
    if (typeof route !== 'string' || !(ROUTES as readonly string[]).includes(route)) {
      invalid('navigate 必须给合法 route（queue/jobs/talent/application/job/interviewer）')
    }
    const typedRoute = route as UiRouteKind
    if (record.section !== undefined || record.modal !== undefined) invalid('navigate 不得携带 section/modal（动作严禁混用）')
    const filter = record.filter
    if (filter !== undefined) {
      if (typeof filter !== 'string' || !(FILTERS as readonly string[]).includes(filter)) {
        invalid('filter 必须是 all / screening / interviewing')
      }
      if (typedRoute !== 'queue') invalid('filter 只允许与 route=queue 一起使用')
    }
    let targetId: string | undefined
    if (typedRoute === 'application' || typedRoute === 'job') {
      targetId = validateTargetId(record.target_id)
    } else if (record.target_id !== undefined) {
      invalid('只有 route=application|job 才允许 target_id')
    }
    return {
      action: 'navigate',
      route: typedRoute,
      ...(targetId === undefined ? {} : { target_id: targetId }),
      ...(filter === undefined ? {} : { filter: filter as UiQueueFilter }),
      ...(label === undefined ? {} : { label }),
    }
  }

  if (typedAction === 'focus_section') {
    const section = record.section
    if (typeof section !== 'string' || !(SECTIONS as readonly string[]).includes(section)) {
      invalid('focus_section 必须给合法 section（summary/criteria/resume/interviews/rubric/candidates）')
    }
    if (record.route !== undefined || record.target_id !== undefined || record.filter !== undefined || record.modal !== undefined) {
      invalid('focus_section 不得携带 route/target_id/filter/modal（动作严禁混用）')
    }
    return {
      action: 'focus_section',
      section: section as UiSectionKind,
      ...(label === undefined ? {} : { label }),
    }
  }

  // suggest_action：对话气泡里的建议按钮；绝不自动弹窗。
  const modal = record.modal
  if (modal !== undefined && (typeof modal !== 'string' || !(MODALS as readonly string[]).includes(modal))) {
    invalid('modal 必须是 schedule / screening / decision / email / transfer')
  }
  const route = record.route
  if (route !== undefined && (typeof route !== 'string' || !(ROUTES as readonly string[]).includes(route))) {
    invalid('suggest_action 的 route 必须是合法 route')
  }
  if (modal === undefined && route === undefined) invalid('suggest_action 必须给 modal 或 route 至少一个')
  if (record.section !== undefined || record.filter !== undefined) invalid('suggest_action 不得携带 section/filter')
  let targetId: string | undefined
  if (route === 'application' || route === 'job') {
    targetId = validateTargetId(record.target_id)
  } else if (record.target_id !== undefined) {
    invalid('只有 route=application|job 才允许 target_id')
  }
  return {
    action: 'suggest_action',
    ...(route === undefined ? {} : { route: route as UiRouteKind }),
    ...(targetId === undefined ? {} : { target_id: targetId }),
    ...(modal === undefined ? {} : { modal: modal as UiModalKind }),
    label: label as string,
  }
}

/** 人话描述（仅供工具 render；前端只用结构化 payload）。 */
function describeAction(payload: UiActionPayload): string {
  if (payload.action === 'navigate') {
    if (payload.route === 'application' || payload.route === 'job') {
      return `导航到${payload.route === 'application' ? '候选人档案' : '岗位详情'}（${payload.target_id}）`
    }
    const routeName = payload.route === 'queue' ? '今日待办' : payload.route === 'jobs' ? '在招岗位' : payload.route === 'talent' ? '人才库' : '面试官视图'
    const filterName = payload.filter === 'screening' ? '，只看待初筛' : payload.filter === 'interviewing' ? '，只看面试中' : ''
    return `导航到${routeName}${filterName}`
  }
  if (payload.action === 'focus_section') {
    const sectionName = {
      summary: '当前状态与提炼', criteria: '岗位标准对照', resume: '简历原文摘录',
      interviews: '面试推进', rubric: '评分标准', candidates: '候选人池',
    }[payload.section ?? 'summary']
    return `页内聚焦到「${sectionName}」`
  }
  if (payload.action === 'propose_write') {
    return `待确认：${payload.proposal?.title ?? '写操作草稿'}（真人点击后才执行，不落库）`
  }
  const target = payload.modal === 'schedule' ? '面试排期' : payload.modal === 'screening' ? '初筛结论'
    : payload.modal === 'decision' ? '正式决策' : payload.modal === 'email' ? '发邮件' : payload.modal === 'transfer' ? '跨岗调剂' : '目标页面'
  return `建议动作「${payload.label ?? ''}」→ ${target}`
}

const OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['tool', 'contract_version', 'status', 'read_only', 'ui_action'],
  properties: {
    tool: { type: 'string' },
    contract_version: { type: 'string' },
    status: { type: 'string', enum: ['OK'] },
    read_only: { type: 'boolean' },
    ui_action: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: [...ACTIONS] },
        route: { type: 'string', enum: [...ROUTES] },
        target_id: { type: 'string' },
        filter: { type: 'string', enum: [...FILTERS] },
        section: { type: 'string', enum: [...SECTIONS] },
        modal: { type: 'string', enum: [...MODALS] },
        label: { type: 'string' },
        proposal: {
          type: 'object',
          additionalProperties: false,
          required: ['intent', 'title', 'summary', 'payload'],
          properties: {
            intent: { type: 'string', enum: [...WRITE_INTENTS] },
            application_id: { type: 'string' },
            title: { type: 'string' },
            tone: { type: 'string', enum: [...TONES] },
            summary: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['label', 'value'],
                properties: {
                  label: { type: 'string' },
                  value: { type: 'string' },
                },
              },
            },
            details: {
              type: 'array',
              description: '4..6 人话条目，覆盖操作对象/具体变更/核心依据/影响范围（不可逆 intent 必填）。',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['label', 'value'],
                properties: {
                  label: { type: 'string' },
                  value: { type: 'string' },
                },
              },
            },
            fallback_modal: { type: 'string', enum: [...MODALS] },
            payload: { type: 'object', description: 'per-intent business fields (validated fail-closed)' },
          },
        },
      },
    },
  },
}

const PARAMETERS: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: [...ACTIONS],
      description:
        'navigate = 明确的空间/对象切换（人才库/岗位/队列/某申请/某岗位）；'
        + 'focus_section = 当前档案内对照阅读，保持页面不切走；'
        + 'suggest_action = 需要用户再点一下的动作（查完时段去约面、总结完去初筛/决策），绝不自动弹窗；'
        + 'propose_write = 参数齐全的写动作草稿，前端渲染对话内确认卡，真人点击前绝不落库；参数不全时退回 suggest_action。'
        + '不可逆操作（批准岗标/发邮件邀请/正式提交面评/录用淘汰拍板/停用组织配置）必须 propose_write 且 details 四要素；'
        + '可逆草稿（置顶提醒/交接追问/初筛建议/草稿保存）可直接调用对应写工具。',
    },
    route: {
      type: 'string',
      enum: [...ROUTES],
      description: 'navigate/suggest_action 的目标空间；application/job 时必须给 target_id；interviewer 仅面试官身份可用。',
    },
    target_id: {
      type: 'string',
      description: 'route=application 时为 application_id；route=job 时为 job_id。只允许安全 id，禁止路径/#。',
    },
    filter: {
      type: 'string',
      enum: [...FILTERS],
      description: '仅 route=queue 时可用：all / screening（待初筛）/ interviewing（面试中）。',
    },
    section: {
      type: 'string',
      enum: [...SECTIONS],
      description: 'focus_section 必填：summary / criteria（岗位标准对照）/ resume（简历原文）/ interviews / rubric（岗位评分标准）/ candidates。',
    },
    modal: {
      type: 'string',
      enum: [...MODALS],
      description: 'suggest_action 建议唤起的弹窗：schedule / screening / decision / email / transfer。',
    },
    label: {
      type: 'string',
      description: '给用户看的简短中文说明/按钮文案，≤24 字；suggest_action 必填，其余可选。',
    },
    proposal: {
      type: 'object',
      additionalProperties: false,
      required: ['intent', 'title', 'summary', 'payload'],
      description:
        '仅 action=propose_write：待真人确认的写动作草稿。参数必须来自真实查询；缺对象/面评/时段等参数时不要伪造，改用 suggest_action。'
        + '不可逆 intent 必须另给 details（4..6 条，覆盖操作对象/具体变更/核心依据/影响范围）。',
      properties: {
        intent: {
          type: 'string',
          enum: [...WRITE_INTENTS],
          description:
            '无需 details：screening_decide / stage_advance / candidate_constraint / interview_schedule。'
            + '不可逆（须 details）：decision_record / job_rubric_approve / email_send / scorecard_submit / org_config_disable。',
        },
        application_id: {
          type: 'string',
          description: '真实 application UUID（不得伪造）；job_rubric_approve 与 org_config_disable 可缺省，改由 payload 的 job_id / config_kind+config_id 定位。',
        },
        title: { type: 'string', description: '≤24 字中文标题，如「确认初筛通过」。' },
        tone: { type: 'string', enum: [...TONES], description: '淘汰/不通过用 danger，其余 default。' },
        summary: {
          type: 'array',
          description: '2..4 条人话键值；label ≤12 字、value ≤48 字，禁止 UUID/机器码。',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['label', 'value'],
            properties: {
              label: { type: 'string' },
              value: { type: 'string' },
            },
          },
        },
        details: {
          type: 'array',
          description:
            '不可逆 intent 必填：4..6 条人话键值，label ≤12 字、value ≤120 字，必须覆盖'
            + '「操作对象」「具体变更」「核心依据」「影响范围」（顺序不限，缺任一则拒绝）。',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['label', 'value'],
            properties: {
              label: { type: 'string' },
              value: { type: 'string' },
            },
          },
        },
        fallback_modal: { type: 'string', enum: [...MODALS], description: '「在弹窗微调」对应的既有居中弹窗。' },
        payload: {
          type: 'object',
          additionalProperties: false,
          description: '按 intent 给必填业务字段（服务端会逐个校验）。',
          properties: {
            decision: { type: 'string', enum: ['PASS', 'REJECT'] },
            rationale: { type: 'string' },
            target_stage: { type: 'string' },
            constraint_kind: { type: 'string', enum: ['PIN', 'HANDOFF'] },
            constraint_text: { type: 'string' },
            round_number: { type: 'integer' },
            interviewer_id: { type: 'string' },
            scheduled_start: { type: 'string' },
            scheduled_end: { type: 'string' },
            timezone: { type: 'string' },
            final_outcome: { type: 'string', enum: ['HIRE', 'REJECT', 'HOLD'] },
            job_id: { type: 'string', description: 'job_rubric_approve 必填 UUID。' },
            rubric_version_id: { type: 'string', description: 'job_rubric_approve 可选 UUID。' },
            approval_note: { type: 'string', description: 'job_rubric_approve 可选，≤200 字。' },
            template_key: {
              type: 'string',
              enum: ['INTERVIEW_INVITE', 'SCREENING_RESULT', 'OFFER'],
              description: 'email_send 必填：真实 /email/send 的模板键。',
            },
            recipient: { type: 'string', description: 'email_send 必填，≤120 字，仅展示用。' },
            subject: { type: 'string', description: 'email_send 可选展示键，≤120 字；真实 /email/send 禁止传 subject。' },
            body_preview: { type: 'string', description: 'email_send 可选展示键，≤500 字。' },
            interview_id: { type: 'string', description: 'scorecard_submit 必填 UUID。' },
            overall: { type: 'string', description: 'scorecard_submit 必填，非空 ≤40 字。' },
            dimensions: {
              type: 'object',
              description: 'scorecard_submit 可选：纯对象 1..40 键，值为字符串 ≤40（只做形状校验）。',
            },
            transcript_basis: { type: 'string', description: 'scorecard_submit 可选，≤40 字。' },
            config_kind: { type: 'string', enum: ['role', 'team', 'pipeline'], description: 'org_config_disable 必填。' },
            config_id: { type: 'string', description: 'org_config_disable 必填 UUID。' },
            reason: { type: 'string', description: 'org_config_disable 必填，≤200 字。' },
          },
        },
      },
    },
  },
}

/**
 * 构造 UI 调度工具（自身零写库；确认卡由前端消费 SSE 后由写动作执行）。
 * @returns 可注册的 ReadonlyToolDefinition（零依赖、零副作用）。
 */
export function createUiDispatchTool(): ReadonlyToolDefinition {
  return {
    name: UI_DISPATCH_TOOL_NAME,
    description:
      'UI dispatch for the v4 workspace canvas. Validates and returns intents; never writes by itself. '
      + 'navigate = switch space (route; target_id for application/job); '
      + 'focus_section = scroll/highlight current page (section); '
      + 'suggest_action = suggested chat button (label + modal/route), never auto-opens a modal. '
      + 'propose_write = inline confirmation card; NOTHING is written until the human clicks. '
      + 'IRREVERSIBLE / external-contact actions MUST use propose_write with details (4..6 items covering '
      + '操作对象/具体变更/核心依据/影响范围): job_rubric_approve (approve job rubric), email_send (send email/invite '
      + 'externally: template_key=INTERVIEW_INVITE|SCREENING_RESULT|OFFER + recipient; subject/body_preview are '
      + 'display-only), scorecard_submit (formally submit interview scorecard: interview_id + overall, optional '
      + 'dimensions/transcript_basis/rationale), decision_record (hire/reject final decision), '
      + 'org_config_disable (disable role/team/pipeline config). '
      + 'REVERSIBLE / draft actions (pin/handoff reminder, screening suggestion, draft save) may call the '
      + 'corresponding write tool directly; screening_decide/stage_advance/candidate_constraint/'
      + 'interview_schedule can use propose_write without details when every field is real. '
      + 'Never invent ids/values; if any field is missing use suggest_action. For decision_record still use '
      + 'propose_write when scorecards are missing: the card shows the blocker honestly.',
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args: unknown, value: unknown): readonly TextBlock[] => {
        const payload = (value as { ui_action?: UiActionPayload } | null)?.ui_action
        return [{ type: 'text', text: payload === undefined ? 'UI 动作已校验。' : `UI 动作已校验：${describeAction(payload)}` }]
      },
    },
    isConcurrencySafe: () => true,
    execute: async (args: unknown): Promise<unknown> => {
      const uiAction = normalizeUiAction(args)
      return {
        tool: UI_DISPATCH_TOOL_NAME,
        contract_version: UI_DISPATCH_CONTRACT_VERSION,
        status: 'OK',
        read_only: true,
        ui_action: uiAction,
      }
    },
  }
}
