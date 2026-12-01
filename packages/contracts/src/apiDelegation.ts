import * as Schema from "effect/Schema";

import { NonNegativeInt, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const short = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const path = TrimmedNonEmptyString.check(Schema.isMaxLength(1024));
const publicUrl = TrimmedNonEmptyString.check(Schema.isMaxLength(2048));
const profileName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u),
);

export const ExpertProfile = Schema.Struct({
  name: profileName,
  instanceId: ProviderInstanceId,
  model: short,
  maxContextChars: Schema.optionalKey(
    PositiveInt.check(Schema.isBetween({ minimum: 2000, maximum: 64_000 })),
  ),
  allowWorkspaceContext: Schema.optionalKey(Schema.Boolean),
  allowWorkspaceWrites: Schema.optionalKey(Schema.Boolean),
});
export type ExpertProfile = typeof ExpertProfile.Type;

const lines = Schema.Struct({ start: PositiveInt, end: PositiveInt });
export const ExpertFileReference = Schema.Struct({
  kind: Schema.Literal("file"),
  path,
  lines: Schema.optionalKey(lines),
});
export type ExpertFileReference = typeof ExpertFileReference.Type;
export const ExpertContextRef = Schema.Union([
  ExpertFileReference,
  Schema.Struct({
    kind: Schema.Literal("git_diff"),
    paths: Schema.optionalKey(Schema.Array(path).check(Schema.isMaxLength(8))),
  }),
  Schema.Struct({ kind: Schema.Literal("image"), path }),
  Schema.Struct({
    kind: Schema.Literal("parent_history"),
    parent_history_mode: Schema.Literals(["summary", "recent"]),
  }),
]);
export type ExpertContextRef = typeof ExpertContextRef.Type;

export const ExpertToolName = Schema.Literals([
  "read_file",
  "git_diff",
  "search_public",
  "fetch_official",
  "write_file",
]);
export type ExpertToolName = typeof ExpertToolName.Type;

export const ExpertDelegationEnvelope = Schema.Struct({
  routing: Schema.Struct({
    specialist: Schema.optionalKey(profileName),
    effort: Schema.optionalKey(Schema.Literals(["low", "medium", "high"])),
    session_mode: Schema.optionalKey(Schema.Literals(["fresh", "retained"])),
    delegate_session_id: Schema.optionalKey(short),
  }),
  task: Schema.Struct({
    purpose: Schema.Literals(["research", "analysis"]),
    objective: TrimmedNonEmptyString.check(Schema.isMaxLength(12_000)),
    constraints: Schema.optionalKey(Schema.Array(short).check(Schema.isMaxLength(12))),
    output_contract: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(2000))),
    search_query: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(500))),
    official_urls: Schema.optionalKey(Schema.Array(publicUrl).check(Schema.isMaxLength(5))),
  }),
  context_refs: Schema.optionalKey(Schema.Array(ExpertContextRef).check(Schema.isMaxLength(12))),
  governance: Schema.optionalKey(
    Schema.Struct({
      access: Schema.optionalKey(Schema.Literals(["read_only", "workspace_write"])),
      allowed_tools: Schema.optionalKey(Schema.Array(ExpertToolName).check(Schema.isMaxLength(5))),
      max_tool_rounds: Schema.optionalKey(NonNegativeInt.check(Schema.isLessThanOrEqualTo(8))),
      timeout_ms: Schema.optionalKey(
        PositiveInt.check(Schema.isBetween({ minimum: 1000, maximum: 600_000 })),
      ),
    }),
  ),
});
export type ExpertDelegationEnvelope = typeof ExpertDelegationEnvelope.Type;

export const ExpertEvidence = Schema.Struct({
  id: short,
  title: Schema.String,
  url: publicUrl,
  type: Schema.Literals(["official", "secondary"]),
  excerpt: Schema.String,
});
export type ExpertEvidence = typeof ExpertEvidence.Type;

export const ExpertArtifact = Schema.Struct({
  kind: Schema.Literals(["code_location", "patch", "file"]),
  path,
  line: Schema.optionalKey(PositiveInt),
  description: Schema.optionalKey(Schema.String),
  patch: Schema.optionalKey(Schema.String),
});
export type ExpertArtifact = typeof ExpertArtifact.Type;

export const ExpertDelegationErrorCode = Schema.Literals([
  "configuration",
  "capability_denied",
  "depth_limit",
  "invalid_context",
  "blocked_secret",
  "session_unavailable",
  "session_busy",
  "tool_round_limit",
  "timeout",
  "cancelled",
  "upstream",
  "invalid_result",
]);
export type ExpertDelegationErrorCode = typeof ExpertDelegationErrorCode.Type;

export const ExpertDelegationResult = Schema.Struct({
  status: Schema.Literals(["completed", "needs_clarification", "partial_timeout", "failed"]),
  delegate_run_id: short,
  delegate_session_id: Schema.NullOr(short),
  specialist_used: Schema.NullOr(Schema.Struct({ profile: profileName, model: short })),
  summary: Schema.String,
  artifacts: Schema.Array(ExpertArtifact),
  sources: Schema.Array(ExpertEvidence),
  claims: Schema.Array(Schema.Struct({ statement: short, source_ids: Schema.Array(short) })),
  open_questions: Schema.Array(Schema.String),
  usage: Schema.Struct({
    input_tokens: Schema.NullOr(NonNegativeInt),
    output_tokens: Schema.NullOr(NonNegativeInt),
    cached_tokens: Schema.NullOr(NonNegativeInt),
    tool_rounds: NonNegativeInt,
    latency_ms: NonNegativeInt,
  }),
  error: Schema.optionalKey(
    Schema.Struct({
      code: ExpertDelegationErrorCode,
      message: Schema.String,
    }),
  ),
});
export type ExpertDelegationResult = typeof ExpertDelegationResult.Type;

export const ApiDelegationProgress = Schema.Struct({
  kind: Schema.Literals(["reasoning_delta", "tool_activity", "content_delta"]),
  text: Schema.String,
  elapsedMs: Schema.optionalKey(NonNegativeInt),
});
export type ApiDelegationProgress = typeof ApiDelegationProgress.Type;
