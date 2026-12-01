import type { ExpertContextRef, ExpertFileReference, ThreadId } from "@coop-code/contracts";
import { isNetworkPath } from "@coop-code/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { threadWorkspaceRoot } from "../project/threadWorkspaceRoot.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { fileHeaderMimeType } from "../workspace/fileHeaderMimeType.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { type ExpertDelegationError, expertError } from "./expertErrors.ts";
import { containsDelegationSecret } from "./promptSecrets.ts";

export interface ExpertImage {
  readonly mediaType: string;
  readonly data: string;
}

export interface ExpertContextReader {
  readonly scope: string;
  readonly read: (ref: ExpertFileReference) => Effect.Effect<string, ExpertDelegationError>;
  readonly diff: (paths?: ReadonlyArray<string>) => Effect.Effect<string, ExpertDelegationError>;
  readonly image: (path: string) => Effect.Effect<ExpertImage, ExpertDelegationError>;
  readonly history: (mode: "summary" | "recent") => Effect.Effect<string, ExpertDelegationError>;
  readonly prepareWrite: (input: {
    readonly path: string;
    readonly expected: string;
    readonly replacement: string;
  }) => Effect.Effect<
    {
      readonly path: string;
      readonly preview: string;
      readonly apply: Effect.Effect<void, ExpertDelegationError>;
    },
    ExpertDelegationError
  >;
}

export class ExpertContext extends Context.Service<
  ExpertContext,
  {
    readonly open: (
      threadId: ThreadId,
    ) => Effect.Effect<ExpertContextReader, ExpertDelegationError>;
  }
>()("@coop-code/server/textGeneration/ExpertContext") {}

const maxText = 64_000;
const maxImage = 750_000;
const invalid = (detail: string) => expertError("invalid_context", detail);

export function permittedExpertPath(input: string): boolean {
  if (!input || /[:~\0]/u.test(input) || /^[\\/]/u.test(input)) return false;
  const segments = input.split(/[\\/]/u);
  return segments.every(
    (segment) =>
      segment.length > 0 &&
      !/^[.]|[. ]$/u.test(segment) &&
      !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:[.]|$)/iu.test(segment) &&
      !/^(?:git~\d+|env(?:[.]|$)|secrets?(?:[.]|$)|credentials?(?:[.]|$)|node_modules$)|[.](?:pem|key|p12|pfx|sqlite|db)(?:[.-]|$)/iu.test(
        segment,
      ),
  );
}

function checkedText(value: string) {
  if (containsDelegationSecret(value)) {
    return Effect.fail(
      expertError("blocked_secret", "Remove credentials from the selected context."),
    );
  }
  return Effect.succeed(value);
}

export const assembleExpertContext = Effect.fn("ExpertContext.assemble")(function* (
  refs: ReadonlyArray<ExpertContextRef>,
  reader: ExpertContextReader,
  budget: number,
) {
  const parts: string[] = [];
  const images: ExpertImage[] = [];
  let remaining = budget;
  for (const ref of refs) {
    if (ref.kind === "image") {
      if (images.length >= 2) return yield* invalid("Use at most two image references.");
      if (!permittedExpertPath(ref.path))
        return yield* invalid("Use a permitted workspace-relative path.");
      images.push(yield* reader.image(ref.path));
      continue;
    }
    if (remaining < 1) return yield* invalid("References exceed this specialist's context budget.");
    const content =
      ref.kind === "file"
        ? yield* reader.read(ref)
        : ref.kind === "git_diff"
          ? yield* reader.diff(ref.paths)
          : yield* reader.history(ref.parent_history_mode);
    const caption = ref.kind === "file" ? ref.path : ref.kind;
    const header = `Reference ${caption}:\n`;
    if (remaining <= header.length)
      return yield* invalid("References exceed this specialist's context budget.");
    const available = remaining - header.length;
    const bounded =
      content.length <= available
        ? content
        : (content.slice(0, Math.max(0, available - 28)) + "\n[context truncated]").slice(
            0,
            available,
          );
    parts.push(header + bounded);
    remaining -= header.length + bounded.length + 2;
  }
  return { text: parts.join("\n\n"), images };
});

const make = Effect.gen(function* () {
  const paths = yield* WorkspacePaths.WorkspacePaths;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const deps = yield* Effect.context<Effect.Services<ReturnType<typeof threadWorkspaceRoot>>>();

  const open = Effect.fn("ExpertContext.open")(function* (threadId: ThreadId) {
    const root = yield* threadWorkspaceRoot(threadId).pipe(Effect.provide(deps));
    if (!root || !path.isAbsolute(root) || isNetworkPath(root))
      return yield* invalid("The calling thread has no local workspace.");
    const cwd = yield* fs
      .realPath(root)
      .pipe(Effect.mapError(() => invalid("The workspace is no longer available.")));
    const resolveFile = Effect.fn("ExpertContext.resolveFile")(function* (relativePath: string) {
      if (!permittedExpertPath(relativePath))
        return yield* invalid("Use a permitted workspace-relative path.");
      const { absolutePath } = yield* paths
        .resolveRelativePathWithinRoot({ workspaceRoot: cwd, relativePath })
        .pipe(Effect.mapError(() => invalid("The path is outside the workspace.")));
      const real = yield* fs
        .realPath(absolutePath)
        .pipe(Effect.mapError(() => invalid("The referenced file was not found.")));
      const resolvedRelative = path.relative(cwd, real);
      if (!permittedExpertPath(resolvedRelative) || isNetworkPath(real))
        return yield* invalid("The file resolves outside the permitted workspace.");
      return { real, relativePath: resolvedRelative };
    });
    const readRaw = Effect.fn("ExpertContext.readRaw")(function* (relativePath: string) {
      const file = yield* resolveFile(relativePath);
      const result = yield* files
        .readFile({ cwd, relativePath: file.relativePath })
        .pipe(Effect.mapError(() => invalid("The referenced file cannot be read as local text.")));
      if (result.truncated)
        return yield* invalid("The referenced file exceeds the safe read limit.");
      yield* checkedText(result.contents);
      return result;
    });
    const read = Effect.fn("ExpertContext.read")(function* (ref: ExpertFileReference) {
      const raw = yield* readRaw(ref.path);
      if (ref.lines && (ref.lines.start > ref.lines.end || ref.lines.end - ref.lines.start > 1000))
        return yield* invalid("Use an ordered range of at most 1001 lines.");
      const lines = raw.contents.split("\n");
      if (ref.lines && ref.lines.start > lines.length)
        return yield* invalid("The line range starts after the end of the file.");
      return (
        ref.lines ? lines.slice(ref.lines.start - 1, ref.lines.end).join("\n") : raw.contents
      ).slice(0, maxText);
    });
    const diff = Effect.fn("ExpertContext.diff")(function* (requested?: ReadonlyArray<string>) {
      if (requested?.some((p) => !permittedExpertPath(p)))
        return yield* invalid("The diff contains a disallowed path specification.");
      const run = (args: ReadonlyArray<string>, maxOutputBytes: number) =>
        git
          .execute({
            cwd,
            operation: "expert-context-diff",
            args: [
              "--literal-pathspecs",
              "diff",
              "--relative",
              "--no-ext-diff",
              "--no-textconv",
              "--no-renames",
              ...args,
            ],
            timeoutMs: 4000,
            maxOutputBytes,
            env: { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
          })
          .pipe(Effect.mapError(() => invalid("Unable to read the local Git diff.")));
      const listing = yield* run(
        ["--name-only", "-z", "HEAD", "--", ...(requested?.length ? requested : ["."])],
        24_000,
      );
      if (listing.stdoutTruncated)
        return yield* invalid("The change list exceeds the safe diff limit. Specify paths.");
      const selected = listing.stdout.split("\0").filter(permittedExpertPath);
      if (!selected.length) return "No permitted tracked changes.";
      if (selected.length > 80)
        return yield* invalid("The diff spans too many paths. Specify paths.");
      const result = yield* run(["HEAD", "--", ...selected], maxText);
      const source = yield* checkedText(result.stdout);
      return result.stdoutTruncated ? source + "\n[diff truncated]" : source;
    });
    const image = Effect.fn("ExpertContext.image")(function* (relativePath: string) {
      const { real } = yield* resolveFile(relativePath);
      const stat = yield* fs
        .stat(real)
        .pipe(Effect.mapError(() => invalid("The image is unavailable.")));
      if (stat.type !== "File" || Number(stat.size) > maxImage)
        return yield* invalid("Use a regular image no larger than 750 KB.");
      const bytes = yield* fs
        .readFile(real)
        .pipe(Effect.mapError(() => invalid("The image could not be read.")));
      const mediaType = fileHeaderMimeType(bytes.subarray(0, 16));
      if (!mediaType?.startsWith("image/") || bytes.byteLength > maxImage)
        return yield* invalid("Use a PNG, JPEG, WebP, or GIF image.");
      return { mediaType, data: Buffer.from(bytes).toString("base64") };
    });
    const history = Effect.fn("ExpertContext.history")(function* (mode: "summary" | "recent") {
      const { runs } = yield* threads
        .getThreadRecords(threadId, ["runs"], { latestRunLimit: 4 })
        .pipe(Effect.mapError(() => invalid("The parent thread history is unavailable.")));
      const { messages } = yield* threads
        .getThreadRecords(threadId, ["messages"], {
          messageRoles: ["user", "assistant"],
          messageRunIds: runs.map(({ id }) => id),
        })
        .pipe(Effect.mapError(() => invalid("The parent thread history is unavailable.")));
      const limit = mode === "summary" ? 500 : 1800;
      return yield* checkedText(
        messages
          .slice(-8)
          .filter(({ text }) => text.trim())
          .map(({ role, text }) => `${role}: ${text.trim().slice(0, limit)}`)
          .join("\n\n"),
      );
    });
    const prepareWrite = Effect.fn("ExpertContext.prepareWrite")(function* (
      input: Parameters<ExpertContextReader["prepareWrite"]>[0],
    ) {
      const current = yield* readRaw(input.path);
      const { expected, replacement } = input;
      if (!expected || expected === replacement || expected.length + replacement.length > 12_000)
        return yield* invalid("A write needs a bounded, nonempty exact replacement.");
      yield* checkedText(replacement);
      const start = current.contents.indexOf(expected);
      if (start < 0 || current.contents.indexOf(expected, start + 1) >= 0)
        return yield* invalid("The text to replace must appear exactly once.");
      const contents =
        current.contents.slice(0, start) +
        replacement +
        current.contents.slice(start + expected.length);
      const apply = withWorkspaceLease(
        cwd,
        Effect.gen(function* () {
          const verified = yield* readRaw(input.path);
          if (
            verified.relativePath !== current.relativePath ||
            verified.contents !== current.contents
          )
            return yield* invalid("The file changed while waiting for approval.");
          yield* files
            .writeFile({ cwd, relativePath: current.relativePath, contents })
            .pipe(Effect.mapError(() => invalid("The approved edit could not be saved.")));
        }),
      );
      return { path: current.relativePath, preview: `− ${expected}\n+ ${replacement}`, apply };
    });
    return { scope: cwd, read, diff, image, history, prepareWrite } satisfies ExpertContextReader;
  });

  return ExpertContext.of({ open });
});
export const layer = Layer.effect(ExpertContext, make);
