import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  type AgentPreset,
  DEFAULT_SCHEDULED_TASK_IDLE_DELAY_SECONDS,
  formatMaxContextTokensThreadTag,
  formatMaxToolCallsThreadTag,
  formatMaxTurnsFallbackThreadTag,
  formatPresetThreadTag,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ServerCommand,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type ScheduledTask,
  ScheduledTaskError,
  THREAD_TAG_READ_ONLY,
  THREAD_TAG_SILENT_ON_PASS,
  ThreadId,
  type VcsStatusLocalResult,
  type VcsStatusStreamEvent,
} from "@coop-code/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as GitCommitSilentCheckMonitor from "./GitCommitSilentCheckMonitor.ts";
import { isSameSchedule, nextScheduledRunAt } from "./Schedule.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const isScheduledTaskError = Schema.is(ScheduledTaskError);

const readOnlyPreset: AgentPreset = {
  id: "preset-ro-guard",
  name: "Read-Only Inspector",
  modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-haiku-4-5" },
  readOnly: true,
  maxContextTokens: 64_000,
  maxTurnsFallback: 8,
  instructions: "Inspect changes strictly read-only and report regressions only.",
};

const writablePreset: AgentPreset = {
  ...readOnlyPreset,
  id: "preset-rw",
  name: "Writable Builder",
  readOnly: false,
};

describe("Schedule local_event", () => {
  it("never schedules a cron poll time and compares event kinds", () => {
    const now = DateTime.makeUnsafe("2026-12-06T12:00:00.000Z");
    assert.isNull(nextScheduledRunAt({ type: "local_event", event: "git.commit" }, now));
    assert.isTrue(
      isSameSchedule(
        { type: "local_event", event: "git.commit" },
        { type: "local_event", event: "git.commit" },
      ),
    );
    assert.isFalse(
      isSameSchedule(
        { type: "local_event", event: "git.commit" },
        { type: "interval", everyMs: 60_000 },
      ),
    );
  });
});
describe("ScheduledTaskService silent checks & Patch 5", () => {
  it.effect(
    "enforces Patch 5 read-only preset validation on save and execution, and settles or promotes threads",
    () =>
      Effect.gen(function* () {
        const settingsService = yield* ServerSettings.ServerSettingsService;
        const dispatchedCommands = yield* Ref.make<OrchestrationV2ServerCommand[]>([]);
        const launchedInputs = yield* Ref.make<ThreadLaunchService.ThreadLaunchInput[]>([]);
        const threadTags = new Set<string>();
        let archived = false;
        let tagsAtSend: string[] = [];
        let boundMessageId: string | undefined;
        const runScenarioRef = yield* Ref.make<{
          readonly status: "completed" | "failed";
          readonly hasRuntimeRequest: boolean;
        }>({ status: "completed", hasRuntimeRequest: false });
        const outcomeSettledRef = yield* Ref.make<Deferred.Deferred<void> | null>(null);
        let launchSeq = 0;

        const taskLayer = ScheduledTaskService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              ManagedPolicy.layerTest(),
              Layer.succeed(ServerSettings.ServerSettingsService, settingsService),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "/projects",
                isScratchProject: () => Effect.succeed(false),
              }),
              Layer.mock(SecretRequests.SecretRequests)({}),
              NodeCrypto.layer,
              Scheduler.layer,
              Layer.mock(ThreadLaunchService.ThreadLaunchService)({
                isNonGitProject: () => Effect.succeed(false),
                launch: (input, beforePreparation) =>
                  Effect.gen(function* () {
                    launchSeq += 1;
                    yield* Ref.update(launchedInputs, (prev) => [...prev, input]);
                    const threadId = ThreadId.make(`thread-silent-${launchSeq}`);
                    if (beforePreparation) yield* beforePreparation(threadId).pipe(Effect.orDie);
                    return {
                      threadId,
                      projection: {} as never,
                      resumed: false,
                    };
                  }),
              }),
              Layer.mock(ThreadManagementService.ThreadManagementService)({
                sendToThread: (input) =>
                  Effect.sync(() => {
                    boundMessageId = input.messageId;
                    tagsAtSend = [...threadTags];
                    return {} as never;
                  }),
                dispatch: (command) =>
                  Ref.update(dispatchedCommands, (prev) => [...prev, command]).pipe(
                    Effect.andThen(
                      Effect.gen(function* () {
                        if (command.type === "thread.tag.set") {
                          if (command.tagged) threadTags.add(command.tag);
                          else threadTags.delete(command.tag);
                        }
                        if (
                          command.type === "thread.settle" ||
                          (command.type === "thread.tag.set" &&
                            command.tag === THREAD_TAG_SILENT_ON_PASS &&
                            !command.tagged)
                        ) {
                          const waiter = yield* Ref.get(outcomeSettledRef);
                          if (waiter !== null) yield* Deferred.succeed(waiter, undefined);
                        }
                        return { sequence: 1, storedEvents: [], replayed: false } as never;
                      }),
                    ),
                  ),
                getThreadShell: (threadId) =>
                  Ref.get(runScenarioRef).pipe(
                    Effect.map(
                      (scenario) =>
                        ({
                          id: threadId,
                          tags: [...threadTags],
                          projectId: ProjectId.make("project:check"),
                          archivedAt: archived ? DateTime.makeUnsafe(1) : null,
                          deletedAt: null,
                          settledOverride: null,
                          pendingRuntimeRequest: scenario.hasRuntimeRequest
                            ? { id: "req-1", kind: "question", createdAt: DateTime.makeUnsafe(0) }
                            : null,
                        }) as never,
                    ),
                  ),
                getProjectThreadRecords: (_target, _fields) =>
                  Effect.all([Ref.get(launchedInputs), Ref.get(runScenarioRef)]).pipe(
                    Effect.map(([launches, scenario]) => {
                      const latestMsgId =
                        boundMessageId ?? launches.at(-1)?.initialMessage?.messageId ?? "msg-1";
                      return {
                        runs: [
                          {
                            id: RunId.make("run-check-1"),
                            userMessageId: latestMsgId,
                            status: scenario.status,
                          },
                        ],
                        nodes: [{ id: "node-check-1", runId: RunId.make("run-check-1") }],
                        runtimeRequests: scenario.hasRuntimeRequest
                          ? [{ id: "req-1", nodeId: "node-check-1", status: "pending" }]
                          : [],
                        turnItems: [],
                        messages: [{ id: latestMsgId, runId: RunId.make("run-check-1") }],
                      } as never;
                    }),
                  ),
                waitForThread: ({ threadId }) =>
                  Ref.get(runScenarioRef).pipe(
                    Effect.map((scenario) => ({
                      threadId,
                      run: { id: RunId.make("run-check-1"), status: scenario.status } as never,
                      timedOut: false,
                    })),
                  ),
              }),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const inner = yield* ScheduledTaskService.ScheduledTaskService;
          const baseInput = {
            title: "Post-commit check",
            threadMode: "continue" as const,
            prompt: "Verify types and contracts.",
            enabled: true,
            schedule: { type: "local_event" as const, event: "git.commit" as const },
            projectId: ProjectId.make("project:check"),
            workspaceStrategy: { type: "root" as const },
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
          };

          for (const badPresetId of [null, "missing-preset", writablePreset.id]) {
            const err = yield* inner
              .upsert({ ...baseInput, presetId: badPresetId })
              .pipe(Effect.flip);
            assert.isTrue(isScheduledTaskError(err));
          }

          const created = yield* inner.upsert({ ...baseInput, presetId: readOnlyPreset.id });
          assert.equal(created.task.localEventKind, "git.commit");
          assert.isTrue(created.task.silentOnPass);
          assert.equal(created.task.idleDelaySeconds, DEFAULT_SCHEDULED_TASK_IDLE_DELAY_SECONDS);
          assert.isNull(created.task.nextRunAt);
          // 1. Passing silent run -> tags applied + automatically settled
          const passDone = yield* Deferred.make<void>();
          yield* Ref.set(outcomeSettledRef, passDone);
          const passResult = yield* inner.runLocalEventTask({
            id: created.task.id,
            event: "git.commit",
            commitSha: "abc1111",
            branch: "main",
          });
          yield* Deferred.await(passDone);
          assert.equal(passResult.threadId, ThreadId.make("thread-silent-1"));

          const firstLaunch = (yield* Ref.get(launchedInputs))[0]!;
          assert.deepEqual(firstLaunch.modelSelection, readOnlyPreset.modelSelection);
          assert.include(firstLaunch.initialMessage?.text ?? "", readOnlyPreset.instructions);
          assert.include(firstLaunch.initialMessage?.text ?? "", "abc1111");

          const passCommands = yield* Ref.get(dispatchedCommands);
          const addedTags = passCommands.flatMap((cmd) =>
            cmd.type === "thread.tag.set" && cmd.tagged ? [cmd.tag] : [],
          );
          assert.sameMembers(addedTags, [
            THREAD_TAG_READ_ONLY,
            formatPresetThreadTag(readOnlyPreset.id),
            formatMaxContextTokensThreadTag(readOnlyPreset.maxContextTokens!),
            formatMaxTurnsFallbackThreadTag(readOnlyPreset.maxTurnsFallback),
            formatMaxToolCallsThreadTag(100),
            THREAD_TAG_SILENT_ON_PASS,
          ]);
          assert.isTrue(passCommands.some((cmd) => cmd.type === "thread.settle"));

          // 2. Runtime request regression -> removes silent tag and stays active
          threadTags.add("manual");
          threadTags.add(formatMaxTurnsFallbackThreadTag(15));
          yield* settingsService.updateSettings({
            agentPresets: [{ ...readOnlyPreset, maxContextTokens: null, maxToolCalls: 17 }],
          });
          yield* Ref.set(dispatchedCommands, []);
          yield* Ref.set(runScenarioRef, { status: "completed" as const, hasRuntimeRequest: true });
          const reqDone = yield* Deferred.make<void>();
          yield* Ref.set(outcomeSettledRef, reqDone);
          const boundResult = yield* inner.runLocalEventTask({
            id: created.task.id,
            event: "git.commit",
            commitSha: "abc2222",
            branch: "main",
          });
          assert.equal(boundResult.threadId, passResult.threadId);
          assert.sameMembers(tagsAtSend, [
            "manual",
            THREAD_TAG_READ_ONLY,
            formatPresetThreadTag(readOnlyPreset.id),
            formatMaxToolCallsThreadTag(17),
            THREAD_TAG_SILENT_ON_PASS,
          ]);
          yield* Deferred.await(reqDone);
          const reqCommands = yield* Ref.get(dispatchedCommands);
          assert.equal(new Set(reqCommands.map((cmd) => cmd.commandId)).size, reqCommands.length);
          assert.isTrue(
            reqCommands.some(
              (cmd) =>
                cmd.type === "thread.tag.set" &&
                cmd.tag === THREAD_TAG_SILENT_ON_PASS &&
                cmd.tagged === false,
            ),
          );
          assert.isFalse(reqCommands.some((cmd) => cmd.type === "thread.settle"));

          // 3. Patch 5 runtime re-check: mutating preset to readOnly=false blocks execution
          yield* settingsService.updateSettings({
            agentPresets: [{ ...readOnlyPreset, readOnly: false }],
          });
          const execRejected = yield* inner
            .runLocalEventTask({
              id: created.task.id,
              event: "git.commit",
              commitSha: "abc3333",
              branch: "main",
            })
            .pipe(Effect.flip);
          assert.isTrue(isScheduledTaskError(execRejected));

          yield* settingsService.updateSettings({ agentPresets: [readOnlyPreset, writablePreset] });
          const edit = {
            ...baseInput,
            id: created.task.id,
            schedule: { type: "interval" as const, everyMs: 60_000 },
            silentOnPass: false,
          };
          yield* inner.upsert({ ...edit, presetId: writablePreset.id });
          yield* inner.runNow({ id: edit.id });
          const switchedTags = tagsAtSend;
          archived = true;
          yield* inner.upsert({ ...edit, presetId: null });
          archived = false;
          yield* inner.runNow({ id: edit.id });
          assert.sameMembers(tagsAtSend, ["manual", THREAD_TAG_READ_ONLY]);
          assert.sameMembers(switchedTags, [
            "manual",
            THREAD_TAG_READ_ONLY,
            formatPresetThreadTag(writablePreset.id),
            formatMaxContextTokensThreadTag(64_000),
            formatMaxTurnsFallbackThreadTag(8),
            formatMaxToolCallsThreadTag(100),
          ]);

          const manualTurns = formatMaxTurnsFallbackThreadTag(15);
          threadTags.clear();
          threadTags.add(manualTurns);
          const plain = yield* inner.upsert({
            ...baseInput,
            threadId: ThreadId.make("thread-manual"),
            schedule: { type: "interval", everyMs: 60_000 },
            presetId: null,
          });
          const plainRun = yield* inner.runNow({ id: plain.task.id });
          assert.equal(plainRun.threadId, plain.task.threadId);
          assert.deepEqual(tagsAtSend, [manualTurns]);
          const manualEdit = { ...baseInput, id: plain.task.id, schedule: plain.task.schedule };
          yield* inner.upsert({ ...manualEdit, presetId: writablePreset.id });
          yield* inner.upsert({ ...manualEdit, presetId: null });
          assert.deepEqual([...threadTags], [manualTurns]);

          const shared = {
            ...baseInput,
            schedule: edit.schedule,
            threadId: plain.task.threadId,
            presetId: writablePreset.id,
          };
          const owner = yield* inner.upsert(shared);
          yield* inner.runNow({ id: owner.task.id });
          const ownerTags = [...threadTags];
          assert.include(ownerTags, formatPresetThreadTag(writablePreset.id));
          yield* inner.upsert({ ...shared, id: plain.task.id });
          yield* inner.upsert({ ...manualEdit, presetId: null });
          assert.sameMembers([...threadTags], ownerTags);
        }).pipe(Effect.provide(taskLayer));
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            SqlitePersistence.layerMemory,
            ServerSettings.layerTest({ agentPresets: [readOnlyPreset, writablePreset] }),
          ),
        ),
      ),
  );
});

describe("GitCommitHeadProbe & GitCommitSilentCheckMonitor", () => {
  it.live(
    "accepts only main-worktree branch commits and ignores checkpoints, linked worktrees, detached HEAD, and rebase/merge",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const git = yield* GitVcsDriver.GitVcsDriver;
          const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: "coop-silent-git-" });
          const mainRepo = path.join(rootDir, "main-repo");
          const linkedDir = path.join(rootDir, "linked-wt");
          yield* fs.makeDirectory(mainRepo, { recursive: true });

          const probeLayer = GitCommitSilentCheckMonitor.layerGitCommitHeadProbe.pipe(
            Layer.provide(
              Layer.mock(ProjectStore.ProjectStoreV2)({
                get: () =>
                  Effect.succeedSome({
                    projectId: ProjectId.make("project:git"),
                    workspaceRoot: mainRepo,
                  } as never),
              }),
            ),
          );
          const probe = yield* Effect.service(GitCommitSilentCheckMonitor.GitCommitHeadProbe).pipe(
            Effect.provide(probeLayer),
          );

          const runGit = (cwd: string, args: ReadonlyArray<string>) =>
            git.execute({ operation: "test.git", cwd, args });

          yield* runGit(mainRepo, ["init", "-b", "main"]);
          yield* runGit(mainRepo, ["config", "user.email", "test@coop.local"]);
          yield* runGit(mainRepo, ["config", "user.name", "Coop Test"]);
          assert.deepEqual(yield* probe.inspectMainWorktreeHead(mainRepo), {
            kind: "ignored",
            reason: "unborn",
          });
          yield* fs.writeFileString(path.join(mainRepo, "index.ts"), "export const v = 1;\n");
          yield* runGit(mainRepo, ["add", "."]);
          yield* runGit(mainRepo, ["commit", "-m", "initial"]);
          const firstHead = yield* probe.inspectMainWorktreeHead(mainRepo);
          assert.equal(firstHead.kind, "commit");
          if (firstHead.kind !== "commit") return;
          assert.equal(firstHead.branch, "main");

          // Hidden checkpoint ref creation leaves main HEAD untouched, and direct symbolic-ref to checkpoint is ignored
          yield* runGit(mainRepo, [
            "update-ref",
            "refs/coop/orchestration-v2/checkpoints/cp-1",
            firstHead.commitSha,
          ]);
          yield* runGit(mainRepo, ["worktree", "add", "-b", "sub-wt", linkedDir]);
          assert.deepEqual(yield* probe.inspectMainWorktreeHead(linkedDir), {
            kind: "ignored",
            reason: "linked_worktree",
          });

          // Merge / rebase in-progress markers skip triggers
          const gitDir = path.join(mainRepo, ".git");
          yield* fs.writeFileString(path.join(gitDir, "MERGE_HEAD"), `${firstHead.commitSha}\n`);
          assert.deepEqual(yield* probe.inspectMainWorktreeHead(mainRepo), {
            kind: "ignored",
            reason: "merge_or_rebase",
          });
          yield* fs.remove(path.join(gitDir, "MERGE_HEAD"), { force: true });

          yield* fs.makeDirectory(path.join(gitDir, "rebase-merge"), { recursive: true });
          assert.deepEqual(yield* probe.inspectMainWorktreeHead(mainRepo), {
            kind: "ignored",
            reason: "merge_or_rebase",
          });
          yield* fs.remove(path.join(gitDir, "rebase-merge"), { recursive: true, force: true });

          // Detached HEAD is ignored
          yield* runGit(mainRepo, ["checkout", "--detach", "HEAD"]);
          assert.deepEqual(yield* probe.inspectMainWorktreeHead(mainRepo), {
            kind: "ignored",
            reason: "detached",
          });
        }),
      ).pipe(
        Effect.provide(
          GitVcsDriver.layer.pipe(
            Layer.provide(ServerConfig.layerTest("/workspace", { prefix: "coop-git-cfg-" })),
            Layer.provide(NodeCrypto.layer),
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect(
    "waits for project idle + 60s, coalesces commits during countdown, and interrupts running checks on newer HEAD",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const projectId = ProjectId.make("project:debounce");
          const workspaceRoot = "/repo/main";
          const headRef = yield* Ref.make<GitCommitSilentCheckMonitor.MainWorktreeHeadState>({
            kind: "commit",
            branch: "main",
            commitSha: "sha-baseline",
          });
          const busyRef = yield* Ref.make(false);
          const statusQueue = yield* Queue.unbounded<VcsStatusStreamEvent>();
          const branchQueue = yield* Queue.unbounded<{
            readonly cwd: string;
            readonly refName: string | null;
          }>();
          const domainEventsQueue = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
          const activeIdleSubscriptions = yield* Ref.make(0);
          const workloadCheckedQueue = yield* Queue.unbounded<boolean>();
          const triggeredQueue = yield* Queue.unbounded<{
            readonly commitSha: string;
            readonly threadId: ThreadId;
          }>();
          const interruptedQueue = yield* Queue.unbounded<ThreadId>();
          const releaseCheckRunRef = yield* Ref.make<Map<ThreadId, Deferred.Deferred<void>>>(
            new Map(),
          );
          const streamSubscribed = yield* Deferred.make<void>();
          const statusReleased = yield* Deferred.make<void>();
          const branchReleased = yield* Deferred.make<void>();
          const tasksReleased = yield* Deferred.make<void>();
          let checkSeq = 0;

          const fakeLocal: VcsStatusLocalResult = {
            isRepo: true,
            hasPrimaryRemote: false,
            isDefaultRef: true,
            refName: "main",
            hasWorkingTreeChanges: false,
            workingTree: { files: [], insertions: 0, deletions: 0 },
          };
          const tasksQueue = yield* Queue.unbounded<{
            readonly tasks: ReadonlyArray<ScheduledTask>;
          }>();
          let resolveWorktreeCalls = 0;
          const baseGitTask = {
            id: "task-git-1" as never,
            title: "Git Check",
            prompt: "Check commit",
            enabled: true,
            schedule: { type: "local_event" as const, event: "git.commit" as const },
            projectId,
            threadId: null,
            workspaceStrategy: { type: "root" as const },
            modelSelection: readOnlyPreset.modelSelection,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            createdBy: "user" as const,
            creationSource: "web" as const,
            createdAt: "2026-12-06T00:00:00.000Z" as never,
            updatedAt: "2026-12-06T00:00:00.000Z" as never,
            nextRunAt: null,
            lastRunAt: null,
            lastRunStatus: "never" as const,
            lastRunError: null,
            runCount: 0,
            presetId: readOnlyPreset.id,
            localEventKind: "git.commit" as const,
            silentOnPass: true,
            idleDelaySeconds: 60,
          };
          const monitorDeps = Layer.mergeAll(
            Layer.succeed(GitCommitSilentCheckMonitor.GitCommitHeadProbe, {
              resolveProjectMainWorktree: () =>
                Effect.sync(() => {
                  resolveWorktreeCalls += 1;
                  return workspaceRoot;
                }),
              inspectMainWorktreeHead: () => Ref.get(headRef),
            }),
            Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({
              streamStatus: () =>
                Stream.concat(
                  Stream.fromEffect(
                    Deferred.succeed(streamSubscribed, undefined).pipe(
                      Effect.as({ _tag: "snapshot" as const, local: fakeLocal, remote: null }),
                    ),
                  ),
                  Stream.fromQueue(statusQueue),
                ).pipe(Stream.ensuring(Deferred.succeed(statusReleased, undefined))),
              streamBranchChanges: Stream.fromQueue(branchQueue).pipe(
                Stream.ensuring(Deferred.succeed(branchReleased, undefined)),
              ),
            }),
            Layer.mock(ScheduledTaskService.ScheduledTaskService)({
              subscribeList: () =>
                Stream.concat(
                  Stream.make({ tasks: [baseGitTask] }),
                  Stream.fromQueue(tasksQueue),
                ).pipe(Stream.ensuring(Deferred.succeed(tasksReleased, undefined))),
              runLocalEventTask: ({ commitSha }) =>
                Effect.gen(function* () {
                  checkSeq += 1;
                  const threadId = ThreadId.make(`check-thread-${checkSeq}`);
                  const gate = yield* Deferred.make<void>();
                  const gates = yield* Ref.get(releaseCheckRunRef);
                  gates.set(threadId, gate);
                  yield* Queue.offer(triggeredQueue, { commitSha, threadId });
                  return { task: {} as never, threadId };
                }),
            }),
            Layer.mock(ThreadManagementService.ThreadManagementService)({
              getShellSnapshot: () =>
                Ref.get(busyRef).pipe(
                  Effect.tap((busy) => Queue.offer(workloadCheckedQueue, busy)),
                  Effect.map(
                    (busy) =>
                      ({
                        threads: busy
                          ? [
                              {
                                id: ThreadId.make("user-coding"),
                                activeRunId: RunId.make("run-busy"),
                                tags: [],
                              },
                            ]
                          : [],
                        archivedThreads: [],
                      }) as never,
                  ),
                ),
              streamDomainEvents: Stream.fromQueue(domainEventsQueue).pipe(
                Stream.onStart(Ref.update(activeIdleSubscriptions, (n) => n + 1)),
                Stream.ensuring(Ref.update(activeIdleSubscriptions, (n) => n - 1)),
              ),
              waitForThread: ({ threadId }) =>
                Effect.gen(function* () {
                  const gate = (yield* Ref.get(releaseCheckRunRef)).get(threadId);
                  if (gate) yield* Deferred.await(gate);
                  return { threadId, run: { status: "completed" } as never, timedOut: false };
                }),
              interruptThread: ({ threadId }) =>
                Effect.gen(function* () {
                  yield* Queue.offer(interruptedQueue, threadId);
                  const gate = (yield* Ref.get(releaseCheckRunRef)).get(threadId);
                  if (gate) yield* Deferred.succeed(gate, undefined);
                  return { type: "no_active_run" } as const;
                }),
            }),
          );

          const monitorScope = yield* Scope.fork(yield* Effect.scope);
          yield* Layer.buildWithScope(
            GitCommitSilentCheckMonitor.layerWithProbe.pipe(Layer.provide(monitorDeps)),
            monitorScope,
          );
          yield* Deferred.await(streamSubscribed);

          // Commit sha-1 while busy -> does not start countdown until workload finishes; sha-2 during countdown coalesces
          yield* Ref.set(busyRef, true);
          yield* Ref.set(headRef, { kind: "commit", branch: "main", commitSha: "sha-1" });
          yield* Queue.offer(statusQueue, { _tag: "localUpdated", local: fakeLocal });
          assert.isTrue(yield* Queue.take(workloadCheckedQueue));
          yield* TestClock.adjust("120 seconds");
          assert.equal(yield* Queue.size(triggeredQueue), 0);

          yield* Ref.set(busyRef, false);
          // Unrelated domain events must not trigger getShellSnapshot DB queries.
          for (let i = 0; i < 50; i += 1) {
            yield* Queue.offer(domainEventsQueue, { type: "message.updated" } as never);
            yield* Queue.offer(domainEventsQueue, {
              type: "thread.archived",
              payload: { projectId: ProjectId.make("project:other") },
            } as never);
          }
          yield* Queue.offer(domainEventsQueue, { type: "run.updated" } as never);
          assert.isFalse(yield* Queue.take(workloadCheckedQueue));
          assert.equal(yield* Queue.size(workloadCheckedQueue), 0);
          yield* TestClock.adjust("30 seconds");
          yield* Ref.set(headRef, { kind: "commit", branch: "main", commitSha: "sha-2" });
          yield* Queue.offer(branchQueue, { cwd: workspaceRoot, refName: "main" });
          assert.isFalse(yield* Queue.take(workloadCheckedQueue));
          yield* TestClock.adjust("59 seconds");
          assert.equal(yield* Ref.get(activeIdleSubscriptions), 1);
          assert.equal(yield* Queue.size(triggeredQueue), 0);
          yield* TestClock.adjust("1 second");

          const firstRun = yield* Queue.take(triggeredQueue);
          assert.equal(firstRun.commitSha, "sha-2");
          assert.equal(yield* Ref.get(activeIdleSubscriptions), 0);

          // Post-timeout idle recheck from sha-2
          assert.isFalse(yield* Queue.take(workloadCheckedQueue));

          // Commit sha-3 while sha-2 check thread is still running -> interrupts sha-2 thread and checks sha-3 after 60s
          yield* Ref.set(headRef, { kind: "commit", branch: "main", commitSha: "sha-3" });
          yield* Queue.offer(branchQueue, { cwd: workspaceRoot, refName: "main" });
          assert.equal(yield* Queue.take(interruptedQueue), firstRun.threadId);
          assert.isFalse(yield* Queue.take(workloadCheckedQueue));
          yield* TestClock.adjust("60 seconds");
          const secondRun = yield* Queue.take(triggeredQueue);
          assert.equal(secondRun.commitSha, "sha-3");
          assert.equal(yield* Ref.get(activeIdleSubscriptions), 0);

          // Repeated task list updates for the already-watched project must not re-resolve worktree.
          yield* Queue.offer(tasksQueue, { tasks: [baseGitTask] });
          // Deleting the task while its check thread is running must interrupt that running thread.
          yield* Queue.offer(tasksQueue, { tasks: [] });
          assert.equal(yield* Queue.take(interruptedQueue), secondRun.threadId);
          assert.equal(resolveWorktreeCalls, 1);

          yield* Scope.close(monitorScope, Exit.void);
          for (const released of [statusReleased, branchReleased, tasksReleased]) {
            assert.isTrue(yield* Deferred.isDone(released));
          }
        }),
      ),
  );
});
