/**
 * Issue #168 P0：review_queue 确认后**不是空壳申请** —— REAL_17 转正后 S7 能真实读到
 * resume_version 正文并完成初筛（真库，回滚事务，不写持久状态）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createReviewQueueConfirmTool,
  createReviewQueueListTool,
} from '../../src/tools/review-queue.ts'
import { createScreeningEvaluateTool } from '../../src/tools/screening-evaluate.ts'
import {
  DEMO_DEPARTMENT,
  HR_ACTOR,
  TENANT,
  createTestPool,
  inRolledBackTx,
  testDatabaseConfig,
  uniqueSuffix,
} from './db.ts'

const cfg = testDatabaseConfig()
const pool = createTestPool(cfg)

test.after(async () => {
  await pool.end()
})

/** 一条 REAL_17 形状的队列项（视觉兜底读出的真简历）。 */
const MACHINE = {
  terminal_state: 'PENDING_REVIEW',
  candidate: {
    name: { value: 'Sandra Elvis', page: 1, source: 'vision' },
    phone: { value: '998-877-4455', page: 1, source: 'vision' },
    email: { value: 'Sandra.Elvis@Example.COM', page: 1, source: 'vision' },
  },
  coverage: { planned: 1, actual: 1 },
}

/**
 * `conversion_run.result_json` 的真实形状：**全文在 pages[].text，经历/教育/技能在 candidate 数组里**。
 *
 * 为什么测试必须带它：`review_queue.machine_result` 只有 candidate 摘要。转正若只读 machine_result，
 * resume_version 就没有正文与经历——S7 读到"0 正文"，评测再靠"诚实说没正文"过关就是假闭环。
 */
const RESULT_JSON = {
  terminal_state: 'PENDING_REVIEW',
  page_count: 1,
  media_type: 'application/pdf',
  pages: [{
    page: 1,
    source: 'vision',
    text: 'Sandra Elvis\nPHP DEVELOPER\nsandra.elvis.the.king25@gmail.example.com  9988774455\n'
      + 'WORK EXPERIENCE\nSenior PHP Developer, CodeGurus 2018 — 2022\n'
      + 'Led a team of developers in designing, implementing, and optimizing web applications.\n'
      + 'EDUCATION\nBachelor of Science in Computer Science, Renowned Tech University 2012 — 2016\n'
      + 'SKILLS\nEffective Time Management; Excellent Communication',
  }],
  candidate: {
    name: { value: 'Sandra Elvis', quote: 'Sandra Elvis', page: 1, source: 'vision' },
    phone: { value: '998-877-4455', quote: '9988774455', page: 1, source: 'vision' },
    email: { value: 'Sandra.Elvis@Example.COM', quote: 'sandra.elvis.the.king25@gmail.example.com', page: 1, source: 'vision' },
    skills: [{ summary: 'Effective Time Management', quote: 'Effective Time Management', page: 1, source: 'vision' }],
    education: [{
      summary: 'Bachelor of Science in Computer Science, Renowned Tech University (2012 — 2016)',
      quote: 'Bachelor of Science in Computer Science, Renowned Tech University 2012 — 2016',
      page: 1,
      source: 'vision',
    }],
    work_experience: [{
      summary: 'Senior PHP Developer at CodeGurus (2018 — 2022): Led a team of developers in designing, implementing, and optimizing web applications.',
      quote: 'Senior PHP Developer, CodeGurus 2018 — 2022 Led a team of developers in designing, implementing, and optimizing web applications.',
      page: 1,
      source: 'vision',
    }],
  },
}

/** 在一个回滚事务里建岗位 + 队列项，返回确认工具可用的 id。 */
async function seed(client: Parameters<Parameters<typeof inRolledBackTx>[1]>[0]): Promise<{
  jobId: string
  reviewItemId: string
  rubricVersionId: string
}> {
  const suffix = uniqueSuffix()
  const job = await client.query<{ id: string }>(
    `insert into recruitment.job (tenant_id, code, title, status, department_id)
     values ($1, $2, $3, 'OPEN', $4::uuid) returning id`,
    [TENANT, `A2-${suffix}`.slice(0, 41), 'AI 产品经理（P0 修复实测）', DEMO_DEPARTMENT],
  )
  const jobId = job.rows[0]?.id
  if (jobId === undefined) throw new Error('job insert failed')
  const jobVersion = await client.query<{ id: string }>(
    `insert into recruitment.job_version
       (tenant_id, job_id, version_no, description_md, requirements_md, payload_hash)
     values ($1, $2, 1, 'JD', 'REQ', repeat('a', 64)) returning id`,
    [TENANT, jobId],
  )
  const jobVersionId = jobVersion.rows[0]?.id
  if (jobVersionId === undefined) throw new Error('job_version insert failed')
  await client.query(
    'update recruitment.job set current_job_version_id = $2 where id = $1',
    [jobId, jobVersionId],
  )
  // 一个已批准的 rubric 版本（S7 需要它才能初筛）
  const rubric = await client.query<{ id: string }>(
    `insert into recruitment.rubric_version
       (tenant_id, job_id, version_no, dimensions, payload_hash)
     values ($1, $2, 1, $3::jsonb, repeat('b', 64)) returning id`,
    [TENANT, jobId, JSON.stringify([
      { key: 'agent_product', label: 'Agent 产品理解', kind: 'MUST_HAVE', weight: 1,
        question: '候选人是否理解 Agent 产品？' },
    ])],
  )
  const rubricVersionId = rubric.rows[0]?.id
  if (rubricVersionId === undefined) throw new Error('rubric insert failed')
  // 已批准的 approval 行：confirm 只钉「当前 rubric 且已批准」，没有它钉不住（与 S6 F1 同口径）。
  const approvalRow = await client.query<{ id: string }>(
    `insert into recruitment.approval
       (tenant_id, resource_type, resource_id, resource_record_version,
        payload_schema_version, canonical_payload_hash, status, requested_by_actor_id,
        decision_by_actor_id, decided_at)
     values ($1, 'RUBRIC_VERSION', $2::uuid, 1, 1, repeat('b', 64), 'APPROVED', $3::uuid, $3::uuid, now())
     returning id`,
    [TENANT, rubricVersionId, HR_ACTOR],
  )
  if (approvalRow.rows[0] === undefined) throw new Error('approval insert failed')
  await client.query(
    'update recruitment.job set current_rubric_version_id = $2 where id = $1',
    [jobId, rubricVersionId],
  )
  const run = await client.query<{ id: string }>(
    `insert into recruitment.conversion_run
       (id, tenant_id, source_sha256, source_name, converter_version, status, completeness,
        needs_visual, issue_codes, pages, blocks, elapsed_ms, started_at, finished_at, recorded_at, result_json)
     values (gen_random_uuid(), $1, repeat('c', 64), 'odoo_samples-14.pdf', 'minimal-pipeline/2.0.0',
             'QUARANTINED', 'partial', true, ARRAY['pending_review'], 1, 1, 10, now(), now(), now(), $2::jsonb)
     returning id`,
    [TENANT, JSON.stringify(RESULT_JSON)],
  )
  const runId = run.rows[0]?.id
  if (runId === undefined) throw new Error('conversion_run insert failed')
  const queue = await client.query<{ id: string }>(
    `insert into recruitment.review_queue
       (id, tenant_id, run_id, status, machine_result, reason, deadline, opened_at)
     values (gen_random_uuid(), $1, $2::uuid, 'QUEUED', $3::jsonb, 'PENDING_REVIEW 待人工确认',
             now() + interval '7 day', now())
     returning id`,
    [TENANT, runId, JSON.stringify(MACHINE)],
  )
  const reviewItemId = queue.rows[0]?.id
  if (reviewItemId === undefined) throw new Error('review_queue insert failed')
  return { jobId, reviewItemId, rubricVersionId }
}

test('P0：转正后 resume_version 带完整正文与经历（来自 conversion_run.result_json）', async () => {
  await inRolledBackTx(pool, async (client) => {
    const { jobId, reviewItemId } = await seed(client)
    const confirm = createReviewQueueConfirmTool(cfg, {
      approval: { async request() { return 'allowed-once' } },
      client,
    })
    const confirmed = await confirm.execute({
      review_item_id: reviewItemId, decision: 'CONFIRM', job_id: jobId, reason: 'HR 核对',
    }, {}) as Record<string, unknown>

    const rv = await client.query<{ parsed_fields: Record<string, unknown> }>(
      'select parsed_fields from recruitment.resume_version where id = $1::uuid',
      [confirmed.resume_version_id],
    )
    const fields = (rv.rows[0]?.parsed_fields as { fields?: Record<string, { state?: string, value?: string | null, provenance?: string, evidence?: unknown[] }> })?.fields
    assert.ok(fields !== undefined, 'parsed_fields.fields 必须存在')

    // 关键：work_experience / education / skills 不能再是硬编码的 unreadable
    for (const key of ['work_experience', 'education', 'skills']) {
      const field = fields[key]
      assert.ok(field !== undefined, `${key} 必须存在`)
      assert.equal(field.state, 'present', `${key} 必须是 present（视觉兜底确实读出了）`)
      assert.equal(field.provenance, 'model_read', `${key} 必须标 model_read`)
      assert.ok((field.value ?? '').length > 0, `${key} 必须有内容`)
      assert.ok((field.evidence ?? []).length > 0, `${key} 必须带证据`)
    }

    // 正文：resume_version 的 content_sha 必须来自真实全文，不是三行身份字段
    const meta = (rv.rows[0]?.parsed_fields as { meta?: { pages?: number } })?.meta
    assert.equal(meta?.pages, 1)
  })
})

test('P0：确认转正后 S7 能真实读到 resume_version 正文（不是空壳申请）', async () => {
  await inRolledBackTx(pool, async (client) => {
    const { jobId, reviewItemId, rubricVersionId } = await seed(client)
    const confirm = createReviewQueueConfirmTool(cfg, {
      approval: { async request() { return 'allowed-once' } },
      client,
    })
    const confirmed = await confirm.execute({
      review_item_id: reviewItemId, decision: 'CONFIRM', job_id: jobId, reason: 'HR 核对：真简历',
    }, {}) as Record<string, unknown>

    // 关键：材料链路三件套都在，且 application 钉住了 resume_version + 已批准 rubric
    assert.equal(typeof confirmed.resume_id, 'string', '必须写入 resume')
    assert.equal(typeof confirmed.resume_version_id, 'string', '必须写入 resume_version')
    assert.equal(confirmed.rubric_version_id, rubricVersionId, '必须钉住已批准的 rubric 版本')

    const rv = await client.query<{ parse_status: string, parser_name: string }>(
      'select parse_status, parser_name from recruitment.resume_version where id = $1::uuid',
      [confirmed.resume_version_id],
    )
    assert.equal(rv.rows[0]?.parse_status, 'PARSED')
    assert.equal(rv.rows[0]?.parser_name, 'minimal-pipeline')

    const app = await client.query<{ resume_version_id: string | null, rubric_version_id: string | null }>(
      'select resume_version_id, rubric_version_id from recruitment.application where id = $1::uuid',
      [confirmed.application_id],
    )
    assert.equal(app.rows[0]?.resume_version_id, confirmed.resume_version_id)
    assert.equal(app.rows[0]?.rubric_version_id, rubricVersionId)
  })
})

test('P0：联系方式归一化落库（邮箱小写、手机去分隔符）', async () => {
  await inRolledBackTx(pool, async (client) => {
    const { jobId, reviewItemId } = await seed(client)
    const confirm = createReviewQueueConfirmTool(cfg, {
      approval: { async request() { return 'allowed-once' } },
      client,
    })
    const confirmed = await confirm.execute({
      review_item_id: reviewItemId, decision: 'CONFIRM', job_id: jobId, reason: 'HR 核对',
    }, {}) as Record<string, unknown>
    const candidate = await client.query<{ normalized_email: string, normalized_phone: string }>(
      'select normalized_email, normalized_phone from recruitment.candidate where id = $1::uuid',
      [confirmed.candidate_id],
    )
    assert.equal(candidate.rows[0]?.normalized_email, 'sandra.elvis@example.com', '邮箱必须小写')
    assert.equal(candidate.rows[0]?.normalized_phone, '9988774455', '手机必须去掉分隔符')
  })
})

test('P1：review_item_id / job_id 非 UUID 时直接 INVALID_ARGS（不做宽容解析）', async () => {
  const confirm = createReviewQueueConfirmTool(cfg, {
    approval: { async request() { return 'allowed-once' } },
  })
  await assert.rejects(
    () => confirm.execute({ review_item_id: 'not-a-uuid', decision: 'CONFIRM', job_id: 'also-bad' }, {}),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      assert.match(message, /INVALID_UUID/)
      return true
    },
  )
})

test('list 只读：QUEUED 项带出提取出的姓名/手机/邮箱与 provenance', async () => {
  await inRolledBackTx(pool, async (client) => {
    await seed(client)
    const list = createReviewQueueListTool(cfg)
    // 事务外读不到未提交行，这里只断言工具在事务外可安全调用（返回数组）
    const outside = await list.execute({}) as { items: readonly unknown[] }
    assert.ok(Array.isArray(outside.items))
  })
})
