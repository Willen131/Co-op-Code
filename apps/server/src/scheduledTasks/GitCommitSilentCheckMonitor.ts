import {
  CommandId,
  DEFAULT_SCHEDULED_TASK_IDLE_DELAY_SECONDS,
  hasSilentOnPassThreadTag,
  type OrchestrationV2DomainEvent,
  type ProjectId,
  type ScheduledTask,
  type ScheduledTaskId,
  type ThreadId,
} from "@coop-code/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

export type MainWorktreeHeadState =
  | { readonly kind: "commit"; readonly branch: string; readonly commitSha: string }
  | {
      readonly kind: "ignored";
      readonly reason:
        | "not_repo"
        | "linked_worktree"
        | "merge_or_rebase"
        | "detached"
        | "non_branch_ref"
        | "unborn";
    };

export class GitCommitHeadProbe extends Context.Service<
  GitCommitHeadProbe,
  {
    readonly resolveProjectMainWorktree: (projectId: ProjectId) => Effect.Effect<string | null>;
    readonly inspectMainWorktreeHead: (
      workspaceRoot: string,
    ) => Effect.Effect<MainWorktreeHeadState>;
  }
>()("@coop-code/server/scheduledTasks/GitCommitSilentCheckMonitor/GitCommitHeadProbe") {}

const CHECKPOINT_REF_PREFIX = "refs/coop/orchestration-v2/checkpoints/";
const BRANCH_REF_PREFIX = "refs/heads/";

export const layerGitCommitHeadProbe = Layer.effect(
  GitCommitHeadProbe,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const normalizePath = (target: string) =>
      fs.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));

    const resolveProjectMainWorktree = Effect.fn("GitCommitHeadProbe.resolveProjectMainWorktree")(
      function* (projectId: ProjectId) {
        const found = yield* projects
          .get(projectId)
          .pipe(Effect.orElseSucceed(() => Option.none()));
        if (Option.isNone(found)) return null;
        return yield* normalizePath(found.value.workspaceRoot);
      },
    );

    const inspectMainWorktreeHead = Effect.fn("GitCommitHeadProbe.inspectMainWorktreeHead")(
      function* (workspaceRoot: string): Effect.fn.Return<MainWorktreeHeadState> {
        if (!(yield* fs.exists(workspaceRoot).pipe(Effect.orElseSucceed(() => false)))) {
          return { kind: "ignored", reason: "not_repo" };
        }
        const checkGitDirState = Effect.fnUntraced(function* (
          rawGitDir: string,
          rawCommonDir: string,
        ) {
          const [gitDir, commonDir] = yield* Effect.all([
            normalizePath(rawGitDir),
            normalizePath(rawCommonDir),
          ]);
          if (gitDir !== commonDir) {
            return { kind: "ignored", reason: "linked_worktree" } as const;
          }
          const [rebaseMerge, rebaseApply, mergeHead] = yield* Effect.all([
            fs.exists(path.join(gitDir, "rebase-merge")).pipe(Effect.orElseSucceed(() => false)),
            fs.exists(path.join(gitDir, "rebase-apply")).pipe(Effect.orElseSucceed(() => false)),
            fs.exists(path.join(gitDir, "MERGE_HEAD")).pipe(Effect.orElseSucceed(() => false)),
          ]);
          if (rebaseMerge || rebaseApply || mergeHead) {
            return { kind: "ignored", reason: "merge_or_rebase" } as const;
          }
          return null;
        });

        // Steady-state single git invocation covering git-dir, common-dir, symbolic ref, and HEAD sha.
        const combined = yield* git
          .execute({
            operation: "GitCommitHeadProbe.headState",
            cwd: workspaceRoot,
            args: [
              "rev-parse",
              "--path-format=absolute",
              "--git-dir",
              "--git-common-dir",
              "--symbolic-full-name",
              "HEAD",
              "HEAD",
            ],
            allowNonZeroExit: true,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (combined !== null && combined.exitCode === 0) {
          const lines = combined.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
          const [rawGitDir, rawCommonDir, fullRef, commitSha] = lines;
          if (rawGitDir && rawCommonDir) {
            const dirIssue = yield* checkGitDirState(rawGitDir, rawCommonDir);
            if (dirIssue !== null) return dirIssue;
            if (
              fullRef &&
              commitSha &&
              fullRef.startsWith(BRANCH_REF_PREFIX) &&
              !fullRef.startsWith(CHECKPOINT_REF_PREFIX) &&
              /^[0-9a-f]{40,}$/i.test(commitSha)
            ) {
              return {
                kind: "commit",
                branch: fullRef.slice(BRANCH_REF_PREFIX.length),
                commitSha,
              };
            }
          }
        }

        const dirs = yield* git
          .execute({
            operation: "GitCommitHeadProbe.gitDirs",
            cwd: workspaceRoot,
            args: ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"],
            allowNonZeroExit: true,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (dirs === null || dirs.exitCode !== 0) {
          return { kind: "ignored", reason: "not_repo" };
        }
        const [rawGitDir, rawCommonDir] = dirs.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
        if (!rawGitDir || !rawCommonDir) {
          return { kind: "ignored", reason: "not_repo" };
        }
        const dirIssue = yield* checkGitDirState(rawGitDir, rawCommonDir);
        if (dirIssue !== null) return dirIssue;
        const symRef = yield* git
          .execute({
            operation: "GitCommitHeadProbe.symbolicRef",
            cwd: workspaceRoot,
            args: ["symbolic-ref", "-q", "HEAD"],
            allowNonZeroExit: true,
          })
          .pipe(Effect.orElseSucceed(() => null));
        if (symRef === null || symRef.exitCode !== 0) {
          return { kind: "ignored", reason: "detached" };
        }
        const fullRef = symRef.stdout.trim();
        if (fullRef.startsWith(CHECKPOINT_REF_PREFIX) || !fullRef.startsWith(BRANCH_REF_PREFIX)) {
          return { kind: "ignored", reason: "non_branch_ref" };
        }
        const branch = fullRef.slice(BRANCH_REF_PREFIX.length);
        const rev = yield* git
          .execute({
            operation: "GitCommitHeadProbe.headSha",
            cwd: workspaceRoot,
            args: ["rev-parse", "--verify", "HEAD"],
            allowNonZeroExit: true,
          })
          .pipe(Effect.orElseSucceed(() => null));
        const commitSha = rev?.exitCode === 0 ? rev.stdout.trim() : "";
        if (!commitSha) {
          return { kind: "ignored", reason: "unborn" };
        }
        return { kind: "commit", branch, commitSha };
      },
    );

    return GitCommitHeadProbe.of({
      resolveProjectMainWorktree,
      inspectMainWorktreeHead,
    });
  }),
);

function isGitCommitTask(task: ScheduledTask): boolean {
  return (
    task.enabled &&
    ((task.schedule.type === "local_event" && task.schedule.event === "git.commit") ||
      task.localEventKind === "git.commit")
  );
}

interface ActiveTaskCheckState {
  readonly projectId: ProjectId;
  readonly commitSha: string;
  readonly fiber: Fiber.Fiber<void, never>;
  readonly runningThreadId: Ref.Ref<ThreadId | null>;
  readonly runToken: symbol;
}

function isRelevantProjectWorkloadEvent(
  event: OrchestrationV2DomainEvent,
  projectId: ProjectId,
): boolean {
  switch (event.type) {
    case "run.created":
    case "run.updated":
      return true;
    case "thread.deleted":
    case "thread.archived":
    case "thread.unarchived":
    case "thread.tags-updated":
      return event.payload.projectId === projectId;
    default:
      return false;
  }
}

interface WatchedProjectEntry {
  readonly workspaceRoot: string;
  readonly fiber: Fiber.Fiber<void, never>;
}

const start = Effect.gen(function* () {
  const scheduledTasks = yield* ScheduledTaskService.ScheduledTaskService;
  const broadcaster = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  const headProbe = yield* GitCommitHeadProbe;
  const monitorScope = yield* Effect.scope;

  const tasksByProjectRef = yield* Ref.make<ReadonlyMap<ProjectId, ReadonlyArray<ScheduledTask>>>(
    new Map(),
  );
  const baselineShaByProjectRef = yield* Ref.make<ReadonlyMap<ProjectId, string>>(new Map());
  const taskStatesRef = yield* SynchronizedRef.make<
    ReadonlyMap<ScheduledTaskId, ActiveTaskCheckState>
  >(new Map());
  const watchedProjectsRef = yield* SynchronizedRef.make<
    ReadonlyMap<ProjectId, WatchedProjectEntry>
  >(new Map());

  const hasActiveProjectWorkload = (projectId: ProjectId) =>
    threadManagement.getShellSnapshot({ projectId, location: "active" }).pipe(
      Effect.map((snapshot) =>
        snapshot.threads.some(
          (thread) => thread.activeRunId !== null && !hasSilentOnPassThreadTag(thread.tags),
        ),
      ),
      Effect.orElseSucceed(() => false),
    );

  const waitForProjectIdleWindow = Effect.fn(
    "GitCommitSilentCheckMonitor.waitForProjectIdleWindow",
  )(function* (projectId: ProjectId, idleDelaySeconds: number) {
    const delay = Duration.seconds(Math.max(0, idleDelaySeconds));
    const workloadEvents = threadManagement.streamDomainEvents.pipe(
      Stream.filter((event) => isRelevantProjectWorkloadEvent(event, projectId)),
    );
    while (true) {
      if (yield* hasActiveProjectWorkload(projectId)) {
        yield* workloadEvents.pipe(
          Stream.filterEffect(() =>
            hasActiveProjectWorkload(projectId).pipe(Effect.map((busy) => !busy)),
          ),
          Stream.take(1),
          Stream.runDrain,
        );
      }
      if (Duration.toMillis(delay) === 0) return;
      const becameBusy = yield* workloadEvents.pipe(
        Stream.filterEffect(() => hasActiveProjectWorkload(projectId)),
        Stream.take(1),
        Stream.runDrain,
        Effect.as(true),
        Effect.timeoutOrElse({
          duration: delay,
          orElse: () => Effect.succeed(false),
        }),
      );
      if (!becameBusy && !(yield* hasActiveProjectWorkload(projectId))) return;
    }
  });
  const sameWorkspacePath = (a: string, b: string) => a === b;

  const cancelTaskCheck = Effect.fn("GitCommitSilentCheckMonitor.cancelTaskCheck")(function* (
    projectId: ProjectId,
    taskId: ScheduledTaskId,
    reasonTag: string,
  ) {
    const previous = yield* SynchronizedRef.modify(taskStatesRef, (states) => {
      const found = states.get(taskId) ?? null;
      if (found === null) return [null, states] as const;
      const next = new Map(states);
      next.delete(taskId);
      return [found, next] as const;
    });
    if (previous === null) return;
    const prevThreadId = yield* Ref.get(previous.runningThreadId);
    yield* Fiber.interrupt(previous.fiber).pipe(Effect.ignore);
    if (prevThreadId !== null) {
      yield* threadManagement
        .interruptThread({
          projectId,
          threadId: prevThreadId,
          commandId: CommandId.make(`silent-check-interrupt:${taskId}:${reasonTag}`),
          reason: "Superseded by newer commit",
        })
        .pipe(Effect.ignore);
    }
  });

  const scheduleTaskCheckForCommit = Effect.fn(
    "GitCommitSilentCheckMonitor.scheduleTaskCheckForCommit",
  )(function* (task: ScheduledTask, workspaceRoot: string, branch: string, commitSha: string) {
    yield* cancelTaskCheck(task.projectId, task.id, commitSha);
    const runningThreadId = yield* Ref.make<ThreadId | null>(null);
    const runToken = Symbol("silent-check-run");
    let completed = false;
    const run = Effect.gen(function* () {
      yield* waitForProjectIdleWindow(
        task.projectId,
        task.idleDelaySeconds ?? DEFAULT_SCHEDULED_TASK_IDLE_DELAY_SECONDS,
      );
      const currentHead = yield* headProbe.inspectMainWorktreeHead(workspaceRoot);
      if (currentHead.kind !== "commit" || currentHead.commitSha !== commitSha) return;
      const dispatched = yield* scheduledTasks.runLocalEventTask({
        id: task.id,
        event: "git.commit",
        commitSha,
        branch,
      });
      if (dispatched.threadId !== null) {
        yield* Ref.set(runningThreadId, dispatched.threadId);
        yield* threadManagement
          .waitForThread({
            projectId: task.projectId,
            threadId: dispatched.threadId,
            timeoutMs: 24 * 60 * 60 * 1_000,
          })
          .pipe(Effect.ignore);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("Silent git commit check failed", {
              taskId: task.id,
              commitSha,
              cause,
            }),
      ),
      Effect.ensuring(
        Effect.gen(function* () {
          completed = true;
          yield* Ref.set(runningThreadId, null);
          yield* SynchronizedRef.update(taskStatesRef, (states) => {
            const entry = states.get(task.id);
            if (entry === undefined || entry.runToken !== runToken) return states;
            const next = new Map(states);
            next.delete(task.id);
            return next;
          });
        }),
      ),
    );
    const fiber = yield* Effect.forkIn(run, monitorScope);
    yield* SynchronizedRef.update(taskStatesRef, (states) => {
      if (completed) return states;
      const next = new Map(states);
      next.set(task.id, {
        projectId: task.projectId,
        commitSha,
        fiber,
        runningThreadId,
        runToken,
      });
      return next;
    });
  });

  const observeProjectHead = Effect.fn("GitCommitSilentCheckMonitor.observeProjectHead")(function* (
    projectId: ProjectId,
    workspaceRoot: string,
    isInitial: boolean,
  ) {
    const head = yield* headProbe.inspectMainWorktreeHead(workspaceRoot);
    if (head.kind !== "commit") return;
    const changed = yield* Ref.modify(baselineShaByProjectRef, (baselines) => {
      const previous = baselines.get(projectId);
      if (previous === undefined || isInitial) {
        if (previous !== undefined) return [false, baselines] as const;
        const next = new Map(baselines);
        next.set(projectId, head.commitSha);
        return [false, next] as const;
      }
      if (previous === head.commitSha) return [false, baselines] as const;
      const next = new Map(baselines);
      next.set(projectId, head.commitSha);
      return [true, next] as const;
    });
    if (!changed) return;
    const tasks = (yield* Ref.get(tasksByProjectRef)).get(projectId) ?? [];
    yield* Effect.forEach(
      tasks,
      (task) => scheduleTaskCheckForCommit(task, workspaceRoot, head.branch, head.commitSha),
      { concurrency: 1, discard: true },
    );
  });
  const watchProject = Effect.fn("GitCommitSilentCheckMonitor.watchProject")(
    function* (projectId: ProjectId, workspaceRoot: string) {
      yield* observeProjectHead(projectId, workspaceRoot, true);
      const statusStream = broadcaster
        .streamStatus({ cwd: workspaceRoot, includeRemote: false })
        .pipe(
          Stream.map((event) => event._tag === "snapshot"),
          Stream.catchCause((cause) => {
            return Stream.fromEffect(
              Effect.logWarning("VCS status stream for silent check ended", {
                projectId,
                cause,
              }),
            ).pipe(Stream.drain);
          }),
        );
      const branchStream = broadcaster.streamBranchChanges.pipe(
        Stream.filter((change) => sameWorkspacePath(change.cwd, workspaceRoot)),
        Stream.as(false),
      );
      yield* Stream.merge(statusStream, branchStream).pipe(
        Stream.runForEach((isSnapshot) => observeProjectHead(projectId, workspaceRoot, isSnapshot)),
      );
    },
    (effect) => Effect.ignore(effect),
  );

  const reconcileTasks = Effect.fn("GitCommitSilentCheckMonitor.reconcileTasks")(function* (
    tasks: ReadonlyArray<ScheduledTask>,
  ) {
    const grouped = new Map<ProjectId, ScheduledTask[]>();
    const activeTaskIds = new Set<ScheduledTaskId>();
    const taskById = new Map<ScheduledTaskId, ScheduledTask>();
    for (const task of tasks) {
      taskById.set(task.id, task);
      if (!isGitCommitTask(task)) continue;
      activeTaskIds.add(task.id);
      const list = grouped.get(task.projectId) ?? [];
      list.push(task);
      grouped.set(task.projectId, list);
    }
    yield* Ref.set(tasksByProjectRef, grouped);

    const states = yield* SynchronizedRef.get(taskStatesRef);
    for (const [taskId, state] of states) {
      if (!activeTaskIds.has(taskId)) {
        const owner = taskById.get(taskId);
        yield* cancelTaskCheck(
          owner?.projectId ?? state.projectId,
          taskId,
          owner !== undefined ? "disabled" : "deleted",
        );
      }
    }

    const existingWatches = yield* SynchronizedRef.get(watchedProjectsRef);
    for (const [projectId, watched] of existingWatches) {
      if (!grouped.has(projectId)) {
        yield* Fiber.interrupt(watched.fiber).pipe(Effect.ignore);
        yield* SynchronizedRef.update(watchedProjectsRef, (map) => {
          const next = new Map(map);
          next.delete(projectId);
          return next;
        });
      }
    }

    const currentWatches = yield* SynchronizedRef.get(watchedProjectsRef);
    for (const [projectId] of grouped) {
      if (currentWatches.has(projectId)) continue;
      const workspaceRoot = yield* headProbe.resolveProjectMainWorktree(projectId);
      if (workspaceRoot === null) continue;
      const fiber = yield* Effect.forkIn(watchProject(projectId, workspaceRoot), monitorScope);
      yield* SynchronizedRef.update(watchedProjectsRef, (map) => {
        const next = new Map(map);
        next.set(projectId, { workspaceRoot, fiber });
        return next;
      });
    }
  });

  yield* forkParked(
    scheduledTasks.subscribeList().pipe(
      Stream.runForEach((result) => reconcileTasks(result.tasks)),
      Effect.catchCause((cause) =>
        Effect.logWarning("GitCommitSilentCheckMonitor subscription stopped", { cause }),
      ),
    ),
  );
});

export const layerWithProbe = Layer.effectDiscard(start);

export const layer = layerWithProbe.pipe(Layer.provide(layerGitCommitHeadProbe));
