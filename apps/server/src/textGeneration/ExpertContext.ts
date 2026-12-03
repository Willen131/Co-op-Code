import type {
  ExpertContextRef,
  ExpertFileReference,
  TextGeneratorConfig,
  ThreadId,
} from "@coop-code/contracts";
import {
  isAbsolutePath,
  isNetworkPath,
  isWindowsDrivePath,
  workspaceRelativeFilePath,
} from "@coop-code/shared/path";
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
import { ExpertDelegationError, expertError } from "./expertErrors.ts";
import { containsExpertCredential } from "./promptSecrets.ts";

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
      apiKey?: TextGeneratorConfig["apiKey"],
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

export const normalizeExpertReference = Effect.fn("ExpertContext.normalizeReference")(function* (
  ref: ExpertContextRef,
  root: string,
) {
  if ((ref.kind !== "file" && ref.kind !== "image") || !isAbsolutePath(ref.path)) return ref;
  const windows = isWindowsDrivePath(root);
  if (isNetworkPath(ref.path) || (windows && !isWindowsDrivePath(ref.path)))
    return yield* invalid("Use a permitted workspace-relative path.");
  const absolute = windows ? ref.path.replaceAll("\\", "/") : ref.path;
  const relative = workspaceRelativeFilePath(absolute.replace(/\/(?:\.\/|\/)+/gu, "/"), root);
  if (!relative || !permittedExpertPath(relative))
    return yield* invalid("Use a permitted workspace-relative path.");
  return { ...ref, path: relative };
});

function checkedText(value: string, apiKey?: TextGeneratorConfig["apiKey"]) {
  if (containsExpertCredential(value, apiKey)) {
    return Effect.fail(
      expertError("blocked_secret", "Remove credentials from the selected context."),
    );
  }
  return Effect.succeed(value);
}

export interface AttachedExpertFile {
  readonly path: string;
  readonly start: number;
  readonly text: string;
  readonly wholeFile: boolean;
}

export type ExpertAttachment =
  | { readonly kind: "text"; readonly text: string; readonly file?: AttachedExpertFile }
  | { readonly kind: "image"; readonly image: ExpertImage };

export const assembleExpertContext = Effect.fn("ExpertContext.assemble")(function* (
  refs: ReadonlyArray<ExpertContextRef>,
  reader: ExpertContextReader,
  budget: number,
  apiKey?: TextGeneratorConfig["apiKey"],
) {
  const parts: ExpertAttachment[] = [];
  let images = 0;
  let remaining = budget;
  for (const ref of refs) {
    if (ref.kind === "image") {
      if (++images > 2) return yield* invalid("Use at most two image references.");
      if (!permittedExpertPath(ref.path))
        return yield* invalid("Use a permitted workspace-relative path.");
      parts.push({ kind: "image", image: yield* reader.image(ref.path) });
      continue;
    }
    if (remaining < 1) return yield* invalid("References exceed this specialist's context budget.");
    const content =
      ref.kind === "file"
        ? yield* reader.read(ref)
        : ref.kind === "git_diff"
          ? yield* reader.diff(ref.paths)
          : yield* reader.history(ref.parent_history_mode);
    yield* checkedText(content, apiKey);
    const caption =
      ref.kind === "file"
        ? ref.path + (ref.lines ? " (lines " + ref.lines.start + "-" + ref.lines.end + ")" : "")
        : ref.kind;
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
    parts.push({
      kind: "text",
      text: header + bounded,
      ...(ref.kind === "file" &&
        content.length <= available && {
          file: {
            path: ref.path,
            start: ref.lines?.start ?? 1,
            text: content,
            wholeFile: !ref.lines && content.length < maxText,
          },
        }),
    });
    remaining -= header.length + bounded.length + 2;
  }
  return parts;
});

export function makeExpertFileReader(
  readFile: (path: string) => Effect.Effect<
    {
      readonly contents: string;
      readonly relativePath: string;
      readonly truncated: boolean;
    },
    ExpertDelegationError
  >,
  apiKey?: TextGeneratorConfig["apiKey"],
) {
  const readRaw = Effect.fn("ExpertContext.readRaw")(function* (relativePath: string) {
    const result = yield* readFile(relativePath);
    if (result.truncated)
      return yield* new ExpertDelegationError({
        code: "invalid_context",
        detail: "The referenced file exceeds the 1 MiB safe read limit.",
        nextActionHint:
          "The file exceeds 1 MiB. Filter it locally in the parent and delegate only relevant, non-sensitive excerpts.",
      });
    yield* checkedText(result.contents, apiKey);
    return result;
  });
  const read = Effect.fn("ExpertContext.read")(function* (ref: ExpertFileReference) {
    const raw = yield* readRaw(ref.path);
    if (!ref.lines) return raw.contents.slice(0, maxText);
    if (ref.lines.start > ref.lines.end) return yield* invalid("Use an ordered line range.");
    if (ref.lines.end - ref.lines.start > 1000)
      return yield* new ExpertDelegationError({
        code: "invalid_context",
        detail: "One reference accepts at most 1001 lines.",
        nextActionHint:
          "Narrow the range or split it into lines references of at most 1000 lines each.",
      });
    let start = 0;
    for (let line = 1; line < ref.lines.start; line++) {
      const newline = raw.contents.indexOf("\n", start);
      if (newline < 0) return yield* invalid("The line range starts after the end of the file.");
      start = newline + 1;
    }
    const bounded = raw.contents.slice(start, start + maxText);
    let cursor = 0;
    for (let line = ref.lines.start; line <= ref.lines.end; line++) {
      const newline = bounded.indexOf("\n", cursor);
      if (newline < 0) break;
      if (line === ref.lines.end) return bounded.slice(0, newline);
      cursor = newline + 1;
    }
    return bounded;
  });
  return { readRaw, read };
}

const make = Effect.gen(function* () {
  const paths = yield* WorkspacePaths.WorkspacePaths;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const deps = yield* Effect.context<Effect.Services<ReturnType<typeof threadWorkspaceRoot>>>();

  const open = Effect.fn("ExpertContext.open")(function* (
    threadId: ThreadId,
    apiKey?: TextGeneratorConfig["apiKey"],
  ) {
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
    const { readRaw, read } = makeExpertFileReader(
      (relativePath) =>
        Effect.gen(function* () {
          const file = yield* resolveFile(relativePath);
          return yield* files
            .readFile({ cwd, relativePath: file.relativePath })
            .pipe(
              Effect.mapError(() => invalid("The referenced file cannot be read as local text.")),
            );
        }),
      apiKey,
    );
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
      const source = yield* checkedText(result.stdout, apiKey);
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
      const recent = messages.slice(-8).filter(({ text }) => text.trim());
      for (const { text } of recent) yield* checkedText(text, apiKey);
      return recent.map(({ role, text }) => `${role}: ${text.trim().slice(0, limit)}`).join("\n\n");
    });
    const prepareWrite = Effect.fn("ExpertContext.prepareWrite")(function* (
      input: Parameters<ExpertContextReader["prepareWrite"]>[0],
    ) {
      const current = yield* readRaw(input.path);
      const { expected, replacement } = input;
      if (!expected || expected === replacement || expected.length + replacement.length > 12_000)
        return yield* invalid("A write needs a bounded, nonempty exact replacement.");
      yield* checkedText(replacement, apiKey);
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
