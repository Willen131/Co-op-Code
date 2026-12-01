import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";

const [file, gate] = process.argv.slice(2);
const sessionId = "held-session";
const send = (message) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const update = (update) => send({ method: "session/update", params: { sessionId, update } });
let promptId;

function finish(stopReason) {
  if (promptId === undefined) return;
  if (gate) NodeFS.unwatchFile(gate);
  if (file && stopReason === "end_turn") {
    update({ sessionUpdate: "tool_call_update", toolCallId: "edit-1", status: "completed" });
  }
  send({ id: promptId, result: { stopReason } });
  promptId = undefined;
}

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { id, method } = JSON.parse(line);
  if (method === "session/cancel") {
    finish("cancelled");
    continue;
  }
  if (id === undefined) continue;
  if (method === "initialize") {
    send({
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "held-agent", version: "1.0.0" },
        agentCapabilities: {},
        authMethods: [],
      },
    });
  } else if (method === "session/new") {
    send({ id, result: { sessionId } });
  } else if (method === "session/prompt") {
    promptId = id;
    if (file && gate) {
      update({
        sessionUpdate: "tool_call",
        toolCallId: "edit-1",
        title: "Edit",
        kind: "edit",
        status: "in_progress",
      });
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-1",
        locations: [{ path: file }],
      });
      NodeFS.watchFile(gate, { interval: 100 }, (stat) => {
        if (stat.nlink > 0) finish("end_turn");
      });
    } else {
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Working on the request." },
      });
    }
  } else {
    send({ id, error: { code: -32601, message: "Method not found" } });
  }
}
