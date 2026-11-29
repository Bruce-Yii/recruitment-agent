// 面试官前简报（D-210 第一部分）—— 领域写路径 + 文本 fail-closed 校验。
//
// 职责边界：
//   * 本文件是 interview_brief 的唯一业务写/读适配器：版本递增、supersede 旧
//     current、advisory lock 都在这里，调用方必须已经在 withActor 事务里；
//   * 身份 gate（resolveWriteActor + interviewer/角色 RBAC）在
//     src/tools/interview-brief-save.ts，领域层只接受已解析好的 actor_id；
//   * briefing_md 的**内容**校验（命令式/评分泄露/机器文本）是纯函数
//     validateBriefText，写入前必须过；DB 只守长度与来源闭集。
//
// 版本语义（同 0019 的 append-only 模式，但用 is_current 而非墓碑）：
//   同一 (tenant_id, interview_id) 下 revision_no 单调 +1，旧 current 置 false，
//   任何历史版本都不删、不改正文（DB 触发器强制）。部分唯一索引保证至多一条当前行。
// ---------------------------------------------------------------------------

import type { DatabaseClient } from '../db/pool.ts'
import { RecruitmentToolError } from '../tools/errors.ts'

/** briefing_md 字符上限（与 ck_interview_brief_briefing_md 对齐）。 */
export const MAX_BRIEF_CHARS = 20000

/** 简报来源闭集（DB CHECK 同款）。 */
export const BRIEF_SOURCES = ['AGENT', 'HUMAN', 'SYSTEM'] as const
export type BriefSource = typeof BRIEF_SOURCES[number]

/** 一次简报写入的领域入参（tenant / actor / id 全由服务端派生）。 */
export interface InterviewBriefInput {
  readonly tenant_id: string
  readonly interview_id: string
  readonly application_id: string
  readonly rubric_version_id?: string
  readonly source: 'AGENT' | 'HUMAN' | 'SYSTEM'
  readonly briefing_md: string
  readonly uncovered_dims: readonly string[]
  readonly recommended_dims: readonly string[]
  readonly actor_id: string
}

/** recruitment.interview_brief 对外的一行（不吐 tenant_id 等定位列）。 */
export interface InterviewBriefRow {
  id: string
  revision_no: number
  is_current: boolean
  source: 'AGENT' | 'HUMAN' | 'SYSTEM'
  briefing_md: string
  uncovered_dims: readonly string[]
  recommended_dims: readonly string[]
  created_by_actor_id: string
  created_at: string
}

/** 文本校验结果（fail-closed：任何命中都拒绝写入，不降级、不裁剪）。 */
export type BriefTextValidation = { ok: true } | { ok: false; code: string; message: string }

// 命令式：前简报只描述"可以问什么"，不替面试官下指令。
const COMMAND_TONE_RE = /必须问|务必|应该问|必须按顺序|强制/
// 评分泄露：不能在前简报里预告分数/历史得分。
const PRIOR_SCORE_RE = /评分[:：]?\s*\d|得分[:：]?\s*\d|(?<![\d.])\d+(?:\.\d+)?\s*分(?!钟)/
// 机器文本：UUID / 64 位 hex（内部 id 不给人看）。
const UUID_TEXT_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const HEX64_TEXT_RE = /[0-9a-f]{64}/i

/**
 * 前简报正文的四条禁令（检查顺序固定，便于错误码稳定）：
 *   1. 空（trim 后长度为 0）→ BRIEF_EMPTY；
 *   2. 超过 MAX_BRIEF_CHARS → BRIEF_TOO_LONG；
 *   3. 命令式 → COMMAND_TONE；
 *   4. 评分/历史得分 → PRIOR_SCORE_LEAK；
 *   5. UUID / 64hex → MACHINE_TEXT。
 * @param briefing_md - 模型生成的中文 Markdown 正文（不 trim 内容，只判空）。
 */
export function validateBriefText(briefing_md: string): BriefTextValidation {
  if (typeof briefing_md !== 'string' || briefing_md.trim().length === 0) {
    return { ok: false, code: 'BRIEF_EMPTY', message: '前简报正文不能为空' }
  }
  if (briefing_md.length > MAX_BRIEF_CHARS) {
    return {
      ok: false,
      code: 'BRIEF_TOO_LONG',
      message: `前简报正文不得超过 ${MAX_BRIEF_CHARS} 字`,
    }
  }
  if (COMMAND_TONE_RE.test(briefing_md)) {
    return { ok: false, code: 'COMMAND_TONE', message: '前简报不得含命令式措辞（必须问/务必/应该问/必须按顺序/强制）' }
  }
  if (PRIOR_SCORE_RE.test(briefing_md)) {
    return { ok: false, code: 'PRIOR_SCORE_LEAK', message: '前简报不得预告评分或泄露历史得分' }
  }
  if (UUID_TEXT_RE.test(briefing_md) || HEX64_TEXT_RE.test(briefing_md)) {
    return { ok: false, code: 'MACHINE_TEXT', message: '前简报不得出现 UUID 或 64 位十六进制机器文本' }
  }
  return { ok: true }
}

/** 抛 INVALID_ARGS / NOT_FOUND，机检码放 detail.reason_code。 */
function invalidArgs(reasonCode: string, message: string): never {
  throw new RecruitmentToolError('INVALID_ARGS', JSON.stringify({ reason_code: reasonCode, message }))
}

/** pg 把 jsonb 解析成 unknown；这里收窄为 string[]（库里 CHECK 只保证是数组形状）。 */
function asStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

/** Date | string → ISO-8601 字符串（与其余工具出参同口径）。 */
function isoDate(value: unknown): string {
  return value instanceof Date ? value.toISOString() : String(value)
}

/** SELECT ... RETURNING 的行 → 冻结的领域行类型。 */
function toRow(raw: Record<string, unknown>): InterviewBriefRow {
  return {
    id: String(raw.id ?? ''),
    revision_no: Number(raw.revision_no),
    is_current: Boolean(raw.is_current),
    source: raw.source as InterviewBriefRow['source'],
    briefing_md: String(raw.briefing_md ?? ''),
    uncovered_dims: asStringArray(raw.uncovered_dims),
    recommended_dims: asStringArray(raw.recommended_dims),
    created_by_actor_id: String(raw.created_by_actor_id ?? ''),
    created_at: isoDate(raw.created_at),
  }
}

/** 读回用的列清单（唯一事实来源，避免读/写投影漂移）。 */
const ROW_COLUMNS = `id, revision_no, is_current, source, briefing_md,
                    uncovered_dims, recommended_dims, created_by_actor_id, created_at`

/**
 * 在同一 (tenant, interview) 上申请下一个 revision_no 并写入一条 current 简报。
 *
 * 步骤（全部在调用方已有的事务里）：
 *   1. pg_advisory_xact_lock(hashtext(tenant||'|'||interview)) —— 同键并发串行；
 *   2. revision_no = coalesce(max(revision_no),0)+1；
 *   3. 旧 current 行 UPDATE is_current=false（唯一允许的 UPDATE）；
 *   4. INSERT 新行 is_current=true，RETURNING 读回真实库值（不编造）。
 *
 * 调用方须先通过 validateBriefText 校验正文（本函数再校验一次，直调也安全）。
 * @param client - withActor 事务内客户端（GUC 已 SET LOCAL）。
 * @param input - 已解析的领域入参（tenant/actor/application 均服务端派生）。
 */
export async function saveInterviewBrief(
  client: DatabaseClient,
  input: InterviewBriefInput,
): Promise<InterviewBriefRow> {
  const validation = validateBriefText(input.briefing_md)
  if (validation.ok !== true) invalidArgs(validation.code, validation.message)

  await client.query(
    `select pg_advisory_xact_lock(hashtext($1 || '|' || $2)::bigint)`,
    [input.tenant_id, input.interview_id],
  )

  const next = await client.query<{ next_no: string }>(
    `select coalesce(max(revision_no), 0) + 1 as next_no
       from recruitment.interview_brief
      where tenant_id = $1 and interview_id = $2`,
    [input.tenant_id, input.interview_id],
  )
  const revisionNo = Number(next.rows[0]?.next_no ?? '0')
  if (!Number.isInteger(revisionNo) || revisionNo < 1) {
    throw new Error(`invalid next revision_no: ${String(next.rows[0]?.next_no)}`)
  }

  await client.query(
    `update recruitment.interview_brief
        set is_current = false
      where tenant_id = $1 and interview_id = $2 and is_current`,
    [input.tenant_id, input.interview_id],
  )

  const inserted = await client.query<Record<string, unknown>>(
    `insert into recruitment.interview_brief
       (tenant_id, interview_id, application_id, rubric_version_id, revision_no,
        is_current, source, briefing_md, uncovered_dims, recommended_dims, created_by_actor_id)
     values ($1, $2, $3, $4, $5, true, $6, $7, $8::jsonb, $9::jsonb, $10)
     returning ${ROW_COLUMNS}`,
    [
      input.tenant_id,
      input.interview_id,
      input.application_id,
      input.rubric_version_id ?? null,
      revisionNo,
      input.source,
      input.briefing_md,
      JSON.stringify([...input.uncovered_dims]),
      JSON.stringify([...input.recommended_dims]),
      input.actor_id,
    ],
  )
  const row = inserted.rows[0]
  if (row === undefined) throw new Error('insert into interview_brief returned no row')
  return toRow(row)
}

/**
 * 读某面试的当前简报（纯读，调用方应放在 withReadOnly / 只读事务里）。
 * @returns 当前行；没有写过简报时返回 null。
 */
export async function readCurrentInterviewBrief(
  client: DatabaseClient,
  tenantId: string,
  interviewId: string,
): Promise<InterviewBriefRow | null> {
  const { rows } = await client.query<Record<string, unknown>>(
    `select ${ROW_COLUMNS} from recruitment.interview_brief
      where tenant_id = $1 and interview_id = $2 and is_current
      limit 1`,
    [tenantId, interviewId],
  )
  return rows[0] === undefined ? null : toRow(rows[0] as Record<string, unknown>)
}

