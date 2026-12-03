/**
 * 岗位草案（domain 层）—— D-217 事故 A 治本改造（Issue #158，A 方案）。
 *
 * ## 为什么改成现在这样
 *
 * 旧实现是 2,456 行「纯正则 + 6 套写死模板、完全不调模型」的死程序：模型把招聘需求
 * 交给它，它用关键词匹配挑一套模板、用正则抽年限/学历/城市，再把模板内容当"草案"返回。
 * 结果是大模型被降智成死程序——2027 届校招会被硬塞「3 年以上经验」（事故 A）。
 *
 * ## 现在的分工（D-217 定调：代码和工具只管"手脚和铁门"）
 *
 * - **业务理解还给模型**：岗位职责、成功画像、必备/加分、评分维度由 DSH 大模型根据
 *   自然语言需求自己起草。这里**没有任何模板库、没有任何从需求文本抽事实的正则**。
 * - **这里只做确定性铁门**：
 *   1. 校验模型给出的草案形状（封闭键集、长度、枚举）；
 *   2. `validateDimensions` 复核 Rubric（R-VAL-1..13、Σweight=1、机械字段白名单）；
 *   3. 把草案映射成 `recruitment_job_create` 入参时再过一遍闸；
 *   4. 缺失事实如实列进 `missing_items`，不编造。
 *
 * 换句话说：本文件不产生业务内容，只判断"模型给的内容能不能落库"。
 */

import { validateDimensions } from '../tools/screening-evaluate.ts'

export const JOB_DRAFT_CONTRACT_VERSION = '2.0.0'

/** 人话需求上限。 */
export const MAX_REQUEST_TEXT_CHARS = 2000
/** 补充说明上限。 */
export const MAX_SUPPLEMENT_CHARS = 2000
/** 历史参考条数上限。 */
export const MAX_HISTORY_ITEMS = 20
/** JD / 需求正文上限（与 `recruitment_job_create` 一致）。 */
const MAX_JD_CHARS = 20_000
/** 岗位名称长度上限。 */
const MAX_TITLE_CHARS = 200
/** 单条文本长度上限（职责/画像/必备/加分）。 */
const MAX_TEXT_ITEM_CHARS = 2000

/** 草案来源闭集。 */
export const DRAFT_SOURCE_VALUES = [
  'USER_INPUT',
  'DEPARTMENT_CONTEXT',
  'HISTORY',
  'MODEL_DRAFT',
  'DEFAULT_SUGGESTION',
  'MISSING',
] as const

export type DraftSource = (typeof DRAFT_SOURCE_VALUES)[number]

export const CRITERION_KIND_VALUES = ['MUST_HAVE', 'NICE_TO_HAVE', 'DISQUALIFIER'] as const
export type CriterionKind = (typeof CRITERION_KIND_VALUES)[number]

export const CRITERION_OPERATOR_VALUES = ['EXISTS', 'GTE', 'LTE'] as const
export type CriterionOperator = (typeof CRITERION_OPERATOR_VALUES)[number]

/** 机械判定允许的字段白名单（job-rubric-rules §6.3）。 */
export const INTEGER_FIELD_VALUES = [
  'timeline.covered_months_closed',
  'timeline.work_entry_count',
  'timeline.education_entry_count',
] as const

export const BOOLEAN_FIELD_VALUES = ['work_experience', 'education'] as const

/** 封闭的失败原因码（HTTP 400 / 工具 INVALID_ARGS 共用）。 */
export type JobDraftErrorReason =
  | 'REQUEST_TEXT_EMPTY'
  | 'REQUEST_TEXT_TOO_LONG'
  | 'SUPPLEMENT_TOO_LONG'
  | 'UNKNOWN_KEY'
  | 'INVALID_TYPE'
  | 'INVALID_ENUM'
  | 'TOO_LONG'
  | 'EMPTY_VALUE'
  | 'CRITERIA_INVALID'
  | 'JD_TOO_LONG'

export class JobDraftError extends Error {
  readonly reason_code: JobDraftErrorReason
  readonly detail?: unknown

  constructor(reason_code: JobDraftErrorReason, message: string, detail?: unknown) {
    super(message)
    this.name = 'JobDraftError'
    this.reason_code = reason_code
    if (detail !== undefined) this.detail = detail
  }
}

// ---------------------------------------------------------------------------
//  输入契约
// ---------------------------------------------------------------------------

/** 企业/部门上下文（调用方给的既有事实；不是从需求文本猜的）。 */
export interface DepartmentContext {
  readonly department_id?: string
  readonly department_name?: string
  readonly company_name?: string
  readonly business_summary?: string
}

/** 历史岗位（参考用）。 */
export interface HistoricalJob {
  readonly job_id?: string
  readonly title: string
  readonly code?: string
  readonly status?: string
  readonly department_name?: string
}

/** 历史 Rubric 维度（参考用）。 */
export interface HistoricalRubricDimension {
  readonly key: string
  readonly label: string
  readonly kind?: string
  readonly weight?: number
}

/** 历史 Rubric（参考用）。 */
export interface HistoricalRubric {
  readonly job_id?: string
  readonly version_no?: number
  readonly dimensions: readonly HistoricalRubricDimension[]
}

/**
 * 模型给出的岗位草案（**业务内容全部由模型填**，本层只校验）。
 *
 * 这就是 A 方案的核心：工具不再"从需求文本生成草案"，而是接收模型已经写好的草案。
 */
export interface JobDraftProposal {
  readonly title: string
  readonly responsibilities: readonly string[]
  readonly success_profile?: readonly string[]
  readonly must_have?: readonly string[]
  readonly nice_to_have?: readonly string[]
  readonly rounds?: readonly { readonly name: string, readonly focus?: readonly string[] }[]
  readonly criteria: readonly Record<string, unknown>[]
  readonly department_id?: string
  readonly department_name?: string
  readonly headcount?: number
  readonly level?: string
  readonly location?: string
  readonly salary?: string
  readonly budget?: string
  readonly priority?: string
  readonly recruitment_reason?: string
  readonly domain_context?: string
}

export interface JobDraftInput {
  /** 人话需求（必填，trim 后 1..2000）。 */
  readonly request_text: string
  /** 招聘人员补充说明（可选，≤2000）。 */
  readonly recruiter_supplement?: string
  /** 企业/部门上下文（可选）。 */
  readonly department_context?: DepartmentContext
  /** 历史岗位（可选）。 */
  readonly historical_jobs?: readonly HistoricalJob[]
  /** 历史 Rubric（可选）。 */
  readonly historical_rubrics?: readonly HistoricalRubric[]
  /**
   * 模型起草的岗位草案（A 方案新增）。
   *
   * 不给 = 只返回"该由模型起草"的空壳草案 + 缺失清单（供模型据此再起草一次），
   * 给了 = 本层校验并规范化后返回。
   */
  readonly proposal?: JobDraftProposal
}

// ---------------------------------------------------------------------------
//  输出契约（与 v1 保持形状兼容；template 字段已移除）
// ---------------------------------------------------------------------------

export interface SourcedTextItem {
  readonly text: string
  readonly reason: string
  readonly source: DraftSource
}

export interface FactBlock<T> {
  readonly value: T
  readonly source: DraftSource
  readonly reason: string
}

export interface DepartmentFactBlock {
  readonly value?: string
  readonly department_id?: string
  readonly source: DraftSource
  readonly reason: string
}

export interface DraftRound {
  readonly name: string
  readonly focus: readonly string[]
  readonly reason: string
  readonly source: DraftSource
}

export interface DraftScorecardField {
  readonly key: string
  readonly label: string
  readonly type: 'SCORE_1_5' | 'TEXT'
  readonly reason: string
  readonly source: DraftSource
}

export interface CriterionRationale {
  readonly criterion_key: string
  readonly reason: string
  readonly source: DraftSource
}

export interface DraftRoundFocus {
  readonly round: string
  readonly criteria_keys: readonly string[]
  readonly reason: string
  readonly source: DraftSource
}

export interface RubricDraft {
  /** 纯 criterion 数组（严格 9 键子集；可直接作为 `recruitment_job_create` 的 `criteria`）。 */
  readonly criteria: readonly Record<string, unknown>[]
  readonly rationale: readonly CriterionRationale[]
  readonly hard_gates: {
    readonly must_have_keys: readonly string[]
    readonly disqualifier_keys: readonly string[]
  }
  readonly round_focus: readonly DraftRoundFocus[]
  readonly scorecard_fields: readonly DraftScorecardField[]
  readonly weight_sum: number
}

export interface MissingItem {
  readonly field: string
  readonly question: string
  readonly why: string
  readonly source: 'MISSING'
  readonly blocking: boolean
}

export interface DraftWarning {
  readonly code: string
  readonly message: string
}

export interface HistoryBlock {
  readonly matched_jobs: readonly {
    readonly title: string
    readonly matched_because: string
    readonly source: 'HISTORY'
    readonly code?: string
    readonly status?: string
  }[]
  readonly reference_rubrics: readonly {
    readonly dimension_keys: readonly string[]
    readonly note: string
    readonly source: 'HISTORY'
    readonly version_no?: number
    readonly job_id?: string
  }[]
  readonly reason: string
}

export interface ConfirmationBlock {
  readonly required: true
  readonly status: 'PENDING_HUMAN_CONFIRMATION'
  readonly next: readonly ['recruitment_job_create', 'recruitment_job_rubric_approve']
  readonly note: '确认/修改必须由人完成'
}

/** 岗位草案（工具输出的业务内容；tool 层再加 tool/contract_version 两个键）。 */
export interface JobDraft {
  readonly read_only: true
  readonly zero_write: true
  readonly status: 'OK'
  /** 草案是否已由模型起草。false = 只有需求、等模型给 `proposal`。 */
  readonly drafted_by_model: boolean
  readonly job: {
    readonly title: string
    readonly title_source: 'USER_INPUT' | 'MODEL_DRAFT'
    readonly responsibilities: readonly SourcedTextItem[]
    readonly success_profile: readonly SourcedTextItem[]
    readonly must_have: readonly SourcedTextItem[]
    readonly nice_to_have: readonly SourcedTextItem[]
    readonly rounds: readonly DraftRound[]
    readonly department?: DepartmentFactBlock
    readonly headcount?: FactBlock<number>
    readonly level?: FactBlock<string>
    readonly location?: FactBlock<string>
    readonly salary?: FactBlock<string>
    readonly budget?: FactBlock<string>
    readonly priority?: FactBlock<string>
    readonly recruitment_reason?: FactBlock<string>
    readonly domain_context?: FactBlock<string>
  }
  readonly rubric_draft: RubricDraft
  readonly missing_items: readonly MissingItem[]
  readonly warnings: readonly DraftWarning[]
  readonly history?: HistoryBlock
  readonly confirmation: ConfirmationBlock
}

export function confirmationBlock(): ConfirmationBlock {
  return {
    required: true,
    status: 'PENDING_HUMAN_CONFIRMATION',
    next: ['recruitment_job_create', 'recruitment_job_rubric_approve'],
    note: '确认/修改必须由人完成',
  }
}

// ---------------------------------------------------------------------------
//  输入解析（严格未知键校验；不做任何业务抽取）
// ---------------------------------------------------------------------------

const ROOT_KEYS: readonly string[] = [
  'request_text', 'recruiter_supplement', 'department_context',
  'historical_jobs', 'historical_rubrics', 'proposal',
]

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(value: unknown, field: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new JobDraftError('INVALID_TYPE', `${field} 必须是字符串`)
  }
  const trimmed = value.trim()
  if (trimmed === '') throw new JobDraftError('EMPTY_VALUE', `${field} 不能是空白`)
  if (trimmed.length > maxLength) {
    throw new JobDraftError('TOO_LONG', `${field} 超过 ${maxLength} 字符`, { length: trimmed.length })
  }
  return trimmed
}

function optionalString(value: unknown, field: string, maxLength: number): string | undefined {
  if (value === undefined || value === null) return undefined
  return readString(value, field, maxLength)
}

function stringList(value: unknown, field: string): readonly string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new JobDraftError('INVALID_TYPE', `${field} 必须是字符串数组`)
  return value.map((entry, index) => readString(entry, `${field}[${index}]`, MAX_TEXT_ITEM_CHARS))
}

function rejectUnknownKeys(raw: Record<string, unknown>, allowed: readonly string[], where: string): void {
  const unknown = Object.keys(raw).filter((key) => !allowed.includes(key))
  if (unknown.length > 0) {
    throw new JobDraftError('UNKNOWN_KEY', `${where} 出现未声明的键 "${unknown[0]}"`, {
      unknown, allowed: [...allowed],
    })
  }
}

function parseProposal(raw: unknown): JobDraftProposal | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainObject(raw)) throw new JobDraftError('INVALID_TYPE', 'proposal 必须是对象')
  rejectUnknownKeys(raw, [
    'title', 'responsibilities', 'success_profile', 'must_have', 'nice_to_have', 'rounds',
    'criteria', 'department_id', 'department_name', 'headcount', 'level', 'location',
    'salary', 'budget', 'priority', 'recruitment_reason', 'domain_context',
  ], 'proposal')
  if (!Array.isArray(raw.criteria)) {
    throw new JobDraftError('INVALID_TYPE', 'proposal.criteria 必须是数组')
  }
  const rounds = raw.rounds === undefined || raw.rounds === null
    ? []
    : (() => {
        if (!Array.isArray(raw.rounds)) throw new JobDraftError('INVALID_TYPE', 'proposal.rounds 必须是数组')
        return raw.rounds.map((entry, index) => {
          if (!isPlainObject(entry)) throw new JobDraftError('INVALID_TYPE', `proposal.rounds[${index}] 必须是对象`)
          rejectUnknownKeys(entry, ['name', 'focus'], `proposal.rounds[${index}]`)
          return {
            name: readString(entry.name, `proposal.rounds[${index}].name`, 200),
            focus: stringList(entry.focus, `proposal.rounds[${index}].focus`),
          }
        })
      })()
  const headcount = raw.headcount === undefined || raw.headcount === null
    ? undefined
    : (() => {
        if (typeof raw.headcount !== 'number' || !Number.isInteger(raw.headcount) || raw.headcount < 1) {
          throw new JobDraftError('INVALID_TYPE', 'proposal.headcount 必须是正整数')
        }
        return raw.headcount
      })()
  return {
    title: readString(raw.title, 'proposal.title', MAX_TITLE_CHARS),
    responsibilities: stringList(raw.responsibilities, 'proposal.responsibilities'),
    success_profile: stringList(raw.success_profile, 'proposal.success_profile'),
    must_have: stringList(raw.must_have, 'proposal.must_have'),
    nice_to_have: stringList(raw.nice_to_have, 'proposal.nice_to_have'),
    rounds,
    criteria: raw.criteria as readonly Record<string, unknown>[],
    department_id: optionalString(raw.department_id, 'proposal.department_id', 200),
    department_name: optionalString(raw.department_name, 'proposal.department_name', 200),
    ...(headcount === undefined ? {} : { headcount }),
    level: optionalString(raw.level, 'proposal.level', 200),
    location: optionalString(raw.location, 'proposal.location', 200),
    salary: optionalString(raw.salary, 'proposal.salary', 200),
    budget: optionalString(raw.budget, 'proposal.budget', 200),
    priority: optionalString(raw.priority, 'proposal.priority', 200),
    recruitment_reason: optionalString(raw.recruitment_reason, 'proposal.recruitment_reason', MAX_TEXT_ITEM_CHARS),
    domain_context: optionalString(raw.domain_context, 'proposal.domain_context', MAX_TEXT_ITEM_CHARS),
  }
}

/**
 * 解析并校验工具/HTTP 入参。
 * @param raw - 调用方传入的原始对象。
 * @returns 规范化后的输入。
 * @throws JobDraftError - 形状不合法时抛（封闭 reason_code）。
 */
export function parseJobDraftInput(raw: unknown): JobDraftInput {
  if (!isPlainObject(raw)) throw new JobDraftError('INVALID_TYPE', '入参必须是对象')
  rejectUnknownKeys(raw, ROOT_KEYS, '入参')
  // 契约稳定的专用 reason_code（HTTP/工具两层都靠它判 400 原因，不能退化成通用码）。
  if (typeof raw.request_text !== 'string') {
    throw new JobDraftError('INVALID_TYPE', 'request_text 必须是字符串')
  }
  if (raw.request_text.trim() === '') {
    throw new JobDraftError('REQUEST_TEXT_EMPTY', 'request_text 不能是空白')
  }
  if (raw.request_text.trim().length > MAX_REQUEST_TEXT_CHARS) {
    throw new JobDraftError('REQUEST_TEXT_TOO_LONG', `request_text 超过 ${MAX_REQUEST_TEXT_CHARS} 字符`, {
      length: raw.request_text.trim().length,
    })
  }
  const requestText = readString(raw.request_text, 'request_text', MAX_REQUEST_TEXT_CHARS)
  const supplement = optionalString(raw.recruiter_supplement, 'recruiter_supplement', MAX_SUPPLEMENT_CHARS)
  const department = raw.department_context
  if (department !== undefined && department !== null && !isPlainObject(department)) {
    throw new JobDraftError('INVALID_TYPE', 'department_context 必须是对象')
  }
  const jobs = raw.historical_jobs
  if (jobs !== undefined && jobs !== null && !Array.isArray(jobs)) {
    throw new JobDraftError('INVALID_TYPE', 'historical_jobs 必须是数组')
  }
  if (Array.isArray(jobs) && jobs.length > MAX_HISTORY_ITEMS) {
    throw new JobDraftError('TOO_LONG', `historical_jobs 最多 ${MAX_HISTORY_ITEMS} 条`)
  }
  const rubrics = raw.historical_rubrics
  if (rubrics !== undefined && rubrics !== null && !Array.isArray(rubrics)) {
    throw new JobDraftError('INVALID_TYPE', 'historical_rubrics 必须是数组')
  }
  if (Array.isArray(rubrics) && rubrics.length > MAX_HISTORY_ITEMS) {
    throw new JobDraftError('TOO_LONG', `historical_rubrics 最多 ${MAX_HISTORY_ITEMS} 条`)
  }
  const proposal = parseProposal(raw.proposal)
  return {
    request_text: requestText,
    ...(supplement === undefined ? {} : { recruiter_supplement: supplement }),
    ...(isPlainObject(department) ? {
      department_context: {
        department_id: optionalString(department.department_id, 'department_context.department_id', 200),
        department_name: optionalString(department.department_name, 'department_context.department_name', 200),
        company_name: optionalString(department.company_name, 'department_context.company_name', 200),
        business_summary: optionalString(department.business_summary, 'department_context.business_summary', MAX_TEXT_ITEM_CHARS),
      },
    } : {}),
    ...(Array.isArray(jobs) ? {
      historical_jobs: jobs.map((entry, index) => {
        if (!isPlainObject(entry)) throw new JobDraftError('INVALID_TYPE', `historical_jobs[${index}] 必须是对象`)
        return {
          title: readString(entry.title, `historical_jobs[${index}].title`, MAX_TITLE_CHARS),
          ...(optionalString(entry.job_id, `historical_jobs[${index}].job_id`, 200) === undefined
            ? {} : { job_id: entry.job_id as string }),
          ...(optionalString(entry.code, `historical_jobs[${index}].code`, 200) === undefined
            ? {} : { code: entry.code as string }),
          ...(optionalString(entry.status, `historical_jobs[${index}].status`, 200) === undefined
            ? {} : { status: entry.status as string }),
          ...(optionalString(entry.department_name, `historical_jobs[${index}].department_name`, 200) === undefined
            ? {} : { department_name: entry.department_name as string }),
        }
      }),
    } : {}),
    ...(Array.isArray(rubrics) ? {
      historical_rubrics: rubrics.map((entry, index) => {
        if (!isPlainObject(entry)) throw new JobDraftError('INVALID_TYPE', `historical_rubrics[${index}] 必须是对象`)
        const dimensions = entry.dimensions
        if (!Array.isArray(dimensions)) {
          throw new JobDraftError('INVALID_TYPE', `historical_rubrics[${index}].dimensions 必须是数组`)
        }
        return {
          dimensions: dimensions.map((dimension, dimIndex) => {
            if (!isPlainObject(dimension)) {
              throw new JobDraftError('INVALID_TYPE', `historical_rubrics[${index}].dimensions[${dimIndex}] 必须是对象`)
            }
            return {
              key: readString(dimension.key, `historical_rubrics[${index}].dimensions[${dimIndex}].key`, 100),
              label: readString(dimension.label, `historical_rubrics[${index}].dimensions[${dimIndex}].label`, 200),
              ...(optionalString(dimension.kind, `historical_rubrics[${index}].dimensions[${dimIndex}].kind`, 50) === undefined
                ? {} : { kind: dimension.kind as string }),
              ...(typeof dimension.weight === 'number' ? { weight: dimension.weight } : {}),
            }
          }),
          ...(typeof entry.version_no === 'number' ? { version_no: entry.version_no } : {}),
          ...(optionalString(entry.job_id, `historical_rubrics[${index}].job_id`, 200) === undefined
            ? {} : { job_id: entry.job_id as string }),
        }
      }),
    } : {}),
    ...(proposal === undefined ? {} : { proposal }),
  }
}

// ---------------------------------------------------------------------------
//  缺失事实清单（不编造：没有的就是没有）
// ---------------------------------------------------------------------------

const MISSING_FACTS: readonly { field: string, question: string, why: string, blocking: boolean }[] = [
  { field: 'department', question: '这个岗位属于哪个部门？', why: '部门归属决定汇报线与招聘流程', blocking: true },
  { field: 'headcount', question: '这个岗位招几个人？', why: '编制影响招聘节奏与审批', blocking: true },
  { field: 'level', question: '这个岗位的职级范围是什么？', why: '职级决定薪酬带宽与面试轮次', blocking: false },
  { field: 'location', question: '工作地点在哪里？', why: '地点影响候选人范围', blocking: false },
  { field: 'salary', question: '薪酬区间是多少？', why: '薪酬区间影响候选人预期', blocking: false },
  { field: 'budget', question: '这个岗位的人力预算范围？', why: '预算决定可接受的薪酬上限', blocking: false },
  { field: 'priority', question: '这个岗位的招聘优先级？', why: '优先级决定资源投入顺序', blocking: false },
  { field: 'recruitment_reason', question: '为什么现在要招这个人（新增/替补/扩张）？', why: '招聘原因影响筛选侧重', blocking: false },
] as const

function collectMissing(proposal: JobDraftProposal | undefined): readonly MissingItem[] {
  const has = (value: unknown): boolean => value !== undefined && value !== null && String(value).trim() !== ''
  return MISSING_FACTS
    .filter((fact) => {
      if (proposal === undefined) return true
      switch (fact.field) {
        case 'department': return !has(proposal.department_id) && !has(proposal.department_name)
        case 'headcount': return proposal.headcount === undefined
        case 'level': return !has(proposal.level)
        case 'location': return !has(proposal.location)
        case 'salary': return !has(proposal.salary)
        case 'budget': return !has(proposal.budget)
        case 'priority': return !has(proposal.priority)
        case 'recruitment_reason': return !has(proposal.recruitment_reason)
        default: return true
      }
    })
    .map((fact) => ({ ...fact, source: 'MISSING' as const }))
}

// ---------------------------------------------------------------------------
//  Rubric 铁门
// ---------------------------------------------------------------------------

/** 权重归一到 Σ=1（basis points，避免浮点漂移）。 */
function rescaleBasisPoints(weights: readonly number[]): number[] {
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  if (total <= 0) return weights.map(() => Math.round(10_000 / Math.max(weights.length, 1)))
  const raw = weights.map((weight) => (weight / total) * 10_000)
  const floored = raw.map((value) => Math.floor(value))
  let remainder = 10_000 - floored.reduce((sum, value) => sum + value, 0)
  const order = raw
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction)
  const out = [...floored]
  for (const entry of order) {
    if (remainder <= 0) break
    out[entry.index] = (out[entry.index] ?? 0) + 1
    remainder -= 1
  }
  return out
}

/**
 * 校验并规范化模型给出的 criteria。
 *
 * 这是 A 方案留下的**确定性铁门**：模型可以自由起草维度，但必须过 R-VAL-1..13、
 * 权重合计为 1、机械判定字段只能来自白名单。
 * @param criteria - 模型给出的 criteria 数组。
 * @returns 规范化后的 criteria（权重已归一）。
 * @throws JobDraftError - 不合法时抛。
 */
export function normalizeCriteria(
  criteria: readonly Record<string, unknown>[],
): readonly Record<string, unknown>[] {
  if (criteria.length === 0) {
    throw new JobDraftError('CRITERIA_INVALID', 'criteria 不能为空：至少要有 1 条 MUST_HAVE 或 DISQUALIFIER')
  }
  const weights = criteria.map((criterion, index) => {
    const weight = criterion.weight
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0) {
      throw new JobDraftError('CRITERIA_INVALID', `criteria[${index}].weight 必须是非负数`, { index })
    }
    return weight
  })
  const bps = rescaleBasisPoints(weights)
  const normalized = criteria.map((criterion, index) => ({
    ...criterion,
    weight: (bps[index] ?? 0) / 10_000,
  }))
  const violations = validateDimensions(normalized)
  if (violations.length > 0) {
    throw new JobDraftError('CRITERIA_INVALID', 'Rubric 没有通过 R-VAL-1..13', {
      violations: violations.map((violation) => ({
        rule: violation.rule,
        reason_code: violation.reason_code,
        path: violation.path,
      })),
    })
  }
  return normalized
}

function buildRubricDraft(criteria: readonly Record<string, unknown>[]): RubricDraft {
  const normalized = normalizeCriteria(criteria)
  const mustHaveKeys = normalized.filter((c) => c.kind === 'MUST_HAVE').map((c) => String(c.key))
  const disqualifierKeys = normalized.filter((c) => c.kind === 'DISQUALIFIER').map((c) => String(c.key))
  const weightSum = normalized.reduce((sum, c) => sum + (c.weight as number), 0)
  return {
    criteria: normalized,
    rationale: normalized.map((criterion) => ({
      criterion_key: String(criterion.key),
      reason: String(criterion.rationale ?? criterion.label ?? ''),
      source: 'MODEL_DRAFT' as const,
    })),
    hard_gates: { must_have_keys: mustHaveKeys, disqualifier_keys: disqualifierKeys },
    round_focus: [],
    scorecard_fields: [],
    weight_sum: weightSum,
  }
}

// ---------------------------------------------------------------------------
//  草案组装（只组装模型给的内容 + 调用方给的上下文；不生成业务内容）
// ---------------------------------------------------------------------------

function sourcedItems(
  values: readonly string[] | undefined,
  reason: string,
): readonly SourcedTextItem[] {
  if (values === undefined) return []
  return values.map((text) => ({ text, reason, source: 'MODEL_DRAFT' as const }))
}

function fact<T>(value: T | undefined, reason: string): FactBlock<T> | undefined {
  if (value === undefined) return undefined
  return { value, source: 'MODEL_DRAFT', reason }
}

function buildHistory(input: JobDraftInput): HistoryBlock | undefined {
  const jobs = input.historical_jobs ?? []
  const rubrics = input.historical_rubrics ?? []
  if (jobs.length === 0 && rubrics.length === 0) return undefined
  return {
    matched_jobs: jobs.map((job) => ({
      title: job.title,
      matched_because: '调用方提供的历史岗位（不是从需求文本推断的）',
      source: 'HISTORY' as const,
      ...(job.code === undefined ? {} : { code: job.code }),
      ...(job.status === undefined ? {} : { status: job.status }),
    })),
    reference_rubrics: rubrics.map((rubric) => ({
      dimension_keys: rubric.dimensions.map((dimension) => dimension.key),
      note: '调用方提供的历史 Rubric（参考用，不直接复用）',
      source: 'HISTORY' as const,
      ...(rubric.version_no === undefined ? {} : { version_no: rubric.version_no }),
      ...(rubric.job_id === undefined ? {} : { job_id: rubric.job_id }),
    })),
    reason: '这些是调用方给的历史参考，不是模型推断',
  }
}

/**
 * 组装岗位草案。
 *
 * **不再从 request_text 抽取任何事实**：模型给了 `proposal` 就用它（校验后规范化），
 * 没给就返回空壳 + 缺失清单，让模型据此起草。
 * @param input - 已解析的输入。
 * @returns 岗位草案。
 * @throws JobDraftError - proposal 形状或 criteria 不合法时抛。
 */
export function buildJobDraft(input: JobDraftInput): JobDraft {
  const proposal = input.proposal
  const missing = collectMissing(proposal)
  const history = buildHistory(input)
  const department = proposal?.department_id !== undefined || proposal?.department_name !== undefined
    ? {
        ...(proposal.department_id === undefined ? {} : { department_id: proposal.department_id }),
        ...(proposal.department_name === undefined ? {} : { value: proposal.department_name }),
        source: 'MODEL_DRAFT' as const,
        reason: '模型起草时给出的部门归属',
      }
    : input.department_context?.department_id !== undefined
      || input.department_context?.department_name !== undefined
      ? {
          ...(input.department_context.department_id === undefined ? {} : { department_id: input.department_context.department_id }),
          ...(input.department_context.department_name === undefined ? {} : { value: input.department_context.department_name }),
          source: 'DEPARTMENT_CONTEXT' as const,
          reason: '调用方提供的部门上下文',
        }
      : undefined

  const job: JobDraft['job'] = {
    title: proposal?.title ?? '',
    title_source: proposal === undefined ? 'USER_INPUT' : 'MODEL_DRAFT',
    responsibilities: sourcedItems(proposal?.responsibilities, '模型起草'),
    success_profile: sourcedItems(proposal?.success_profile, '模型起草'),
    must_have: sourcedItems(proposal?.must_have, '模型起草'),
    nice_to_have: sourcedItems(proposal?.nice_to_have, '模型起草'),
    rounds: (proposal?.rounds ?? []).map((round) => ({
      name: round.name,
      focus: round.focus ?? [],
      reason: '模型起草的面试轮次',
      source: 'MODEL_DRAFT' as const,
    })),
    ...(department === undefined ? {} : { department }),
    ...(proposal?.headcount === undefined ? {} : { headcount: fact(proposal.headcount, '模型起草') }),
    ...(proposal?.level === undefined ? {} : { level: fact(proposal.level, '模型起草') }),
    ...(proposal?.location === undefined ? {} : { location: fact(proposal.location, '模型起草') }),
    ...(proposal?.salary === undefined ? {} : { salary: fact(proposal.salary, '模型起草') }),
    ...(proposal?.budget === undefined ? {} : { budget: fact(proposal.budget, '模型起草') }),
    ...(proposal?.priority === undefined ? {} : { priority: fact(proposal.priority, '模型起草') }),
    ...(proposal?.recruitment_reason === undefined
      ? {} : { recruitment_reason: fact(proposal.recruitment_reason, '模型起草') }),
    ...(proposal?.domain_context === undefined
      ? {} : { domain_context: fact(proposal.domain_context, '模型起草') }),
  }

  const rubricDraft = proposal === undefined
    ? { criteria: [], rationale: [], hard_gates: { must_have_keys: [], disqualifier_keys: [] }, round_focus: [], scorecard_fields: [], weight_sum: 0 }
    : buildRubricDraft(proposal.criteria)

  const warnings: DraftWarning[] = []
  if (proposal === undefined) {
    warnings.push({
      code: 'PROPOSAL_REQUIRED',
      message: '未提供 proposal：本工具不再从需求文本生成草案，请由模型起草后带上 proposal 再调用一次',
    })
  }
  if (proposal !== undefined && proposal.responsibilities.length === 0) {
    warnings.push({ code: 'RESPONSIBILITIES_EMPTY', message: '草案没有岗位职责，请补充' })
  }

  return {
    read_only: true,
    zero_write: true,
    status: 'OK',
    drafted_by_model: proposal !== undefined,
    job,
    rubric_draft: rubricDraft,
    missing_items: missing,
    warnings,
    ...(history === undefined ? {} : { history }),
    confirmation: confirmationBlock(),
  }
}

// ---------------------------------------------------------------------------
//  草案 → job_create 入参
// ---------------------------------------------------------------------------

export interface JobCreateArgs {
  readonly title: string
  readonly department_id?: string
  readonly department_name?: string
  readonly description_md: string
  readonly requirements_md: string
  readonly status: 'DRAFT'
  readonly criteria: readonly Record<string, unknown>[]
}

export function toRubricDimensions(draft: JobDraft): readonly Record<string, unknown>[] {
  return draft.rubric_draft.criteria.map((criterion) => ({ ...criterion }))
}

/**
 * 把草案映射到 `recruitment_job_create` 的入参（写入前最后一道闸）。
 * @param draft - 岗位草案。
 * @throws JobDraftError - 标题/正文超限或 criteria 不合法时抛。
 */
export function toJobCreateArgs(draft: JobDraft): JobCreateArgs {
  const title = draft.job.title.trim()
  if (title.length < 1 || title.length > MAX_TITLE_CHARS) {
    throw new JobDraftError('CRITERIA_INVALID', `岗位名称必须在 1..${MAX_TITLE_CHARS} 字符之间`, {
      length: title.length,
    })
  }
  const description = toJobDescriptionMarkdown(draft)
  const requirements = toJobRequirementsMarkdown(draft)
  if (description.length > MAX_JD_CHARS || requirements.length > MAX_JD_CHARS) {
    throw new JobDraftError('JD_TOO_LONG', `JD 正文超过 ${MAX_JD_CHARS} 字符`, {
      description_length: description.length,
      requirements_length: requirements.length,
      max: MAX_JD_CHARS,
    })
  }
  const criteria = toRubricDimensions(draft)
  const violations = validateDimensions(criteria)
  if (violations.length > 0) {
    throw new JobDraftError('CRITERIA_INVALID', '草案 criteria 没有通过 R-VAL-1..13，拒绝映射到 job_create', {
      violations: violations.map((violation) => ({
        rule: violation.rule,
        reason_code: violation.reason_code,
        path: violation.path,
      })),
    })
  }
  const department = draft.job.department
  const departmentId = department?.department_id
  const departmentName = department?.value
  return {
    title,
    ...(departmentId === undefined ? {} : { department_id: departmentId }),
    ...(departmentId !== undefined || departmentName === undefined
      ? {} : { department_name: departmentName }),
    description_md: description,
    requirements_md: requirements,
    status: 'DRAFT',
    criteria,
  }
}

// ---------------------------------------------------------------------------
//  草案 → markdown
// ---------------------------------------------------------------------------

function sourceLabel(source: DraftSource): string {
  switch (source) {
    case 'USER_INPUT': return '用户原话'
    case 'DEPARTMENT_CONTEXT': return '企业/部门上下文'
    case 'HISTORY': return '历史参考'
    case 'MODEL_DRAFT': return '模型起草'
    case 'DEFAULT_SUGGESTION': return '系统默认建议'
    case 'MISSING': return '缺失待确认'
    default: return String(source)
  }
}

function factLine(label: string, value: FactBlock<unknown> | DepartmentFactBlock | undefined): string {
  if (value === undefined) return `- ${label}：未提供，待确认（见「待人类确认清单」）`
  const shown = 'value' in value && typeof value.value !== 'undefined'
    ? String(value.value)
    : '（已提供 department_id，未提供显示名称）'
  return `- ${label}：${shown}（来源：${sourceLabel(value.source)}；${value.reason}）`
}

function renderSourcedItems(items: readonly SourcedTextItem[]): string[] {
  if (items.length === 0) return ['- （无）']
  return items.map((item) => `- ${item.text}（来源：${sourceLabel(item.source)}；理由：${item.reason}）`)
}

/**
 * 把草案渲染成 JD 正文（markdown）。**不含任何时间戳/随机**（同输入逐字节一致）。
 * @param draft - 岗位草案。
 */
export function toJobDescriptionMarkdown(draft: JobDraft): string {
  const lines: string[] = []
  lines.push(`# ${draft.job.title || '（待模型起草）'}（草案 · 待人类确认）`)
  lines.push('')
  lines.push('> 本 JD 由 `recruitment_job_draft` 校验并组装，**未经人类确认不得对外发布**；生成过程零写入。')
  lines.push('> 业务内容由 DSH 大模型根据需求起草；工具只做确定性校验与组装（D-217 / Issue #158）。')
  lines.push(`> 契约：job-draft ${JOB_DRAFT_CONTRACT_VERSION}；Rubric 草案可直接作为 \`recruitment_job_create\` 的 criteria。`)
  lines.push('')
  lines.push('## 一、招聘原因与业务上下文')
  lines.push(factLine('招聘原因', draft.job.recruitment_reason))
  lines.push(factLine('业务方向', draft.job.domain_context))
  lines.push('')
  lines.push('## 二、岗位职责')
  lines.push(...renderSourcedItems(draft.job.responsibilities))
  lines.push('')
  lines.push('## 三、成功画像')
  lines.push(...renderSourcedItems(draft.job.success_profile))
  lines.push('')
  lines.push('## 四、必备条件')
  lines.push(...renderSourcedItems(draft.job.must_have))
  lines.push('')
  lines.push('## 五、加分项')
  lines.push(...renderSourcedItems(draft.job.nice_to_have))
  lines.push('')
  lines.push('## 六、面试流程与每轮考察点')
  if (draft.job.rounds.length === 0) {
    lines.push('- （未提供）')
  } else {
    for (const [index, round] of draft.job.rounds.entries()) {
      lines.push(`### ${index + 1}. ${round.name}（来源：${sourceLabel(round.source)}）`)
      lines.push(`- 理由：${round.reason}`)
      for (const focus of round.focus) lines.push(`- 重点：${focus}`)
    }
  }
  lines.push('')
  lines.push('## 七、工作地点、职级、薪酬与编制')
  lines.push(factLine('工作地点', draft.job.location))
  lines.push(factLine('职级/级别', draft.job.level))
  lines.push(factLine('薪酬区间', draft.job.salary))
  lines.push(factLine('人力预算', draft.job.budget))
  lines.push(factLine('招聘人数', draft.job.headcount))
  lines.push(factLine('招聘优先级', draft.job.priority))
  lines.push('')
  lines.push('## 八、部门归属')
  lines.push(factLine('部门', draft.job.department))
  lines.push('')
  lines.push('## 九、Rubric 草案（筛选标准，待人类批准）')
  lines.push(`- 维度数：${draft.rubric_draft.criteria.length}；权重合计：${draft.rubric_draft.weight_sum}`)
  const rationaleByKey = new Map(draft.rubric_draft.rationale.map((entry) => [entry.criterion_key, entry]))
  for (const criterion of draft.rubric_draft.criteria) {
    const key = String(criterion.key)
    const rationale = rationaleByKey.get(key)
    const kind = String(criterion.kind)
    const weight = String(criterion.weight)
    const sourceText = rationale === undefined ? '' : `；来源：${sourceLabel(rationale.source)}；理由：${rationale.reason}`
    if (typeof criterion.field === 'string') {
      lines.push(`- [${kind}] ${String(criterion.label)}（key=${key}，weight=${weight}；机械判定：${criterion.field} ${String(criterion.operator)} ${String(criterion.value)}${sourceText}）`)
    } else {
      lines.push(`- [${kind}] ${String(criterion.label)}（key=${key}，weight=${weight}；需人判：${String(criterion.question ?? '')}${sourceText}）`)
    }
  }
  lines.push('')
  lines.push('## 十、待人类确认清单')
  if (draft.missing_items.length === 0) {
    lines.push('- （无缺失项）')
  } else {
    for (const item of draft.missing_items) {
      const blocking = item.blocking ? '【创建前必须确认】' : ''
      lines.push(`- [ ] ${blocking}${item.question}（字段：${item.field}；原因：${item.why}）`)
    }
  }
  lines.push('')
  lines.push('## 十一、边界声明')
  lines.push('- 本草案零写入：不建岗位、不写标准、不批准任何东西。')
  lines.push('- 确认/修改必须由人完成：确认后由人调用 `recruitment_job_create`；标准必须由人走 `recruitment_job_rubric_approve`。')
  lines.push('- 机械化字段只用 §6.3 白名单（年限/工作经历条目数/教育经历条目数/有工作经历/有教育经历）；学历、行业、软技能一律判断型。')
  return lines.join('\n')
}

/**
 * 把草案渲染成"任职要求"正文（markdown）。
 * @param draft - 岗位草案。
 */
export function toJobRequirementsMarkdown(draft: JobDraft): string {
  const lines: string[] = []
  lines.push(`# ${draft.job.title || '（待模型起草）'} · 任职要求（草案 · 待人类确认）`)
  lines.push('')
  lines.push('## 必备条件')
  lines.push(...renderSourcedItems(draft.job.must_have))
  lines.push('')
  lines.push('## 加分项')
  lines.push(...renderSourcedItems(draft.job.nice_to_have))
  lines.push('')
  lines.push('## 评分表字段')
  if (draft.rubric_draft.scorecard_fields.length === 0) lines.push('- （未提供）')
  for (const field of draft.rubric_draft.scorecard_fields) {
    lines.push(`- ${field.label}（key=${field.key}，类型=${field.type}；来源：${sourceLabel(field.source)}；理由：${field.reason}）`)
  }
  lines.push('')
  lines.push('## 筛选标准（Rubric 草案，待人类批准）')
  const rationaleByKey = new Map(draft.rubric_draft.rationale.map((entry) => [entry.criterion_key, entry]))
  for (const criterion of draft.rubric_draft.criteria) {
    const key = String(criterion.key)
    const rationale = rationaleByKey.get(key)
    lines.push(`- [${String(criterion.kind)}] ${String(criterion.label)}（key=${key}，weight=${String(criterion.weight)}）`
      + (rationale === undefined ? '' : `（来源：${sourceLabel(rationale.source)}；理由：${rationale.reason}）`))
  }
  lines.push('')
  lines.push('## 待明确项（未给即不编造）')
  for (const item of draft.missing_items) {
    lines.push(`- ${item.question}（字段：${item.field}）`)
  }
  if (draft.missing_items.length === 0) lines.push('- （无）')
  lines.push('')
  lines.push('> 本文件是草案：确认/修改必须由人完成；生成过程零写入。')
  return lines.join('\n')
}
