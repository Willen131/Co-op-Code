// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { OrchestratorMcpFailure } from "@coop-code/contracts";
import * as Effect from "effect/Effect";

import { isPathInsideDir } from "./ReadOnlyGuard.ts";

const MAX_BRIEFING_CONTEXT_CHARS = 2_500;
const MAX_FOCUS_FILES = 12;
const MAX_ONE_HOP_FILES = 6;
const MAX_FILE_READ_BYTES = 256 * 1024;

export interface BuildBriefingContextInput {
  readonly workspaceRoot: string;
  readonly focusFiles?: ReadonlyArray<string> | undefined;
  readonly allowedPaths?: ReadonlyArray<string> | undefined;
  readonly maxChars?: number | undefined;
}

export interface BriefingPackResult {
  readonly text: string;
  readonly includedFiles: ReadonlyArray<string>;
  readonly oneHopFiles: ReadonlyArray<string>;
  readonly truncated: boolean;
}

function assertWorkspaceRelativeFile(workspaceRoot: string, rawFile: string): string {
  const trimmed = rawFile.trim();
  if (trimmed.length === 0 || NodePath.isAbsolute(trimmed) || /^[a-z]:/i.test(trimmed)) {
    throw new Error(`Focus file "${rawFile}" must be a workspace-relative path.`);
  }
  const realpath = NodeFS.realpathSync.native ?? NodeFS.realpathSync;
  const realRoot = realpath(NodePath.resolve(workspaceRoot));
  const candidate = NodePath.resolve(realRoot, trimmed);
  if (!isPathInsideDir(candidate, realRoot)) {
    throw new Error(`Focus file "${rawFile}" escapes workspace root.`);
  }
  if (!NodeFS.existsSync(candidate)) {
    throw new Error(`Focus file "${rawFile}" does not exist in workspace.`);
  }
  const realCandidate = realpath(candidate);
  if (!isPathInsideDir(realCandidate, realRoot)) {
    throw new Error(`Focus file "${rawFile}" resolves outside workspace root.`);
  }
  if (!NodeFS.statSync(realCandidate).isFile()) {
    throw new Error(`Focus file "${rawFile}" is not a regular file.`);
  }
  return realCandidate;
}

function cleanSignatureLine(line: string): string {
  return line
    .trim()
    .replace(/\s*\{\s*$/, "")
    .replace(/\s*=>\s*\{.*$/, " => ...")
    .slice(0, 140);
}

export function extractExportedSignatures(source: string): ReadonlyArray<string> {
  const signatures: Array<string> = [];
  const lines = source.split(/\r?\n/);
  let inExportClass = false;
  let braceDepth = 0;

  for (let i = 0; i < lines.length && signatures.length < 28; i++) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (trimmed.length === 0 || trimmed.startsWith("//") || trimmed.startsWith("*")) continue;

    if (inExportClass) {
      const opens = (raw.match(/\{/g) ?? []).length;
      const closes = (raw.match(/\}/g) ?? []).length;
      if (
        braceDepth === 1 &&
        /^(?:readonly\s+|public\s+|async\s+|static\s+|get\s+|set\s+)?[a-zA-Z_]\w*\s*(?:<[^>]+>)?\s*\(/.test(
          trimmed,
        ) &&
        !/^(?:if|for|while|switch|catch|constructor)\b/.test(trimmed)
      ) {
        signatures.push(`  ${cleanSignatureLine(trimmed)}`);
      }
      braceDepth += opens - closes;
      if (braceDepth <= 0) inExportClass = false;
      continue;
    }

    if (/^export\s+(?:default\s+)?(?:abstract\s+)?class\s+/.test(trimmed)) {
      signatures.push(cleanSignatureLine(trimmed));
      const opens = (raw.match(/\{/g) ?? []).length;
      const closes = (raw.match(/\}/g) ?? []).length;
      if (opens > closes) {
        inExportClass = true;
        braceDepth = opens - closes;
      }
      continue;
    }
    if (
      /^export\s+(?:async\s+)?function\s+/.test(trimmed) ||
      /^export\s+(?:interface|type|enum)\s+/.test(trimmed) ||
      /^export\s+const\s+[A-Za-z_]\w*(?:\s*:\s*[^=]+)?\s*=\s*(?:Schema\.|Effect\.fn|Context\.|Layer\.|\(|async\s*\()/.test(
        trimmed,
      )
    ) {
      signatures.push(cleanSignatureLine(trimmed));
    }
  }
  return signatures;
}

const LOCAL_IMPORT_RE = /^\s*import\s+(?:type\s+)?[\s\S]*?\s+from\s+["'](\.\.?\/[^"']+)["']/gm;

function resolveOneHopImport(fromFile: string, specifier: string, realRoot: string): string | null {
  const base = NodePath.resolve(NodePath.dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, `${base}.tsx`, NodePath.join(base, "index.ts")];
  const realpath = NodeFS.realpathSync.native ?? NodeFS.realpathSync;
  for (const candidate of candidates) {
    if (!NodeFS.existsSync(candidate)) continue;
    try {
      const real = realpath(candidate);
      if (isPathInsideDir(real, realRoot) && NodeFS.statSync(real).isFile()) return real;
    } catch {
      continue;
    }
  }
  return null;
}

function readBoundedFile(absPath: string): string {
  const stat = NodeFS.statSync(absPath);
  if (stat.size <= MAX_FILE_READ_BYTES) return NodeFS.readFileSync(absPath, "utf8");
  const fd = NodeFS.openSync(absPath, "r");
  try {
    const buf = Buffer.alloc(MAX_FILE_READ_BYTES);
    const bytes = NodeFS.readSync(fd, buf, 0, MAX_FILE_READ_BYTES, 0);
    return buf.subarray(0, bytes).toString("utf8");
  } finally {
    NodeFS.closeSync(fd);
  }
}

function buildBriefingContextSync(input: BuildBriefingContextInput): BriefingPackResult {
  const maxChars = Math.max(400, input.maxChars ?? MAX_BRIEFING_CONTEXT_CHARS);
  const focusList = (input.focusFiles ?? [])
    .map((f) => f.trim())
    .filter((f) => f.length > 0)
    .slice(0, MAX_FOCUS_FILES);
  const allowedList = (input.allowedPaths ?? []).map((p) => p.trim()).filter((p) => p.length > 0);
  if (focusList.length === 0 && allowedList.length === 0) {
    return { text: "", includedFiles: [], oneHopFiles: [], truncated: false };
  }

  const realpath = NodeFS.realpathSync.native ?? NodeFS.realpathSync;
  const realRoot = realpath(NodePath.resolve(input.workspaceRoot));
  const includedFiles: Array<string> = [];
  const primaryBlocks: Array<string> = [];
  const seenFiles = new Set<string>();
  const oneHopQueue: Array<string> = [];

  for (const rawFile of focusList) {
    const absFile = assertWorkspaceRelativeFile(realRoot, rawFile);
    const rel = NodePath.relative(realRoot, absFile).replace(/\\/g, "/");
    if (seenFiles.has(rel)) continue;
    seenFiles.add(rel);
    includedFiles.push(rel);
    const source = readBoundedFile(absFile);
    const sigs = extractExportedSignatures(source);
    const body = sigs.length > 0 ? sigs.join("\n") : "(no top-level exported symbols)";
    primaryBlocks.push(`### ${rel}\n${body}`);

    for (const match of source.matchAll(LOCAL_IMPORT_RE)) {
      if (oneHopQueue.length >= MAX_ONE_HOP_FILES) break;
      const resolved = match[1] ? resolveOneHopImport(absFile, match[1], realRoot) : null;
      if (!resolved) continue;
      const hopRel = NodePath.relative(realRoot, resolved).replace(/\\/g, "/");
      if (!seenFiles.has(hopRel) && !oneHopQueue.includes(resolved)) {
        oneHopQueue.push(resolved);
      }
    }
  }

  const oneHopFiles: Array<string> = [];
  const oneHopBlocks: Array<string> = [];
  for (const hopAbs of oneHopQueue) {
    const hopRel = NodePath.relative(realRoot, hopAbs).replace(/\\/g, "/");
    const sigs = extractExportedSignatures(readBoundedFile(hopAbs)).filter((line) =>
      /^export\s+(?:interface|type|enum|const\s+\w+\s*=\s*Schema\.)/.test(line),
    );
    if (sigs.length === 0) continue;
    oneHopFiles.push(hopRel);
    oneHopBlocks.push(`### ${hopRel} (referenced contract)\n${sigs.slice(0, 8).join("\n")}`);
  }

  const allowedSection =
    allowedList.length > 0
      ? `Allowed edit paths (do NOT modify files outside these patterns): ${allowedList.join(", ")}`
      : "";

  const header = "<briefing_context>";
  const footer = "</briefing_context>";
  const sections = [...(allowedSection ? [allowedSection] : []), ...primaryBlocks, ...oneHopBlocks];

  let body = "";
  let truncated = false;
  const budget = maxChars - header.length - footer.length - 32;
  for (const section of sections) {
    const sep = body.length === 0 ? "" : "\n\n";
    if (body.length + sep.length + section.length <= budget) {
      body += sep + section;
    } else {
      const remaining = budget - body.length - sep.length;
      if (remaining > 60) {
        body += `${sep}${section.slice(0, remaining).trimEnd()}\n... [truncated]`;
      } else {
        body += "\n... [truncated]";
      }
      truncated = true;
      break;
    }
  }

  return {
    text: `${header}\n${body}\n${footer}`,
    includedFiles,
    oneHopFiles,
    truncated,
  };
}

export const buildBriefingContext = Effect.fn("BriefingPackService.buildBriefingContext")(
  (input: BuildBriefingContextInput) =>
    Effect.try({
      try: () => buildBriefingContextSync(input),
      catch: (error) =>
        new OrchestratorMcpFailure({
          code: "invalid_request",
          message: error instanceof Error ? error.message : String(error),
        }),
    }),
);
