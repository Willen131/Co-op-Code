import { expect, it, vi } from "vite-plus/test";
import type {
  DesktopPreviewAnnotationVoiceConfig,
  DesktopPreviewAnnotationVoiceState,
} from "@coop-code/contracts";

import {
  ANNOTATION_VOICE_EVENT_CHANNEL,
  ANNOTATION_VOICE_STATE_CHANNEL,
  CANCEL_PICK_CHANNEL,
  ELEMENT_PICKED_CHANNEL,
  START_PICK_CHANNEL,
} from "./GuestProtocol.ts";

const ipcListeners = vi.hoisted(() => new Map<string, Array<(...args: unknown[]) => void>>());
const ipcSend = vi.hoisted(() => ({ calls: [] as unknown[][] }));

vi.mock("electron", () => ({
  ipcRenderer: {
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      ipcListeners.set(channel, [...(ipcListeners.get(channel) ?? []), listener]);
    },
    off: (channel: string, listener: (...args: unknown[]) => void) => {
      ipcListeners.set(
        channel,
        (ipcListeners.get(channel) ?? []).filter((entry) => entry !== listener),
      );
    },
    send: (...args: unknown[]) => {
      ipcSend.calls.push(args);
    },
    sendToHost: () => {},
    invoke: async () => undefined,
  },
}));

vi.mock("./PageWorldBridge.ts", () => ({ pageWorld: { elementContext: async () => null } }));

const emitIpc = (channel: string, ...args: unknown[]): void => {
  for (const listener of ipcListeners.get(channel) ?? []) listener({}, ...args);
};

const loadPickPreload = async () => {
  ipcListeners.clear();
  ipcSend.calls.length = 0;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  // jsdom has no popover API.
  HTMLElement.prototype.showPopover ??= () => {};
  HTMLElement.prototype.hidePopover ??= () => {};

  const trustedEvents = new WeakSet<Event>();
  const trust = <TEvent extends Event>(event: TEvent): TEvent => {
    trustedEvents.add(event);
    return event;
  };
  const originalIsTrusted = Object.getOwnPropertyDescriptor(Event.prototype, "isTrusted");
  Object.defineProperty(Event.prototype, "isTrusted", {
    configurable: true,
    get() {
      return this instanceof Event && trustedEvents.has(this);
    },
  });

  const originalAttachShadow = Element.prototype.attachShadow;
  const originalCreateElement = Document.prototype.createElement;
  const originalAddEventListener = EventTarget.prototype.addEventListener;
  const originalRemoveEventListener = EventTarget.prototype.removeEventListener;
  const attachShadow = vi.spyOn(Element.prototype, "attachShadow");
  const addEventListener = vi.spyOn(EventTarget.prototype, "addEventListener");

  vi.resetModules();
  await import("./PickPreload.ts");
  const topLevelWindowListeners = addEventListener.mock.calls.flatMap((call, index) =>
    addEventListener.mock.contexts[index] === window ? [call] : [],
  );

  const startAnnotation = (voice?: DesktopPreviewAnnotationVoiceConfig): ShadowRoot => {
    const startIndex = attachShadow.mock.results.length;
    emitIpc(START_PICK_CHANNEL, undefined, false, voice);
    const shadowRoot = attachShadow.mock.results[startIndex]?.value;
    if (!(shadowRoot instanceof ShadowRoot)) throw new Error("annotation overlay did not start");
    return shadowRoot;
  };

  const findListener = (target: EventTarget, type: string): ((event: Event) => void) => {
    const index = addEventListener.mock.contexts.findIndex(
      (context, entryIndex) =>
        context === target && addEventListener.mock.calls[entryIndex]?.[0] === type,
    );
    const listener = addEventListener.mock.calls[index]?.[1];
    if (typeof listener !== "function") throw new Error(`${type} listener not found`);
    return listener as (event: Event) => void;
  };

  return {
    trust,
    startAnnotation,
    findListener,
    [Symbol.dispose]() {
      emitIpc(CANCEL_PICK_CHANNEL);
      for (const [type, listener, options] of topLevelWindowListeners) {
        originalRemoveEventListener.call(window, type, listener, options);
      }
      ipcListeners.clear();
      ipcSend.calls.length = 0;
      attachShadow.mockRestore();
      addEventListener.mockRestore();
      Element.prototype.attachShadow = originalAttachShadow;
      Document.prototype.createElement = originalCreateElement;
      EventTarget.prototype.addEventListener = originalAddEventListener;
      if (originalIsTrusted) {
        Object.defineProperty(Event.prototype, "isTrusted", originalIsTrusted);
      } else {
        Reflect.deleteProperty(Event.prototype, "isTrusted");
      }
      document.body.innerHTML = "";
    },
  };
};

it("switches tools from the keyboard after a toolbar button is clicked", async () => {
  using preload = await loadPickPreload();
  const shadowRoot = preload.startAnnotation();
  const region = Array.from(shadowRoot.querySelectorAll("button")).find(
    (button) => button.textContent === "Region",
  );
  if (!region) throw new Error("Region toolbar button not found");

  region.focus();
  region.dispatchEvent(preload.trust(new MouseEvent("click", { bubbles: true, composed: true })));
  expect(document.documentElement.getAttribute("data-coop-annotation-tool")).toBe("marquee");

  region.dispatchEvent(
    preload.trust(new KeyboardEvent("keydown", { key: "v", bubbles: true, composed: true })),
  );

  expect(
    document.documentElement.getAttribute("data-coop-annotation-tool"),
    "V should switch to Select while focus is on a toolbar button",
  ).toBe("select");
});

it("keeps the tool while typing a tool key in the comment", async () => {
  using preload = await loadPickPreload();
  const shadowRoot = preload.startAnnotation();
  const comment = shadowRoot.querySelector("textarea");
  if (!comment) throw new Error("comment textarea not found");

  comment.focus();
  comment.dispatchEvent(
    preload.trust(new KeyboardEvent("keydown", { key: "r", bubbles: true, composed: true })),
  );

  expect(document.documentElement.getAttribute("data-coop-annotation-tool")).toBe("select");
});

it("keeps comment keystrokes away from the page's capture-phase shortcuts", async () => {
  using preload = await loadPickPreload();
  const pageShortcut = vi.fn((event: KeyboardEvent) => event.preventDefault());
  window.addEventListener("keydown", pageShortcut, { capture: true });
  const shadowRoot = preload.startAnnotation();
  const comment = shadowRoot.querySelector("textarea");
  if (!comment) throw new Error("comment textarea not found");

  comment.focus();
  const space = preload.trust(
    new KeyboardEvent("keydown", {
      key: " ",
      code: "Space",
      bubbles: true,
      cancelable: true,
      composed: true,
    }),
  );
  comment.dispatchEvent(space);
  window.removeEventListener("keydown", pageShortcut, { capture: true });

  expect(pageShortcut).not.toHaveBeenCalled();
  expect(space.defaultPrevented).toBe(false);
});

it("keeps the annotation when Escape dismisses an IME candidate in the comment", async () => {
  using preload = await loadPickPreload();
  const shadowRoot = preload.startAnnotation();
  const comment = shadowRoot.querySelector("textarea");
  if (!comment) throw new Error("comment textarea not found");

  comment.value = "draft";
  comment.focus();
  comment.dispatchEvent(
    preload.trust(
      new KeyboardEvent("keydown", {
        key: "Escape",
        isComposing: true,
        bubbles: true,
        cancelable: true,
        composed: true,
      }),
    ),
  );

  expect(shadowRoot.host.isConnected).toBe(true);
  expect(comment.value).toBe("draft");
});

it.each([
  { scrolled: false, rect: { x: 40, y: 60, width: 200, height: 120 } },
  // The last rect would point at whatever now sits there, so no crop beats a wrong one.
  { scrolled: true, rect: { x: 0, y: 0, width: 0, height: 0 } },
])(
  "submits a replaced element's last rect unless the page scrolled ($scrolled)",
  async ({ scrolled, rect }) => {
    using preload = await loadPickPreload();
    const card = document.body.appendChild(document.createElement("div"));
    const pickedRect = new DOMRect(40, 60, 200, 120);
    // Browsers report a detached element at 0x0 in the corner.
    using _rect = vi
      .spyOn(card, "getBoundingClientRect")
      .mockImplementation(() => (card.isConnected ? pickedRect : new DOMRect()));
    document.elementsFromPoint = () => [card];
    const shadowRoot = preload.startAnnotation();

    card.dispatchEvent(
      preload.trust(
        new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
      ),
    );
    // A polling page re-renders while the comment is written and replaces the picked node.
    card.replaceWith(document.createElement("div"));
    if (scrolled) window.dispatchEvent(new Event("scroll"));
    const attach = Array.from(shadowRoot.querySelectorAll("button")).find(
      (button) => button.textContent === "Attach",
    );
    if (!attach) throw new Error("Attach button not found");
    attach.click();
    expect(attach.disabled).toBe(false);
    expect(ipcSend.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(false);
    attach.dispatchEvent(preload.trust(new MouseEvent("click", { bubbles: true, composed: true })));

    await vi.waitFor(() =>
      expect(ipcSend.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(true),
    );
    const [, annotation] =
      ipcSend.calls.find(([channel]) => channel === ELEMENT_PICKED_CHANNEL) ?? [];
    expect((annotation as { elements: Array<{ rect: unknown }> }).elements[0]?.rect).toEqual(rect);
  },
);

it("ignores post-load prototype tampering and untrusted or forged events", async () => {
  using preload = await loadPickPreload();
  const card = document.body.appendChild(document.createElement("div"));
  using _rect = vi
    .spyOn(card, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(40, 60, 200, 120));
  document.elementsFromPoint = () => [card];

  const stolenAttachShadow = vi.fn(() => {
    throw new Error("hijacked attachShadow");
  });
  const hijackedCreateElement = vi.fn(() => {
    throw new Error("hijacked createElement");
  });
  const hijackedAddEventListener = vi.fn(() => {
    throw new Error("hijacked addEventListener");
  });
  Element.prototype.attachShadow = stolenAttachShadow;
  Document.prototype.createElement = hijackedCreateElement;
  EventTarget.prototype.addEventListener = hijackedAddEventListener;

  const voice: DesktopPreviewAnnotationVoiceConfig = {
    sessionId: "voice-session-1",
    shortcuts: [],
  };
  const shadowRoot = preload.startAnnotation(voice);
  const voiceState: DesktopPreviewAnnotationVoiceState = {
    tabId: "tab-1",
    sessionId: voice.sessionId,
    available: true,
    phase: "idle",
    status: null,
    errorAction: null,
    preview: null,
    level: 0,
    shortcutLabel: null,
    freezesEditor: false,
    blocksSubmission: false,
    draft: null,
  };
  emitIpc(ANNOTATION_VOICE_STATE_CHANNEL, voiceState);
  ipcSend.calls.length = 0;

  expect(shadowRoot.mode).toBe("closed");
  expect(shadowRoot.host.isConnected).toBe(true);
  expect(shadowRoot.host.shadowRoot).toBeNull();
  expect(stolenAttachShadow).not.toHaveBeenCalled();
  expect(hijackedCreateElement).not.toHaveBeenCalled();
  expect(hijackedAddEventListener).not.toHaveBeenCalled();

  const attach = Array.from(shadowRoot.querySelectorAll("button")).find(
    (button) => button.textContent === "Attach",
  );
  const voiceButton = shadowRoot.querySelector<HTMLButtonElement>(
    'button[aria-label="Start voice input"]',
  );
  const comment = shadowRoot.querySelector("textarea");
  if (!attach || !voiceButton || !comment) throw new Error("annotation controls not found");

  card.dispatchEvent(
    new MouseEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
  );
  expect(attach.disabled).toBe(true);

  card.dispatchEvent(
    preload.trust(
      new PointerEvent("pointerdown", { button: 0, clientX: 100, clientY: 100, bubbles: true }),
    ),
  );
  ipcSend.calls.length = 0;
  expect(attach.disabled).toBe(false);

  attach.click();
  voiceButton.click();
  comment.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
      composed: true,
    }),
  );

  const attachClick = preload.findListener(attach, "click");
  const voiceClick = preload.findListener(voiceButton, "click");
  attachClick.call(attach, { isTrusted: true } as MouseEvent);
  voiceClick.call(voiceButton, { isTrusted: true } as MouseEvent);

  expect(shadowRoot.host.isConnected).toBe(true);
  expect(ipcSend.calls.some(([channel]) => channel === ELEMENT_PICKED_CHANNEL)).toBe(false);
  expect(ipcSend.calls.some(([channel]) => channel === ANNOTATION_VOICE_EVENT_CHANNEL)).toBe(false);
});
