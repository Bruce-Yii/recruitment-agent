/** Issue #165 PR-1.5 P0: the pipeline path must not bypass the allowed_roots sandbox. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDocumentReadTool } from '../../src/tools/document-read.ts'
import type { ResolvedConverterConfig } from '../../src/tools/converter.ts'

function cfgWithRoots(roots: readonly string[]): ResolvedConverterConfig {
  return {
    python_bin: 'python',
    converter_dir: '/tmp/converter',
    timeout_ms: 1000,
    allowed_roots: roots,
  } as unknown as ResolvedConverterConfig
}

function withVisionEnv<T>(run: () => Promise<T>): Promise<T> {
  const saved = {
    RECRUITMENT_VISION_ENDPOINT: process.env.RECRUITMENT_VISION_ENDPOINT,
    RECRUITMENT_VISION_API_KEY: process.env.RECRUITMENT_VISION_API_KEY,
    RECRUITMENT_VISION_MODEL: process.env.RECRUITMENT_VISION_MODEL,
  }
  process.env.RECRUITMENT_VISION_ENDPOINT = 'http://127.0.0.1:1/v1'
  process.env.RECRUITMENT_VISION_API_KEY = 'k'
  process.env.RECRUITMENT_VISION_MODEL = 'm'
  return run().finally(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

test('pipeline path rejects a REAL file outside allowed_roots with FORBIDDEN', async () => {
  // 真实存在的文件 + allowed_roots 在别处 -> 必须是 FORBIDDEN（不是 NOT_FOUND）。
  const outside = mkdtempSync(join(tmpdir(), 'dsh-sandbox-outside-'))
  const inside = mkdtempSync(join(tmpdir(), 'dsh-sandbox-inside-'))
  const secret = join(outside, 'secret-resume.pdf')
  writeFileSync(secret, '%PDF-1.4\n% outside the sandbox\n')
  try {
    const tool = createDocumentReadTool(cfgWithRoots([inside]))
    let error: { code?: string, message?: string } | undefined
    await withVisionEnv(async () => {
      try {
        await tool.execute({ path: secret })
      } catch (caught) {
        error = caught as { code?: string, message?: string }
      }
    })
    assert.ok(error, 'must throw instead of reading an out-of-sandbox file')
    assert.equal(error?.code, 'FORBIDDEN')
    assert.match(String(error?.message ?? ''), /FORBIDDEN|allowed/i)
  } finally {
    rmSync(outside, { recursive: true, force: true })
    rmSync(inside, { recursive: true, force: true })
  }
})

test('pipeline path still rejects a missing path with NOT_FOUND', async () => {
  const inside = mkdtempSync(join(tmpdir(), 'dsh-sandbox-inside-'))
  try {
    const tool = createDocumentReadTool(cfgWithRoots([inside]))
    let error: { code?: string } | undefined
    await withVisionEnv(async () => {
      try {
        await tool.execute({ path: join(inside, 'does-not-exist.pdf') })
      } catch (caught) {
        error = caught as { code?: string }
      }
    })
    assert.equal(error?.code, 'NOT_FOUND')
  } finally {
    rmSync(inside, { recursive: true, force: true })
  }
})
