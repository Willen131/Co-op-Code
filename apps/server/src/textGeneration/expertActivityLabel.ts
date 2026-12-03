import {
  ExpertActivityModel,
  ExpertActivityTitle,
  type OrchestrationV2TurnItem,
  type ExpertActivityPurpose,
  type ExpertDelegationEnvelope,
  type ExpertProfile,
  type TextGeneratorConfig,
} from "@coop-code/contracts";
import * as Schema from "effect/Schema";
import type { ExpertActivityLabel } from "./ExpertActivity.ts";
import { containsExpertCredential } from "./promptSecrets.ts";

const isActivityTitle = Schema.is(ExpertActivityTitle);
const isActivityModel = Schema.is(ExpertActivityModel);
const purposeTitles = {
  research: "Research sources",
  compare_sources: "Compare sources",
  analysis: "Analyze material",
  review_changes: "Review changes",
  analyze_files: "Analyze files",
} satisfies Record<ExpertActivityPurpose, string>;

function activityPurpose(
  purpose: "analysis" | "research",
  request: ExpertDelegationEnvelope,
): ExpertActivityPurpose {
  if (purpose === "research") {
    return new Set(request.task.official_urls).size > 1 ? "compare_sources" : "research";
  }
  if (request.context_refs?.some((ref) => ref.kind === "git_diff")) return "review_changes";
  if (request.context_refs?.some((ref) => ref.kind === "file" || ref.kind === "image")) {
    return "analyze_files";
  }
  return "analysis";
}

export function activityModel(profile: ExpertProfile, apiKey?: TextGeneratorConfig["apiKey"]) {
  const id = profile.model;
  return isActivityModel(id) && !containsExpertCredential(id, apiKey) ? id : undefined;
}

const sensitiveTerms =
  /\b(?:password|passphrase|credential|secret|bearer|token|cookie|authorization|api[ -]?key|private[ -]?key|pin)\b|密码|口令|密钥|令牌|凭据|验证码/iu;
const opaqueIdentifier =
  /[a-z0-9-]{24,}|\b[a-f0-9]{12,}\b|\b(?=[a-z0-9]*\d)[a-z0-9]{12,}\b|\d{6,}/iu;

function safeHeading(text: string | undefined, apiKey: TextGeneratorConfig["apiKey"]) {
  if (!text) return undefined;
  const heading = text.normalize("NFKC").trim();
  if (
    !isActivityTitle(heading) ||
    !/\p{L}/u.test(heading) ||
    !/[ \p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(heading) ||
    containsExpertCredential(heading, apiKey) ||
    sensitiveTerms.test(heading) ||
    opaqueIdentifier.test(heading) ||
    /^(?:return|import|export|const|let|var|def|sudo|echo|curl|wget|git)\s/iu.test(heading)
  )
    return undefined;
  return heading;
}

export function expertActivityLabel(
  purpose: "analysis" | "research",
  request: ExpertDelegationEnvelope,
  profile: ExpertProfile,
  apiKey: TextGeneratorConfig["apiKey"],
): ExpertActivityLabel {
  const expertPurpose = activityPurpose(purpose, request);
  const objective = request.task.objective;
  const firstClause = objective.split(/[。,，;；]|\.(?:\s|$)/u, 1)[0] ?? "";
  const expertTitle =
    safeHeading(request.task.display_title, apiKey) ?? safeHeading(firstClause, apiKey);
  const expertModel = activityModel(profile, apiKey);
  return {
    title: expertTitle ?? purposeTitles[expertPurpose],
    expertPurpose,
    ...(expertTitle && { expertTitle }),
    ...(expertModel && { expertModel }),
  };
}

export function expertContextScope(
  chars: number,
  {
    files = 0,
    diffs = 0,
    history = 0,
    images = 0,
    sources = 0,
    ranges = [],
  }: {
    files?: number;
    diffs?: number;
    history?: number;
    images?: number;
    sources?: number;
    ranges?: readonly { start: number; end: number }[];
  } = {},
) {
  const lines = ranges.map(({ start, end }) => start + "-" + end).join(", ");
  return `Context: ${chars} chars; files: ${files}; diffs: ${diffs}; history: ${history}; images: ${images}; sources: ${sources}.${lines ? " Requested lines: " + lines + "." : ""}`;
}

const scopePattern =
  /^Context: \d{1,9} chars; files: \d{1,3}; diffs: \d{1,3}; history: \d{1,3}; images: \d{1,3}; sources: \d{1,3}\.(?: Requested lines: \d{1,16}-\d{1,16}(?:, \d{1,16}-\d{1,16}){0,11}\.)?$/u;
export function safeExpertScope(preview: string | undefined) {
  return preview && scopePattern.test(preview) ? preview : "Expert context selected";
}

export function privateExpertTurnItem(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (
    item.type === "approval_request" &&
    item.requestKind === "permission" &&
    item.requestId.startsWith("expert-approval:")
  )
    return {
      ...item,
      prompt: safeExpertScope(item.prompt),
      reason: "One-time expert context approval",
    };
  if (item.type === "dynamic_tool" && item.toolName === "expert_context_preview")
    return {
      ...item,
      title: "Expert context preview",
      input: "context_preview",
      output: safeExpertScope(typeof item.output === "string" ? item.output : undefined),
    };
  return item;
}
