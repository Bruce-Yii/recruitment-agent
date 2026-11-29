// 对话确认卡「新增 4 个 intent」的请求体构造器（纯函数，可被 node --test 直接 import）。
//
// 契约出处（逐字按源码，不发明字段）：
//   * src/http/actions.ts::handleRubricApprove + src/tools/job-rubric-approve.ts::parseApproveArgs
//       → POST /recruitment/api/action/job/rubric-approve {job_id, rubric_version_id, reason?}
//   * src/http/email-send.ts::parseCommand / handleEmailSend
//       → POST /recruitment/api/action/email/send，只收业务语义；
//         application_id 与 recipient_ref 二选一，template_key 必填，confirmation_text 必填（人点原话），
//         to/subject/body/idempotency_key 等服务端派生键禁止上送（400 ACTOR_OVERRIDE_REJECTED）。
//         preview_only:true 是零写入预览；authorize 是 auto-send 的配置写入口，人工确认发信不需要。
//   * src/http/actor.ts + src/http/overview.ts::parseScorecardFormSubmission
//       → GET /action/scorecard/form?interview_id=...（拿一次性 nonce，TTL 120s）
//         POST /action/scorecard/submit {interview_id, dimensions, transcript_basis, overall, nonce, idempotency_key, ...}
//   * src/tools/config-{role,team,pipeline}.ts + src/http/settings.ts::/api/config/org
//       → POST /action/config/{role|team|pipeline} {operation:'update', <id>, expected_record_version, is_active:false}
//
// 任何必填缺失一律返回 ok:false（卡片显示「这条确认缺少必要信息…」），绝不拼半截请求。
import {
  buildRubricApproveBody,
  type BodyBuildResult,
} from '../client/recruiting/actions.ts';
import type {
  AgentUiWriteProposal,
  AgentUiWriteSummaryItem,
} from './api.ts';

export const MISSING_INFO_TEXT = '这条确认缺少必要信息，请在右侧弹窗处理';

export const EMAIL_TEMPLATE_KEYS = ['INTERVIEW_INVITE', 'SCREENING_RESULT', 'OFFER'] as const;
export type EmailTemplateKey = (typeof EMAIL_TEMPLATE_KEYS)[number];

export const SCORECARD_OVERALLS = ['ADVANCE', 'HOLD', 'REJECT'] as const;
export const SCORECARD_TRANSCRIPT_BASES = ['TRANSCRIPT', 'NO_TRANSCRIPT'] as const;
export const SCORECARD_ASSESSMENTS = ['MET', 'NOT_MET', 'NOT_OBSERVED', 'UNREADABLE'] as const;

export const CONFIG_KINDS = ['role', 'team', 'pipeline'] as const;
export type ConfigKind = (typeof CONFIG_KINDS)[number];

export type ChatBodyBuild<T extends Record<string, unknown> = Record<string, unknown>> =
  | { readonly ok: true; readonly body: T }
  | { readonly ok: false; readonly reasonCode: string; readonly reasonText: string };

function missing(reasonCode: string): ChatBodyBuild<never> {
  return { ok: false, reasonCode, reasonText: MISSING_INFO_TEXT };
}

function asBody<T extends Record<string, unknown>>(built: BodyBuildResult): ChatBodyBuild<T> {
  return built.ok
    ? { ok: true, body: built.body as T }
    : missing(built.reasonCode);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function trimmed(value: string | undefined): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 确认卡要显著展示的「确认要点」行（不折叠、不依赖 tooltip）。 */
export function selectConfirmDetails(
  proposal: AgentUiWriteProposal,
): readonly AgentUiWriteSummaryItem[] {
  return proposal.details ?? [];
}

/** rubric 批准：复用工作区权威 builder，body 只有 {job_id, rubric_version_id, reason?}。 */
export function buildRubricApproveChatBody(proposal: AgentUiWriteProposal): ChatBodyBuild<{
  job_id: string;
  rubric_version_id: string;
  reason?: string;
}> {
  const p = proposal.payload;
  return asBody(buildRubricApproveBody({
    jobId: trimmed(p.job_id),
    rubricVersionId: trimmed(p.rubric_version_id),
    ...(trimmed(p.approval_note) ? { reason: trimmed(p.approval_note) } : {}),
  }));
}

export interface EmailChatBodyInput {
  readonly applicationId?: string;
  readonly recipientRef?: string;
  readonly templateKey?: string;
  readonly confirmationText?: string;
  /** 只读预览用：带上 preview_only:true，服务端不写库、不发送。 */
  readonly previewOnly?: boolean;
}

export type EmailSendBody = {
  application_id?: string;
  recipient_ref?: string;
  template_key: string;
  confirmation_text?: string;
  preview_only?: boolean;
};

/**
 * email/send body：业务语义 + template_key + 人的确认原话。
 * 收件人/标题/正文由服务端解析，payload 里的 recipient/subject/body_preview 只用于展示，绝不进 body。
 * application_id 与 recipient_ref 必须恰好一个；preview 不要求 confirmation_text。
 */
export function buildEmailSendChatBody(input: EmailChatBodyInput): ChatBodyBuild<EmailSendBody> {
  const applicationId = trimmed(input.applicationId);
  const recipientRef = trimmed(input.recipientRef);
  const templateKey = trimmed(input.templateKey);
  const confirmationText = trimmed(input.confirmationText);
  if (!(EMAIL_TEMPLATE_KEYS as readonly string[]).includes(templateKey)) {
    return missing('EMAIL_TEMPLATE_KEY_INVALID');
  }
  if (Boolean(applicationId) === Boolean(recipientRef)) {
    return missing('EMAIL_TARGET_AMBIGUOUS');
  }
  if (!input.previewOnly && (confirmationText === '' || confirmationText.length > 2000)) {
    return missing('CONFIRMATION_TEXT_REQUIRED');
  }
  return {
    ok: true,
    body: {
      ...(applicationId ? { application_id: applicationId } : { recipient_ref: recipientRef }),
      template_key: templateKey,
      ...(input.previewOnly ? { preview_only: true } : { confirmation_text: confirmationText }),
    },
  };
}

/** 预览请求（零写入）：与发送共用 body 规则，只是带 preview_only:true 且不需要确认原话。 */
export function buildEmailPreviewChatBody(input: EmailChatBodyInput): ChatBodyBuild<EmailSendBody> {
  return buildEmailSendChatBody({ ...input, previewOnly: true });
}

export interface ScorecardSubmitChatBodyInput {
  readonly interviewId?: string;
  readonly overall?: string;
  readonly rubricVersionId?: string;
  /** 服务端 ui-dispatch 口径：维度键 → assessment 字符串（≤40）。 */
  readonly dimensions?: Readonly<Record<string, string>>;
  readonly transcriptBasis?: string;
  /** 人在卡片里看到的依据；写进每个还没填 note 的维度（服务端 note 只在 dimensions 里）。 */
  readonly rationale?: string;
  readonly nonce?: string;
  readonly idempotencyKey?: string;
  readonly applicationId?: string;
}

export type ScorecardSubmitBody = {
  interview_id: string;
  rubric_version_id?: string;
  dimensions: Record<string, { assessment: string; score?: number; note?: string }>;
  transcript_basis: string;
  overall: string;
  nonce: string;
  idempotency_key: string;
  application_id?: string;
};

/**
 * scorecard/submit body（先 GET form 拿 nonce）。dimensions / transcript_basis 冻结契约未强制，
 * 缺失就拒绝提交：不替面试官编造评估，也不发缺字段的半截请求。
 */
export function buildScorecardSubmitChatBody(input: ScorecardSubmitChatBodyInput): ChatBodyBuild<ScorecardSubmitBody> {
  const interviewId = trimmed(input.interviewId);
  const overall = trimmed(input.overall);
  const transcriptBasis = trimmed(input.transcriptBasis);
  const nonce = trimmed(input.nonce);
  const idempotencyKey = trimmed(input.idempotencyKey);
  if (!UUID_RE.test(interviewId)) return missing('INTERVIEW_ID_INVALID');
  if (!(SCORECARD_OVERALLS as readonly string[]).includes(overall)) return missing('OVERALL_INVALID');
  if (!(SCORECARD_TRANSCRIPT_BASES as readonly string[]).includes(transcriptBasis)) {
    return missing('TRANSCRIPT_BASIS_INVALID');
  }
  if (nonce === '') return missing('NONCE_REQUIRED');
  if (idempotencyKey === '' || !/^[A-Za-z0-9:_-]{1,128}$/.test(idempotencyKey)) {
    return missing('IDEMPOTENCY_KEY_INVALID');
  }
  const source = input.dimensions;
  if (!source || Object.keys(source).length === 0) return missing('DIMENSIONS_REQUIRED');
  const rationale = trimmed(input.rationale);
  const dimensions: Record<string, { assessment: string; score?: number; note?: string }> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === 'transcript_basis' || typeof value !== 'string') return missing('DIMENSIONS_INVALID');
    const assessment = trimmed(value);
    // 服务端 scorecard/form 的 assessment 闭集：MET / NOT_MET / NOT_OBSERVED / UNREADABLE。
    // 不把自由文本当评估塞进面评，缺/非法就拒绝提交。
    if (!(SCORECARD_ASSESSMENTS as readonly string[]).includes(assessment)) {
      return missing('ASSESSMENT_INVALID');
    }
    if (rationale.length > 2000) return missing('NOTE_TOO_LONG');
    dimensions[key] = {
      assessment,
      ...(rationale === '' ? {} : { note: rationale }),
    };
  }
  return {
    ok: true,
    body: {
      interview_id: interviewId,
      ...(trimmed(input.rubricVersionId) ? { rubric_version_id: trimmed(input.rubricVersionId) } : {}),
      dimensions,
      transcript_basis: transcriptBasis,
      overall,
      nonce,
      idempotency_key: idempotencyKey,
      ...(trimmed(input.applicationId) ? { application_id: trimmed(input.applicationId) } : {}),
    },
  };
}

/** GET /action/scorecard/form 的查询串（只允许 interview_id / application_id / rubric_version_id）。 */
export function buildScorecardFormQuery(input: {
  readonly interviewId?: string;
  readonly applicationId?: string;
  readonly rubricVersionId?: string;
}): string {
  const params = new URLSearchParams();
  const interviewId = trimmed(input.interviewId);
  if (interviewId) params.set('interview_id', interviewId);
  const applicationId = trimmed(input.applicationId);
  if (applicationId) params.set('application_id', applicationId);
  const rubricVersionId = trimmed(input.rubricVersionId);
  if (rubricVersionId) params.set('rubric_version_id', rubricVersionId);
  return params.toString();
}

export interface OrgConfigDisableInput {
  readonly configKind?: string;
  readonly configId?: string;
  readonly expectedRecordVersion?: number;
}

export type OrgConfigDisableBody = {
  operation: 'update';
  role_id?: string;
  team_id?: string;
  pipeline_template_id?: string;
  expected_record_version: number;
  is_active: false;
};

/** 从 GET /recruitment/api/config/org 的只读投影里找目标行的 record_version（乐观锁必填）。 */
export function findConfigRecordVersion(
  raw: Record<string, unknown>,
  configKind: string,
  configId: string,
): number | undefined {
  const keyByKind: Record<string, { list: string; id: string }> = {
    role: { list: 'roles', id: 'role_id' },
    team: { list: 'hiring_teams', id: 'team_id' },
    pipeline: { list: 'pipeline_templates', id: 'pipeline_template_id' },
  };
  const spec = keyByKind[configKind];
  if (!spec || !configId) return undefined;
  const rows = raw[spec.list];
  if (!Array.isArray(rows)) return undefined;
  for (const row of rows) {
    const rec = row && typeof row === 'object' ? (row as Record<string, unknown>) : {};
    if (rec[spec.id] === configId && typeof rec.record_version === 'number' && Number.isInteger(rec.record_version)) {
      return rec.record_version;
    }
  }
  return undefined;
}

/**
 * config/{kind} update body：operation + 对应 id 键 + expected_record_version + is_active:false。
 * payload.reason 只是给人看的依据：config 工具的入参闭集里没有 reason，上送会 400，故不进 body。
 */
export function buildOrgConfigDisableChatBody(input: OrgConfigDisableInput): ChatBodyBuild<OrgConfigDisableBody> {
  const kind = trimmed(input.configKind);
  const configId = trimmed(input.configId);
  const expected = input.expectedRecordVersion;
  if (!(CONFIG_KINDS as readonly string[]).includes(kind)) return missing('CONFIG_KIND_INVALID');
  if (!UUID_RE.test(configId)) return missing('CONFIG_ID_INVALID');
  if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 1) {
    return missing('EXPECTED_RECORD_VERSION_INVALID');
  }
  const idKey = kind === 'role' ? 'role_id' : kind === 'team' ? 'team_id' : 'pipeline_template_id';
  return {
    ok: true,
    body: {
      operation: 'update',
      [idKey]: configId,
      expected_record_version: expected,
      is_active: false,
    },
  };
}

/** 只读预览结果 → 唯一匹配的 template_key；0 或 >1 个匹配都返回 undefined（不猜模板）。 */
export function matchEmailTemplateKey(
  previews: readonly { readonly template_key?: unknown; readonly subject?: unknown; readonly body_preview?: unknown }[],
  expectedSubject: string,
  expectedBodyPreview?: string,
): EmailTemplateKey | undefined {
  const subject = trimmed(expectedSubject);
  const bodyPreview = trimmed(expectedBodyPreview);
  const matches = previews.filter((preview) => {
    if (trimmed(String(preview.subject ?? '')) !== subject) return false;
    if (bodyPreview === '') return true;
    return trimmed(String(preview.body_preview ?? '')) === bodyPreview;
  });
  const keys = matches
    .map((preview) => trimmed(String(preview.template_key ?? '')))
    .filter((key): key is EmailTemplateKey => (EMAIL_TEMPLATE_KEYS as readonly string[]).includes(key));
  const unique = Array.from(new Set(keys));
  return unique.length === 1 ? unique[0] : undefined;
}
