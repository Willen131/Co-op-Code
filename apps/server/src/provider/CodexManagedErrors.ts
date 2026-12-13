const legacyFailures = {
  subscription_sharing_v2_user_not_eligible: {
    message:
      "ChatGPT sharing is unavailable for this account or workspace. Use another provider or check its sharing policy.",
  },
  subscription_sharing_usage_limit_exceeded: {
    message:
      "Your ChatGPT usage limit was reached. Check ChatGPT Usage settings for your available allowance.",
  },
  subscription_sharing_workplace_individual_usage_limit_exceeded: {
    message:
      "You reached your workspace's limit for using ChatGPT in other apps. Ask your workspace admin to increase it.",
  },
  subscription_sharing_usage_unavailable: {
    message: "ChatGPT usage is temporarily unavailable. Try again shortly.",
  },
  subscription_sharing_unsupported_capability: {
    message:
      "Codex used a feature that ChatGPT sharing does not support. Use another provider for this request.",
  },
  subscription_sharing_v2_client_not_enabled: {
    message:
      "This app is not enabled for this ChatGPT connection. Use your existing CLI or another provider.",
  },
  subscription_sharing_v2_route_not_supported: {
    message: "ChatGPT does not support this request route.",
  },
  subscription_sharing_v2_invalid_user: {
    message:
      "ChatGPT could not validate this connection. Check the selected account and sharing permissions.",
  },
  subscription_sharing_v2_user_unavailable: {
    message: "ChatGPT is temporarily unavailable. Try again shortly.",
  },
} as const;
const failures = {
  ...legacyFailures,
  subscription_sharing_user_not_eligible: legacyFailures.subscription_sharing_v2_user_not_eligible,
  subscription_sharing_route_not_supported:
    legacyFailures.subscription_sharing_v2_route_not_supported,
  subscription_sharing_invalid_user: legacyFailures.subscription_sharing_v2_invalid_user,
  subscription_sharing_user_unavailable: legacyFailures.subscription_sharing_v2_user_unavailable,
  chatpass_v2_scope_not_authorized: {
    message:
      "This ChatGPT grant does not authorize the request. Check the connection's sharing permissions.",
  },
  chatpass_v2_invalid_authorization_context: {
    message:
      "ChatGPT could not authorize this connection. Check the client and sharing permissions.",
  },
};
const usageLimitCodes = new Set<string>([
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_workplace_individual_usage_limit_exceeded",
]);

function unwrapError(value: unknown): unknown {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return value;
    }
  }
  return typeof value === "object" && value !== null && "error" in value ? value.error : value;
}

function isManagedCode(value: unknown): value is keyof typeof failures {
  return typeof value === "string" && Object.hasOwn(failures, value);
}

function sharingCode(value: unknown) {
  const error = unwrapError(value);
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : error;
  return isManagedCode(code) ? code : undefined;
}

export function classifyCodexManagedError(value: unknown) {
  const error = unwrapError(value);
  const messages =
    typeof error === "string"
      ? [error]
      : typeof error === "object" && error !== null
        ? [
            "message" in error ? error.message : null,
            "additionalDetails" in error ? error.additionalDetails : null,
          ].filter((message): message is string => typeof message === "string")
        : [];
  const code =
    sharingCode(error) ??
    messages.map(sharingCode).find((code) => code !== undefined) ??
    // Codex can stream ChatGPT's sharing-limit prose without its code.
    (messages.some((message) =>
      message.includes("has reached their Subscription Sharing usage limit"),
    )
      ? "subscription_sharing_usage_limit_exceeded"
      : undefined);
  if (code === undefined) return undefined;
  const failure = { ...failures[code], code, usageLimit: usageLimitCodes.has(code) };
  const text = messages.join(" ");
  if (code === "subscription_sharing_unsupported_capability") {
    if (text.includes("tool 'namespace'"))
      return {
        ...failure,
        message:
          "Codex sent a tool namespace that ChatGPT sharing does not support. Use another provider for this request.",
      };
    if (text.includes("additional_tools"))
      return {
        ...failure,
        message:
          "Codex sent an input item that ChatGPT sharing does not support. Use another provider for this request.",
      };
  }
  return failure;
}

export const CODEX_MANAGED_BARE_400_DIAGNOSTIC_MESSAGE =
  "OpenAI Token Sharing returned HTTP 400 after credential verification/refresh. This may be caused by high account concurrency or model channel restrictions; try lowering concurrency or signing in with the local Codex CLI.";

const HTTP_400_HINT_PATTERN =
  /\b(?:http(?:\s+status)?|status(?:\s+code)?)\s*[:=]?\s*400\b|\b400\s+bad\s+request\b/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractFirstJsonObject(text: string, start: number): string | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index++) {
    const ch = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return undefined;
}

function parseJsonWithStatusHint(
  text: string,
): { readonly value: unknown; readonly statusHint: number | null } | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  try {
    return { value: JSON.parse(trimmed), statusHint: null };
  } catch {
    const start = trimmed.indexOf("{");
    if (start < 0) return undefined;
    const slice = extractFirstJsonObject(trimmed, start);
    if (slice === undefined) return undefined;
    try {
      return {
        value: JSON.parse(slice),
        statusHint: HTTP_400_HINT_PATTERN.test(trimmed.slice(0, start)) ? 400 : null,
      };
    } catch {
      return undefined;
    }
  }
}

function isBare400JsonObject(value: unknown, statusHint: number | null): boolean {
  if (!isRecord(value)) return false;
  const nestedError = isRecord(value.error) ? value.error : undefined;
  const explicitStatus =
    typeof value.status === "number"
      ? value.status
      : typeof value.status_code === "number"
        ? value.status_code
        : nestedError !== undefined && typeof nestedError.status === "number"
          ? nestedError.status
          : nestedError !== undefined && typeof nestedError.status_code === "number"
            ? nestedError.status_code
            : null;
  if ((explicitStatus ?? statusHint) !== 400) return false;
  if ("error" in value) {
    if (nestedError === undefined) return false;
    if (value.code != null || value.param != null) return false;
    if (value.type != null && value.type !== "error") return false;
    return nestedError.type == null && nestedError.code == null && nestedError.param == null;
  }
  if (explicitStatus !== 400 || !("type" in value || "code" in value || "param" in value)) {
    return false;
  }
  return value.type == null && value.code == null && value.param == null;
}

export function isCodexManagedBare400Payload(value: unknown): boolean {
  if (value == null || classifyCodexManagedError(value) !== undefined) return false;
  if (typeof value === "string") {
    const parsed = parseJsonWithStatusHint(value);
    return parsed !== undefined && isBare400JsonObject(parsed.value, parsed.statusHint);
  }
  if (!isRecord(value)) return false;
  if (isBare400JsonObject(value, null)) return true;
  if (isRecord(value.error) && isBare400JsonObject(value.error, null)) return true;
  const candidates = [value, ...(isRecord(value.error) ? [value.error] : [])];
  const texts: Array<string> = [];
  for (const candidate of candidates) {
    if (typeof candidate.message === "string") texts.push(candidate.message);
    if (typeof candidate.additionalDetails === "string") texts.push(candidate.additionalDetails);
  }
  const sharedHint = texts.some((text) => HTTP_400_HINT_PATTERN.test(text)) ? 400 : null;
  return texts.some((text) => {
    const parsed = parseJsonWithStatusHint(text);
    return (
      parsed !== undefined && isBare400JsonObject(parsed.value, parsed.statusHint ?? sharedHint)
    );
  });
}

export function isCodexManagedBare400Error(input: {
  readonly setupMode?: string | undefined;
  readonly willRetry?: boolean | undefined;
  readonly codexErrorInfo?: unknown;
  readonly error?: unknown;
}): boolean {
  if (input.setupMode !== "managed" || input.willRetry !== false) return false;
  const infoCode =
    typeof input.codexErrorInfo === "string"
      ? input.codexErrorInfo
      : isRecord(input.codexErrorInfo)
        ? Object.keys(input.codexErrorInfo)[0]
        : undefined;
  if (infoCode !== "other") return false;
  return isCodexManagedBare400Payload(input.error);
}
