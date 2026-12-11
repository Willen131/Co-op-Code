import {
  GitCommandError,
  type GitManagerServiceError,
  type OrchestrationV2ThreadShell,
  type ProjectId,
} from "@coop-code/contracts";
import { workspaceRelativeFilePath } from "@coop-code/shared/path";
import * as Effect from "effect/Effect";

import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";

type CheckoutThread = Pick<
  OrchestrationV2ThreadShell,
  "id" | "title" | "projectId" | "worktreePath" | "activityRunStatus"
>;

const samePath = (left: string, right: string) => workspaceRelativeFilePath(left, right) === ".";

const isStrictlyInside = (candidate: string, parent: string) => {
  const relative = workspaceRelativeFilePath(candidate, parent);
  return relative !== null && relative !== ".";
};

/** Threads with an active run whose working directory is one of `checkoutPaths`. */
export function busyThreadsInCheckout<T extends CheckoutThread>(input: {
  readonly checkoutPaths: ReadonlyArray<string>;
  readonly projectIds: ReadonlySet<ProjectId>;
  readonly threads: ReadonlyArray<T>;
}): ReadonlyArray<T> {
  return input.threads.filter((thread) => {
    if ((thread.activityRunStatus ?? null) === null) return false;
    const { worktreePath } = thread;
    return worktreePath === null
      ? input.projectIds.has(thread.projectId)
      : input.checkoutPaths.some((checkoutPath) => samePath(worktreePath, checkoutPath));
  });
}

function describeBusyCheckout(titles: ReadonlyArray<string>): string {
  const quoted = titles.map((title) => `'${title}'`);
  const names =
    quoted.length <= 2
      ? quoted.join(" and ")
      : `${quoted.slice(0, 2).join(", ")} and ${quoted.length - 2} more`;
  return `${names} ${quoted.length === 1 ? "is" : "are"} still working in this checkout. Wait for ${quoted.length === 1 ? "it" : "them"} to finish, or use a worktree for a separate branch.`;
}

export const assertCheckoutIdleWith = Effect.fn("sharedCheckoutGuard.assertCheckoutIdleWith")(
  function* (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly repositoryRoot: (cwd: string) => Effect.Effect<string | null, GitManagerServiceError>;
    readonly projectService: ProjectService.ProjectService["Service"];
    readonly threadManagement: ThreadManagementService.ThreadManagementService["Service"];
  }) {
    const { operation, cwd, repositoryRoot, projectService, threadManagement } = input;
    // `git checkout` from a subdirectory moves the whole checkout; records may hold either spelling.
    const root = yield* repositoryRoot(cwd).pipe(Effect.orElseSucceed(() => null));
    const checkoutPaths = [...new Set([cwd, ...(root === null ? [] : [root])])];
    const matchesCheckout = (folderPath: string) =>
      checkoutPaths.some((checkoutPath) => samePath(folderPath, checkoutPath));
    const projects = yield* projectService.snapshot.pipe(
      Effect.map((snapshot) => snapshot.projects),
      Effect.orElseSucceed(() => []),
    );
    const matchedProjectIds = yield* Effect.forEach(
      projects,
      // Untraced: runs once per project inside assertCheckoutIdleWith's span.
      Effect.fnUntraced(function* ({ id, workspaceRoot }) {
        if (matchesCheckout(workspaceRoot)) return [id];
        if (root === null) return [];
        // A project folder inside the checkout shares it unless it is its own nested repository.
        if (isStrictlyInside(workspaceRoot, root)) {
          const projectRoot = yield* repositoryRoot(workspaceRoot).pipe(
            Effect.orElseSucceed(() => null),
          );
          if (projectRoot !== null && samePath(projectRoot, root)) return [id];
        }
        return [];
      }),
      { concurrency: "unbounded" },
    );
    const projectIds = new Set(matchedProjectIds.flat());
    // Archiving does not stop a run, so archived threads can still be working. Each lookup fails
    // open on its own, so one failure keeps what the others found.
    const snapshots = yield* Effect.forEach(
      [
        ...checkoutPaths.map((worktreePath) => threadManagement.getShellSnapshot({ worktreePath })),
        ...[...projectIds].map((projectId) => threadManagement.getShellSnapshot({ projectId })),
      ],
      (snapshot) =>
        snapshot.pipe(Effect.orElseSucceed(() => ({ threads: [], archivedThreads: [] }))),
      { concurrency: "unbounded" },
    );
    const busy = busyThreadsInCheckout({
      checkoutPaths,
      projectIds,
      threads: snapshots.flatMap((snapshot) => [...snapshot.threads, ...snapshot.archivedThreads]),
    });
    const titles = [...new Map(busy.map((thread) => [thread.id, thread.title])).values()];
    if (titles.length === 0) return;
    return yield* new GitCommandError({
      operation,
      command: "git checkout",
      cwd,
      detail: describeBusyCheckout(titles),
    });
  },
);

/** Switching a shared checkout's ref moves every thread working in it, mid-turn included. */
export const assertCheckoutIdle = Effect.fn("sharedCheckoutGuard.assertCheckoutIdle")(function* (
  operation: string,
  cwd: string,
) {
  const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
  const projectService = yield* ProjectService.ProjectService;
  const threadManagement = yield* ThreadManagementService.ThreadManagementService;
  return yield* assertCheckoutIdleWith({
    operation,
    cwd,
    repositoryRoot: gitWorkflow.repositoryRoot,
    projectService,
    threadManagement,
  });
});
