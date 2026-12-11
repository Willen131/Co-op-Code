import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as AsarSafeFileSystem from "./AsarSafeFileSystem.ts";

describe("AsarSafeFileSystem", () => {
  it.effect("passes through to the underlying FileSystem when original-fs is absent", () =>
    Effect.gen(function* () {
      const removed: Array<{ path: string; recursive?: boolean | undefined }> = [];
      const base = FileSystem.layerNoop({
        remove: (path, options) =>
          Effect.sync(() => {
            removed.push({ path, recursive: options?.recursive });
          }),
      });
      yield* FileSystem.FileSystem.use((fs) =>
        fs.remove("/tmp/worktree", { recursive: true }),
      ).pipe(Effect.provide(AsarSafeFileSystem.layer.pipe(Layer.provide(base))));
      expect(removed).toEqual([{ path: "/tmp/worktree", recursive: true }]);
    }),
  );

  it.effect("routes recursive remove through original-fs when available and maps errors", () =>
    Effect.gen(function* () {
      const originalRm = vi.fn(async (target: string) => {
        if (target.endsWith("/missing")) {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
      });
      using _builtin = vi
        .spyOn(process, "getBuiltinModule")
        .mockImplementation((id: string) =>
          id === "original-fs" ? ({ promises: { rm: originalRm } } as never) : undefined,
        );
      const nonRecursive: Array<string> = [];
      const base = FileSystem.layerNoop({
        remove: (path) =>
          Effect.sync(() => {
            nonRecursive.push(path);
          }),
      });
      const layer = AsarSafeFileSystem.layer.pipe(Layer.provide(base));
      yield* FileSystem.FileSystem.use((fs) => fs.remove("/tmp/file.txt")).pipe(
        Effect.provide(layer),
      );
      yield* FileSystem.FileSystem.use((fs) =>
        fs.remove("/tmp/dir", { recursive: true, force: true }),
      ).pipe(Effect.provide(layer));
      const failure = yield* FileSystem.FileSystem.use((fs) =>
        fs.remove("/tmp/missing", { recursive: true }),
      ).pipe(Effect.flip, Effect.provide(layer));

      expect(nonRecursive).toEqual(["/tmp/file.txt"]);
      expect(originalRm).toHaveBeenCalledWith("/tmp/dir", { recursive: true, force: true });
      expect(failure.reason._tag).toBe("NotFound");
    }),
  );
});
