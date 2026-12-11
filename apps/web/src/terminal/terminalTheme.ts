import { type GhosttyColor, type GhosttyTheme } from "./ghostty/core";

function parseTerminalColor(value: string, fallback: GhosttyColor): GhosttyColor {
  if (typeof document === "undefined") return fallback;

  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return fallback;

  context.clearRect(0, 0, 1, 1);
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
  if (alpha === 0) return fallback;

  return {
    r: red ?? fallback.r,
    g: green ?? fallback.g,
    b: blue ?? fallback.b,
  };
}

function hexToGhosttyColor(hex: string): GhosttyColor {
  const value = Number.parseInt(hex.slice(1), 16);
  return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255 };
}

const TERMINAL_PALETTES = {
  light: [
    "#18181b",
    "#c92a2a",
    "#15803d",
    "#8f6d00",
    "#1d5fa7",
    "#a61e8c",
    "#0b7a8c",
    "#52525b",
    "#71717a",
    "#dc2626",
    "#16a34a",
    "#a16207",
    "#2563eb",
    "#c026d3",
    "#0891b2",
    "#787770",
  ].map(hexToGhosttyColor),
  dark: [
    "#232320",
    "#e05252",
    "#22c55e",
    "#eab308",
    "#5b9cf6",
    "#d670d6",
    "#22b8cf",
    "#e5e5e0",
    "#787770",
    "#f87171",
    "#4ade80",
    "#facc15",
    "#7cb3ff",
    "#e599f7",
    "#4dd4e8",
    "#f4f3f0",
  ].map(hexToGhosttyColor),
};

function normalizeComputedColor(value: string | null | undefined, fallback: string): string {
  const normalizedValue = value?.trim().toLowerCase();
  if (
    !normalizedValue ||
    normalizedValue === "transparent" ||
    normalizedValue === "rgba(0, 0, 0, 0)" ||
    normalizedValue === "rgba(0 0 0 / 0)"
  ) {
    return fallback;
  }
  return value ?? fallback;
}

function readThemeColor(styles: CSSStyleDeclaration, variable: string, fallback: string): string {
  return normalizeComputedColor(styles.getPropertyValue(variable), fallback);
}

export function terminalThemeFromApp(mountElement?: HTMLElement | null): GhosttyTheme {
  const drawerSurface =
    mountElement?.closest("[data-thread-terminal-drawer]") ??
    document.querySelector("[data-thread-terminal-drawer]") ??
    document.body;
  const drawerStyles = getComputedStyle(drawerSurface);
  const themeStyles = mountElement ? getComputedStyle(mountElement) : drawerStyles;
  const colorScheme = themeStyles.colorScheme;
  const isDark =
    colorScheme === "dark"
      ? true
      : colorScheme === "light"
        ? false
        : document.documentElement.classList.contains("dark");
  const fallbackBackground = isDark ? "#171715" : "#f7f6f3";
  const fallbackForeground = isDark ? "#ecece8" : "#18181b";
  const bodyStyles = getComputedStyle(document.body);
  const rootThemeStyles = getComputedStyle(document.documentElement);
  const background = normalizeComputedColor(
    drawerStyles.backgroundColor,
    normalizeComputedColor(bodyStyles.backgroundColor, fallbackBackground),
  );
  const foreground = normalizeComputedColor(
    drawerStyles.color,
    normalizeComputedColor(bodyStyles.color, fallbackForeground),
  );
  const terminalBackground = readThemeColor(
    themeStyles,
    "--terminal-background",
    readThemeColor(rootThemeStyles, "--terminal-background", background),
  );
  const terminalForeground = readThemeColor(
    themeStyles,
    "--terminal-foreground",
    readThemeColor(rootThemeStyles, "--terminal-foreground", foreground),
  );
  const terminalCursor = readThemeColor(
    themeStyles,
    "--terminal-cursor",
    isDark ? "#ecece8" : "#18181b",
  );
  const terminalSelection = readThemeColor(
    themeStyles,
    "--terminal-selection-background",
    isDark ? "rgba(34, 197, 94, 0.22)" : "rgba(22, 163, 74, 0.18)",
  );
  return {
    background: parseTerminalColor(
      terminalBackground,
      isDark ? { r: 23, g: 23, b: 21 } : { r: 247, g: 246, b: 243 },
    ),
    foreground: parseTerminalColor(
      terminalForeground,
      isDark ? { r: 236, g: 236, b: 232 } : { r: 24, g: 24, b: 27 },
    ),
    cursor: parseTerminalColor(
      terminalCursor,
      isDark ? { r: 236, g: 236, b: 232 } : { r: 24, g: 24, b: 27 },
    ),
    palette: TERMINAL_PALETTES[isDark ? "dark" : "light"],
    selectionBackground: terminalSelection,
  };
}
