import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";

import { makePreviewBrowser } from "../src/preview/PreviewBrowser.ts";

Effect.gen(function* () {
  const [, , baseDir] = yield* HostProcess.Arguments;
  if (!baseDir) return yield* Effect.die(new Error("A scenario home is required."));
  const browser = yield* makePreviewBrowser({ baseDir, wait: "16 minutes" });
  yield* browser.executable;
}).pipe(
  Effect.scoped,
  Effect.provide(Layer.merge(FetchHttpClient.layer, NodeServices.layer)),
  NodeRuntime.runMain,
);
