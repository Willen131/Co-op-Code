import type { LocalAgentTool } from "@coop-code/contracts";
import { resolveCommandPath, resolveSpawnCommand } from "@coop-code/shared/shell";
import * as HostProcess from "@coop-code/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ProcessRunner from "../processRunner.ts";

/** A package-manager launcher may point into a versioned pnpm store. Only take its literal entry path. */
export function geminiShimEntry(script: string): string | undefined {
  for (const match of script.matchAll(
    /"((?:%~dp0|%dp0%|[A-Z]:[\\/])[^"\r\n]*[\\/]@google[\\/]gemini-cli[\\/][^"\r\n]+\.[cm]?js)"\s+%\*/gi,
  )) {
    const entry = match[1]!.replace(/^%(?:~dp0|dp0%)[\\/]?/i, "");
    if (!/[%!&|<>]/.test(entry) && !entry.split(/[\\/]/).includes("..")) return entry;
  }
}
const MSIX_PROBE_TTL_MS = 5 * 60 * 1000;
const msixProbes = new WeakMap<
  ProcessRunner.ProcessRunner["Service"],
  Map<string, { readonly executable: string | null; readonly expiresAt: number }>
>();

export const inspectLocalTools = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostEnvironment = yield* HostProcess.Environment;
  const homeDir = yield* HostProcess.HomeDirectory;
  const platform = yield* HostProcess.Platform;
  const isWindows = platform === "win32";
  const local = hostEnvironment.LOCALAPPDATA;
  const bin = path.join(homeDir, ".local", "bin");
  const npm = hostEnvironment.APPDATA && path.join(hostEnvironment.APPDATA, "npm");
  const tools: Array<[LocalAgentTool["kind"], Array<string | undefined>]> = [
    [
      "claude-cli",
      [
        path.join(bin, isWindows ? "claude.exe" : "claude"),
        "claude",
        isWindows && local
          ? path.join(local, "Microsoft", "WinGet", "Links", "claude.exe")
          : undefined,
        isWindows && local
          ? path.join(local, "Microsoft", "WinGet", "Links", "claude.cmd")
          : undefined,
        isWindows && npm ? path.join(npm, "claude.cmd") : undefined,
      ],
    ],
    ["gemini-cli", ["gemini", isWindows && npm ? path.join(npm, "gemini.cmd") : undefined]],
    [
      "agy-cli",
      [
        "agy",
        path.join(bin, isWindows ? "agy.exe" : "agy"),
        isWindows && local
          ? path.join(local, "Programs", "Antigravity CLI", "bin", "agy.exe")
          : undefined,
      ],
    ],
  ];
  if (isWindows && local) {
    tools.push([
      "antigravity-ide",
      [
        path.join(local, "Programs", "Antigravity IDE", "Antigravity IDE.exe"),
        hostEnvironment.ProgramFiles &&
          path.join(hostEnvironment.ProgramFiles, "Antigravity IDE", "Antigravity IDE.exe"),
      ],
    ]);
    tools.push([
      "antigravity-desktop",
      [
        path.join(local, "Programs", "Antigravity", "Antigravity.exe"),
        hostEnvironment.ProgramFiles &&
          path.join(hostEnvironment.ProgramFiles, "Antigravity", "Antigravity.exe"),
      ],
    ]);
    tools.push([
      "claude-desktop",
      [
        path.join(local, "AnthropicClaude", "Claude.exe"),
        path.join(local, "Programs", "Claude", "Claude.exe"),
        path.join(local, "Microsoft", "WindowsApps", "Claude.exe"),
      ],
    ]);
  }
  const missingFile =
    <T>(fallback: T) =>
    (error: import("effect/PlatformError").PlatformError) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(fallback)
        : Effect.logDebug("Local agent installation file is unavailable", {
            reason: error.reason._tag,
          }).pipe(Effect.as(fallback));
  const localTools: LocalAgentTool[] = [];
  for (const [kind, candidates] of tools) {
    for (const candidate of candidates) {
      if (!candidate) continue;
      const executable = yield* resolveCommandPath(candidate, { env: hostEnvironment });
      const desktopAlias = local && path.join(local, "Microsoft", "WindowsApps", "Claude.exe");
      if (
        !executable ||
        (kind === "claude-cli" &&
          ((isWindows && desktopAlias && executable.toLowerCase() === desktopAlias.toLowerCase()) ||
            /[\\/](?:AnthropicClaude|Programs[\\/]Claude|WindowsApps[\\/]Claude[_][^\\/]+)[\\/]/i.test(
              executable,
            )))
      )
        continue;
      if ((kind === "agy-cli" || kind === "gemini-cli") && /\.(cmd|bat)$/i.test(executable)) {
        const resolved = yield* resolveSpawnCommand(executable, [], {
          env: hostEnvironment,
          bypassNpmShim: true,
        });
        if (!resolved.shell) {
          localTools.push({ kind, executable, launchPath: resolved.command });
          break;
        }
        if (kind === "agy-cli") {
          localTools.push({ kind, executable });
          break;
        }
      }
      if (kind === "gemini-cli" && /\.(cmd|bat)$/i.test(executable)) {
        const packageRoot = path.join(
          path.dirname(executable),
          "node_modules",
          "@google",
          "gemini-cli",
        );
        const manifest = yield* fileSystem
          .readFileString(path.join(packageRoot, "package.json"))
          .pipe(
            Effect.map(
              Schema.decodeOption(
                Schema.fromJsonString(
                  Schema.Struct({
                    bin: Schema.Union([Schema.String, Schema.Struct({ gemini: Schema.String })]),
                  }),
                ),
              ),
            ),
            Effect.catch(missingFile(Option.none())),
          );
        const relative = Option.isSome(manifest)
          ? typeof manifest.value.bin === "string"
            ? manifest.value.bin
            : manifest.value.bin.gemini
          : "dist/index.js";
        const entry = path.resolve(packageRoot, relative);
        const fromRoot = path.relative(packageRoot, entry);
        const node = yield* resolveCommandPath("node", { env: hostEnvironment });
        const exists =
          fromRoot &&
          !fromRoot.startsWith("..") &&
          !path.isAbsolute(fromRoot) &&
          (yield* fileSystem.stat(entry).pipe(
            Effect.map((stat) => stat.type === "File"),
            Effect.catch(missingFile(false)),
          ));
        let fallback: string | undefined;
        if (node && !exists) {
          const stat = yield* fileSystem.stat(executable).pipe(Effect.option);
          if (Option.isSome(stat) && stat.value.size <= 64n * 1024n) {
            const shim = yield* fileSystem
              .readFileString(executable)
              .pipe(Effect.catch(missingFile("")));
            const target = geminiShimEntry(shim);
            if (target) {
              const candidate = path.resolve(path.dirname(executable), target);
              if (
                yield* fileSystem.stat(candidate).pipe(
                  Effect.map((s) => s.type === "File"),
                  Effect.catch(missingFile(false)),
                )
              )
                fallback = candidate;
            }
          }
        }
        localTools.push(
          node && (exists || fallback)
            ? {
                kind,
                executable,
                launchPath: node,
                launchArgs: [exists ? entry : fallback!, "--acp"],
              }
            : { kind, executable },
        );
      } else {
        localTools.push({ kind, executable, launchPath: executable });
      }
      break;
    }
  }
  if (isWindows && !localTools.some((tool) => tool.kind === "claude-desktop")) {
    const runner = yield* ProcessRunner.ProcessRunner;
    const cacheKey = [homeDir, local, hostEnvironment.SystemRoot].join("\0");
    let cache = msixProbes.get(runner);
    if (cache === undefined) {
      cache = new Map();
      msixProbes.set(runner, cache);
    }
    const now = yield* Clock.currentTimeMillis;
    const cached = cache.get(cacheKey);
    if (cached !== undefined && cached.expiresAt > now) {
      if (cached.executable !== null) {
        localTools.push({ kind: "claude-desktop", executable: cached.executable });
      }
    } else {
      const result = yield* runner
        .run({
          command: path.join(
            hostEnvironment.SystemRoot ?? "C:\\Windows",
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
          ),
          args: [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            [
              "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
              "$pkg = Get-AppxPackage -Name Claude -ErrorAction Stop | Where-Object PackageFamilyName -eq 'Claude_pzs8sxrjxfjjc' | Select-Object -First 1",
              "if ($pkg) { $app = ($pkg | Get-AppxPackageManifest).Package.Applications.Application | Where-Object Id -eq 'Claude' | Select-Object -First 1; if ($app.Executable) { Join-Path $pkg.InstallLocation $app.Executable } }",
            ].join("; "),
          ],
          timeout: "5 seconds",
          maxOutputBytes: 8192,
        })
        .pipe(Effect.option);
      const output =
        Option.isSome(result) && result.value.code === 0 ? result.value.stdout.trim() : "";
      const executable = path.isAbsolute(output) ? output : null;
      cache.set(cacheKey, {
        executable,
        expiresAt: (yield* Clock.currentTimeMillis) + MSIX_PROBE_TTL_MS,
      });
      if (executable !== null) localTools.push({ kind: "claude-desktop", executable });
    }
  }
  return { candidates: [], localTools, scannedAt: DateTime.formatIso(yield* DateTime.now) };
});
