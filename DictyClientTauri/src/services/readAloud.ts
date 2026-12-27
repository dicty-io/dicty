// Text to Voice: the user's settings, and the messages between the page, the hotkey
// and the floating player, which is the only place that plays audio.

import { useEffect, useState, useSyncExternalStore } from "react";
import { emit, listen } from "@tauri-apps/api/event";

export type VoiceEngine = "kokoro" | "silero";

export interface ReadAloudSettings {
  engine: VoiceEngine;
  voice: string;
  blending: boolean;
  blendVoice: string;
  /// Share of the second voice, 0 to 1.
  blendRatio: number;
  expressiveness: number;
  /// Seconds of silence.
  sentencePause: number;
  clausePause: number;
  speed: number;
  saveRecordings: boolean;
}

export interface ReadAloudRequest {
  text: string;
  /// Used instead of the chosen voice, to listen to a voice before picking it.
  voice?: string;
}

export type ReadAloudStatus = "idle" | "generating" | "playing" | "paused";

const STORAGE_KEY = "dicty_read_aloud";

export const PACING_DEFAULTS = {
  expressiveness: 0.15,
  sentencePause: 0.25,
  clausePause: 0.1,
  speed: 1,
};

const DEFAULTS: ReadAloudSettings = {
  engine: "kokoro",
  voice: "af_heart",
  blending: false,
  blendVoice: "bf_emma",
  blendRatio: 0.3,
  saveRecordings: false,
  ...PACING_DEFAULTS,
};

function read(): ReadAloudSettings {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") };
  } catch {
    return DEFAULTS;
  }
}

let settings = read();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());

// The page and the player are separate windows that change the same settings.
window.addEventListener("storage", (event) => {
  if (event.key !== STORAGE_KEY) return;
  settings = read();
  notify();
});

export const readAloudSettings = {
  get: () => settings,

  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  update(patch: Partial<ReadAloudSettings>) {
    // The other window may have just changed something, like whether to save.
    settings = { ...read(), ...patch };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch {
      // Still applies to this window until the app closes.
    }
    notify();
  },
};

export function useReadAloudSettings(): ReadAloudSettings {
  return useSyncExternalStore(readAloudSettings.subscribe, readAloudSettings.get);
}

export function readAloud(request: ReadAloudRequest): void {
  emit("dicty:read-aloud", request).catch((err) => console.warn("Failed to read aloud:", err));
}

export function stopReadingAloud(): void {
  emit("dicty:read-aloud-stop").catch(() => {});
}

/// What the floating player is doing.
export function useReadAloudStatus(): ReadAloudStatus {
  const [status, setStatus] = useState<ReadAloudStatus>("idle");
  useEffect(() => {
    let stopped = false;
    let unlisten: (() => void) | null = null;
    listen<{ status: ReadAloudStatus }>("dicty:read-aloud-state", (event) => {
      setStatus(event.payload.status);
    }).then(
      (fn) => {
        if (stopped) {
          fn();
          return;
        }
        unlisten = fn;
        // The player only reports changes by itself.
        emit("dicty:read-aloud-state-request").catch(() => {});
      },
      () => {}
    );
    return () => {
      stopped = true;
      unlisten?.();
    };
  }, []);
  return status;
}
