export interface ReadOnlyToolRequestCheckInput {
  readonly kind: string;
  readonly command?: string | null | undefined;
  readonly prompt?: string | null | undefined;
  readonly toolName?: string | null | undefined;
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
  "read_file",
  "view_file",
  "glob",
  "grep",
  "file_search",
  "web_search",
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
        currentToken += normalized[index + 1]!;
        index += 1;
        continue;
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

export function isAllowedReadOnlyShellCommand(cmd: string): boolean {
  const segments = parseCommandSegments(cmd);
  return segments !== null && segments.length > 0 && segments.every(isAllowedSegment);
}

export function isBlockedReadOnlyToolRequest(input: ReadOnlyToolRequestCheckInput): boolean {
  if (input.kind === "file-read" || input.kind === "user_input" || input.kind === "auth_refresh") {
    return false;
  }
  if (input.kind === "file-change") return true;
  if (input.kind === "command") {
    const candidate = input.command?.trim() || input.prompt?.trim() || "";
    return candidate.length === 0 || !isAllowedReadOnlyShellCommand(candidate);
  }
  const normalizedTool = input.toolName?.trim().toLowerCase() ?? "";
  if (PURE_READ_TOOL_NAMES.has(normalizedTool)) return false;
  if (input.command?.trim()) return !isAllowedReadOnlyShellCommand(input.command);
  return true;
}
