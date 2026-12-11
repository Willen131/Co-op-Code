// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

export const DEFAULT_OUTPUT_DIET_THRESHOLD_CHARS = 3_000;

export interface FoldToolOutputInput {
  readonly text: string;
  readonly toolName?: string | undefined;
  readonly command?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly thresholdChars?: number | undefined;
  readonly refId?: string | undefined;
}

export interface FoldToolOutputResult {
  readonly text: string;
  readonly folded: boolean;
  readonly originalChars: number;
  readonly foldedChars: number;
  readonly savedChars: number;
  readonly estimatedTokensSaved: number;
  readonly summarySignals: ReadonlyArray<string>;
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const PROGRESS_LINE_RE =
  /^\s*(?:[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏|/\\-]\s*)?(?:\d{1,3}%\s*[|[\s█▓▒░=#>-]*\]?.*|(?:downloading|building|resolving|fetching|compiling)\b.*\d+%.*)$/i;
const STACK_FRAME_RE =
  /^\s*(?:at\s+.+?\((.+?):\d+:\d+\)|at\s+(.+?):\d+:\d+|❯\s+.+?\s+(.+?):\d+:\d+)/;
const INTERNAL_FRAME_RE =
  /(?:^|[/\\])node_modules[/\\]|^node:internal[/\\]|^internal[/\\]|\(node:internal[/\\]/i;
const ERROR_SIGNAL_RE =
  /\b(SQLITE_BUSY|SQLITE_\w+|EPERM|ENOENT|EACCES|ECONNREFUSED|ETIMEDOUT|ENOMEM|TS\d{4,6}|ERR_[A-Z0-9_]+|AssertionError|TypeError|ReferenceError|SyntaxError)\b/g;

export function estimateTokens(chars: number): number {
  return Math.max(0, Math.ceil(chars / 4));
}

export function stripAnsiAndProgress(raw: string): string {
  const noAnsi = raw.replace(ANSI_ESCAPE_RE, "");
  const out: Array<string> = [];
  for (const line of noAnsi.split("\n")) {
    const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (!clean.includes("\r")) {
      out.push(clean);
      continue;
    }
    const segments = clean.split("\r").filter((segment) => segment.length > 0);
    const last = segments.at(-1) ?? "";
    if (!PROGRESS_LINE_RE.test(last)) out.push(last);
  }
  return out.join("\n");
}

function deduplicateConsecutiveLines(lines: ReadonlyArray<string>): ReadonlyArray<string> {
  const result: Array<string> = [];
  let index = 0;
  while (index < lines.length) {
    const current = lines[index]!;
    let count = 1;
    while (index + count < lines.length && lines[index + count] === current) {
      count += 1;
    }
    result.push(current);
    if (count > 2 && current.trim().length > 0) {
      result.push(`  ... (repeated ${count} times)`);
    } else if (count === 2) {
      result.push(current);
    }
    index += count;
  }
  return result;
}

function normalizeForMatch(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function isWorkspaceStackFrame(line: string, workspaceRoot?: string): boolean {
  if (INTERNAL_FRAME_RE.test(line)) return false;
  const match = STACK_FRAME_RE.exec(line);
  if (!match) return false;
  const candidate = (match[1] ?? match[2] ?? match[3] ?? "").trim().replace(/^file:\/\//i, "");
  if (candidate.length === 0 || INTERNAL_FRAME_RE.test(candidate)) return false;
  const normCandidate = normalizeForMatch(candidate);
  if (workspaceRoot) {
    const normRoot = normalizeForMatch(NodePath.resolve(workspaceRoot));
    if (normCandidate.startsWith(`${normRoot}/`) || normCandidate === normRoot) return true;
  }
  return /^(?:apps|packages|src|scripts|test|tests)\//.test(normCandidate);
}

function isErrorLine(line: string): boolean {
  return /\b(?:error|failed|fail|exception|fatal|assertionerror)\b|^FAIL\s|^\s*×\s|error TS\d+:/i.test(
    line,
  );
}

function isWarningLine(line: string): boolean {
  return /\b(?:warn|warning)\b/i.test(line);
}

function collectSignals(lines: ReadonlyArray<string>, exitCode?: number): ReadonlyArray<string> {
  let errors = 0;
  let warnings = 0;
  const codes = new Set<string>();
  for (const line of lines) {
    if (isErrorLine(line)) errors += 1;
    else if (isWarningLine(line)) warnings += 1;
    for (const match of line.matchAll(ERROR_SIGNAL_RE)) {
      if (match[1] && codes.size < 4) codes.add(match[1]);
    }
  }
  const signals: Array<string> = [];
  if (warnings > 0) signals.push(`${warnings} warning${warnings === 1 ? "" : "s"}`);
  if (errors > 0) signals.push(`${errors} error${errors === 1 ? "" : "s"}`);
  for (const code of codes) signals.push(code);
  if (exitCode !== undefined) signals.push(`exit=${exitCode}`);
  return signals;
}

function makeFoldTag(
  foldedLines: number,
  refId: string | undefined,
  signals: ReadonlyArray<string>,
) {
  const handle = refId ? ` -> #${refId}` : "";
  const details = signals.length > 0 ? ` | contains: ${signals.join(", ")}` : "";
  const hint = refId ? " | call coop_expand_ref to inspect" : "";
  return `[Folded ${foldedLines} lines${handle}${details}${hint}]`;
}

function summarizeJsonValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value !== "object") return typeof value;
  if (depth >= 2) return Array.isArray(value) ? `[Array(${value.length})]` : "{...}";
  if (Array.isArray(value)) {
    return value.length === 0 ? [] : [summarizeJsonValue(value[0], depth + 1)];
  }
  const entries = Object.entries(value as Record<string, unknown>).slice(0, 12);
  return Object.fromEntries(entries.map(([k, v]) => [k, summarizeJsonValue(v, depth + 1)]));
}

function tryFoldJson(text: string, refId: string | undefined): string | undefined {
  const trimmed = text.trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const totalLines = text.split("\n").length;
  if (Array.isArray(parsed)) {
    const sample = JSON.stringify(parsed.slice(0, 2), null, 2).slice(0, 1_400);
    const schema = JSON.stringify(summarizeJsonValue(parsed));
    const tag = makeFoldTag(totalLines, refId, [`json_array(${parsed.length})`]);
    return `${tag}\nSchema: ${schema}\nFirst 2 items of ${parsed.length}:\n${sample}`;
  }
  if (parsed !== null && typeof parsed === "object") {
    const keys = Object.keys(parsed as Record<string, unknown>);
    const schema = JSON.stringify(summarizeJsonValue(parsed), null, 2).slice(0, 1_200);
    const preview = JSON.stringify(
      Object.fromEntries(Object.entries(parsed as Record<string, unknown>).slice(0, 2)),
      null,
      2,
    ).slice(0, 1_000);
    const tag = makeFoldTag(totalLines, refId, [`json_object(${keys.length} keys)`]);
    return `${tag}\nSchema:\n${schema}\nSample entries:\n${preview}`;
  }
  return undefined;
}

function tryFoldGitDiff(
  lines: ReadonlyArray<string>,
  refId: string | undefined,
  signals: ReadonlyArray<string>,
): string | undefined {
  if (!lines.some((line) => line.startsWith("diff --git "))) return undefined;
  const kept: Array<string> = [];
  let hunkLines = 0;
  let folded = 0;
  for (const line of lines) {
    if (
      line.startsWith("diff --git ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("@@ ")
    ) {
      kept.push(line);
      hunkLines = 0;
    } else if (hunkLines < 6) {
      kept.push(line);
      hunkLines += 1;
    } else {
      folded += 1;
    }
  }
  if (folded === 0) return undefined;
  return `${kept.slice(0, 90).join("\n")}\n${makeFoldTag(folded, refId, signals)}`;
}

function tryFoldHtml(
  text: string,
  refId: string | undefined,
  signals: ReadonlyArray<string>,
): string | undefined {
  if (!/<(?:!doctype\s+html|html|head|body|div|article)\b/i.test(text)) return undefined;
  const stripped = text
    .replace(/<(script|style|noscript)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const head = stripped.slice(0, 30);
  const tail = stripped.slice(-10);
  const folded = Math.max(0, stripped.length - head.length - tail.length);
  return [...head, makeFoldTag(folded, refId, signals), ...tail].join("\n");
}

function foldWithBusinessFrames(input: {
  readonly lines: ReadonlyArray<string>;
  readonly workspaceRoot?: string | undefined;
  readonly exitCode?: number | undefined;
  readonly refId?: string | undefined;
  readonly signals: ReadonlyArray<string>;
  readonly command?: string | undefined;
}): string {
  const { lines, workspaceRoot, exitCode, refId, signals, command } = input;
  const hasFailure = (exitCode !== undefined && exitCode !== 0) || lines.some(isErrorLine);
  const isTestOrCheck =
    /\b(?:vitest|jest|tsc|tsgo|oxlint|eslint|vp\s+test|vp\s+lint|typecheck)\b/i.test(
      command ?? "",
    ) ||
    lines.some((line) =>
      /^(?:FAIL|PASS)\s|Test Files\s|error TS\d+:|Found \d+ warning|×\s/.test(line.trim()),
    );

  const keep = new Set<number>();
  const headCount = isTestOrCheck ? 10 : 18;
  const tailCount = 15;
  for (let i = 0; i < Math.min(headCount, lines.length); i++) keep.add(i);
  for (let i = Math.max(0, lines.length - tailCount); i < lines.length; i++) keep.add(i);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (isWorkspaceStackFrame(line, workspaceRoot)) {
      keep.add(i);
      if (i > 0) keep.add(i - 1);
      if (i + 1 < lines.length) keep.add(i + 1);
      continue;
    }
    if (hasFailure && isErrorLine(line)) {
      for (let d = -2; d <= 2; d++) {
        const idx = i + d;
        if (idx >= 0 && idx < lines.length && !INTERNAL_FRAME_RE.test(lines[idx]!)) {
          keep.add(idx);
        }
      }
      continue;
    }
    if (isTestOrCheck && /^(?:FAIL|Test Files|Tests|Found \d+|error TS\d+:)/.test(line.trim())) {
      keep.add(i);
    }
  }

  const out: Array<string> = [];
  let foldedTotal = 0;
  let internalGap = 0;
  let normalGap = 0;
  const flushGap = () => {
    if (internalGap > 0 && normalGap === 0) {
      out.push(`  [... ${internalGap} internal/node_modules frames folded ...]`);
    } else if (internalGap + normalGap > 0) {
      out.push(makeFoldTag(internalGap + normalGap, refId, signals));
    }
    foldedTotal += internalGap + normalGap;
    internalGap = 0;
    normalGap = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (keep.has(i)) {
      flushGap();
      out.push(line);
    } else if (INTERNAL_FRAME_RE.test(line)) {
      internalGap += 1;
    } else {
      normalGap += 1;
    }
  }
  flushGap();
  if (foldedTotal === 0) return lines.join("\n");
  // Ensure the spoiler handle appears at least once when only internal frames were folded.
  if (refId && !out.some((line) => line.includes(`#${refId}`))) {
    out.push(makeFoldTag(foldedTotal, refId, signals));
  }
  return out.join("\n");
}

export function foldToolOutput(input: FoldToolOutputInput): FoldToolOutputResult {
  const originalChars = input.text.length;
  const threshold = input.thresholdChars ?? DEFAULT_OUTPUT_DIET_THRESHOLD_CHARS;
  const cleaned = stripAnsiAndProgress(input.text);
  const dedupedLines = deduplicateConsecutiveLines(cleaned.split("\n"));
  const normalized = dedupedLines.join("\n");
  const signals = collectSignals(dedupedLines, input.exitCode);

  if (normalized.length <= threshold) {
    const savedChars = Math.max(0, originalChars - normalized.length);
    return {
      text: normalized,
      folded: savedChars > 0,
      originalChars,
      foldedChars: normalized.length,
      savedChars,
      estimatedTokensSaved: estimateTokens(savedChars),
      summarySignals: signals,
    };
  }

  const foldedText =
    tryFoldJson(normalized, input.refId) ??
    tryFoldGitDiff(dedupedLines, input.refId, signals) ??
    tryFoldHtml(normalized, input.refId, signals) ??
    foldWithBusinessFrames({
      lines: dedupedLines,
      workspaceRoot: input.workspaceRoot,
      exitCode: input.exitCode,
      refId: input.refId,
      signals,
      command: input.command,
    });

  const savedChars = Math.max(0, originalChars - foldedText.length);
  return {
    text: foldedText,
    folded: true,
    originalChars,
    foldedChars: foldedText.length,
    savedChars,
    estimatedTokensSaved: estimateTokens(savedChars),
    summarySignals: signals,
  };
}
