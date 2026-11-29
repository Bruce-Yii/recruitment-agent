// recruitment_interview_brief_save —— 面试官前简报的**人工/代理写入口**（版本化 append-only）。
//
// 不可协商的规则：
//   1. **入参封闭**：只接 interview_id / briefing_md / uncovered_dims /
//      recommended_dims / source。tenant_id / actor_id / application_id /
//      rubric_version_id / revision_no / is_current 等服务端派生键一律拒收。
//   2. **写身份来自执行上下文**：resolveWriteActor(exec, identity, config.actor_id)；
//      identity 已装配但解析不到 session/绑定 → DEMO_ACTOR_UNMAPPED（开事务前，零写入）。
//   3. **RBAC（零写入）**：① 该 interview 的 interviewer 行存在，或 ② actor 角色含
//      HR_SPECIALIST / HIRING_MANAGER；否则 FORBIDDEN / ACTOR_NOT_AUTHORIZED。
//      两个查询都带 tenant_id（STRUCT-07 防跨租户）。
//   4. **所有派生字段服务端算**：application_id 从 interview 查；rubric_version_id 从
//      application 钉住的版本（回退到 interview_template_version）取；正文过
//      validateBriefText（命令式/评分泄露/机器文本 fail-closed）后才写。
//   5. **同事务写**：RBAC → interview 查询 → 文本校验 → saveInterviewBrief，
//      任一步失败都回滚（不写半行、不写事件）。
// ---------------------------------------------------------------------------

import { parseContractArgs, toParameterSchema, type ParamMap } from './args.ts'
import { contractError } from './contract.ts'
import type { ReadonlyToolDefinition, TextBlock } from './definition.ts'
import { mapDatabaseError } from './job-create.ts'
import { machineArgumentLines, shortRef } from './render-ref.ts'
import {
  closePool,
  createPool,
  withActor,
  type DatabaseClient,
  type ResolvedDatabaseConfig,
} from '../db/pool.ts'
import { resolveWriteActor, type ToolActorDeps } from '../demo-actor/tool-actor.ts'
import {
  MAX_BRIEF_CHARS,
  saveInterviewBrief,
  validateBriefText,
  type InterviewBriefInput,
} from '../domain/interview-brief.ts'

/** 工具名（DSH 全局唯一；冻结）。 */
export const INTERVIEW_BRIEF_SAVE_TOOL = 'recruitment_interview_brief_save'
/** 出参契约版本。 */
export const CONTRACT_VERSION = 'interview-brief-save 1.0.0'

/** 模型可传的来源闭集（SYSTEM 只由服务端写，不接受模型传入）。 */
const MODEL_SOURCES = ['AGENT', 'HUMAN'] as const
type ModelSource = typeof MODEL_SOURCES[number]

/** 入参（对象根封闭；parseContractArgs 拒未知键与身份键）。 */
const PARAMS: ParamMap = {
  interview_id: {
    kind: 'string',
    required: true,
    uuid: true,
    maxLength: 36,
    description: 'UUID of the interview this pre-brief belongs to. Must belong to the configured tenant.',
  },
  briefing_md: {
    kind: 'string',
    required: true,
    maxLength: MAX_BRIEF_CHARS,
    description: 'Human-readable Chinese Markdown pre-brief (1..20000 chars). No command tone, no prior '
      + 'scores, no UUID/hex machine text.',
  },
  uncovered_dims: {
    kind: 'string[]',
    required: true,
    description: 'Rubric dimension keys that the prior round did not cover (array of strings, may be empty).',
  },
  recommended_dims: {
    kind: 'string[]',
    description: 'Rubric dimension keys worth focusing on this round (array of strings, defaults to []).',
  },
  source: {
    kind: 'string',
    values: [...MODEL_SOURCES],
    description: 'Who authored the brief: AGENT (default) or HUMAN. SYSTEM is server-only.',
  },
}

/** 已校验的入参。 */
export interface InterviewBriefSaveArgs {
  readonly interview_id: string
  readonly briefing_md: string
  readonly uncovered_dims: readonly string[]
  readonly recommended_dims: readonly string[]
  readonly source: ModelSource
}

/**
 * 严格解析工具入参（不碰库；未知键/身份键在写库前就被拒）。
 * @param raw - 模型给的 arguments。
 * @throws RecruitmentToolError - INVALID_ARGS（零写入）。
 */
export function parseToolArgs(raw: unknown): InterviewBriefSaveArgs {
  const parsed = parseContractArgs(PARAMS, raw)
  return {
    interview_id: parsed.interview_id as string,
    briefing_md: parsed.briefing_md as string,
    uncovered_dims: (parsed.uncovered_dims ?? []) as readonly string[],
    recommended_dims: (parsed.recommended_dims ?? []) as readonly string[],
    source: (parsed.source ?? 'AGENT') as ModelSource,
  }
}

/** 规范出参（DSH schema 子集：无 type 数组、无 null；首次保存 superseded=0）。 */
export interface InterviewBriefSaveValue {
  readonly status: 'SAVED'
  readonly brief_id: string
  readonly interview_id: string
  readonly application_id: string
  readonly revision_no: number
  readonly is_current: true
  readonly source: ModelSource
  readonly created_at: string
  /** 被本次写入取代的上一版 revision_no；0 = 首次简报（没有上一版）。 */
  readonly superseded_revision_no: number
}

const OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['SAVED'] },
    brief_id: { type: 'string' },
    interview_id: { type: 'string' },
    application_id: { type: 'string' },
    revision_no: { type: 'integer' },
    is_current: { type: 'boolean', enum: [true] },
    source: { type: 'string', enum: [...MODEL_SOURCES] },
    created_at: { type: 'string' },
    superseded_revision_no: { type: 'integer' },
  },
  required: [
    'status', 'brief_id', 'interview_id', 'application_id', 'revision_no',
    'is_current', 'source', 'created_at', 'superseded_revision_no',
  ],
  additionalProperties: false,
}

// ---------------------------------------------------------------------------
//  RBAC（SQL 原文即本报告中的 RBAC SQL；两条都带 tenant_id）
// ---------------------------------------------------------------------------

/** ① 该 interview 的 interviewer 行存在（无需任何角色标签）。 */
const INTERVIEWER_SQL = `
  select 1
    from recruitment.interviewer iv
   where iv.tenant_id = $1 and iv.interview_id = $2 and iv.actor_id = $3
   limit 1
`

/** ② actor 角色含 HR_SPECIALIST / HIRING_MANAGER（已撤销的不算）。 */
const PRIVILEGED_ROLE_SQL = `
  select 1
    from recruitment.actor_role ar
    join recruitment.role r on r.id = ar.role_id and r.tenant_id = ar.tenant_id
   where ar.actor_id = $1 and ar.tenant_id = $2 and ar.revoked_at is null
     and r.code in ('HR_SPECIALIST', 'HIRING_MANAGER')
   limit 1
`

/**
 * RBAC 门禁：任一路径命中即放行；都不命中抛 FORBIDDEN/ACTOR_NOT_AUTHORIZED（零写入）。
 * @param client - withActor 事务内客户端。
 */
async function assertWriteAuthorized(
  client: DatabaseClient,
  tenantId: string,
  interviewId: string,
  actorId: string,
): Promise<void> {
  const byInterviewer = await client.query(INTERVIEWER_SQL, [tenantId, interviewId, actorId])
  if (byInterviewer.rowCount !== 0) return
  const byRole = await client.query(PRIVILEGED_ROLE_SQL, [actorId, tenantId])
  if (byRole.rowCount !== 0) return
  throw contractError('FORBIDDEN', {
    reason_code: 'ACTOR_NOT_AUTHORIZED',
    message: '只有该场面试官或 HR 专员/招聘负责人可以保存面试前简报',
    detail: { interview_id: interviewId, actor_id: actorId },
  })
}

interface InterviewBindingRow {
  readonly application_id: string
  readonly rubric_version_id: string | null
}

/**
 * 从 interview 推导 application_id / rubric_version_id（服务端派生，不采信模型入参）。
 * rubric 优先取 application 钉住的版本，回退到 interview_template_version 的配置。
 */
async function readInterviewBinding(
  client: DatabaseClient,
  tenantId: string,
  interviewId: string,
): Promise<InterviewBindingRow> {
  const { rows } = await client.query<{ application_id: string; rubric_version_id: string | null }>(
    `select i.application_id::text as application_id,
            coalesce(a.rubric_version_id, itv.rubric_version_id)::text as rubric_version_id
       from recruitment.interview i
       join recruitment.application a
         on a.id = i.application_id and a.tenant_id = i.tenant_id
       left join recruitment.interview_template_version itv
         on itv.id = i.interview_template_version_id and itv.tenant_id = i.tenant_id
      where i.tenant_id = $1 and i.id = $2`,
    [tenantId, interviewId],
  )
  const row = rows[0]
  if (row === undefined) {
    throw contractError('NOT_FOUND', {
      reason_code: 'INTERVIEW_NOT_FOUND',
      message: '面试不存在或不属于本租户',
      detail: { interview_id: interviewId },
    })
  }
  return { application_id: row.application_id, rubric_version_id: row.rubric_version_id ?? null }
}

/** 事务核心的依赖：库配置 + 写身份（identity 由 src/index.ts 装配）。 */
export interface InterviewBriefSaveDeps extends ToolActorDeps {
  readonly database: ResolvedDatabaseConfig
}

/**
 * 在调用方给的事务里保存一条面试前简报。
 * 顺序：入参校验 → RBAC（零写入拒绝）→ interview 绑定 → 正文校验 → saveInterviewBrief。
 * @param client - withActor 事务内客户端（GUC 已 SET LOCAL）。
 * @param deps - 库配置 + identity。
 * @param actorId - 已解析的写身份（来自执行上下文，非模型入参）。
 * @param rawArgs - 模型给的 arguments（本函数再校验一次，直调也安全）。
 */
export async function saveInterviewBriefInTransaction(
  client: DatabaseClient,
  deps: InterviewBriefSaveDeps,
  actorId: string,
  rawArgs: unknown,
): Promise<InterviewBriefSaveValue> {
  const args = parseToolArgs(rawArgs)
  const tenantId = deps.database.tenant_id

  await assertWriteAuthorized(client, tenantId, args.interview_id, actorId)
  const binding = await readInterviewBinding(client, tenantId, args.interview_id)

  const validation = validateBriefText(args.briefing_md)
  if (validation.ok !== true) {
    throw contractError('INVALID_ARGS', {
      reason_code: validation.code,
      message: validation.message,
      detail: { interview_id: args.interview_id },
    })
  }

  const input: InterviewBriefInput = {
    tenant_id: tenantId,
    interview_id: args.interview_id,
    application_id: binding.application_id,
    ...(binding.rubric_version_id === null ? {} : { rubric_version_id: binding.rubric_version_id }),
    source: args.source,
    briefing_md: args.briefing_md,
    uncovered_dims: args.uncovered_dims,
    recommended_dims: args.recommended_dims,
    actor_id: actorId,
  }
  const row = await saveInterviewBrief(client, input)
  return {
    status: 'SAVED',
    brief_id: row.id,
    interview_id: args.interview_id,
    application_id: binding.application_id,
    revision_no: row.revision_no,
    is_current: true,
    source: args.source,
    created_at: row.created_at,
    superseded_revision_no: row.revision_no > 1 ? row.revision_no - 1 : 0,
  }
}

/** 模型可见说明（写进 tool description）。 */
const DESCRIPTION = [
  'Save the current interviewer pre-brief for one interview (versioned, append-only).',
  'Only the interviewer of that interview, an HR_SPECIALIST, or a HIRING_MANAGER may save.',
  'interview_id, briefing_md and uncovered_dims are REQUIRED; recommended_dims defaults to []; '
  + 'source is AGENT (default) or HUMAN.',
  'The server derives tenant, application, rubric version, revision number and author; do NOT pass them.',
  'briefing_md is a 1..20000 char Chinese Markdown pre-brief: no command tone, no prior scores, '
  + 'no UUID/hex machine text. A new save supersedes the previous current version without deleting history.',
].join('\n')

/**
 * 造真实的简报保存工具（写路径；isConcurrencySafe=false）。
 * @param deps - 库配置 + 可选 Demo Actor 身份（产品路径由 index.ts 装配）。
 */
export function createInterviewBriefSaveTool(deps: InterviewBriefSaveDeps): ReadonlyToolDefinition {
  return {
    name: INTERVIEW_BRIEF_SAVE_TOOL,
    description: DESCRIPTION,
    parameters: toParameterSchema(PARAMS),
    output: { schema: OUTPUT_SCHEMA, render: renderInterviewBriefSaveValue },
    isConcurrencySafe(): boolean {
      return false
    },
    async execute(rawArgs: unknown, exec: unknown): Promise<unknown> {
      // 1) 入参形状（不碰库；零写入拒绝未知键/身份键）。
      parseToolArgs(rawArgs)
      // 2) 写身份先于建连解析（identity 已装配但解析不到 → DEMO_ACTOR_UNMAPPED，零写入）。
      const writeActor = resolveWriteActor(exec, deps.identity, deps.database.actor_id)
      const writeConfig: ResolvedDatabaseConfig = { ...deps.database, actor_id: writeActor.actor_id }
      const pool = createPool(writeConfig)
      try {
        return await withActor(
          pool,
          writeActor.actor_id,
          async (client) => saveInterviewBriefInTransaction(
            client, { ...deps, database: writeConfig }, writeActor.actor_id, rawArgs,
          ),
        )
      } catch (error) {
        throw mapDatabaseError(error)
      } finally {
        await closePool(pool)
      }
    },
  }
}

/** 模型可见文本（不把完整 UUID 给人看；机器参数区单独给）。 */
export function renderInterviewBriefSaveValue(_args: unknown, value: unknown): readonly TextBlock[] {
  const v = (typeof value === 'object' && value !== null ? value : {}) as Partial<InterviewBriefSaveValue>
  const lines = [
    `${INTERVIEW_BRIEF_SAVE_TOOL}: ${v.status ?? ''} (revision ${v.revision_no ?? 0}, current=${v.is_current === true})`,
    `interview: ${shortRef(v.interview_id ?? null)}`,
    `brief: ${shortRef(v.brief_id ?? null)}`,
    `source: ${v.source ?? ''}`,
    `created_at: ${v.created_at ?? ''}`,
    '',
    'Verify with the interviewer brief read path.',
    ...machineArgumentLines([
      { key: 'interview_id', value: v.interview_id ?? '' },
      { key: 'brief_id', value: v.brief_id ?? '' },
    ]),
  ]
  return [{ type: 'text', text: lines.join('\n') }]
}
