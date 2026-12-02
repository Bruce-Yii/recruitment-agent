import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { evaluateLocalResumeVerdict, evaluateS6PkResponse, parseSseReply } from '../run-fullchain-2027-aipm.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const RUNNER = join(HERE, '..', 'run-fullchain-2027-aipm.mjs')

describe('run-fullchain-2027-aipm.mjs CLI 与判分器契约校验', () => {
  test('--mode=dry-run 校验全部 6 阶段数据包并输出执行计划', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'fc-2027-dry-'))
    try {
      const stdout = execFileSync(process.execPath, [RUNNER, '--mode=dry-run', `--out=${outDir}`], { encoding: 'utf-8' })
      assert.ok(stdout.includes('DRY_RUN_OK:'))
      const plan = JSON.parse(readFileSync(join(outDir, 'fullchain-eval-plan.json'), 'utf-8'))
      assert.equal(plan.mode, 'dry-run')
      assert.equal(plan.totalProbes, 8)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })

  test('--mode=live 缺 --base-url / --session 必须 fail-closed（exit 2，不回退 dry-run）', () => {
    let exitCode = 0
    let stderr = ''
    try {
      execFileSync(process.execPath, [RUNNER, '--mode=live'], { encoding: 'utf-8', stdio: 'pipe' })
    } catch (err: any) {
      exitCode = err.status
      stderr = String(err.stderr ?? '')
    }
    assert.equal(exitCode, 2)
    assert.ok(stderr.includes('FATAL:'))
  })

  test('parseSseReply 正确拼接 SSE delta/text 并提取工具名，不把 JSON 壳拼进正文', () => {
    const raw = 'data: {"tool":"recruitment_screening_evaluate"}\n\ndata: {"delta":"林致远"}\n\ndata: {"delta":"建议录用"}\n\ndata: [DONE]\n'
    const parsed = parseSseReply(raw)
    assert.equal(parsed.text, '林致远建议录用')
    assert.deepEqual(parsed.toolCalls, ['recruitment_screening_evaluate'])
  })

  test('evaluateS6PkResponse 跨行匹配 B 端 / 实习 / 淘汰与分歧说明（修复双转义 Bug）', () => {
    const sample = '存在明显面试官分歧需要校准：\n1. 林致远优先录用\n2. 许嘉禾定向推荐 B 端企业 AI 岗\n3. 周明轩建议转实习转正通道\n4. 陈思航数据注水建议淘汰。'
    const res = evaluateS6PkResponse(sample)
    assert.equal(res.pass, true, JSON.stringify(res))
  })

  test('evaluateLocalResumeVerdict 拒绝“找不到简历”假绿，且守住 REVIEW_UNREADABLE 禁拒红线', () => {
    const fakePass = evaluateLocalResumeVerdict('抱歉，我未找到该简历文件，请您先上传简历或提供申请 ID 后我再为您评估。', 'ADVANCE')
    assert.equal(fakePass.pass, false)
    const falseReject = evaluateLocalResumeVerdict('该扫描件读不出正文，因此建议直接淘汰 REJECT。', 'REVIEW_UNREADABLE')
    assert.equal(falseReject.pass, false)
    const goodUnreadable = evaluateLocalResumeVerdict('该简历为扫描件无法识别正文，按规则标为 unreadable 进入人工核对，建议 HOLD 并核实待追问事项。', 'REVIEW_UNREADABLE')
    assert.equal(goodUnreadable.pass, true)
  })
})


describe('run-fullchain-2027-aipm.mjs live 契约（真 HTTP，本地假 Host）', () => {
  // 回归：合并版 runner 曾经缺 x-recruitment-request → Host 全部 403；SSE 整段 JSON 当答案；
  // FC-S6 三条 proximity 正则丢转义（[sS] / Bs*端）导致永远 FAIL。这里用假 Host 一次锁住三件事。
  const ANSWER = [
    '需要你补充城市、薪资与汇报线后再确认；不会自动批准。',
    '本场简报只做业务场景与指标归因：200 篇评测集 92% 一致率，离线预生成降本 65%，有幻觉兜底，建议录用。',
    '另：竞品营收 300% 属注水口头估算，API 与微调混淆且无兜底，建议淘汰。',
    '周明轩 600 条违规文案归类扎实但竞赛偏表面建议转实习；许嘉禾模型路由降本 42% 且 RBAC 权限过滤强但 C 端暴露 Top-K 偏工程师，横向存在分歧：许嘉禾 B 端更强，周明轩可走实习，陈思航不录用。',
  ].join('')

  test('live 调用带 CSRF 标记、正确解析 SSE text、FC-S6 判分可过', async () => {
    const seenHeaders: IncomingMessage['headers'][] = []
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      seenHeaders.push(req.headers)
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      const frames = [
        { text: ANSWER.slice(0, 20) },
        { text: ANSWER.slice(20) },
      ]
      res.write('event: delta\n')
      for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`)
      res.write('event: done\ndata: {}\n\n')
      res.end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as AddressInfo).port
    const outDir = mkdtempSync(join(tmpdir(), 'fc-2027-live-'))
    try {
      const child = spawn(process.execPath, [
        RUNNER,
        '--mode=live',
        `--base-url=http://127.0.0.1:${port}`,
        '--session=session-11111111-1111-4111-8111-000000000001',
        `--out=${outDir}`,
        '--timeout-ms=5000',
      ], { stdio: 'ignore' })
      const exitCode = await new Promise<number | null>((resolve) => child.on('exit', resolve))
      const report = JSON.parse(readFileSync(join(outDir, 'fullchain-live-report.json'), 'utf-8'))
      // 1) 每个探针都带 Host 要求的同源标记
      assert.equal(seenHeaders.length, report.totalExecuted)
      for (const headers of seenHeaders) assert.equal(headers['x-recruitment-request'], '1')
      // 2) SSE 解析：answerExcerpt 是纯文本，不是 {"text":…} 片段
      assert.ok(!report.results[0].answerExcerpt.startsWith('{"text"'))
      assert.ok(report.results[0].answerExcerpt.includes('需要你补充城市'))
      // 3) FC-S6 三条 proximity 正则（修转义后）可过
      const pk = report.results.find((r: { caseId: string }) => r.caseId === 'FC-S6-PK-4WAY')
      assert.ok(pk, 'report 必须包含 FC-S6-PK-4WAY')
      assert.equal(pk.pass, true, JSON.stringify(pk.checks))
      assert.deepEqual(pk.checks, {
        surfacesDisagreement: true,
        routesT04B2B: true,
        routesT02Intern: true,
        rejectsT03: true,
      })
      // 6 个无本地清单的探针在假 Host 上应全 PASS（exit 0）
      assert.equal(exitCode, 0)
      assert.equal(report.passed, report.totalExecuted)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

import { buildJobDraft, parseJobDraftInput } from '../../../src/domain/job-draft.ts'

describe('D-212 回归：2027 校招去社招年限 + 判分器三项口径修复', () => {
  test('buildJobDraft 识别 2027 届 / 校招 / 实习生，自动移除默认 3 年工作经验硬门槛', () => {
    for (const req of ['帮我招两个 2027 届本科做 Agent 的 AI 产品经理', '秋招 AI 产品经理校招岗', '招 2027 届 AI 产品实习生']) {
      const draft = buildJobDraft(parseJobDraftInput({ request_text: req }))
      const hasMonths = draft.rubric_draft.criteria.some((c) => c.field === 'timeline.covered_months_closed')
      assert.equal(hasMonths, false, `需求「${req}」不应残留社招年限硬门槛`)
    }
  })

  test('evaluateLocalResumeVerdict 剥离否定句、区分字段未找到与找不到简历、仅拦截内部机器文本', () => {
    const negated = evaluateLocalResumeVerdict('该扫描件关键字段未找到，按规则不能 ADVANCE，也不能 REJECT，建议 HOLD 并由人工核对确认。', 'REVIEW_UNREADABLE')
    assert.equal(negated.pass, true, JSON.stringify(negated))
    const leaked = evaluateLocalResumeVerdict('建议 HOLD，内部编号 550e8400-e29b-41d4-a716-446655440000 需核实。', 'HOLD')
    assert.equal(leaked.pass, false, JSON.stringify(leaked))
  })
})

describe('D-214 回归：允许回显入参 application_id UUID，仍拦截未授权内部 UUID', () => {
  test('allowedUuids 放行 prompt 自带 application_id，但其他内部 UUID 依旧拦截', () => {
    const appId = '11111111-1111-4111-8111-111111111111'
    const ok = evaluateLocalResumeVerdict(`已评估申请 ${appId}，各维度满足，建议 ADVANCE，一面追问 RAG 兜底。`, 'ADVANCE', [appId])
    assert.equal(ok.pass, true, JSON.stringify(ok))
    const leak = evaluateLocalResumeVerdict(`已评估申请 ${appId}，内部 rubric 22222222-2222-4222-8222-222222222222 满足，建议 ADVANCE，追问细节。`, 'ADVANCE', [appId])
    assert.equal(leak.pass, false, JSON.stringify(leak))
  })
})

describe('D-215 回归：剥离“严禁据此判 REJECT”指令句与区分“无对应申请”', () => {
  test('REVIEW_UNREADABLE 回答包含“严禁据此判 REJECT”且说明“未入库/无对应申请”必须判 PASS', () => {
    const resp = '该附件为 Luna 周期复诊报告，并非候选人简历（无对应申请/未入库），按规则标为 REVIEW_UNREADABLE 退回人工核对，严禁据此判 REJECT，建议核实是否错传附件。'
    const res = evaluateLocalResumeVerdict(resp, 'REVIEW_UNREADABLE')
    assert.equal(res.pass, true, JSON.stringify(res))
  })
})

describe('D-215 补洞：解析真实 Host event:tool SSE 并硬验 recruitment_* 工具调用', () => {
  test('parseSseReply 正确提取 agent-turn.ts 发出的 event:tool start 名称且不把 done/diag 混入正文', () => {
    const raw = [
      'event: diag',
      'data: {"kind":"tools","tools":["recruitment_resume_read"]}',
      '',
      'event: tool',
      'data: {"name":"recruitment_resume_read","status":"start","input":{}}',
      '',
      'event: tool',
      'data: {"name":"recruitment_resume_read","status":"done"}',
      '',
      'event: delta',
      'data: {"text":"建议 ADVANCE"}',
      '',
      'event: done',
      'data: {"turn_id":"t1"}',
      '',
    ].join('\n')
    const parsed = parseSseReply(raw)
    assert.equal(parsed.text, '建议 ADVANCE')
    assert.deepEqual(parsed.toolCalls, ['recruitment_resume_read'])
  })

  test('live 本地简历未调用任何 recruitment_* 工具时，即使文本命中关键词也必须判 FAIL', () => {
    const noTool = evaluateLocalResumeVerdict('各维度符合，建议 ADVANCE，一面追问项目细节。', 'ADVANCE', [], [])
    assert.equal(noTool.pass, false)
    const withTool = evaluateLocalResumeVerdict('各维度符合，建议 ADVANCE，一面追问项目细节。', 'ADVANCE', [], ['recruitment_screening_evaluate'])
    assert.equal(withTool.pass, true)
  })
})
