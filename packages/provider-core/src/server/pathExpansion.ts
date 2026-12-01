// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

// Spawned processes lack shell expansion and would treat literal ~/ paths as relative.
export function expandHomePath(value: string, home: string): string {
  if (!value) return value;
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return NodePath.join(home, value.slice(2));
  }
  return value;
}

const HOME_PATH_VARIABLES = new Set(["CODEX_HOME", "CLAUDE_CONFIG_DIR", "GROK_HOME"]);

export function expandHomeVariable(name: string, value: string, home: string): string {
  return HOME_PATH_VARIABLES.has(name) ? expandHomePath(value, home) : value;
}

// Expands only directory variables. Paths selected here never fall back to the current project.
export function resolveLocalUsageDirectory(
  value: string,
  input: {
    readonly home: string;
    readonly environment: NodeJS.ProcessEnv;
    readonly windows: boolean;
  },
): string | undefined {
  const paths = input.windows ? NodePath.win32 : NodePath.posix;
  const allowedNames = [
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
  ];
  const variables = new Map(allowedNames.map((name) => [name, input.environment[name]]));
  if (!variables.get("HOME")) variables.set("HOME", input.home);
  if (!variables.get("USERPROFILE")) variables.set("USERPROFILE", input.home);

  const raw = value.trim();
  if (raw.includes("\0")) return undefined;
  const match = /^(?:%([A-Za-z_]+)%|\$\{([A-Za-z_]+)\}|\$([A-Za-z_]+))(?=$|[\\/])/.exec(raw);
  let expanded = raw;
  if (match) {
    const name = (match[1] ?? match[2] ?? match[3])?.toUpperCase();
    const base = name ? variables.get(name)?.trim() : undefined;
    if (!base) return undefined;
    expanded = paths.join(base, raw.slice(match[0].length));
  } else if (raw === "~" || raw.startsWith("~/") || (input.windows && raw.startsWith("~\\"))) {
    expanded = paths.join(input.home, raw.slice(1));
  }

  if (!paths.isAbsolute(expanded)) return undefined;
  const absolute = paths.normalize(expanded);
  if (
    input.windows &&
    !/^(?:[a-z]:\\|\\\\(?:wsl\.localhost|wsl\$)\\[^\\]+(?:\\|$))/iu.test(absolute)
  )
    return undefined;
  return absolute;
}

export function localUsageHomes(input: {
  readonly tool: "codex" | "claude" | "muse";
  readonly explicit: string | undefined;
  readonly home: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly windows: boolean;
}): readonly string[] {
  if (input.explicit?.trim()) {
    const home = resolveLocalUsageDirectory(input.explicit, input);
    return home ? [home] : [];
  }
  const configHomes = input.windows ? ["%APPDATA%", "%LOCALAPPDATA%"] : ["$XDG_CONFIG_HOME"];
  const candidates =
    input.tool === "muse"
      ? [
          "$XDG_DATA_HOME/muse",
          "~/.local/share/muse",
          "~/.muse",
          ...configHomes.map((root) => root + "/muse"),
        ]
      : ["~/." + input.tool, ...configHomes.map((root) => root + "/" + input.tool)];
  return [
    ...new Set(
      candidates.flatMap((path) => {
        const directory = resolveLocalUsageDirectory(path, input);
        return directory ? [directory] : [];
      }),
    ),
  ];
}
