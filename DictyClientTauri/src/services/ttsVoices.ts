// The voices of the engine: which ones there are, which are installed, and downloads.

import { useEffect, useSyncExternalStore } from "react";
import { engineFetch } from "./engineClient";

export interface Voice {
  id: string;
  name: string;
  gender: string;
  accent: string;
  description: string;
  lang: string;
  engine: string;
  installed: boolean;
}

export interface VoiceDownload {
  percent: number;
  message: string;
  voiceId: string | null;
  langKey: string | null;
}

export interface VoicesState {
  /// False until the engine has answered once.
  loaded: boolean;
  kokoroInstalled: boolean;
  voices: Voice[];
  download: VoiceDownload | null;
  error: string | null;
}

const POLL_MS = 700;

let state: VoicesState = {
  loaded: false,
  kokoroInstalled: false,
  voices: [],
  download: null,
  error: null,
};
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;

function set(patch: Partial<VoicesState>) {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
}

async function fetchStatus(signal?: AbortSignal): Promise<any> {
  const response = await engineFetch("/tts/status", { signal });
  if (!response.ok) throw new Error(`Engine answered ${response.status}`);
  return response.json();
}

async function refresh(): Promise<void> {
  if (timer) clearTimeout(timer);
  timer = null;
  let isDownloading = false;
  try {
    const status = await fetchStatus();
    const download = status.download || {};
    isDownloading = download.status === "downloading";
    // An old failure stays in the engine's status, so only a running download counts.
    const hasFailed = state.download !== null && ["failed", "error"].includes(download.status);
    set({
      loaded: true,
      kokoroInstalled: status.installed === true,
      voices: Array.isArray(status.voices) ? status.voices : [],
      download: isDownloading
        ? {
            percent: Number(download.percent) || 0,
            message: download.message || "",
            voiceId: download.voice_id || null,
            langKey: download.lang_key || null,
          }
        : null,
      ...(hasFailed ? { error: download.message || "Download failed." } : {}),
    });
  } catch {
    // The engine is still starting, or it is busy. Ask again while someone looks.
    isDownloading = state.download !== null;
  }
  if (listeners.size > 0 && (isDownloading || !state.loaded)) {
    timer = setTimeout(refresh, state.loaded ? POLL_MS : 2000);
  }
}

async function post(path: string, body: object): Promise<any> {
  const response = await engineFetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Engine answered ${response.status}`);
  return response.json();
}

export const ttsVoices = {
  get: () => state,

  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  refresh,

  /// Without a voice, this gets the Kokoro model, which holds all of its voices.
  async download(voiceId?: string): Promise<void> {
    set({ error: null, download: { percent: 0, message: "", voiceId: voiceId || null, langKey: null } });
    try {
      const result = await post("/tts/download", voiceId ? { voice_id: voiceId } : {});
      if (result?.status === "failed") throw new Error(result.message);
    } catch (err) {
      set({ download: null, error: `The download didn't start. ${err instanceof Error ? err.message : ""}`.trim() });
      return;
    }
    await refresh();
  },

  async remove(voiceId: string): Promise<void> {
    try {
      const result = await post("/tts/voice/delete", { voice_id: voiceId });
      if (result?.status !== "success") throw new Error("not found");
      set({ error: null });
    } catch {
      set({ error: "The voice couldn't be deleted. Please try again." });
    }
    await refresh();
  },

  dismissError() {
    set({ error: null });
  },
};

/// The engine's voices. Follows a download while the component is shown.
export function useVoices(): VoicesState {
  useEffect(() => {
    refresh();
  }, []);
  return useSyncExternalStore(ttsVoices.subscribe, ttsVoices.get);
}

/// Asks the engine directly, for the player window. Null when it doesn't answer.
export async function isVoiceInstalled(voiceId: string): Promise<boolean | null> {
  try {
    // It is asked when something failed, so the engine may hang.
    const status = await fetchStatus(AbortSignal.timeout(5000));
    const voice = (status.voices || []).find((v: Voice) => v.id === voiceId);
    return voice ? voice.installed === true : null;
  } catch {
    return null;
  }
}
