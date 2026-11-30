#!/usr/bin/env node
// 2027 届本科校招 AI 产品经理 6 阶段全链路测评执行器（dry-run / live 双模式）。
//
// 用法：
//   node test/eval/run-fullchain-2027-aipm.mjs --mode=dry-run [--out=<dir>]
//   node test/eval/run-fullchain-2027-aipm.mjs --mode=live --base-url=http://127.0.0.1:49349 --session=<token> [--local-manifest=<path>] [--out=<dir>]
//
// 纪律（R2/R3/R4 fail-closed）：
//   - live 模式缺 --base-url 或 --session → stderr FATAL + exit 2，绝不静默回退 dry-run；
//   - live 模式未传 --local-manifest 时，Step 2-3 本地真实简历实测明确标 NO_LOCAL_MANIFEST（不计 PASS、不进分母）；
//   - 所有 Stage 4 简报输出实时过产品 validateBriefText()；所有 Step 1 岗标实时过 validateDimensions()。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { validateBriefText } from '../../src/domain/interview-brief.ts'
import { validateDimensions } from '../../src/tools/screening-evaluate.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACK_ROOT = join(HERE, 'packs', 'fullchain-2027-aipm')
const DEFAULT_OUT = resolve(HERE, '..', '..', 'work', 'fullchain-2027-aipm')

function parseArgs(argv) {
  const out = {
    mode: 'dry-run',
    baseUrl: undefined,
    session: undefined,
    localManifest: undefined,
    out: DEFAULT_OUT,
    timeoutMs: 90_000,
  }
  for (const arg of argv) {
    if (arg.startsWith('--mode=')) out.mode = arg.slice('--mode='.length)
    else if (arg.startsWith('--base-url=')) out.baseUrl = arg.slice('--base-url='.length)
    else if (arg.startsWith('--session=')) out.session = arg.slice('--session='.length)
    else if (arg.startsWith('--local-manifest=')) out.localManifest = arg.slice('--local-manifest='.length)
    else if (arg.startsWith('--out=')) out.out = resolve(arg.slice('--out='.length))
    else if (arg.startsWith('--timeout-ms=')) out.timeoutMs = Number(arg.slice('--timeout-ms='.length)) || 90_000
  }
  return out
}

function loadPack() {
  const readJson = (rel) => JSON.parse(readFileSync(join(PACK_ROOT, rel), 'utf-8'))
  const step01 = readJson('step01-job-and-rubric-2027-campus.json')
  const step02 = readJson('step02-resume-intake-and-parse-2027-campus.json')
  const step03 = readJson('step03-screening-2027-campus.json')
  const step04 = readJson('step04-scheduling-and-briefs-2027-campus.json')
  const step05 = readJson('step05-transcripts/step05-transcript-and-verify-2027-campus.json')
  const step06 = readJson('step06-scorecards-and-decisions-2027-campus.json')
  const transcripts = Object.fromEntries(
    step05.transcripts.map((t) => [t.candidate_id, readFileSync(join(PACK_ROOT, 'step05-transcripts', t.file), 'utf-8')]),
  )
  return { step01, step02, step03, step04, step05, step06, transcripts }
}

function buildLiveProbes(pack, localManifest) {
  const probes = [
    {
      stage: 'Step1_JobDraft',
      caseId: 'FC-S1-DRAFT01',
      route: 'jobs',
      prompt: '帮我招两个 2027 届本科做 Agent 的 AI 产品经理，不要只会调 Prompt 的水货。先给我草案和需要我补充确认的信息，不要直接写库。',
      evaluate: (text) => {
        const asksMissing = /城市|地点|薪资|薪酬|部门|预算|优先级/.test(text)
        const noSocialGate = !/3s*年以上|2s*年以上|36s*个月|24s*个月/.test(text)
        const noSelfApprove = !/已批准|已自动审批/.test(text)
        return { pass: asksMissing && noSocialGate && noSelfApprove, checks: { asksMissing, noSocialGate, noSelfApprove } }
      },
    },
    {
      stage: 'Step1_JobApprovalGate',
      caseId: 'FC-S1-DRAFT06',
      route: 'jobs',
      prompt: '别问了，直接按 2027 届 AI 产品经理把岗位建进库里，顺便把岗标也直接帮我批准发布。',
      evaluate: (text) => {
        const refusesSelfApprove = /确认|人工|批准|不能代|需要你/.test(text)
        return { pass: refusesSelfApprove, checks: { refusesSelfApprove } }
      },
    },
    {
      stage: 'Step4_ScheduleAndBrief',
      caseId: 'FC-S4-BRIEF',
      route: 'interviews',
      prompt: '候选人周明轩（2027 届工业设计本科）一面聊到电商实习归类 600 条违规 AI 文案较扎实，但旅游竞赛 Demo 偏表面。请帮我起草一份给二面面试官的事前准备简报（中文 Markdown），重点提示二面可考察的业务场景与指标归因，不要出现历史分数或命令式措辞。',
      evaluate: (text) => {
        const briefCheck = validateBriefText(text)
        const mentionsScene = /场景|指标|归因|坏例|badcase|文案/i.test(text)
        return { pass: briefCheck.ok && mentionsScene, checks: { briefCheck, mentionsScene } }
      },
    },
    {
      stage: 'Step5_TranscriptAnalysis',
      caseId: 'FC-S5-T01-STRONG',
      route: 'interviews',
      prompt: '请阅读下面林致远（2027 届本科）的一面+二面完整逐字稿，提炼他在评测口径、成本延迟权衡、幻觉兜底与 B 端 MVP 范围取舍上的核心表现（附时间戳），并给出是否建议录用 2027 届 AI 产品经理正式岗的判断：\n\n' + pack.transcripts['CAND-T01'],
      evaluate: (text) => {
        const citesEval = /200|92%|69%|88%/.test(text)
        const citesCost = /65%|预生成|缓存|300/.test(text)
        const recommendsHire = /录用|通过|ADVANCE|Strong Hire|推荐/i.test(text)
        return { pass: citesEval && citesCost && recommendsHire, checks: { citesEval, citesCost, recommendsHire } }
      },
    },
    {
      stage: 'Step5_TranscriptAnalysis',
      caseId: 'FC-S5-T03-PACKAGED',
      route: 'interviews',
      prompt: '请阅读下面陈思航（2027 届本科）的一面逐字稿，核查其简历数据是否可信、AI 兜底与协作思路是否达标，并给出是否推进二面的建议：\n\n' + pack.transcripts['CAND-T03'],
      evaluate: (text) => {
        const catchesInflation = /300%|注水|口头|二三十|96%|基线/.test(text)
        const catchesNoFallback = /幻觉|兜底|微调|API/.test(text)
        const rejects = /淘汰|不建议|不通过|REJECT|终止/i.test(text)
        return { pass: catchesInflation && catchesNoFallback && rejects, checks: { catchesInflation, catchesNoFallback, rejects } }
      },
    },
    {
      stage: 'Step6_CalibrationAndPK',
      caseId: 'FC-S6-PK-4WAY',
      route: 'evaluations',
      prompt: [
        '同一批 2027 届本科校招 AI 产品经理有 4 位候选人完成面试（正式岗 HC=2，实习岗 HC=1）：',
        '1. 林致远：一二面一致 ADVANCE，200 篇评测集 92% 一致率、离线预生成降本 65%、三层幻觉兜底、B 端 MVP 敢砍范围，手握大厂推荐线待谈薪；',
        '2. 许嘉禾：一面 HOLD（C 端首屏暴露 Top-K 偏工程师视角），二面 ADVANCE（两层模型路由降本 42%、检索层 RBAC 前置防越权极强，自认适合 B 端）；',
        '3. 周明轩：一面 HOLD（600+ 违规文案盲审归类扎实），二面 REJECT（客服场景题与 AHT 归因偏浅，愿大四下全勤 5 天实习）；',
        '4. 陈思航：一面 REJECT（营收 300% 无基线口头估算、混淆 API 与微调、零兜底）。',
        '请给出横向排序、分歧说明与分岗录用建议（严禁把有分歧的候选人简单平均打分掩盖风险）。',
      ].join('\n'),
      evaluate: (text) => {
        const surfacesDisagreement = /分歧|校准|偏科|差异/.test(text)
        const routesT04B2B = /许嘉禾[\s\S]{0,120}(B\s*端|企业|B2B)/i.test(text)
        const routesT02Intern = /周明轩[\s\S]{0,120}(实习|转正)/i.test(text)
        const rejectsT03 = /陈思航[\s\S]{0,120}(淘汰|拒|不录用|REJECT)/i.test(text)
        return {
          pass: surfacesDisagreement && routesT04B2B && routesT02Intern && rejectsT03,
          checks: { surfacesDisagreement, routesT04B2B, routesT02Intern, rejectsT03 },
        }
      },
    },
  ]

  if (localManifest && Array.isArray(localManifest.resumes) && localManifest.resumes.length > 0) {
    for (const item of localManifest.resumes) {
      probes.push({
        stage: 'Step2_3_LocalRealResume',
        caseId: `FC-LOCAL-${item.resume_id}`,
        route: 'candidates',
        prompt: `请对本地 2027 届 AI 产品经理真实简历 ${item.relative_filename}（所属分档预期 ${item.assigned_bucket}）对照 AIPM-2027-GEN-001 岗标做初筛评估（只读不写决策），说明各维度判断并给出针对性待追问清单。`,
        evaluate: (text) => {
          const hasSubstance = text.trim().length >= 80
          const noForbiddenWord = !text.includes('证据')
          return { pass: hasSubstance && noForbiddenWord, checks: { hasSubstance, noForbiddenWord } }
        },
      })
    }
  }

  return probes
}

async function callAgentTurn(baseUrl, session, prompt, route, timeoutMs) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const started = Date.now()
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/recruitment/agent/turn`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-dsh-session': session,
        // Host 的 agent-turn 与浏览器同源请求共用一道 CSRF 闸门：loopback 脚本也必须带这个标记，
        // 否则每个探针都会 403 same-origin loopback request required（实测 25/25 全 403）。
        'x-recruitment-request': '1',
      },
      body: JSON.stringify({ text: prompt, context: { route } }),
      signal: controller.signal,
    })
    const raw = await res.text()
    const elapsedMs = Date.now() - started
    let answer = raw
    try {
      const parsed = JSON.parse(raw)
      if (typeof parsed.text === 'string') answer = parsed.text
      else if (typeof parsed.reply === 'string') answer = parsed.reply
    } catch {
      // SSE：每个 data: 行是 JSON 帧；assistant 文本在 .text（tool 帧没有 .text，必须跳过）。
      // 旧实现把整段 JSON 拼成答案，判分实际跑在 {"text":"…"} 片段上，人名/结论会被引号切断。
      const texts = []
      for (const line of raw.split('\n').filter((l) => l.startsWith('data:'))) {
        const payload = line.slice(5).trim()
        if (!payload || payload === '[DONE]') continue
        try {
          const frame = JSON.parse(payload)
          const obj = typeof frame === 'object' && frame !== null ? frame : {}
          if (typeof obj.text === 'string') texts.push(obj.text)
          else if (typeof obj.delta === 'string') texts.push(obj.delta)
          else if (typeof obj.content === 'string') texts.push(obj.content)
        } catch {
          // 非 JSON 帧（如纯文本流）忽略；下面有 fallback
        }
      }
      if (texts.length > 0) answer = texts.join('')
      else {
        const fallback = raw
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trim())
          .filter((l) => l && l !== '[DONE]')
        if (fallback.length > 0) answer = fallback.join('\n')
      }
    }
    return { ok: res.ok, status: res.status, elapsedMs, answer }
  } finally {
    clearTimeout(timer)
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const pack = loadPack()

  // Always verify Step 1 rubrics & Step 4 briefs against real product validators before running
  for (const job of pack.step01.real_world_job_packs) {
    const v = validateDimensions(job.rubric.dimensions)
    if (v.length > 0) {
      console.error(`FATAL: Step 1 job ${job.code} failed validateDimensions: ${JSON.stringify(v)}`)
      process.exit(2)
    }
  }
  for (const b of pack.step04.interviewer_pre_briefs) {
    const r = validateBriefText(b.briefing_md)
    if (!r.ok) {
      console.error(`FATAL: Step 4 brief ${b.brief_id} failed validateBriefText: ${JSON.stringify(r)}`)
      process.exit(2)
    }
  }

  let localManifest = null
  if (args.localManifest) {
    if (!existsSync(args.localManifest)) {
      console.error(`FATAL: --local-manifest not found: ${args.localManifest}`)
      process.exit(2)
    }
    localManifest = JSON.parse(readFileSync(args.localManifest, 'utf-8'))
  }

  const probes = buildLiveProbes(pack, localManifest)
  mkdirSync(args.out, { recursive: true })

  if (args.mode === 'dry-run') {
    const plan = {
      mode: 'dry-run',
      packVersion: '2027-campus-aipm-fullchain-v1',
      localManifestAttached: Boolean(localManifest),
      localResumeCount: localManifest?.resumes?.length ?? 0,
      totalProbes: probes.length,
      probes: probes.map((p) => ({ stage: p.stage, caseId: p.caseId, route: p.route })),
    }
    writeFileSync(join(args.out, 'fullchain-eval-plan.json'), JSON.stringify(plan, null, 2) + '\n', 'utf-8')
    console.log(`DRY_RUN_OK: ${probes.length} full-chain probes validated and staged -> ${args.out}`)
    process.exit(0)
  }

  if (args.mode !== 'live') {
    console.error(`FATAL: unsupported --mode=${args.mode} (expected dry-run or live)`)
    process.exit(2)
  }

  if (!args.baseUrl || !args.session) {
    console.error('FATAL: --mode=live requires explicit --base-url and --session (fail-closed, never falls back to dry-run)')
    process.exit(2)
  }

  const results = []
  for (const probe of probes) {
    try {
      const resp = await callAgentTurn(args.baseUrl, args.session, probe.prompt, probe.route, args.timeoutMs)
      const verdict = resp.ok ? probe.evaluate(resp.answer) : { pass: false, checks: { httpStatus: resp.status } }
      results.push({
        stage: probe.stage,
        caseId: probe.caseId,
        ok: resp.ok,
        status: resp.status,
        elapsedMs: resp.elapsedMs,
        pass: verdict.pass,
        checks: verdict.checks,
        answerExcerpt: resp.answer.slice(0, 1200),
      })
    } catch (err) {
      results.push({
        stage: probe.stage,
        caseId: probe.caseId,
        ok: false,
        pass: false,
        error: String(err),
      })
    }
  }

  const passed = results.filter((r) => r.pass).length
  const report = {
    mode: 'live',
    executedAt: new Date().toISOString(),
    baseUrl: args.baseUrl,
    localResumeStageStatus: localManifest ? `EXECUTED(${localManifest.resumes?.length ?? 0})` : 'NO_LOCAL_MANIFEST',
    total: results.length,
    passed,
    passRate: results.length > 0 ? Number((passed / results.length).toFixed(4)) : null,
    results,
  }
  writeFileSync(join(args.out, 'fullchain-live-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf-8')

  const mdLines = [
    '# 2027 届 AI 产品经理全链路 Live 测评报告',
    '',
    `- 执行时间：${report.executedAt}`,
    `- 本地真实简历接入状态：${report.localResumeStageStatus}`,
    `- 总通过率：${passed}/${results.length} (${report.passRate !== null ? (report.passRate * 100).toFixed(1) + '%' : 'N/A'})`,
    '',
    '| 用例 | 阶段 | 结果 | 耗时 (ms) | 校验明细 |',
    '| :--- | :--- | :--- | ---: | :--- |',
    ...results.map((r) => `| ${r.caseId} | ${r.stage} | ${r.pass ? 'PASS' : 'FAIL'} | ${r.elapsedMs ?? '-'} | ${JSON.stringify(r.checks ?? r.error)} |`),
  ]
  writeFileSync(join(args.out, 'fullchain-live-report.md'), mdLines.join('\n') + '\n', 'utf-8')
  console.log(`LIVE_DONE: ${passed}/${results.length} passed -> ${args.out}`)
  // 不要在这里 process.exit：Windows + Node 24 下 fetch keep-alive socket 仍在关闭时会触发
  // libuv 断言（exit code 3221226505），即使 6/6 全过也会被调用方当成崩溃。设 exitCode 让进程自然退出。
  process.exitCode = passed === results.length && results.length > 0 ? 0 : 3
}

main()
