/** Issue #165 PR-2：统一模型配置（复用 DSH Agent 默认模型，不再要求另配 RECRUITMENT_VISION_*）。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { resolveModelRoute } from '../../src/tools/model-route.ts'

interface FakeHost {
  get(name: string): unknown
}

function host(options: {
  provider?: string
  model?: string
  providers?: Record<string, unknown>
  credentials?: Record<string, string>
}): FakeHost {
  const provider = options.provider ?? 'trae-local'
  const model = options.model ?? 'cn:DeepSeek-V4.1-Flash-1017-max'
  return {
    get(name: string): unknown {
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider, model }) }
      }
      if (name === 'settings') {
        return {
          describe: () => [{
            ns: 'llm-pi-ai',
            value: { providers: options.providers ?? {
              'trae-local': { baseURL: 'http://localhost:7865/v1', apiKeyEnv: 'TRAE_LOCAL_API_KEY' },
            } },
          }],
        }
      }
      if (name === 'credentials') {
        const store = options.credentials ?? {}
        return { resolve: async (ref: string) => (store[ref] === undefined ? undefined : { value: store[ref] }) }
      }
      return undefined
    },
  }
}

test('不配任何 RECRUITMENT_VISION_* 时，复用 Agent 默认模型解析出路由', async () => {
  const route = await resolveModelRoute(
    host({ credentials: { TRAE_LOCAL_API_KEY: 'sk-from-credentials' } }) as never,
    {},
  )
  assert.ok(route, '必须能解析出路由')
  assert.equal(route?.source, 'agent-default')
  assert.equal(route?.baseURL, 'http://localhost:7865/v1')
  assert.equal(route?.model, 'cn:DeepSeek-V4.1-Flash-1017-max')
  assert.equal(route?.apiKey, 'sk-from-credentials')
})

test('凭据服务没有时回退进程环境变量', async () => {
  const route = await resolveModelRoute(host({}) as never, { TRAE_LOCAL_API_KEY: 'sk-from-env' })
  assert.equal(route?.apiKey, 'sk-from-env')
  assert.equal(route?.source, 'agent-default')
})

test('RECRUITMENT_VISION_* 三项齐全时优先作为可选覆盖', async () => {
  const route = await resolveModelRoute(host({ credentials: { TRAE_LOCAL_API_KEY: 'ignored' } }) as never, {
    RECRUITMENT_VISION_ENDPOINT: 'https://override.example/v1',
    RECRUITMENT_VISION_MODEL: 'override-model',
    RECRUITMENT_VISION_API_KEY: 'override-key',
  })
  assert.equal(route?.source, 'env-override')
  assert.equal(route?.baseURL, 'https://override.example/v1')
  assert.equal(route?.model, 'override-model')
})

test('没有 Agent 默认模型 / provider 缺 baseURL / 缺密钥时返回 null（不猜）', async () => {
  assert.equal(await resolveModelRoute(undefined, {}), null)
  assert.equal(await resolveModelRoute({ get: () => undefined } as never, {}), null)
  // provider 声明缺失
  assert.equal(await resolveModelRoute(host({ providers: {} }) as never, { TRAE_LOCAL_API_KEY: 'k' }), null)
  // 有 provider 但没有密钥
  assert.equal(await resolveModelRoute(host({}) as never, {}), null)
  // baseURL 缺失
  assert.equal(
    await resolveModelRoute(host({ providers: { 'trae-local': { apiKeyEnv: 'TRAE_LOCAL_API_KEY' } } }) as never,
      { TRAE_LOCAL_API_KEY: 'k' }),
    null,
  )
})
