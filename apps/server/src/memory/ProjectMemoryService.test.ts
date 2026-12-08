import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@coop-code/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  GLOBAL_MEMORY_FILENAME,
  MAX_PROJECT_MEMORY_BYTES,
  NEAR_LIMIT_PROJECT_MEMORY_BYTES,
  ProjectId,
  ProjectMemoryError,
  ProviderInstanceId,
  ThreadId,
  utf8ByteLength,
} from "@coop-code/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectMemoryService from "./ProjectMemoryService.ts";

const isProjectMemoryError = Schema.is(ProjectMemoryError);

const makeTestLayer = (options?: {
  readonly extractor?: (
    input: ProjectMemoryService.ProjectMemoryExtractorInput,
  ) => Effect.Effect<ReadonlyArray<string>, ProjectMemoryError>;
  readonly threadManagement?: Partial<ThreadManagementService.ThreadManagementServiceShape>;
  readonly memoryMaxBytes?: () => number;
}) => {
  const serverConfigLayer = ServerConfig.layerTest("/workspace", {
    prefix: "coop-project-memory-test-",
  });
  const extractorLayer =
    options?.extractor === undefined
      ? Layer.empty
      : Layer.succeed(ProjectMemoryService.ProjectMemoryExtractor, options.extractor);
  const threadLayer = Layer.mock(ThreadManagementService.ThreadManagementService)(
    options?.threadManagement ?? {},
  );
  const settingsLayer =
    options?.memoryMaxBytes === undefined
      ? Layer.empty
      : Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.sync(() => ({
            ...DEFAULT_SERVER_SETTINGS,
            memoryMaxBytes: options.memoryMaxBytes!(),
          })),
        });
  return ProjectMemoryService.layer.pipe(
    Layer.provideMerge(serverConfigLayer),
    Layer.provide(extractorLayer),
    Layer.provide(threadLayer),
    Layer.provide(settingsLayer),
    Layer.provideMerge(NodeServices.layer),
  );
};

describe("ProjectMemoryService", () => {
  it.effect(
    "derives memoriesDir on startup, maps safe and encoded filenames, and blocks traversal",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const service = yield* ProjectMemoryService.ProjectMemoryService;

        assert.equal(path.basename(config.memoriesDir), "memories");
        assert.isTrue(yield* fs.exists(config.memoriesDir));

        const empty = yield* service.get({ projectId: ProjectId.make("proj-safe") });
        assert.equal(empty.content, "");
        assert.deepEqual(empty.entries, []);
        assert.equal(empty.byteLength, 0);
        assert.isFalse(empty.nearLimit);
        assert.isNull(empty.updatedAt);

        yield* service.save({
          projectId: ProjectId.make("proj-safe"),
          content: "- 根因：Windows 路径含冒号；规则：文件名必须做安全编码\n",
        });
        assert.isTrue(yield* fs.exists(path.join(config.memoriesDir, "proj-safe.md")));

        yield* service.save({
          projectId: ProjectId.make("project:colon"),
          content: "- 根因：SQLite 锁冲突；规则：在事务外先读取文件\n",
        });
        assert.isTrue(yield* fs.exists(path.join(config.memoriesDir, "project%3Acolon.md")));

        for (const unsafeId of [
          "../escape",
          "..\\escape",
          "nested/id",
          "..",
          "_global",
          "_GLOBAL",
          "_global.md",
          "CON",
          "prn",
          "aux.txt",
          "nul",
          "COM1",
          "lpt9",
        ]) {
          const error = yield* service
            .save({ projectId: ProjectId.make(unsafeId), content: "- rule" })
            .pipe(Effect.flip);
          assert.isTrue(isProjectMemoryError(error));
        }
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "enforces 4KB cap, supports UTF-8 safe truncation, and writes atomically without leftover tmp files",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const service = yield* ProjectMemoryService.ProjectMemoryService;
        const projectId = ProjectId.make("proj-limits");

        const nearLimitBody = `- ${"避".repeat(Math.ceil(NEAR_LIMIT_PROJECT_MEMORY_BYTES / 3))}\n`;
        const savedNear = yield* service.save({ projectId, content: nearLimitBody });
        assert.isTrue(savedNear.nearLimit);
        assert.isFalse(savedNear.truncated);
        assert.isAtMost(savedNear.byteLength, MAX_PROJECT_MEMORY_BYTES);

        const oversized = `- ${"坑".repeat(1600)}\n`;
        assert.isAbove(utf8ByteLength(oversized), MAX_PROJECT_MEMORY_BYTES);
        const rejected = yield* service.save({ projectId, content: oversized }).pipe(Effect.flip);
        assert.isTrue(isProjectMemoryError(rejected));
        assert.equal((yield* service.get({ projectId })).content, nearLimitBody);
        const atLimit = "😀".repeat(1_024);
        assert.equal((yield* service.save({ projectId, content: atLimit })).byteLength, 4_096);
        assert.isTrue(
          isProjectMemoryError(
            yield* service.save({ projectId, content: atLimit + "a" }).pipe(Effect.flip),
          ),
        );
        const truncatedSave = yield* service.save({
          projectId,
          content: oversized,
          truncateToMaxBytes: true,
        });
        assert.isTrue(truncatedSave.truncated);
        assert.isAtMost(truncatedSave.byteLength, MAX_PROJECT_MEMORY_BYTES);
        assert.isFalse(truncatedSave.content.includes("\uFFFD"));

        const entriesInDir = yield* fs.readDirectory(config.memoriesDir);
        assert.deepEqual(entriesInDir, ["proj-limits.md"]);
        const path = yield* Path.Path;
        yield* fs.makeDirectory(path.join(config.memoriesDir, "occupied.md"));
        const commitError = yield* service
          .save({ projectId: ProjectId.make("occupied"), content: "new" })
          .pipe(Effect.flip);
        assert.isTrue(isProjectMemoryError(commitError));
        assert.deepEqual([...(yield* fs.readDirectory(config.memoriesDir))].sort(), [
          "occupied.md",
          "proj-limits.md",
        ]);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "extractFromThread validates completed work, filters changelogs, caps at 3 rules, and never writes to disk",
    () =>
      Effect.gen(function* () {
        const service = yield* ProjectMemoryService.ProjectMemoryService;
        const projectId = ProjectId.make("proj-extract");
        const validThread = ThreadId.make("thread-completed");
        const runningOnlyThread = ThreadId.make("thread-running");
        const otherProjectThread = ThreadId.make("thread-other-project");

        const globalContent = "- 根因：全局已有防重项；规则：禁止使用墙钟休眠轮询\n";
        yield* service.save({ scope: { kind: "global" }, content: globalContent });
        const initialContent = `- 根因：已有规则重复项；规则：始终复用已有客户端连接\n${"- 根因：填充测算；规则：必须保持单测无墙钟等待\n".repeat(55)}`;
        yield* service.save({ projectId, content: initialContent });

        for (const badThread of [
          ThreadId.make("thread-missing"),
          runningOnlyThread,
          otherProjectThread,
        ]) {
          const err = yield* service
            .extractFromThread({ projectId, threadId: badThread })
            .pipe(Effect.flip);
          assert.isTrue(isProjectMemoryError(err));
        }

        const extracted = yield* service.extractFromThread({ projectId, threadId: validThread });
        assert.deepEqual(extracted.candidates, [
          "根因：Windows PowerShell 5.1 不支持 &&；规则：必须使用分号并检查退出码",
          "根因：SQLite 写事务内做文件 IO 阻塞连接；规则：必须在开启事务前读取外部文件",
          "根因：流式输出大块 JSON 易触发 EOF；规则：单次编辑必须控制在 120 行以内",
        ]);
        assert.equal(extracted.existingContent, initialContent);
        assert.equal(extracted.globalExistingContent, globalContent);
        assert.equal(extracted.globalExistingByteLength, utf8ByteLength(globalContent));
        assert.isTrue(extracted.nearLimit);
        assert.isTrue(extracted.wouldExceedLimit);

        const afterExtract = yield* service.get({ projectId });
        assert.equal(afterExtract.content, initialContent);
      }).pipe(
        Effect.provide(
          makeTestLayer({
            threadManagement: {
              getThreadShell: (threadId) => {
                if (threadId === ThreadId.make("thread-other-project")) {
                  return Effect.succeed({
                    id: threadId,
                    projectId: ProjectId.make("proj-different"),
                    deletedAt: null,
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-5",
                    },
                  } as never);
                }
                if (
                  threadId === ThreadId.make("thread-completed") ||
                  threadId === ThreadId.make("thread-running")
                ) {
                  return Effect.succeed({
                    id: threadId,
                    projectId: ProjectId.make("proj-extract"),
                    deletedAt: null,
                    modelSelection: {
                      instanceId: ProviderInstanceId.make("codex"),
                      model: "gpt-5",
                    },
                  } as never);
                }
                return Effect.succeed(null);
              },
              getProjectThreadRecords: ({ threadId }) =>
                Effect.succeed({
                  runs: [
                    {
                      id: "run-1",
                      status:
                        threadId === ThreadId.make("thread-completed") ? "completed" : "running",
                    },
                  ],
                  messages: [
                    { role: "user", text: "Fix the Windows shell failure and transaction lock." },
                    {
                      role: "assistant",
                      text:
                        threadId === ThreadId.make("thread-completed")
                          ? "Root cause was && in PowerShell 5.1 and file IO inside SQLite transaction."
                          : "",
                    },
                  ],
                  turnItems: [],
                } as never),
            },
            extractor: () =>
              Effect.succeed([
                "- Modified src/config.ts",
                "- 修改了 package.json 文件。",
                "- 根因：全局已有防重项；规则：禁止使用墙钟休眠轮询",
                "- 根因：已有规则重复项；规则：始终复用已有客户端连接",
                "- 根因：Windows PowerShell 5.1 不支持 &&；规则：必须使用分号并检查退出码",
                "- 根因：SQLite 写事务内做文件 IO 阻塞连接；规则：必须在开启事务前读取外部文件",
                "- 根因：流式输出大块 JSON 易触发 EOF；规则：单次编辑必须控制在 120 行以内",
                "- 根因：第四条候选超出上限；规则：永远截断为最多三条规则",
              ]),
          }),
        ),
      ),
  );

  it.effect(
    "supports global memory CRUD, promoteToGlobal idempotence, dynamic memoryMaxBytes, and lossless downsize",
    () => {
      let currentMaxBytes = 8_192;
      return Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const service = yield* ProjectMemoryService.ProjectMemoryService;

        const emptyGlobal = yield* service.get({ scope: { kind: "global" } });
        assert.deepEqual(emptyGlobal.scope, { kind: "global" });
        assert.isNull(emptyGlobal.projectId);
        assert.equal(emptyGlobal.maxBytes, 8_192);
        assert.isFalse(emptyGlobal.overLimit);

        const badPromote = yield* service
          .promoteToGlobal({
            sourceProjectId: ProjectId.make("_global"),
            text: "Should fail sourceProjectId check",
          })
          .pipe(Effect.flip);
        assert.isTrue(isProjectMemoryError(badPromote));

        const firstPromote = yield* service.promoteToGlobal({
          sourceProjectId: ProjectId.make("proj-source"),
          text: "-  Always   use  Effect.fn  for services ",
        });
        assert.isFalse(firstPromote.alreadyExists);
        assert.equal(firstPromote.globalMemory.content, "- Always use Effect.fn for services\n");
        const globalFilePath = path.join(config.memoriesDir, GLOBAL_MEMORY_FILENAME);
        assert.isTrue(yield* fs.exists(globalFilePath));

        const duplicatePromote = yield* service.promoteToGlobal({
          sourceProjectId: ProjectId.make("proj-source"),
          text: "1. always use effect.fn for services",
        });
        assert.isTrue(duplicatePromote.alreadyExists);
        assert.equal(
          duplicatePromote.globalMemory.content,
          "- Always use Effect.fn for services\n",
        );

        const projectId = ProjectId.make("proj-downsize");
        const fiveKbContent = `${"- 根因：大容量记忆压测；规则：缩容后磁盘文件绝不可静默截断\n".repeat(65)}`;
        assert.isAbove(utf8ByteLength(fiveKbContent), 4_096);
        assert.isBelow(utf8ByteLength(fiveKbContent), 8_192);

        const savedExpanded = yield* service.save({ projectId, content: fiveKbContent });
        assert.equal(savedExpanded.maxBytes, 8_192);
        assert.isFalse(savedExpanded.overLimit);

        currentMaxBytes = 2_048;
        const afterDownsize = yield* service.get({ projectId });
        assert.equal(afterDownsize.maxBytes, 2_048);
        assert.isTrue(afterDownsize.overLimit);
        assert.isTrue(afterDownsize.nearLimit);
        assert.equal(afterDownsize.content, fiveKbContent);
        assert.equal(
          yield* fs.readFileString(path.join(config.memoriesDir, "proj-downsize.md")),
          fiveKbContent,
        );
      }).pipe(Effect.provide(makeTestLayer({ memoryMaxBytes: () => currentMaxBytes })));
    },
  );

  it.effect(
    "rejects symlink targets and symlinked memoriesDir, sets strict POSIX modes, and serializes concurrent promoteToGlobal",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const service = yield* ProjectMemoryService.ProjectMemoryService;

        yield* Effect.all(
          [
            service.promoteToGlobal({
              sourceProjectId: ProjectId.make("proj-a"),
              text: "Rule A: avoid unsynchronized global memory updates",
            }),
            service.promoteToGlobal({
              sourceProjectId: ProjectId.make("proj-b"),
              text: "Rule B: preserve concurrent promotions atomically",
            }),
          ],
          { concurrency: "unbounded" },
        );
        const globalAfter = yield* service.get({ scope: { kind: "global" } });
        assert.equal(globalAfter.entries.length, 2);
        assert.include(globalAfter.content, "Rule A: avoid unsynchronized global memory updates");
        assert.include(globalAfter.content, "Rule B: preserve concurrent promotions atomically");

        const platform = yield* HostProcess.Platform;
        if (platform !== "win32") {
          const dirMode = (yield* fs.stat(config.memoriesDir)).mode & 0o777;
          const fileMode =
            (yield* fs.stat(path.join(config.memoriesDir, GLOBAL_MEMORY_FILENAME))).mode & 0o777;
          assert.equal(dirMode, 0o700);
          assert.equal(fileMode, 0o600);
        }

        const outsideSecret = path.join(config.baseDir, "outside-secret.txt");
        yield* fs.writeFileString(outsideSecret, "TOP_SECRET");
        const symlinkedProject = path.join(config.memoriesDir, "proj-link.md");
        const symlinkCreated = yield* fs.symlink(outsideSecret, symlinkedProject).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (symlinkCreated) {
          const getErr = yield* service
            .get({ projectId: ProjectId.make("proj-link") })
            .pipe(Effect.flip);
          assert.isTrue(isProjectMemoryError(getErr));
          const saveErr = yield* service
            .save({ projectId: ProjectId.make("proj-link"), content: "- overwrite" })
            .pipe(Effect.flip);
          assert.isTrue(isProjectMemoryError(saveErr));
        }

        const outsideDir = path.join(config.baseDir, "outside-dir");
        yield* fs.makeDirectory(outsideDir, { recursive: true });
        yield* fs.remove(config.memoriesDir, { recursive: true, force: true });
        const dirLinkCreated = yield* fs.symlink(outsideDir, config.memoriesDir).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (dirLinkCreated) {
          const dirErr = yield* service.get({ scope: { kind: "global" } }).pipe(Effect.flip);
          assert.isTrue(isProjectMemoryError(dirErr));
        }
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
