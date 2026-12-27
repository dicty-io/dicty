// Dictation preferences. They live in localStorage and are mirrored into the
// native layer, which runs the record, stop and paste flow on its own.

import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { engineApi } from "./engineApi";
import { engineModeForProfile, modesStore } from "./modesStore";
import { speechRoute } from "./textModel";
import { getStoredProfiles } from "../types/profiles";

export type ActivationStyle = "toggle" | "hold";
export type MediaBehavior = "pause" | "keep_playing" | "lower" | "mute";

export interface DictationSettings {
  activationStyle: ActivationStyle;
  autoPaste: boolean;
  restoreClipboard: boolean;
  mediaBehavior: MediaBehavior;
  resumeMedia: boolean;
  /// Offer misheard words that the user corrects as vocabulary.
  learnFromEdits: boolean;
  /// The user was already asked whether to turn that on.
  learningOffered: boolean;
  incognito: boolean;
  authorName: string;
  /// Whisper language code, or "auto".
  language: string;
  /// Name of the chosen microphone. Empty means the Windows default.
  inputDeviceName: string;
}

const KEYS: Record<keyof DictationSettings, string> = {
  activationStyle: "dicty_activation_style",
  autoPaste: "dicty_auto_paste",
  restoreClipboard: "dicty_restore_clipboard",
  mediaBehavior: "dicty_media_behavior",
  resumeMedia: "dicty_resume_media",
  learnFromEdits: "dicty_learn_from_edits",
  learningOffered: "dicty_learning_offered",
  incognito: "dicty_incognito",
  authorName: "dicty_author_name",
  language: "dicty_language",
  inputDeviceName: "dicty_input_device",
};

const DEFAULTS: DictationSettings = {
  activationStyle: "toggle",
  autoPaste: true,
  restoreClipboard: false,
  mediaBehavior: "pause",
  resumeMedia: true,
  learnFromEdits: false,
  learningOffered: false,
  incognito: false,
  authorName: "",
  language: "auto",
  inputDeviceName: "",
};

/// Last known per-mode request fields, so they apply before the engine is up.
const PROFILE_PARAMS_KEY = "dicty_profile_request_params";

type Params = Record<string, string>;

function read(): DictationSettings {
  const result: Record<string, unknown> = { ...DEFAULTS };
  for (const key of Object.keys(KEYS) as (keyof DictationSettings)[]) {
    try {
      const raw = localStorage.getItem(KEYS[key]);
      if (raw === null) continue;
      result[key] = typeof DEFAULTS[key] === "boolean" ? raw === "true" : raw;
    } catch {
      // Storage is not available: keep the default.
    }
  }
  return result as unknown as DictationSettings;
}

let state = read();
const listeners = new Set<() => void>();

/// PortAudio numbers devices by position, so the number is looked up by name
/// again whenever the list may have changed.
let inputDeviceId: number | null = null;

async function resolveInputDevice(): Promise<void> {
  if (!state.inputDeviceName) {
    inputDeviceId = null;
    return;
  }
  const res = await engineApi.getDevices();
  const devices: { id: number; name: string }[] = Array.isArray(res?.devices) ? res.devices : [];
  const match = devices.find((device) => device.name === state.inputDeviceName);
  inputDeviceId = match ? match.id : null;
}

/// Windows lists one microphone once per audio system (MME, DirectSound, WASAPI).
export function uniqueDevices<T extends { name: string }>(devices: T[]): T[] {
  const seen = new Set<string>();
  return devices.filter((device) => !seen.has(device.name) && seen.add(device.name));
}

function readProfileParams(): Record<string, Params> {
  try {
    return JSON.parse(localStorage.getItem(PROFILE_PARAMS_KEY) || "{}");
  } catch {
    return {};
  }
}

/// What the engine needs to know about each mode. The engine only applies these
/// when they come with the request.
function profileParams(): Record<string, Params> {
  const modes = modesStore.getSnapshot();
  if (!modes.loaded) return readProfileParams();

  const result: Record<string, Params> = {};
  for (const profile of getStoredProfiles()) {
    const mode = engineModeForProfile(modes, profile);
    if (!mode) continue;
    const params: Params = { enable_self_correction: String(!!mode.fix_corrections) };
    const target = mode.translate_to || "none";
    params.target_language = target;
    params.translation_method = target === "none" ? "none" : "cloud";
    if (mode.kind === "meeting") {
      const meeting = mode.meeting || {};
      params.speaker_separation = meeting.speaker_separation || "you_others";
      params.speaker_you_label = meeting.speaker_you_label || "You";
      params.meeting_show_timestamps = String(!!meeting.show_timestamps);
      params.mute_microphone = String(!!meeting.mute_microphone);
    }
    result[profile.id] = params;
  }
  try {
    localStorage.setItem(PROFILE_PARAMS_KEY, JSON.stringify(result));
  } catch {
    // Only costs the values until the engine is up at the next start.
  }
  return result;
}

/// Workspace connections for the Librarian mode, as the engine names them.
function librarianParams(): Params {
  const get = (key: string) => localStorage.getItem(key) || "";
  return {
    git_provider: get("gitProvider") || "github",
    github_token: get("githubToken"),
    github_repo: get("selectedGitHubRepo"),
    github_commits: get("selectedGitHubCommits"),
    github_prs: get("selectedGitHubPRs"),
    gitlab_host: get("gitlabHost"),
    gitlab_token: get("gitlabToken"),
    gitlab_repo: get("selectedGitLabRepo"),
    confluence_url: get("confluenceUrl"),
    confluence_space: get("confluenceSpace"),
    confluence_user: get("confluenceUser"),
    confluence_token: get("confluenceToken"),
    confluence_page_title: get("confluencePageTitle"),
    target_type: get("targetSystem") || "obsidian",
    obsidian_path: get("obsidianPath"),
    linear_api_token: get("linearApiToken") || get("linearApiKey"),
    linear_workspace_id: get("linearWorkspaceId"),
    linear_search_all: get("linearSearchAllWorkspaces"),
  };
}

function requestParams(): Params {
  const params: Params = {
    language: state.language,
    incognito_mode: String(state.incognito),
    author_name: state.authorName.trim(),
    openai_api_key: localStorage.getItem("openaiApiKey") || "",
    speech_route: speechRoute(),
  };
  if (inputDeviceId !== null) params.device_id = String(inputDeviceId);
  return params;
}

function pushToNative() {
  invoke("sync_dictation_settings", {
    settings: {
      activation_style: state.activationStyle,
      auto_paste: state.autoPaste,
      restore_clipboard: state.restoreClipboard,
      media_behavior: state.mediaBehavior,
      resume_media: state.resumeMedia,
      learn_from_edits: state.learnFromEdits,
      learning_offered: state.learningOffered,
      request_params: requestParams(),
      profile_params: profileParams(),
      librarian_params: librarianParams(),
    },
  }).catch((err) => {
    console.warn("Failed to sync dictation settings:", err);
  });
}

export const dictationSettings = {
  get: () => state,

  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },

  update(patch: Partial<DictationSettings>) {
    state = { ...state, ...patch };
    for (const key of Object.keys(patch) as (keyof DictationSettings)[]) {
      try {
        localStorage.setItem(KEYS[key], String(state[key]));
      } catch {
        // Still applies until the app closes.
      }
    }
    if (patch.learnFromEdits === false || patch.incognito === true) {
      emit("dicty:learning-stopped").catch(() => {});
    }
    listeners.forEach((listener) => listener());
    if ("inputDeviceName" in patch) {
      resolveInputDevice().catch(() => {}).finally(pushToNative);
    } else {
      pushToNative();
    }
  },
};

export function useDictationSettings(): DictationSettings {
  return useSyncExternalStore(dictationSettings.subscribe, dictationSettings.get, dictationSettings.get);
}

/// Keeps the native layer up to date. Call once, from the main window.
export function startDictationSettingsSync(): () => void {
  let stopped = false;
  pushToNative();

  // The engine can take a while to start. Its modes and microphones follow.
  const loadFromEngine = async () => {
    for (let attempt = 0; attempt < 10 && !stopped; attempt++) {
      try {
        await resolveInputDevice();
        await modesStore.refresh();
        if (modesStore.getSnapshot().loaded) {
          if (!stopped) pushToNative();
          // Gives the engine's modes the ids of the profiles, for the tray menu too.
          await modesStore.migrateIfNeeded(getStoredProfiles());
          // How long a mode picked by hand stays, from the App Rules page.
          const scope = (await engineApi.getAppRules())?.settings?.override_scope;
          if (scope && !stopped) await invoke("set_override_scope", { scope });
          return;
        }
      } catch {
        // Not up yet.
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * (attempt + 1), 5000)));
    }
  };
  loadFromEngine();

  // The notice window asks once whether Dicty may learn from corrections.
  let unlistenAnswer: (() => void) | null = null;
  listen<{ enable?: boolean }>("dicty:learning-answer", ({ payload }) => {
    dictationSettings.update({
      learningOffered: true,
      ...(typeof payload?.enable === "boolean" ? { learnFromEdits: payload.enable } : {}),
    });
  }).then(
    (unlisten) => {
      if (stopped) unlisten();
      else unlistenAnswer = unlisten;
    },
    () => {}
  );

  const unsubscribe = modesStore.subscribe(pushToNative);
  // Workspace connections and API keys are saved from several pages.
  window.addEventListener("storage", pushToNative);
  // Those pages don't all announce a change, so refresh when Dicty is left.
  window.addEventListener("blur", pushToNative);
  return () => {
    stopped = true;
    unlistenAnswer?.();
    unsubscribe();
    window.removeEventListener("storage", pushToNative);
    window.removeEventListener("blur", pushToNative);
  };
}
