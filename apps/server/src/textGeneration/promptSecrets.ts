import type { TextGeneratorConfig } from "@coop-code/contracts";
import { containsActivityCredential } from "@coop-code/shared/activityPrivacy";
import { escape as escapeRegExp } from "effect/RegExp";

const secretPatterns = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/u,
  /\b(?:gh[pousr]_[a-z0-9]{16,}|github_pat_[a-z0-9_]{16,})\b/iu,
  /\bAIza[0-9A-Za-z_-]{30,}\b/u,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/u,
  /(?:-----|^\s*)BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?:-----|\s*$)/imu,
  /\bAuthorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/-]{16,}/iu,
  /["'](?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|private[_-]?key)["']\s*:\s*["'][^"'\s]{8,}["']/iu,
  /^\s*(?:export\s+)?(?:[A-Z][A-Z0-9_]*_)?(?:API_?KEY|ACCESS_TOKEN|AUTH_TOKEN|TOKEN|PASSWORD|SECRET|CLIENT_SECRET|PROXY_PASSWORD|PRIVATE_KEY)\s*=\s*["']?[^\s"'<>#$]{6,}/imu,
] as const;

export function containsDelegationSecret(prompt: string): boolean {
  return secretPatterns.some((pattern) => pattern.test(prompt));
}

// Only these exact detector literals occur as data when auditing the privacy rules themselves.
const sourceLiterals = [
  'typeof apiKey === "string"',
  'apiKey: TextGeneratorConfig["apiKey"],',
  'apiKey: TextGeneratorConfig["apiKey"])',
  'readonly apiKey: TextGeneratorConfig["apiKey"];',
  secretPatterns[1].toString(),
  secretPatterns[3].toString(),
  String.raw`/-----(?:BEGIN|END) (?:[A-Z0-9]+ )*PRIVATE KEY-----|\bBearer\s+[\w./+~-]+|\b(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|ASIA|eyJ)[\w-]*/i`,
];
const literalSpellings = sourceLiterals.flatMap((literal) => [
  literal,
  JSON.stringify(literal).slice(1, -1),
]);

function jsonCharacterPattern(char: string) {
  const hex = char.charCodeAt(0).toString(16).padStart(4, "0");
  const hexPattern = hex.replace(/[a-f]/gu, (digit) => `[${digit}${digit.toUpperCase()}]`);
  const canonical = escapeRegExp(JSON.stringify(char).slice(1, -1));
  return `(?:${canonical}|\\\\u${hexPattern}${char === "/" ? "|\\\\/" : ""})`;
}

// Match alternate JSON encodings of only the approved fragment, preserving adjacent raw text.
const jsonSourceLiteral = new RegExp(
  sourceLiterals.map((literal) => Array.from(literal, jsonCharacterPattern).join("")).join("|"),
  "gu",
);
// A non-word, non-whitespace marker keeps adjacent credential boundaries and value checks visible.
const sourceMarker = ".";

export function containsExpertCredential(text: string, apiKey?: TextGeneratorConfig["apiKey"]) {
  if (typeof apiKey === "string" && apiKey.length > 0 && text.includes(apiKey)) return true;
  if (containsDelegationSecret(text)) return true;
  if (!containsActivityCredential(text)) return false;
  let candidate = text;
  for (const literal of literalSpellings) candidate = candidate.replaceAll(literal, sourceMarker);
  if (candidate.includes("\\/") || candidate.includes("\\u"))
    candidate = candidate.replace(jsonSourceLiteral, sourceMarker);
  return candidate === text || containsActivityCredential(candidate);
}

export function containsExpertValueCredential(
  value: unknown,
  apiKey?: TextGeneratorConfig["apiKey"],
) {
  const pending: unknown[] = [value];
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === "string" && containsExpertCredential(item, apiKey)) return true;
    if (item && typeof item === "object") {
      for (const [key, child] of Object.entries(item)) {
        if (
          containsExpertCredential(key, apiKey) ||
          containsExpertCredential(JSON.stringify(key) + ": 0")
        )
          return true;
        pending.push(child);
      }
    }
  }
  return false;
}
