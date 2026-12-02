/** Issue #165 PR-1: call the real 3-layer Python pipeline (extract -> LLM -> gates). */
import { spawn } from 'node:child_process'

import type { ResolvedConverterConfig } from './converter.ts'
import { RecruitmentToolError } from './errors.ts'

export type PipelineTerminalState = 'READY' | 'PENDING_REVIEW' | 'NON_RESUME' | 'UNREADABLE'

export interface PipelineField {
  readonly value: string
  readonly quote: string
  readonly page: number
  readonly source: 'native' | 'vision'
}

export interface PipelinePage {
  readonly page: number
  readonly source: 'native' | 'vision'
  readonly text: string
}

export interface PipelineCandidate {
  readonly name?: PipelineField | null
  readonly phone?: PipelineField | null
  readonly email?: PipelineField | null
  readonly education?: readonly { summary?: string, quote?: string, page?: number, source?: string }[]
  readonly work_experience?: readonly { summary?: string, quote?: string, page?: number, source?: string }[]
  readonly skills?: readonly { summary?: string, quote?: string, page?: number, source?: string }[]
}

export interface PipelineResult {
  readonly terminal_state: PipelineTerminalState
  readonly reason: string
  readonly candidate: PipelineCandidate | null
  readonly validation: { readonly ok: boolean, readonly errors: readonly unknown[] }
  readonly pages: readonly PipelinePage[]
  readonly status: string
  readonly media_type: string
  readonly source_sha256: string
  readonly page_count: number
  readonly planned_vision_pages: readonly number[]
  readonly actual_vision_pages: readonly number[]
  readonly coverage: {
    readonly planned: number
    readonly actual: number
    readonly ratio: number | null
  }
  readonly elapsed_ms: number
}

const TERMINALS: readonly PipelineTerminalState[] = ['READY', 'PENDING_REVIEW', 'NON_RESUME', 'UNREADABLE']

/** Product path is active only when the real model endpoint is configured. */
export function isParsePipelineConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.RECRUITMENT_VISION_ENDPOINT && env.RECRUITMENT_VISION_API_KEY && env.RECRUITMENT_VISION_MODEL)
}

export async function runParsePipeline(
  cfg: ResolvedConverterConfig,
  filePath: string,
  signal?: AbortSignal,
): Promise<PipelineResult> {
  const python = cfg.python_bin
  const timeoutMs = Math.max(cfg.timeout_ms + 300_000, 420_000)
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(python, ['-m', 'src.pipeline', filePath], {
      cwd: cfg.converter_dir,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new RecruitmentToolError('READER_FAILED', `parse pipeline exceeded ${timeoutMs}ms`))
    }, timeoutMs)
    const onAbort = (): void => { child.kill() }
    signal?.addEventListener('abort', onAbort, { once: true })
    child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8') })
    child.stderr.on('data', (chunk: Buffer) => { err += chunk.toString('utf8') })
    child.on('error', (error) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(new RecruitmentToolError('READER_FAILED', `parse pipeline spawn failed: ${error.message}`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (code !== 0) {
        reject(new RecruitmentToolError('READER_FAILED', `parse pipeline exited ${code}: ${err.slice(0, 400)}`))
      } else {
        resolve(out)
      }
    })
  })
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    throw new RecruitmentToolError('READER_FAILED', 'parse pipeline stdout is not JSON')
  }
  const result = parsed as PipelineResult
  if (!TERMINALS.includes(result.terminal_state)) {
    throw new RecruitmentToolError('READER_FAILED', 'parse pipeline returned an unknown terminal_state')
  }
  return result
}
