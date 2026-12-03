import type { ApiDelegationSettings, TextGeneratorConfig } from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import { expertError } from "./expertErrors.ts";
import { containsExpertCredential, containsExpertValueCredential } from "./promptSecrets.ts";

const marker = "<REDACTED>";
const blocked = () =>
  expertError("blocked_secret", "Remove credentials from the selected context.");
const pem =
  /(?:-----|^[ \t]*)BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?:-----|[ \t]*$)[\s\S]*?(?:(?:-----|^[ \t]*)END (?:[A-Z0-9]+ )*PRIVATE KEY(?:-----|[ \t]*$)|(?![\s\S]))/gimu;
const tokens =
  /\bBearer\s+[\w./+~=-]+|\b(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|ASIA|eyJ)[\w.-]*/giu;
const assignments =
  /\b\w*(?:(?:api|private)[ _-]?key|token|password|secret|authorization|cookie)["']?\s*[:=]\s*(?:"(?:\\[\s\S]|[^"\\])*(?:"|(?![\s\S]))|'(?:\\[\s\S]|[^'\\])*(?:'|(?![\s\S]))|[^\s,;}\]]+)|--(?:api[_-]?key|token|password|secret)\s+(?:"(?:\\[\s\S]|[^"\\])*(?:"|(?![\s\S]))|'(?:\\[\s\S]|[^'\\])*(?:'|(?![\s\S]))|\S+)|:\/\/[^/\s]+:[^/\s]+@/giu;

// Keep every source line and its original separator, including inside a PEM block.
const replaceMatch = (match: string) =>
  match
    .split(/(\r\n|[\n\r])/u)
    .map((part, i) => (i % 2 ? part : marker))
    .join("");

function redact(text: string) {
  if (!containsExpertCredential(text)) return text;
  const sanitized = text
    .replace(pem, replaceMatch)
    .replace(tokens, replaceMatch)
    .replace(/\b(?:Authorization|Cookie)\s*:[^\r\n]+/giu, replaceMatch)
    .replace(assignments, replaceMatch);
  return sanitized.replace(/[^\r\n]+/gu, (line) =>
    containsExpertCredential(line) ? marker : line,
  );
}

export function delegationCredentialGuard(
  mode: ApiDelegationSettings["credentialGuardMode"] = "redact",
  ...keys: ReadonlyArray<TextGeneratorConfig["apiKey"]>
) {
  const localKeys = keys.filter((key): key is string => typeof key === "string" && key.length > 0);
  const hasKey = (text: string) => localKeys.some((key) => text.includes(key));

  function sanitize(value: unknown, depth: number): unknown {
    if (depth > 100) throw blocked();
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1));
    if (!value || typeof value !== "object") return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) =>
        containsExpertCredential(JSON.stringify(key) + ": 0")
          ? [marker, marker]
          : [redact(key), sanitize(item, depth + 1)],
      ),
    );
  }

  function inspect<T>(value: T): { value: T } | null {
    const pending: unknown[] = [value];
    while (pending.length) {
      const item = pending.pop();
      if (typeof item === "string" && hasKey(item)) return null;
      if (item && typeof item === "object") {
        for (const [key, child] of Object.entries(item)) {
          if (hasKey(key)) return null;
          pending.push(child);
        }
      }
    }
    if (mode === "minimal" || mode === "off" || !containsExpertValueCredential(value))
      return { value };
    if (mode === "block") return null;
    try {
      return { value: sanitize(value, 0) as T };
    } catch {
      return null;
    }
  }

  // Decode escaped strings before checking structured model replies or tool arguments.
  function modelText(text: string) {
    if (hasKey(text) || (mode === "block" && containsExpertCredential(text))) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return inspect(text)?.value ?? null;
    }
    const safe = inspect(parsed);
    if (!safe) return null;
    if (safe.value !== parsed || (mode === "redact" && containsExpertCredential(text)))
      return JSON.stringify(safe.value);
    return text;
  }

  function value<T>(input: T) {
    const safe = inspect(input);
    return safe ? Effect.succeed(safe.value) : Effect.fail(blocked());
  }

  return { mode, value, inspect, modelText };
}

export type DelegationCredentialGuard = ReturnType<typeof delegationCredentialGuard>;
