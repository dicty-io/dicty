// Global hotkeys. They live in localStorage and are registered by the native layer.

import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";

export type ShortcutAction = "toggle" | "pause" | "mode" | "speak";

export interface ShortcutConfig {
  keys: Record<ShortcutAction, string>;
  doubleTap: Record<ShortcutAction, boolean>;
  /// Read aloud only while the key is held.
  holdToSpeak: boolean;
}

/// A hotkey Windows refused, usually because another app already has it.
export interface ShortcutFailure {
  action: string;
  shortcut: string;
  reason: string;
}

export const DEFAULT_SHORTCUTS: ShortcutConfig = {
  keys: {
    toggle: "Ctrl + Space",
    pause: "Ctrl + Shift + P",
    mode: "Alt + Shift + M",
    speak: "Alt + Shift + S",
  },
  doubleTap: { toggle: false, pause: false, mode: false, speak: false },
  holdToSpeak: false,
};

const ACTIONS = Object.keys(DEFAULT_SHORTCUTS.keys) as ShortcutAction[];
const keyName = (action: ShortcutAction) => `dicty_shortcut_${action}`;
const doubleTapName = (action: ShortcutAction) => `dicty_double_tap_${action}`;
const HOLD_TO_SPEAK_KEY = "dicty_hold_to_speak";

export function getStoredShortcuts(): ShortcutConfig {
  const config: ShortcutConfig = {
    keys: { ...DEFAULT_SHORTCUTS.keys },
    doubleTap: { ...DEFAULT_SHORTCUTS.doubleTap },
    holdToSpeak: localStorage.getItem(HOLD_TO_SPEAK_KEY) === "true",
  };
  for (const action of ACTIONS) {
    config.keys[action] = localStorage.getItem(keyName(action)) || config.keys[action];
    config.doubleTap[action] = localStorage.getItem(doubleTapName(action)) === "true";
  }
  // Someone may have picked the keys of a newer action before it existed.
  if (!localStorage.getItem(keyName("speak"))) {
    const { speak, ...others } = config.keys;
    const isTaken = Object.values(others).some((key) => key.toLowerCase() === speak.toLowerCase());
    if (isTaken) config.keys.speak = "";
  }
  return config;
}

export function storeShortcuts(config: ShortcutConfig): void {
  for (const action of ACTIONS) {
    localStorage.setItem(keyName(action), config.keys[action]);
    localStorage.setItem(doubleTapName(action), String(config.doubleTap[action]));
  }
  localStorage.setItem(HOLD_TO_SPEAK_KEY, String(config.holdToSpeak));
}

/// Registers the hotkeys with Windows and returns the ones it refused.
export async function registerShortcuts(config: ShortcutConfig): Promise<ShortcutFailure[]> {
  const { keys, doubleTap, holdToSpeak } = config;
  const failures = await invoke<ShortcutFailure[]>("register_custom_hotkeys", {
    toggleKey: keys.toggle,
    pauseKey: keys.pause,
    modeKey: keys.mode,
    speakKey: keys.speak,
    doubleTapToggle: doubleTap.toggle,
    doubleTapPause: doubleTap.pause,
    doubleTapMode: doubleTap.mode,
    doubleTapSpeak: doubleTap.speak,
    holdToSpeak,
  });
  emit("dicty:shortcuts-changed", {
    toggleKey: keys.toggle,
    pauseKey: keys.pause,
    modeKey: keys.mode,
  }).catch(() => {});
  return Array.isArray(failures) ? failures : [];
}

/// The action that already uses these keys, if any.
export function actionUsing(config: ShortcutConfig, combo: string): ShortcutAction | undefined {
  return ACTIONS.find((action) => config.keys[action].toLowerCase() === combo.toLowerCase());
}
