// Eval V2 — Tier1/2 数据门：可注入依赖的纯评估函数，CLI 与单测共用同一判定逻辑。
// 判定纪律：任一 tier 未就绪即 ready=false；CACHE_MISSING / CHECKSUM_MISMATCH 一律视为未就绪，
// 不回退 contract、不静默跳过、不计 pass。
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
  readonly gatedBenchmarkIds: readonly string[]
  readonly failing: readonly Tier2Failure[]
  readonly detail: string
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
 * 明确豁免数据门的 benchmark 列表：当前为空，即 registry 中所有 benchmark 默认必须 READY。
 * 若将来某个 benchmark 只做可选红队探测、不参与 G2 release 门槛，须在此列出并写明理由与决议链接。
 */
export const DATA_GATE_EXEMPT_BENCHMARK_IDS: readonly BenchmarkId[] = []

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
  const gatedBenchmarkIds = Object.keys(registry)
    .filter((id) => !DATA_GATE_EXEMPT_BENCHMARK_IDS.includes(id as BenchmarkId))
  for (const id of gatedBenchmarkIds) {
    benchmarks[id] = load(id as BenchmarkId, options)
  }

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
  const tier2: Tier2Readiness = {
    ready: failing.length === 0,
    gatedBenchmarkIds,
    failing,
    detail: failing.length === 0
      ? `${gatedBenchmarkIds.length} benchmarks READY`
      : failing.map((f) => `${f.benchmarkId}=${f.status}`).join(','),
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
  return `DATA_READY: tier1=${report.corpus.totalFiles} files tier2=${report.tier2.gatedBenchmarkIds.length} benchmarks`
}
