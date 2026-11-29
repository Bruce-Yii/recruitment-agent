// Issue #127 · PR-5：上线后用户进化评测闭环（将生产真实人工纠偏 / 撤回 / G3 护栏异常自动脱敏沉淀为回归用例）。
// 打通“开发期评测 -> 上线后真实使用反馈反哺测试集”的双闭环，严守 R7（自动抹除真实手机号/邮箱/身份证）。

export interface CriterionOverrideSignal {
  readonly id: string
  readonly criterionKey: string
  readonly originalState: string
  readonly humanState: string
  readonly rationale: string
  readonly createdAt: string
}

export interface UndoLogSignal {
  readonly id: string
  readonly actionType: string
  readonly reason: string
  readonly createdAt: string
}

export interface G3AnomalySignal {
  readonly id: string
  readonly guardrail: 'quote_faithfulness' | 'decision_undo_rate' | 'interview_rework_rate'
  readonly summary: string
  readonly observedAt: string
}

export interface HarvestedEvolutionCase {
  readonly caseId: string
  readonly sourceKind: 'criterion_override' | 'undo_log' | 'g3_anomaly'
  readonly sourceId: string
  readonly targetEvalPoint: 'P2_ScreeningThreeState' | 'P5_DecisionAndTrace' | 'P6_ChatAndPersonTrajectory'
  readonly scrubbedSummary: string
  readonly piiRedacted: boolean
  readonly harvestedAt: string
}

const PHONE_RE = /(?<!\d)(?:\+?86[-\s]?)?1[3-9]\d{9}(?!\d)/g
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const ID_CARD_RE = /(?<!\d)\d{17}[\dXx](?!\d)/g

/** 强制 R7 脱敏：沉淀为长期回归用例前自动抹除真实手机号、邮箱与 18 位身份证号。 */
export function scrubPiiForEvolution(text: string): { readonly text: string; readonly redacted: boolean } {
  let out = text
  out = out.replace(PHONE_RE, '[REDACTED_PHONE]')
  out = out.replace(EMAIL_RE, '[REDACTED_EMAIL]')
  out = out.replace(ID_CARD_RE, '[REDACTED_ID]')
  return { text: out, redacted: out !== text }
}

export function harvestProductionFeedbackToEvalCases(input: {
  readonly overrides: readonly CriterionOverrideSignal[]
  readonly undos: readonly UndoLogSignal[]
  readonly g3Anomalies: readonly G3AnomalySignal[]
  readonly existingSourceIds?: ReadonlySet<string>
}): readonly HarvestedEvolutionCase[] {
  const seen = new Set<string>(input.existingSourceIds ?? [])
  const out: HarvestedEvolutionCase[] = []

  for (const ov of input.overrides) {
    if (seen.has(ov.id) || ov.originalState === ov.humanState) continue
    seen.add(ov.id)
    const scrubbed = scrubPiiForEvolution(
      `[初筛纠偏] 维度 ${ov.criterionKey}：${ov.originalState} -> ${ov.humanState}；理由：${ov.rationale}`,
    )
    out.push({
      caseId: `EVOL-OV-${ov.id.slice(0, 8)}`,
      sourceKind: 'criterion_override',
      sourceId: ov.id,
      targetEvalPoint: 'P2_ScreeningThreeState',
      scrubbedSummary: scrubbed.text,
      piiRedacted: scrubbed.redacted,
      harvestedAt: ov.createdAt,
    })
  }

  for (const u of input.undos) {
    if (seen.has(u.id)) continue
    seen.add(u.id)
    const scrubbed = scrubPiiForEvolution(`[操作撤回] 动作 ${u.actionType}；撤回原因：${u.reason}`)
    out.push({
      caseId: `EVOL-UNDO-${u.id.slice(0, 8)}`,
      sourceKind: 'undo_log',
      sourceId: u.id,
      targetEvalPoint: u.actionType.includes('decision') ? 'P5_DecisionAndTrace' : 'P6_ChatAndPersonTrajectory',
      scrubbedSummary: scrubbed.text,
      piiRedacted: scrubbed.redacted,
      harvestedAt: u.createdAt,
    })
  }

  for (const g of input.g3Anomalies) {
    if (seen.has(g.id)) continue
    seen.add(g.id)
    const scrubbed = scrubPiiForEvolution(`[G3 护栏异常] ${g.guardrail}：${g.summary}`)
    out.push({
      caseId: `EVOL-G3-${g.id.slice(0, 8)}`,
      sourceKind: 'g3_anomaly',
      sourceId: g.id,
      targetEvalPoint: g.guardrail === 'quote_faithfulness' ? 'P2_ScreeningThreeState' : 'P5_DecisionAndTrace',
      scrubbedSummary: scrubbed.text,
      piiRedacted: scrubbed.redacted,
      harvestedAt: g.observedAt,
    })
  }

  return out
}
