// G-18 组织配置（角色 / 招聘团队 / 流程模板 创建与软停用）全链路 HTTP + PG17 自动化 E2E 回归。
// 覆盖：
//   1. 真实 node:http 挂载 registerActorHttp + registerActionsHttp + registerSettingsHttp；
//   2. 角色 / 团队 / 流程模板 创建 -> GET /recruitment/api/config/org 读回 -> 软停用（is_active=false）
//      -> 独立 PG SQL 验证记录保留不物理删除且 active 视图自动隐藏；
//   3. 统一入口 POST /recruitment/api/action/config 路由分发与阶段追加（add_stage）；
//   4. 未绑定 session（409）与非 HR 面试官（403）fail-closed 拦截且零写库。
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

import { createDemoActorIdentity, type DemoActorIdentity } from '../../src/demo-actor/index.ts'
import { registerActorHttp } from '../../src/http/actor.ts'
import { registerActionsHttp } from '../../src/http/actions.ts'

const CONFIG_ROLE_PATH = '/recruitment/api/action/config/role'
const CONFIG_TEAM_PATH = '/recruitment/api/action/config/team'
const CONFIG_PIPELINE_PATH = '/recruitment/api/action/config/pipeline'
import { registerSettingsHttp, SETTINGS_PATHS } from '../../src/http/settings.ts'
import type { ResolvedDatabaseConfig } from '../../src/db/pool.ts'
import {
  createIsolatedTestDatabase,
  DEMO_DEPARTMENT,
  TENANT,
  testDatabaseConfig,
  type IsolatedTestDatabase,
} from './db.ts'

const ACTOR_104 = '11111111-1111-4111-8111-000000000104' // interviewer_a
const SESSION_HR = 'session-a18e2e00-0000-4000-8000-000000000001'
const SESSION_INT = 'session-a18e2e00-0000-4000-8000-000000000002'
const SESSION_UNBOUND = 'session-a18e2e00-0000-4000-8000-000000000099'

let db: IsolatedTestDatabase
let cfg: ResolvedDatabaseConfig
let identity: DemoActorIdentity
let baseUrl: string
let port: number
let server: Server

async function httpJson(
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  sessionId: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      origin: `http://127.0.0.1:${port}`,
      'x-recruitment-request': '1',
      'x-dsh-session': sessionId,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  })
  const text = await res.text()
  return { status: res.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} }
}

before(async () => {
  db = await createIsolatedTestDatabase('g18_org_e2e')
  cfg = { ...testDatabaseConfig(), database: db.name, tenant_id: TENANT }
  const createdIdentity = createDemoActorIdentity()
  assert.deepEqual([...createdIdentity.issues], [], '缺省 alias 映射不应有配置问题')
  identity = createdIdentity.identity

  const routes = new Map<string, (req: IncomingMessage, res: ServerResponse) => void | Promise<void>>()
  server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
    const handler = routes.get(pathname)
    if (!handler) {
      res.writeHead(404)
      res.end()
      return
    }
    void handler(req, res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
  baseUrl = `http://127.0.0.1:${port}`

  const webServer = {
    host: '127.0.0.1',
    port,
    register(entry: { path: string; handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void> }) {
      routes.set(entry.path, entry.handler)
      return () => { routes.delete(entry.path) }
    },
  }
  const hostCtx = { webServer }

  registerActorHttp(hostCtx, { identity, database: cfg })
  registerActionsHttp(hostCtx, { identity, database: cfg })
  registerSettingsHttp(hostCtx, { identity, database: cfg })

  // 通过真实 identity 注册表绑定 HR 与面试官两个 session
  const bindHr = await httpJson('PUT', '/recruitment/api/actor', SESSION_HR, { alias: 'recruiter' })
  assert.equal(bindHr.status, 200, `绑定 recruiter session 应成功: ${JSON.stringify(bindHr.json)}`)
  const bindInt = await httpJson('PUT', '/recruitment/api/actor', SESSION_INT, { alias: 'interviewer_a' })
  assert.equal(bindInt.status, 200, `绑定 interviewer_a session 应成功: ${JSON.stringify(bindInt.json)}`)
})

after(async () => {
  if (server !== undefined) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  if (db !== undefined) {
    await db.drop()
  }
})

test('G-18 角色 E2E：创建 -> /config/org 读回 -> 软停用（保留审计行且 active 视图隐藏）', async () => {
  const code = 'G18_E2E_ROLE_1'
  const created = await httpJson('POST', CONFIG_ROLE_PATH, SESSION_HR, {
    operation: 'create',
    code,
    name: 'G18 端到端测试角色',
    permission_scopes: ['CONFIG_ADMIN'],
  })
  assert.equal(created.status, 200)
  const output = created.json.result as Record<string, unknown>
  const roleId = String((output.role as Record<string, unknown>).role_id)
  assert.ok(roleId.length > 10)

  const orgAfterCreate = await httpJson('GET', SETTINGS_PATHS.configOrg, SESSION_HR)
  assert.equal(orgAfterCreate.status, 200)
  const rolesAfterCreate = orgAfterCreate.json.roles as Array<{ role_id: string; code: string; record_version: number }>
  const found = rolesAfterCreate.find((r) => r.role_id === roleId)
  assert.ok(found, '新建角色应出现在 GET /recruitment/api/config/org 中')
  assert.equal(found.code, code)

  const deactivated = await httpJson('POST', CONFIG_ROLE_PATH, SESSION_HR, {
    operation: 'update',
    role_id: roleId,
    expected_record_version: found.record_version,
    is_active: false,
  })
  assert.equal(deactivated.status, 200)

  // 独立 PG 读回：行仍在（禁物理删），is_active=false，record_version=2
  const sqlRow = await db.pool.query<{ is_active: boolean; record_version: number }>(
    `select is_active, record_version from recruitment.role where tenant_id = $1::uuid and id = $2::uuid`,
    [TENANT, roleId],
  )
  assert.equal(sqlRow.rows.length, 1)
  assert.equal(sqlRow.rows[0]?.is_active, false)
  assert.equal(sqlRow.rows[0]?.record_version, 2)

  const orgAfterDeactivate = await httpJson('GET', SETTINGS_PATHS.configOrg, SESSION_HR)
  const rolesAfterDeactivate = orgAfterDeactivate.json.roles as Array<{ role_id: string }>
  assert.equal(rolesAfterDeactivate.some((r) => r.role_id === roleId), false, '软停用角色不应再出现在活跃组织视图中')
})

test('G-18 招聘团队 E2E：创建带成员 -> /config/org 读回 -> 软停用（保留审计行）', async () => {
  const code = 'G18_E2E_TEAM_1'
  const created = await httpJson('POST', CONFIG_TEAM_PATH, SESSION_HR, {
    operation: 'create',
    code,
    name: 'G18 端到端测试团队',
    department_id: DEMO_DEPARTMENT,
    member_actor_ids: [ACTOR_104],
    member_team_role: 'INTERVIEWER',
  })
  assert.equal(created.status, 200)
  const output = created.json.result as Record<string, unknown>
  const teamId = String((output.team as Record<string, unknown>).team_id)

  const orgAfterCreate = await httpJson('GET', SETTINGS_PATHS.configOrg, SESSION_HR)
  const teams = orgAfterCreate.json.hiring_teams as Array<{ team_id: string; code: string; record_version: number }>
  const found = teams.find((t) => t.team_id === teamId)
  assert.ok(found, '新建团队应出现在 GET /recruitment/api/config/org 中')

  const deactivated = await httpJson('POST', CONFIG_TEAM_PATH, SESSION_HR, {
    operation: 'update',
    team_id: teamId,
    expected_record_version: found.record_version,
    is_active: false,
  })
  assert.equal(deactivated.status, 200)

  const sqlRow = await db.pool.query<{ is_active: boolean; record_version: number }>(
    `select is_active, record_version from recruitment.hiring_team where tenant_id = $1::uuid and id = $2::uuid`,
    [TENANT, teamId],
  )
  assert.equal(sqlRow.rows.length, 1)
  assert.equal(sqlRow.rows[0]?.is_active, false)
  assert.equal(sqlRow.rows[0]?.record_version, 2)

  const orgAfterDeactivate = await httpJson('GET', SETTINGS_PATHS.configOrg, SESSION_HR)
  const teamsAfter = orgAfterDeactivate.json.hiring_teams as Array<{ team_id: string }>
  assert.equal(teamsAfter.some((t) => t.team_id === teamId), false, '软停用团队不应再出现在活跃组织视图中')
})

test('G-18 流程模板 E2E：创建 -> 追加阶段 S6 -> 软停用（保留审计行）', async () => {
  const code = 'G18_E2E_PIPE_1'
  const created = await httpJson('POST', CONFIG_PIPELINE_PATH, SESSION_HR, {
    operation: 'create',
    code,
    name: 'G18 端到端测试流程',
  })
  assert.equal(created.status, 200)
  const output = created.json.result as Record<string, unknown>
  const pipelineId = String((output.pipeline as Record<string, unknown>).pipeline_template_id)

  const addedStage = await httpJson('POST', CONFIG_PIPELINE_PATH, SESSION_HR, {
    operation: 'add_stage',
    pipeline_template_id: pipelineId,
    expected_record_version: 1,
    stage_code: 'S6',
    sort_order: 1,
  })
  assert.equal(addedStage.status, 200)

  const orgAfterStage = await httpJson('GET', SETTINGS_PATHS.configOrg, SESSION_HR)
  const pipes = orgAfterStage.json.pipeline_templates as Array<{ pipeline_template_id: string; record_version: number; stages: unknown[] }>
  const found = pipes.find((p) => p.pipeline_template_id === pipelineId)
  assert.ok(found, '新建流程模板应出现在 /config/org 中')
  assert.equal(found.record_version, 2)

  const deactivated = await httpJson('POST', CONFIG_PIPELINE_PATH, SESSION_HR, {
    operation: 'update',
    pipeline_template_id: pipelineId,
    expected_record_version: found.record_version,
    is_active: false,
  })
  assert.equal(deactivated.status, 200)

  const sqlRow = await db.pool.query<{ is_active: boolean; record_version: number }>(
    `select is_active, record_version from recruitment.pipeline_template where tenant_id = $1::uuid and id = $2::uuid`,
    [TENANT, pipelineId],
  )
  assert.equal(sqlRow.rows.length, 1)
  assert.equal(sqlRow.rows[0]?.is_active, false)
  assert.equal(sqlRow.rows[0]?.record_version, 3)

  const orgAfterDeactivate = await httpJson('GET', SETTINGS_PATHS.configOrg, SESSION_HR)
  const pipesAfter = orgAfterDeactivate.json.pipeline_templates as Array<{ pipeline_template_id: string }>
  assert.equal(pipesAfter.some((p) => p.pipeline_template_id === pipelineId), false, '软停用流程模板不应再出现在活跃组织视图中')
})

test('G-18 权限与未绑定闸门 fail-closed：未绑定 409、面试官 403 且均零写库', async () => {
  const beforeCount = (await db.pool.query<{ c: string }>(
    `select count(*)::text as c from recruitment.role where tenant_id = $1::uuid`,
    [TENANT],
  )).rows[0]?.c

  const unbound = await httpJson('POST', CONFIG_ROLE_PATH, SESSION_UNBOUND, {
    operation: 'create',
    code: 'G18_UNBOUND_FAIL',
    name: '不应落库',
    permission_scopes: ['CONFIG_ADMIN'],
  })
  assert.equal(unbound.status, 409)

  const forbidden = await httpJson('POST', CONFIG_ROLE_PATH, SESSION_INT, {
    operation: 'create',
    code: 'G18_FORBIDDEN_FAIL',
    name: '面试官无权创建角色',
    permission_scopes: ['CONFIG_ADMIN'],
  })
  assert.equal(forbidden.status, 403)

  const afterCount = (await db.pool.query<{ c: string }>(
    `select count(*)::text as c from recruitment.role where tenant_id = $1::uuid`,
    [TENANT],
  )).rows[0]?.c
  assert.equal(afterCount, beforeCount, '被拦截的请求绝不能写入任何角色行')
})
