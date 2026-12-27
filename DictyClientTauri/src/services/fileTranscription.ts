// Transcribes one sound or video file. The state lives here rather than in the page,
// so that a long file goes on while the user looks at another page.

import { useSyncExternalStore } from "react";
import { engineFetch } from "./engineClient";
import { dictationSettings } from "./dictationSettings";
import { speechRoute, textModelRequest } from "./textModel";

export interface FileTranscription {
  file: File | null;
  isRunning: boolean;
  text: string | null;
  error: string | null;
}

export interface FileTranscriptionOptions {
  /// Empty for the model that is in use.
  modelId: string;
  language: string;
  /// Language code, or "none".
  targetLanguage: string;
}

const EMPTY: FileTranscription = { file: null, isRunning: false, text: null, error: null };

let state = EMPTY;
const listeners = new Set<() => void>();

function set(patch: Partial<FileTranscription>) {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useFileTranscription(): FileTranscription {
  return useSyncExternalStore(subscribe, () => state);
}

export function chooseFile(file: File | null): void {
  if (!state.isRunning) set({ ...EMPTY, file });
}

export function editTranscript(text: string): void {
  set({ text });
}

export async function transcribeFile(options: FileTranscriptionOptions): Promise<void> {
  const { file, isRunning } = state;
  if (!file || isRunning) return;
  set({ isRunning: true, text: null, error: null });

  const form = new FormData();
  form.append("file", file);
  form.append("target_model", options.modelId);
  form.append("language", options.language);
  form.append("target_language", options.targetLanguage);
  form.append("speech_route", speechRoute(options.modelId || undefined));
  form.append("incognito_mode", String(dictationSettings.get().incognito));
  for (const [key, value] of Object.entries(textModelRequest())) form.append(key, value);

  try {
    const response = await engineFetch("/transcribe/file", { method: "POST", body: form });
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.status !== "success") {
      set({ error: result?.message || `Dicty's engine reported an error (${response.status}).` });
    } else if (!result.text?.trim()) {
      set({ error: "Dicty heard no speech in this file." });
    } else {
      set({ text: result.text });
    }
  } catch {
    set({ error: "Dicty's engine didn't answer. Please try again." });
  } finally {
    set({ isRunning: false });
  }
}
