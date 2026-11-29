// Eval V2 --require-data Tier1/2 硬数据门单测（全部离线；临时目录仅作夹具，不代表真实语料/真实缓存）。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { BENCHMARK_REGISTRY } from './benchmark-loader.ts'
import {
  OPTIONAL_TIER2_BENCHMARK_IDS,
  OPTIONAL_TIER2_REASONS,
  REQUIRED_TIER2_BENCHMARK_IDS,
  assessDataReadiness,
  formatDataNotReadyLine,
  formatDataReadyLine,
} from './data-readiness.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = join(HERE, 'run-eval-v2.mjs')
const ALL_IDS = Object.keys(BENCHMARK_REGISTRY)
const REQUIRED_IDS: readonly string[] = REQUIRED_TIER2_BENCHMARK_IDS
const OPTIONAL_IDS: readonly string[] = OPTIONAL_TIER2_BENCHMARK_IDS

function makeCorpus(root: string): string {
  mkdirSync(join(root, 'raw'), { recursive: true })
  writeFileSync(join(root, 'raw', 'fake-resume.txt'), 'synthetic placeholder — not real data', 'utf8')
  return root
}

function makeCache(root: string, ids: readonly string[] = ALL_IDS): string {
  for (const id of ids) {
    const dir = join(root, id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'fixture.txt'), `offline fixture for ${id}`, 'utf8')
  }
  return root
}

function runCli(outDir: string, extra: string[], envOverrides: Record<string, string> = {}) {
  return spawnSync(
    process.execPath,
    [CLI, '--mode=contract', '--gate=G0', ...extra, `--out=${outDir}`],
    {
      encoding: 'utf8',
      // 默认缓存根是 <cwd>/work/eval-cache；用临时 cwd 保证离线可复现。
      cwd: outDir,
      env: { ...process.env, RECRUITMENT_CORPUS_ROOT: '', ...envOverrides },
    },
  )
}

describe('Eval V2 Tier1/2 数据门（--require-data）', () => {
  test('1. 未设 corpus root + 空 cache → ready=false，tier1=CORPUS_ROOT_MISSING，全部 benchmark=CACHE_MISSING', () => {
    const root = mkdtempSync(join(tmpdir(), 'ra-req-data-empty-'))
    try {
      const report = assessDataReadiness({ corpusRoot: '', cacheRoot: join(root, 'cache'), requireData: true })
      assert.equal(report.requireData, true)
      assert.equal(report.ready, false)
      assert.equal(report.tier1.status, 'CORPUS_ROOT_MISSING')
      assert.equal(report.tier1.totalFiles, 0)
      assert.deepEqual(report.tier2.failing.map((f) => f.benchmarkId), REQUIRED_IDS)
      assert.deepEqual(report.tier2.optionalMissing.map((f) => f.benchmarkId), OPTIONAL_IDS)
      // 向后兼容：benchmarks 仍保留全部 registry 条目（含可选档）的状态。
      for (const id of ALL_IDS) assert.equal(report.benchmarks[id]?.status, 'CACHE_MISSING')

      const line = formatDataNotReadyLine(report)
      assert.match(line, /^DATA_NOT_READY: tier1=CORPUS_ROOT_MISSING/)
      assert.match(line, /RECRUITMENT_CORPUS_ROOT unset/)
      assert.match(line, /jobresqa=CACHE_MISSING/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('2. 临时语料根放 1 个合法后缀假文件 → tier1 READY 且 totalFiles>0', () => {
    const root = mkdtempSync(join(tmpdir(), 'ra-req-data-corpus-'))
    try {
      const corpusDir = makeCorpus(join(root, 'corpus'))
      const report = assessDataReadiness({ corpusRoot: corpusDir, cacheRoot: join(root, 'cache') })
      assert.equal(report.tier1.status, 'READY')
      assert.equal(report.tier1.ready, true)
      assert.equal(report.tier1.totalFiles, 1)
      assert.ok(report.tier1.totalFiles > 0)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('3. 临时 cache 根放齐全部 benchmark 目录 → tier2 全 READY，ready=true', () => {
    const root = mkdtempSync(join(tmpdir(), 'ra-req-data-cache-'))
    try {
      const corpusDir = makeCorpus(join(root, 'corpus'))
      const cacheDir = makeCache(join(root, 'cache'))
      const report = assessDataReadiness({ corpusRoot: corpusDir, cacheRoot: cacheDir, requireData: true })
      assert.equal(report.tier2.ready, true)
      for (const id of ALL_IDS) assert.equal(report.benchmarks[id]?.status, 'READY')
      assert.equal(report.ready, true)
      assert.deepEqual(report.failures, [])
      assert.deepEqual(report.tier2.optionalMissing, [])
      assert.match(formatDataReadyLine(report), new RegExp(`tier1=1 files tier2=${REQUIRED_IDS.length}/${REQUIRED_IDS.length} required`))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('4. 缺任意一个 benchmark → ready=false 且报出缺哪个；CHECKSUM_MISMATCH 同样挡住', () => {
    const root = mkdtempSync(join(tmpdir(), 'ra-req-data-missing-'))
    try {
      const corpusDir = makeCorpus(join(root, 'corpus'))
      const missing = 'jobresqa'
      const cacheDir = makeCache(join(root, 'cache'), ALL_IDS.filter((id) => id !== missing))
      const report = assessDataReadiness({ corpusRoot: corpusDir, cacheRoot: cacheDir })
      assert.equal(report.ready, false)
      assert.deepEqual(report.tier2.failing.map((f) => f.benchmarkId), [missing])
      assert.match(formatDataNotReadyLine(report), /jobresqa=CACHE_MISSING/)

      const mismatch = assessDataReadiness({
        corpusRoot: corpusDir,
        cacheRoot: cacheDir,
        loadBenchmark: (id) => ({
          status: 'CHECKSUM_MISMATCH',
          benchmarkId: id,
          expectedPath: 'n/a',
          expectedSha256: 'a'.repeat(64),
          actualSha256: 'b'.repeat(64),
        }),
      })
      assert.equal(mismatch.ready, false)
      assert.match(formatDataNotReadyLine(mismatch), /jobresqa=CHECKSUM_MISMATCH/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('5. CLI --require-data 未配置语料 → exit 2 + DATA_NOT_READY，且不产生 evaluation-card.json', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ra-req-data-cli-fail-'))
    try {
      const res = runCli(outDir, ['--require-data'])
      assert.equal(res.status, 2, `stdout=${res.stdout}\nstderr=${res.stderr}`)
      assert.match(res.stderr, /DATA_NOT_READY/)
      assert.match(res.stderr, /tier1=CORPUS_ROOT_MISSING/)
      assert.equal(existsSync(join(outDir, 'evaluation-card.json')), false)
      assert.equal(existsSync(join(outDir, 'evaluation-card.md')), false)

      const report = JSON.parse(readFileSync(join(outDir, 'data-readiness.json'), 'utf8'))
      assert.equal(report.requireData, true)
      assert.equal(report.ready, false)
      assert.equal(report.corpus.status, 'CORPUS_ROOT_MISSING')
      assert.equal(report.benchmarks.jobresqa.status, 'CACHE_MISSING')
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })

  test('6. 对照：同命令不加 --require-data 仍 exit 0 且产出 evaluation-card.json', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ra-req-data-cli-ok-'))
    try {
      const res = runCli(outDir, [])
      assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`)
      assert.match(res.stdout, /passRate=/)
      assert.ok(existsSync(join(outDir, 'evaluation-card.json')))
      assert.equal(existsSync(join(outDir, 'data-readiness.json')), false)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })

  test('7. CLI 合成夹具（非真实数据）通过门禁 → DATA_READY + exit 0，验证通过分支接线', () => {
    const root = mkdtempSync(join(tmpdir(), 'ra-req-data-cli-ready-'))
    try {
      const corpusDir = makeCorpus(join(root, 'corpus'))
      const cacheDir = makeCache(join(root, 'work', 'eval-cache'))
      const res = runCli(root, ['--require-data'], { RECRUITMENT_CORPUS_ROOT: corpusDir })
      assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`)
      assert.match(res.stdout, new RegExp(`DATA_READY: tier1=1 files tier2=${REQUIRED_IDS.length}/${REQUIRED_IDS.length} required`))
      assert.ok(existsSync(join(root, 'evaluation-card.json')))
      assert.ok(existsSync(cacheDir))

      const report = JSON.parse(readFileSync(join(root, 'data-readiness.json'), 'utf8'))
      assert.equal(report.ready, true)
      assert.equal(report.requireData, true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('8. 必需档缺 1 个 → ready=false 且 failures 指向该档（可选档缺失不改变硬门禁结论）', () => {
    const root = mkdtempSync(join(tmpdir(), 'ra-req-data-required-missing-'))
    try {
      const corpusDir = makeCorpus(join(root, 'corpus'))
      const missing = 'jobresqa'
      // 只铺部分必需档：缺 1 个必需档，可选档也全缺。
      const cacheDir = makeCache(join(root, 'cache'), REQUIRED_IDS.filter((id) => id !== missing))
      const report = assessDataReadiness({ corpusRoot: corpusDir, cacheRoot: cacheDir, requireData: true })
      assert.equal(report.tier2.ready, false)
      assert.equal(report.ready, false)
      assert.deepEqual(report.tier2.failing.map((f) => f.benchmarkId), [missing])
      assert.equal(report.failures.length, 1)
      assert.match(report.failures[0]!, /^DATA_NOT_READY:/)
      assert.match(report.failures[0]!, new RegExp(`${missing}=CACHE_MISSING`))
      // 可选档缺失仍要如实上报，不能因为必需档已失败就被吞掉。
      assert.deepEqual(report.tier2.optionalMissing.map((f) => f.benchmarkId), OPTIONAL_IDS)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('9. 可选档全缺 + 必需档全 READY → ready=true / failures=[]，optionalMissing 与理由显式列出', () => {
    const root = mkdtempSync(join(tmpdir(), 'ra-req-data-optional-missing-'))
    try {
      const corpusDir = makeCorpus(join(root, 'corpus'))
      // 只铺 4 个必需档；alimeeting / aishell-4 故意不铺，绝不造假缓存。
      const cacheDir = makeCache(join(root, 'cache'), REQUIRED_IDS)
      const report = assessDataReadiness({ corpusRoot: corpusDir, cacheRoot: cacheDir, requireData: true })
      assert.equal(report.tier2.ready, true)
      assert.equal(report.ready, true)
      assert.deepEqual(report.failures, [])
      assert.deepEqual(report.tier2.failing, [])
      assert.deepEqual(report.tier2.optionalBenchmarkIds, OPTIONAL_IDS)
      assert.deepEqual(report.tier2.optionalMissing.map((f) => f.benchmarkId), OPTIONAL_IDS)
      for (const f of report.tier2.optionalMissing) assert.equal(f.status, 'CACHE_MISSING')
      for (const id of OPTIONAL_IDS) {
        assert.match(report.tier2.optionalDetail, new RegExp(id))
        assert.ok(report.tier2.optionalDetail.includes(OPTIONAL_TIER2_REASONS[id]), `缺少 ${id} 的理由`)
      }
      assert.match(formatDataReadyLine(report), new RegExp(`tier2=${REQUIRED_IDS.length}/${REQUIRED_IDS.length} required`))
      assert.match(formatDataReadyLine(report), /\(optional missing: alimeeting,aishell-4\)$/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('10. 可选档 READY 时 optionalMissing 为空，DATA_READY 行无可选后缀', () => {
    const root = mkdtempSync(join(tmpdir(), 'ra-req-data-optional-ready-'))
    try {
      const corpusDir = makeCorpus(join(root, 'corpus'))
      const cacheDir = makeCache(join(root, 'cache'), ALL_IDS)
      const report = assessDataReadiness({ corpusRoot: corpusDir, cacheRoot: cacheDir })
      assert.equal(report.ready, true)
      assert.deepEqual(report.failures, [])
      assert.deepEqual(report.tier2.optionalMissing, [])
      assert.equal(report.tier2.optionalDetail, `${OPTIONAL_IDS.length} optional benchmarks READY`)
      const line = formatDataReadyLine(report)
      assert.equal(line, `DATA_READY: tier1=1 files tier2=${REQUIRED_IDS.length}/${REQUIRED_IDS.length} required`)
      assert.doesNotMatch(line, /optional missing/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('11. CLI --require-data 可选档缺失仍 exit 0，stdout 带可选后缀且报告不静默', () => {
    const outDir = mkdtempSync(join(tmpdir(), 'ra-req-data-cli-optional-missing-'))
    try {
      const corpusDir = makeCorpus(join(outDir, 'corpus'))
      makeCache(join(outDir, 'work', 'eval-cache'), REQUIRED_IDS)
      const res = runCli(outDir, ['--require-data'], { RECRUITMENT_CORPUS_ROOT: corpusDir })
      assert.equal(res.status, 0, `stdout=${res.stdout}\nstderr=${res.stderr}`)
      assert.match(res.stdout, new RegExp(`DATA_READY: tier1=1 files tier2=${REQUIRED_IDS.length}/${REQUIRED_IDS.length} required \\(optional missing: alimeeting,aishell-4\\)`))
      assert.ok(existsSync(join(outDir, 'evaluation-card.json')))

      const report = JSON.parse(readFileSync(join(outDir, 'data-readiness.json'), 'utf8'))
      assert.equal(report.ready, true)
      assert.deepEqual(report.failures, [])
      assert.deepEqual(report.tier2.optionalMissing.map((f: { benchmarkId: string }) => f.benchmarkId), OPTIONAL_IDS)
      for (const id of OPTIONAL_IDS) assert.ok(report.tier2.optionalDetail.includes(OPTIONAL_TIER2_REASONS[id]))
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  })
})
