// 视觉兜底执行器（Issue #165 PR-B）：把「渲染 → 真实 VLM 读图 → 机械校验 → 合并」
// 走完，并返回一个可被 RecoveryCapabilities.visionRead 采用的 DocumentContent。
//
// 边界：
//   * 模型端点由环境变量配置（RECRUITMENT_VISION_ENDPOINT / _API_KEY / _MODEL）；
//     未配置或调用失败时 fail-closed：返回 available=false，**绝不**伪造内容。
//   * 真正的合并/校验在 converter/fallback（Python）里，本文件只做桥调用 + 契约映射，
//     一行校验规则都不复制（D-81 的边界在新裁决下保持不变）。
//   * 合并产物里 model_read 块的 provenance 由 Python 侧写成 model_read；映射器
//     原样保留，不会冒充 native_text。
import { mapConverterToDocumentContent } from '../document/contracts/map-converter.ts'
import type { DocumentContent } from '../document/contracts/index.ts'
import { runFallbackBridge } from './fallback-bridge.ts'
import type { ResolvedConverterConfig } from './converter.ts'

/** 视觉兜底结果（可用性显式表达，调用方只能采用 document 非空的结果）。 */
export interface VisionRecoveryResult {
  readonly available: boolean
  readonly document: DocumentContent | null
  /** 失败时的稳定原因（`model_unavailable` / 桥错误等），成功时为空串。 */
  readonly reason: string
  /** Python 侧的执行摘要（status/recovered_pages/rejected/unavailable/elapsed_ms）。 */
  readonly report: Readonly<Record<string, unknown>>
  /** 原始 converter-like 合并结果（供 intake 合并 fields/blocks 用；不对外输出）。 */
  readonly rawDocument: Readonly<Record<string, unknown>> | null
}

/** 视觉端点是否已配置（只读环境变量，不发起调用）。 */
export function isVisionConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    env.RECRUITMENT_VISION_ENDPOINT?.trim()
    && env.RECRUITMENT_VISION_API_KEY?.trim()
    && env.RECRUITMENT_VISION_MODEL?.trim(),
  )
}

/**
 * 对给定页执行一次真实视觉兜底。
 * @param cfg - converter 配置（python/converter 目录）。
 * @param filePath - 原件绝对路径（allowed_roots 已在上层校验）。
 * @param pages - 1-based 页号；调用方应只传计划里的真实页号。
 * @param signal - 中止信号；桥子进程会随它退出。
 * @returns 可用时返回映射后的 DocumentContent；不可用时 available=false。
 */
export async function recoverWithVision(
  cfg: ResolvedConverterConfig,
  filePath: string,
  pages: readonly number[],
  signal?: AbortSignal,
): Promise<VisionRecoveryResult> {
  const uniquePages = [...new Set(pages)].filter((page) => Number.isInteger(page) && page >= 1).sort((a, b) => a - b)
  if (uniquePages.length === 0) {
    return { available: false, document: null, reason: 'no_pages', report: {}, rawDocument: null }
  }
  if (!isVisionConfigured()) {
    return { available: false, document: null, reason: 'model_unavailable', report: { code: 'model_unavailable' }, rawDocument: null }
  }
  let response: Record<string, unknown>
  try {
    response = await runFallbackBridge(
      cfg,
      { op: 'fallback', pdf: filePath, pages: uniquePages, dpi: 140 },
      signal,
    )
  } catch (error) {
    return { available: false, document: null, reason: 'model_unavailable', report: { message: String(error) }, rawDocument: null }
  }
  if (response.ok !== true) {
    const code = typeof response.code === 'string' ? response.code : 'model_unavailable'
    return { available: false, document: null, reason: code, report: response, rawDocument: null }
  }
  const rawDocument = response.document
  if (typeof rawDocument !== 'object' || rawDocument === null || Array.isArray(rawDocument)) {
    return { available: false, document: null, reason: 'model_unavailable', report: response, rawDocument: null }
  }
  const mapped = mapConverterToDocumentContent(
    rawDocument as Parameters<typeof mapConverterToDocumentContent>[0],
    { media_type: 'application/pdf' },
  )
  // merge 故意不改原生 `text`；但 DocumentContent 的字符保真要求 text 与 blocks 同源。
  // 这里用 blocks 重算 text（model_read 块只追加、不改原生块），不伪造任何字符。
  const content: DocumentContent = {
    ...mapped,
    text: mapped.blocks.map((block) => block.text).join('\n'),
  }
  return {
    available: true,
    document: content,
    reason: '',
    report: (typeof response.fallback === 'object' && response.fallback !== null)
      ? response.fallback as Record<string, unknown>
      : {},
    rawDocument: rawDocument as Record<string, unknown>,
  }
}
