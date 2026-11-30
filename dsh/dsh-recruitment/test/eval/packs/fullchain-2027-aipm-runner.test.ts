import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
