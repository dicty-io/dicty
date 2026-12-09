// The selected cloud speech model could not run (not signed in / no API key),
// so the engine used a local model. Same wording as the macOS client.

import { emitTo } from "@tauri-apps/api/event";
import { engineApi } from "../services/engineApi";

export interface CloudModelFallback {
  model: string;
  model_name?: string;
  /** "not_logged_in", "no_api_key" or "cloud_error". */
  reason: string;
  /** Provider whose own key also works ("deepgram"), if any. */
  provider?: string;
  local_model?: string;
}

/** DOM event the Models page sends to the main window when a cloud model can't run yet. */
export const CLOUD_NOTICE_EVENT = "dicty:cloud-model-notice";
/** Tauri event the overlay sends to the main window to open a settings tab. */
export const NAVIGATE_TAB_EVENT = "dicty:navigate-tab";

const PROVIDER_NAMES: Record<string, string> = {
  deepgram: "Deepgram",
  groq: "Groq",
  elevenlabs: "ElevenLabs",
};

function localModelName(id?: string): string {
  if (!id || id === "small") return "Fast (Multilingual)";
  if (id === "small.en") return "Fast (English)";
  return id;
}

export function needsSetup(reason: string): boolean {
  return reason === "not_logged_in" || reason === "no_api_key";
}

export function cloudNoticeMessage(f: CloudModelFallback): string {
  const model = f.model_name || f.model;
  const local = localModelName(f.local_model);
  if (f.reason === "not_logged_in") {
    return `${model} needs Dicty Cloud: sign in to use it. Using ${local} on this PC until then.`;
  }
  if (f.reason === "no_api_key") {
    const provider = PROVIDER_NAMES[(f.provider || "").toLowerCase()];
    const key = provider ? `a ${provider} API key` : "an API key";
    return `${model} needs ${key} or a Dicty Cloud sign-in. Using ${local} on this PC until then.`;
  }
  return `${model} didn't respond, so this dictation used ${local} on this PC.`;
}

/** Providers with their own key in API Keys (same list as the engine). */
function providerForModel(modelId: string): string {
  const prefix = modelId.split("/")[0];
  return PROVIDER_NAMES[prefix] ? prefix : "";
}

/** Activate a speech model and, if it is a cloud model that can't run yet, tell the main window. */
export async function setActiveModelAndNotify(modelId: string, modelName?: string): Promise<void> {
  const res = await engineApi.setActiveModel(modelId);
  const reason: string = res?.cloud_unavailable || "";
  if (reason) {
    const detail: CloudModelFallback = {
      model: modelId,
      model_name: modelName,
      reason,
      provider: providerForModel(modelId),
    };
    window.dispatchEvent(new CustomEvent(CLOUD_NOTICE_EVENT, { detail }));
  }
}

/** From another window (the overlay): open a tab in the main window. */
export async function openMainWindowTab(tab: "account" | "api_keys"): Promise<void> {
  await emitTo("main", NAVIGATE_TAB_EVENT, tab);
}
