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
