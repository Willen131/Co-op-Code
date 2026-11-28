import * as Option from "effect/Option";

export type JoinPath = (first: string, ...segments: string[]) => string;

function normalizeConfiguredBaseDir(coopHome: Option.Option<string>): Option.Option<string> {
  if (Option.isNone(coopHome)) {
    return Option.none();
  }
  const trimmed = coopHome.value.trim();
  return trimmed.length > 0 ? Option.some(trimmed) : Option.none();
}

export function resolveDesktopBaseDir(input: {
  readonly homeDirectory: string;
  readonly windowsLocalAppData?: string | undefined;
  readonly joinPath: JoinPath;
  readonly coopHome: Option.Option<string>;
}): string {
  return Option.getOrElse(normalizeConfiguredBaseDir(input.coopHome), () =>
    input.windowsLocalAppData
      ? input.joinPath(input.windowsLocalAppData, "CoopCodeOffline")
      : input.joinPath(input.homeDirectory, ".coop-code"),
  );
}

export function resolveDesktopStateDir(input: {
  readonly baseDir: string;
  readonly isDevelopment: boolean;
  readonly joinPath: JoinPath;
  readonly coopHome: Option.Option<string>;
}): string {
  const useDevSubdir =
    input.isDevelopment && Option.isNone(normalizeConfiguredBaseDir(input.coopHome));
  return input.joinPath(input.baseDir, useDevSubdir ? "dev" : "userdata");
}
