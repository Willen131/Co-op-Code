import type { ExpertDelegationErrorCode, ExpertDelegationResult } from "@coop-code/contracts";
import { cleanExpertReferences, hasMissingExpertReference } from "./expertReferences.ts";

const limit = 4000;
export const expertRecoveryHint: Record<ExpertDelegationErrorCode, string> = {
  configuration: "Check the selected expert and its provider settings.",
  capability_denied: "Continue locally within the granted permissions.",
  depth_limit: "Return the question to the parent agent.",
  invalid_context: "Correct the indicated input before resubmitting.",
  blocked_secret:
    "Suspected credentials were blocked. Handle this locally in the parent; do not retry with another expert.",
  session_unavailable:
    "Start fresh once without the old ID, with verified findings and the remaining question.",
  session_busy: "Finish the active delegation before requesting another.",
  tool_round_limit: "Use the evidence and narrow the remaining question.",
  timeout: "Use the partial evidence and narrow the remaining question.",
  cancelled: "Stop work for the cancelled parent turn.",
  upstream: "Use available evidence and report the unresolved upstream failure.",
  invalid_result: "Use verified sources and report the unresolved result.",
};

function clip(value: string, max: number) {
  if (value.length <= max) return value;
  const prefix = value.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/u, "");
  const boundary = prefix.search(/[\s.!?\u3002\uff01\uff1f][^\s.!?\u3002\uff01\uff1f]{0,24}$/u);
  return (boundary > 0 ? prefix.slice(0, boundary + 1).trimEnd() : prefix) + "\u2026";
}

function resolveReferences(view: ExpertDelegationResult): ExpertDelegationResult {
  const ids = new Set(view.sources.map((source) => source.id));
  const hasSource = (id: string) => ids.has(id);
  const clean = (text: string) => cleanExpertReferences(text, hasSource);
  // Rewriting an embedded reference would change the quotation or the proposed edit.
  const sources = view.sources.map((source) => ({
    ...source,
    title: clean(source.title),
    excerpt: hasMissingExpertReference(source.excerpt, hasSource, "excerpt") ? "" : source.excerpt,
  }));
  const quoted = new Set(sources.filter((source) => source.excerpt).map((source) => source.id));
  const claims = view.claims.filter((claim) => claim.source_ids.every((id) => quoted.has(id)));
  const lostSupport = claims.length !== view.claims.length && !view.error;
  return {
    ...view,
    ...(lostSupport && { status: "needs_clarification" }),
    summary: lostSupport ? "Verify the omitted quotation." : clean(view.summary),
    open_questions: view.open_questions.map(clean),
    claims: claims.map((claim) => ({ ...claim, statement: clean(claim.statement) })),
    sources,
    artifacts: view.artifacts.map(({ description, patch, ...artifact }) => ({
      ...artifact,
      ...(patch !== undefined &&
        (hasMissingExpertReference(patch, hasSource, "patch")
          ? { kind: artifact.kind === "patch" ? ("code_location" as const) : artifact.kind }
          : { patch })),
      ...(description !== undefined && { description: clean(description) }),
    })),
    ...(view.error && { error: { ...view.error, message: clean(view.error.message) } }),
    ...(view.next_action_hint && { next_action_hint: clean(view.next_action_hint) }),
  };
}

export function expertHandoff(result: ExpertDelegationResult): ExpertDelegationResult {
  const hint = result.error
    ? (result.next_action_hint ?? expertRecoveryHint[result.error.code])
    : result.status === "needs_clarification"
      ? (result.next_action_hint ??
        "Ask only about the missing evidence with session_mode retained, delegate_session_id and task.objective.")
      : undefined;
  const full = {
    ...result,
    sources: result.sources.map((source) => ({ ...source, excerpt: clip(source.excerpt, 320) })),
    ...(hint && { next_action_hint: hint }),
  };
  const fits = (candidate: ExpertDelegationResult) => JSON.stringify(candidate).length <= limit;
  if (fits(full)) return resolveReferences(full);

  // Reserve space for an omission notice before admitting indivisible claims and their sources.
  let view: ExpertDelegationResult = {
    ...full,
    ...(result.claims.length > 0 && {
      status: "needs_clarification" as const,
      next_action_hint:
        full.next_action_hint ?? "Request the missing claim in the retained session.",
    }),
    summary: clip(result.summary, 160),
    claims: [],
    sources: [],
    artifacts: [],
    open_questions: ["Some details were omitted to fit the handoff."],
    ...(full.error && { error: { ...full.error, message: clip(full.error.message, 100) } }),
  };
  if (!fits(view)) {
    view = {
      ...view,
      specialist_used: null,
      summary: "Details omitted for size.",
      ...(full.error && { error: { ...full.error, message: full.error.code } }),
    };
  }
  const include = (fields: Partial<ExpertDelegationResult>) => {
    const candidate = { ...view, ...fields };
    if (!fits(candidate)) return false;
    view = candidate;
    return true;
  };
  for (const question of result.open_questions) {
    include({ open_questions: [...view.open_questions, clip(question, 120)] });
    if (view.open_questions.length >= 3) break;
  }
  for (const claim of result.claims) {
    const sources = full.sources.filter((source) => claim.source_ids.includes(source.id));
    const addClaim = (support: typeof sources) =>
      include({
        claims: [...view.claims, { ...claim, source_ids: support.map((source) => source.id) }],
        sources: [
          ...view.sources,
          ...support
            .filter((source) => !view.sources.some((saved) => saved.id === source.id))
            .map((source) => ({ ...source, title: clip(source.title, 80) })),
        ],
      });
    if (sources.length && !addClaim(sources)) {
      const official = sources.filter((source) => source.type === "official");
      (official.length ? official : sources).some((source) => addClaim([source]));
    }
  }
  if (view.claims.length === result.claims.length) {
    const { next_action_hint: _reserved, ...rest } = view;
    view = {
      ...rest,
      status: full.status,
      ...(full.next_action_hint && { next_action_hint: full.next_action_hint }),
    };
    include({ open_questions: result.open_questions });
    if (!include({ summary: result.summary })) include({ summary: clip(result.summary, 700) });
  } else {
    // Keep the displayed summary within the claims the parent can still verify.
    view = { ...view, summary: "", status: "needs_clarification" };
    include({ summary: view.claims[0]?.statement ?? "Request one claim and its source." });
  }
  for (const artifact of result.artifacts) {
    if (!include({ artifacts: [...view.artifacts, artifact] })) {
      const { patch, description, ...location } = artifact;
      include({
        artifacts: [
          ...view.artifacts,
          {
            ...location,
            description: patch ? "Patch omitted for size." : clip(description ?? "", 80),
          },
        ],
      });
    }
  }
  for (const source of result.sources) {
    if (
      !view.sources.some((s) => s.id === source.id) &&
      !result.claims.some((c) => c.source_ids.includes(source.id))
    ) {
      include({
        sources: [
          ...view.sources,
          { ...source, title: clip(source.title, 80), excerpt: clip(source.excerpt, 120) },
        ],
      });
    }
  }
  return resolveReferences(view);
}
