import {
  ChatBrowserProxy,
  ChatBrowserProxyCheckInput,
  ChatBrowserProxyCheckResult,
} from "@coop-code/contracts";
import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import {
  detectWindowsChatBrowserProxy,
  fixedChatBrowserProxy,
  probeChatBrowserConnection,
} from "../../webChat/ChatBrowserProxy.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

class ChatBrowserProxyProbeError extends Schema.TaggedError<ChatBrowserProxyProbeError>()(
  "ChatBrowserProxyProbeError",
  { cause: Schema.Defect() },
) {}

const manualProbeLock = Semaphore.makeUnsafe(1);

export const testChatBrowserProxy = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.TEST_CHAT_BROWSER_PROXY_CHANNEL,
  payload: ChatBrowserProxyCheckInput,
  result: Schema.Array(ChatBrowserProxyCheckResult),
  handler: Effect.fn("desktop.ipc.chatBrowserProxy.test")(function* ({ address, urls }) {
    if (address === "") {
      const network = Electron.session.fromPartition("chat-proxy-check-system", { cache: false });
      return yield* probeChatBrowserConnection(network, urls, false);
    }
    return yield* manualProbeLock.withPermit(
      Effect.gen(function* () {
        // The in-memory probe never touches the persistent Chat partition.
        const network = Electron.session.fromPartition("chat-proxy-check-manual", { cache: false });
        yield* Effect.tryPromise({
          try: async () => {
            await network.setProxy(fixedChatBrowserProxy(address));
            await network.closeAllConnections();
          },
          catch: (cause) => new ChatBrowserProxyProbeError({ cause }),
        });
        return yield* probeChatBrowserConnection(network, urls, true);
      }),
    );
  }),
});

export const detectChatBrowserProxy = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.DETECT_CHAT_BROWSER_PROXY_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(ChatBrowserProxy),
  handler: Effect.fn("desktop.ipc.chatBrowserProxy.detect")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    return environment.platform === "win32" ? yield* detectWindowsChatBrowserProxy() : null;
  }),
});
