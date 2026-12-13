// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as WorkspacePaths from "./WorkspacePaths.ts";

const layerTest = WorkspacePaths.layer.pipe(
  Layer.provide(NodeServices.layer),
  Layer.provide(Layer.succeed(Path.Path, NodePath.win32 as unknown as Path.Path)),
);

it.layer(layerTest)("WorkspacePaths on win32 path rules", (it) => {
  it.effect("refuses backslash traversal, other drives and UNC shares", () =>
    Effect.gen(function* () {
      const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
      const workspaceRoot = "C:\\Users\\dev\\project";
      for (const relativePath of [
        "..",
        "..\\escape.md",
        "src\\..\\..\\escape.md",
        "\\escape.md",
        "D:\\escape.md",
        "\\\\server\\share\\escape.md",
        "\\\\?\\C:\\escape.md",
        "../escape.md",
      ]) {
        const error = yield* workspacePaths
          .resolveRelativePathWithinRoot({ workspaceRoot, relativePath })
          .pipe(Effect.flip);
        expect(error._tag).toBe("WorkspacePathOutsideRootError");
      }
    }),
  );

  it.effect("resolves backslash paths that stay inside the workspace", () =>
    Effect.gen(function* () {
      const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
      const resolved = yield* workspacePaths.resolveRelativePathWithinRoot({
        workspaceRoot: "C:\\Users\\dev\\project",
        relativePath: "src\\..\\docs\\readme.md",
      });
      expect(resolved.relativePath).toBe("docs/readme.md");
      expect(resolved.absolutePath).toBe("C:\\Users\\dev\\project\\docs\\readme.md");
    }),
  );
});
