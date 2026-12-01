// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import { describe, expect, it } from "@effect/vitest";
import * as Acp from "effect-acp/schema-v1";
import * as Schema from "effect/Schema";

import { parseReplayTurns, streamChunks } from "./dev-replay-agent.ts";

const decodeNotification = Schema.decodeUnknownSync(Acp.SessionNotification);
const decodePermission = Schema.decodeUnknownSync(Acp.RequestPermissionRequest);

interface AgentMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: {
    readonly sessionId?: string;
    readonly update?: {
      readonly content?: { readonly text?: string };
      readonly rawOutput?: { readonly stdout?: string };
      readonly sessionUpdate?: string;
      readonly toolCallId?: string;
      readonly status?: string;
    };
    readonly toolCall?: { readonly toolCallId: string };
  };
  readonly result?: { readonly sessionId?: string; readonly stopReason?: string };
  readonly error?: { readonly code?: number };
}

/** Runs the agent over stdio and collects its replies and updates in wire order. */
async function talkToAgent(
  requests: ReadonlyArray<(sessionId: string) => object>,
  fixture?: "command-output" | "approval" | "showcase",
  permission: "allow" | "cancel" = "allow",
) {
  const agent = NodeChildProcess.spawn(
    process.execPath,
    [
      NodeURL.fileURLToPath(new URL("./dev-replay-agent.ts", import.meta.url)),
      ...(fixture === undefined
        ? []
        : [
            "--transcript",
            NodeURL.fileURLToPath(
              new URL(`./dev-replay-agent-fixtures/${fixture}.ndjson`, import.meta.url),
            ),
          ]),
    ],
    { stdio: ["pipe", "pipe", "inherit"] },
  );
  const lines = NodeReadline.createInterface({ input: agent.stdout })[Symbol.asyncIterator]();
  const received: Array<AgentMessage> = [];
  let sessionId = "";
  let permissionId: number | undefined;
  try {
    const initialize = () => ({
      method: "initialize",
      params: { protocolVersion: 1, clientCapabilities: {} },
    });
    for (const [index, request] of [initialize, ...requests].entries()) {
      agent.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: index + 1, ...request(sessionId) })}\n`,
      );
      for (;;) {
        const message = JSON.parse((await lines.next()).value as string) as AgentMessage;
        received.push(message);
        if (message.method === "session/update") {
          decodeNotification(message.params);
        }
        if (message.method === "session/request_permission") {
          decodePermission(message.params);
          permissionId = message.id;
          // A separate round trip observes the prompt still pending before we release it.
          agent.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 0, method: "session/set_model", params: { sessionId, modelId: "showcase" } })}\n`,
          );
        } else if (message.id === 0) {
          if (permission === "cancel") {
            agent.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } })}\n`,
            );
          }
          const outcome =
            permission === "cancel"
              ? { outcome: "cancelled" }
              : { outcome: "selected", optionId: "allow-once" };
          agent.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: permissionId, result: { outcome } })}\n`,
          );
        }
        if (message.id !== index + 1 || message.method !== undefined) continue;
        sessionId = message.result?.sessionId ?? sessionId;
        break;
      }
    }
  } finally {
    agent.kill();
  }
  return { sessionId, received };
}

describe("dev replay agent", () => {
  const open = () => ({ method: "session/new", params: { cwd: process.cwd(), mcpServers: [] } });
  const prompt = (sessionId: string) => ({
    method: "session/prompt",
    params: { sessionId, prompt: [{ type: "text", text: "Start" }] },
  });

  it("replays the literal JSON as command output with a new tool id on the next turn", async () => {
    const { received, sessionId } = await talkToAgent([open, prompt, prompt], "command-output");
    const updates = received.flatMap((m) => (m.params?.update ? [m.params] : []));
    expect(updates.every((p) => p.sessionId === sessionId)).toBe(true);
    const calls = updates.filter((p) => p.update?.sessionUpdate === "tool_call");
    expect(new Set(calls.map((p) => p.update?.toolCallId)).size).toBe(2);
    const finished = updates.filter((p) => p.update?.status === "completed");
    expect(finished.map((p) => p.update?.toolCallId)).toEqual(
      calls.map((p) => p.update?.toolCallId),
    );
    expect(finished.map((p) => p.update?.rawOutput?.stdout)).toEqual(
      Array(2).fill('{"stdout":"hello","stderr":"","interrupted":false,"requestId":"keep-me"}\n'),
    );
    expect(received.filter((m) => m.result?.stopReason === "end_turn")).toHaveLength(2);
  });

  it.each(["allow", "cancel"] as const)(
    "holds the approval turn until %s arrives",
    async (choice) => {
      const { received, sessionId } = await talkToAgent([open, prompt], "approval", choice);
      const barrier = received.findIndex((m) => m.id === 0);
      const request = received.findIndex((m) => m.method === "session/request_permission");
      expect(request).toBeGreaterThan(-1);
      expect(barrier).toBeGreaterThan(request);
      const toolCallId = received[request]!.params?.toolCall?.toolCallId;
      expect(received[request]!.params?.sessionId).toBe(sessionId);
      expect(received.slice(0, request)).toContainEqual(
        expect.objectContaining({
          params: expect.objectContaining({
            update: expect.objectContaining({ sessionUpdate: "tool_call", toolCallId }),
          }),
        }),
      );
      const finished = received.filter((m) => m.params?.update?.status === "completed");
      expect(finished.map((m) => m.params?.update?.toolCallId)).toEqual(
        choice === "allow" ? [toolCallId] : [],
      );
      expect(received.at(-1)?.result?.stopReason).toBe(
        choice === "allow" ? "end_turn" : "cancelled",
      );
      expect(
        received
          .slice(0, barrier)
          .some((m) => m.result?.stopReason || m.params?.update?.status === "completed"),
      ).toBe(false);
    },
  );

  it("streams the showcase introduction before its tool and the closing message after approval", async () => {
    const { received } = await talkToAgent([open, prompt], "showcase");
    const tool = received.findIndex((m) => m.params?.update?.sessionUpdate === "tool_call");
    const chunks = (messages: ReadonlyArray<AgentMessage>) =>
      messages.flatMap((m) =>
        m.params?.update?.sessionUpdate === "agent_message_chunk"
          ? [m.params.update.content?.text]
          : [],
      );
    expect(tool).toBeGreaterThan(0);
    const intro = chunks(received.slice(0, tool));
    expect(intro.length).toBeGreaterThan(1);
    expect(intro.join("")).toContain("The project has a single math module");
    const barrier = received.findIndex((m) => m.id === 0);
    expect(barrier).toBeGreaterThan(tool);
    expect(chunks(received.slice(barrier)).join("")).toContain("This turn is a replay.");
    expect(received.at(-1)?.result?.stopReason).toBe("end_turn");
  });

  it("rejects an unknown scenario instead of playing another one", async () => {
    const { received } = await talkToAgent([
      open,
      (sessionId) => ({
        method: "session/set_model",
        params: { sessionId, modelId: "command-output" },
      }),
    ]);
    expect(received.find((m) => m.result?.sessionId)?.result).toMatchObject({
      models: { availableModels: [{ modelId: "showcase" }] },
    });
    expect(received.at(-1)?.error?.code).toBe(-32602);
  });

  it("routes both local demo replies to the session that requested them", async () => {
    const { received, sessionId } = await talkToAgent([open, prompt, prompt]);
    const replies: string[] = [];
    let text = "";
    for (const message of received) {
      if (message.params?.update?.sessionUpdate === "agent_message_chunk") {
        expect(message.params.sessionId).toBe(sessionId);
        text += message.params.update.content?.text ?? "";
      }
      if (message.result?.stopReason === "end_turn") {
        replies.push(text);
        text = "";
      }
    }
    expect(replies).toEqual(["Local demo response.", "Local demo response."]);
  });

  it("leaves frames after a prompt's response out of that turn", () => {
    const update = (text: string) => ({
      type: "emit_inbound",
      frame: {
        kind: "notification",
        method: "session/update",
        params: {
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        },
      },
    });
    const transcript = [
      { type: "expect_outbound", frame: { kind: "request", method: "session/prompt" } },
      update("root"),
      { type: "emit_inbound", frame: { kind: "request", method: "terminal/create" } },
      { type: "emit_inbound", frame: { kind: "response", method: "session/prompt", result: {} } },
      update("background"),
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n");
    const turns = parseReplayTurns(transcript);
    expect(turns).toHaveLength(1);
    expect(turns[0]!.frames).toHaveLength(1);
  });

  it("streams text in chunks that rebuild the original", () => {
    const text = "One two three four five\n\n```ts\nx\n```";
    const chunks = streamChunks(text);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(text);
  });
});
