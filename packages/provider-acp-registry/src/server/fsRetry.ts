import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RETRY_DELAYS_MS = [100, 200, 400, 800, 1_600] as const;

const MAX_DIAGNOSTIC_CHARS = 4_000;
const DIAGNOSTIC_HEAD_CHARS = 1_800;
const DIAGNOSTIC_TAIL_CHARS = 2_000;
const DIAGNOSTIC_SEPARATOR = "\n... (truncated) ...\n";

function extractErrnoCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth += 1) {
    if (typeof current === "object") {
      if ("code" in current && typeof current.code === "string") {
        return current.code;
      }
      if ("reason" in current && typeof current.reason === "object" && current.reason !== null) {
        if ("cause" in current.reason) {
          current = current.reason.cause;
          continue;
        }
      }
      if ("cause" in current) {
        current = current.cause;
        continue;
      }
    }
    break;
  }
  return undefined;
}

function isRetryableWindowsFsError(error: unknown): boolean {
  const code = extractErrnoCode(error);
  if (code !== undefined && RETRYABLE_FS_CODES.has(code)) return true;
  if (typeof error === "object" && error !== null && "reason" in error) {
    const reason = (error as { readonly reason?: { readonly _tag?: unknown } }).reason;
    if (reason?._tag === "Busy" || reason?._tag === "PermissionDenied") return true;
  }
  return false;
}

export const retryWindowsFsOp = Effect.fn("AcpRegistryFs.retryWindowsFsOp")(function* <A, E, R>(
  operation: Effect.Effect<A, E, R>,
  delaysMs: ReadonlyArray<number> = RETRY_DELAYS_MS,
) {
  for (let attempt = 0; ; attempt += 1) {
    const result = yield* Effect.result(operation);
    if (result._tag === "Success") return result.success;
    if (attempt >= delaysMs.length || !isRetryableWindowsFsError(result.failure)) {
      return yield* Effect.fail(result.failure);
    }
    yield* Effect.sleep(Duration.millis(delaysMs[attempt]!));
  }
});

export function renameWithWindowsRetry(
  fileSystem: FileSystem.FileSystem,
  oldPath: string,
  newPath: string,
  delaysMs?: ReadonlyArray<number>,
) {
  return retryWindowsFsOp(fileSystem.rename(oldPath, newPath), delaysMs);
}

export function removeWithWindowsRetry(
  fileSystem: FileSystem.FileSystem,
  targetPath: string,
  options?: Parameters<FileSystem.FileSystem["remove"]>[1],
  delaysMs?: ReadonlyArray<number>,
) {
  return retryWindowsFsOp(fileSystem.remove(targetPath, options), delaysMs);
}

export function trimDiagnostic(
  text: string | undefined,
  maxChars: number = MAX_DIAGNOSTIC_CHARS,
): string | undefined {
  if (text === undefined) return undefined;
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.length <= maxChars) return trimmed;
  const headChars = Math.min(
    DIAGNOSTIC_HEAD_CHARS,
    Math.floor((maxChars - DIAGNOSTIC_SEPARATOR.length) / 2),
  );
  const tailChars = Math.min(
    DIAGNOSTIC_TAIL_CHARS,
    maxChars - DIAGNOSTIC_SEPARATOR.length - headChars,
  );
  return `${trimmed.slice(0, headChars)}${DIAGNOSTIC_SEPARATOR}${trimmed.slice(-tailChars)}`;
}

export interface BoundedDiagnosticCollector {
  readonly append: (chunk: string) => void;
  readonly tail: (maxChars: number) => string;
  readonly diagnostic: () => string | undefined;
}

export function createDiagnosticCollector(
  maxTailChars: number = DIAGNOSTIC_TAIL_CHARS,
): BoundedDiagnosticCollector {
  let head = "";
  let tail = "";
  let totalLength = 0;
  return {
    append(chunk: string) {
      if (chunk.length === 0) return;
      totalLength += chunk.length;
      if (head.length < DIAGNOSTIC_HEAD_CHARS) {
        head += chunk.slice(0, DIAGNOSTIC_HEAD_CHARS - head.length);
      }
      const nextTail = `${tail}${chunk}`;
      tail = nextTail.length > maxTailChars ? nextTail.slice(-maxTailChars) : nextTail;
    },
    tail(maxChars: number) {
      return tail.slice(-maxChars);
    },
    diagnostic() {
      if (totalLength === 0) return undefined;
      if (totalLength <= tail.length) return trimDiagnostic(tail);
      return trimDiagnostic(`${head}${DIAGNOSTIC_SEPARATOR}${tail}`);
    },
  };
}
