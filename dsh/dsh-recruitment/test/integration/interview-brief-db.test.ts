// D-210 第一部分：recruitment.interview_brief 的**真 PG17**写库路径验收。
//
// 纪律：每个用例在自己的回滚事务里跑；库由 createIsolatedTestDatabase() 独占
// （0001→0026 全链在空库重放），不碰共享库 ra_s6s7；连不上库直接失败，不 skip。
//
// 覆盖：
//   1. 保存 v1 → 读回 current；
//   2. 再保存 → revision 2、v1 is_current=false、v2 current；
//   3. DELETE / 改 briefing_md 抛 23514（只许改 is_current）；
//   4. 命令式 / 评分泄露 / UUID 文本被拒（零写入）；
//   5. RBAC 负例（非面试官且无 HR/HM 角色 → FORBIDDEN/ACTOR_NOT_AUTHORIZED、零行）；
//   6. 结构断言（表 / 版本唯一键 / 当前行部分唯一索引 / 两个触发器 / 台账）。
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'

import {
  readCurrentInterviewBrief,
  validateBriefText,
} from '../../src/domain/interview-brief.ts'
import {
  INTERVIEW_BRIEF_SAVE_TOOL,
  saveInterviewBriefInTransaction,
  type InterviewBriefSaveDeps,
} from '../../src/tools/interview-brief-save.ts'
import type { DatabaseClient } from '../../src/db/pool.ts'
import {
  createIsolatedTestDatabase,
  errorBody,
  HR_ACTOR,
  inRolledBackTx,
  one,
  seedScenario,
  TENANT,
  testDatabaseConfig,
  type IsolatedTestDatabase,
} from './db.ts'

const CFG = testDatabaseConfig()

/** 演示 104 = INTERVIEWER 角色（没有 HR/HM 角色），默认也不是本场面试官。 */
const ACTOR_104 = '11111111-1111-4111-8111-000000000104'

const DIMS = [
  { key: 'backend_depth', label: '后端工程深度', kind: 'MUST_HAVE', weight: 0.6 },
  { key: 'async_pipeline', label: '异步流水线经验', kind: 'MUST_HAVE', weight: 0.4 },
] as const

const GOOD_BRIEF_1 = '候选人做过订单系统，可以从事务边界和队列补偿两个角度追问。'
const GOOD_BRIEF_2 = '上一轮覆盖了事务边界，这一轮可以看看异步流水线的失败重试思路。'

let isolated: IsolatedTestDatabase | undefined

before(async () => {
  isolated = await createIsolatedTestDatabase('interview_brief_write')
})

after(async () => {
  await isolated?.drop()
})

function db(): IsolatedTestDatabase {
  if (isolated === undefined) throw new Error('isolated test database not initialized')
  return isolated
}

function deps(actorId: string): InterviewBriefSaveDeps {
  return { database: { ...CFG, actor_id: actorId } }
}

/** 造钉住 rubric 的申请 + 一场面试；返回 interview_id 与 application_id。 */
async function seedInterview(client: DatabaseClient): Promise<{ interviewId: string; applicationId: string }> {
  const scenario = await seedScenario(client, { dimensions: [...DIMS] })
  const interviewId = await one(
    client,
    `insert into recruitment.interview
       (tenant_id, application_id, round_no, slot_code, status, scheduled_start_at, scheduled_end_at)
     values ($1, $2, 1, 'DEFAULT', 'SCHEDULED', now(), now() + interval '1 hour')
     returning id`,
    [TENANT, scenario.applicationId],
  )
  return { interviewId, applicationId: scenario.applicationId }
}

/** 登记一位面试官（RBAC 路径 ① 用）。 */
async function addInterviewer(client: DatabaseClient, interviewId: string, actorId: string): Promise<void> {
  await client.query(
    `insert into recruitment.interviewer (tenant_id, interview_id, actor_id, required_scorecard)
     values ($1, $2, $3, false)`,
    [TENANT, interviewId, actorId],
  )
}

function args(interviewId: string, briefingMd: string) {
  return {
    interview_id: interviewId,
    briefing_md: briefingMd,
    uncovered_dims: ['async_pipeline'],
    recommended_dims: ['backend_depth'],
    source: 'AGENT' as const,
  }
}

/** pg 错误把 SQLSTATE 放在 err.code。 */
function assertSqlState(error: unknown, state: string, messagePart?: string): true {
  const code = (error as { code?: unknown })?.code
  assert.equal(code, state, `期望 SQLSTATE ${state}，实际 ${String(code)}（${String(error)}）`)
  if (messagePart !== undefined) assert.match(String(error), new RegExp(messagePart))
  return true
}

/**
 * 在 savepoint 里跑一条必然失败的 SQL：PG 在语句失败后会把整个事务标成 aborted，
 * 不回到 savepoint 的话后续语句只会拿到 25P02，测不到真正的约束 SQLSTATE。
 */
async function expectSqlState(
  client: DatabaseClient,
  sql: string,
  params: readonly unknown[],
  state: string,
  messagePart?: string,
): Promise<void> {
  await client.query('savepoint ib_neg')
  let caught: unknown
  try {
    await client.query(sql, [...params])
  } catch (error) {
    caught = error
  }
  await client.query('rollback to savepoint ib_neg')
  assert.ok(caught !== undefined, `SQL 应当失败：${sql}`)
  assertSqlState(caught, state, messagePart)
}

async function briefCount(client: DatabaseClient): Promise<number> {
  const row = (await client.query<{ n: string }>(
    'select count(*)::text as n from recruitment.interview_brief where tenant_id = $1', [TENANT],
  )).rows[0]
  return Number(row?.n ?? '0')
}

// ---------------------------------------------------------------------------
//  1. 保存 v1 → 读回 current
// ---------------------------------------------------------------------------

test('1. 保存 v1 → 读回 current（版本 1 / 服务端派生 application / 数组投影）', async () => {
  await inRolledBackTx(db().pool, async (client) => {
    const { interviewId, applicationId } = await seedInterview(client)

    const value = await saveInterviewBriefInTransaction(
      client, deps(HR_ACTOR), HR_ACTOR, args(interviewId, GOOD_BRIEF_1),
    )
    assert.equal(value.status, 'SAVED')
    assert.equal(value.interview_id, interviewId)
    assert.equal(value.application_id, applicationId)
    assert.equal(value.revision_no, 1)
    assert.equal(value.is_current, true)
    assert.equal(value.source, 'AGENT')
    assert.equal(value.superseded_revision_no, 0)
    assert.match(value.created_at, /^\d{4}-\d{2}-\d{2}T/)

    const current = await readCurrentInterviewBrief(client, TENANT, interviewId)
    assert.ok(current !== null, '必须能读回 current')
    assert.equal(current.id, value.brief_id)
    assert.equal(current.revision_no, 1)
    assert.equal(current.is_current, true)
    assert.equal(current.briefing_md, GOOD_BRIEF_1)
    assert.deepEqual(current.uncovered_dims, ['async_pipeline'])
    assert.deepEqual(current.recommended_dims, ['backend_depth'])
    assert.equal(current.created_by_actor_id, HR_ACTOR)
    assert.equal(await briefCount(client), 1)
  })
})

// ---------------------------------------------------------------------------
//  2. 再保存 → revision 2 / 旧版 current=false
// ---------------------------------------------------------------------------

test('2. 再保存 → revision 2、v1 is_current=false、v2 current，旧正文不可变', async () => {
  await inRolledBackTx(db().pool, async (client) => {
    const { interviewId } = await seedInterview(client)
    const first = await saveInterviewBriefInTransaction(
      client, deps(HR_ACTOR), HR_ACTOR, args(interviewId, GOOD_BRIEF_1),
    )
    const second = await saveInterviewBriefInTransaction(
      client, deps(HR_ACTOR), HR_ACTOR, args(interviewId, GOOD_BRIEF_2),
    )

    assert.equal(second.revision_no, 2)
    assert.equal(second.superseded_revision_no, 1)
    assert.notEqual(second.brief_id, first.brief_id)
    assert.equal((await readCurrentInterviewBrief(client, TENANT, interviewId))?.id, second.brief_id)

    const rows = (await client.query<{
      id: string
      revision_no: number
      is_current: boolean
      briefing_md: string
    }>(
      `select id, revision_no, is_current, briefing_md from recruitment.interview_brief
        where tenant_id = $1 and interview_id = $2 order by revision_no`,
      [TENANT, interviewId],
    )).rows
    assert.deepEqual(rows.map((r) => r.revision_no), [1, 2])
    assert.deepEqual(rows.map((r) => r.is_current), [false, true])
    assert.equal(rows[0]?.briefing_md, GOOD_BRIEF_1, '旧版本正文不许被覆盖')
    assert.equal(rows[1]?.briefing_md, GOOD_BRIEF_2)
    assert.equal(await briefCount(client), 2, 'supersede 不删历史行')
  })
})

// ---------------------------------------------------------------------------
//  3. 禁删 / 不可变（只许改 is_current）
// ---------------------------------------------------------------------------

test('3. DELETE 抛 23514；改 briefing_md / source 抛 23514；改 is_current 允许', async () => {
  await inRolledBackTx(db().pool, async (client) => {
    const { interviewId } = await seedInterview(client)
    const saved = await saveInterviewBriefInTransaction(
      client, deps(HR_ACTOR), HR_ACTOR, args(interviewId, GOOD_BRIEF_1),
    )

    await expectSqlState(
      client, 'delete from recruitment.interview_brief where id = $1', [saved.brief_id],
      '23514', 'DELETE_FORBIDDEN',
    )
    await expectSqlState(
      client, 'update recruitment.interview_brief set briefing_md = $2 where id = $1',
      [saved.brief_id, '篡改正文'], '23514', 'IMMUTABLE_COLUMN',
    )
    await expectSqlState(
      client, 'update recruitment.interview_brief set source = $2 where id = $1',
      [saved.brief_id, 'SYSTEM'], '23514', 'IMMUTABLE_COLUMN',
    )
    const allowed = await client.query(
      'update recruitment.interview_brief set is_current = false where id = $1', [saved.brief_id],
    )
    assert.equal(allowed.rowCount, 1, '唯一允许 UPDATE 的列是 is_current')
    assert.equal(await briefCount(client), 1, '负向操作零行删除')
  })
})

// ---------------------------------------------------------------------------
//  4. 文本四条禁令
// ---------------------------------------------------------------------------

test('4. 命令式 / 评分泄露 / UUID 文本被拒（纯函数 + 工具入口，零写入）', async () => {
  assert.deepEqual(validateBriefText('   '), {
    ok: false, code: 'BRIEF_EMPTY', message: '前简报正文不能为空',
  })
  assert.equal(validateBriefText('x'.repeat(20001)).ok, false)
  assert.equal((validateBriefText('x'.repeat(20001)) as { code: string }).code, 'BRIEF_TOO_LONG')
  assert.equal((validateBriefText('这里必须问薪资') as { code: string }).code, 'COMMAND_TONE')
  assert.equal((validateBriefText('评分: 4') as { code: string }).code, 'PRIOR_SCORE_LEAK')
  assert.equal((validateBriefText('参考 11111111-1111-4111-8111-000000000104') as { code: string }).code, 'MACHINE_TEXT')
  assert.deepEqual(validateBriefText(GOOD_BRIEF_1), { ok: true })

  await inRolledBackTx(db().pool, async (client) => {
    const { interviewId } = await seedInterview(client)
    for (const [text, code] of [
      ['这里务必问清楚', 'COMMAND_TONE'],
      ['上一轮得分 4', 'PRIOR_SCORE_LEAK'],
      ['看这个 id 11111111-1111-4111-8111-000000000104', 'MACHINE_TEXT'],
    ] as const) {
      await assert.rejects(
        saveInterviewBriefInTransaction(client, deps(HR_ACTOR), HR_ACTOR, args(interviewId, text)),
        (error: unknown) => {
          const body = errorBody(error)
          assert.equal(body.code, 'INVALID_ARGS')
          assert.equal(body.reason_code, code)
          return true
        },
      )
    }
    assert.equal(await briefCount(client), 0, '被拒文本零写入')
  })
})

// ---------------------------------------------------------------------------
//  5. RBAC 负例
// ---------------------------------------------------------------------------

test('5. 非面试官且无 HR/HM 角色 → FORBIDDEN/ACTOR_NOT_AUTHORIZED，零行；面试官路径放行', async () => {
  await inRolledBackTx(db().pool, async (client) => {
    const { interviewId } = await seedInterview(client)
    const before = await briefCount(client)
    assert.equal(before, 0)

    await assert.rejects(
      saveInterviewBriefInTransaction(
        client, deps(ACTOR_104), ACTOR_104, args(interviewId, GOOD_BRIEF_1),
      ),
      (error: unknown) => {
        const body = errorBody(error)
        assert.equal(body.code, 'FORBIDDEN')
        assert.equal(body.reason_code, 'ACTOR_NOT_AUTHORIZED')
        assert.deepEqual(body.detail, { interview_id: interviewId, actor_id: ACTOR_104 })
        return true
      },
    )
    assert.equal(await briefCount(client), before, '403 必须零写入')

    // 反证：登记为该场面试官后，同一个 actor 以路径 ① 放行（不是库/文本问题）。
    await addInterviewer(client, interviewId, ACTOR_104)
    const ok = await saveInterviewBriefInTransaction(
      client, deps(ACTOR_104), ACTOR_104, args(interviewId, GOOD_BRIEF_1),
    )
    assert.equal(ok.status, 'SAVED')
    assert.equal(await briefCount(client), 1)
  })
})

// ---------------------------------------------------------------------------
//  6. 结构断言
// ---------------------------------------------------------------------------

test('6. 结构：表 / 版本唯一键 / 当前行部分唯一索引 / 禁删+不可变触发器 / 台账', async () => {
  await inRolledBackTx(db().pool, async (client) => {
    const row = (await client.query<{
      table_exists: boolean
      uq_revision: boolean
      uq_current: boolean
      partial: boolean
      ix_application: boolean
      no_delete: boolean
      immutable: boolean
      ledger: string | null
    }>(
      `select to_regclass('recruitment.interview_brief') is not null as table_exists,
              exists (select 1 from pg_constraint
                       where conrelid = 'recruitment.interview_brief'::regclass
                         and contype = 'u' and conname = 'uq_interview_brief_revision') as uq_revision,
              exists (select 1 from pg_index
                       where indrelid = 'recruitment.interview_brief'::regclass
                         and indexrelid = 'recruitment.uq_interview_brief_current'::regclass
                         and indisunique and indpred is not null) as uq_current,
              coalesce((select position('is_current' in pg_get_indexdef(indexrelid)) > 0
                          from pg_index
                         where indrelid = 'recruitment.interview_brief'::regclass
                           and indexrelid = 'recruitment.uq_interview_brief_current'::regclass), false) as partial,
              exists (select 1 from pg_index
                       where indrelid = 'recruitment.interview_brief'::regclass
                         and indexrelid = 'recruitment.ix_interview_brief_application'::regclass) as ix_application,
              exists (select 1 from pg_trigger
                       where tgrelid = 'recruitment.interview_brief'::regclass
                         and not tgisinternal and tgname = 'trg_interview_brief_no_delete'
                         and tgfoid = 'recruitment.fn_block_delete'::regproc) as no_delete,
              exists (select 1 from pg_trigger
                       where tgrelid = 'recruitment.interview_brief'::regclass
                         and not tgisinternal and tgname = 'trg_interview_brief_immutable'
                         and tgfoid = 'recruitment.fn_interview_brief_guard_current'::regproc) as immutable,
              (select version from recruitment.schema_migration
                where version = '0026_interview_brief') as ledger`,
    )).rows[0]
    assert.ok(row !== undefined)
    for (const key of ['table_exists', 'uq_revision', 'uq_current', 'partial', 'ix_application',
      'no_delete', 'immutable'] as const) {
      assert.equal(row[key], true, `结构断言 ${key} 必须为 true`)
    }
    assert.equal(row.ledger, '0026_interview_brief')

    // 工具名冻结（防止装配处改名）。
    assert.equal(INTERVIEW_BRIEF_SAVE_TOOL, 'recruitment_interview_brief_save')
  })
})
