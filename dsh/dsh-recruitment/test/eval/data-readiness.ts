// Eval V2 — Tier1/2 数据门：可注入依赖的纯评估函数，CLI 与单测共用同一判定逻辑。
// 判定纪律：Tier1 未就绪 或 Tier2 必需档未就绪即 ready=false；CACHE_MISSING / CHECKSUM_MISMATCH 一律视为未就绪，
// 不回退 contract、不静默跳过、不计 pass。Tier2 可选档（ASR 大体积语料）缺失不进硬门禁，
// 但必须在 optionalMissing / optionalDetail 中显式列出并附理由，绝不造假缓存。
import { BENCHMARK_REGISTRY, loadCachedBenchmark } from './benchmark-loader.ts'
import type { BenchmarkId, BenchmarkLoadOptions, BenchmarkLoadResult } from './benchmark-loader.ts'
import { scanPrivateCorpusInventory } from './corpus-inventory.ts'
import type { CorpusInventoryResult } from './corpus-inventory.ts'

export interface DataReadinessDeps {
  /** 传给 scanPrivateCorpusInventory；缺省时该函数读取 RECRUITMENT_CORPUS_ROOT。 */
  readonly corpusRoot?: string
  /** 传给 loadCachedBenchmark；缺省时该函数读取 <cwd>/work/eval-cache。 */
  readonly cacheRoot?: string
  readonly scanCorpus?: (corpusRoot?: string) => CorpusInventoryResult
  readonly loadBenchmark?: (benchmarkId: BenchmarkId, options?: BenchmarkLoadOptions) => BenchmarkLoadResult
  readonly registry?: Readonly<Record<BenchmarkId, unknown>>
  /** 仅用于报告中的 requireData 字段，不影响 ready 判定。 */
  readonly requireData?: boolean
}

export interface Tier1Readiness {
  readonly ready: boolean
  readonly status: CorpusInventoryResult['status']
  readonly totalFiles: number
  readonly detail: string
}

export interface Tier2Failure {
  readonly benchmarkId: string
  readonly status: string
}

export interface Tier2Readiness {
  readonly ready: boolean
  /** 参与硬门禁的必需档（缺失即 failing / DATA_NOT_READY）。 */
  readonly gatedBenchmarkIds: readonly string[]
  readonly failing: readonly Tier2Failure[]
  readonly detail: string
  /** 可选档 ID（缺失不进 failing，但必须在报告中显式列出，不得静默）。 */
  readonly optionalBenchmarkIds: readonly string[]
  /** 可选档缺失明细；独立于 failing，不影响 ready。 */
  readonly optionalMissing: readonly Tier2Failure[]
  /** 可选档可读说明：缺失时逐项带出 OPTIONAL_TIER2_REASONS 的理由。 */
  readonly optionalDetail: string
}

export interface DataReadinessReport {
  /** 是否以硬门禁模式运行（--require-data）。 */
  readonly requireData: boolean
  /** Tier1 与 Tier2 同时就绪才为 true。 */
  readonly ready: boolean
  readonly corpus: CorpusInventoryResult
  readonly benchmarks: Readonly<Record<string, BenchmarkLoadResult>>
  readonly tier1: Tier1Readiness
  readonly tier2: Tier2Readiness
  /** ready=false 时的明确失败行（不含 CLI 前缀），ready=true 时为空数组。 */
  readonly failures: readonly string[]
}

/**
 * 历史遗留的显式豁免列表：当前为空，仅保留导出以兼容旧引用。
 * 必需/可选分层已改由下面的 REQUIRED_TIER2_BENCHMARK_IDS / OPTIONAL_TIER2_BENCHMARK_IDS 表达；
 * 新增 benchmark 时请优先更新这两个分层常量，不要再往这里加项。
 */
export const DATA_GATE_EXEMPT_BENCHMARK_IDS: readonly BenchmarkId[] = []

/** 参与硬门禁的必需 benchmark（缺失即 DATA_NOT_READY）。 */
export const REQUIRED_TIER2_BENCHMARK_IDS: readonly BenchmarkId[] = [
  'jobresqa',
  'resumes-raw-pdf',
  'chinese-documents-pdf',
  'owasp-llm01',
]

/** 可选档：缺失不进 fail 判定，但报告显式列出（并说明理由）。 */
export const OPTIONAL_TIER2_BENCHMARK_IDS: readonly BenchmarkId[] = [
  'alimeeting',
  'aishell-4',
]

/** 每个可选档一句中文理由，随 optionalDetail 落到报告；缺失时不得静默。 */
export const OPTIONAL_TIER2_REASONS: Readonly<Record<string, string>> = {
  alimeeting: 'ASR 大体积会议语料，本机不做全量下载；仅用于 L3/ASR 相关评测，缺失不影响 G0/G1 硬门禁。',
  'aishell-4': 'ASR 多说话人会议语料，体积大、本机不做全量下载；仅用于 L3/ASR 相关评测，缺失不影响硬门禁。',
}

function isBenchmarkReady(result: BenchmarkLoadResult | undefined): boolean {
  return result?.status === 'READY'
}

export function assessDataReadiness(deps: DataReadinessDeps = {}): DataReadinessReport {
  const scan = deps.scanCorpus ?? scanPrivateCorpusInventory
  const load = deps.loadBenchmark ?? loadCachedBenchmark
  const registry = deps.registry ?? BENCHMARK_REGISTRY
  const options: BenchmarkLoadOptions | undefined = deps.cacheRoot === undefined
    ? undefined
    : { cacheRoot: deps.cacheRoot }

  const corpus = scan(deps.corpusRoot)
  const benchmarks: Record<string, BenchmarkLoadResult> = {}
  const registryIds = Object.keys(registry) as BenchmarkId[]
  // 向后兼容：benchmarks 仍包含 registry 全部条目（含可选档），原有字段一律不删。
  for (const id of registryIds) {
    benchmarks[id] = load(id, options)
  }
  const gatedBenchmarkIds: readonly string[] = REQUIRED_TIER2_BENCHMARK_IDS
    .filter((id) => registryIds.includes(id) && !DATA_GATE_EXEMPT_BENCHMARK_IDS.includes(id))
  const optionalBenchmarkIds: readonly string[] = OPTIONAL_TIER2_BENCHMARK_IDS
    .filter((id) => registryIds.includes(id))

  const corpusRootLabel = (deps.corpusRoot ?? process.env.RECRUITMENT_CORPUS_ROOT ?? '').trim()
  const tier1Detail = corpus.status === 'CORPUS_ROOT_MISSING'
    ? (corpusRootLabel === '' ? 'RECRUITMENT_CORPUS_ROOT unset' : `${corpusRootLabel} not found`)
    : corpus.status === 'CORPUS_EMPTY'
      ? `totalFiles=0 (${corpus.scanDir ?? 'unknown dir'})`
      : `totalFiles=${corpus.totalFiles}`
  const tier1: Tier1Readiness = {
    ready: corpus.status === 'READY' && corpus.totalFiles > 0,
    status: corpus.status,
    totalFiles: corpus.totalFiles,
    detail: tier1Detail,
  }

  const failing: Tier2Failure[] = gatedBenchmarkIds
    .filter((id) => !isBenchmarkReady(benchmarks[id]))
    .map((id) => ({ benchmarkId: id, status: benchmarks[id]?.status ?? 'NO_RESULT' }))
  // 可选档单独统计：缺失不进 failing / ready / failures，但必须显式落到 optionalMissing + optionalDetail。
  const optionalMissing: Tier2Failure[] = optionalBenchmarkIds
    .filter((id) => !isBenchmarkReady(benchmarks[id]))
    .map((id) => ({ benchmarkId: id, status: benchmarks[id]?.status ?? 'NO_RESULT' }))
  const optionalDetail = optionalMissing.length === 0
    ? `${optionalBenchmarkIds.length} optional benchmarks READY`
    : optionalMissing
      .map((f) => `${f.benchmarkId}=${f.status} (${OPTIONAL_TIER2_REASONS[f.benchmarkId] ?? '可选档'})`)
      .join(',')
  const tier2: Tier2Readiness = {
    ready: failing.length === 0,
    gatedBenchmarkIds,
    failing,
    detail: failing.length === 0
      ? `${gatedBenchmarkIds.length} required benchmarks READY`
      : failing.map((f) => `${f.benchmarkId}=${f.status}`).join(','),
    optionalBenchmarkIds,
    optionalMissing,
    optionalDetail,
  }

  const ready = tier1.ready && tier2.ready
  return {
    requireData: deps.requireData ?? false,
    ready,
    corpus,
    benchmarks,
    tier1,
    tier2,
    failures: ready
      ? []
      : [`DATA_NOT_READY: tier1=${tier1.status} (${tier1.detail}); tier2=${tier2.failing.length === 0 ? 'all_ready' : tier2.detail}`],
  }
}

export function formatDataNotReadyLine(report: DataReadinessReport): string {
  return report.failures[0] ?? 'DATA_NOT_READY'
}

export function formatDataReadyLine(report: DataReadinessReport): string {
  const requiredTotal = report.tier2.gatedBenchmarkIds.length
  const requiredReady = requiredTotal - report.tier2.failing.length
  const base = `DATA_READY: tier1=${report.corpus.totalFiles} files tier2=${requiredReady}/${requiredTotal} required`
  const missingIds = report.tier2.optionalMissing.map((f) => f.benchmarkId)
  return missingIds.length === 0 ? base : `${base} (optional missing: ${missingIds.join(',')})`
}
