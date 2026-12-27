import { useState, useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";

export type AccentPreset =
  | "olive"
  | "black"
  | "slate"
  | "lavender"
  | "terracotta"
  | "ocean";

export interface AccentInfo {
  id: AccentPreset;
  displayName: string;
  swatchDark: string;
  swatchLight: string;
  activeHex: string;
  glowRgb: string;
}

export const ACCENT_PRESETS: AccentInfo[] = [
  {
    id: "olive",
    displayName: "Olive",
    swatchDark: "#87B996",
    swatchLight: "#415F4B",
    activeHex: "#5D6658",
    glowRgb: "93, 102, 88",
  },
  {
    id: "black",
    displayName: "Obsidian",
    swatchDark: "#F4F4F5",
    swatchLight: "#18181B",
    activeHex: "#3F3F46",
    glowRgb: "113, 113, 122",
  },
  {
    id: "slate",
    displayName: "Slate",
    swatchDark: "#94A3B8",
    swatchLight: "#475569",
    activeHex: "#475569",
    glowRgb: "100, 116, 139",
  },
  {
    id: "lavender",
    displayName: "Lavender",
    swatchDark: "#B8A1D9",
    swatchLight: "#7C5BA6",
    activeHex: "#6D4C8C",
    glowRgb: "147, 112, 219",
  },
  {
    id: "terracotta",
    displayName: "Terracotta",
    swatchDark: "#E29578",
    swatchLight: "#B66236",
    activeHex: "#8D4925",
    glowRgb: "226, 149, 120",
  },
  {
    id: "ocean",
    displayName: "Ocean",
    swatchDark: "#7FB1C4",
    swatchLight: "#3D7387",
    activeHex: "#2E5B6B",
    glowRgb: "127, 177, 196",
  },
];

const ACCENT_STORAGE_KEY = "appAccentColor";

function hexToRgb(hex: string): string {
  let c = hex.replace("#", "");
  if (c.length === 3) {
    c = c.split("").map((x) => x + x).join("");
  }
  const num = parseInt(c, 16);
  const r = (num >> 16) & 255;
  const g = (num >> 8) & 255;
  const b = num & 255;
  return `${r}, ${g}, ${b}`;
}

export function getActiveAccent(): AccentPreset {
  if (typeof window === "undefined") return "olive";
  try {
    const saved = localStorage.getItem(ACCENT_STORAGE_KEY) as AccentPreset;
    if (saved && ACCENT_PRESETS.some((p) => p.id === saved)) {
      return saved;
    }
  } catch {}
  return "olive";
}

export function applyAccentColor(preset: AccentPreset) {
  if (typeof window === "undefined") return;
  const info = ACCENT_PRESETS.find((p) => p.id === preset) || ACCENT_PRESETS[0];
  const root = document.documentElement;
  const swatch = isLightTheme() ? info.swatchLight : info.swatchDark;

  root.style.setProperty("--app-accent", swatch);
  root.style.setProperty("--app-accent-rgb", hexToRgb(swatch));
  root.style.setProperty("--app-accent-active", info.activeHex);
  root.style.setProperty("--app-accent-active-rgb", hexToRgb(info.activeHex));
  root.style.setProperty("--app-accent-glow", info.glowRgb);

  try {
    localStorage.setItem(ACCENT_STORAGE_KEY, preset);
  } catch {}

  window.dispatchEvent(
    new CustomEvent("dicty:accent-color-changed", { detail: { preset, info } })
  );
}

export function useAppAccent() {
  const [accent, setAccentState] = useState<AccentPreset>(getActiveAccent);

  useEffect(() => {
    const handleChanged = (e: Event) => {
      const preset = (e as CustomEvent<{ preset?: AccentPreset }>).detail?.preset;
      if (preset) setAccentState(preset);
    };
    const handleStorage = () => setAccentState(getActiveAccent());

    window.addEventListener("dicty:accent-color-changed", handleChanged as EventListener);
    window.addEventListener("storage", handleStorage);
    return () => {
      window.removeEventListener("dicty:accent-color-changed", handleChanged as EventListener);
      window.removeEventListener("storage", handleStorage);
    };
  }, []);

  const info = ACCENT_PRESETS.find((p) => p.id === accent) || ACCENT_PRESETS[0];

  return {
    accent,
    info,
    setAccent: applyAccentColor,
  };
}

export type AppTheme = "auto" | "light" | "dark";

const THEME_STORAGE_KEY = "dicty_theme";
const THEME_CHANGED_EVENT = "dicty:theme-changed";
const LIGHT_CLASS = "theme-light";

function systemPrefersLight(): MediaQueryList {
  return window.matchMedia("(prefers-color-scheme: light)");
}

export function isLightTheme(): boolean {
  return document.documentElement.classList.contains(LIGHT_CLASS);
}

/// The recording overlay, the mode switcher, notices and the player float over other apps and are
/// always dark, like on macOS.
function isFloatingWindow(): boolean {
  return /overlay|mode_switcher|notice|window=player/.test(window.location.search);
}

export function getAppTheme(): AppTheme {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "auto" || saved === "light") return saved;
  } catch {}
  return "dark";
}

function applyAppTheme() {
  const theme = getAppTheme();
  const isLight =
    !isFloatingWindow() && (theme === "light" || (theme === "auto" && systemPrefersLight().matches));
  document.documentElement.classList.toggle(LIGHT_CLASS, isLight);
  // The accent has a darker shade for light backgrounds.
  applyAccentColor(getActiveAccent());
  window.dispatchEvent(new Event(THEME_CHANGED_EVENT));
}

export function setAppTheme(theme: AppTheme) {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {}
  applyAppTheme();
  invoke("set_app_theme", { theme }).catch(() => {});
}

/// Follows Windows and colours the title bar. Call once, from the main window.
export function startAppThemeSync(): () => void {
  invoke("set_app_theme", { theme: getAppTheme() }).catch(() => {});
  const query = systemPrefersLight();
  query.addEventListener("change", applyAppTheme);
  return () => query.removeEventListener("change", applyAppTheme);
}

export function useAppTheme() {
  const [theme, setThemeState] = useState<AppTheme>(getAppTheme);
  const [isLight, setIsLight] = useState(isLightTheme);

  useEffect(() => {
    const sync = () => {
      setThemeState(getAppTheme());
      setIsLight(isLightTheme());
    };
    window.addEventListener(THEME_CHANGED_EVENT, sync);
    window.addEventListener("storage", sync);
    return () => {
      window.removeEventListener(THEME_CHANGED_EVENT, sync);
      window.removeEventListener("storage", sync);
    };
  }, []);

  return { theme, isLight, setTheme: setAppTheme };
}

// Auto-initialize on module load in browser
if (typeof window !== "undefined") {
  applyAppTheme();
}
