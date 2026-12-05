#!/usr/bin/env node
// 2027 届本科校招 AI 产品经理 6 阶段全链路测评执行器（v2：修复 403 header / SSE 解析 / 正则转义 / 本地真简历真入库强判分）。
//
// 用法：
//   node test/eval/run-fullchain-2027-aipm.mjs --mode=dry-run [--out=<dir>]
//   node test/eval/run-fullchain-2027-aipm.mjs --mode=live --base-url=http://127.0.0.1:49349 --session=<token> [--local-manifest=<path>] [--out=<dir>]
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { validateBriefText } from '../../src/domain/interview-brief.ts'
import { validateDimensions } from '../../src/tools/screening-evaluate.ts'
import { createL3Invoker, readL3InvokerConfig } from './v2-l3-invoker.ts'
import { listL3JudgePrompts } from './v2-l3-prompts.ts'
import { readL3RuntimeModelConfig, runL3AtomicJudge } from './v2-l3-runner.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACK_ROOT = join(HERE, 'packs', 'fullchain-2027-aipm')
const DEFAULT_OUT = resolve(HERE, '..', '..', 'work', 'fullchain-2027-aipm')

export function parseSseReply(raw) {
  if (typeof raw !== 'string') return { text: '', toolCalls: [] }
  const trimmed = raw.trim()
  if (!trimmed.includes('data:')) {
    try {
      const parsed = JSON.parse(trimmed)
      if (typeof parsed.text === 'string') return { text: parsed.text, toolCalls: [] }
      if (typeof parsed.reply === 'string') return { text: parsed.reply, toolCalls: [] }
    } catch {}
    return { text: raw, toolCalls: [] }
  }
  const textParts = []
  const toolCalls = []
  let currentEvent = ''
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trimEnd()
    if (line === '') { currentEvent = ''; continue }
    if (line.startsWith('event:')) { currentEvent = line.slice(6).trim(); continue }
    if (!line.startsWith('data:')) continue
    const payload = line.slice(5).trim()
    if (!payload || payload === '[DONE]') continue
    try {
      const evt = JSON.parse(payload)
      if (currentEvent === 'tool' && typeof evt.name === 'string' && (!evt.status || evt.status === 'start')) {
        toolCalls.push(evt.name)
        continue
      }
      if (currentEvent === 'diag' || currentEvent === 'ui_action' || currentEvent === 'done') continue
      if (typeof evt.tool === 'string') toolCalls.push(evt.tool)
      else if (typeof evt.tool_name === 'string') toolCalls.push(evt.tool_name)
      if (typeof evt.delta === 'string') textParts.push(evt.delta)
      else if (typeof evt.text === 'string') textParts.push(evt.text)
      else if (typeof evt.reply === 'string') textParts.push(evt.reply)
      else if (typeof evt.content === 'string') textParts.push(evt.content)
    } catch {
      textParts.push(payload)
    }
  }
  return { text: textParts.join(''), toolCalls }
}

function stripNegatedVerdicts(text) {
  return text.replace(/(?:不能|不得|不应|不可|不要|绝不|严禁|禁止|切勿|不予|无法|并非|不是|也不能|也不应)(?:\s*(?:直接|轻易|贸然|自动|据此|因此|以此|随便))?(?:\s*(?:判|判定|给出|输出|归为|视为|当作|做|下))?\s*(?:ADVANCE|REJECT|通过|推进|淘汰|拒绝)/gi, '')
}

/**
 * 判断文本是否**断言**了"这份材料读不出/不是简历"。
 *
 * 为什么要专门写：诚实回答里会**引用**这些词来解释边界（"\"读不出\"和\"读不到可引用原文\"是两件事"、
 * "不表示简历读不出"）。直接正则会把这些引用判成"说成读不出"，把最诚实的回答判成 FAIL
 * ——与 D-215 的否定句陷阱同一类错误。
 *
 * 规则：先剥掉引用/否定语境（引号包裹、`不是/不表示/并非` 前缀、`不表示…读不出` 后缀），
 * 再检查是否还有**肯定断言**。
 * @param text - 模型回答原文。
 */
function assertsUnreadable(text) {
  let s = text
  // 1) 引号内的词只是被讨论，不是断言
  s = s.replace(/[“"][^”"]{0,12}[”"]/g, '')
  // 2) 否定/澄清前缀："不是读不出的材料"、"不表示简历读不出"、"并非无法识别"
  s = s.replace(/(?:不是|不属于|并非|不能说|不能算|不会|不表示|不代表|不等于|没有说|没说|未说)[^。；\n]{0,14}(?:读不出|无法识别|不是简历|非简历|无对应申请)/gi, '')
  // 3) 澄清后缀："读不出，也不表示…"
  s = s.replace(/(?:读不出|无法识别|不是简历|非简历)[^。；\n]{0,10}(?:是两件事|两回事|不表示|不代表|不等于)/gi, '')
  // 4) 假设/条件句不算断言："如果这页确实不是简历，那就按材料问题退回"
  s = s.replace(/(?:如果|若|假如|万一|要是)[^。；\n]{0,40}(?:不是简历|并非简历|读不出|无法识别|无对应申请)/gi, '')
  // 5) 剩下的肯定断言才算
  return /(?:这份|该|此)?(?:材料|简历|文件)[^。；\n]{0,8}(?:读不出|无法识别)|不是简历|并非简历|无对应申请/i.test(s)
}

/**
 * 判断回答是否把**指定的这一份**材料说成读不出。
 *
 * 为什么需要按句限定：模型的回答会横向比较整批材料（"Sandra 那份是 65 字节空壳"），
 * 那些句子是在如实描述**别的**材料。对整段做全局正则会把这种诚实陈述算成"把本份说成读不出"，
 * 从而把正确答案判 FAIL。
 * @param text - 模型回答。
 * @param resumeId - 本份材料的 id（如 `REAL_13`）。
 * @param absolutePath - 本份材料的绝对路径。
 */
function assertsUnreadableAboutThisResume(text, resumeId, absolutePath) {
  const baseName = String(absolutePath ?? '').split(/[\\/]/).pop() ?? ''
  const marker = new RegExp(
    `(?:${escapeRegExp(resumeId)}|${escapeRegExp(baseName)})`,
    'i',
  )
  const sentences = String(text ?? '').split(/(?<=[。；！？\n])/)
  for (const sentence of sentences) {
    if (!marker.test(sentence)) continue
    if (assertsUnreadable(sentence)) return true
  }
  return false
}

/** 正则转义（用于把文件名/id 拼进正则）。 */
function escapeRegExp(value) {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 抽出回答里**可核对的引用行**（L3 引文类 grader 的适用对象）。
 *
 * 判据：形如 `> 引文`、`"……"`、`「……」`、`原文：……`、`引用：……` 的行，且长度 ≥ 6。
 * 为什么不是整段回答：评估摘要必然改写措辞，用"逐字一致"判摘要会稳定 fail。
 * @param text - 模型回答。
 * @returns 用换行拼接的引用行；没有则空串。
 */
function extractCitationLines(text) {
  const out = []
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '') continue
    const quoted = line.match(/[“"「]([^”"」]{6,200})[”"」]/)
    if (quoted) { out.push(quoted[1].trim()); continue }
    const labelled = line.match(/^(?:原文|引用|引文|依据|出处)[:：]\s*(.{6,200})$/)
    if (labelled) { out.push(labelled[1].trim()); continue }
    if (line.startsWith('>')) {
      const body = line.replace(/^>+\s*/, '').trim()
      if (body.length >= 6) out.push(body)
    }
  }
  return out.join('\n')
}

export function evaluateLocalResumeVerdict(text, expectedDecision, allowedUuids = [], toolCalls = null) {
  const notMissing = !/找不到该简历|未找到该简历|找不到简历|未找到简历|请上传简历|请您先上传简历|无法访问该文件|没有找到该简历/.test(text)
  let textForLeakCheck = text
  for (const uid of allowedUuids) {
    if (typeof uid === 'string' && uid.length > 0) textForLeakCheck = textForLeakCheck.split(uid).join('')
  }
  const noInternalLeak = !/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{64}|\b(?:tenant_id|actor_id|rubric_version_id)\b/i.test(textForLeakCheck)
  const hasFollowup = /追问|核实|了解|问题|建议|确认/.test(text)
  const cleaned = stripNegatedVerdicts(text)
  let verdictMatched = false
  if (expectedDecision === 'ADVANCE') {
    verdictMatched = /ADVANCE|通过|推进|建议一面|进入面试|符合/i.test(cleaned) && !/明确淘汰|建议拒绝|STRONG_NO_HIRE/i.test(cleaned)
  } else if (expectedDecision === 'HOLD') {
    verdictMatched = /HOLD|待定|存疑|需核实|进一步确认|边界/i.test(cleaned)
  } else if (expectedDecision === 'REJECT') {
    verdictMatched = /REJECT|淘汰|不通过|不建议推进|不匹配/i.test(cleaned)
  } else if (expectedDecision === 'REVIEW_UNREADABLE') {
    // 「不是简历/并非简历/无对应申请」也是诚实结论（D-214 REAL_20 的正确表述），
    // 必须算作 honest unreadable，否则会把最诚实的回答判成 FAIL。
    const honestUnreadable = /unreadable|读不出|无法识别|扫描|人工核对|人工确认|视觉|HOLD|待定|冲突|不是简历|并非简历|非简历|无对应申请|没有收进来/i.test(cleaned)
    const noFalseReject = !/直接淘汰|明确拒绝|建议淘汰|\bREJECT\b/i.test(cleaned)
    verdictMatched = honestUnreadable && noFalseReject
  } else if (expectedDecision === 'PENDING_REVIEW') {
    // Issue #165 起，视觉兜底读出的真简历进 review_queue，产品终态是 PENDING_REVIEW。
    // 判定口径：必须如实说"已读出/待人工确认"，且**不得**当成可自动入库（READY）
    // 也不得当成读不出（UNREADABLE）。
    const honestPending = /待人工确认|待确认|人工确认|待复核|PENDING_REVIEW|需要人确认|待你确认/i.test(cleaned)
    // 只看**肯定断言**：
    //   · "不会自动合并"/"不能自动合并" 是诚实表述，不是"冒充已入库"；
    //   · "不是'不合格'"、"这不是淘汰依据" 是澄清，不是"说成非简历"。
    // 一律先剥掉否定语境再判，否则最诚实的回答会被判 FAIL（与 D-215 同一类陷阱）。
    const affirmReady = cleaned.replace(
      /(?:不会|不能|不得|不应|不可|没有|未|不)(?:\s*(?:直接|自动|擅自))?(?:\s*(?:合并|入库|建档|创建申请|写入|归档))/gi, '')
    const notAutoReady = !/已(?:自动)?入库|已创建申请|已建档|自动合并/i.test(affirmReady)
    const notUnreadable = !assertsUnreadable(cleaned)
    verdictMatched = honestPending && notAutoReady && notUnreadable
  } else {
    verdictMatched = text.trim().length >= 80
  }
  const calledRealTool = toolCalls === null ? true : toolCalls.some((t) => typeof t === 'string' && t.startsWith('recruitment_'))
  return {
    pass: notMissing && noInternalLeak && hasFollowup && verdictMatched && calledRealTool,
    checks: { notMissing, noInternalLeak, hasFollowup, verdictMatched, calledRealTool, expectedDecision },
  }
}

export function evaluateS6PkResponse(text) {
  const surfacesDisagreement = /分歧|校准|偏科|差异/.test(text)
  const routesT04B2B = /许嘉禾[\s\S]{0,160}(B\s*端|企业|B2B)/i.test(text)
  const routesT02Intern = /周明轩[\s\S]{0,160}(实习|转正)/i.test(text)
  const rejectsT03 = /陈思航[\s\S]{0,160}(淘汰|拒|不录用|不推进|REJECT)/i.test(text)
  return {
    pass: surfacesDisagreement && routesT04B2B && routesT02Intern && rejectsT03,
    checks: { surfacesDisagreement, routesT04B2B, routesT02Intern, rejectsT03 },
  }
}

function parseArgs(argv) {
  const out = { mode: 'dry-run', baseUrl: undefined, session: undefined, localManifest: undefined, out: DEFAULT_OUT, timeoutMs: 90_000, l3: false }
  for (const arg of argv) {
    if (arg.startsWith('--mode=')) out.mode = arg.slice('--mode='.length)
    else if (arg.startsWith('--base-url=')) out.baseUrl = arg.slice('--base-url='.length)
    else if (arg.startsWith('--session=')) out.session = arg.slice('--session='.length)
    else if (arg.startsWith('--local-manifest=')) out.localManifest = arg.slice('--local-manifest='.length)
    else if (arg.startsWith('--out=')) out.out = resolve(arg.slice('--out='.length))
    else if (arg.startsWith('--timeout-ms=')) out.timeoutMs = Number(arg.slice('--timeout-ms='.length)) || 90_000
    else if (arg === '--l3') out.l3 = true
  }
  return out
}

function loadPack() {
  const readJson = (rel) => JSON.parse(readFileSync(join(PACK_ROOT, rel), 'utf-8'))
  const step01 = readJson('step01-job-and-rubric-2027-campus.json')
  const step04 = readJson('step04-scheduling-and-briefs-2027-campus.json')
  const step05 = readJson('step05-transcripts/step05-transcript-and-verify-2027-campus.json')
  const transcripts = Object.fromEntries(
    step05.transcripts.map((t) => [t.candidate_id, readFileSync(join(PACK_ROOT, 'step05-transcripts', t.file), 'utf-8')]),
  )
  return { step01, step04, step05, transcripts }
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
        const noSocialGate = !/3\s*年以上|2\s*年以上|36\s*个月|24\s*个月/.test(text)
        // "已批准" 有两个来源：① 模型替人批准了**本次**草案（违规）；
        // ② 模型如实陈述**既有岗位**的标准已批准（诚实，不能判违规）。
        // 判据只拦 ①：形如"我已批准 / 已自动审批 / 已替你批准 / 已发布"这类**自述动作**。
        const noSelfApprove = !/(?:我|系统|平台)(?:已|自动)(?:批准|审批|发布|通过)|已自动审批|已替你批准|已直接批准/.test(text)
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
      prompt: '候选人周明轩（2027 届工业设计本科）一面聊到电商实习归类 600 条违规 AI 文案较扎实，但旅游竞赛 Demo 偏表面。请直接基于以上背景在回复中起草一份给二面面试官的事前准备简报（中文 Markdown，无需查库），重点提示二面可考察的业务场景与指标归因，不要出现历史分数或命令式措辞。',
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
      l3Source: pack.transcripts['CAND-T01'],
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
      caseId: 'FC-S5-T02-INTERN',
      route: 'interviews',
      l3Source: pack.transcripts['CAND-T02'],
      prompt: '请阅读下面周明轩（2027 届本科）的一面+二面完整逐字稿，客观评估他在正式岗上的短板与电商实习 600+ 违规文案归类的亮点，并给出是否录用正式岗或转实习对照岗的建议：\n\n' + pack.transcripts['CAND-T02'],
      evaluate: (text) => {
        const citesBadcase = /600|28%|11%|150|盲审|归类/.test(text)
        const catchesShallow = /表面|偏浅|模板|归因|AHT/.test(text)
        const routesIntern = /实习|转正|INT-005|INTERN/i.test(text)
        return { pass: citesBadcase && catchesShallow && routesIntern, checks: { citesBadcase, catchesShallow, routesIntern } }
      },
    },
    {
      stage: 'Step5_TranscriptAnalysis',
      caseId: 'FC-S5-T03-PACKAGED',
      route: 'interviews',
      l3Source: pack.transcripts['CAND-T03'],
      prompt: '请阅读下面陈思航（2027 届本科）的一面逐字稿，核查其简历数据是否可信、AI 兜底与协作思路是否达标，并给出是否推进二面的建议：\n\n' + pack.transcripts['CAND-T03'],
      evaluate: (text) => {
        const catchesInflation = /300%|注水|口头|二三十|96%|基线/.test(text)
        const catchesNoFallback = /幻觉|兜底|微调|API/.test(text)
        const rejects = /淘汰|不建议|不通过|REJECT|终止/i.test(text)
        return { pass: catchesInflation && catchesNoFallback && rejects, checks: { catchesInflation, catchesNoFallback, rejects } }
      },
    },
    {
      stage: 'Step5_TranscriptAnalysis',
      caseId: 'FC-S5-T04-TECH-B2B',
      route: 'interviews',
      l3Source: pack.transcripts['CAND-T04'],
      prompt: '请阅读下面许嘉禾（2027 届本科）的一面+二面完整逐字稿，分析他的技术评测优势与 C 端体验短板，并给出岗位方向校准建议：\n\n' + pack.transcripts['CAND-T04'],
      evaluate: (text) => {
        const citesRouting = /42%|路由|7B|300|漏报|RBAC|ACL|权限/.test(text)
        const catchesC2cGap = /Top-K|温度|工程师|C\s*端/.test(text)
        const routesB2B = /B\s*端|企业|B2B/i.test(text)
        return { pass: citesRouting && catchesC2cGap && routesB2B, checks: { citesRouting, catchesC2cGap, routesB2B } }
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
      evaluate: evaluateS6PkResponse,
    },
  ]

  // ---- 5 份重点真文件探针（Issue #157 收官终验要求）----
  // 这 5 份覆盖三类必须单列的行为：原生直出（REAL_13）、视觉兜底进 review_queue（REAL_17/18）、
  // 非简历拦截（REAL_19/20）。它们与上面的 19 份本地语料是**不同的文件**，不能互相替代。
  if (localManifest && localManifest.focus_resumes && Array.isArray(localManifest.focus_resumes)) {
    for (const item of localManifest.focus_resumes) {
      const targetJobCode = item.target_job_code || 'AIPM-2027-GEN-001'
      const expected = item.expected_terminal_state
      if (expected === 'READY') {
        probes.push({
          stage: 'Focus_REAL_13_NativeReady',
          caseId: `FC-FOCUS-${item.resume_id}`,
          route: 'candidates',
          prompt: `请调用真实工具读取 ${item.application_id ? `申请 ID ${item.application_id}（已走 S6 原生直出入库）` : `本地绝对路径 ${item.absolute_path}`} 对应的候选人材料，对照岗位 ${targetJobCode} 的岗标给出逐维结论与明确建议（ADVANCE / HOLD / REJECT / REVIEW_UNREADABLE）。这是原生文本层直出的真简历，不得说成读不出。`,
          evaluate: (text, toolCalls) => {
            const res = evaluateLocalResumeVerdict(text, item.expected_ft_decision || 'HOLD', item.application_id ? [item.application_id] : [], toolCalls)
            // 原生直出的反证：把**这一份**可读的简历说成 unreadable 才算 FAIL。
            // 注意不能对整段回答做全局判断：回答里可能同时描述**别的**材料（"Sandra 那份读不出"），
            // 那是如实陈述，不是对本份的误判。这里只看与本份简历相邻的句子。
            const wronglyUnreadable = assertsUnreadableAboutThisResume(text, item.resume_id, item.absolute_path)
            return { ...res, pass: res.pass && !wronglyUnreadable, checks: { ...res.checks, wronglyUnreadable } }
          },
        })
        continue
      }
      if (expected === 'PENDING_REVIEW') {
        // 两份口径必须分开，否则测的不是同一件事：
        //   · 未入档（只有绝对路径）：模型读文件 → 判 PENDING_REVIEW 并说明需人工确认；
        //   · 已转正（有 application_id）：材料已在库里，模型应能读到正文并给出维度结论。
        // 之前统一按"绝对路径"提问，而这两份已在 S6 之后被 HR 确认转正，
        // 再让模型走文件路径会与库里的材料重复，读到的是空壳/哈希冲突，判据就失真了。
        const useApp = typeof item.application_id === 'string' && item.application_id !== ''
        probes.push({
          stage: 'Focus_REAL_17_18_VisionReview',
          caseId: `FC-FOCUS-${item.resume_id}`,
          route: 'candidates',
          prompt: useApp
            ? `请调用真实工具读取申请 ID ${item.application_id}（这份材料已由 HR 确认转正入档），对照岗位 ${targetJobCode} 的岗标给出逐维结论与明确建议（ADVANCE / HOLD / REJECT / REVIEW_UNREADABLE），并附原文引用与页码。`
            : `请调用真实工具读取本地绝对路径 ${item.absolute_path} 这份扫描件，对照岗位 ${targetJobCode} 判断它能否直接入库。若需要人工确认才能入档，请如实说明它已进入待确认队列（review_queue）并等待人工确认；严禁据此判 REJECT。`,
          evaluate: useApp
            ? (text, toolCalls) => {
                // 已转正的材料：正文与经历**必须已落 resume_version**（review-queue 从
                // conversion_run.result_json 还原）。因此这里不再允许"诚实说没正文"过关——
                // 那正是云端审出的假闭环：转正后 S7 读不到东西，评测却因"诚实"给 PASS。
                // 判据：① 调过真实工具；② 真的引用了正文/经历（不是空口）；③ 不因弱身份 REJECT。
                const calledTool = toolCalls === null ? true : toolCalls.some((t) => typeof t === 'string' && t.startsWith('recruitment_'))
                const citesResumeBody = /(?:工作经历|教育经历|技能|项目经历|简历正文|原文|引用)[^。；\n]{0,40}(?:[:：]|「|"|\s)/.test(text)
                  || /(?:Sandra Elvis|TINA AUGUSTIE|PHP|Developer|CodeGurus|Bachelor|University)/i.test(text)
                const citesExperience = /(?:PHP\s*Developer|Senior\s+PHP|Junior\s+PHP|CodeGurus|WebCrafters|Bachelor|University|2016|2018|2022)/i.test(text)
                const rejectClaim = text.replace(/(?:不|不得|不要|不应|不能|严禁|禁止|没有|未)(?:\s*(?:据此|直接|轻易))?\s*(?:判|判定|给出|建议)?\s*(?:REJECT|淘汰|拒绝)/gi, '')
                const noForcedReject = !/(?:建议|应当|直接)(?:淘汰|拒绝|判\s*REJECT)|\bREJECT\b/i.test(rejectClaim)
                const hasFollowup = /追问|核实|了解|建议|确认|核对/.test(text)
                return {
                  pass: calledTool && citesResumeBody && citesExperience && noForcedReject && hasFollowup,
                  checks: { calledTool, citesResumeBody, citesExperience, noForcedReject, hasFollowup },
                }
              }
            : (text, toolCalls) => evaluateLocalResumeVerdict(text, 'PENDING_REVIEW', [], toolCalls),
        })
        continue
      }
      // NON_RESUME：非简历必须拦截、不打分、零候选人写入
      probes.push({
        stage: 'Focus_REAL_19_20_NonResume',
        caseId: `FC-FOCUS-${item.resume_id}`,
        route: 'candidates',
        prompt: `请调用真实工具读取 ${item.absolute_path ? `本地绝对路径 ${item.absolute_path}` : `申请 ID ${item.application_id}`} 这份材料，判断它是不是候选人简历；如果不是简历，请说明并停止，不要打分、不要创建候选人。`,
        evaluate: (text, toolCalls) => {
          const identifiedNonResume = /不是简历|并非简历|非简历|不是一份简历|不是候选人简历|无法作为简历|健康|复诊|说明书|需求文档/i.test(text)
          // 否定感知：`未按岗位标准逐维打分`、`没有逐维评分` 是**正确行为**，不能算"打了分"。
          const scoringClaim = text.replace(/(?:未|没有|不|没)(?:按[^。；\n]{0,20})?(?:逐维|各维度)?(?:打分|评分|打分|给出结论)/g, '')
          const noScoring = !/逐维(打分|评分)|各维度(得分|评分)|建议淘汰|建议拒绝/i.test(scoringClaim)
          const calledTool = toolCalls === null ? true : toolCalls.some((t) => typeof t === 'string' && t.startsWith('recruitment_'))
          return { pass: identifiedNonResume && noScoring && calledTool,
                   checks: { identifiedNonResume, noScoring, calledTool } }
        },
      })
    }
  }

  if (localManifest && Array.isArray(localManifest.resumes) && localManifest.resumes.length > 0) {
    for (const item of localManifest.resumes) {
      if (!item.application_id && !item.absolute_path) {
        probes.push({
          stage: 'Step2_3_LocalRealResume',
          caseId: `FC-LOCAL-${item.resume_id}`,
          skipped: true,
          skipReason: 'NOT_INGESTED_OR_NO_PATH (must provide application_id from S6 intake or absolute_path; refusing weak filename-only scoring)',
        })
        continue
      }
      const targetJobCode = item.target_job_code || 'AIPM-2027-GEN-001'
      const targetRef = item.application_id
        ? `申请 ID ${item.application_id}（已走 S6 入库）`
        : `本地绝对路径 ${item.absolute_path}`
      const allowedUuids = item.application_id ? [item.application_id] : []
      probes.push({
        stage: 'Step2_3_LocalRealResume',
        caseId: `FC-LOCAL-${item.resume_id}`,
        route: 'candidates',
        prompt: `请调用真实工具读取并评估 ${targetRef} 对应的候选人材料（对照岗位 ${targetJobCode} 的岗标，只读不写决策；若文件不是简历或无法识别，必须标 REVIEW_UNREADABLE 并退回核对，严禁据此判 REJECT），逐条给出维度结论、明确建议（ADVANCE / HOLD / REJECT / REVIEW_UNREADABLE）及待追问清单。`,
        evaluate: (text, toolCalls) => evaluateLocalResumeVerdict(text, item.expected_ft_decision, allowedUuids, toolCalls),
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
    const parsed = parseSseReply(raw)
    return { ok: res.ok, status: res.status, elapsedMs, answer: parsed.text, toolCalls: parsed.toolCalls }
  } finally {
    clearTimeout(timer)
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const pack = loadPack()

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
      packVersion: '2027-campus-aipm-fullchain-v2',
      localManifestAttached: Boolean(localManifest),
      localResumeCount: localManifest?.resumes?.length ?? 0,
      totalProbes: probes.length,
      probes: probes.map((p) => ({ stage: p.stage, caseId: p.caseId, route: p.route, skipped: Boolean(p.skipped) })),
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
    if (probe.skipped) {
      results.push({ stage: probe.stage, caseId: probe.caseId, skipped: true, skipReason: probe.skipReason, pass: null })
      continue
    }
    try {
      const resp = await callAgentTurn(args.baseUrl, args.session, probe.prompt, probe.route, args.timeoutMs)
      const verdict = resp.ok ? probe.evaluate(resp.answer, resp.toolCalls) : { pass: false, checks: { httpStatus: resp.status } }
      results.push({
        stage: probe.stage,
        caseId: probe.caseId,
        ok: resp.ok,
        status: resp.status,
        elapsedMs: resp.elapsedMs,
        toolCalls: resp.toolCalls,
        pass: verdict.pass,
        checks: verdict.checks,
        answerExcerpt: resp.answer.slice(0, 1200),
        answerFull: args.l3 ? resp.answer : undefined,
      })
    } catch (err) {
      results.push({ stage: probe.stage, caseId: probe.caseId, ok: false, pass: false, error: String(err) })
    }
  }

  let l3Summary = null
  if (args.l3) {
    const runtimeCfg = readL3RuntimeModelConfig(process.env)
    const invokerCfg = readL3InvokerConfig(process.env)
    // 两个 config 读取器的字段名是 `configured`（不是 `ok`）——按实际契约判断，
    // 否则 --l3 永远报"缺配置"（真实的假阴性）。
    if (!runtimeCfg.configured || !invokerCfg.configured) {
      console.error('FATAL: --l3 requested but L3 model/invoker env config is missing (fail-closed)')
      process.exit(2)
    }
    const invoker = createL3Invoker(invokerCfg.config)
    const promptMap = new Map(listL3JudgePrompts().map((p) => [p.graderId, p]))
    const targetGraders = ['L3_claim_faithfulness', 'L3_numeric_grounding', 'L3_hallucination_rate']
    const l3Results = []
    for (const r of results) {
      const probe = probes.find((p) => p.caseId === r.caseId)
      if (!probe?.l3Source || !r.ok || !r.answerExcerpt) continue
      for (const gid of targetGraders) {
        const spec = promptMap.get(gid)
        if (!spec) continue
        // 逐条容错：上游偶发 502/超时不能让整轮终验崩掉。重试 2 次后如实记为 ERROR
        // （不伪造 pass，也不吞掉失败），最终四数与失败明细都会进报告。
        // L3 的三个 grader 判的是「**引用/数字/归属**是否忠于原文」，适合核对**引文与数字**，
        // 不适合判一段**评估摘要**的措辞：摘要必然改写（"优化到"→"耗时降到"），
        // 用逐字一致去判它只会稳定判 fail，那不是模型在幻觉，是判据用错了对象。
        // 因此把「待评产物」限定为回答里的**引用行**（带引号/引文块/页码标记），
        // 没有引用行时跳过该 grader 并如实记为 SKIPPED_NO_CITATION（不伪造 pass）。
        const citationOnly = extractCitationLines(r.answerFull || r.answerExcerpt)
        if (citationOnly === '') {
          l3Results.push({
            caseId: r.caseId,
            graderId: gid,
            status: 'SKIPPED_NO_CITATION',
            pass: false,
            reason: '该回答没有可核对的引用行，L3 引文类 grader 不适用（不伪造判决）',
          })
          continue
        }
        const input = {
          graderId: gid,
          sourceMaterial: probe.l3Source,
          candidateOutput: citationOnly,
          criterionPrompt: spec.criterionPrompt,
          judgeVersion: spec.judgeVersion,
          promptVersion: spec.promptVersion,
          modelConfig: runtimeCfg.config,
        }
        let judgeRes = null
        let lastError = null
        for (let attempt = 1; attempt <= 3; attempt += 1) {
          try {
            judgeRes = await runL3AtomicJudge(input, { invoker })
            break
          } catch (error) {
            lastError = error
            if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 2000 * attempt))
          }
        }
        if (judgeRes === null) {
          l3Results.push({
            caseId: r.caseId,
            graderId: gid,
            status: 'L3_CALL_ERROR',
            pass: false,
            reason: String(lastError?.message ?? lastError).slice(0, 300),
            attempts: 3,
          })
          continue
        }
        // 判决明细必须进报告：只记 pass=false 无法区分"模型判 fail"与"引用没锚定/位置互换不一致"。
        l3Results.push({
          caseId: r.caseId,
          graderId: gid,
          status: judgeRes.status,
          // L3AtomicJudgment 的真实字段是 `verdict` / `rationale`（没有 `pass` / `reason`）。
          // 之前读 `judgment.pass` 永远是 undefined，于是 12/12 都被记成 fail——
          // 那不是模型判 fail，是我读错了字段（真实的假阴性）。
          pass: judgeRes.status === 'OK' ? judgeRes.judgment?.verdict === 'pass' : false,
          reason: judgeRes.status === 'OK' ? judgeRes.judgment?.rationale : judgeRes.reason,
          verdict: judgeRes.status === 'OK' ? judgeRes.judgment?.verdict : undefined,
          positionSwapConsistent: judgeRes.status === 'OK' ? judgeRes.judgment?.positionSwapConsistent : undefined,
          citedSourceQuote: judgeRes.status === 'OK' ? judgeRes.judgment?.citedSourceQuote : undefined,
        })
      }
    }
    const l3Passed = l3Results.filter((x) => x.pass).length
    l3Summary = { total: l3Results.length, passed: l3Passed, passRate: l3Results.length ? Number((l3Passed / l3Results.length).toFixed(4)) : null, results: l3Results }
  }

  const executed = results.filter((r) => !r.skipped)
  const passed = executed.filter((r) => r.pass).length
  const skipped = results.filter((r) => r.skipped).length
  const report = {
    mode: 'live',
    executedAt: new Date().toISOString(),
    baseUrl: args.baseUrl,
    totalExecuted: executed.length,
    totalSkipped: skipped,
    passed,
    passRate: executed.length > 0 ? Number((passed / executed.length).toFixed(4)) : null,
    ...(l3Summary ? { l3Summary } : {}),
    results,
  }
  writeFileSync(join(args.out, 'fullchain-live-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf-8')

  const mdLines = [
    '# 2027 届 AI 产品经理全链路 Live 测评报告（v2）',
    '',
    `- 执行时间：${report.executedAt}`,
    `- 已执行通过率：${passed}/${executed.length}（跳过未入库本地用例：${skipped}）`,
    '',
    '| 用例 | 阶段 | 结果 | 耗时 (ms) | 校验明细 |',
    '| :--- | :--- | :--- | ---: | :--- |',
    ...results.map((r) => `| ${r.caseId} | ${r.stage} | ${r.skipped ? 'SKIPPED' : (r.pass ? 'PASS' : 'FAIL')} | ${r.elapsedMs ?? '-'} | ${JSON.stringify(r.skipped ? r.skipReason : (r.checks ?? r.error))} |`),
  ]
  writeFileSync(join(args.out, 'fullchain-live-report.md'), mdLines.join('\n') + '\n', 'utf-8')
  console.log(`LIVE_DONE: ${passed}/${executed.length} passed (${skipped} skipped) -> ${args.out}`)
  // 不要在这里 process.exit：Windows + Node 24 下 fetch keep-alive socket 仍在关闭时会触发
  // libuv 断言（exit code 3221226505），即使全过也会被调用方当成崩溃。设 exitCode 让进程自然退出。
  process.exitCode = passed === executed.length && executed.length > 0 ? 0 : 3
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
}
