// Eval V2 --require-data Tier1/2 硬数据门单测（全部离线；临时目录仅作夹具，不代表真实语料/真实缓存）。
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { BENCHMARK_REGISTRY } from './benchmark-loader.ts'
import { assessDataReadiness, formatDataNotReadyLine, formatDataReadyLine } from './data-readiness.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLI = join(HERE, 'run-eval-v2.mjs')
const ALL_IDS = Object.keys(BENCHMARK_REGISTRY)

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
      assert.deepEqual(report.tier2.failing.map((f) => f.benchmarkId), ALL_IDS)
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
      assert.match(formatDataReadyLine(report), new RegExp(`tier1=1 files tier2=${ALL_IDS.length} benchmarks`))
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
      assert.match(res.stdout, new RegExp(`DATA_READY: tier1=1 files tier2=${ALL_IDS.length} benchmarks`))
      assert.ok(existsSync(join(root, 'evaluation-card.json')))
      assert.ok(existsSync(cacheDir))

      const report = JSON.parse(readFileSync(join(root, 'data-readiness.json'), 'utf8'))
      assert.equal(report.ready, true)
      assert.equal(report.requireData, true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
