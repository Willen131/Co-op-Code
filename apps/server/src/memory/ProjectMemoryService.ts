import {
  DEFAULT_MEMORY_MAX_BYTES,
  GLOBAL_MEMORY_FILENAME,
  type MemoryScope,
  type ModelSelection,
  nearMemoryLimitBytes,
  parseProjectMemoryEntries,
  ProjectMemoryError,
  type ProjectMemoryExtractInput,
  type ProjectMemoryExtractResult,
  type ProjectMemoryGetInput,
  type ProjectMemoryGetResult,
  type ProjectMemoryPromoteToGlobalInput,
  type ProjectMemoryPromoteToGlobalResult,
  type ProjectMemorySaveInput,
  type ProjectMemorySaveResult,
  type ProjectId,
  resolveMemoryScope,
  serializeProjectMemoryEntries,
  type ThreadId,
  truncateUtf8LinesToMaxBytes,
  utf8ByteLength,
} from "@coop-code/contracts";
import { randomUuidV4 } from "@coop-code/provider-core/server/randomUuid";
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";

export interface ProjectMemoryExtractorInput {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly transcriptDigest: string;
  readonly existingEntries: ReadonlyArray<string>;
  readonly modelSelection: ModelSelection;
}

export class ProjectMemoryExtractor extends Context.Reference<
  | ((
      input: ProjectMemoryExtractorInput,
    ) => Effect.Effect<ReadonlyArray<string>, ProjectMemoryError>)
  | undefined
>("coop/memory/ProjectMemoryExtractor", {
  defaultValue: () => undefined,
}) {}

export class ProjectMemoryService extends Context.Service<
  ProjectMemoryService,
  {
    readonly get: (
      input: ProjectMemoryGetInput,
    ) => Effect.Effect<ProjectMemoryGetResult, ProjectMemoryError>;
    readonly save: (
      input: ProjectMemorySaveInput,
    ) => Effect.Effect<ProjectMemorySaveResult, ProjectMemoryError>;
    readonly promoteToGlobal: (
      input: ProjectMemoryPromoteToGlobalInput,
    ) => Effect.Effect<ProjectMemoryPromoteToGlobalResult, ProjectMemoryError>;
    readonly extractFromThread: (
      input: ProjectMemoryExtractInput,
    ) => Effect.Effect<ProjectMemoryExtractResult, ProjectMemoryError>;
  }
>()("@coop-code/server/memory/ProjectMemoryService") {}

function memoryError(
  message: string,
  input?: { readonly projectId?: ProjectId; readonly cause?: unknown },
): ProjectMemoryError {
  return new ProjectMemoryError({
    message,
    ...(input?.projectId === undefined ? {} : { projectId: input.projectId }),
    ...(input?.cause === undefined ? {} : { cause: input.cause }),
  });
}

function scopeErrorContext(scope: MemoryScope, cause?: unknown) {
  return {
    ...(scope.kind === "project" ? { projectId: scope.projectId } : {}),
    ...(cause === undefined ? {} : { cause }),
  };
}

function requireMemoryScope(input: {
  readonly scope?: MemoryScope | undefined;
  readonly projectId?: ProjectId | undefined;
}): Effect.Effect<MemoryScope, ProjectMemoryError> {
  const scope = resolveMemoryScope(input);
  return scope === undefined
    ? Effect.fail(memoryError("Memory scope or projectId is required."))
    : Effect.succeed(scope);
}

const SAFE_DIRECT_PROJECT_ID = /^[A-Za-z0-9_-]+$/;
const WINDOWS_RESERVED_DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;

export function resolveMemoryFilePath(
  path: Path.Path,
  memoriesDir: string,
  scope: MemoryScope,
): Effect.Effect<
  { readonly dirPath: string; readonly fileName: string; readonly filePath: string },
  ProjectMemoryError
> {
  const dirPath = path.resolve(memoriesDir);
  if (scope.kind === "global") {
    const fileName = GLOBAL_MEMORY_FILENAME;
    const filePath = path.resolve(dirPath, fileName);
    return Effect.succeed({ dirPath, fileName, filePath });
  }
  const projectId = scope.projectId;
  const raw = String(projectId).trim();
  const lower = raw.toLowerCase();
  if (
    raw.length === 0 ||
    raw === "." ||
    raw === ".." ||
    raw.includes("\0") ||
    raw.includes("/") ||
    raw.includes("\\") ||
    raw.includes("..") ||
    lower === "_global" ||
    lower === "_global.md" ||
    WINDOWS_RESERVED_DEVICE_NAME.test(raw)
  ) {
    return Effect.fail(
      memoryError("Invalid project identifier for memory storage.", { projectId }),
    );
  }
  const encodedBase = SAFE_DIRECT_PROJECT_ID.test(raw) ? raw : encodeURIComponent(raw);
  if (WINDOWS_RESERVED_DEVICE_NAME.test(encodedBase)) {
    return Effect.fail(
      memoryError("Invalid project identifier for memory storage.", { projectId }),
    );
  }
  const fileName = `${encodedBase}.md`;
  if (fileName.toLowerCase() === GLOBAL_MEMORY_FILENAME.toLowerCase()) {
    return Effect.fail(
      memoryError("Invalid project identifier for memory storage.", { projectId }),
    );
  }
  const filePath = path.resolve(dirPath, fileName);
  const insideDir =
    path.dirname(filePath) === dirPath &&
    path.basename(filePath) === fileName &&
    filePath.startsWith(`${dirPath}${path.sep}`);
  if (!insideDir) {
    return Effect.fail(
      memoryError("Project memory path escapes memories directory.", { projectId }),
    );
  }
  return Effect.succeed({ dirPath, fileName, filePath });
}
const ONE_OFF_CHANGELOG_PATTERNS = [
  /^(updated|modified|edited|created|deleted|added|removed|renamed|fixed)\s+[`'"./A-Za-z0-9_-]+\.[A-Za-z0-9]+$/i,
  /^(已|本次|刚才)?(修改|更新|创建|删除|新增|编辑|重命名)了?\s*[`'"./A-Za-z0-9_-]+(\s*文件)?[。.]?$/,
];

const REUSABLE_RULE_SIGNAL =
  /(根因|原因|避免|禁止|必须|务必|注意|切勿|严禁|规则|总是|优先|不要|because|avoid|must|never|always|prefer|ensure|when\s|if\s|do\s+not|instead\s+of)/i;

function sanitizeMemoryCandidates(
  rawCandidates: ReadonlyArray<string>,
  existingEntries: ReadonlyArray<string>,
): string[] {
  const seen = new Set(
    existingEntries.map((entry) => entry.replace(/\s+/g, " ").trim().toLowerCase()),
  );
  const accepted: string[] = [];
  for (const raw of rawCandidates) {
    for (const line of raw.split(/\r?\n/)) {
      const cleaned = line
        .trim()
        .replace(/^[-*+]\s+/, "")
        .replace(/^\d+[.)]\s+/, "")
        .replace(/\s+/g, " ")
        .trim();
      if (cleaned.length < 10) continue;
      if (ONE_OFF_CHANGELOG_PATTERNS.some((pattern) => pattern.test(cleaned))) continue;
      if (!REUSABLE_RULE_SIGNAL.test(cleaned)) continue;
      const normalizedKey = cleaned.toLowerCase();
      if (seen.has(normalizedKey)) continue;
      seen.add(normalizedKey);
      accepted.push(cleaned);
      if (accepted.length >= 3) return accepted;
    }
  }
  return accepted;
}

function buildExtractionPrompt(
  transcriptDigest: string,
  existingEntries: ReadonlyArray<string>,
): string {
  const existingBlock =
    existingEntries.length > 0 ? existingEntries.map((item) => `- ${item}`).join("\n") : "(none)";
  return [
    "Extract at most 1 to 3 durable, single-line project engineering rules from the troubleshooting session below.",
    "Each line MUST state: <root cause pitfall> -> <long-term prevention rule>.",
    "Strictly exclude one-off file edit changelogs, temporary status updates, or rules already in Existing Memories.",
    'If there are no durable lessons, return {"transcription": ""}.',
    'Return JSON matching {"transcription": "- <line 1>\\n- <line 2>"}.',
    "",
    "Existing Memories:",
    existingBlock,
    "",
    "Thread Digest:",
    transcriptDigest,
  ].join("\n");
}

const MAX_DIGEST_CHARS = 12_000;

function formatTranscriptDigest(
  messages: ReadonlyArray<{ readonly role: string; readonly text: string }>,
  errorNotes: ReadonlyArray<string>,
): string {
  const chunks: string[] = [];
  for (const message of messages) {
    const trimmed = message.text.trim();
    if (!trimmed) continue;
    chunks.push(`[${message.role}]: ${trimmed.slice(0, 2_000)}`);
  }
  for (const err of errorNotes) {
    const trimmed = err.trim();
    if (trimmed) chunks.push(`[error]: ${trimmed.slice(0, 500)}`);
  }
  const joined = chunks.join("\n\n");
  return joined.length <= MAX_DIGEST_CHARS ? joined : joined.slice(-MAX_DIGEST_CHARS);
}
const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const customExtractor = yield* ProjectMemoryExtractor;
  const textGenerationOption = yield* Effect.serviceOption(TextGeneration.TextGeneration);
  const serverSettingsOption = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
  const getMaxBytes: Effect.Effect<number> = Option.isSome(serverSettingsOption)
    ? serverSettingsOption.value.getSettings.pipe(
        Effect.map((settings) => settings.memoryMaxBytes),
        Effect.orElseSucceed(() => DEFAULT_MEMORY_MAX_BYTES),
      )
    : Effect.succeed(DEFAULT_MEMORY_MAX_BYTES);

  const scopeLocks = new Map<string, Semaphore.Semaphore>();
  const withScopeLock = <A, E, R>(
    scope: MemoryScope,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => {
    const key = scope.kind === "global" ? "global" : `project:${scope.projectId}`;
    let lock = scopeLocks.get(key);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      scopeLocks.set(key, lock);
    }
    return lock.withPermits(1)(effect);
  };

  const enforceMode = (targetPath: string, mode: number) =>
    platform === "win32" ? Effect.void : fs.chmod(targetPath, mode).pipe(Effect.ignore);

  const lstatOrNull = (targetPath: string) =>
    fs.lstat(targetPath).pipe(
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.succeed(null),
      ),
    );

  const emptyGetResult = (scope: MemoryScope, maxBytes: number): ProjectMemoryGetResult => ({
    scope,
    projectId: scope.kind === "project" ? scope.projectId : null,
    content: "",
    entries: [],
    byteLength: 0,
    maxBytes,
    nearLimit: false,
    overLimit: false,
    updatedAt: null,
  });

  const get: ProjectMemoryService["Service"]["get"] = Effect.fn("ProjectMemoryService.get")(
    function* (input) {
      const scope = yield* requireMemoryScope(input);
      const { dirPath, filePath } = yield* resolveMemoryFilePath(path, config.memoriesDir, scope);
      const maxBytes = yield* getMaxBytes;
      const projectId = scope.kind === "project" ? scope.projectId : null;
      const dirStat = yield* lstatOrNull(dirPath).pipe(
        Effect.mapError((cause) =>
          memoryError("Could not inspect memories directory.", scopeErrorContext(scope, cause)),
        ),
      );
      if (dirStat === null) {
        return emptyGetResult(scope, maxBytes);
      }
      if (dirStat.type === "SymbolicLink" || dirStat.type !== "Directory") {
        return yield* memoryError(
          "Memories directory must be a real directory.",
          scopeErrorContext(scope),
        );
      }
      const realDir = yield* fs
        .realPath(dirPath)
        .pipe(
          Effect.mapError((cause) =>
            memoryError("Could not resolve memories directory.", scopeErrorContext(scope, cause)),
          ),
        );
      const fileStat = yield* lstatOrNull(filePath).pipe(
        Effect.mapError((cause) =>
          memoryError("Could not inspect memory file.", scopeErrorContext(scope, cause)),
        ),
      );
      if (fileStat === null) {
        return emptyGetResult(scope, maxBytes);
      }
      if (fileStat.type === "SymbolicLink") {
        return yield* memoryError(
          "Memory file must not be a symbolic link.",
          scopeErrorContext(scope),
        );
      }
      if (fileStat.type !== "File") {
        return yield* memoryError("Memory path is not a regular file.", scopeErrorContext(scope));
      }
      const realFile = yield* fs.realPath(filePath).pipe(
        Effect.catchIf(
          (cause) => cause.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
        Effect.mapError((cause) =>
          memoryError("Could not resolve memory file.", scopeErrorContext(scope, cause)),
        ),
      );
      if (realFile === null) {
        return emptyGetResult(scope, maxBytes);
      }
      if (path.dirname(realFile) !== realDir || !isWithinRoot(path, realFile, realDir)) {
        return yield* memoryError(
          "Memory file resolves outside memories directory.",
          scopeErrorContext(scope),
        );
      }
      const content = yield* fs.readFileString(realFile).pipe(
        Effect.catchIf(
          (cause) => cause.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
        Effect.mapError((cause) =>
          memoryError("Could not read memory file.", scopeErrorContext(scope, cause)),
        ),
      );
      if (content === null) {
        return emptyGetResult(scope, maxBytes);
      }
      const byteLength = utf8ByteLength(content);
      const updatedAt = Option.isSome(fileStat.mtime) ? fileStat.mtime.value.toISOString() : null;
      return {
        scope,
        projectId,
        content,
        entries: parseProjectMemoryEntries(content),
        byteLength,
        maxBytes,
        nearLimit: byteLength >= nearMemoryLimitBytes(maxBytes),
        overLimit: byteLength > maxBytes,
        updatedAt,
      };
    },
  );

  const saveUnlocked = Effect.fnUntraced(function* (
    scope: MemoryScope,
    input: ProjectMemorySaveInput,
  ) {
    const { dirPath, fileName } = yield* resolveMemoryFilePath(path, config.memoriesDir, scope);
    const maxBytes = yield* getMaxBytes;
    const rawBytes = utf8ByteLength(input.content);
    if (rawBytes > maxBytes && input.truncateToMaxBytes !== true) {
      return yield* memoryError(
        `Memory exceeds the ${maxBytes}-byte limit (${rawBytes} bytes). Merge and condense existing entries before saving.`,
        scopeErrorContext(scope),
      );
    }
    const truncated = rawBytes > maxBytes;
    const content = truncated
      ? truncateUtf8LinesToMaxBytes(input.content, maxBytes)
      : input.content;

    const dirStat = yield* lstatOrNull(dirPath).pipe(
      Effect.mapError((cause) =>
        memoryError("Could not inspect memories directory.", scopeErrorContext(scope, cause)),
      ),
    );
    if (dirStat !== null) {
      if (dirStat.type === "SymbolicLink" || dirStat.type !== "Directory") {
        return yield* memoryError(
          "Memories directory must be a real directory.",
          scopeErrorContext(scope),
        );
      }
    } else {
      yield* fs
        .makeDirectory(dirPath, { recursive: true })
        .pipe(
          Effect.mapError((cause) =>
            memoryError("Could not ensure memories directory.", scopeErrorContext(scope, cause)),
          ),
        );
    }
    yield* enforceMode(dirPath, 0o700);
    const realDir = yield* fs
      .realPath(dirPath)
      .pipe(
        Effect.mapError((cause) =>
          memoryError("Could not resolve memories directory.", scopeErrorContext(scope, cause)),
        ),
      );
    const targetPath = path.join(realDir, fileName);
    if (path.dirname(targetPath) !== realDir || !isWithinRoot(path, targetPath, realDir)) {
      return yield* memoryError(
        "Project memory path escapes memories directory.",
        scopeErrorContext(scope),
      );
    }
    const existingStat = yield* lstatOrNull(targetPath).pipe(
      Effect.mapError((cause) =>
        memoryError("Could not inspect memory file.", scopeErrorContext(scope, cause)),
      ),
    );
    if (existingStat !== null && existingStat.type === "SymbolicLink") {
      return yield* memoryError(
        "Memory file must not be a symbolic link.",
        scopeErrorContext(scope),
      );
    }

    const tempPath = path.join(realDir, `.${fileName}.${yield* randomUuidV4}.tmp`);
    yield* fs.writeFileString(tempPath, content, { mode: 0o600 }).pipe(
      Effect.andThen(enforceMode(tempPath, 0o600)),
      Effect.andThen(fs.rename(tempPath, targetPath)),
      Effect.andThen(enforceMode(targetPath, 0o600)),
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? Effect.void
          : fs.remove(tempPath, { force: true }).pipe(Effect.ignore),
      ),
      Effect.mapError((cause) =>
        memoryError("Could not atomically write memory file.", scopeErrorContext(scope, cause)),
      ),
    );
    const byteLength = utf8ByteLength(content);
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    return {
      scope,
      projectId: scope.kind === "project" ? scope.projectId : null,
      content,
      entries: parseProjectMemoryEntries(content),
      byteLength,
      maxBytes,
      nearLimit: byteLength >= nearMemoryLimitBytes(maxBytes),
      overLimit: byteLength > maxBytes,
      truncated,
      updatedAt,
    };
  });

  const save: ProjectMemoryService["Service"]["save"] = Effect.fn("ProjectMemoryService.save")(
    function* (input) {
      const scope = yield* requireMemoryScope(input);
      return yield* withScopeLock(scope, saveUnlocked(scope, input));
    },
  );

  const promoteToGlobal: ProjectMemoryService["Service"]["promoteToGlobal"] = Effect.fn(
    "ProjectMemoryService.promoteToGlobal",
  )(function* (input) {
    yield* resolveMemoryFilePath(path, config.memoriesDir, {
      kind: "project",
      projectId: input.sourceProjectId,
    });
    const cleaned = input.text
      .trim()
      .replace(/^[-*+]\s+/, "")
      .replace(/^\d+[.)]\s+/, "")
      .replace(/\s+/g, " ")
      .trim();
    if (cleaned.length === 0) {
      return yield* memoryError("Memory entry text cannot be empty.", {
        projectId: input.sourceProjectId,
      });
    }
    return yield* withScopeLock(
      { kind: "global" },
      Effect.gen(function* () {
        const currentGlobal = yield* get({ scope: { kind: "global" } });
        const normalizedTarget = cleaned.toLowerCase();
        const alreadyExists = currentGlobal.entries.some(
          (entry) => entry.text.replace(/\s+/g, " ").trim().toLowerCase() === normalizedTarget,
        );
        if (alreadyExists) {
          return {
            alreadyExists: true,
            globalMemory: currentGlobal,
          };
        }
        const prefix =
          currentGlobal.content.length === 0
            ? ""
            : currentGlobal.content.endsWith("\n")
              ? currentGlobal.content
              : `${currentGlobal.content}\n`;
        const saved = yield* saveUnlocked(
          { kind: "global" },
          {
            scope: { kind: "global" },
            content: `${prefix}- ${cleaned}\n`,
          },
        );
        const { truncated: _truncated, ...globalMemory } = saved;
        return {
          alreadyExists: false,
          globalMemory,
        };
      }),
    );
  });
  const extractFromThread: ProjectMemoryService["Service"]["extractFromThread"] = Effect.fn(
    "ProjectMemoryService.extractFromThread",
  )(function* (input) {
    const shell = yield* threadManagement
      .getThreadShell(input.threadId)
      .pipe(
        Effect.mapError((cause) =>
          memoryError("Could not load thread shell.", { projectId: input.projectId, cause }),
        ),
      );
    if (shell === null || shell.deletedAt !== null) {
      return yield* memoryError("Thread not found.", { projectId: input.projectId });
    }
    if (shell.projectId !== input.projectId) {
      return yield* memoryError("Thread belongs to a different project.", {
        projectId: input.projectId,
      });
    }
    const records = yield* threadManagement
      .getProjectThreadRecords({ projectId: input.projectId, threadId: input.threadId }, [
        "runs",
        "messages",
        "turnItems",
      ])
      .pipe(
        Effect.mapError((cause) =>
          memoryError("Could not read thread transcript records.", {
            projectId: input.projectId,
            cause,
          }),
        ),
      );
    const hasCompletedRun = records.runs.some((run) => run.status === "completed");
    const hasSubstantiveWork =
      records.messages.some(
        (message) => message.role === "assistant" && message.text.trim().length > 0,
      ) || records.turnItems.some((item) => item.type !== "error" && item.status === "completed");
    if (!hasCompletedRun || !hasSubstantiveWork) {
      return yield* memoryError("Thread has not completed substantive work yet.", {
        projectId: input.projectId,
      });
    }

    const [existing, globalExisting] = yield* Effect.all([
      get({ scope: { kind: "project", projectId: input.projectId } }),
      get({ scope: { kind: "global" } }),
    ]);
    const existingEntries = [
      ...existing.entries.map((entry) => entry.text),
      ...globalExisting.entries.map((entry) => entry.text),
    ];
    const errorNotes = records.turnItems.flatMap((item) =>
      item.type === "error" ? [item.failure.message] : [],
    );
    const transcriptDigest = formatTranscriptDigest(records.messages, errorNotes);

    const rawCandidates =
      customExtractor !== undefined
        ? yield* customExtractor({
            projectId: input.projectId,
            threadId: input.threadId,
            transcriptDigest,
            existingEntries,
            modelSelection: shell.modelSelection,
          })
        : Option.isSome(textGenerationOption)
          ? yield* Effect.scoped(
              Effect.gen(function* () {
                const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "coop-memory-extract-" });
                const generated =
                  yield* textGenerationOption.value.generateTranscriptionPostProcessing({
                    cwd,
                    prompt: buildExtractionPrompt(transcriptDigest, existingEntries),
                    modelSelection: shell.modelSelection,
                  });
                return generated.transcription.split(/\r?\n/);
              }),
            ).pipe(
              Effect.mapError((cause) =>
                memoryError("Could not extract project memories from thread.", {
                  projectId: input.projectId,
                  cause,
                }),
              ),
            )
          : yield* memoryError("No text generation service is configured for memory extraction.", {
              projectId: input.projectId,
            });

    const candidates = sanitizeMemoryCandidates(rawCandidates, existingEntries);
    const candidateBlock = serializeProjectMemoryEntries(candidates.map((text) => ({ text })));
    const prefix =
      existing.content.length === 0
        ? ""
        : existing.content.endsWith("\n")
          ? existing.content
          : `${existing.content}\n`;
    const wouldExceedLimit =
      candidates.length > 0
        ? utf8ByteLength(`${prefix}${candidateBlock}`) > existing.maxBytes
        : existing.byteLength > existing.maxBytes;

    return {
      projectId: input.projectId,
      threadId: input.threadId,
      candidates,
      existingContent: existing.content,
      existingByteLength: existing.byteLength,
      globalExistingContent: globalExisting.content,
      globalExistingByteLength: globalExisting.byteLength,
      maxBytes: existing.maxBytes,
      nearLimit: existing.nearLimit,
      wouldExceedLimit,
    };
  });

  return ProjectMemoryService.of({
    get,
    save,
    promoteToGlobal,
    extractFromThread,
  });
});

export const layer = Layer.effect(ProjectMemoryService, make);
