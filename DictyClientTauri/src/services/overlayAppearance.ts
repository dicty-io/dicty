// Look of the recording overlay, picked in Preferences.

export type OverlayMode = "dictation" | "librarian" | "meeting" | "focused_meeting";

const COLOR_KEYS: Record<OverlayMode, string> = {
  dictation: "dicty_color_dictation",
  librarian: "dicty_color_librarian",
  meeting: "dicty_color_meeting",
  focused_meeting: "dicty_color_focused",
};

const DEFAULT_COLORS: Record<OverlayMode, string> = {
  dictation: "#78B18D",
  librarian: "#7E8CE0",
  meeting: "#EAA368",
  focused_meeting: "#EB7575",
};

/// Defaults of earlier versions, which were stored without the user picking them.
const RETIRED_DEFAULTS = ["#4CAF50", "#5856D6", "#FF9500", "#FF3B30", "#D946EF"];

const SHOW_MODE_KEY = "dicty_show_mode_label";

export function getModeColor(mode: OverlayMode): string {
  const stored = localStorage.getItem(COLOR_KEYS[mode]);
  return stored && !RETIRED_DEFAULTS.includes(stored) ? stored : DEFAULT_COLORS[mode];
}

export function setModeColor(mode: OverlayMode, color: string): void {
  localStorage.setItem(COLOR_KEYS[mode], color);
}

export function getShowModeIndicator(): boolean {
  return localStorage.getItem(SHOW_MODE_KEY) !== "false";
}

export function setShowModeIndicator(show: boolean): void {
  localStorage.setItem(SHOW_MODE_KEY, String(show));
}
