import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";

export const AgentPresetId = TrimmedNonEmptyString;
export type AgentPresetId = typeof AgentPresetId.Type;

export const MIN_AGENT_PRESET_CONTEXT_TOKENS = 32_000;
export const DEFAULT_AGENT_PRESET_MAX_TURNS_FALLBACK = 15;
export const DEFAULT_QUOTA_COOLDOWN_MINUTES = 15;

export const AgentPresetMaxContextTokens = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(MIN_AGENT_PRESET_CONTEXT_TOKENS),
);

export const AgentPresetSchema = Schema.Struct({
  id: AgentPresetId,
  name: TrimmedNonEmptyString,
  modelSelection: ModelSelection,
  readOnly: Schema.Boolean,
  maxContextTokens: Schema.NullOr(AgentPresetMaxContextTokens).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  maxTurnsFallback: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AGENT_PRESET_MAX_TURNS_FALLBACK)),
  ),
  instructions: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  skills: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  fallbackChain: Schema.optional(Schema.Array(ModelSelection)),
});
export type AgentPresetSchema = typeof AgentPresetSchema.Type;
export const AgentPreset = AgentPresetSchema;
export type AgentPreset = AgentPresetSchema;

export const THREAD_TAG_READ_ONLY = "coop:read-only";
export const THREAD_TAG_SILENT_ON_PASS = "coop:silent-on-pass";
export const THREAD_TAG_QUOTA_FALLBACK = "coop:quota-fallback";
export const THREAD_TAG_RELAY_NEEDED = "coop:relay-needed";

const PRESET_TAG_PREFIX = "coop:preset:";
const RELAY_ROOT_TAG_PREFIX = "coop:relay-root:";
const RELAY_INDEX_TAG_PREFIX = "coop:relay-index:";
const MAX_TOKENS_TAG_PREFIX = "coop:max-tokens:";
const MAX_TURNS_TAG_PREFIX = "coop:max-turns:";
const QUOTA_FALLBACK_MODEL_PREFIX = "coop:quota-fallback-model:";

function findPrefixedTagValue(
  tags: ReadonlyArray<string> | undefined,
  prefix: string,
): string | undefined {
  const match = tags?.find((tag) => tag.startsWith(prefix));
  const value = match?.slice(prefix.length).trim();
  return value && value.length > 0 ? value : undefined;
}

export const formatPresetThreadTag = (presetId: string): string =>
  `${PRESET_TAG_PREFIX}${presetId.trim()}`;
export const parsePresetThreadTag = (tags: ReadonlyArray<string> | undefined): string | undefined =>
  findPrefixedTagValue(tags, PRESET_TAG_PREFIX);

export const formatRelayRootThreadTag = (rootThreadId: string): string =>
  `${RELAY_ROOT_TAG_PREFIX}${rootThreadId.trim()}`;
export const parseRelayRootThreadTag = (
  tags: ReadonlyArray<string> | undefined,
): string | undefined => findPrefixedTagValue(tags, RELAY_ROOT_TAG_PREFIX);

export const formatRelayIndexThreadTag = (index: number): string =>
  `${RELAY_INDEX_TAG_PREFIX}${Math.max(0, Math.floor(index))}`;
export const parseRelayIndexThreadTag = (
  tags: ReadonlyArray<string> | undefined,
): number | undefined => {
  const raw = findPrefixedTagValue(tags, RELAY_INDEX_TAG_PREFIX);
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
};

export const formatMaxContextTokensThreadTag = (tokens: number): string =>
  `${MAX_TOKENS_TAG_PREFIX}${Math.floor(tokens)}`;
export const parseMaxContextTokensThreadTag = (
  tags: ReadonlyArray<string> | undefined,
): number | undefined => {
  const raw = findPrefixedTagValue(tags, MAX_TOKENS_TAG_PREFIX);
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= MIN_AGENT_PRESET_CONTEXT_TOKENS ? parsed : undefined;
};

export const formatMaxTurnsFallbackThreadTag = (turns: number): string =>
  `${MAX_TURNS_TAG_PREFIX}${Math.max(1, Math.floor(turns))}`;
export const parseMaxTurnsFallbackThreadTag = (
  tags: ReadonlyArray<string> | undefined,
): number | undefined => {
  const raw = findPrefixedTagValue(tags, MAX_TURNS_TAG_PREFIX);
  const parsed = raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : undefined;
};

export const formatQuotaFallbackModelThreadTag = (model: string): string =>
  `${QUOTA_FALLBACK_MODEL_PREFIX}${model.trim()}`;
export const parseQuotaFallbackModelThreadTag = (
  tags: ReadonlyArray<string> | undefined,
): string | undefined => findPrefixedTagValue(tags, QUOTA_FALLBACK_MODEL_PREFIX);

export const hasReadOnlyThreadTag = (tags: ReadonlyArray<string> | undefined): boolean =>
  tags?.includes(THREAD_TAG_READ_ONLY) ?? false;
export const hasSilentOnPassThreadTag = (tags: ReadonlyArray<string> | undefined): boolean =>
  tags?.includes(THREAD_TAG_SILENT_ON_PASS) ?? false;
export const hasQuotaFallbackThreadTag = (tags: ReadonlyArray<string> | undefined): boolean =>
  tags?.includes(THREAD_TAG_QUOTA_FALLBACK) ?? false;
export const hasRelayNeededThreadTag = (tags: ReadonlyArray<string> | undefined): boolean =>
  tags?.includes(THREAD_TAG_RELAY_NEEDED) ?? false;
