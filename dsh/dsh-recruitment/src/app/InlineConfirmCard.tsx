import React, { useEffect, useMemo, useState } from 'react';
import { normalizeApplicationDetail, type CandidateCanvasVM } from '../client/normalize-canvas.ts';
import type { ActionView } from '../client/recruiting/view-model.ts';
import {
  blockerTextOf,
  buildDecisionRecordBody,
  buildInterviewScheduleBody,
  buildScreeningDecisionBody,
  buildStageAdvanceBody,
  decisionRecordBlockers,
  describeActionError,
  fetchDecisionFacts,
  newIdempotencyKey,
  postActionSeam,
  postCandidateConstraint,
  postDecisionRecordFacade,
  screeningDecisionBlockers,
  type ActionOutcome,
  type CanvasActionError,
} from '../client/canvas/canvas-actions.ts';
import {
  fetchAppJson,
  type AgentUiModalKind,
  type AgentUiWriteProposal,
} from './api.ts';
import {
  EMAIL_TEMPLATE_KEYS,
  MISSING_INFO_TEXT,
  buildEmailPreviewChatBody,
  buildEmailSendChatBody,
  buildOrgConfigDisableChatBody,
  buildRubricApproveChatBody,
  buildScorecardFormQuery,
  buildScorecardSubmitChatBody,
  findConfigRecordVersion,
  matchEmailTemplateKey,
  selectConfirmDetails,
  type EmailTemplateKey,
} from './chat-confirm-bodies.ts';

export interface InlineConfirmCardProps {
  readonly sid: string;
  readonly proposal: AgentUiWriteProposal;
  readonly onCommitted: () => void;
  readonly onFallbackModal?: (modal: AgentUiModalKind, applicationId: string) => void;
}

type CardState =
  | { readonly kind: 'pending' }
  | { readonly kind: 'submitting' }
  | { readonly kind: 'confirmed'; readonly message: string; readonly timeText: string }
  | { readonly kind: 'cancelled' };

function formatNowHm(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatOutcomeError(outcome: ActionOutcome): string {
  const code = `${outcome.error?.code ?? ''} ${outcome.error?.reasonCode ?? ''}`.toUpperCase();
  if (
    outcome.status === 409 &&
    (code.includes('VERSION') || code.includes('CONFLICT') || code.includes('STALE'))
  ) {
    return '这条记录刚被更新，请刷新后重试。';
  }
  if (
    outcome.status === 409 &&
    (code.includes('DUPLICATE') || code.includes('ALREADY') || code.includes('DECISION_EXISTS'))
  ) {
    return '已处理过，不会重复写入。';
  }
  if (code.includes('SCORECARD_MISSING')) {
    return '还有面试官尚未提交面评，暂时不能提交终审决策。';
  }
  return (
    outcome.error?.message ||
    describeActionError(outcome.error?.code ?? '', outcome.error?.reasonCode ?? '') ||
    '操作未能完成，请稍后重试。'
  );
}

// ---- 新增 4 个 intent 的最小请求助手（与仓内 seam 同 headers；不新造 http 层）----
// 这些端点不在 canvas 的 ActionView 映射里，postActionSeam 无法表达；
// 这里只做同源 JSON + 会话头 + 错误码翻译，body 全部来自 chat-confirm-bodies 的纯函数。
type ChatJsonResult =
  | { readonly ok: true; readonly data: Record<string, unknown> }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly reasonCode: string;
      readonly message: string;
    };

function asJsonRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function withNoWrite(message: string): string {
  return message.includes('没有写入') ? message : `${message}（本次没有写入）`;
}

function formatChatJsonError(
  status: number,
  code: string,
  reasonCode: string,
  rawMessage: string,
): string {
  const upper = `${code} ${reasonCode}`.toUpperCase();
  if (upper.includes('DEMO_ACTOR_UNMAPPED')) {
    return '当前会话还没有绑定招聘身份，请在顶部选择身份后重试（本次没有写入）。';
  }
  if (upper.includes('APPROVAL_NOT_GRANTED') || upper.includes('APPROVAL_UNAVAILABLE')) {
    return '这次人工批准没有通过或等待超时，评分标准没有被批准（本次没有写入）。';
  }
  if (upper.includes('NONCE_EXPIRED') || upper.includes('NONCE_ALREADY_USED')) {
    return '面评表单已过期或已经提交过，请重新打开表单后再试（本次没有写入）。';
  }
  if (status === 409 && /VERSION|CONFLICT|STALE|LOCK/.test(upper)) {
    return '这条记录刚被更新，请刷新页面核对后再试（本次没有写入）。';
  }
  if (status === 409 && /DUPLICATE|ALREADY/.test(upper)) {
    return '已经处理过，不会重复写入。';
  }
  if (status === 403 && /ACTOR_NOT_AUTHORIZED|SAME_ORIGIN/.test(upper)) {
    return '当前身份无权执行这个操作，请切换成招聘负责人后重试（本次没有写入）。';
  }
  if (status === 403 && /NONCE|ACTOR_NOT_INTERVIEWER/.test(upper)) {
    return '面评表单校验未通过，请从右侧弹窗重新打开表单后提交（本次没有写入）。';
  }
  if (upper.includes('CONFIRMATION_REQUIRED')) {
    return '缺少人的确认信息，请在右侧弹窗处理（本次没有写入）。';
  }
  if (upper.includes('ACTOR_OVERRIDE_REJECTED')) {
    return '请求包含服务端派生字段，客户端已拒绝发送；请在右侧弹窗重试（本次没有写入）。';
  }
  const advice = describeActionError(code, reasonCode);
  return withNoWrite(advice || rawMessage || `操作未能完成（HTTP ${status}）`);
}

async function requestChatJson(
  method: 'GET' | 'POST',
  path: string,
  sid: string,
  body?: Record<string, unknown>,
): Promise<ChatJsonResult> {
  if (!sid) {
    return {
      ok: false,
      status: 0,
      code: 'CLIENT_REFUSED',
      reasonCode: 'SESSION_MISSING',
      message: '请先在工作台顶部选择身份，再执行这个操作（本次没有写入）。',
    };
  }
  try {
    const res = await fetch(path, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        Accept: 'application/json',
        'x-recruitment-request': '1',
        'x-dsh-session': sid,
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const raw = await res.text();
    let parsed: Record<string, unknown> = {};
    try {
      parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      // 非 JSON 响应只按状态码兜底。
    }
    if (!res.ok) {
      const err = asJsonRecord(parsed.error);
      const code = textOf(err.code) || textOf(parsed.code);
      const reasonCode = textOf(err.reason_code) || textOf(parsed.reason_code);
      const rawMessage = textOf(err.message) || textOf(parsed.message);
      return {
        ok: false,
        status: res.status,
        code,
        reasonCode,
        message: formatChatJsonError(res.status, code, reasonCode, rawMessage),
      };
    }
    return { ok: true, data: parsed };
  } catch {
    return {
      ok: false,
      status: 0,
      code: 'NETWORK',
      reasonCode: '',
      message: '网络请求失败，请检查连接后重试（本次没有写入）。',
    };
  }
}

function requireLiveAction(
  vm: CandidateCanvasVM,
  key: string,
  fallbackLabel: string,
): { ok: true; action: ActionView } | { ok: false; message: string } {
  const action = vm.actions[key];
  if (!action || !action.available || action.seam === '') {
    return {
      ok: false,
      message: action?.reasonText || action?.pendingText || `当前阶段暂不可执行「${fallbackLabel}」`,
    };
  }
  return { ok: true, action };
}

function computeDurationMinutes(startIso: string, endIso: string): number {
  const s = Date.parse(startIso);
  const e = Date.parse(endIso);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return 60;
  const mins = Math.round((e - s) / 60000);
  return Math.max(15, Math.min(240, mins));
}

export function InlineConfirmCard({
  sid,
  proposal,
  onCommitted,
  onFallbackModal,
}: InlineConfirmCardProps) {
  const [state, setState] = useState<CardState>({ kind: 'pending' });
  const [errorText, setErrorText] = useState<string | null>(null);
  const [blockerText, setBlockerText] = useState<string | null>(null);
  const [checkingFacts, setCheckingFacts] = useState<boolean>(
    proposal.intent === 'decision_record',
  );

  // For final decision proposals, pre-check live application detail (missing scorecards / action availability)
  // alongside decision facts so missing scorecards block honestly and disable submit before click.
  useEffect(() => {
    if (proposal.intent !== 'decision_record') return;
    let active = true;
    setCheckingFacts(true);
    Promise.all([
      fetchAppJson(
        `/recruitment/api/recruiting/applications/${encodeURIComponent(proposal.application_id ?? '')}`,
        sid,
      ),
      fetchDecisionFacts(proposal.application_id ?? '', sid),
    ])
      .then(([rawDetail, res]) => {
        if (!active) return;
        const vm = normalizeApplicationDetail(rawDetail);
        if (vm.missingScorecardNames.length > 0) {
          setBlockerText(
            `还缺 ${vm.missingScorecardNames.join('、')} 的面评，暂时不能提交终审决策。`,
          );
          return;
        }
        const decisionAction = vm.actions.decision_record;
        if (decisionAction && !decisionAction.available) {
          setBlockerText(
            decisionAction.reasonText ||
              decisionAction.pendingText ||
              '当前阶段暂不可提交终审决策。',
          );
          return;
        }
        if (res.probe !== 'READY' || !res.facts) {
          setBlockerText('决策汇总尚未就绪，暂时无法提交终审决策。');
          return;
        }
        const blockers = decisionRecordBlockers(res.facts);
        if (blockers.length > 0) {
          setBlockerText(blockers.map((b) => blockerTextOf(b)).join('；'));
        } else {
          setBlockerText(null);
        }
      })
      .catch(() => {
        if (!active) return;
        setBlockerText('暂时无法校验面评完整状态，请使用弹窗确认。');
      })
      .finally(() => {
        if (active) setCheckingFacts(false);
      });
    return () => {
      active = false;
    };
  }, [proposal.application_id, proposal.intent, sid]);

  const isDanger = useMemo(() => {
    if (proposal.tone === 'danger') return true;
    if (proposal.intent === 'screening_decide' && proposal.payload.decision === 'REJECT') return true;
    if (proposal.intent === 'decision_record' && proposal.payload.final_outcome === 'REJECT') return true;
    return false;
  }, [proposal]);

  const statusText =
    state.kind === 'confirmed'
      ? '已执行'
      : state.kind === 'submitting'
        ? '提交中'
        : blockerText
          ? '无法提交'
          : '待确认';

  if (state.kind === 'cancelled') {
    return (
      <div className="msg-confirm-cancelled" data-testid="app-chat-confirm-card">
        已取消本次建议（{proposal.title}）
      </div>
    );
  }

  const handleConfirm = async () => {
    if (state.kind !== 'pending' || blockerText || checkingFacts) return;
    setErrorText(null);
    setState({ kind: 'submitting' });

    try {
      const appId = proposal.application_id ?? '';
      const p = proposal.payload;

      if (proposal.intent === 'candidate_constraint') {
        const text = (p.constraint_text ?? '').trim();
        const kind = p.constraint_kind === 'HANDOFF' ? 'HANDOFF' : 'PIN';
        if (!text) {
          setErrorText('缺少提醒内容，请在右侧弹窗补充后提交。');
          setState({ kind: 'pending' });
          return;
        }
        await postCandidateConstraint({
          action: kind,
          applicationId: appId,
          text,
          source: 'CHAT',
          confirmationText: proposal.title,
        });
        setState({
          kind: 'confirmed',
          message: kind === 'HANDOFF' ? '已记录下一轮交接提醒' : '已添加置顶约束',
          timeText: formatNowHm(),
        });
        onCommitted();
        return;
      }

      // ---- 不可逆 / 对外触达：点确认才真正执行；body 一律来自纯函数，缺字段零请求 ----
      if (proposal.intent === 'job_rubric_approve') {
        const built = buildRubricApproveChatBody(proposal);
        if (!built.ok) {
          setErrorText(built.reasonText);
          setState({ kind: 'pending' });
          return;
        }
        const res = await requestChatJson(
          'POST',
          '/recruitment/api/action/job/rubric-approve',
          sid,
          built.body as Record<string, unknown>,
        );
        if (!res.ok) {
          setErrorText(res.message);
          setState({ kind: 'pending' });
          return;
        }
        setState({
          kind: 'confirmed',
          message: '已批准该评分标准并更新岗位当前版本',
          timeText: formatNowHm(),
        });
        onCommitted();
        return;
      }

      if (proposal.intent === 'email_send') {
        if (!appId) {
          setErrorText(MISSING_INFO_TEXT);
          setState({ kind: 'pending' });
          return;
        }
        const confirmationText = proposal.title.trim();
        if (!confirmationText) {
          setErrorText(MISSING_INFO_TEXT);
          setState({ kind: 'pending' });
          return;
        }
        const declaredTemplate = p.template_key;
        const candidates: readonly string[] =
          declaredTemplate && (EMAIL_TEMPLATE_KEYS as readonly string[]).includes(declaredTemplate)
            ? [declaredTemplate]
            : EMAIL_TEMPLATE_KEYS;
        const previews: Record<string, unknown>[] = [];
        for (const key of candidates) {
          const previewBody = buildEmailPreviewChatBody({ applicationId: appId, templateKey: key });
          if (!previewBody.ok) continue;
          // preview_only:true：服务端只组装，不写库、不发送。
          const preview = await requestChatJson('POST', '/recruitment/api/action/email/send', sid, previewBody.body);
          if (!preview.ok) {
            setErrorText(preview.message);
            setState({ kind: 'pending' });
            return;
          }
          previews.push(preview.data);
        }
        const expectedSubject = p.subject ?? '';
        const previewKey = matchEmailTemplateKey(previews, expectedSubject, p.body_preview)
          ?? (!expectedSubject.trim() && declaredTemplate && candidates.length === 1
            ? (declaredTemplate as EmailTemplateKey)
            : undefined);
        const built = buildEmailSendChatBody({
          applicationId: appId,
          templateKey: previewKey ?? '',
          confirmationText,
        });
        if (!built.ok) {
          // 预览与卡片展示不一致 → 不猜模板，绝不发信。
          setErrorText(
            built.reasonCode === 'EMAIL_TEMPLATE_KEY_INVALID'
              ? '预览与卡片展示不一致，无法确定邮件模板，请在右侧弹窗处理（本次没有写入）。'
              : built.reasonText,
          );
          setState({ kind: 'pending' });
          return;
        }
        const res = await requestChatJson('POST', '/recruitment/api/action/email/send', sid, built.body);
        if (!res.ok) {
          setErrorText(res.message);
          setState({ kind: 'pending' });
          return;
        }
        setState({
          kind: 'confirmed',
          message: '已提交发信并进入发送队列',
          timeText: formatNowHm(),
        });
        onCommitted();
        return;
      }

      if (proposal.intent === 'scorecard_submit') {
        const interviewId = (p.interview_id ?? '').trim();
        if (!interviewId || !appId) {
          setErrorText(MISSING_INFO_TEXT);
          setState({ kind: 'pending' });
          return;
        }
        const query = buildScorecardFormQuery({
          interviewId,
          applicationId: appId,
          rubricVersionId: (p.rubric_version_id ?? '').trim(),
        });
        // 真实契约是 GET /action/scorecard/form（非 POST）；nonce 绑定 session+interview+application，TTL 120s。
        const form = await requestChatJson('GET', `/recruitment/api/action/scorecard/form?${query}`, sid);
        if (!form.ok) {
          setErrorText(form.message);
          setState({ kind: 'pending' });
          return;
        }
        const specRubric = asJsonRecord(form.data.rubric);
        const specBasis = asJsonRecord(form.data.transcript_basis);
        const built = buildScorecardSubmitChatBody({
          interviewId,
          applicationId: appId,
          overall: p.overall ?? '',
          rubricVersionId: textOf(specRubric.id) || (p.rubric_version_id ?? ''),
          dimensions: p.dimensions,
          // 表单里 transcript_basis 是 locked 的服务端事实，优先于 payload 展示值。
          transcriptBasis: textOf(specBasis.value) || (p.transcript_basis ?? ''),
          rationale: p.rationale ?? '',
          nonce: textOf(form.data.nonce),
          idempotencyKey: newIdempotencyKey(),
        });
        if (!built.ok) {
          setErrorText(built.reasonText);
          setState({ kind: 'pending' });
          return;
        }
        const res = await requestChatJson('POST', '/recruitment/api/action/scorecard/submit', sid, built.body);
        if (!res.ok) {
          setErrorText(res.message);
          setState({ kind: 'pending' });
          return;
        }
        setState({
          kind: 'confirmed',
          message: '已提交本轮面评（服务端已一次性消费表单凭据）',
          timeText: formatNowHm(),
        });
        onCommitted();
        return;
      }

      if (proposal.intent === 'org_config_disable') {
        const kind = p.config_kind ?? '';
        const configId = (p.config_id ?? '').trim();
        if (!kind || !configId) {
          setErrorText(MISSING_INFO_TEXT);
          setState({ kind: 'pending' });
          return;
        }
        // 组织配置 update 必须带乐观锁版本；从只读投影按 id 取行内 record_version。
        const org = await requestChatJson('GET', '/recruitment/api/config/org', sid);
        if (!org.ok) {
          setErrorText(org.message);
          setState({ kind: 'pending' });
          return;
        }
        const expectedRecordVersion = findConfigRecordVersion(org.data, kind, configId);
        if (expectedRecordVersion === undefined) {
          setErrorText('这条配置当前不可停用（可能已被停用或不存在），请在右侧弹窗核对后重试（本次没有写入）。');
          setState({ kind: 'pending' });
          return;
        }
        const built = buildOrgConfigDisableChatBody({ configKind: kind, configId, expectedRecordVersion });
        if (!built.ok) {
          setErrorText(built.reasonText);
          setState({ kind: 'pending' });
          return;
        }
        const res = await requestChatJson('POST', `/recruitment/api/action/config/${kind}`, sid, built.body);
        if (!res.ok) {
          setErrorText(res.message);
          setState({ kind: 'pending' });
          return;
        }
        setState({
          kind: 'confirmed',
          message: '已停用该组织配置（保留历史审计）',
          timeText: formatNowHm(),
        });
        onCommitted();
        return;
      }

      // 未知 intent / 旧 intent 缺 application_id：不猜对象，不发任何请求。
      const supportedLegacy = [
        'screening_decide',
        'stage_advance',
        'candidate_constraint',
        'interview_schedule',
        'decision_record',
      ];
      if (!(supportedLegacy as readonly string[]).includes(proposal.intent) || !appId) {
        setErrorText(MISSING_INFO_TEXT);
        setState({ kind: 'pending' });
        return;
      }

      const rawDetail = await fetchAppJson(
        `/recruitment/api/recruiting/applications/${encodeURIComponent(appId)}`,
        sid,
      );
      const vm = normalizeApplicationDetail(rawDetail);

      if (proposal.intent === 'screening_decide') {
        const actCheck = requireLiveAction(vm, 'screening_decide', '初筛结论');
        if (!actCheck.ok) {
          setErrorText(actCheck.message);
          setState({ kind: 'pending' });
          return;
        }
        const factsRes = await fetchDecisionFacts(appId, sid);
        if (factsRes.probe !== 'READY' || !factsRes.facts) {
          setErrorText('初筛评估信息尚未就绪，请稍后重试或在弹窗中操作。');
          setState({ kind: 'pending' });
          return;
        }
        const blockers = screeningDecisionBlockers(factsRes.facts, true);
        if (blockers.length > 0) {
          setErrorText(blockers.map((b) => blockerTextOf(b)).join('；'));
          setState({ kind: 'pending' });
          return;
        }
        const result = p.decision === 'REJECT' ? 'REJECT' : 'ADVANCE';
        const built = buildScreeningDecisionBody({
          facts: factsRes.facts,
          applicationId: appId,
          result,
          reason: (p.rationale ?? '').trim() || '依据岗位标准完成初筛评估',
        });
        if (!built.ok) {
          setErrorText(built.reasonText);
          setState({ kind: 'pending' });
          return;
        }
        const outcome = await postActionSeam(actCheck.action, built.body, sid);
        if (!outcome.accepted) {
          setErrorText(formatOutcomeError(outcome));
          setState({ kind: 'pending' });
          return;
        }
        setState({
          kind: 'confirmed',
          message: result === 'REJECT' ? '已记录初筛不通过并结束申请' : '已通过初筛并进入面试阶段',
          timeText: formatNowHm(),
        });
        onCommitted();
        return;
      }

      if (proposal.intent === 'stage_advance') {
        const actCheck = requireLiveAction(vm, 'stage_advance', '推进阶段');
        if (!actCheck.ok) {
          setErrorText(actCheck.message);
          setState({ kind: 'pending' });
          return;
        }
        const built = buildStageAdvanceBody({ applicationId: appId });
        if (!built.ok) {
          setErrorText(built.reasonText);
          setState({ kind: 'pending' });
          return;
        }
        const outcome = await postActionSeam(actCheck.action, built.body, sid);
        if (!outcome.accepted) {
          setErrorText(formatOutcomeError(outcome));
          setState({ kind: 'pending' });
          return;
        }
        setState({
          kind: 'confirmed',
          message: '已推进至下一阶段',
          timeText: formatNowHm(),
        });
        onCommitted();
        return;
      }

      if (proposal.intent === 'interview_schedule') {
        const actCheck = requireLiveAction(vm, 'interview_schedule', '安排面试');
        if (!actCheck.ok) {
          setErrorText(actCheck.message);
          setState({ kind: 'pending' });
          return;
        }
        const startAt = (p.scheduled_start ?? '').trim();
        const endAt = (p.scheduled_end ?? '').trim();
        const interviewerId = (p.interviewer_id ?? '').trim();
        if (!startAt || !interviewerId) {
          setErrorText('面试官或时间信息不完整，请点击「在弹窗微调」继续。');
          setState({ kind: 'pending' });
          return;
        }
        const built = buildInterviewScheduleBody({
          applicationId: appId,
          roundNo: typeof p.round_number === 'number' && p.round_number >= 1 ? p.round_number : 1,
          scheduledStartAt: startAt,
          durationMinutes: computeDurationMinutes(startAt, endAt),
          interviewers: [{ actorId: interviewerId, requiredScorecard: true }],
          idempotencyKey: newIdempotencyKey(),
          timezone: (p.timezone ?? '').trim() || 'Asia/Shanghai',
        });
        if (!built.ok) {
          setErrorText(built.reasonText);
          setState({ kind: 'pending' });
          return;
        }
        const outcome = await postActionSeam(actCheck.action, built.body, sid);
        if (!outcome.accepted) {
          setErrorText(formatOutcomeError(outcome));
          setState({ kind: 'pending' });
          return;
        }
        setState({
          kind: 'confirmed',
          message: '已安排面试并同步落库',
          timeText: formatNowHm(),
        });
        onCommitted();
        return;
      }

      if (proposal.intent === 'decision_record') {
        if (vm.missingScorecardNames.length > 0) {
          const msg = `还缺 ${vm.missingScorecardNames.join('、')} 的面评，暂时不能提交终审决策。`;
          setBlockerText(msg);
          setState({ kind: 'pending' });
          return;
        }
        const decisionAction = vm.actions.decision_record;
        if (decisionAction && !decisionAction.available) {
          setErrorText(
            decisionAction.reasonText || decisionAction.pendingText || '当前阶段暂不可提交正式决策',
          );
          setState({ kind: 'pending' });
          return;
        }
        const factsRes = await fetchDecisionFacts(appId, sid);
        if (factsRes.probe !== 'READY' || !factsRes.facts) {
          setErrorText('决策汇总尚未生成，暂时不能提交正式决策。');
          setState({ kind: 'pending' });
          return;
        }
        const blockers = decisionRecordBlockers(factsRes.facts);
        if (blockers.length > 0) {
          const msg = blockers.map((b) => blockerTextOf(b)).join('；');
          setBlockerText(msg);
          setState({ kind: 'pending' });
          return;
        }
        const result =
          p.final_outcome === 'REJECT'
            ? 'REJECT'
            : p.final_outcome === 'HOLD'
              ? 'HOLD'
              : 'ADVANCE';
        const built = buildDecisionRecordBody({
          facts: factsRes.facts,
          applicationId: appId,
          scope: 'FINAL',
          result,
          reason: (p.rationale ?? '').trim() || '综合各轮评估完成正式决策',
        });
        if (!built.ok) {
          setErrorText(built.reasonText);
          setState({ kind: 'pending' });
          return;
        }
        const outcome = await postDecisionRecordFacade(built.body, sid);
        if (!outcome.accepted) {
          setErrorText(formatOutcomeError(outcome));
          setState({ kind: 'pending' });
          return;
        }
        setState({
          kind: 'confirmed',
          message: '已记录正式决策并同步落库',
          timeText: formatNowHm(),
        });
        onCommitted();
      }
    } catch (err) {
      const caErr = err as Partial<CanvasActionError> | undefined;
      const msg =
        caErr?.userMessage ||
        (err instanceof Error ? err.message : '操作未能完成，请稍后重试。');
      setErrorText(msg);
      setState({ kind: 'pending' });
    }
  };

  return (
    <div
      className="msg-confirm-card"
      data-testid="app-chat-confirm-card"
      data-intent={proposal.intent}
    >
      <div className="msg-confirm-head">
        <span className="msg-confirm-title">{proposal.title}</span>
        <span
          className={`msg-confirm-status${state.kind === 'confirmed' ? ' is-done' : blockerText ? ' is-blocked' : ''}`}
        >
          {statusText}
        </span>
      </div>

      <div className="msg-confirm-rows">
        {proposal.summary.map((row, idx) => (
          <div key={`${row.label}-${idx}`} className="msg-confirm-row">
            <span className="msg-confirm-key">{row.label}</span>
            <span className="msg-confirm-val num">{row.value}</span>
          </div>
        ))}
      </div>

      {selectConfirmDetails(proposal).length > 0 ? (
        <div className="msg-confirm-rows msg-confirm-details" data-testid="app-chat-confirm-details">
          <div className="msg-confirm-details-title">确认要点</div>
          {selectConfirmDetails(proposal).map((row, idx) => (
            <div key={`detail-${row.label}-${idx}`} className="msg-confirm-row">
              <span className="msg-confirm-key">{row.label}</span>
              <span className="msg-confirm-val">{row.value}</span>
            </div>
          ))}
        </div>
      ) : null}

      {blockerText ? <div className="msg-confirm-error">{blockerText}</div> : null}
      {errorText ? <div className="msg-confirm-error">{errorText}</div> : null}

      <div className="msg-confirm-foot">
        {state.kind === 'confirmed' ? (
          <div className="msg-confirm-done">
            <span>✓ {state.message}</span>
            <span className="num">{state.timeText}</span>
          </div>
        ) : (
          <>
            <button
              type="button"
              className={`msg-confirm-submit${isDanger ? ' is-danger' : ''}`}
              data-testid="app-chat-confirm-submit"
              disabled={state.kind === 'submitting' || checkingFacts || Boolean(blockerText)}
              onClick={() => void handleConfirm()}
            >
              {state.kind === 'submitting'
                ? '提交中…'
                : checkingFacts
                  ? '校验中…'
                  : '确认执行'}
            </button>
            <button
              type="button"
              className="msg-confirm-cancel"
              data-testid="app-chat-confirm-cancel"
              disabled={state.kind === 'submitting'}
              onClick={() => setState({ kind: 'cancelled' })}
            >
              取消
            </button>
            {proposal.fallback_modal && onFallbackModal ? (
              <button
                type="button"
                className="msg-confirm-fallback"
                data-testid="app-chat-confirm-fallback"
                disabled={state.kind === 'submitting'}
                onClick={() => onFallbackModal(proposal.fallback_modal!, proposal.application_id ?? '')}
              >
                在弹窗微调
              </button>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}
