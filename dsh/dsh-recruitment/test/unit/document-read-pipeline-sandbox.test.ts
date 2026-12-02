/** Issue #165 PR-1.5 P0: the pipeline path must not bypass the allowed_roots sandbox. */
import { test } from 'node:test'
import assert from 'node:assert/strict'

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

test('pipeline path rejects a file outside allowed_roots before running the pipeline', async () => {
  const saved = {
    RECRUITMENT_VISION_ENDPOINT: process.env.RECRUITMENT_VISION_ENDPOINT,
    RECRUITMENT_VISION_API_KEY: process.env.RECRUITMENT_VISION_API_KEY,
    RECRUITMENT_VISION_MODEL: process.env.RECRUITMENT_VISION_MODEL,
  }
  process.env.RECRUITMENT_VISION_ENDPOINT = 'http://127.0.0.1:1/v1'
  process.env.RECRUITMENT_VISION_API_KEY = 'k'
  process.env.RECRUITMENT_VISION_MODEL = 'm'
  try {
    const tool = createDocumentReadTool(cfgWithRoots(['/allowed/root']))
    let error: { code?: string, message?: string } | undefined
    try {
      await tool.execute({ path: '/definitely/outside/secret.pdf' })
    } catch (caught) {
      error = caught as { code?: string, message?: string }
    }
    assert.ok(error, 'must throw instead of reading an out-of-sandbox file')
    const text = `${error?.code ?? ''} ${error?.message ?? ''}`
    assert.match(text, /FORBIDDEN|NOT_FOUND|INVALID_ARGS|allowed/i)
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})
