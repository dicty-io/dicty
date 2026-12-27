// The text model for cleanup and modes, and the user's own provider keys. Both are
// stored in localStorage and passed on to the native layer and the engine.

import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { engineFetch } from "./engineClient";

export type TextProvider = "dicty_cloud" | "openrouter" | "local";

export interface TextModel {
  provider: TextProvider;
  model: string;
}

const DEFAULT_MODEL = "qwen/qwen-3.5-flash";
const DEFAULT_BASE_URL = "http://localhost:1234/v1";

/// Speech providers that accept the user's own key, with where the key is stored.
export const SPEECH_PROVIDERS = [
  { id: "deepgram", name: "Deepgram", storageKey: "deepgramApiKey" },
  { id: "groq", name: "Groq", storageKey: "groqApiKey" },
  { id: "elevenlabs", name: "ElevenLabs", storageKey: "elevenlabsApiKey" },
];

const stored = (key: string) => localStorage.getItem(key) || "";

function read(): TextModel {
  return {
    provider: (stored("llmProvider") || "openrouter") as TextProvider,
    model: stored("llmModel") || DEFAULT_MODEL,
  };
}

let current = read();
/// The settings are also changed on other pages, which only write localStorage.
function getSnapshot(): TextModel {
  const next = read();
  if (next.provider !== current.provider || next.model !== current.model) current = next;
  return current;
}

function subscribe(listener: () => void) {
  window.addEventListener("storage", listener);
  return () => window.removeEventListener("storage", listener);
}

export function useTextModel(): TextModel {
  return useSyncExternalStore(subscribe, getSnapshot);
}

/// The key for the chosen provider. Without one for Dicty Cloud, the engine uses the
/// account that is signed in, so another provider's key must not be sent for it.
function textModelKey(): string {
  if (read().provider === "dicty_cloud") return stored("dicty_jwt_token") || stored("auth_token");
  return stored("llmApiKey") || stored("openaiApiKey");
}

/// The text model fields of an engine request that runs a text model.
export function textModelRequest() {
  const { provider, model } = read();
  return {
    llm_provider: provider,
    llm_model: model,
    llm_base_url: stored("llmBaseUrl") || DEFAULT_BASE_URL,
    llm_api_key: textModelKey(),
    openai_api_key: stored("openaiApiKey"),
  };
}

/// Passes the stored choice on to the native layer, which sends it with a dictation.
export function syncTextModel(): void {
  const { provider, model } = read();
  invoke("set_llm_config", {
    provider,
    model,
    apiKey: textModelKey(),
    baseUrl: stored("llmBaseUrl") || DEFAULT_BASE_URL,
  }).catch(() => {});
}

export function setTextModel(patch: Partial<TextModel>): void {
  if (patch.provider) localStorage.setItem("llmProvider", patch.provider);
  if (patch.model) localStorage.setItem("llmModel", patch.model);
  syncTextModel();
  window.dispatchEvent(new Event("storage"));
}

/// Uses a cloud text model, through the provider that is already set up.
export function chooseCloudTextModel(model: string): void {
  setTextModel({ model, ...(read().provider === "local" ? { provider: "openrouter" as const } : {}) });
}

export function hasDictyCloud(): boolean {
  if (!stored("dicty_jwt_token") && !stored("auth_token")) return false;
  try {
    const user = JSON.parse(stored("dicty_auth_user") || "{}");
    return user.is_pro === true || Number(user.compute_balance) > 0;
  } catch {
    return false;
  }
}

/// How a speech model is reached: Dicty Cloud stands in for a missing key.
export function speechRoute(modelId: string = stored("dicty_active_model")): string {
  if (modelId.startsWith("groq/")) return "groq";
  if (modelId.startsWith("elevenlabs/")) return "elevenlabs";
  const needsKey =
    (modelId.includes("deepgram") && !stored("deepgramApiKey")) ||
    ((modelId.startsWith("openai/") || modelId === "whisper-1") && !stored("openaiApiKey"));
  return needsKey && hasDictyCloud() ? "dicty_cloud" : read().provider;
}

/// The engine keeps the keys in memory only, so it needs them after every start.
/// An empty value clears a key.
export async function pushProviderKeys(): Promise<void> {
  const keys: Record<string, string> = { openrouter: stored("llmApiKey") };
  for (const { id, storageKey } of SPEECH_PROVIDERS) keys[id] = stored(storageKey);
  const response = await engineFetch("/settings/stt_keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(keys),
  });
  if (!response.ok) throw new Error(`Engine answered ${response.status}`);
}

/// Sends the keys as soon as the engine is up. Call once, from the main window.
export function startProviderKeySync(): () => void {
  let stopped = false;
  (async () => {
    // The first start of the engine can take minutes.
    while (!stopped) {
      try {
        await pushProviderKeys();
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
    }
  })();
  return () => {
    stopped = true;
  };
}
