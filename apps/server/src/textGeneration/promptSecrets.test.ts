import { expect, it } from "vite-plus/test";
import { containsDelegationSecret } from "./promptSecrets.ts";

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
