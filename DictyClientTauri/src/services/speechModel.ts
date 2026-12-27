// Choosing a speech model, and telling the user when a cloud model can't run.

import { emit } from "@tauri-apps/api/event";
import { engineApi } from "./engineApi";

/// Sent by the engine when a local model stood in for the chosen cloud model.
export interface CloudFallback {
  model: string;
  model_name?: string;
  /// "not_logged_in", "no_api_key" or "cloud_error"
  reason: string;
  /// Provider whose own key would also work, if any.
  provider?: string;
  local_model?: string;
  /// Shown even if the same notice was already shown since Dicty started.
  always?: boolean;
}

const OWN_KEY_PROVIDERS = ["deepgram", "groq", "elevenlabs"];

/// Makes the engine use a speech model. A cloud model that needs a sign-in or a
/// key first is explained right away, not after the next dictation.
export async function activateSpeechModel(modelId: string, modelName: string): Promise<void> {
  try {
    const res = await engineApi.setActiveModel(modelId);
    if (!res?.cloud_unavailable) return;
    const provider = modelId.split("/")[0];
    const fallback: CloudFallback = {
      model: modelId,
      model_name: modelName,
      reason: res.cloud_unavailable,
      provider: OWN_KEY_PROVIDERS.includes(provider) ? provider : "",
      local_model: "small",
      always: true,
    };
    await emit("dicty:cloud-fallback", fallback);
  } catch (err) {
    console.warn("Failed to activate the speech model:", err);
  }
}
