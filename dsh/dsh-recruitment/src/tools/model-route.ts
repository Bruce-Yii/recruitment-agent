/**
 * Issue #165 PR-2：统一模型配置。
 *
 * 三层管道（Python `src.pipeline`）需要一个 OpenAI 兼容端点、一个模型 id 和一把密钥。
 * **不另立第二套配置**：默认直接复用 DSH 已经配好的 Agent 默认模型
 * （`agentDefaultModel.currentSelection()` → provider/model），再通过 DSH 的
 * `settings` 与 `credentials` 服务解析该 provider 的 `baseURL` 与凭据。
 *
 * `RECRUITMENT_VISION_*` 仅作**可选覆盖**（老部署/离线调试仍可用），不配也能跑。
 */
import type { Context } from '@deepseek-ai/cordis'

/** 一次管道调用需要的模型路由。 */
export interface ModelRoute {
  /** OpenAI 兼容 base URL（不含 `/chat/completions`）。 */
  readonly baseURL: string
  /** 模型 id（provider 侧原样字符串）。 */
  readonly model: string
  /** 明文密钥；只在内存里传给子进程环境，绝不落盘/打印。 */
  readonly apiKey: string
  /** 路由来源，用于证据与排障（`env-override` / `agent-default`）。 */
  readonly source: 'env-override' | 'agent-default'
}

type EnvMap = Readonly<Record<string, string | undefined>>

interface DefaultModelLike {
  currentSelection(): { provider?: string, model?: string }
}

interface SettingsLike {
  describe(options?: { redactSecrets?: boolean }): readonly {
    ns?: string
    value?: unknown
    base?: unknown
    user?: unknown
  }[]
}

interface CredentialsLike {
  resolve(ref: unknown): Promise<{ value?: string } | undefined>
}

function nonEmpty(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** 从任意配置片段里找 `providers[<provider>]`（settings 的 value/base/user 都可能是这一层）。 */
function providerEntryOf(fragment: unknown, provider: string): Record<string, unknown> | null {
  if (typeof fragment !== 'object' || fragment === null) return null
  const providers = (fragment as Record<string, unknown>).providers
  if (typeof providers !== 'object' || providers === null) return null
  const entry = (providers as Record<string, unknown>)[provider]
  return typeof entry === 'object' && entry !== null ? entry as Record<string, unknown> : null
}

/** 遍历所有 settings 命名空间，找第一个声明了该 provider 的条目。 */
function findProviderProfile(
  settings: SettingsLike | undefined,
  provider: string,
): Record<string, unknown> | null {
  if (settings === undefined || typeof settings.describe !== 'function') return null
  let descriptors: ReturnType<SettingsLike['describe']>
  try {
    descriptors = settings.describe({ redactSecrets: true })
  } catch {
    return null
  }
  for (const descriptor of descriptors) {
    for (const fragment of [descriptor.user, descriptor.value, descriptor.base]) {
      const entry = providerEntryOf(fragment, provider)
      if (entry !== null) return entry
    }
  }
  return null
}

/** 解析一把密钥：先 DSH 凭据服务（支持 .credentials.yaml），再回退进程环境。 */
async function resolveApiKey(
  credentials: CredentialsLike | undefined,
  refName: string,
  env: EnvMap,
): Promise<string | null> {
  if (credentials !== undefined && typeof credentials.resolve === 'function') {
    try {
      const resolved = await credentials.resolve(refName)
      const value = nonEmpty(resolved?.value)
      if (value !== null) return value
    } catch {
      // 凭据服务不可用/未配置 -> 回退环境变量
    }
  }
  return nonEmpty(env[refName])
}

/**
 * 解析本次管道调用要用的模型路由。
 *
 * 优先级：
 *   1. `RECRUITMENT_VISION_ENDPOINT/API_KEY/MODEL` 三项齐全（可选覆盖，保持老行为）；
 *   2. DSH Agent 默认模型 + 该 provider 在 settings 里声明的 `baseURL`/`apiKeyEnv`。
 *
 * @param ctx - 插件上下文（可用服务：agentDefaultModel / settings / credentials）。
 * @param env - 环境变量表（测试可注入）。
 * @returns 路由；任一层拿不到必要信息就返回 null（调用方回退旧路径，绝不半途猜）。
 */
export async function resolveModelRoute(
  ctx: Context | undefined,
  env: EnvMap = process.env,
): Promise<ModelRoute | null> {
  const overrideEndpoint = nonEmpty(env.RECRUITMENT_VISION_ENDPOINT)
  const overrideKey = nonEmpty(env.RECRUITMENT_VISION_API_KEY)
  const overrideModel = nonEmpty(env.RECRUITMENT_VISION_MODEL)
  if (overrideEndpoint !== null && overrideKey !== null && overrideModel !== null) {
    return { baseURL: overrideEndpoint, model: overrideModel, apiKey: overrideKey, source: 'env-override' }
  }

  const host = ctx as unknown as { get?: (name: string) => unknown } | undefined
  if (host === undefined || typeof host.get !== 'function') return null

  const defaultModel = host.get('agentDefaultModel') as DefaultModelLike | undefined
  if (defaultModel === undefined || typeof defaultModel.currentSelection !== 'function') return null
  let selection: { provider?: string, model?: string }
  try {
    selection = defaultModel.currentSelection()
  } catch {
    return null
  }
  const provider = nonEmpty(selection.provider)
  const model = nonEmpty(selection.model)
  if (provider === null || model === null) return null

  const settings = host.get('settings') as SettingsLike | undefined
  const profile = findProviderProfile(settings, provider)
  if (profile === null) return null

  const baseURL = nonEmpty(profile.baseURL)
  const apiKeyEnv = nonEmpty(profile.apiKeyEnv)
  if (baseURL === null || apiKeyEnv === null) return null

  const credentials = host.get('credentials') as CredentialsLike | undefined
  const apiKey = await resolveApiKey(credentials, apiKeyEnv, env)
  if (apiKey === null) return null

  return { baseURL, model, apiKey, source: 'agent-default' }
}
