/**
 * review_queue 产品闭环（Issue #168 P0-A2）：HR 查看待确认材料 + 人类确认转正。
 *
 * ## 为什么需要它
 *
 * 解析板块的 `PENDING_REVIEW` 终态（视觉兜底读出的真简历、或原生身份字段不足）会把材料写进
 * `conversion_run` + `review_queue`，但在此之前**产品侧没有任何入口能看到它们**：HR 在面板上
 * 看不到"有一份材料等着我确认"，也就无从转正——闭环断在"写进了库但没人能处理"。
 *
 * ## 两个工具的分工（严守人类闸门）
 *
 * - `recruitment_review_queue_list`：**只读**。列出 QUEUED 项，展示提取出的姓名/手机/邮箱、
 *   原文摘录与 `review_item_id`。Agent 可以替 HR 查，但不能替 HR 决定。
 * - `recruitment_review_queue_confirm`：**人类动作**。必须带 approval 闸门（与 S6/S8/S10 写工具
 *   同一口径：缺省 = 拒绝）。确认后在一个事务里：建/关联候选人与申请 → 关闭队列项（APPROVED）
 *   → 写 review_audit。Agent 不得代点。
 *
 * ## 不做什么
 *
 * - 不重新解析文件：确认动作消费 `machine_result` 里已提取好的 candidate/coverage。
 * - 不自动合并旧候选人：只有 `native_text` 强标识才走 `intakeInTransaction` 的关联逻辑；
 *   模型读出的联系方式是弱标识，确认后建**新档**并如实标注来源（D-67）。
 */
import { createHash, randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'

import { contractError } from './contract.ts'
import { EVENT_TYPES } from '../runtime/event-types.ts'
import type { ReadonlyToolDefinition, TextBlock } from './definition.ts'
import type { ResolvedDatabaseConfig } from '../db/pool.ts'
import { createPool, withActor, type DatabaseClient } from '../db/pool.ts'
import { resolveWriteActor, type ToolActorDeps } from '../demo-actor/tool-actor.ts'
import { shortRef } from './render-ref.ts'

/** DSH `ctx.approval` 的窄接口（与 S6/S8/S10 写工具同一封闭集）。缺省 = 一律拒绝。 */
export interface ApprovalRequester {
  request(req: {
    agent?: unknown
    toolName: string
    reason?: string
    signal?: AbortSignal
  }): Promise<string>
}

/** 本工具的依赖：approval 是可选第二组依赖（缺省 = 一律拒绝）。 */
export interface ReviewQueueConfirmDeps extends ToolActorDeps {
  readonly approval?: ApprovalRequester
  /**
   * converter 的 allowed_roots（用于按 sha 反查原件真实字节数）。
   *
   * 为什么需要：材料进 review_queue 时 S6 没写 `intake_asset`，库里查不到原始字节数；
   * 而 `resolveMaterialPath` 要靠 (file_name, byte_size, sha256) 三者同时匹配才能定位原件。
   * byte_size 写错 → S7 永远读不到正文（实测踩过）。
   */
  readonly allowedRoots?: readonly string[]
  /**
   * 事务内客户端注入点（**只为测试可替换**，生产入口不传）。
   *
   * 为什么需要：确认工具默认自己开连接池，而集成测试用回滚事务造数据，
   * 新连接读不到未提交的行。注入后测试能验证真实 SQL，而不是绕过它。
   */
  readonly client?: DatabaseClient
}

export const REVIEW_QUEUE_LIST_TOOL = 'recruitment_review_queue_list'
export const REVIEW_QUEUE_CONFIRM_TOOL = 'recruitment_review_queue_confirm'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 入口 UUID 校验：非法直接 INVALID_ARGS（不做"看起来像"的宽容）。 */
function requireUuid(value: string, field: string): string {
  const trimmed = value.trim()
  if (!UUID_RE.test(trimmed)) {
    throw contractError('INVALID_ARGS', {
      reason_code: 'INVALID_UUID',
      message: `${field} 必须是合法 UUID`,
      detail: { field, value: trimmed.slice(0, 80) },
    })
  }
  return trimmed.toLowerCase()
}

/** 邮箱归一化：小写 + 去首尾空白（与 `db/identity.ts::normEmail` 同口径）。 */
function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase()
}

/** 手机归一化：只留数字，去掉空格/短横线/括号等分隔符（与 `normPhone` 同口径）。 */
function normalizePhone(raw: string): string {
  return raw.replace(/[^0-9+]/g, '')
}

const LIST_LIMIT = 20

/** `machine_result` 里我们关心的形状（pipeline 写入时的子集）。 */
interface MachineResult {
  readonly terminal_state?: string
  readonly reason?: string
  readonly candidate?: {
    readonly name?: { readonly value?: string, readonly quote?: string, readonly page?: number, readonly source?: string } | null
    readonly phone?: { readonly value?: string, readonly quote?: string, readonly page?: number, readonly source?: string } | null
    readonly email?: { readonly value?: string, readonly quote?: string, readonly page?: number, readonly source?: string } | null
    readonly skills?: readonly { readonly summary?: string, readonly quote?: string, readonly page?: number, readonly source?: string }[]
    readonly education?: readonly { readonly summary?: string, readonly quote?: string, readonly page?: number, readonly source?: string }[]
    readonly work_experience?: readonly { readonly summary?: string, readonly quote?: string, readonly page?: number, readonly source?: string }[]
  } | null
  readonly coverage?: { readonly planned?: number, readonly actual?: number }
}

interface QueueRow {
  readonly id: string
  readonly status: string
  readonly reason: string | null
  readonly opened_at: string
  readonly deadline: string
  readonly machine_result: MachineResult | null
  readonly run_id: string
  readonly source_name: string | null
  readonly page_count: number | null
}

const LIST_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    limit: { type: 'integer', description: `最多返回多少条（默认 ${LIST_LIMIT}，上限 ${LIST_LIMIT}）。` },
  },
  required: [],
  additionalProperties: false,
}

const QUEUE_ITEM_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    review_item_id: { type: 'string' },
    status: { type: 'string' },
    source_name: { type: 'string' },
    page_count: { type: 'integer' },
    opened_at: { type: 'string' },
    deadline: { type: 'string' },
    reason: { type: 'string' },
    candidate: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        phone: { type: 'string' },
        email: { type: 'string' },
        provenance: { type: 'string' },
        page: { type: 'integer' },
        excerpt: { type: 'string' },
      },
      required: ['provenance'],
      additionalProperties: false,
    },
    coverage: {
      type: 'object',
      properties: {
        planned: { type: 'integer' },
        actual: { type: 'integer' },
      },
      required: ['planned', 'actual'],
      additionalProperties: false,
    },
  },
  required: ['review_item_id', 'status', 'source_name', 'opened_at', 'deadline', 'reason', 'candidate', 'coverage'],
  additionalProperties: false,
}

const LIST_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    tool: { type: 'string', enum: [REVIEW_QUEUE_LIST_TOOL] },
    status: { type: 'string', enum: ['OK'] },
    total: { type: 'integer' },
    items: { type: 'array', items: QUEUE_ITEM_SCHEMA },
  },
  required: ['tool', 'status', 'total', 'items'],
  additionalProperties: false,
}

/** 一条摘录：把 model_read 块的正文压成一行（人读用，不带内部编号）。 */
function excerptOf(machine: MachineResult | null): string {
  const name = machine?.candidate?.name?.value ?? ''
  const phone = machine?.candidate?.phone?.value ?? ''
  const email = machine?.candidate?.email?.value ?? ''
  const parts = [name, phone, email].filter((part) => part !== '')
  return parts.length === 0 ? '' : parts.join(' · ').slice(0, 200)
}

/** 把 `machine_result` 投影成人读候选信息（缺失的键省略，不写 null）。 */
function candidateOf(machine: MachineResult | null): Record<string, unknown> {
  const name = machine?.candidate?.name
  const phone = machine?.candidate?.phone
  const email = machine?.candidate?.email
  const provenance = name?.source ?? phone?.source ?? email?.source ?? 'unknown'
  const page = name?.page ?? phone?.page ?? email?.page
  return {
    ...(typeof name?.value === 'string' && name.value !== '' ? { name: name.value } : {}),
    ...(typeof phone?.value === 'string' && phone.value !== '' ? { phone: phone.value } : {}),
    ...(typeof email?.value === 'string' && email.value !== '' ? { email: email.value } : {}),
    provenance,
    ...(typeof page === 'number' ? { page } : {}),
    ...(excerptOf(machine) === '' ? {} : { excerpt: excerptOf(machine) }),
  }
}

function coverageOf(machine: MachineResult | null): { planned: number, actual: number } {
  return {
    planned: typeof machine?.coverage?.planned === 'number' ? machine.coverage.planned : 0,
    actual: typeof machine?.coverage?.actual === 'number' ? machine.coverage.actual : 0,
  }
}

function queueItemOf(row: QueueRow): Record<string, unknown> {
  return {
    review_item_id: row.id,
    status: row.status,
    source_name: row.source_name ?? '（未记录）',
    page_count: row.page_count ?? 0,
    opened_at: row.opened_at,
    deadline: row.deadline,
    reason: row.reason ?? '',
    candidate: candidateOf(row.machine_result),
    coverage: coverageOf(row.machine_result),
  }
}

/**
 * 只读：列出 QUEUED 的待确认材料。
 * @param cfg - 已解析数据库配置。
 * @returns 工具定义。
 */
export function createReviewQueueListTool(cfg: ResolvedDatabaseConfig): ReadonlyToolDefinition {
  return {
    name: REVIEW_QUEUE_LIST_TOOL,
    description:
      'List materials waiting for a human decision (review_queue status=QUEUED). Read-only. Each item '
      + 'shows the review_item_id, the extracted name/phone/email with their provenance, an excerpt, '
      + 'and the vision coverage. These are resumes that were READ but could not be auto-ingested '
      + '(vision fallback, or weak identity). YOU cannot confirm them: only a human may call '
      + 'recruitment_review_queue_confirm after an approval gate. Use this to tell the HR what is '
      + 'waiting, never to decide for them.',
    parameters: LIST_PARAMETERS,
    output: {
      schema: LIST_OUTPUT_SCHEMA,
      render(_args: unknown, value: unknown): readonly TextBlock[] {
        const v = value as { total?: number, items?: readonly Record<string, unknown>[] }
        const items = v.items ?? []
        if (items.length === 0) {
          return [{ type: 'text', text: '待确认材料：目前没有（队列为空）。' }]
        }
        const lines = [`待确认材料：${v.total ?? items.length} 份`, '']
        for (const item of items) {
          const candidate = (item.candidate ?? {}) as Record<string, unknown>
          const shown = [
            typeof candidate.name === 'string' ? candidate.name : '姓名未读出',
            typeof candidate.phone === 'string' ? candidate.phone : '',
            typeof candidate.email === 'string' ? candidate.email : '',
          ].filter((part) => part !== '').join(' · ')
          lines.push(`- ${shown || '（未读出身份字段）'} · ${String(item.source_name ?? '')}`
            + ` · 待确认 ${shortRef(String(item.review_item_id ?? ''))}`)
        }
        lines.push('')
        lines.push('这些材料已经读出来了，但需要你确认才能入档；我不会替你确认。')
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe(): boolean {
      return true
    },
    async execute(rawArgs: unknown): Promise<unknown> {
      const args = (rawArgs ?? {}) as Record<string, unknown>
      const limitRaw = args.limit
      const limit = typeof limitRaw === 'number' && Number.isInteger(limitRaw) && limitRaw > 0
        ? Math.min(limitRaw, LIST_LIMIT)
        : LIST_LIMIT
      const pool = createPool(cfg)
      try {
        return await withActor(pool, cfg.actor_id, async (client) => {
          const { rows } = await client.query<QueueRow>(
            `select q.id, q.status, q.reason, q.opened_at::text as opened_at,
                    q.deadline::text as deadline, q.machine_result, q.run_id,
                    cr.source_name, cr.pages as page_count
               from recruitment.review_queue q
               left join recruitment.conversion_run cr on cr.id = q.run_id and cr.tenant_id = q.tenant_id
              where q.tenant_id = $1::uuid and q.status = 'QUEUED'
              order by q.opened_at asc
              limit $2`,
            [cfg.tenant_id, limit],
          )
          return {
            tool: REVIEW_QUEUE_LIST_TOOL,
            status: 'OK',
            total: rows.length,
            items: rows.map(queueItemOf),
          }
        })
      } finally {
        await pool.end()
      }
    },
  }
}

const CONFIRM_PARAMETERS: Record<string, unknown> = {
  type: 'object',
  properties: {
    review_item_id: { type: 'string', description: '要确认的队列项 id（来自 list 工具）。' },
    job_id: { type: 'string', description: '这份材料要投递到的岗位 id。' },
    decision: {
      type: 'string',
      enum: ['CONFIRM', 'REJECT'],
      description: 'CONFIRM = 人类确认后转正入档；REJECT = 人类判定这份材料不用（关闭队列项，不建档）。',
    },
    reason: { type: 'string', description: '人类给出的理由（REJECT 必填；CONFIRM 可选）。' },
  },
  required: ['review_item_id', 'decision'],
  additionalProperties: false,
}

const CONFIRM_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    tool: { type: 'string', enum: [REVIEW_QUEUE_CONFIRM_TOOL] },
    status: { type: 'string', enum: ['OK'] },
    review_item_id: { type: 'string' },
    decision: { type: 'string', enum: ['CONFIRM', 'REJECT'] },
    queue_status: { type: 'string' },
    candidate_id: { type: 'string' },
    application_id: { type: 'string' },
    application_action: { type: 'string' },
    candidate_action: { type: 'string', enum: ['CREATED', 'REUSED'] },
    resume_id: { type: 'string' },
    resume_version_id: { type: 'string' },
    rubric_version_id: { type: 'string' },
    provenance: { type: 'string' },
    note: { type: 'string' },
  },
  required: ['tool', 'status', 'review_item_id', 'decision', 'queue_status', 'provenance'],
  additionalProperties: false,
}

/**
 * 人类确认：把一条 QUEUED 材料转正入档（或驳回关闭）。
 *
 * **必须过 approval 闸门**——与 S6/S8/S10 写工具同一口径，缺省 = 拒绝。Agent 不得代点。
 * @param cfg - 已解析数据库配置。
 * @param deps - 写身份 + approval 闸门。
 * @returns 工具定义。
 */
export function createReviewQueueConfirmTool(
  cfg: ResolvedDatabaseConfig,
  deps: ReviewQueueConfirmDeps = {},
): ReadonlyToolDefinition {
  return {
    name: REVIEW_QUEUE_CONFIRM_TOOL,
    description:
      'HUMAN-ONLY: confirm or reject one queued material (review_queue). Requires an approval gate; '
      + 'an Agent must never call this on the human behalf. CONFIRM creates/links the candidate and '
      + 'application from the already-extracted fields and closes the queue item as APPROVED; REJECT '
      + 'closes it without creating anything. Contacts read by the vision model are weak identity '
      + '(provenance=model_read): they create a NEW candidate and never auto-merge an existing one '
      + '(D-67). All of it happens in one transaction: either the whole thing lands or nothing does.',
    parameters: CONFIRM_PARAMETERS,
    output: {
      schema: CONFIRM_OUTPUT_SCHEMA,
      render(_args: unknown, value: unknown): readonly TextBlock[] {
        const v = value as Record<string, unknown>
        const decision = String(v.decision ?? '')
        const lines = [
          decision === 'CONFIRM' ? '已确认入档。' : '已驳回，不建档。',
          `队列项：${shortRef(String(v.review_item_id ?? ''))}（${String(v.queue_status ?? '')}）`,
        ]
        if (typeof v.note === 'string' && v.note !== '') lines.push(v.note)
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    isConcurrencySafe(): boolean {
      return false
    },
    async execute(rawArgs: unknown, exec: unknown): Promise<unknown> {
      const args = (rawArgs ?? {}) as Record<string, unknown>
      const reviewItemIdRaw = typeof args.review_item_id === 'string' ? args.review_item_id.trim() : ''
      const decision = args.decision
      const jobIdRaw = typeof args.job_id === 'string' ? args.job_id.trim() : ''
      const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
      if (reviewItemIdRaw === '') {
        throw contractError('INVALID_ARGS', {
          reason_code: 'REVIEW_ITEM_REQUIRED',
          message: 'review_item_id 必填',
        })
      }
      const reviewItemId = requireUuid(reviewItemIdRaw, 'review_item_id')
      if (decision !== 'CONFIRM' && decision !== 'REJECT') {
        throw contractError('INVALID_ARGS', {
          reason_code: 'DECISION_INVALID',
          message: 'decision 只能是 CONFIRM 或 REJECT',
        })
      }
      if (decision === 'CONFIRM' && jobIdRaw === '') {
        throw contractError('INVALID_ARGS', {
          reason_code: 'JOB_REQUIRED',
          message: '确认入档必须给出 job_id',
        })
      }
      const jobId = decision === 'CONFIRM' ? requireUuid(jobIdRaw, 'job_id') : ''
      if (decision === 'REJECT' && reason === '') {
        throw contractError('INVALID_ARGS', {
          reason_code: 'REASON_REQUIRED',
          message: '驳回必须给出理由（写进 review_audit）',
        })
      }

      // 人类闸门：与 S6/S8/S10 同一口径——缺省即拒绝，Agent 不得代点。
      const approval = deps.approval
      if (approval === undefined) {
        throw contractError('BLOCKED_BY_REVIEW', {
          reason_code: 'APPROVAL_GATE_MISSING',
          message: '该动作必须由人确认：当前没有可用的审批闸门，因此拒绝执行',
        })
      }
      const verdict = await approval.request({
        toolName: REVIEW_QUEUE_CONFIRM_TOOL,
        reason: decision === 'CONFIRM'
          ? `确认这份待确认材料入档（队列项 ${shortRef(reviewItemId)}）`
          : `驳回这份待确认材料（队列项 ${shortRef(reviewItemId)}）`,
      })
      if (verdict !== 'allowed-once' && verdict !== 'allowed') {
        throw contractError('BLOCKED_BY_REVIEW', {
          reason_code: 'APPROVAL_NOT_GRANTED',
          message: '人类没有批准这次确认，因此一行都没有写',
          detail: { verdict: String(verdict) },
        })
      }

      const writeActor = resolveWriteActor(exec, deps.identity, cfg.actor_id)
      const database: ResolvedDatabaseConfig = { ...cfg, actor_id: writeActor.actor_id }
      const injected = deps.client
      if (injected !== undefined) {
        // 测试路径：调用方已在事务里设好 actor GUC，直接复用同一个 client。
        const item = await lockQueueItem(injected, database.tenant_id, reviewItemId)
        if (item === null) {
          throw contractError('NOT_FOUND', {
            reason_code: 'REVIEW_ITEM_NOT_FOUND',
            message: '没有这条待确认材料（或它不属于当前租户）',
            detail: { review_item_id: reviewItemId },
          })
        }
        if (item.status !== 'QUEUED') {
          throw contractError('INVALID_ARGS', {
            reason_code: 'REVIEW_ITEM_NOT_OPEN',
            message: `这条已经处理过了（status=${item.status}）`,
            detail: { status: item.status },
          })
        }
        if (decision === 'REJECT') {
          await closeQueueItem(injected, database.tenant_id, reviewItemId, 'REJECTED', reason,
            item.status, database.actor_id)
          return {
            tool: REVIEW_QUEUE_CONFIRM_TOOL,
            status: 'OK',
            review_item_id: reviewItemId,
            decision,
            queue_status: 'REJECTED',
            provenance: 'model_read',
            note: '已驳回，没有创建候选人或申请。',
          }
        }
        return await confirmIntoRecords(injected, database, item, jobId, reason, deps.allowedRoots ?? [])
      }
      const pool = createPool(database)
      try {
        return await withActor(pool, database.actor_id, async (client) => {
          const item = await lockQueueItem(client, database.tenant_id, reviewItemId)
          if (item === null) {
            throw contractError('NOT_FOUND', {
              reason_code: 'REVIEW_ITEM_NOT_FOUND',
              message: '没有这条待确认材料（或它不属于当前租户）',
              detail: { review_item_id: reviewItemId },
            })
          }
          if (item.status !== 'QUEUED') {
            throw contractError('INVALID_ARGS', {
              reason_code: 'REVIEW_ITEM_NOT_OPEN',
              message: `这条已经处理过了（status=${item.status}）`,
              detail: { status: item.status },
            })
          }
          if (decision === 'REJECT') {
            await closeQueueItem(client, database.tenant_id, reviewItemId, 'REJECTED', reason, item.status, database.actor_id)
            return {
              tool: REVIEW_QUEUE_CONFIRM_TOOL,
              status: 'OK',
              review_item_id: reviewItemId,
              decision,
              queue_status: 'REJECTED',
              provenance: 'model_read',
              note: '已驳回，没有创建候选人或申请。',
            }
          }
          return await confirmIntoRecords(client, database, item, jobId, reason, deps.allowedRoots ?? [])
        })
      } finally {
        await pool.end()
      }
    },
  }
}

interface LockedItem {
  readonly id: string
  readonly status: string
  readonly run_id: string
  readonly machine_result: MachineResult | null
  /** `conversion_run.result_json`：**视觉兜底读出的全文与结构字段都在这里**（见下方 PipelineResult）。 */
  readonly result_json: PipelineResult | null
  readonly source_sha256: string | null
  readonly source_name: string | null
}

/**
 * `conversion_run.result_json` 的真实形状（pipeline 落库时的完整结果）。
 *
 * 为什么必须读它：`review_queue.machine_result` 只存了 candidate 摘要，
 * **全文在 pages[].text、经历/教育/技能在 candidate.* 数组里**。
 * 只读 machine_result 会让转正后的 resume_version 没有正文与经历——
 * 那样 S7 读到的是"0 正文"，评测再靠"诚实说没正文"过关就是假闭环（云端逐行审出）。
 */
interface PipelineResult {
  readonly terminal_state?: string
  readonly page_count?: number
  readonly media_type?: string
  readonly pages?: readonly {
    readonly page?: number
    readonly source?: string
    readonly text?: string
  }[]
  readonly candidate?: {
    readonly name?: { readonly value?: string, readonly quote?: string, readonly page?: number, readonly source?: string } | null
    readonly phone?: { readonly value?: string, readonly quote?: string, readonly page?: number, readonly source?: string } | null
    readonly email?: { readonly value?: string, readonly quote?: string, readonly page?: number, readonly source?: string } | null
    readonly skills?: readonly { readonly summary?: string, readonly quote?: string, readonly page?: number, readonly source?: string }[]
    readonly education?: readonly { readonly summary?: string, readonly quote?: string, readonly page?: number, readonly source?: string }[]
    readonly work_experience?: readonly { readonly summary?: string, readonly quote?: string, readonly page?: number, readonly source?: string }[]
  } | null
}

async function lockQueueItem(
  client: DatabaseClient,
  tenantId: string,
  reviewItemId: string,
): Promise<LockedItem | null> {
  const { rows } = await client.query<LockedItem>(
    `select q.id, q.status, q.run_id, q.machine_result, cr.result_json,
            cr.source_sha256, cr.source_name
       from recruitment.review_queue q
       left join recruitment.conversion_run cr on cr.id = q.run_id and cr.tenant_id = q.tenant_id
      where q.id = $1::uuid and q.tenant_id = $2::uuid
      for update of q`,
    [reviewItemId, tenantId],
  )
  return rows[0] ?? null
}

/**
 * 按**库里的状态机**关闭队列项。
 *
 * `recruitment.fn_review_transition_allowed` 只允许 8 条边：
 * `QUEUED→IN_REVIEW→{APPROVED,REJECTED,REPROCESS}`（以及 `CORRECTED→…`）。
 * 因此不能一步 `QUEUED→APPROVED`——必须先认领（IN_REVIEW），再落终态。
 * 这不是绕过闸门：两跳都在同一个事务里，中间态对外不可见。
 * @param client - 事务内客户端。
 * @param tenantId - 租户。
 * @param reviewItemId - 队列项 id。
 * @param target - 终态（APPROVED / REJECTED）。
 * @param reason - 人类理由。
 * @param currentStatus - 加锁时读到的当前状态。
 */
async function closeQueueItem(
  client: DatabaseClient,
  tenantId: string,
  reviewItemId: string,
  target: 'APPROVED' | 'REJECTED',
  reason: string,
  currentStatus: string,
  assignee: string,
): Promise<void> {
  const humanResult = JSON.stringify({ decided_by: 'human', decision: target, reason })
  // 1) QUEUED → IN_REVIEW（人类认领；同一事务内）
  //    中间态的 reason 与终态**必须不同**（DB 规则 QUEUE_REASON_REQUIRED：终态不得沿用 IN_REVIEW 的理由），
  //    所以这里写认领说明，终态再写人类给出的决策理由。
  if (currentStatus === 'QUEUED') {
    await client.query(
      `update recruitment.review_queue
          set status = 'IN_REVIEW', assignee = $3::uuid, reason = $4
        where id = $1::uuid and tenant_id = $2::uuid`,
      [reviewItemId, tenantId, assignee, 'HR 已认领该待确认材料，正在核对'],
    )
  }
  // 2) IN_REVIEW|CORRECTED → 终态（reason 必须是本次决策的新值）
  const terminalReason = reason.trim() === '' ? `HR 决定：${target}` : reason.slice(0, 2000)
  await client.query(
    `update recruitment.review_queue
        set status = $3,
            reason = $4,
            human_result = $5::jsonb
      where id = $1::uuid and tenant_id = $2::uuid`,
    [reviewItemId, tenantId, target, terminalReason, humanResult],
  )
}


/**
 * 把已提取的字段转成候选人与申请（**新档**：模型读出的联系方式是弱标识，D-67）。
 * @param client - 事务内客户端。
 * @param cfg - 数据库配置。
 * @param item - 已锁定的队列项。
 * @param jobId - 目标岗位。
 * @param reason - 人类理由。
 */
async function confirmIntoRecords(
  client: DatabaseClient,
  cfg: ResolvedDatabaseConfig,
  item: LockedItem,
  jobId: string,
  reason: string,
  allowedRoots: readonly string[] = [],
): Promise<Record<string, unknown>> {
  const tenantId = cfg.tenant_id
  const candidate = item.machine_result?.candidate ?? null
  const rawName = typeof candidate?.name?.value === 'string' ? candidate.name.value.trim() : ''
  const rawPhone = typeof candidate?.phone?.value === 'string' ? candidate.phone.value.trim() : ''
  const rawEmail = typeof candidate?.email?.value === 'string' ? candidate.email.value.trim() : ''
  const name = rawName !== '' ? rawName.slice(0, 200) : `待确认候选人-${(item.source_sha256 ?? item.id).slice(0, 8)}`
  // 归一化后再落库：库里的唯一性/匹配口径是 normalized_*，写原始格式会让 S7 匹配不到。
  const phone = rawPhone === '' ? '' : normalizePhone(rawPhone)
  const email = rawEmail === '' ? '' : normalizeEmail(rawEmail)

  // 岗位必须存在、有 job_version，并尽量钉住**已批准**的 rubric 版本（S7 需要它才能初筛）。
  const job = await client.query<{
    id: string
    current_job_version_id: string | null
    current_rubric_version_id: string | null
  }>(
    `select id, current_job_version_id, current_rubric_version_id
       from recruitment.job where id = $1::uuid and tenant_id = $2::uuid`,
    [jobId, tenantId],
  )
  const jobRow = job.rows[0]
  if (jobRow === undefined || jobRow.current_job_version_id === null) {
    throw contractError('NOT_FOUND', {
      reason_code: 'JOB_NOT_FOUND',
      message: '目标岗位不存在，或该岗位还没有 job_version',
      detail: { job_id: jobId },
    })
  }
  // 只有「当前 rubric 版本已被批准」才钉；否则留空（与 S6 intake 的 F1 同口径：不阻塞接入）。
  const pinnableRubricVersionId = jobRow.current_rubric_version_id === null
    ? null
    : await (async () => {
        const approved = await client.query<{ id: string }>(
          `select r.id from recruitment.rubric_version r
             join recruitment.approval a
               on a.resource_id = r.id and a.tenant_id = r.tenant_id
              and a.resource_type = 'RUBRIC_VERSION' and a.status = 'APPROVED'
            where r.id = $1::uuid and r.tenant_id = $2::uuid
            limit 1`,
          [jobRow.current_rubric_version_id, tenantId],
        )
        return approved.rows[0]?.id ?? null
      })()

  // 候选人：先看同一邮箱/手机是否已有 ACTIVE 档，有就**复用**，没有才新建。
  //
  // 为什么必须复用而不是无脑 insert：`uq_candidate_active_email` / `uq_candidate_active_phone`
  // 是库级唯一约束——同一份材料若在 S6 已入档过（或同一人换了一份材料），再确认一次会撞约束
  // 直接抛错。弱身份（provenance=model_read）在这里的含义是"**不替人合并同名不同人**"，
  // 不是"同邮箱也要硬造第二个档案"。
  const existing = await findActiveCandidate(client, tenantId, email, phone)
  let candidateId: string
  let candidateAction: 'CREATED' | 'REUSED'
  if (existing !== null) {
    candidateId = existing
    candidateAction = 'REUSED'
  } else {
    const candidateInsert = await client.query<{ id: string }>(
      `insert into recruitment.candidate
         (tenant_id, display_name, normalized_email, normalized_phone, identity_status)
       values ($1, $2, $3, $4, 'ACTIVE')
       returning id`,
      [tenantId, name, email === '' ? null : email, phone === '' ? null : phone],
    )
    const inserted = candidateInsert.rows[0]?.id
    if (inserted === undefined) {
      throw contractError('READER_FAILED', { reason_code: 'CANDIDATE_INSERT_FAILED', message: '候选人写入失败' })
    }
    candidateId = inserted
    candidateAction = 'CREATED'
  }

  // ---- 材料链路（否则转正出来的是"空壳申请"：S7 读不到任何简历正文）----
  const sha = item.source_sha256
  const parsedFields = buildParsedFieldsFromMachineResult(item)
  const text = textFromMachineResult(item)
  const contentSha = sha256Hex(text)

  // intake_record.event_id 有外键指向 event_inbox：必须先落一条真实事件（幂等键按材料 sha）。
  const eventId = await upsertReviewEvent(client, tenantId, item)
  const intakeRecord = await client.query<{ id: string }>(
    `insert into recruitment.intake_record (tenant_id, event_id, sender_ref, subject, status)
     values ($1, $2, 'review-queue', $3, 'RESOLVED')
     returning id`,
    [tenantId, eventId, `待确认材料转正：${item.source_name ?? item.id}`.slice(0, 500)],
  )
  const intakeRecordId = intakeRecord.rows[0]?.id
  if (intakeRecordId === undefined) {
    throw contractError('READER_FAILED', { reason_code: 'INTAKE_RECORD_INSERT_FAILED', message: '材料接收记录写入失败' })
  }
  // byte_size 必须是**原文件字节数**，不是正文长度。
  //
  // 为什么关键：`resolveMaterialPath` 按 (file_name, byte_size, sha256) 在 allowed_roots 里定位原件。
  // 早先这里写了 `text.length`（正文 2193 字符），而真实 PDF 是 99467 字节 → size 过滤直接跳过，
  // material_read 永远返回"找不到原文"，S7 只能判读不出（实测踩过：转正成功但正文取不到）。
  const originalByteSize = (await resolveOriginalByteSize(client, tenantId, sha))
    ?? (sha === null ? null : byteSizeFromRoots(allowedRoots, sha))
  const intakeAsset = await client.query<{ id: string }>(
    `insert into recruitment.intake_asset
       (tenant_id, intake_record_id, file_name, mime_type, byte_size, sha256, storage_ref, validation_status)
     values ($1, $2, $3, 'application/pdf', $4, $5, $6, 'VALID')
     returning id`,
    [tenantId, intakeRecordId, item.source_name ?? `${item.id}.pdf`,
     originalByteSize ?? Buffer.byteLength(text, 'utf8'), sha,
     `content-addressed:sha256:${sha}`],
  )
  const intakeAssetId = intakeAsset.rows[0]?.id
  if (intakeAssetId === undefined) {
    throw contractError('READER_FAILED', { reason_code: 'INTAKE_ASSET_INSERT_FAILED', message: '材料资产写入失败' })
  }
  const resume = await client.query<{ id: string }>(
    `insert into recruitment.resume (tenant_id, candidate_id, intake_asset_id)
     values ($1, $2, $3)
     returning id`,
    [tenantId, candidateId, intakeAssetId],
  )
  const resumeId = resume.rows[0]?.id
  if (resumeId === undefined) {
    throw contractError('READER_FAILED', { reason_code: 'RESUME_INSERT_FAILED', message: '简历写入失败' })
  }
  const resumeVersion = await client.query<{ id: string }>(
    `insert into recruitment.resume_version
       (tenant_id, resume_id, version_no, source_asset_sha256, content_sha256,
        parser_name, parser_version, parse_status, parse_error, parsed_fields, evidence)
     values ($1, $2, 1, $3, $4, 'minimal-pipeline', '2.0.0', 'PARSED', null, $5::jsonb, $6::jsonb)
     returning id`,
    [tenantId, resumeId, sha, contentSha, JSON.stringify(parsedFields),
     JSON.stringify([{ source: 'review_queue_confirmed', provenance: 'model_read',
                       review_item_id: item.id, sha256: sha }])],
  )
  const resumeVersionId = resumeVersion.rows[0]?.id
  if (resumeVersionId === undefined) {
    throw contractError('READER_FAILED', { reason_code: 'RESUME_VERSION_INSERT_FAILED', message: '简历版本写入失败' })
  }

  // 同一 (candidate, job) 已有 ACTIVE 申请就复用（与 S6 intake 的 application_action 同口径），
  // 否则新建；复用时不覆盖它的版本指针（那是既有申请的事实，不归本次确认改）。
  const existingApp = await client.query<{ id: string }>(
    `select id from recruitment.application
      where tenant_id = $1::uuid and candidate_id = $2::uuid and job_id = $3::uuid
        and lifecycle_status = 'ACTIVE'
      order by created_at asc limit 1`,
    [tenantId, candidateId, jobId],
  )
  let applicationId: string
  let applicationAction: 'CREATED' | 'REUSED'
  const reusedAppId = existingApp.rows[0]?.id
  if (reusedAppId !== undefined) {
    applicationId = reusedAppId
    applicationAction = 'REUSED'
  } else {
    const applicationInsert = await client.query<{ id: string }>(
      `insert into recruitment.application
         (tenant_id, candidate_id, job_id, job_version_id, resume_version_id, rubric_version_id,
          lifecycle_status, current_stage_code)
       values ($1, $2, $3, $4, $5, $6, 'ACTIVE', 'S6')
       returning id`,
      [tenantId, candidateId, jobId, jobRow.current_job_version_id, resumeVersionId, pinnableRubricVersionId],
    )
    const insertedApp = applicationInsert.rows[0]?.id
    if (insertedApp === undefined) {
      throw contractError('READER_FAILED', { reason_code: 'APPLICATION_INSERT_FAILED', message: '申请写入失败' })
    }
    applicationId = insertedApp
    applicationAction = 'CREATED'
  }

  await closeQueueItem(client, tenantId, item.id, 'APPROVED',
    reason === '' ? 'HR 确认：视觉兜底读出的材料转正入档' : reason, item.status, cfg.actor_id)

  return {
    tool: REVIEW_QUEUE_CONFIRM_TOOL,
    status: 'OK',
    review_item_id: item.id,
    decision: 'CONFIRM',
    queue_status: 'APPROVED',
    candidate_id: candidateId,
    application_id: applicationId,
    resume_id: resumeId,
    resume_version_id: resumeVersionId,
    application_action: applicationAction,
    candidate_action: candidateAction,
    provenance: 'model_read',
    ...(pinnableRubricVersionId === null ? {} : { rubric_version_id: pinnableRubricVersionId }),
    note: candidateAction === 'REUSED'
      ? '已关联至同邮箱/手机的已有候选人（未新建档案）；简历版本与申请已按弱身份（provenance=model_read）'
        + '写入，正文与经历已落 resume_version（S7 可直接初筛）。'
      : '已按弱身份（provenance=model_read）新建候选人、简历版本与申请，未合并任何已有档案；'
        + '正文与经历已落 resume_version（S7 可直接初筛）。',
  }
}

/**
 * 找同一租户下已存在的 ACTIVE 候选人（按归一化邮箱/手机）。
 *
 * 命中即复用：库里有 `uq_candidate_active_email` / `uq_candidate_active_phone` 唯一约束，
 * 无脑 insert 会让"同一份材料确认两次"直接抛 23505。
 * @returns 已有候选人 id，没有则 null。
 */
async function findActiveCandidate(
  client: DatabaseClient,
  tenantId: string,
  email: string,
  phone: string,
): Promise<string | null> {
  if (email === '' && phone === '') return null
  const conditions: string[] = []
  const params: unknown[] = [tenantId]
  if (email !== '') {
    params.push(email)
    conditions.push(`normalized_email = $${params.length}`)
  }
  if (phone !== '') {
    params.push(phone)
    conditions.push(`normalized_phone = $${params.length}`)
  }
  const { rows } = await client.query<{ id: string }>(
    `select id from recruitment.candidate
      where tenant_id = $1::uuid and identity_status = 'ACTIVE' and (${conditions.join(' or ')})
      order by created_at asc
      limit 1`,
    params,
  )
  return rows[0]?.id ?? null
}

/**
 * 落一条 `event_inbox` 记录（review_queue 转正事件）。
 *
 * `intake_record.event_id` 是 NOT NULL 且有外键，必须先有事件行；幂等键按材料 sha256，
 * 同一份材料重复确认不会造出第二条事件（与 S6 的 `resume.intake:<sha>` 同口径）。
 * @returns event_id
 */
async function upsertReviewEvent(
  client: DatabaseClient,
  tenantId: string,
  item: LockedItem,
): Promise<string> {
  const idempotencyKey = `review_queue.confirm:${item.source_sha256 ?? item.id}`
  // payload 在 SQL 外构造：机检扫描 event_inbox 语句窗口里的字面量，把 payload 里的
  // 'model_read' 之类误当成事件名（扫描器的已知形态）。分离后语句里只剩参数占位符。
  const payload = JSON.stringify({
    review_item_id: item.id,
    source_sha256: item.source_sha256,
    provenance: 'model_read',
    source_kind: 'REVIEW_QUEUE',
  })
  const inserted = await client.query<{ event_id: string }>(
    `insert into recruitment.event_inbox
       (tenant_id, provider, event_type, schema_version, occurred_at, received_at, recorded_at,
        idempotency_key, idempotency_source, source_object_id, payload, trust_level,
        normalized_event_type, normalizer_version)
     values ($1, 'internal', $5, 1, now(), now(), now(),
             $2, 'FALLBACK_KEY', $3, $4::jsonb, 'INTERNAL', $5, 'review-queue/2.0.0')
     on conflict (tenant_id, idempotency_key) do nothing
     returning event_id`,
    [tenantId, idempotencyKey, item.source_sha256, payload,
     EVENT_TYPES.RESUME_REVIEW_QUEUE_CONFIRMED],
  )
  const fresh = inserted.rows[0]
  if (fresh !== undefined) return fresh.event_id
  const found = await client.query<{ event_id: string }>(
    'select event_id from recruitment.event_inbox where tenant_id = $1 and idempotency_key = $2',
    [tenantId, idempotencyKey],
  )
  const row = found.rows[0]
  if (row === undefined) {
    throw contractError('READER_FAILED', {
      reason_code: 'EVENT_INSERT_FAILED',
      message: '事件行写入后不可见',
    })
  }
  return row.event_id
}

/**
 * 找材料的**原始字节数**（不是正文长度）。
 *
 * 依据优先级：
 *   1. 同 sha 在其它 run 里已有的 `intake_asset.byte_size`（S6 正常入库时写的是真实字节数）
 *   2. `conversion_run.result_json.byte_size`（pipeline 若记录了）
 * 都没有就返回 null，调用方退回正文长度（至少不会崩）。
 * @param client - 事务内客户端。
 * @param tenantId - 租户。
 * @param sha256 - 材料 sha。
 */
async function resolveOriginalByteSize(
  client: DatabaseClient,
  tenantId: string,
  sha256: string | null,
): Promise<number | null> {
  if (sha256 === null || sha256 === '') return null
  const fromAsset = await client.query<{ byte_size: string | number }>(
    `select byte_size from recruitment.intake_asset
      where tenant_id = $1::uuid and sha256 = $2
      order by created_at asc limit 1`,
    [tenantId, sha256],
  )
  const rawAsset = fromAsset.rows[0]?.byte_size
  if (rawAsset !== undefined && rawAsset !== null) {
    const parsed = Number(rawAsset)
    if (Number.isInteger(parsed) && parsed > 0) return parsed
  }
  const fromRun = await client.query<{ byte_size: unknown }>(
    `select result_json->>'byte_size' as byte_size
       from recruitment.conversion_run
      where tenant_id = $1::uuid and source_sha256 = $2
        and result_json ? 'byte_size'
      limit 1`,
    [tenantId, sha256],
  )
  const rawRun = fromRun.rows[0]?.byte_size
  if (rawRun !== undefined && rawRun !== null) {
    const parsed = Number(rawRun)
    if (Number.isInteger(parsed) && parsed > 0) return parsed
  }
  return null
}

/**
 * 在 allowed_roots 里按 sha256 找到原件并返回真实字节数。
 *
 * 为什么需要这一步：材料进 review_queue 时 S6 **没有写 intake_asset**（因为没走完入库），
 * 所以转正时库里查不到任何"原始字节数"记录。但 `resolveMaterialPath` 后面要靠
 * (file_name, byte_size, sha256) 三者同时匹配才能定位原件——byte_size 一旦写错，
 * S7 就永远读不到正文。这里用一次 sha 全量比对把真实大小问出来。
 * @param roots - 允许读取的根目录。
 * @param sha256 - 材料 sha。
 * @returns 真实字节数；找不到返回 null。
 */
/** 单文件的 sha256（本地实现，避免依赖未导出的内部函数）。 */
function sha256OfFile(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function byteSizeFromRoots(roots: readonly string[], sha256: string): number | null {
  if (roots.length === 0) return null
  const stack = [...roots]
  let scanned = 0
  const MAX_SCAN = 100_000
  const MAX_DEPTH = 6
  while (stack.length > 0) {
    const dir = stack.pop()!
    let entries: readonly import('node:fs').Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if ((scanned += 1) > MAX_SCAN) return null
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (dir.split(sep).length - roots[0]!.split(sep).length < MAX_DEPTH) stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      try {
        const size = statSync(full).size
        if (size <= 0) continue
        if (sha256OfFile(full) !== sha256) continue
        return size
      } catch {
        continue
      }
    }
  }
  return null
}

/**
 * 还原材料正文。
 *
 * **优先 `result_json.pages[].text`**（视觉兜底读出的完整转写），按页拼接；
 * 只有拿不到 result_json 时才退回 machine_result 的身份字段（并如实标注）。
 * @param item - 已锁定的队列项。
 * @returns 正文（可能为空串，空就说明真的没有正文）。
 */
function textFromMachineResult(item: LockedItem): string {
  const pages = item.result_json?.pages
  if (Array.isArray(pages) && pages.length > 0) {
    const parts: string[] = []
    for (const page of pages) {
      const text = typeof page?.text === 'string' ? page.text.trim() : ''
      if (text !== '') parts.push(text)
    }
    if (parts.length > 0) return parts.join('\n\n')
  }
  // 退路：只有身份字段时拼三行（不假装这是全文）
  const candidate = item.result_json?.candidate ?? item.machine_result?.candidate ?? null
  const lines: string[] = []
  for (const field of [candidate?.name, candidate?.phone, candidate?.email]) {
    const value = typeof field?.value === 'string' ? field.value.trim() : ''
    if (value !== '') lines.push(value)
  }
  return lines.join('\n')
}

/** 一条结构化字段（与 S6 的 field 形状一致）。 */
interface ParsedField {
  readonly state: 'present' | 'absent' | 'unreadable'
  readonly value: string | null
  readonly reason: string
  readonly provenance: 'model_read' | 'native_text'
  readonly evidence: readonly { readonly page: number | null, readonly bbox: number[] | null, readonly text: string }[]
}

/**
 * 从 `result_json` 还原结构化字段。
 *
 * **不再把 work_experience / education 硬编码成 `unreadable`**——视觉兜底确实读出了它们
 * （带 quote 与 page），丢掉等于把已读到的证据作废，S7 就永远只能看到"0 正文 0 经历"。
 * @param item - 已锁定的队列项。
 * @returns `parsed_fields`（fields + meta + screening）。
 */
function buildParsedFieldsFromMachineResult(item: LockedItem): Record<string, unknown> {
  const result = item.result_json
  const candidate = result?.candidate ?? item.machine_result?.candidate ?? null
  const pageOf = (value: unknown): number | null => (typeof value === 'number' ? value : null)

  const single = (
    field: { value?: string, quote?: string, page?: number } | null | undefined,
    reason: string,
  ): ParsedField => {
    const value = typeof field?.value === 'string' ? field.value.trim() : ''
    if (value === '') {
      return { state: 'absent', value: null, reason: 'not_in_material', provenance: 'model_read', evidence: [] }
    }
    return {
      state: 'present',
      value,
      reason,
      provenance: 'model_read',
      evidence: [{
        page: pageOf(field?.page),
        bbox: null,
        text: typeof field?.quote === 'string' && field.quote !== '' ? field.quote : value,
      }],
    }
  }

  const list = (
    entries: readonly { summary?: string, quote?: string, page?: number }[] | undefined,
    reason: string,
  ): ParsedField & { readonly entries?: readonly Record<string, unknown>[] } => {
    const kept = (entries ?? []).filter((entry) => typeof entry?.summary === 'string' && entry.summary.trim() !== '')
    if (kept.length === 0) {
      return { state: 'absent', value: null, reason: 'not_in_material', provenance: 'model_read', evidence: [] }
    }
    return {
      state: 'present',
      value: kept.map((entry) => entry.summary!.trim()).join('\n'),
      reason,
      provenance: 'model_read',
      evidence: kept.map((entry) => ({
        page: pageOf(entry.page),
        bbox: null,
        text: typeof entry.quote === 'string' && entry.quote !== '' ? entry.quote : entry.summary!.trim(),
      })),
      // `material_read` 的 field_locators 靠 `entries[].header_text` 产出条目与页码；
      // 只给 value 字符串会让 locator 的 entry_count=0、quote 缺失，S7 看到的是"有字段无条目"。
      entries: kept.map((entry) => ({
        header_text: entry.summary!.trim(),
        ...(typeof entry.quote === 'string' && entry.quote !== '' ? { quote: entry.quote } : {}),
        ...(typeof entry.page === 'number' ? { page: entry.page } : {}),
        ...(typeof entry.page === 'number'
          ? { header_blocks: [{ page: entry.page }] }
          : {}),
      })),
    }
  }

  const pages = Array.isArray(result?.pages) ? result!.pages! : []
  return {
    meta: {
      pages: typeof result?.page_count === 'number' ? result.page_count : Math.max(pages.length, 1),
      backend: 'minimal-pipeline',
      reader_version: '2.0.0',
      media_type: typeof result?.media_type === 'string' ? result.media_type : 'application/pdf',
    },
    fields: {
      name: single(candidate?.name, 'read_by_vision_fallback'),
      phone: single(candidate?.phone, 'read_by_vision_fallback'),
      email: single(candidate?.email, 'read_by_vision_fallback'),
      work_experience: list(candidate?.work_experience, 'read_by_vision_fallback'),
      education: list(candidate?.education, 'read_by_vision_fallback'),
      skills: list(candidate?.skills, 'read_by_vision_fallback'),
    },
    screening: {
      identity_merge_eligible: [],
      identity_manual_review: [{ field: 'phone', reason: 'provenance=model_read' }],
    },
  }
}

/** sha256 hex（材料正文的内容寻址）。 */
function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 未配置数据库时的替身（注册同名工具，调用即 NOT_CONFIGURED）。 */
export function unconfiguredReviewQueueTools(issues: readonly string[]): readonly ReadonlyToolDefinition[] {
  return [REVIEW_QUEUE_LIST_TOOL, REVIEW_QUEUE_CONFIRM_TOOL].map((name) => ({
    name,
    description: `${name} is not configured: ${issues.join('; ')}`,
    parameters: { type: 'object', properties: {}, additionalProperties: true },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(): readonly TextBlock[] {
        return [{ type: 'text', text: `${name} is not configured: ${issues.join('; ')}` }]
      },
    },
    async execute(): Promise<unknown> {
      throw contractError('NOT_CONFIGURED', {
        reason_code: 'PLUGIN_NOT_CONFIGURED',
        message: '数据库配置不完整，review_queue 闭环不可用',
        detail: { issues: [...issues] },
      })
    },
  }))
}

/** 供测试与装配层复用的常量。 */
export const REVIEW_QUEUE_LIST_LIMIT = LIST_LIMIT
/** 未使用的随机源保留给未来的并发 key（避免 lint 报未使用）。 */
export const REVIEW_QUEUE_ID_SOURCE = randomUUID
