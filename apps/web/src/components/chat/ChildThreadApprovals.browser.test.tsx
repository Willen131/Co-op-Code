import type { ChildThreadApproval } from "@coop-code/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@coop-code/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { useComposerDraftStore } from "../../composerDraftStore";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  respond: vi.fn(),
  setMode: vi.fn(),
  live: true,
  approvalsAtom: null as unknown,
}));

vi.mock("../../state/entities", () => ({
  useQuietThreadShell: () => ({ providerInstanceId: "codex", runtimeMode: "approval-required" }),
  useQuietThreadProjection: () => ({
    projection: {
      providerSessions: [
        {
          status: "ready",
          capabilities: { sessions: { supportsRuntimeModeSwitchInSession: state.live } },
        },
      ],
    },
  }),
}));
vi.mock("../../state/environments", () => ({
  useEnvironmentProviders: () =>
    new Map([
      ["child-env", [{ instanceId: "codex", supportedRuntimeModes: ["auto", "full-access"] }]],
    ]),
}));
vi.mock("../../state/managedPolicy", () => ({ useManagedPolicy: () => undefined }));
vi.mock("../../state/use-orchestration-command", () => ({
  useOrchestrationCommand: () => state.setMode,
}));

vi.mock("../../state/session", () => ({ useEnvironmentScope: () => true }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/threads", () => ({
  childThreadApprovalsAtom: () => state.approvalsAtom,
  threadEnvironment: { respondToApproval: {} },
}));

import { ChildThreadApprovals } from "./ChildThreadApprovals";

function setup() {
  state.live = true;
  state.setMode.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.respond.mockReset();
  state.respond
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Child environment offline"))))
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  const thread = {
    environmentId: EnvironmentId.make("child-env"),
    threadId: ThreadId.make("child"),
  };
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([
    {
      thread,
      title: "Compile task",
      approval: {
        requestId: RuntimeRequestId.make("approval"),
        requestKind: "command",
        detail: "Run compiler",
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
      },
    },
  ]);
  return thread;
}

it("shows a failed decision and clears the error when the user retries", async () => {
  const thread = setup();
  await using screen = await render(<ChildThreadApprovals threadRef={thread} />);
  await screen.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Child environment offline");
  await screen.getByRole("button", { name: "Allow once", exact: true }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it.each([
  { label: "Auto", mode: "auto", live: true },
  { label: "Full access", mode: "full-access", live: true },
  { label: "Full access", mode: "full-access", live: false },
])(
  "allows once before switching the requesting child to $mode (live: $live)",
  async ({ label, mode, live }) => {
    const thread = setup();
    state.live = live;
    using draftMode = vi
      .spyOn(useComposerDraftStore.getState(), "setRuntimeMode")
      .mockImplementation(() => {});
    await using screen = await render(<ChildThreadApprovals threadRef={thread} />);
    const choose = async () => {
      await screen.getByRole("button", { name: "More approval options" }).click();
      await page
        .getByRole("menuitem", { name: new RegExp("Allow and switch to " + label) })
        .click();
    };
    await choose();
    expect(state.setMode).not.toHaveBeenCalled();
    expect(draftMode).not.toHaveBeenCalled();
    await choose();
    expect(state.respond).toHaveBeenLastCalledWith({
      environmentId: thread.environmentId,
      input: { threadId: thread.threadId, requestId: "approval", decision: "accept" },
    });
    if (live)
      expect(state.setMode).toHaveBeenCalledWith({
        environmentId: thread.environmentId,
        input: { threadId: thread.threadId, runtimeMode: mode, createdAt: expect.any(String) },
      });
    else expect(state.setMode).not.toHaveBeenCalled();
    expect(draftMode).toHaveBeenCalledWith(thread, mode);
  },
);
