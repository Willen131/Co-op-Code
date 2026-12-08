import {
  AuthSessionId,
  type MobileAccessCommand,
  type MobileAccessState,
} from "@coop-code/contracts";
import { QrCode } from "@coop-code/shared/qrCode";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import "~/index.css";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { MobileFileLink } from "../files/MobileFileLink";
import { MobileSharedFiles } from "./MobileSharedFiles";
import { MobileAccessSettingsPage } from "./MobileAccessSettings";

it("fits the phone viewport and lets the desktop owner pair and revoke a device", async () => {
  await page.viewport(390, 844);
  const disabled: MobileAccessState = {
    enabled: false,
    status: "unchecked",
    autoClose: true,
    mapped: false,
    devices: [],
    origin: null,
  };
  const enabled: MobileAccessState = {
    ...disabled,
    enabled: true,
    status: "available",
    mapped: true,
    origin: "https://a-long-workstation-name.example.ts.net",
    devices: [
      {
        sessionId: AuthSessionId.make("phone"),
        name: "Safari · iOS with a long browser name for the viewport",
        issuedAt: 0,
        lastActiveAt: 0,
        connected: true,
      },
    ],
  };
  const commands: MobileAccessCommand["action"][] = [];
  using _bridge = stubGlobal("desktopBridge", {
    manageMobileAccess: async (input: MobileAccessCommand): Promise<MobileAccessState> => {
      commands.push(input.action);
      switch (input.action) {
        case "enable":
          return enabled;
        case "pair":
          return {
            ...enabled,
            pairing: {
              url: enabled.origin + "/pair#token=fixture-only",
              expiresAt: 4_102_444_800_000,
            },
          };
        case "revoke":
          return { ...enabled, devices: [] };
        default:
          return disabled;
      }
    },
  });
  await using _screen = await render(<MobileAccessSettingsPage />, {
    router: "/settings/mobile-access",
  });
  const toggle = page.getByRole("switch", { name: "Enable Tailscale mobile access" });
  await expect.element(toggle).not.toBeDisabled();
  expect(commands).toEqual(["status"]);
  await toggle.click();
  using _timers = fakeTimers();
  using encode = vi.spyOn(QrCode, "encodeText");
  await page.getByRole("button", { name: "Generate pairing QR code" }).click();
  await expect.element(page.getByRole("img", { name: "Phone pairing QR code" })).toBeVisible();
  await act(() => vi.advanceTimersByTime(2_000));
  expect(encode).toHaveBeenCalledTimes(1);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
    document.documentElement.clientWidth,
  );
  await page.getByRole("button", { name: "Revoke", exact: true }).click();
  await expect.element(page.getByText("No paired phones.")).toBeVisible();
  expect(commands).toEqual(["status", "enable", "pair", "revoke"]);
});

it("resolves a linked file through the phone share and reads it without a filesystem grant", async () => {
  using _http = stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    if (request.action === "locate" && request.path === "/repo/src/readme.md")
      return Response.json({ root: "/repo", path: "src/readme.md", directory: false });
    if (request.action === "read" && request.root === "/repo" && request.path === "src/readme.md")
      return new Response("Shared link content");
    return new Response(null, { status: 404 });
  });
  await using screen = await render(<MobileFileLink absolutePath="/repo/src/readme.md" />);
  await expect.element(screen.getByText("Shared link content")).toBeVisible();
});

it("renders native bridge links alongside inline MobileSharedFiles preview on CoopMobileFiles/1 without horizontal overflow", async () => {
  await page.viewport(390, 844);
  using _ua = vi
    .spyOn(navigator, "userAgent", "get")
    .mockReturnValue("Mozilla/5.0 CoopMobileFiles/1");
  const filePath = "/Users/example-developer/workspaces/very-long-repository-name/src/readme.md";
  const dirPath = "/Users/example-developer/workspaces/very-long-repository-name/src";
  using _http = stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    if (request.action === "locate" && request.path === filePath)
      return Response.json({
        root: "/Users/example-developer/workspaces/very-long-repository-name",
        path: "src/readme.md",
        directory: false,
      });
    if (request.action === "locate" && request.path === dirPath)
      return Response.json({
        root: "/Users/example-developer/workspaces/very-long-repository-name",
        path: "src",
        directory: true,
      });
    if (request.action === "read" && request.path === "src/readme.md")
      return new Response("Inline drawer preview content");
    if (request.action === "list" && request.path === "src")
      return Response.json({ entries: [{ name: "readme.md", directory: false }] });
    return new Response(null, { status: 404 });
  });

  {
    await using screen = await render(<MobileFileLink absolutePath={filePath} />);
    await expect.element(screen.getByText("Inline drawer preview content")).toBeVisible();
    await expect.element(screen.getByText(filePath)).toBeVisible();
    const expectedQueryBase = new URLSearchParams({
      root: "/Users/example-developer/workspaces/very-long-repository-name",
      path: "src/readme.md",
      kind: "file",
    });
    await expect
      .element(screen.getByRole("link", { name: "Native preview" }))
      .toHaveAttribute("href", `/mobile/shared-file?${expectedQueryBase}&mode=preview`);
    await expect
      .element(screen.getByRole("link", { name: "Reveal in Files" }))
      .toHaveAttribute("href", `/mobile/shared-file?${expectedQueryBase}&mode=reveal`);
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
      document.documentElement.clientWidth,
    );
  }

  await using screen = await render(<MobileFileLink absolutePath={dirPath} />);
  await expect.element(screen.getByRole("button", { name: "readme.md" })).toBeVisible();
  const expectedDirQuery = new URLSearchParams({
    root: "/Users/example-developer/workspaces/very-long-repository-name",
    path: "src",
    kind: "directory",
    mode: "reveal",
  });
  await expect
    .element(screen.getByRole("link", { name: "Open folder" }))
    .toHaveAttribute("href", `/mobile/shared-file?${expectedDirQuery}`);
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(
    document.documentElement.clientWidth,
  );
});

it("browses a shared directory, previews text and returns to its listing", async () => {
  const send = vi.fn(async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body));
    if (request.action === "read") return new Response("File preview content");
    return Response.json({
      entries:
        request.action === "roots"
          ? [{ name: "project", directory: true }]
          : [{ name: "readme.txt", directory: false }],
    });
  });
  using _http = stubGlobal("fetch", send);
  await using screen = await render(<MobileSharedFiles />);
  await screen.getByRole("button", { name: "project/" }).click();
  await screen.getByRole("button", { name: "readme.txt" }).click();
  await expect.element(screen.getByText("File preview content")).toBeVisible();
  await expect
    .element(screen.getByRole("link", { name: "Download" }))
    .toHaveAttribute("download", "readme.txt");
  await screen.getByRole("button", { name: "Back" }).click();
  await expect.element(screen.getByRole("button", { name: "readme.txt" })).toBeVisible();
});
