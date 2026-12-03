import { expect, it } from "vite-plus/test";
import { containsDelegationSecret, containsExpertCredential } from "./promptSecrets.ts";

it.each([
  "sk-" + "x".repeat(20),
  "ghp_" + "x".repeat(36),
  "github_pat_" + "x".repeat(38),
  "AIza" + "x".repeat(35),
  "-----BEGIN EC PRIVATE KEY-----\nexample\n-----END EC PRIVATE KEY-----",
  "Public note\nexport DATABASE_PASSWORD=synthetic-secret",
  '{"api_key":"synthetic-credential"}',
  "Authorization: Bearer " + "x".repeat(32),
])("recognizes a synthetic credential before forwarding", (prompt) => {
  expect(containsDelegationSecret(prompt)).toBe(true);
});

it.each([
  "What does the SQLite documentation say about WAL?",
  "Describe what an sk- prefix means in public documentation.",
  "Show a .env template with DATABASE_PASSWORD=<your-password>.",
  "Explain the BEGIN PRIVATE KEY marker.",
])("allows ordinary public questions and credential placeholders", (prompt) => {
  expect(containsDelegationSecret(prompt)).toBe(false);
});

it.each([
  String.raw`/\b(?:gh[pousr]_[a-z0-9]{16,}|github_pat_[a-z0-9_]{16,})\b/iu`,
  String.raw`/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/u`,
  'readonly apiKey: TextGeneratorConfig["apiKey"];',
  String.raw`/-----(?:BEGIN|END) (?:[A-Z0-9]+ )*PRIVATE KEY-----|\bBearer\s+[\w./+~-]+|\b(?:sk-|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|AIza|AKIA|ASIA|eyJ)[\w-]*/i`,
  'function finiteLabel(model: string | undefined, apiKey: TextGeneratorConfig["apiKey"]) {',
  '  apiKey: TextGeneratorConfig["apiKey"],',
  'typeof apiKey === "string" && text.includes(apiKey)',
])("distinguishes detector and type literals from adjacent credentials", (literal) => {
  const json = JSON.stringify({ objective: literal });
  const escaped = json.replaceAll("/", "\\/").replaceAll('\\"', "\\u0022");
  const quoted = JSON.stringify(literal).slice(1, -1);
  for (const spelling of [
    literal,
    quoted,
    quoted.replaceAll("/", "\\/").replaceAll('\\"', "\\u0022"),
  ]) {
    expect(containsExpertCredential(spelling + "Bearer audit-marker")).toBe(true);
  }
  for (const source of [literal, json, escaped]) {
    expect(containsExpertCredential(source)).toBe(false);
    for (const secret of ["Bearer audit-marker", "AKIA" + "A".repeat(16), "plain-configured-key"])
      expect(containsExpertCredential(source + " // " + secret, "plain-configured-key")).toBe(true);
  }
  expect(containsExpertCredential(literal, literal.slice(3, 10))).toBe(true);
});

it.each([
  'apiKey: TextGeneratorConfig["apiKey"] + "secret"',
  String.raw`/\b(?:AKIA|ASIA|AKIA1234567890ABCDEF)[A-Z0-9]{16}\b/u`,
  'apiKey: "ordinary-but-private"',
])("blocks altered literals carrying credential material", (value) => {
  expect(containsExpertCredential(value)).toBe(true);
});
