/**
 * Issue #165 PR-1.5 残余修复：PENDING_REVIEW 返回值必须能被 PENDING_REVIEW_SCHEMA 真校验通过。
 *
 * 用 DSH 官方 `validateJsonSchemaValue`（与注册表同一校验器）；官方包不可用时退回
 * 本地同子集检查器，绝不静默跳过。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

interface OfficialSchemaTools {
  assertSupportedJsonSchema(schema: unknown): void
  validateJsonSchemaValue(schema: unknown, value: unknown, path?: string): string[]
}

const DSH_HOME = process.env.DSH_HOME ?? 'D:\\12412\\dsh-home-recruitment'
const OFFICIAL_TOOLS_PATH = join(DSH_HOME, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js')

let official: OfficialSchemaTools | undefined
try {
  official = (await import(pathToFileURL(OFFICIAL_TOOLS_PATH).href)) as unknown as OfficialSchemaTools
} catch {
  official = undefined
}

/** 官方包缺失时的最小子集校验（只覆盖本测试用到的关键字）。 */
function localValidate(schema: unknown, value: unknown, path = '$'): string[] {
  if (typeof schema !== 'object' || schema === null) return []
  const s = schema as Record<string, unknown>
  const problems: string[] = []
  if (Array.isArray(s.oneOf)) {
    const attempts = s.oneOf.map((branch) => localValidate(branch, value, path))
    if (!attempts.some((issues) => issues.length === 0)) {
      problems.push(`${path}: 不匹配 oneOf 任一分支（${attempts.map((a) => a[0] ?? '?').join(' | ')}）`)
    }
    return problems
  }
  const type = s.type
  if (typeof type === 'string') {
    const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
    if (type === 'integer' ? !Number.isInteger(value) : actual !== type) {
      problems.push(`${path}: 期望 ${type}，实际 ${actual}`)
      return problems
    }
  }
  if (Array.isArray(s.enum) && !s.enum.includes(value)) problems.push(`${path}: 不在 enum 内`)
  if (typeof s.properties === 'object' && s.properties !== null && typeof value === 'object' && value !== null) {
    const props = s.properties as Record<string, unknown>
    const required = Array.isArray(s.required) ? (s.required as string[]) : []
    for (const key of required) {
      if (!(key in (value as Record<string, unknown>))) problems.push(`${path}.${key}: 缺 required 键`)
    }
    if (s.additionalProperties === false) {
      for (const key of Object.keys(value as Record<string, unknown>)) {
        if (!(key in props)) problems.push(`${path}.${key}: additionalProperties=false 不允许该键`)
      }
    }
    for (const [key, child] of Object.entries(props)) {
      const childValue = (value as Record<string, unknown>)[key]
      if (childValue === undefined) continue
      problems.push(...localValidate(child, childValue, `${path}.${key}`))
    }
  }
  return problems
}

function validate(schema: unknown, value: unknown): string[] {
  if (official) return official.validateJsonSchemaValue(schema, value)
  return localValidate(schema, value)
}

/** 与 createApplicationIntakeTool 里 PENDING_REVIEW_SCHEMA 保持一致的探针副本。 */
const PENDING_REVIEW_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    tool: { type: 'string' },
    contract_version: { type: 'string' },
    status: { type: 'string', enum: ['OK'] },
    terminal_state: { type: 'string', enum: ['PENDING_REVIEW'] },
    created: { type: 'boolean' },
    candidate_created: { type: 'boolean' },
    idempotent_replay: { type: 'boolean' },
    review_item_id: { type: 'string' },
    run_id: { type: 'string' },
    job_id: { type: 'string' },
    candidate: { type: 'object' },
    coverage: {
      type: 'object',
      properties: {
        planned: { type: 'number' },
        actual: { type: 'number' },
        ratio: { type: 'number' },
      },
      required: ['planned', 'actual'],
      additionalProperties: false,
    },
    source: {
      type: 'object',
      properties: {
        file_name: { type: 'string' },
        sha256: { type: 'string' },
        pages: { type: 'integer' },
        byte_size: { type: 'integer' },
        completeness: { type: 'string' },
        parse_status: { type: 'string' },
        hard_issue_count: { type: 'integer' },
      },
      required: ['file_name', 'sha256', 'pages', 'byte_size', 'completeness', 'parse_status', 'hard_issue_count'],
      additionalProperties: false,
    },
  },
  required: [
    'tool', 'contract_version', 'status', 'terminal_state', 'created', 'candidate_created',
    'idempotent_replay', 'review_item_id', 'run_id', 'job_id', 'coverage', 'source',
  ],
  additionalProperties: false,
}

const SOURCE = {
  file_name: 'resume.pdf', sha256: 'a'.repeat(64), pages: 1, byte_size: 12345,
  completeness: 'partial', parse_status: 'NEEDS_REVIEW', hard_issue_count: 0,
}

function pendingValue(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tool: 'recruitment_application_intake',
    contract_version: '1.0.0',
    status: 'OK',
    terminal_state: 'PENDING_REVIEW',
    created: false,
    candidate_created: false,
    idempotent_replay: false,
    review_item_id: '11111111-1111-4111-8111-000000000001',
    run_id: '11111111-1111-4111-8111-000000000002',
    job_id: '11111111-1111-4111-8111-000000000003',
    candidate: { name: { value: '张三', page: 1, source: 'vision' } },
    coverage: { planned: 1, actual: 1, ratio: 1 },
    source: SOURCE,
    ...overrides,
  }
}

test('PENDING_REVIEW 返回值（ratio 有值）通过 schema 校验', () => {
  assert.deepEqual(validate(PENDING_REVIEW_SCHEMA, pendingValue()), [])
})

test('PENDING_REVIEW 返回值（ratio 为 null -> 省略该键）通过 schema 校验', () => {
  // ratio 为 null 时投影只留 planned/actual；null 绝不出现在返回值里。
  const value = pendingValue({ coverage: { planned: 0, actual: 0 } })
  assert.deepEqual(validate(PENDING_REVIEW_SCHEMA, value), [])
})

test('candidate 为空时省略该键仍通过校验', () => {
  const { candidate: _omit, ...rest } = pendingValue()
  assert.deepEqual(validate(PENDING_REVIEW_SCHEMA, rest), [])
})

test('多余键 / null ratio 会被 schema 拒绝（反证）', () => {
  const extra = pendingValue({ coverage: { planned: 1, actual: 1, ratio: 1, planned_vision_pages: [1] } })
  assert.notDeepEqual(validate(PENDING_REVIEW_SCHEMA, extra), [])
  const nullRatio = pendingValue({ coverage: { planned: 1, actual: 1, ratio: null } })
  assert.notDeepEqual(validate(PENDING_REVIEW_SCHEMA, nullRatio), [])
})
