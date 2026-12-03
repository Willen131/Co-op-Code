import type { ExpertContextRef, ExpertFileReference, ThreadId } from "@coop-code/contracts";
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
import {
  delegationCredentialGuard,
  type DelegationCredentialGuard,
} from "./delegationCredentialGuard.ts";

export interface ExpertImage {
  readonly mediaType: string;
  readonly data: string;
}

type ApproveAttachment = (path: string) => Effect.Effect<void, ExpertDelegationError>;

export interface ExpertContextReader {
  readonly scope: string;
  readonly read: (
    ref: ExpertFileReference,
    approve?: ApproveAttachment,
  ) => Effect.Effect<string, ExpertDelegationError>;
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
      guard?: DelegationCredentialGuard,
    ) => Effect.Effect<ExpertContextReader, ExpertDelegationError>;
  }
>()("@coop-code/server/textGeneration/ExpertContext") {}

const maxText = 64_000;
const maxImage = 750_000;
const invalid = (detail: string) => expertError("invalid_context", detail);

const credentialFilename =
  /^(?:\.env(?:\.|$)|id_(?:rsa|dsa|ecdsa|ed25519)(?:$|-)|(?:env|secrets?|credentials?)(?:\.|$))|\.(?:pem|key|p12|pfx)(?:[.-]|$)/iu;
const sensitivePath = (input: string) =>
  input.split(/[\\/]/u).some((segment) => credentialFilename.test(segment));

export function permittedExpertPath(input: string, allowAttachment = false): boolean {
  if (!input || /[:~\0]/u.test(input) || /^[\\/]/u.test(input)) return false;
  const segments = input.split(/[\\/]/u);
  return segments.every(
    (segment, index) =>
      segment.length > 0 &&
      (!segment.startsWith(".") ||
        (allowAttachment && index === segments.length - 1 && /^\.env(?:\.|$)/iu.test(segment))) &&
      !/[. ]$/u.test(segment) &&
      !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:[.]|$)/iu.test(segment) &&
      (!credentialFilename.test(segment) || (allowAttachment && index === segments.length - 1)) &&
      !/^(?:git~\d+|node_modules$)|[.](?:sqlite|db)(?:[.-]|$)/iu.test(segment),
  );
}

function checkPath(path: string, approvedAttachment = false) {
  if (permittedExpertPath(path, approvedAttachment)) return Effect.void;
  return Effect.fail(
    sensitivePath(path)
      ? expertError("blocked_secret", "The selected path contains credentials.")
      : invalid("Use a permitted workspace-relative path."),
  );
}

export const normalizeExpertReference = Effect.fn("ExpertContext.normalizeReference")(function* (
  ref: ExpertContextRef,
  root: string,
  allowAttachment = false,
) {
  if ((ref.kind !== "file" && ref.kind !== "image") || !isAbsolutePath(ref.path)) return ref;
  const windows = isWindowsDrivePath(root);
  if (isNetworkPath(ref.path) || (windows && !isWindowsDrivePath(ref.path)))
    return yield* invalid("Use a permitted workspace-relative path.");
  const absolute = windows ? ref.path.replaceAll("\\", "/") : ref.path;
  const relative = workspaceRelativeFilePath(absolute.replace(/\/(?:\.\/|\/)+/gu, "/"), root);
  if (!relative) return yield* invalid("Use a permitted workspace-relative path.");
  yield* checkPath(relative, allowAttachment && ref.kind === "file");
  return { ...ref, path: relative };
});

export interface AttachedExpertFile {
  readonly path: string;
  readonly start: number;
  readonly text: string;
  readonly wholeFile: boolean;
}

export type ExpertAttachment =
  | {
      readonly kind: "text";
      readonly text: string;
      readonly file?: AttachedExpertFile;
      readonly sensitive: boolean;
    }
  | { readonly kind: "image"; readonly image: ExpertImage };

export const assembleExpertContext = Effect.fn("ExpertContext.assemble")(function* (
  refs: ReadonlyArray<ExpertContextRef>,
  reader: ExpertContextReader,
  budget: number,
  guard: DelegationCredentialGuard = delegationCredentialGuard(),
  approveAttachment?: ApproveAttachment,
) {
  const parts: ExpertAttachment[] = [];
  let images = 0;
  let remaining = budget;
  for (const ref of refs) {
    if (ref.kind === "image") {
      if (++images > 2) return yield* invalid("Use at most two image references.");
      yield* checkPath(ref.path);
      parts.push({ kind: "image", image: yield* reader.image(ref.path) });
      continue;
    }
    if (remaining < 1) return yield* invalid("References exceed this specialist's context budget.");
    let sensitive = false;
    const approve =
      guard.mode === "off" && approveAttachment
        ? Effect.fnUntraced(function* (path: string) {
            yield* approveAttachment(path);
            sensitive = true;
          })
        : undefined;
    if (ref.kind === "file") yield* checkPath(ref.path, !!approve);
    if (ref.kind === "git_diff") for (const path of ref.paths ?? []) yield* checkPath(path);
    const raw =
      ref.kind === "file"
        ? yield* approve ? reader.read(ref, approve) : reader.read(ref)
        : ref.kind === "git_diff"
          ? yield* reader.diff(ref.paths)
          : yield* reader.history(ref.parent_history_mode);
    if (
      ref.kind === "file" &&
      approve &&
      !sensitive &&
      (sensitivePath(ref.path) || !guard.inspect(raw))
    )
      yield* approve(ref.path);
    const content = sensitive ? raw : yield* guard.value(raw);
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
      sensitive,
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
  readFile: (
    path: string,
    allowAttachment: boolean,
  ) => Effect.Effect<
    {
      readonly contents: string;
      readonly relativePath: string;
      readonly truncated: boolean;
    },
    ExpertDelegationError
  >,
  guard: DelegationCredentialGuard = delegationCredentialGuard(),
) {
  const readRaw = Effect.fn("ExpertContext.readRaw")(function* (
    relativePath: string,
    allowAttachment = false,
  ) {
    yield* checkPath(relativePath, allowAttachment);
    const result = yield* readFile(relativePath, allowAttachment);
    yield* checkPath(result.relativePath, allowAttachment);
    if (result.truncated)
      return yield* new ExpertDelegationError({
        code: "invalid_context",
        detail: "The referenced file exceeds the 1 MiB safe read limit.",
        nextActionHint:
          "The file exceeds 1 MiB. Filter it locally in the parent and delegate only relevant, non-sensitive excerpts.",
      });
    return result;
  });
  const read = Effect.fn("ExpertContext.read")(function* (
    ref: ExpertFileReference,
    approve?: ApproveAttachment,
  ) {
    const allowAttachment = guard.mode === "off" && !!approve;
    const raw = yield* readRaw(ref.path, allowAttachment);
    const sensitive = sensitivePath(ref.path) || sensitivePath(raw.relativePath);
    const checked = guard.inspect(raw.contents);
    if (allowAttachment && (sensitive || !checked)) yield* approve(raw.relativePath);
    else if (!checked)
      return yield* expertError("blocked_secret", "Remove credentials from the selected context.");
    const contents = checked?.value ?? raw.contents;
    if (!ref.lines) return contents.slice(0, maxText);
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
      const newline = contents.indexOf("\n", start);
      if (newline < 0) return yield* invalid("The line range starts after the end of the file.");
      start = newline + 1;
    }
    const bounded = contents.slice(start, start + maxText);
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
    guard: DelegationCredentialGuard = delegationCredentialGuard(),
  ) {
    const root = yield* threadWorkspaceRoot(threadId).pipe(Effect.provide(deps));
    if (!root || !path.isAbsolute(root) || isNetworkPath(root))
      return yield* invalid("The calling thread has no local workspace.");
    const cwd = yield* fs
      .realPath(root)
      .pipe(Effect.mapError(() => invalid("The workspace is no longer available.")));
    const resolveFile = Effect.fn("ExpertContext.resolveFile")(function* (
      relativePath: string,
      allowAttachment = false,
    ) {
      yield* checkPath(relativePath, allowAttachment);
      const { absolutePath } = yield* paths
        .resolveRelativePathWithinRoot({ workspaceRoot: cwd, relativePath })
        .pipe(Effect.mapError(() => invalid("The path is outside the workspace.")));
      const real = yield* fs
        .realPath(absolutePath)
        .pipe(Effect.mapError(() => invalid("The referenced file was not found.")));
      const resolvedRelative = path.relative(cwd, real);
      if (sensitivePath(resolvedRelative)) yield* checkPath(resolvedRelative, allowAttachment);
      if (!permittedExpertPath(resolvedRelative, allowAttachment) || isNetworkPath(real))
        return yield* invalid("The file resolves outside the permitted workspace.");
      return { real, relativePath: resolvedRelative };
    });
    const { readRaw, read } = makeExpertFileReader(
      (relativePath, allowAttachment) =>
        Effect.gen(function* () {
          const file = yield* resolveFile(relativePath, allowAttachment);
          return yield* files
            .readFile({ cwd, relativePath: file.relativePath })
            .pipe(
              Effect.mapError(() => invalid("The referenced file cannot be read as local text.")),
            );
        }),
      guard,
    );
    const diff = Effect.fn("ExpertContext.diff")(function* (requested?: ReadonlyArray<string>) {
      for (const path of requested ?? []) yield* checkPath(path);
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
      const selected = listing.stdout.split("\0").filter((path) => permittedExpertPath(path));
      if (!selected.length) return "No permitted tracked changes.";
      if (selected.length > 80)
        return yield* invalid("The diff spans too many paths. Specify paths.");
      const result = yield* run(["HEAD", "--", ...selected], maxText);
      const source = yield* guard.value(result.stdout);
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
      const excerpts = yield* Effect.forEach(
        recent,
        Effect.fnUntraced(function* ({ role, text }) {
          const safe = yield* guard.value(text);
          return role + ": " + safe.trim().slice(0, limit);
        }),
      );
      return excerpts.join("\n\n");
    });
    const prepareWrite = Effect.fn("ExpertContext.prepareWrite")(function* (
      input: Parameters<ExpertContextReader["prepareWrite"]>[0],
    ) {
      const current = yield* readRaw(input.path);
      const { expected, replacement } = input;
      if (!expected || expected === replacement || expected.length + replacement.length > 12_000)
        return yield* invalid("A write needs a bounded, nonempty exact replacement.");
      yield* guard.value(current.contents);
      const preview = yield* guard.value("− " + expected + "\n+ " + replacement);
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
      return { path: current.relativePath, preview, apply };
    });
    return { scope: cwd, read, diff, image, history, prepareWrite } satisfies ExpertContextReader;
  });

  return ExpertContext.of({ open });
});
export const layer = Layer.effect(ExpertContext, make);
