// `recruitment_job_draft` 的**冻结接口单测**（不连库、不调模型）。
//
// 守什么（独立验收项，逐条可机检）：
//   1. 模板库 ≥5 个岗位族（覆盖 后端/前端/数据/产品/测试/运维），每族含职责/成功画像/
//      必备/加分/轮次+focus/评分表字段/rubric 维度，且模板维度单独就能通过 `validateDimensions`；
//   2. 一句人话需求 → 草案 JSON 完整（每个条目都有 reason + source），`missing_items` 用问题
//      文本问回未给的企业事实（部门/人数/级别/地点/薪酬/优先级/招聘原因…），**不编造具体值**；
//   3. 生成的 criteria 通过 `validateDimensions`、Σweight=1、至少 1 条 MUST_HAVE/DISQUALIFIER，
//      机械化字段只用 §6.3 白名单，判断型**没有** field/operator/value 键（不写 null）；
//   4. 同输入两次输出 JSON 逐字节一致（deterministic）；
//   5. 空白/超长 request_text、未知参数、tenant_id/actor_id、无法识别的岗位族一律 fail-closed；
//   6. 工具 parameters/output.schema 只用 DSH 支持的 schema 子集，happy 输出值无 null 且过值校验；
//      官方 `dsh-tools` 能加载时再用官方校验器验一遍（加载不到则用本地同子集检查器，不静默 skip）。
//
// 为什么不用静态 import 官方校验器：本包解析不到 `@deepseek-ai/dsh-tools`
// （CONTRACT.md §0 的实测 ERR_MODULE_NOT_FOUND），只能按 `$DSH_HOME` 路径动态加载，
// 与 `test/unit/job-create.test.ts` 的既有做法一致。
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  CRITERION_KIND_VALUES,
  DRAFT_SOURCE_VALUES,
  JOB_DRAFT_CONTRACT_VERSION,
  JobDraftError,
  buildJobDraft,
  confirmationBlock,
  parseJobDraftInput,
  toJobCreateArgs,
  toJobDescriptionMarkdown,
  toJobRequirementsMarkdown,
  toRubricDimensions,
  type JobDraft,
} from '../../src/domain/job-draft.ts'
import { validateDimensions } from '../../src/tools/screening-evaluate.ts'
import { digestOf } from '../../src/tools/contract.ts'
import { JOB_DRAFT_TOOL, createJobDraftTool } from '../../src/tools/job-draft.ts'

/** 官方校验器的最小接口（`dsh-tools/lib/index.js` 的导出）。 */
interface OfficialSchemaTools {
  assertSupportedJsonSchema(schema: unknown): void
  validateJsonSchemaValue(schema: unknown, value: unknown, path?: string): string[]
}

/** DSH 安装位置：优先 `$DSH_HOME`（与 job-create.test.ts / harness.manual.mjs 一致）。 */
const ISOLATED_HOME = process.env.DSH_HOME ?? 'D:\\12412\\dsh-home'
const OFFICIAL_TOOLS_PATH = join(ISOLATED_HOME, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js')

let official: OfficialSchemaTools | undefined
try {
  official = (await import(pathToFileURL(OFFICIAL_TOOLS_PATH).href)) as unknown as OfficialSchemaTools
} catch {
  official = undefined
  console.warn(`[job-draft.test] 官方 dsh-tools 未加载（${OFFICIAL_TOOLS_PATH}），改用本地同子集检查器`)
}

/** DSH 支持的约束关键字（`json-schema.js` 的 CONTRACT + annotations）。 */
const SUPPORTED_SCHEMA_KEYS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  'description', 'title', 'default', 'examples',
])

/** 本工具用到的 JSON Schema 基础类型（**故意不含 null**：可缺省键必须省略键，不写 null）。 */
const SCHEMA_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean'])

/** 本插件会把来源写成这 6 个枚举值。 */
const SOURCE_SET: ReadonlySet<string> = new Set(DRAFT_SOURCE_VALUES)

/** §6.3 白名单字段（机械化判定只允许这些）。 */
const WHITELIST_FIELDS: ReadonlySet<string> = new Set([
  'timeline.covered_months_closed',
  'timeline.work_entry_count',
  'timeline.education_entry_count',
  'work_experience',
  'education',
])

/** 与工具契约一致的 job_create 入参键集（toJobCreateArgs 只许产出这些键）。 */
const JOB_CREATE_ARG_KEYS: ReadonlySet<string> = new Set([
  'title', 'code', 'department_id', 'department_name', 'description_md', 'requirements_md', 'status', 'criteria',
])

const SAMPLE_REQUEST = '我们要招一名后端工程师，做支付系统，最好有大厂经验'
const DEMO_DEPARTMENT = '11111111-1111-4111-8111-000000000010'

/**
 * 模型起草的等价草案（A 方案：内容由模型给，工具只校验）。
 * 测试用它验证铁门，而不是验证"工具会不会编内容"——那件事已经不存在了。
 */
const PROPOSAL = {
  title: '后端工程师（支付系统）',
  responsibilities: ['负责支付系统核心链路的设计、开发与上线', '保障支付服务稳定性与资损防控'],
  success_profile: ['能独立负责支付域关键模块'],
  must_have: ['有后端服务开发经验'],
  nice_to_have: ['有大厂支付经验'],
  rounds: [{ name: '一面（技术）', focus: ['支付链路设计'] }],
  criteria: [
    { key: 'payment_domain', label: '有支付系统开发经验', kind: 'MUST_HAVE', weight: 0.6,
      question: '候选人是否做过支付系统？' },
    { key: 'backend_depth', label: '后端技术深度', kind: 'MUST_HAVE', weight: 0.4,
      question: '候选人的后端技术深度如何？' },
  ],
  level: 'P6',
  location: '上海',
} as const

/** 从契约错误里取回 JSON 体（消息形态 `<CODE>: <compact-json>`）。 */
function errorBody(error: unknown): Record<string, unknown> {
  const message = error instanceof Error ? error.message : String(error)
  const index = message.indexOf(': ')
  const json = index >= 0 ? message.slice(index + 2) : message
  return JSON.parse(json) as Record<string, unknown>
}

/**
 * 深扫 schema：返回所有违规（子集外关键字 / type 数组 / type:'null' / required 不在 properties）。
 * @param schema - 待检查的原始 JSON Schema 节点。
 * @param path - 诊断路径。
 */
function schemaViolations(schema: unknown, path = 'schema'): string[] {
  const out: string[] = []
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    return [`${path} 不是对象`]
  }
  const node = schema as Record<string, unknown>
  for (const key of Object.keys(node)) {
    if (!SUPPORTED_SCHEMA_KEYS.has(key)) out.push(`${path}.${key} 不是受支持的关键字`)
  }
  const hasOneOf = Object.hasOwn(node, 'oneOf')
  const type = node.type
  if (Array.isArray(type)) out.push(`${path}.type 是数组（DSH 不支持 type 数组）`)
  else if (typeof type === 'string') {
    if (!SCHEMA_TYPES.has(type)) out.push(`${path}.type=${type} 不是本工具使用的类型（含 type:'null'？必须用省略键）`)
  } else if (!hasOneOf) {
    out.push(`${path}.type 缺失`)
  }
  if (hasOneOf) {
    const oneOf = node.oneOf
    if (!Array.isArray(oneOf) || oneOf.length < 2) out.push(`${path}.oneOf 必须是至少 2 个分支的数组`)
    else oneOf.forEach((branch, index) => out.push(...schemaViolations(branch, `${path}.oneOf[${index}]`)))
  }
  const properties = node.properties as Record<string, unknown> | undefined
  const required = node.required as string[] | undefined
  if (required !== undefined) {
    for (const key of required) {
      if (properties === undefined || !Object.hasOwn(properties, key)) {
        out.push(`${path}.required 里有未声明的键 ${key}`)
      }
    }
  }
  if (properties !== undefined) {
    for (const [key, child] of Object.entries(properties)) out.push(...schemaViolations(child, `${path}.${key}`))
  }
  if (node.items !== undefined) out.push(...schemaViolations(node.items, `${path}.items`))
  return out
}

/**
 * 深扫值：类型 / enum / required / additionalProperties:false / items / oneOf。
 * @param schema - schema 节点。
 * @param value - 待校验的值。
 * @param path - 诊断路径。
 */
function valueViolations(schema: unknown, value: unknown, path = 'value'): string[] {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) return [`${path} schema 不是对象`]
  const node = schema as Record<string, unknown>
  if (Array.isArray(node.oneOf)) {
    const results = (node.oneOf as unknown[]).map((branch) => valueViolations(branch, value, path))
    const passing = results.filter((violations) => violations.length === 0).length
    if (passing === 1) return []
    if (passing > 1) return [`${path} 同时匹配 ${passing} 个 oneOf 分支`]
    return results.flat().slice(0, 2)
  }
  const type = node.type as string | undefined
  const typeOk = (): boolean => {
    switch (type) {
      case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value)
      case 'array': return Array.isArray(value)
      case 'string': return typeof value === 'string'
      case 'integer': return typeof value === 'number' && Number.isInteger(value)
      case 'number': return typeof value === 'number' && Number.isFinite(value)
      case 'boolean': return typeof value === 'boolean'
      default: return true
    }
  }
  const out: string[] = []
  if (!typeOk()) return [`${path} 类型不符（期望 ${type}）`]
  if (Array.isArray(node.enum) && !(node.enum as unknown[]).includes(value)) {
    out.push(`${path} 不在 enum 里：${JSON.stringify(value)}`)
  }
  if (type === 'array' && node.items !== undefined) {
    ;(value as unknown[]).forEach((item, index) => out.push(...valueViolations(node.items, item, `${path}[${index}]`)))
  }
  if (type === 'object') {
    const record = value as Record<string, unknown>
    const properties = (node.properties ?? {}) as Record<string, unknown>
    for (const key of (node.required ?? []) as string[]) {
      if (!Object.hasOwn(record, key)) out.push(`${path}.${key} 缺失（required）`)
    }
    if (node.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!Object.hasOwn(properties, key)) out.push(`${path}.${key} 是未声明的键`)
      }
    }
    for (const [key, child] of Object.entries(record)) {
      if (Object.hasOwn(properties, key)) out.push(...valueViolations(properties[key], child, `${path}.${key}`))
    }
  }
  return out
}

/** 深扫值：返回所有为 null 的路径（输出里不允许 null——缺省一律省略键）。 */
function nullPaths(value: unknown, path = 'value'): string[] {
  if (value === null) return [path]
  if (Array.isArray(value)) return value.flatMap((item, index) => nullPaths(item, `${path}[${index}]`))
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => nullPaths(child, `${path}.${key}`))
  }
  return []
}

/** 把模板维度剥成 criterion 对象（用于验证"模板维度本身就能过 R-VAL"）。 */
function criterionFromTemplate(dimension: TemplateCriterion): Record<string, unknown> {
  const base: Record<string, unknown> = {
    key: dimension.key,
    label: dimension.label,
    kind: dimension.kind,
    weight: dimension.weight,
    notes: dimension.notes,
  }
  if (dimension.field !== undefined) {
    base.field = dimension.field
    base.operator = dimension.operator
    base.value = dimension.value
  } else {
    base.question = dimension.question
  }
  return base
}

/**
 * 断言一份 criteria 满足 §6.2/§6.3/§6.5 的全部硬约束（独立于实现的机器检查）。
 * @param criteria - 待检查的 criterion 数组。
 */
function assertCriteriaValid(criteria: readonly Record<string, unknown>[]): void {
  assert.deepEqual(validateDimensions(criteria), [], '必须通过 validateDimensions（R-VAL-1..13）')
  assert.ok(criteria.length >= 1 && criteria.length <= 50, 'criteria 长度 1..50')
  const sum = criteria.reduce((total, criterion) => total + (criterion.weight as number), 0)
  assert.ok(Math.abs(sum - 1) <= 1e-6, `Σweight 必须为 1（实际 ${sum}）`)
  let deciding = 0
  for (const criterion of criteria) {
    assert.ok(CRITERION_KIND_VALUES.includes(criterion.kind as (typeof CRITERION_KIND_VALUES)[number]))
    if (criterion.kind !== 'NICE_TO_HAVE') deciding += 1
    if (Object.hasOwn(criterion, 'field')) {
      assert.equal(typeof criterion.field, 'string')
      assert.ok(WHITELIST_FIELDS.has(criterion.field as string), `机械字段必须在 §6.3 白名单：${String(criterion.field)}`)
      assert.equal(Object.hasOwn(criterion, 'question'), false, '机械型不得有 question 键')
      assert.ok(['EXISTS', 'GTE', 'LTE'].includes(criterion.operator as string))
      if (criterion.operator === 'EXISTS') assert.equal(criterion.value, true, 'EXISTS 的 value 必须为 true')
      else assert.ok(Number.isInteger(criterion.value), 'GTE/LTE 的 value 必须是整数')
    } else {
      assert.equal(Object.hasOwn(criterion, 'operator'), false, '判断型不得有 operator 键')
      assert.equal(Object.hasOwn(criterion, 'value'), false, '判断型不得有 value 键')
      assert.equal(typeof criterion.question, 'string')
      assert.ok((criterion.question as string).trim().length >= 1, '判断型必须有 question')
    }
  }
  assert.ok(deciding >= 1, '至少 1 条 MUST_HAVE 或 DISQUALIFIER（R-VAL-13）')
  assert.equal(JSON.stringify(criteria).includes('null'), false, 'criteria 里不允许 null 占位')
}

/** 断言草案的每个条目都带 reason + source（覆盖职责/画像/必备/加分/轮次/评分字段/维度理由）。 */
function assertSourced(draft: JobDraft): void {
  const textItems = [
    ...draft.job.responsibilities,
    ...draft.job.success_profile,
    ...draft.job.must_have,
    ...draft.job.nice_to_have,
  ]
  assert.ok(textItems.length > 0)
  for (const item of textItems) {
    assert.ok(item.text.trim().length > 0)
    assert.ok(item.reason.trim().length > 0, `「${item.text}」必须有 reason`)
    assert.ok(SOURCE_SET.has(item.source), `未知来源：${item.source}`)
  }
  for (const round of draft.job.rounds) {
    assert.ok(round.name.trim().length > 0)
    assert.ok(round.focus.length > 0)
    assert.ok(round.reason.trim().length > 0)
    assert.ok(SOURCE_SET.has(round.source))
  }
  for (const field of draft.rubric_draft.scorecard_fields) {
    assert.ok(field.reason.trim().length > 0)
    assert.ok(SOURCE_SET.has(field.source))
  }
  for (const rationale of draft.rubric_draft.rationale) {
    assert.ok(rationale.reason.trim().length > 0)
    assert.ok(SOURCE_SET.has(rationale.source))
  }
}


// ---------------------------------------------------------------------------
//  ① 工具不再内置模板库 / 正则抽取（D-217 事故 A 治本）
// ---------------------------------------------------------------------------

test('① 无 proposal 时只返回缺失清单，不编造任何岗位内容（模板库与正则已删除）', () => {
  const draft = buildJobDraft(parseJobDraftInput({ request_text: SAMPLE_REQUEST }))
  assert.equal(draft.drafted_by_model, false)
  assert.equal(draft.job.title, '', '未起草时不得自己编标题')
  assert.deepEqual(draft.job.responsibilities, [], '未起草时不得编职责')
  assert.deepEqual(draft.rubric_draft.criteria, [], '未起草时不得编维度')
  assert.ok(draft.missing_items.length >= 2, '缺失清单必须问回企业事实')
  assert.ok(draft.warnings.some((warning) => warning.code === 'PROPOSAL_REQUIRED'))
  // 关键反证：2027 届校招需求不会被塞进"3 年以上经验"（旧正则/模板的根因）
  const text = JSON.stringify(draft)
  assert.equal(text.includes('covered_months'), false, '不得出现任何自动派生的年限门槛')
})

// ---------------------------------------------------------------------------
//  ② 模型草案 → 铁门校验
// ---------------------------------------------------------------------------

test('② 模型草案通过铁门：criteria 过 R-VAL、Σweight=1、机械字段白名单、可直接喂 job_create', () => {
  const draft = buildJobDraft(parseJobDraftInput({ request_text: SAMPLE_REQUEST, proposal: PROPOSAL }))
  assert.equal(draft.drafted_by_model, true)
  assert.equal(draft.job.title, PROPOSAL.title)
  assert.equal(draft.job.title_source, 'MODEL_DRAFT')
  assert.ok(draft.job.responsibilities.length > 0)
  assertSourced(draft)
  assert.deepEqual(validateDimensions(draft.rubric_draft.criteria), [])
  assert.ok(Math.abs(draft.rubric_draft.weight_sum - 1) <= 1e-6, 'Σweight 必须为 1')
  assert.deepEqual(draft.rubric_draft.hard_gates.must_have_keys, ['payment_domain', 'backend_depth'])

  const args = toJobCreateArgs(draft)
  assert.equal(args.status, 'DRAFT')
  assert.deepEqual(Object.keys(args).filter((key) => !JOB_CREATE_ARG_KEYS.has(key)), [])
  assert.deepEqual(validateDimensions(args.criteria), [])
  assert.equal(JSON.stringify(args.criteria).includes('null'), false)
  assert.equal(args.title, PROPOSAL.title)
})

test('③ 未给的企业事实进 missing_items（不编造），给了的照用', () => {
  const draft = buildJobDraft(parseJobDraftInput({ request_text: SAMPLE_REQUEST, proposal: PROPOSAL }))
  const fields = draft.missing_items.map((item) => item.field)
  assert.ok(fields.includes('department'), '部门未给 → 必须问回')
  assert.ok(fields.includes('headcount'), '人数未给 → 必须问回')
  assert.ok(fields.includes('salary'), '薪酬未给 → 必须问回')
  assert.equal(fields.includes('level'), false, '职级给了 → 不应再问')
  assert.equal(fields.includes('location'), false, '地点给了 → 不应再问')
  for (const item of draft.missing_items) {
    assert.equal(item.source, 'MISSING')
    assert.ok(item.question.trim().length > 0, '缺失项必须带可直接问的问题')
  }
})

// ---------------------------------------------------------------------------
//  ④ Rubric 铁门反证（L5）
// ---------------------------------------------------------------------------

test('④ 反证：权重可归一、受保护属性/机械字段越界/空维度一律 fail-closed', () => {
  // 权重不必正好等于 1：铁门负责归一（模型不该被权重算术卡住）。
  const rescaled = buildJobDraft(parseJobDraftInput({
    request_text: SAMPLE_REQUEST,
    proposal: { ...PROPOSAL, criteria: [
      { key: 'alpha_skill', label: 'A', kind: 'MUST_HAVE', weight: 3, question: 'A?' },
      { key: 'beta_skill', label: 'B', kind: 'MUST_HAVE', weight: 1, question: 'B?' },
    ] },
  }))
  assert.equal(rescaled.rubric_draft.criteria[0]?.weight, 0.75)
  assert.equal(rescaled.rubric_draft.criteria[1]?.weight, 0.25)

  // 空维度：至少 1 条 MUST_HAVE/DISQUALIFIER（R-VAL-13）。
  assert.throws(
    () => buildJobDraft(parseJobDraftInput({
      request_text: SAMPLE_REQUEST,
      proposal: { ...PROPOSAL, criteria: [] },
    })),
    (error: unknown) => {
      assert.ok(error instanceof JobDraftError)
      assert.equal(error.reason_code, 'CRITERIA_INVALID')
      return true
    },
  )

  // 受保护属性进标准：必须被 R-VAL 拦住。
  assert.throws(
    () => buildJobDraft(parseJobDraftInput({
      request_text: SAMPLE_REQUEST,
      proposal: { ...PROPOSAL, criteria: [
        { key: 'name_field', label: '姓名', kind: 'MUST_HAVE', weight: 1,
          field: 'name', operator: 'EXISTS', value: true },
      ] },
    })),
    (error: unknown) => {
      assert.ok(error instanceof JobDraftError)
      assert.equal(error.reason_code, 'CRITERIA_INVALID')
      const detail = error.detail as Record<string, unknown>
      const violations = detail.violations as { reason_code?: string }[]
      assert.ok(violations.some((v) => v.reason_code === 'PROTECTED_ATTRIBUTE_IN_CRITERIA'))
      return true
    },
  )

  // 机械判定用白名单外的字段：必须被拦住。
  assert.throws(
    () => buildJobDraft(parseJobDraftInput({
      request_text: SAMPLE_REQUEST,
      proposal: { ...PROPOSAL, criteria: [
        { key: 'school', label: '学校层次', kind: 'MUST_HAVE', weight: 1,
          field: 'education.school_tier', operator: 'GTE', value: 1 },
      ] },
    })),
    (error: unknown) => {
      assert.ok(error instanceof JobDraftError)
      assert.equal(error.reason_code, 'CRITERIA_INVALID')
      return true
    },
  )
})

// ---------------------------------------------------------------------------
//  ⑤ 输入校验（domain 层）
// ---------------------------------------------------------------------------

test('⑤ 拒绝：空白/超长 request_text、未知键、未知 proposal 键', () => {
  assert.throws(() => parseJobDraftInput({ request_text: '   ' }),
    (error: unknown) => (error as JobDraftError).reason_code === 'REQUEST_TEXT_EMPTY')
  assert.throws(() => parseJobDraftInput({ request_text: 'x'.repeat(2001) }),
    (error: unknown) => (error as JobDraftError).reason_code === 'REQUEST_TEXT_TOO_LONG')
  assert.throws(() => parseJobDraftInput({ request_text: 'ok', tenant_id: 'x' }),
    (error: unknown) => (error as JobDraftError).reason_code === 'UNKNOWN_KEY')
  assert.throws(
    () => parseJobDraftInput({ request_text: 'ok', proposal: { ...PROPOSAL, bogus: 1 } }),
    (error: unknown) => (error as JobDraftError).reason_code === 'UNKNOWN_KEY',
  )
})

// ---------------------------------------------------------------------------
//  ⑥ 确定性 / 零写入 / 闸门
// ---------------------------------------------------------------------------

test('⑥ deterministic：同输入两次输出逐字节一致；confirmation 恒为 PENDING_HUMAN_CONFIRMATION', () => {
  const input = { request_text: SAMPLE_REQUEST, proposal: PROPOSAL }
  const a = buildJobDraft(parseJobDraftInput(input))
  const b = buildJobDraft(parseJobDraftInput(input))
  assert.equal(JSON.stringify(a), JSON.stringify(b))
  assert.equal(a.read_only, true)
  assert.equal(a.zero_write, true)
  assert.deepEqual(a.confirmation, confirmationBlock())
  assert.equal(a.confirmation.status, 'PENDING_HUMAN_CONFIRMATION')
})

// ---------------------------------------------------------------------------
//  ⑦ 历史参考
// ---------------------------------------------------------------------------

test('⑦ 历史岗位/Rubric 只作参考（HISTORY），不静默合并进草案维度', () => {
  const draft = buildJobDraft(parseJobDraftInput({
    request_text: SAMPLE_REQUEST,
    proposal: PROPOSAL,
    historical_jobs: [{ title: '后端工程师（支付）', code: 'BE-001' }],
    historical_rubrics: [{ version_no: 1, dimensions: [{ key: 'backend_skill', label: '后端能力' }] }],
  }))
  assert.ok(draft.history !== undefined)
  assert.equal(draft.history.matched_jobs[0]?.source, 'HISTORY')
  assert.equal(draft.history.reference_rubrics[0]?.source, 'HISTORY')
  const keys = draft.rubric_draft.criteria.map((criterion) => String(criterion.key))
  assert.equal(keys.includes('backend_skill'), false, '历史维度不得静默并进草案')
})

// ---------------------------------------------------------------------------
//  ⑧ markdown 渲染
// ---------------------------------------------------------------------------

test('⑧ JD / 任职要求 markdown 带来源标注与确认闸门，且不含 null', () => {
  const draft = buildJobDraft(parseJobDraftInput({ request_text: SAMPLE_REQUEST, proposal: PROPOSAL }))
  const jd = toJobDescriptionMarkdown(draft)
  const req = toJobRequirementsMarkdown(draft)
  for (const text of [jd, req]) {
    assert.ok(text.includes('待人类确认'))
    assert.equal(text.includes('null'), false)
    assert.ok(text.length > 0)
  }
  assert.ok(jd.includes('recruitment_job_create'))
  assert.ok(jd.includes('recruitment_job_rubric_approve'))
  assert.ok(jd.includes('部门归属'))
})

// ---------------------------------------------------------------------------
//  ⑨ 工具定义与输出契约
// ---------------------------------------------------------------------------

test('⑨ 工具定义：parameters 封闭根、无 template_id、output.schema 只用 DSH 子集', () => {
  const tool = createJobDraftTool()
  assert.equal(tool.name, JOB_DRAFT_TOOL)
  assert.ok(tool.description.length > 0)
  const parameters = tool.parameters as Record<string, unknown>
  assert.equal(parameters.type, 'object')
  assert.equal(parameters.additionalProperties, false)
  assert.deepEqual(parameters.required, ['request_text'])
  assert.deepEqual(schemaViolations(parameters), [])
  const props = parameters.properties as Record<string, unknown>
  assert.equal(Object.hasOwn(props, 'template_id'), false, 'A 方案后不得再有 template_id')
  assert.ok(Object.hasOwn(props, 'proposal'), '必须接受模型草案')
  assert.deepEqual(schemaViolations(tool.output.schema), [])
  assert.equal(tool.isConcurrencySafe?.({}), true)
  if (official !== undefined) {
    official.assertSupportedJsonSchema(parameters)
    official.assertSupportedJsonSchema(tool.output.schema)
  }
})

test('⑨b 工具 happy 输出：无 null、过 output schema 值校验、带 tool/contract_version/确认闸门', async () => {
  const tool = createJobDraftTool()
  const value = await tool.execute({
    request_text: SAMPLE_REQUEST,
    proposal: PROPOSAL,
  }, {}) as Record<string, unknown>
  assert.equal(value.tool, JOB_DRAFT_TOOL)
  assert.equal(value.contract_version, JOB_DRAFT_CONTRACT_VERSION)
  assert.equal(value.read_only, true)
  assert.equal(value.zero_write, true)
  assert.equal(value.status, 'OK')
  assert.equal(value.drafted_by_model, true)
  assert.deepEqual(nullPaths(value), [], '输出值里不允许 null（缺省一律省略键）')
  assert.deepEqual(valueViolations(tool.output.schema, value), [])
  if (official !== undefined) {
    assert.deepEqual(official.validateJsonSchemaValue(tool.output.schema, value), [])
  }
  assert.equal((value.confirmation as Record<string, unknown>).status, 'PENDING_HUMAN_CONFIRMATION')

  // 无 proposal 的调用也必须过 schema（返回缺失清单）
  const bare = await tool.execute({ request_text: SAMPLE_REQUEST }, {}) as Record<string, unknown>
  assert.deepEqual(nullPaths(bare), [])
  assert.deepEqual(valueViolations(tool.output.schema, bare), [])
  if (official !== undefined) {
    assert.deepEqual(official.validateJsonSchemaValue(tool.output.schema, bare), [])
  }
})

test('⑨c render：包含确认闸门与缺失项问题', async () => {
  const tool = createJobDraftTool()
  const value = await tool.execute({ request_text: SAMPLE_REQUEST }, {})
  const blocks = tool.output.render({ request_text: SAMPLE_REQUEST }, value)
  assert.ok(blocks.length >= 1)
  const text = blocks.map((block) => block.text).join('\n')
  assert.ok(text.includes('PENDING_HUMAN_CONFIRMATION'))
  assert.ok(text.includes('确认/修改必须由人完成'))
  assert.ok(text.includes('待人类确认'))
  assert.ok(text.includes('recruitment_job_create'))
  assert.ok(text.includes('recruitment_job_rubric_approve'))
  assert.ok(text.includes('这个岗位属于哪个部门'), '缺失项问题必须出现在渲染里')
})
