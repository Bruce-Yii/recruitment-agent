import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
