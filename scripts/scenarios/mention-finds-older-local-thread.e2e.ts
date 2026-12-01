import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { CommandId, ThreadId } from "@coop-code/contracts";
import { expect } from "e2e";
import * as Effect from "effect/Effect";

import { COOP_CODE_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./coop.ts";

test(
  "The @ picker finds a local settled thread older than the shell window",
  WEB,
  async ({ coop, app, screen }) => {
    const project = await coop.project("mention-search");
    const current = await coop.thread({ project, title: "Current work", messages: ["Start"] });
    await runPromise(
      Effect.gen(function* () {
        const rpc = yield* rpcClient(COOP_CODE_HOME, app.baseUrl ?? "");
        const { thread } = yield* rpc["orchestration.getThreadProjection"]({
          threadId: ThreadId.make(current.threadId),
        });
        const random = yield* SecureRandom.SecureRandom;
        for (let index = 0; index <= 25; index++) {
          const threadId = ThreadId.make(yield* random.uuidV4());
          yield* rpc["orchestration.dispatchCommand"]({
            type: "thread.create",
            threadId,
            projectId: thread.projectId,
            commandId: CommandId.make(yield* random.uuidV4()),
            createdBy: "user",
            creationSource: "web",
            title: index === 0 ? "Ancient design notes" : `Newer ${index}`,
            modelSelection: thread.modelSelection,
            runtimeMode: thread.runtimeMode,
            interactionMode: thread.interactionMode,
            branch: null,
            worktreePath: null,
          });
          yield* rpc["orchestration.dispatchCommand"]({
            type: "thread.settle",
            threadId,
            commandId: CommandId.make(yield* random.uuidV4()),
          });
        }
      }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
    );
    await coop.open(current);
    const composer = screen.getByRole("textbox");
    await composer.pressSequentially("@Ancient");
    await screen.getByRole("option", "Ancient design notes", { exact: false }).tap();
    await expect(composer).toContainText("Ancient design notes");
  },
);
