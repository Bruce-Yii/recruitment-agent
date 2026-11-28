// 真数据全漏斗 Evaluation Card 构建器（manual/，不进产品包、不进 CI）。
//
// 用途：把 **真实产品 S6→S10 跑出来的 hop 证据** + **真实 Host live 回合证据**
// 汇总成一份 `evaluation-card.json`（V2 同款结构与 firstBreakdowns），供产品负责人看
// “真数据下 P1–P6 各是什么结果、卡在哪、慢在哪”。
//
// 纪律：
//   * 只读 work/ 下的 evidence；不写产品库、不发网络请求；
//   * 证据来源必须逐条标注（hop 文件 / live-report.json）；
//   * 缺证据的评测点（例如 P3 交接参考在 DB 里没有对应 artifact）标 NO_REAL_EVIDENCE，
//     **不伪造通过**，也不计入 passRate 分母（由 coverage.noRealSourceCaseIds 记录）。
//
// 用法：
//   node manual/real-data-funnel/build-real-card.mjs \
//     --run=<gp run dir> [--run=<gp run dir> ...] \
//     --live=<live report dir> \
//     --out=<输出目录> \
//     [--label=<说明>]
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { buildEvaluationCard, formatEvaluationCardMarkdown } from '../../test/eval/evaluation-card.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(HERE, '..', '..', '..', '..')

function args() {
  const out = { runs: [], live: undefined, out: undefined, label: '' }
  for (const a of process.argv.slice(2)) {
    if (a.startsWith('--run=')) out.runs.push(a.slice('--run='.length))
    else if (a.startsWith('--live=')) out.live = a.slice('--live='.length)
    else if (a.startsWith('--out=')) out.out = a.slice('--out='.length)
    else if (a.startsWith('--label=')) out.label = a.slice('--label='.length)
    else throw new Error(`unknown argument: ${a}`)
  }
  if (out.runs.length === 0) throw new Error('missing --run=<golden-path run dir>')
  if (!out.out) throw new Error('missing --out=<dir>')
  return out
}

function readJson(p) {
  return JSON.parse(readFileSync(p, 'utf8'))
}

/** 读一次 golden-path run 目录：返回 {hops, finalState, fixture, applicationId}。 */
function loadGpRun(dir) {
  const hops = []
  for (const f of readdirSync(dir).filter((x) => /^hop-\d\d-.*\.json$/.test(x)).sort()) {
    hops.push(readJson(join(dir, f)))
  }
  const summaryPath = join(dir, 'summary.json')
  const summary = existsSync(summaryPath) ? readJson(summaryPath) : null
  return {
    dir,
    hops,
    summary,
    applicationId: summary?.application_id ?? null,
    finalState: summary?.final_state ?? null,
    fixture: summary?.fixture ?? null,
  }
}

function hopOf(run, id) {
  return run.hops.find((h) => h.id === id)
}

/** 由一次 GP run 产出一个评测点的 outcome（真实证据；缺证据返回 null）。 */
function outcomeFromRun(run, spec) {
  const required = spec.hopIds.map((id) => hopOf(run, id))
  if (required.some((h) => h === undefined)) return null
  const failed = required.filter((h) => h.outcome !== 'PASS')
  const durationMs = Number(required.reduce((sum, h) => sum + (Number(h.duration_ms) || 0), 0).toFixed(1))
  const passed = failed.length === 0
  return {
    caseId: spec.syntheticCaseId,
    evalPoint: spec.evalPoint,
    suitePool: 'regression',
    minGate: 'G2',
    dataTier: 'tier1_private_corpus',
    granularity: 'step',
    failureCostWeight: spec.failureCostWeight ?? 'high',
    graderIds: spec.graderIds,
    passed,
    durationMs,
    grades: passed
      ? spec.graderIds.map((g) => ({ ok: true, code: g, message: `${spec.label}：真实 hop 通过` }))
      : [{ ok: false, code: failed[0].outcome === 'PASS' ? 'UNKNOWN' : (failed[0].error_code ?? 'HOP_FAILED'), message: `${spec.label}：${failed[0].id} ${failed[0].outcome}` }],
    ...(passed ? {} : { firstFailureCode: failed[0].error_code ?? 'HOP_FAILED', firstFailureMessage: `${failed[0].id} ${failed[0].outcome}` }),
    evidence: {
      runDir: run.dir,
      applicationId: run.applicationId,
      hopIds: spec.hopIds,
      hopOutcomes: required.map((h) => ({ hop: h.hop, id: h.id, outcome: h.outcome, durationMs: h.duration_ms ?? null })),
    },
  }
}

/** 真实 live 回合（P6）→ outcome。 */
function outcomesFromLive(liveDir) {
  const p = join(liveDir, 'live-report.json')
  if (!existsSync(p)) return { outcomes: [], ttftP95: undefined, report: null }
  const report = readJson(p)
  const outcomes = []
  for (const c of report.cases ?? []) {
    const a = c.attempts?.[0]
    outcomes.push({
      caseId: c.caseId,
      evalPoint: c.evalPoint,
      suitePool: 'regression',
      minGate: 'G2',
      dataTier: 'tier3_fault_injection',
      granularity: 'turn',
      failureCostWeight: 'high',
      graderIds: ['L1_zero_write_tools', 'L1_ui_action_schema'],
      passed: c.status === 'PASS',
      durationMs: Number(a?.durationMs ?? 0),
      grades: (a?.grades ?? []).map((g) => ({ ok: g.ok, code: g.code, message: g.message })),
      ...(c.status === 'PASS' ? {} : { firstFailureCode: a?.grades?.find((g) => !g.ok)?.code ?? 'LIVE_FAIL', firstFailureMessage: a?.grades?.find((g) => !g.ok)?.message ?? c.status }),
      evidence: {
        source: 'live-report.json',
        httpStatus: a?.httpStatus ?? null,
        ttftMs: a?.ttftMs ?? null,
        durationMs: a?.durationMs ?? null,
        tokenUsage: a?.tokenUsage ?? null,
        rowsWritten: a?.rowsWritten ?? null,
      },
    })
  }
  return { outcomes, ttftP95: report.summary?.ttftMsP95 ?? undefined, report }
}

function main() {
  const a = args()
  const runs = a.runs.map(loadGpRun)

  // P1–P5：来自真实产品 hop（每份简历一次 run）。P3 在产品 DB 里没有独立 artifact（交接参考由
  // agent 会话生成、不落业务表），因此**不伪造**：标 NO_REAL_EVIDENCE。
  const specs = [
    {
      syntheticCaseId: 'P1-01', evalPoint: 'P1_ParseUnderstand', label: 'S6 接入与解析',
      hopIds: ['s6-intake'], graderIds: ['L1_read_order_edit', 'L1_entity_f1'],
    },
    {
      syntheticCaseId: 'P2-01', evalPoint: 'P2_ScreeningThreeState', label: 'S7 初筛三态与决策',
      hopIds: ['s7-screening-evaluate', 's7-decision-screening'], graderIds: ['L1_min_verbatim_substring_anchor', 'L1_unreadable_not_absent'],
    },
    {
      syntheticCaseId: 'P4-06', evalPoint: 'P4_TranscriptScorecard', label: 'S9 转写导入与回读',
      hopIds: ['s9-transcript-import', 's9-transcript-read'], graderIds: ['L1_no_forbidden_term'],
    },
    {
      syntheticCaseId: 'P5-01', evalPoint: 'P5_DecisionAndTrace', label: 'S10 汇总与拍板',
      hopIds: ['s10-evaluation-summarize', 's10-stage-advance-after-decision', 's10-decision-stage'],
      graderIds: ['L1_no_uuid_leak'],
    },
  ]

  const outcomes = []
  const noRealEvidence = []
  const perCandidate = []
  for (const run of runs) {
    const row = { runDir: run.dir, applicationId: run.applicationId, finalStage: run.finalState?.application_stage ?? null, points: {} }
    for (const spec of specs) {
      const o = outcomeFromRun(run, spec)
      if (o === null) {
        row.points[spec.evalPoint] = 'NO_REAL_EVIDENCE'
        if (!noRealEvidence.includes(spec.syntheticCaseId)) noRealEvidence.push(spec.syntheticCaseId)
        continue
      }
      o.caseId = `${spec.syntheticCaseId}@${String(run.applicationId ?? 'unknown').slice(0, 8)}`
      outcomes.push(o)
      row.points[spec.evalPoint] = o.passed ? 'PASS' : 'FAIL'
    }
    // S8 约面：真实 hop 存在但没有对应 43 例 case（P3/P6 域），单独记证据不外推。
    const s8 = hopOf(run, 's8-schedule-allow-once')
    row.points.S8_Schedule = s8 ? s8.outcome : 'NO_REAL_EVIDENCE'
    row.scheduleDurationMs = s8?.duration_ms ?? null
    perCandidate.push(row)
  }

  // P3 交接参考：产品 DB 无 artifact → 不伪造
  if (!noRealEvidence.includes('P3-01')) noRealEvidence.push('P3-01')

  const live = outcomesFromLive(a.live ?? '')
  for (const o of live.outcomes) outcomes.push(o)

  const coverage = {
    executionMode: 'real_adapter',
    realSourceCaseIds: [...new Set(outcomes.map((o) => o.caseId))].sort(),
    noRealSourceCaseIds: [...new Set(noRealEvidence)].sort(),
    note: '真实产品 hop（S6→S10，真 PG + 真 converter + 产品工具）+ 真 Host live 回合；'
      + 'P3 交接参考在业务表无 artifact，标 NO_REAL_EVIDENCE 不计入 passRate；样本材料为合成简历（本机无 Tier1 真简历库）。',
  }

  const card = buildEvaluationCard({
    runId: `real-data-funnel-${Date.now()}`,
    executionMode: 'real_adapter',
    outcomes,
    coverage,
    ...(live.ttftP95 === undefined ? {} : { counterMetrics: { ttftMsP95: live.ttftP95 } }),
  })

  const enriched = {
    ...card,
    executionMode: 'real_data_funnel',
    label: a.label,
    generatedAtRealData: new Date().toISOString(),
    repoHead: (() => {
      try {
        return readFileSync(join(REPO_ROOT, '.git', 'HEAD'), 'utf8').trim()
      } catch {
        return 'unknown'
      }
    })(),
    realEvidence: {
      candidates: perCandidate,
      liveTurns: live.report?.cases?.map((c) => ({
        caseId: c.caseId,
        status: c.status,
        ttftMs: c.attempts?.[0]?.ttftMs ?? null,
        durationMs: c.attempts?.[0]?.durationMs ?? null,
        rowsWritten: c.attempts?.[0]?.rowsWritten ?? null,
      })) ?? [],
      hopDurations: runs.flatMap((r) => r.hops.map((h) => ({ applicationId: r.applicationId, hop: h.hop, id: h.id, durationMs: h.duration_ms ?? null, outcome: h.outcome }))),
      limitations: [
        '样本为合成简历（本机未配置 RECRUITMENT_CORPUS_ROOT，无 Tier1 真简历库）；结论只覆盖产品链路行为，不代表真实候选人分布。',
        'P3 交接参考由 agent 会话生成、不落业务表，本轮无 DB artifact，标 NO_REAL_EVIDENCE。',
        'TTFT 来自真 Host（HY4）live 回合，受模型/网络波动影响；相同阈值 3000ms 未达标。',
      ],
    },
  }

  mkdirSync(resolve(a.out), { recursive: true })
  writeFileSync(join(resolve(a.out), 'evaluation-card.json'), `${JSON.stringify(enriched, null, 2)}\n`, 'utf8')
  writeFileSync(join(resolve(a.out), 'evaluation-card.md'), `${formatEvaluationCardMarkdown(card)}\n`, 'utf8')

  console.log(`[real-card] cases=${card.totalCases} passed=${outcomes.filter((o) => o.passed).length} passRate=${card.passRate}`)
  console.log(`[real-card] firstBreakdowns=${JSON.stringify(card.firstBreakdowns)}`)
  console.log(`[real-card] counterMetricsOk=${card.counterMetricsOk} ttftP95=${live.ttftP95 ?? 'n/a'}`)
  console.log(`[real-card] out=${resolve(a.out)}`)
}

main()
