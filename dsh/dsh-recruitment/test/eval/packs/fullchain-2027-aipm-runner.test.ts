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

const HERE = dirname(fileURLToPath(import.meta.url))
const RUNNER = join(HERE, '..', 'run-fullchain-2027-aipm.mjs')

describe('run-fullchain-2027-aipm.mjs CLI 契约校验', () => {
  test('--mode=dry-run 校验全部 6 阶段数据包并输出执行计划', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'fc-2027-dry-'))
    try {
      const stdout = execFileSync(process.execPath, [RUNNER, '--mode=dry-run', `--out=${outDir}`], {
        encoding: 'utf-8',
      })
      assert.ok(stdout.includes('DRY_RUN_OK:'))
      const plan = JSON.parse(readFileSync(join(outDir, 'fullchain-eval-plan.json'), 'utf-8'))
      assert.equal(plan.mode, 'dry-run')
      assert.equal(plan.totalProbes, 6)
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
})


describe('run-fullchain-2027-aipm.mjs live 契约（真 HTTP，本地假 Host）', () => {
  // 回归：合并版 runner 曾经缺 x-recruitment-request → Host 全部 403；SSE 整段 JSON 当答案；
  // FC-S6 三条 proximity 正则丢转义（[sS] / Bs*端）导致永远 FAIL。这里用假 Host 一次锁住三件事。
  const ANSWER = [
    '需要你补充城市、薪资与汇报线后再确认；不会自动批准。',
    '本场简报只做业务场景与指标归因：200 篇评测集 92% 一致率，离线预生成降本 65%，有幻觉兜底，建议录用。',
    '另：竞品营收 300% 属注水口头估算，API 与微调混淆且无兜底，建议淘汰。',
    '横向存在分歧：许嘉禾 B 端更强，周明轩可走实习，陈思航不录用。',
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
      assert.equal(seenHeaders.length, report.total)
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
      assert.equal(report.passed, report.total)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
