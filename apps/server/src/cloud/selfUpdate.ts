import {
  ServerSelfUpdateError,
  type ServerSelfUpdateInput,
  type ServerSelfUpdateProgressEvent,
  type ServerSelfUpdateProgressStage,
  type ServerSelfUpdateResult,
} from "@coop-code/contracts";
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import packageJson from "../../package.json" with { type: "json" };
import { pinnedRuntimePaths, prunePinnedRuntimes } from "./pinnedRuntime.ts";
import { bootServiceProgramOf, bootServiceUnitPath } from "./bootService.ts";
import { decodeServiceUnit } from "./serviceProtocol.ts";

export class ServerSelfUpdate extends Context.Service<
  ServerSelfUpdate,
  {
    readonly update: (
      input: ServerSelfUpdateInput,
      reportProgress?: (
        stage: ServerSelfUpdateProgressStage,
      ) => Effect.Effect<void, ServerSelfUpdateError>,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<ServerSelfUpdateResult, ServerSelfUpdateError>;
    readonly commitDesktopUpdate: (
      requestId: string,
      onHandoffAccepted?: () => Effect.Effect<void>,
    ) => Effect.Effect<never, ServerSelfUpdateError>;
  }
>()("@coop-code/server/cloud/selfUpdate/ServerSelfUpdate") {}

/**
 * A server starting from the runtime its launcher settled on means runtimes left by earlier
 * updates can go. The boot service says so through its IPC context. The SSH launcher and the
 * install script's `coop-code` start this home's pinned runtime directly, without one.
 */
export const pruneRuntimesOnStart = Effect.fn("cloud.server_self_update.prune_on_start")(
  function* (input: { readonly baseDir: string; readonly managed: boolean }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const executablePath = yield* HostProcess.ExecutablePath;
    const { entryPath } = pinnedRuntimePaths(path, input.baseDir, packageJson.version, platform);
    // The executable path is resolved, so it names the real path of a symlinked Co-op Code home.
    const realEntryPath = yield* fs.realPath(entryPath).pipe(Effect.orElseSucceed(() => entryPath));
    if (!input.managed && executablePath !== entryPath && executablePath !== realEntryPath) {
      return [];
    }
    const unitPath = yield* bootServiceUnitPath();
    // A stopped service's unit still names the launcher runtime it will start.
    const unit =
      unitPath === undefined
        ? Option.none<string>()
        : yield* fs.readFile(unitPath).pipe(Effect.map(decodeServiceUnit), Effect.option);
    const program = Option.flatMapNullishOr(unit, bootServiceProgramOf);
    // The unit may name it through another spelling of a symlinked Co-op Code home.
    const references = Option.isNone(program)
      ? []
      : [
          program.value,
          yield* fs.realPath(program.value).pipe(Effect.orElseSucceed(() => program.value)),
        ];
    const removed = yield* prunePinnedRuntimes({
      baseDir: input.baseDir,
      keep: [packageJson.version],
      references,
    });
    if (removed.length > 0) {
      yield* Effect.logInfo("Removed unused coop-code runtimes.", { versions: removed });
    }
    return removed;
  },
);

const updateDisabled = Effect.fn("ServerSelfUpdate.disabled")(() =>
  Effect.fail(new ServerSelfUpdateError({ reason: "Updates are disabled in the local build." })),
);
export const make = Effect.fn("ServerSelfUpdate.make")(() =>
  Effect.succeed(
    ServerSelfUpdate.of({ update: updateDisabled, commitDesktopUpdate: updateDisabled }),
  ),
);
export const layer = Layer.effect(ServerSelfUpdate, make());

export const updateProgressStream = (
  selfUpdate: ServerSelfUpdate["Service"],
  input: ServerSelfUpdateInput,
) =>
  Stream.callback<ServerSelfUpdateProgressEvent, ServerSelfUpdateError>((queue) => {
    const offer = (event: ServerSelfUpdateProgressEvent) =>
      Queue.offer(queue, event).pipe(Effect.ignore);

    return selfUpdate
      .update(input, (stage) => offer({ type: "progress", stage }))
      .pipe(
        Effect.flatMap((result) => offer({ type: "complete", result })),
        Effect.catchTags({
          ServerSelfUpdateError: (error) => Queue.fail(queue, error).pipe(Effect.ignore),
        }),
        Effect.andThen(Queue.end(queue).pipe(Effect.ignore)),
        Effect.forkDetach,
      );
  });
