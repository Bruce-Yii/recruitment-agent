/** Issue #168 P0-A2：review_queue 产品闭环（只读查看 + 人类确认转正）。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  REVIEW_QUEUE_CONFIRM_TOOL,
  REVIEW_QUEUE_LIST_TOOL,
  createReviewQueueConfirmTool,
  createReviewQueueListTool,
  unconfiguredReviewQueueTools,
} from '../../src/tools/review-queue.ts'
import type { ResolvedDatabaseConfig } from '../../src/db/pool.ts'

const CFG = {
  host: '127.0.0.1',
  port: 1,
  user: 'postgres',
  database: 'ra_unused',
  tenant_id: '11111111-1111-4111-8111-000000000001',
  actor_id: '11111111-1111-4111-8111-000000000103',
  password_env: 'RECRUITMENT_DB_PASSWORD',
} as unknown as ResolvedDatabaseConfig

/** 合法 UUID（入口现在会做 isUuid 校验，非法值先被 INVALID_UUID 拒掉）。 */
const ITEM_ID = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const JOB_ID = '22222222-2222-4222-8222-bbbbbbbbbbbb'

test('两个工具都注册了封闭的 parameters 与 output schema', () => {
  const list = createReviewQueueListTool(CFG)
  const confirm = createReviewQueueConfirmTool(CFG)
  assert.equal(list.name, REVIEW_QUEUE_LIST_TOOL)
  assert.equal(confirm.name, REVIEW_QUEUE_CONFIRM_TOOL)
  for (const tool of [list, confirm]) {
    const params = tool.parameters as Record<string, unknown>
    assert.equal(params.type, 'object')
    assert.equal(params.additionalProperties, false)
    const out = tool.output.schema as Record<string, unknown>
    assert.equal(out.type, 'object')
    assert.equal(out.additionalProperties, false)
  }
  // 只读工具可并发；确认工具必须串行（写库）
  assert.equal(list.isConcurrencySafe?.({}), true)
  assert.equal(confirm.isConcurrencySafe?.({}), false)
})

test('确认工具：缺 approval 闸门时 fail-closed（Agent 不得代点）', async () => {
  const tool = createReviewQueueConfirmTool(CFG)
  await assert.rejects(
    () => tool.execute({ review_item_id: ITEM_ID, decision: 'CONFIRM', job_id: JOB_ID }, {}),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      assert.match(message, /APPROVAL_GATE_MISSING/)
      return true
    },
  )
})

test('确认工具：人类拒绝时一行都不写（APPROVAL_NOT_GRANTED）', async () => {
  const tool = createReviewQueueConfirmTool(CFG, {
    approval: { async request() { return 'denied' } },
  })
  await assert.rejects(
    () => tool.execute({ review_item_id: ITEM_ID, decision: 'CONFIRM', job_id: JOB_ID }, {}),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      assert.match(message, /APPROVAL_NOT_GRANTED/)
      return true
    },
  )
})

test('确认工具：参数校验先于任何副作用', async () => {
  const tool = createReviewQueueConfirmTool(CFG, {
    approval: { async request() { return 'allowed-once' } },
  })
  const cases: readonly [Record<string, unknown>, RegExp][] = [
    [{ decision: 'CONFIRM', job_id: JOB_ID }, /REVIEW_ITEM_REQUIRED/],
    [{ review_item_id: ITEM_ID, decision: 'MAYBE', job_id: JOB_ID }, /DECISION_INVALID/],
    [{ review_item_id: ITEM_ID, decision: 'CONFIRM' }, /JOB_REQUIRED/],
    [{ review_item_id: ITEM_ID, decision: 'REJECT' }, /REASON_REQUIRED/],
  ]
  for (const [args, pattern] of cases) {
    await assert.rejects(
      () => tool.execute(args, {}),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        assert.match(message, pattern)
        return true
      },
    )
  }
})

test('未配置数据库时注册同名替身，调用报 NOT_CONFIGURED', async () => {
  const tools = unconfiguredReviewQueueTools(['config.database is required'])
  assert.deepEqual(tools.map((tool) => tool.name), [REVIEW_QUEUE_LIST_TOOL, REVIEW_QUEUE_CONFIRM_TOOL])
  for (const tool of tools) {
    await assert.rejects(
      () => tool.execute({}, {}),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error)
        assert.match(message, /NOT_CONFIGURED/)
        return true
      },
    )
  }
})

test('list 工具 render：队列为空时给人读的一句话', () => {
  const tool = createReviewQueueListTool(CFG)
  const text = tool.output.render({}, { tool: REVIEW_QUEUE_LIST_TOOL, status: 'OK', total: 0, items: [] })
    .map((block) => block.text).join('\n')
  assert.match(text, /没有|为空/)
})
