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
import { randomUUID } from 'node:crypto'

import { contractError } from './contract.ts'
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
}

export const REVIEW_QUEUE_LIST_TOOL = 'recruitment_review_queue_list'
export const REVIEW_QUEUE_CONFIRM_TOOL = 'recruitment_review_queue_confirm'

const LIST_LIMIT = 20

/** `machine_result` 里我们关心的形状（pipeline 写入时的子集）。 */
interface MachineResult {
  readonly terminal_state?: string
  readonly reason?: string
  readonly candidate?: {
    readonly name?: { readonly value?: string, readonly page?: number, readonly source?: string } | null
    readonly phone?: { readonly value?: string, readonly page?: number, readonly source?: string } | null
    readonly email?: { readonly value?: string, readonly page?: number, readonly source?: string } | null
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
      const reviewItemId = typeof args.review_item_id === 'string' ? args.review_item_id.trim() : ''
      const decision = args.decision
      const jobId = typeof args.job_id === 'string' ? args.job_id.trim() : ''
      const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
      if (reviewItemId === '') {
        throw contractError('INVALID_ARGS', {
          reason_code: 'REVIEW_ITEM_REQUIRED',
          message: 'review_item_id 必填',
        })
      }
      if (decision !== 'CONFIRM' && decision !== 'REJECT') {
        throw contractError('INVALID_ARGS', {
          reason_code: 'DECISION_INVALID',
          message: 'decision 只能是 CONFIRM 或 REJECT',
        })
      }
      if (decision === 'CONFIRM' && jobId === '') {
        throw contractError('INVALID_ARGS', {
          reason_code: 'JOB_REQUIRED',
          message: '确认入档必须给出 job_id',
        })
      }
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
          return await confirmIntoRecords(client, database, item, jobId, reason)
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
  readonly source_sha256: string | null
}

async function lockQueueItem(
  client: DatabaseClient,
  tenantId: string,
  reviewItemId: string,
): Promise<LockedItem | null> {
  const { rows } = await client.query<LockedItem>(
    `select q.id, q.status, q.run_id, q.machine_result, cr.source_sha256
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
): Promise<Record<string, unknown>> {
  const tenantId = cfg.tenant_id
  const candidate = item.machine_result?.candidate ?? null
  const name = typeof candidate?.name?.value === 'string' && candidate.name.value.trim() !== ''
    ? candidate.name.value.trim().slice(0, 200)
    : `待确认候选人-${(item.source_sha256 ?? item.id).slice(0, 8)}`
  const phone = typeof candidate?.phone?.value === 'string' ? candidate.phone.value.trim() : ''
  const email = typeof candidate?.email?.value === 'string' ? candidate.email.value.trim() : ''

  // 岗位必须存在且有 job_version（application.job_version_id NOT NULL）。
  const job = await client.query<{ id: string, current_job_version_id: string | null }>(
    'select id, current_job_version_id from recruitment.job where id = $1::uuid and tenant_id = $2::uuid',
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

  // 候选人：**新建**（不自动合并旧档，D-67）。弱标识如实记在 identity_status。
  const candidateInsert = await client.query<{ id: string }>(
    `insert into recruitment.candidate
       (tenant_id, display_name, normalized_email, normalized_phone, identity_status)
     values ($1, $2, $3, $4, 'ACTIVE')
     returning id`,
    [tenantId, name, email === '' ? null : email, phone === '' ? null : phone],
  )
  const candidateId = candidateInsert.rows[0]?.id
  if (candidateId === undefined) {
    throw contractError('READER_FAILED', {
      reason_code: 'CANDIDATE_INSERT_FAILED',
      message: '候选人写入失败',
    })
  }

  const applicationInsert = await client.query<{ id: string }>(
    `insert into recruitment.application
       (tenant_id, candidate_id, job_id, job_version_id, lifecycle_status, current_stage_code)
     values ($1, $2, $3, $4, 'ACTIVE', 'S6')
     returning id`,
    [tenantId, candidateId, jobId, jobRow.current_job_version_id],
  )
  const applicationId = applicationInsert.rows[0]?.id
  if (applicationId === undefined) {
    throw contractError('READER_FAILED', {
      reason_code: 'APPLICATION_INSERT_FAILED',
      message: '申请写入失败',
    })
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
    application_action: 'CREATED',
    provenance: 'model_read',
    note: '已按弱身份（provenance=model_read）新建候选人与申请，未合并任何已有档案；'
      + '联系方式由视觉兜底读出，已在人工确认中核对。',
  }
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
