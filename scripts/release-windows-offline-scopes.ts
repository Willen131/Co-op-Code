// Exact repository paths. A new test in any of these directories enters the gate by default.
export const excludedScopes = [
  {
    reason: "GNOME Shell extension, KWin script, and Linux compositor/portal capture fixtures",
    files: [
      "apps/desktop/gnome-extension/captureFeedback.test.js",
      "apps/desktop/gnome-extension/captureService.test.js",
      "apps/desktop/gnome-extension/feedbackGeometry.test.js",
      "native/kde-snap-shot/src/activate.test.ts",
      "native/kde-snap-shot/src/feedbackGeometry.test.ts",
      "apps/desktop/src/snapShot/GnomeCaptureSetup.test.ts",
      "apps/desktop/src/snapShot/HyprlandSnapShot.test.ts",
      "apps/desktop/src/snapShot/KdeSnapShot.test.ts",
      "apps/desktop/src/snapShot/LinuxSnapShot.test.ts",
      "apps/desktop/src/snapShot/NiriSnapShot.test.ts",
      "apps/desktop/src/snapShot/PortalCaptureShortcut.test.ts",
      "apps/desktop/src/snapShot/CaptureShortcutConfig.test.ts",
      "apps/desktop/src/snapShot/captureConfigEdit.test.ts",
      "apps/web/src/components/settings/CaptureShortcutConfig.browser.test.tsx",
    ],
  },
  {
    reason: "Linux XDG portal color scheme and Electron Linux keyring selection",
    files: [
      "apps/desktop/src/electron/LinuxColorScheme.test.ts",
      "apps/desktop/src/linuxSecretStorage.test.ts",
    ],
  },
  {
    reason: "Linux ELF/glibc compatibility and POSIX mode bits in the Linux pack hook",
    files: [
      "scripts/lib/linux-arm64-sea.test.ts",
      "scripts/linux-after-pack.test.ts",
      "scripts/linux-glibc.test.ts",
    ],
  },
  {
    reason: "systemd-run, user slices and cgroups (process/agentScope.ts selects Linux only)",
    files: [
      "apps/server/src/process/agentScope.test.ts",
      "apps/server/src/cloud/serviceProtection.test.ts",
    ],
  },
  {
    reason:
      "macOS System Settings helpers and the Darwin-only Safari import source in BrowserImport/Sources.ts",
    files: [
      "apps/desktop/src/permissions/MacPermissionHelper.test.ts",
      "apps/desktop/src/permissions/MacSettingsWindow.test.ts",
      "apps/desktop/src/preview/BrowserImport/SafariCookies.test.ts",
      "apps/desktop/src/preview/BrowserImport/SafariPermission.test.ts",
    ],
  },
  {
    reason:
      "Linked-machine forwarding, peer MCP sessions and remote child events (serverSettings.ts forces linkedEnvironmentsEnabled off)",
    files: [
      "apps/server/src/peer/PeerForwarding.test.ts",
      "apps/server/src/peer/PeerMcpClient.test.ts",
      "apps/server/src/orchestration-v2/RemoteDelegatedTask.test.ts",
    ],
  },
  {
    reason:
      "Hosted-site pairing URLs and parsing (hostedPairing.ts disables the hosted app and always returns null for hosted requests)",
    files: ["apps/web/src/hostedPairing.test.ts"],
  },
];

interface CaseScope {
  file: string;
  reason: string;
  names: string[];
  optional?: string[];
}

const inSuite = (suite: string, names: string[]) => names.map((name) => `${suite} > ${name}`);

export const caseScopes: CaseScope[] = [
  {
    file: "apps/desktop/scripts/electron-launcher.test.mjs",
    reason: "The macOS development launcher restores POSIX execute bits with chmod(0755).",
    names: [
      "electron development launcher > restores execute permissions on an unchanged launcher",
    ],
  },
  {
    file: "packages/ssh/src/tunnel.test.ts",
    reason:
      "The live SSH fixtures invoke sh, setsid or launcherTestHarness.runLauncher (/bin/sh). The pairing case issues a credential on the remote host.",
    names: [
      ...inSuite("ssh tunnel scripts", [
        "distinguishes an incompatible remote Node from a missing executable",
        "reports only the failed launch's own output, not an earlier launch's log",
        "only downloads a release archive the host can run: Darwin x86_64",
        "only downloads a release archive the host can run: Darwin arm64",
        "reuses a host coop-code only at exactly the requested version: installed 1.2.3-preview.20260911.4, status 0",
        "reuses a host coop-code only at exactly the requested version: installed 1.2.3-preview.20260911.4, status 1",
        "reuses a host coop-code only at exactly the requested version: installed 9.9.9, status 0",
        "names missing gzip after verifying with sha256sum",
        "names missing tar before downloading the release archive",
        "loads login settings without changing the POSIX bootstrap or its state key",
        "accepts pretty-printed pairing JSON after remote shell startup noise",
        "concurrent launches on one remote home record the server that owns it",
      ]),
      ...inSuite("stale managed pid file", [
        "launches a fresh server when the managed pid file names a thread of an unrelated process",
        "launches a fresh server when the managed pid file names an unrelated process",
        "an update replaces the managed server after its connection is renamed",
        "disconnecting does not signal a thread of an unrelated process named by the managed pid file",
        "disconnecting does not signal an unrelated process named by the managed pid file",
      ]),
      ...inSuite("archive launch script", [
        "a reconnect from an older client keeps a newer managed server running",
        "launches through a ~/.coop-code symlink whose target is missing",
        "a newer client still replaces an older managed server",
      ]),
      ...inSuite("SSH launch during desktop update", [
        "archive launcher reuses the replacement without host Node",
        "reuses recorded managed server without runtime metadata or an update wait",
        "reuses recorded external server without runtime metadata or an update wait",
        "preserves malformed markers without waiting",
        "preserves future markers without waiting",
        "preserves expired markers without waiting",
        "bounds the wait when the host clock jumps back",
        "refreshes runtime after readiness removes the marker between polls",
        "reuses a runtime published before the first marker read",
        "waits across the eight-second installer gap and reuses the replacement server",
        "keeps waiting while a stale runtime record points at a dead port",
        "starts a server when the marker expires without a replacement becoming ready",
        "waits for a boot service between two servers (archive: false)",
        "waits for a boot service between two servers (archive: true)",
        "fails without starting a second server when the home's owner never answers",
        "starts immediately without a marker",
      ]),
    ],
    optional: ["ssh tunnel scripts > names missing gzip after verifying with shasum"],
  },
  {
    file: "apps/desktop/src/app/DesktopCliShim.test.ts",
    reason: "Runs the POSIX launcher, including its AppImage mount and extraction scripts.",
    names: [
      ...inSuite("renderCliShim", [
        "keeps the AppImage mounted until the server exits after SIGTERM to the process group",
        "keeps the AppImage mounted until the server exits after SIGHUP to the process group",
        "extracts the AppImage where it cannot be mounted",
        "tells the CLI it runs from the mounted AppImage",
        "keeps the install's Co-op Code home under sudo, unless one is set",
        "runs an installed app's server directly",
      ]),
    ],
  },
  {
    file: "apps/desktop/src/app/DesktopApp.test.ts",
    reason: "Updates an AppImage launcher in the Linux application installation.",
    names: [
      "points a stale coop launcher at the updated AppImage and accepts coop <dir> with Local environment off",
    ],
  },
  {
    file: "apps/desktop/src/app/DesktopPreReadyPlatform.test.ts",
    reason: "Creates or replaces the Linux portal desktop entry pointing at the current AppImage.",
    names: [
      ...inSuite("DesktopPreReadyPlatform", [
        "prepares a missing Linux desktop entry before startup yields",
        "prepares a stale Linux desktop entry before startup yields",
      ]),
    ],
  },
  {
    file: "apps/desktop/src/shell/DesktopShellEnvironment.test.ts",
    reason: "Verifies PATH cleanup for Linux AppImage mount paths.",
    names: [
      ...inSuite("DesktopShellEnvironment", [
        'keeps AppImage mounts out of cached and discovered PATH: {"platform":"linux","runtime":{"APPDIR":"/opt/coop.AppDir/"},"scrub":true}',
        'keeps AppImage mounts out of cached and discovered PATH: {"platform":"linux","runtime":{"APPIMAGE":"/opt/Coop.AppImage"},"scrub":true}',
        'does not wait for discovery when the cache is missing: {"platform":"linux","env":{"APPDIR":"/tmp/.mount_Coop-Codnew123","PATH":":/tmp/.mount_Coop-Codold123/bin::/usr/bin:"},"expectedPath":"::/usr/bin:"}',
        'does not wait for discovery when the cache is missing: {"platform":"linux","env":{"APPDIR":"/tmp/.mount_Coop-Codnew123","PATH":"/tmp/.mount_Coop-Codnew123/bin"}}',
      ]),
    ],
  },
  {
    file: "apps/server/src/terminal/Manager.test.ts",
    reason: "Opens a terminal with a Linux AppImage runtime and strips its mount environment.",
    names: [...inSuite("TerminalManager", ["strips AppImage runtime env from terminal sessions"])],
  },
  {
    file: "scripts/lib/server-compile-cache.test.ts",
    reason: "Reclaims writable cache directories for vanished AppImage mounts.",
    names: ["reclaims only AppImage cache directories linked to gone mounts"],
  },
  {
    file: "scripts/build-desktop-artifact.test.ts",
    reason: "Names the Linux AppImage packaging target.",
    names: [
      ...inSuite("build-desktop-artifact", [
        "names updatable AppImages without a version and apart per channel",
      ]),
    ],
  },
  {
    file: "apps/server/src/cloud/bootService.test.ts",
    reason:
      "Tests the systemd unit or installs through the Linux user manager (makeHarness defaults to linux).",
    names: [
      "protects the server unit from agents under CPU and memory pressure",
      "reads the launcher back out of a unit",
      "renders a loadable unit, or refuses, for a Co-op Code home with a double quote",
      "renders a loadable unit, or refuses, for a Co-op Code home with a single quote",
      "renders a loadable unit, or refuses, for a Co-op Code home with a backslash",
      "renders a loadable unit, or refuses, for a Co-op Code home with a newline",
      ...inSuite("boot service install", [
        "fails before installing files or validating a runtime when lingering needs an administrator",
        "detects a partial install and preserves the running service when repair lacks permission",
        "enables lingering before installing and repairs stopped or disabled services",
        "enables lingering to bring up an unreachable user manager when logind has lingering disabled",
        "enables lingering to bring up an unreachable user manager when logind does not know the user",
        "does not reach a running root user manager under sudo",
        "does not enable lingering for root under sudo",
        "installs into the unit directory of the user manager that lingering starts",
        "waits a bounded time for the user manager lingering starts when it starts after three probes",
        "waits a bounded time for the user manager lingering starts when it never starts",
        "points systemd user commands at the user's runtime directory when none is set",
        "reports failed prerequisite probes without installing: systemctl --user show-environment",
        "reports failed prerequisite probes without installing: loginctl show-user 501 --property=Linge…",
        "preserves the custom install bin directory in the installed service on linux",
        "installs, discovers, restarts, and uninstalls with $XDG_CONFIG_HOME unset",
        "installs, discovers, restarts, and uninstalls with $XDG_CONFIG_HOME empty",
        "installs, discovers, restarts, and uninstalls with $XDG_CONFIG_HOME relative",
        "installs, discovers, restarts, and uninstalls with $XDG_CONFIG_HOME relocated",
        "installs, discovers, restarts, and uninstalls with $XDG_CONFIG_HOME shell-only",
        "installs, discovers, restarts, and uninstalls with $XDG_CONFIG_HOME manager-only",
        "installs, discovers, restarts, and uninstalls with $XDG_CONFIG_HOME manager-unavailable",
        "reports the installed version across launcher protocols on linux",
        "reports an unknown version for invalid service state",
        "preserves a newer version that finishes updating during stop on linux",
        "allows an explicit downgrade",
        "repairs versions with equal SemVer precedence without an override",
        "install with start=false rewrites files, preserves service.env, and marks a restart pending on linux",
        "serializes a local install with another process reconciling an older unit snapshot",
        "install with start=false keeps the marker when a later write fails",
        "install with start=false refuses while a remote update is pending",
        "pauses only this home's running service for maintenance, even when it fails",
        "restart and install leave a service that serves another Co-op Code home alone",
        "hands the whole install to systemd without changing the running service",
        "queues an in-service restart without stopping the caller, even on handoff failure",
        "starts a service whose systemd start limit tripped after repairing it",
        "restarts an installed service when repair fails",
        "restarts without overwriting a pending remote update",
      ]),
    ],
  },
  {
    file: "apps/server/src/serviceLauncher.test.ts",
    reason: "Rewrites a systemd unit and exercises its user manager reload.",
    names: [
      ...inSuite("service state persistence", [
        "repoints the systemd unit the manager loads when environment.d moves XDG_CONFIG_HOME",
        "commits and repoints systemd after a protocol-3 local upgrade only after the trial reports prepared",
        "keeps a durable commit through unit failure and retries a failed reload on restart",
      ]),
    ],
  },
  {
    file: "apps/server/src/process/externalLauncher.test.ts",
    reason: "Obtains the Linux desktop display from the systemd user manager.",
    names: [
      "a Linux editor launch without a display takes the desktop session's display from the systemd user manager",
    ],
  },
  {
    file: "apps/server/src/device/sshDeviceScript.test.ts",
    reason: "Runs the remote Android SDK probe, Java lookup or argument round trip through sh.",
    names: [
      "does not offer Android when the SDK adb cannot run",
      "does not offer Android when SDK tools are directories",
      "uses the SDK the probe accepted for later SSH commands",
      "finds Android Studio Java for a non-interactive SSH session",
      "preserves shell metacharacters and newlines in remote arguments",
    ],
  },
  {
    file: "apps/server/src/device/DeviceActions.test.ts",
    reason:
      "Executes the Android intent arguments in /bin/sh. The Windows test body returns before its assertion.",
    names: [
      ...inSuite("runDeviceAction", [
        "opens the complete Android URL https://example.com/callback?code=1&state=2",
        "opens the complete Android URL https://example.com/it's?a=1&b=2",
        "opens the complete Android URL https://example.com/a b?key=value",
        "opens the complete Android URL https://example.com/plain",
      ]),
    ],
  },
  {
    file: "apps/server/src/provider/providerMaintenanceRunner.test.ts",
    reason: "Launches /bin/sh to inspect the updater's stdin.",
    names: [
      ...inSuite("providerMaintenanceRunner", [
        "runs the updater with no stdin, so a command that reads it cannot wait forever",
      ]),
    ],
  },
  {
    file: "apps/server/src/provider/CodexInstallation.test.ts",
    reason:
      "makeHarness({ local }) installs a #!/bin/sh probe. Native launcher fixtures also exec that script.",
    names: [
      "reuses installed Codex 0.156.0 without downloading or taking ownership of it",
      "reuses installed Codex 0.156.1 without downloading or taking ownership of it",
      "reuses installed Codex 0.156.2 without downloading or taking ownership of it",
      "reuses installed Codex 0.157.0 without downloading or taking ownership of it",
      'downloads the pinned release when the local CLI is unsupported or broken: {"version":"0.128.9"}',
      'downloads the pinned release when the local CLI is unsupported or broken: {"version":"0.145.0"}',
      'downloads the pinned release when the local CLI is unsupported or broken: {"version":"0.155.1"}',
      'downloads the pinned release when the local CLI is unsupported or broken: {"version":"0.155.9"}',
      'downloads the pinned release when the local CLI is unsupported or broken: {"version":"0.156.1-alpha.1"}',
      'downloads the pinned release when the local CLI is unsupported or broken: {"version":"unknown"}',
      'downloads the pinned release when the local CLI is unsupported or broken: {"version":"0.156.1","appServerFails":true}',
      'downloads the pinned release when the local CLI is unsupported or broken: {"version":"0.156.1","versionFails":true}',
      "rechecks compatibility after the local executable is replaced",
      "rechecks a cached local executable when the shared manifest policy changes",
      "uses bundled Codex compatibility when the remote manifest omits its policy",
      "preserves the invoked name of script volta-shim launcher symlinks",
      "preserves the invoked name of native volta-shim launcher symlinks",
      "preserves the invoked name of native mise launcher symlinks",
      "preserves the invoked name of native aqua-proxy launcher symlinks",
    ],
  },
  {
    file: "apps/server/src/peer/RemoteDelegation.test.ts",
    reason:
      "Launches or observes delegated work through a successfully established peer link (linkTo).",
    names: [
      "a task delegated to the box wakes the laptop's parent when it ends there",
      "preserves remote observation guards with no active parent run",
      "preserves remote observation guards with a newer run owned by another provider",
      "a task named only by environment inherits the parent's model, within the link",
      "a task naming another driver there never runs its model on the parent's instance",
      "follows an open task again after the laptop restarts",
      "fails the task when the box revokes the link, and cancel interrupts it there",
      "a task's result is its own run's whole last reply, not a later run's",
      "a task whose thread there waits on its own task ends with the answer after it",
      "the same key from another provider session is another task",
      "reports the failed remote run's error instead of its earlier reply (undefined)",
      "reports the failed remote run's error instead of its earlier reply (Working before the provider failed.)",
      "ignores later-run errors and reads the failed run's full error (ownError=false)",
      "ignores later-run errors and reads the failed run's full error (ownError=true)",
      "reads a failed task through full activity pages (tail-error)",
      "reads a failed task through full activity pages (middle-error)",
      "reads a failed task through full activity pages (reply-fallback)",
      "reads a failed task through full activity pages (cancel-refill)",
      "reads a successful task with an aligned tail probe (terminal)",
      "reads a successful task with an aligned tail probe (long)",
      "reads a successful task with an aligned tail probe (later-run)",
      "reads a successful task with an aligned tail probe (sparse)",
      "reads a successful task with an aligned tail probe (growing)",
      "reads a successful task with an aligned tail probe (shrinking)",
      "reads a successful task with an aligned tail probe (cancel)",
      "reads a successful task with an aligned tail probe (no-run)",
      "reads a successful task with an aligned tail probe (cancelled)",
      "reads a successful task with an aligned tail probe (interrupted)",
      "keeps a successful remote reply despite an error item in the run's activity",
      "fails the task when its thread there is gone, or the link here is",
      "cancel ends the task here even when the link is gone",
      "a parent stopped while the task's result is read still stops its thread there",
      "stopping the parent stops its task there",
      "a follower that keeps hitting defects fails the task and wakes the parent",
      "defects separated by a still-running wait do not add up to giving up",
      "defects separated by a failed attempt do not add up to giving up",
      "a follower that keeps hitting defects leaves a stop it owes owed",
      "stopping the parent stops follow-up work on a task there that has its result",
      "a follow-up there ends with its own reply, not one queued behind it (sent)",
      "a follow-up there ends with its own reply, not one queued behind it (recorded out of order)",
      "a follow-up there ends with its own reply when the follow-up run is restarted",
      "a follow-up there ends with its own reply when the queued run is restarted",
      "a follow-up sent after the parent's own run ended is still a task",
      "a delayed Stop acknowledgement leaves a newer Stop owed",
      "a Stop on a task that has its result reaches there after a restart",
      "a parent stopped while the box is unreachable still stops its task there",
      "a task cancelled while the box is unreachable is stopped there after a restart",
      "a task whose thread there has no run ends with its last reply",
    ],
  },
  {
    file: "apps/server/src/peer/PeerLinks.test.ts",
    reason: "Creates a remote pairing or resolves and probes an enabled link.",
    names: [
      "links with a pairing code, and the peer holds its agents to the limits they carry",
      "two links racing to one peer leave the stored access matching the token",
      "lists a peer as reachable at another address while its first one sleeps",
      "resolves a link at its answering address without waiting out a sleeping first",
      "cancelling a descriptor probe aborts its request and leaves later resolves fresh",
      "one dropped descriptor request does not list a live peer as unreachable",
      "a linked peer that is renamed shows its new name",
      "lists a peer asleep at every address as unreachable within one probe budget",
      "tells the agent to link again once the peer revokes the link or it expires",
      "linking a picked machine skips an address that answers as another, and never signs in there",
      "linking a picked machine that answers nowhere names it and links nothing",
      "linking an address with nothing listening says so, unlike one that is not Co-op Code",
      "names an untrusted certificate instead of calling the peer something else",
      "each machine's Linked environments beta gates links, and a link waits while it is off",
      "a link whose row cannot be stored keeps none of its token",
      "never follows a peer's redirect with the pairing code",
      "refuses to link itself, plain http off this machine and the tailnet, or a peer that cannot hold a linked agent to its limits",
    ],
  },
  {
    file: "apps/server/src/peer/PeerLinkRequests.test.ts",
    reason:
      "Creates an enabled remote-link request card, approves it or reuses a successful pairing.",
    names: [
      "the agent asks without waiting, and the user links the box after its turn ended",
      "a retry of a pending request returns pending and shows no second card",
      "a new MCP credential reusing a clientRequestId gets a card of its own",
      "a card shows up only while its run is going, and takes an answer after",
      "a steer that restarts the turn leaves its open card answerable",
      "a slow machine holds up only its own card's answer",
      "an agent that names no machine leaves the pick to the user, who links one by its addresses",
      "naming a machine that is already linked returns the link at once, with no card",
      "a retry naming a machine linked meanwhile closes the card it left as linked",
      "a link that expired goes through the card, so the user can link it again",
      "a link made before links were fenced goes through the card, as an expired one",
      "a card for a machine named by id keeps it, and the user may keep a link it already has",
      "a link ends older cards that asked for the same machine by hint, id or address",
      "a link leaves open the cards that asked for something else, or asked later",
      "an older card answered while a newer one links the same machine keeps its own link",
    ],
  },
  {
    file: "apps/server/src/cli/environment.test.ts",
    reason: "Batch linking requires peer pairing credentials and enabled linked environments.",
    names: ["links a file of environments, reports each line, and fails when one did not link"],
  },
  {
    file: "apps/server/src/cli/pair.test.ts",
    reason:
      "Remote pairing must be enabled to configure Tailscale Serve or issue a non-loopback URL.",
    names: [
      ...inSuite("coop-code pair", [
        "publishes an IPv6-only server through Tailscale Serve when pairing",
        "leaves another app's Serve route alone when the host cannot reach its MagicDNS URL",
        "explains a tailnet without HTTPS serve instead of running tailscale serve",
        "names the bind address when Tailscale refuses it as a Serve target",
        "explains the operator fix when Tailscale denies the Serve config",
      ]),
      ...inSuite("auth pairing create --base-url", [
        "prints a pair URL for http://192.168.1.5:3773",
        "prints a pair URL for https://example.com",
      ]),
    ],
  },
  {
    file: "apps/server/src/cli/update.test.ts",
    reason:
      "The offline CLI has no hosted release discovery or post-update version pruning. Local launcher repointing is checked separately.",
    names: [
      "authenticates each release page until the requested channel is found",
      "coop-code update launcher > keeps the runtime a repointed launcher off PATH points at with no launcher records",
      "coop-code update launcher > keeps the runtime a repointed launcher off PATH points at with an empty launcher record",
      "coop-code update launcher > keeps the runtime a repointed launcher off PATH points at with whole launcher records",
      "coop-code update launcher > keeps the runtime a repointed launcher off PATH points at with Windows launcher records",
      "coop-code update launcher > keeps the runtime a repointed launcher off PATH points at with an unterminated launcher record",
      "coop-code update launcher > keeps the runtime a repointed launcher off PATH points at with a record cut short after the read",
    ],
  },
  {
    file: "apps/server/src/policy/managedLimits.test.ts",
    reason: "allowsAuthPolicy refuses remote-reachable even when the policy lists remote clients.",
    names: ["allows the clients the policy lists"],
  },
  {
    file: "apps/server/src/serverLogger.test.ts",
    reason:
      "ServerLogger.layer installs consolePretty and tracerLogger without an HTTP OTLP exporter.",
    names: inSuite("ServerLoggerLive", [
      "exports the operator's service instance id instead of a generated one",
      "exports a resource that names whether the desktop app launched the server",
      "exports logged request failures without their connection tickets",
      "startup pairing URL > prints the full URL but keeps its token out of exported log records",
    ]),
  },
  {
    file: "apps/server/src/storageCleanup.test.ts",
    reason:
      "Git for Windows 2.53.0 cannot resolve HEAD when git-annex replaces a linked worktree's .git file with a symlink to its administrative directory.",
    names: [
      "orphan worktree reports > reports a linked orphan's size without removing its files (annexed)",
      "storage cleanup reports and local file policies > removes a worktree whose .git file git-annex replaced with a symlink",
    ],
  },
  {
    file: "apps/web/src/components/desktop/DesktopWebLinkCoordinator.browser.test.tsx",
    reason:
      "Requires remote pairing with vps.example.com or opening the standalone /pull-requests route, which redirects to /.",
    names: [
      "adds the backend from a pairing link after the user confirms its host",
      "skips a repeat of a pairing link that already paired",
      "pairs with Local environment disabled, where there is no primary environment to wait for",
      "holds a launch PR link until project discovery settles, then opens the PR view",
      "holds a launch PR link with Local environment disabled until discovery settles",
    ],
  },
  {
    file: "apps/web/src/components/pullRequest/pullRequestsRouteSearch.test.ts",
    reason: "The standalone /pull-requests route redirects to / before consuming search filters.",
    names: inSuite("pull requests route search", [
      "drops a q the URL parser turned into a number",
      "drops an author or labels the URL parser turned into a number",
    ]),
  },
  {
    file: "apps/server/src/auth/EnvironmentAuthAdmin.test.ts",
    reason:
      "Creates a client pairing link; EnvironmentAuth checks allowsRemoteClients for this purpose.",
    names: [
      ...inSuite("EnvironmentAuth administrative operations", [
        "creates, lists, and revokes client pairing links",
      ]),
    ],
  },
  {
    file: "packages/client-runtime/src/connection/errors.test.ts",
    reason: "The disabled managed relay client cannot receive a relay timeout or tunnel refusal.",
    names: inSuite("mapManagedRelayError", [
      "keeps a timeout reported by the relay distinct from a local network failure",
      "retries a tunnel that is still being set up, and blocks other refusals",
    ]),
  },
  {
    file: "packages/client-runtime/src/connection/onboarding.test.ts",
    reason:
      "Completes a remote pairing exchange and persists, re-enables or updates the destination.",
    names: [
      ...inSuite("connection onboarding", [
        "prepares a persisted bearer registration from pairing details",
        "turns a switched-off environment back on when it is paired again",
        "adds a new address as a route when pairing targets that environment",
        "re-pairs an outdated self-updatable environment so its connection can be rechecked",
        "pairs with a host that renews, with a device key as DPoP: true",
        "pairs with a host that renews, without a device key as DPoP: false",
        "pairs with an older host, with a device key as DPoP: false",
      ]),
    ],
  },
  {
    file: "packages/client-runtime/src/connection/resolver.test.ts",
    reason:
      "ConnectionResolver refuses a non-primary environment before SSH routing and token exchange.",
    names: inSuite("ConnectionResolver", [
      "offers the saved SSH token on each connect and saves the one it gets back",
      "handles unchanged SSH routing consent before saving or authorizing",
      "handles changed SSH routing consent before saving or authorizing",
      "handles revocation-failed SSH routing consent before saving or authorizing",
    ]),
  },
  {
    file: "packages/client-runtime/src/connection/supervisor.test.ts",
    reason: "Refreshing this authorization requires an active managed relay session.",
    names: [
      "EnvironmentSupervisor > refreshes HTTP authorization without replacing the active relay session",
    ],
  },
  {
    file: "packages/provider-opencode/src/server/driver.test.ts",
    reason:
      "The offline OpenCode driver has no hosted Go quota probe, and OpenCode2Client.usageLimits returns undefined for external workspaces.",
    names: inSuite("OpenCodeDriver runtime selection", [
      "reads external workspace usage without local credentials, HTTP 200, unsupported",
      "reads external workspace usage without local credentials, HTTP 404, unsupported",
      "reads external workspace usage without local credentials, HTTP 503, probeFailed",
      "reads external workspace usage without local credentials, HTTP 200, undefined",
      "Go usage recovery recovers without restarting a ready catalog",
      "Go usage recovery skips without demand without restarting a ready catalog",
      "Go usage recovery respects a disabled interval without restarting a ready catalog",
      "Go usage recovery skips unsupported usage without restarting a ready catalog",
      "reads Go usage from a stored key when the local server has no Console workspace",
    ]),
  },
  {
    file: "packages/shared/src/remote.test.ts",
    reason: "Decodes the hosted pairing flow disabled by hostedPairing.readHostedPairingRequest.",
    names: [...inSuite("remote", ["derives backend urls from hosted app pairing links"])],
  },
  {
    file: "apps/server/src/cloud/pinnedRuntime.test.ts",
    reason:
      "Only the removed self-update flow prunes old versions. Local staging cleanup and real launcher symlinks remain covered.",
    names: inSuite("prunePinnedRuntimes", [
      "removes only completed runtimes nothing references",
      "removes a runtime only its own entry names when its directory is on PATH",
      "removes a runtime only its own entry names when an earlier prune recorded its entry as …",
      "removes a runtime only its own entry names when its real directory in a symlinked home …",
      "keeps a runtime a launcher inside the versions directory names",
      "keeps a runtime a PATH directory linked to its version … names",
      "keeps a runtime a PATH directory in the versions direct… names",
      "matches a Windows shim whatever its casing",
    ]),
  },
  {
    file: "apps/server/src/provider/ProviderRegistry.test.ts",
    reason:
      "Health snapshots omit quota. Codex reads subscription limits only on explicit request.",
    names: [
      "ProviderRegistry > checkCodexProviderStatus > reports unavailable quota in the health snapshot when app-server requires OpenAI auth",
    ],
  },
  {
    file: "packages/client-runtime/src/sourceControlClients.test.ts",
    reason:
      "The offline GitHub definition omits appSignIn and the server disables GitHub App sign-in.",
    names: [
      "appSignInTargetForRemote > names the repository a GitHub remote points at, in the remote's casing",
    ],
  },
];
