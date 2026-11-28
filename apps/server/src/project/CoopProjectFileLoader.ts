import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { COOP_PROJECT_FILE_NAME, type CoopProjectFile } from "@coop-code/contracts";
import { CoopProjectFileFromJson } from "@coop-code/shared/coopProjectFile";

const decodeCoopProjectFileJson = Schema.decodeEffect(CoopProjectFileFromJson);

export class CoopProjectFileLoadError extends Schema.TaggedError<CoopProjectFileLoadError>()(
  "CoopProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} ${COOP_PROJECT_FILE_NAME} at ${this.filePath}.`;
  }
}

export class CoopProjectFileLoader extends Context.Service<
  CoopProjectFileLoader,
  {
    /** Never fails; missing/unreadable/invalid files return none, with warnings for invalid files. */
    readonly load: (workspaceRoot: string) => Effect.Effect<Option.Option<CoopProjectFile>>;
  }
>()("@coop-code/server/project/CoopProjectFileLoader") {}

const logCoopProjectFileLoadError = (error: CoopProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: CoopProjectFileLoader["Service"]["load"] = Effect.fn("CoopProjectFileLoader.load")(
    function* (workspaceRoot) {
      const filePath = path.join(workspaceRoot, COOP_PROJECT_FILE_NAME);
      const raw = yield* fileSystem.readFileString(filePath).pipe(
        Effect.asSome,
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound"
              ? Effect.succeed(Option.none<string>())
              : logCoopProjectFileLoadError(
                  new CoopProjectFileLoadError({
                    operation: "read",
                    workspaceRoot,
                    filePath,
                    cause: error,
                  }),
                ).pipe(Effect.as(Option.none<string>())),
        }),
      );
      if (Option.isNone(raw)) {
        return Option.none<CoopProjectFile>();
      }
      return yield* decodeCoopProjectFileJson(raw.value).pipe(
        Effect.asSome,
        Effect.catchTags({
          SchemaError: (error) =>
            logCoopProjectFileLoadError(
              new CoopProjectFileLoadError({
                operation: "decode",
                workspaceRoot,
                filePath,
                cause: error,
              }),
            ).pipe(Effect.as(Option.none<CoopProjectFile>())),
        }),
      );
    },
  );

  return CoopProjectFileLoader.of({ load });
});

export const layer = Layer.effect(CoopProjectFileLoader, make);
