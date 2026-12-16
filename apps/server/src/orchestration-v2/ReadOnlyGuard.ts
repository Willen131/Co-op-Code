// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface ReadOnlyToolRequestCheckInput {
  readonly kind: string;
  readonly command?: string | null | undefined;
  readonly prompt?: string | null | undefined;
  readonly toolName?: string | null | undefined;
  readonly targetPaths?: ReadonlyArray<string> | undefined;
  readonly attachmentsDir?: string | null | undefined;
  readonly allowedAttachmentPaths?: ReadonlySet<string> | undefined;
}

const SAFE_READ_UTILITIES = new Set([
  "ls",
  "dir",
  "get-childitem",
  "gci",
  "cat",
  "get-content",
  "gc",
  "head",
  "tail",
  "wc",
  "pwd",
  "get-location",
  "gl",
  "select-string",
  "sls",
  "select-object",
  "measure-object",
  "grep",
  "egrep",
  "fgrep",
  "stat",
  "file",
  "which",
  "where",
]);

const WRITE_OR_SHELL_BLOCKLIST = new Set([
  "set-content",
  "out-file",
  "add-content",
  "clear-content",
  "new-item",
  "remove-item",
  "copy-item",
  "move-item",
  "rename-item",
  "rm",
  "del",
  "erase",
  "rmdir",
  "rd",
  "ri",
  "mi",
  "cpi",
  "ni",
  "sc",
  "ac",
  "clc",
  "mv",
  "cp",
  "touch",
  "mkdir",
  "md",
  "chmod",
  "chown",
  "tee",
  "truncate",
  "dd",
  "sed",
  "perl",
  "npm",
  "pnpm",
  "yarn",
  "npx",
  "pnpx",
  "node",
  "python",
  "python3",
  "bash",
  "sh",
  "pwsh",
  "powershell",
  "cmd",
  "invoke-expression",
  "iex",
]);

const PURE_READ_TOOL_NAMES = new Set([
  "read",
  "skill",
  "read_file",
  "view_file",
  "glob",
  "grep",
  "file_search",
  "web_search",
  "websearch",
  "web_fetch",
  "webfetch",
  "coop_web_fetch",
  "list_dir",
  "ls",
]);

function parseCommandSegments(raw: string): ReadonlyArray<ReadonlyArray<string>> | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n`]/.test(trimmed) || trimmed.includes("$(") || trimmed.includes("${")) {
    return null;
  }
  const normalized = trimmed.replace(/\b[12]>&[12]\b/g, " ");
  const segments: Array<Array<string>> = [];
  let currentSegment: Array<string> = [];
  let currentToken = "";
  let quote: "'" | '"' | null = null;

  const flushToken = () => {
    if (currentToken.length > 0) {
      currentSegment.push(currentToken);
      currentToken = "";
    }
  };
  const flushSegment = (): boolean => {
    flushToken();
    if (currentSegment.length === 0) return false;
    segments.push(currentSegment);
    currentSegment = [];
    return true;
  };

  for (let index = 0; index < normalized.length; index += 1) {
    const ch = normalized[index]!;
    if (quote !== null) {
      if (ch === "\\" && quote === '"' && index + 1 < normalized.length) {
        const nextChar = normalized[index + 1]!;
        if (nextChar === '"' || nextChar === "\\") {
          currentToken += nextChar;
          index += 1;
          continue;
        }
      }
      if (ch === quote) quote = null;
      else currentToken += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ">" || ch === "<" || ch === "(" || ch === ")") return null;
    if (ch === ";") {
      if (!flushSegment()) return null;
      continue;
    }
    if (ch === "|" || ch === "&") {
      const next = normalized[index + 1];
      if (ch === "&" && next !== "&") return null;
      if (next === ch) index += 1;
      if (!flushSegment()) return null;
      continue;
    }
    if (/\s/.test(ch)) {
      flushToken();
      continue;
    }
    currentToken += ch;
  }
  if (quote !== null || !flushSegment()) return null;
  return segments;
}

function isAllowedSegment(tokens: ReadonlyArray<string>): boolean {
  if (tokens.length === 0) return false;
  const head = tokens[0]!.toLowerCase().replace(/\.exe$/, "");
  const args = tokens.slice(1);
  if (WRITE_OR_SHELL_BLOCKLIST.has(head)) return false;

  if (head === "git") {
    let idx = 0;
    while (idx < args.length && (args[idx] === "--no-pager" || args[idx] === "-p")) idx += 1;
    const sub = args[idx]?.toLowerCase();
    const rest = args.slice(idx + 1);
    if (!sub) return false;
    if (sub === "branch") {
      return rest.length === 1 && rest[0] === "--show-current";
    }
    if (
      sub === "status" ||
      sub === "diff" ||
      sub === "log" ||
      sub === "show" ||
      sub === "rev-parse"
    ) {
      return !rest.some(
        (arg) => arg === "-o" || arg.startsWith("--output") || arg === "--ext-diff",
      );
    }
    return false;
  }
  if (head === "rg" || head === "ripgrep") {
    return !args.some((arg) => arg === "--pre" || arg.startsWith("--pre="));
  }
  if (head === "vp") {
    if (args[0] === "check" || args[0] === "typecheck") {
      return !args.some((arg) => arg === "--fix" || arg === "--write");
    }
    if (args[0] === "run" && args[1] === "typecheck") return true;
    if (args[0] === "test" && args[1] === "run") {
      return !args.some((arg) => arg === "-u" || arg === "--update");
    }
    return false;
  }
  if (head === "vpr") {
    return (args[0] === "typecheck" || args[0] === "check") && !args.includes("--fix");
  }
  if (head === "cargo") {
    if (args[0] === "test" || args[0] === "check") return true;
    if (args[0] === "fmt") return args.includes("--check");
    return false;
  }
  return SAFE_READ_UTILITIES.has(head);
}

const WINDOWS_DRIVE_PREFIX_PATTERN = /^[a-z]:(?:[\\/]|$)/i;
const GLOB_META_PATTERN = /[*?[\]{}]/;

function stripWindowsLongPathPrefix(value: string): string {
  if (value.startsWith("\\\\?\\UNC\\")) {
    return `\\\\${value.slice(8)}`;
  }
  if (value.startsWith("\\\\?\\")) {
    return value.slice(4);
  }
  return value;
}

function tryRealpath(target: string): string | null {
  try {
    const realpathFn = NodeFS.realpathSync.native ?? NodeFS.realpathSync;
    return stripWindowsLongPathPrefix(realpathFn(target));
  } catch {
    return null;
  }
}

function resolvePathFollowingSymlinks(resolved: string, maxSymlinkHops = 16): string {
  let current = resolved;
  for (let hop = 0; hop < maxSymlinkHops; hop += 1) {
    const direct = tryRealpath(current);
    if (direct !== null) {
      return direct;
    }
    const pendingSegments: Array<string> = [];
    let cursor = current;
    let redirected: string | null = null;
    while (true) {
      const real = tryRealpath(cursor);
      if (real !== null) {
        return pendingSegments.length === 0
          ? real
          : NodePath.join(real, ...pendingSegments.reverse());
      }
      try {
        if (NodeFS.lstatSync(cursor).isSymbolicLink()) {
          const linkTarget = NodeFS.readlinkSync(cursor);
          const nextBase = NodePath.resolve(NodePath.dirname(cursor), linkTarget);
          redirected =
            pendingSegments.length === 0
              ? nextBase
              : NodePath.join(nextBase, ...pendingSegments.reverse());
          break;
        }
      } catch {
        // Entry does not exist; walk up to an existing ancestor.
      }
      const parent = NodePath.dirname(cursor);
      if (parent === cursor) {
        return current;
      }
      pendingSegments.push(NodePath.basename(cursor));
      cursor = parent;
    }
    if (redirected === null) {
      return current;
    }
    current = redirected;
  }
  return current;
}

export function normalizePathForGuard(rawPath: string): string {
  const trimmed = stripWindowsLongPathPrefix(rawPath.trim());
  if (trimmed.length === 0) {
    return "";
  }
  const isWindowsHost = NodePath.sep === "\\";
  const hasWindowsDrive = WINDOWS_DRIVE_PREFIX_PATTERN.test(trimmed);
  let candidate: string;
  if (hasWindowsDrive && !isWindowsHost) {
    candidate = /^[a-z]:$/i.test(trimmed) ? `${trimmed}/` : NodePath.win32.normalize(trimmed);
  } else {
    candidate = resolvePathFollowingSymlinks(NodePath.resolve(trimmed));
  }
  let unified = candidate.replace(/\\/g, "/");
  unified = unified.startsWith("//")
    ? `//${unified.slice(2).replace(/\/+/g, "/")}`
    : unified.replace(/\/+/g, "/");
  if (isWindowsHost || WINDOWS_DRIVE_PREFIX_PATTERN.test(unified)) {
    unified = unified.toLowerCase();
  }
  if (/^[a-z]:$/i.test(unified)) {
    return `${unified}/`;
  }
  while (unified.length > 1 && unified.endsWith("/") && !/^[a-z]:\/$/i.test(unified)) {
    unified = unified.slice(0, -1);
  }
  return unified;
}

export function isPathInsideDir(targetPath: string, dirPath: string): boolean {
  const normTarget = normalizePathForGuard(targetPath);
  const normDir = normalizePathForGuard(dirPath);
  if (normTarget.length === 0 || normDir.length === 0) {
    return false;
  }
  const prefix = normDir.endsWith("/") ? normDir : `${normDir}/`;
  return normTarget === normDir || normTarget.startsWith(prefix);
}

function expandHomePrefix(rawPath: string): string {
  const home = NodeOS.homedir();
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return NodePath.join(home, rawPath.slice(2));
  }
  if (rawPath.startsWith("$HOME/") || rawPath.startsWith("$HOME\\")) {
    return NodePath.join(home, rawPath.slice(6));
  }
  if (rawPath.startsWith("${HOME}/") || rawPath.startsWith("${HOME}\\")) {
    return NodePath.join(home, rawPath.slice(8));
  }
  if (/^%userprofile%[\\/]/i.test(rawPath)) {
    return NodePath.join(home, rawPath.slice(14));
  }
  return rawPath;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globSegmentMatches(segmentPattern: string, candidate: string): boolean {
  const regexSource = segmentPattern
    .split("")
    .map((ch) => (ch === "*" ? ".*" : ch === "?" ? "." : escapeRegExp(ch)))
    .join("");
  return new RegExp(`^${regexSource}$`, "i").test(candidate);
}

function isGlobTargetingAttachmentsDir(rawTarget: string, normAttachmentsDir: string): boolean {
  const trimmed = rawTarget.trim();
  if (!GLOB_META_PATTERN.test(trimmed)) {
    return false;
  }
  const expanded = expandHomePrefix(trimmed);
  const unifiedLower = expanded.replace(/\\/g, "/").toLowerCase();
  const dirBase = NodePath.posix.basename(normAttachmentsDir).toLowerCase();
  if (dirBase.length > 0) {
    const dirPattern = new RegExp(
      `(?:^|/|[*?\\[\\]{}])${escapeRegExp(dirBase)}(?:$|/|[*?\\[\\]{}])`,
      "i",
    );
    if (dirPattern.test(unifiedLower)) {
      return true;
    }
  }
  const firstGlobIndex = unifiedLower.search(GLOB_META_PATTERN);
  if (firstGlobIndex <= 0) {
    return false;
  }
  const beforeGlob = expanded.slice(0, firstGlobIndex).replace(/\\/g, "/");
  const lastSlash = beforeGlob.lastIndexOf("/");
  if (lastSlash < 0) {
    return false;
  }
  const prefixSlice = beforeGlob.slice(0, lastSlash);
  const staticDirRaw =
    lastSlash === 0 ? "/" : /^[a-z]:$/i.test(prefixSlice) ? `${prefixSlice}/` : prefixSlice;
  const normStaticDir = normalizePathForGuard(staticDirRaw);
  if (normStaticDir.length === 0) {
    return false;
  }
  if (isPathInsideDir(normStaticDir, normAttachmentsDir)) {
    return true;
  }
  if (!isPathInsideDir(normAttachmentsDir, normStaticDir)) {
    return false;
  }
  const staticPrefix = normStaticDir.endsWith("/") ? normStaticDir : `${normStaticDir}/`;
  const relativeToAttachments = normAttachmentsDir.slice(staticPrefix.length);
  const firstRelSegment = relativeToAttachments.split("/")[0] ?? "";
  const remainingGlob = unifiedLower.slice(lastSlash + 1);
  if (remainingGlob.includes("**")) {
    return true;
  }
  const firstGlobSegment = remainingGlob.split("/")[0] ?? "";
  return firstRelSegment.length > 0 && globSegmentMatches(firstGlobSegment, firstRelSegment);
}

export function isBlockedReadOnlyPathAccess(input: {
  readonly targetPath: string;
  readonly attachmentsDir?: string | null | undefined;
  readonly allowedAttachmentPaths?: ReadonlySet<string> | undefined;
}): boolean {
  const rawAttachmentsDir = input.attachmentsDir?.trim() ?? "";
  const rawTarget = input.targetPath.trim();
  if (rawAttachmentsDir.length === 0 || rawTarget.length === 0) {
    return false;
  }
  const normAttachmentsDir = normalizePathForGuard(rawAttachmentsDir);
  if (normAttachmentsDir.length === 0) {
    return false;
  }
  if (isGlobTargetingAttachmentsDir(rawTarget, normAttachmentsDir)) {
    return true;
  }
  const normTarget = normalizePathForGuard(expandHomePrefix(rawTarget));
  if (!isPathInsideDir(normTarget, normAttachmentsDir)) {
    return false;
  }
  if (normTarget === normAttachmentsDir) {
    return true;
  }
  if (!input.allowedAttachmentPaths || input.allowedAttachmentPaths.size === 0) {
    return true;
  }
  for (const allowed of input.allowedAttachmentPaths) {
    if (normalizePathForGuard(allowed) === normTarget) {
      return false;
    }
  }
  return true;
}

const PATH_INPUT_KEYS = new Set([
  "file_path",
  "path",
  "filePath",
  "pattern",
  "dir",
  "directory",
  "target",
  "cwd",
  "glob",
]);

function collectCandidatePaths(
  value: unknown,
  out: Array<string>,
  seen: Set<string>,
  visited: Set<object>,
  depth: number,
): void {
  if (depth > 4 || value === null || value === undefined) {
    return;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        collectCandidatePaths(JSON.parse(trimmed), out, seen, visited, depth + 1);
      } catch {
        // Ignore non-JSON string payloads.
      }
    }
    return;
  }
  if (typeof value !== "object" || visited.has(value)) {
    return;
  }
  visited.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectCandidatePaths(item, out, seen, visited, depth + 1);
    }
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (PATH_INPUT_KEYS.has(key) || key === "paths") {
      if (typeof entry === "string") {
        const trimmed = entry.trim();
        if (trimmed.length > 0 && !seen.has(trimmed)) {
          seen.add(trimmed);
          out.push(trimmed);
        }
      } else if (Array.isArray(entry)) {
        for (const item of entry) {
          if (typeof item === "string") {
            const trimmed = item.trim();
            if (trimmed.length > 0 && !seen.has(trimmed)) {
              seen.add(trimmed);
              out.push(trimmed);
            }
          }
        }
      }
    } else if (entry !== null && typeof entry === "object") {
      collectCandidatePaths(entry, out, seen, visited, depth + 1);
    }
  }
}

export function extractCandidatePathsFromToolInput(toolInput: unknown): ReadonlyArray<string> {
  const out: Array<string> = [];
  collectCandidatePaths(toolInput, out, new Set(), new Set(), 0);
  return out;
}

const SEARCH_COMMANDS_WITH_PATTERN_FIRST = new Set([
  "rg",
  "ripgrep",
  "grep",
  "egrep",
  "fgrep",
  "select-string",
  "sls",
]);

function isAbsoluteOrDrivePath(value: string): boolean {
  return (
    NodePath.isAbsolute(value) ||
    WINDOWS_DRIVE_PREFIX_PATTERN.test(value) ||
    value.startsWith("/") ||
    value.startsWith("\\\\")
  );
}

function isRelativeAttachmentSegmentReference(token: string, attachmentsBase: string): boolean {
  if (attachmentsBase.length === 0) {
    return false;
  }
  return token
    .replace(/\\/g, "/")
    .split("/")
    .some((segment) => segment.length > 0 && segment.toLowerCase() === attachmentsBase);
}

function isBlockedCommandSegmentAttachmentAccess(
  tokens: ReadonlyArray<string>,
  attachmentsDir: string,
  allowedAttachmentPaths?: ReadonlySet<string> | undefined,
): boolean {
  const head = tokens[0]?.toLowerCase().replace(/\.exe$/, "") ?? "";
  const normAttachmentsDir = normalizePathForGuard(attachmentsDir);
  const attachmentsBase = NodePath.posix.basename(normAttachmentsDir).toLowerCase();
  const isSearchCmd = SEARCH_COMMANDS_WITH_PATTERN_FIRST.has(head);
  let hasExplicitPatternFlag = false;
  let positionalIndex = 0;

  for (const rawToken of tokens.slice(1)) {
    const token = rawToken.trim();
    if (token.length === 0) continue;
    const isFlag = token.startsWith("-");
    const candidates: Array<string> = [];
    if (isFlag) {
      const lowerFlag = token.toLowerCase();
      if (
        lowerFlag === "-e" ||
        lowerFlag === "-f" ||
        lowerFlag === "--regexp" ||
        lowerFlag === "--file" ||
        lowerFlag.startsWith("--regexp=") ||
        lowerFlag.startsWith("--file=") ||
        lowerFlag === "-pattern" ||
        lowerFlag.startsWith("-pattern=")
      ) {
        hasExplicitPatternFlag = true;
      }
      const eqIndex = token.indexOf("=");
      if (eqIndex > 0 && eqIndex < token.length - 1) {
        candidates.push(token.slice(eqIndex + 1));
      }
    } else {
      candidates.push(token);
      positionalIndex += 1;
    }
    for (const candidate of candidates) {
      if (
        isBlockedReadOnlyPathAccess({
          targetPath: candidate,
          attachmentsDir,
          allowedAttachmentPaths,
        })
      ) {
        return true;
      }
      const expanded = expandHomePrefix(candidate);
      const isPatternPositional =
        !isFlag && isSearchCmd && !hasExplicitPatternFlag && positionalIndex === 1;
      if (
        !isPatternPositional &&
        !isAbsoluteOrDrivePath(expanded) &&
        isRelativeAttachmentSegmentReference(candidate, attachmentsBase)
      ) {
        const resolvedCandidate = normalizePathForGuard(expanded);
        const isAllowlisted =
          resolvedCandidate !== normAttachmentsDir &&
          allowedAttachmentPaths !== undefined &&
          Array.from(allowedAttachmentPaths).some(
            (allowed) => normalizePathForGuard(allowed) === resolvedCandidate,
          );
        if (!isAllowlisted) {
          return true;
        }
      }
    }
  }
  return false;
}

function isBlockedReadOnlyCommand(
  cmd: string,
  attachmentsDir?: string | null | undefined,
  allowedAttachmentPaths?: ReadonlySet<string> | undefined,
): boolean {
  const segments = parseCommandSegments(cmd);
  if (segments === null || segments.length === 0 || !segments.every(isAllowedSegment)) {
    return true;
  }
  const trimmedAttachmentsDir = attachmentsDir?.trim() ?? "";
  if (trimmedAttachmentsDir.length === 0) {
    return false;
  }
  return segments.some((tokens) =>
    isBlockedCommandSegmentAttachmentAccess(tokens, trimmedAttachmentsDir, allowedAttachmentPaths),
  );
}

export function isAllowedReadOnlyShellCommand(cmd: string): boolean {
  const segments = parseCommandSegments(cmd);
  return segments !== null && segments.length > 0 && segments.every(isAllowedSegment);
}

export function isBlockedReadOnlyToolRequest(input: ReadOnlyToolRequestCheckInput): boolean {
  if (input.targetPaths && input.targetPaths.length > 0 && input.attachmentsDir) {
    for (const targetPath of input.targetPaths) {
      if (
        isBlockedReadOnlyPathAccess({
          targetPath,
          attachmentsDir: input.attachmentsDir,
          allowedAttachmentPaths: input.allowedAttachmentPaths,
        })
      ) {
        return true;
      }
    }
  }
  if (input.kind === "file-read" || input.kind === "user_input" || input.kind === "auth_refresh") {
    return false;
  }
  if (input.kind === "file-change") return true;
  if (input.kind === "command") {
    const candidate = input.command?.trim() || input.prompt?.trim() || "";
    return (
      candidate.length === 0 ||
      isBlockedReadOnlyCommand(candidate, input.attachmentsDir, input.allowedAttachmentPaths)
    );
  }
  const normalizedTool = input.toolName?.trim().toLowerCase() ?? "";
  if (PURE_READ_TOOL_NAMES.has(normalizedTool)) return false;
  if (input.command?.trim()) {
    return isBlockedReadOnlyCommand(
      input.command,
      input.attachmentsDir,
      input.allowedAttachmentPaths,
    );
  }
  return true;
}
