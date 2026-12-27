// Switching the active mode, shared by the Modes page and the tray menu.

import { invoke } from "@tauri-apps/api/core";
import { engineApi } from "./engineApi";
import { engineModeForProfile, modesStore } from "./modesStore";
import { getStoredProfiles, saveStoredProfiles, type ProfileItem } from "../types/profiles";
import type { DictationFormatStyle } from "../types/engine";

export const STYLE_OPTIONS: { id: string; label: string; hint: string }[] = [
  { id: "raw", label: "Exact words", hint: "Keeps every word." },
  { id: "punctuation_fast", label: "Clean punctuation", hint: "Adds commas and periods." },
  { id: "message", label: "Chat message", hint: "Short lines for chat." },
  { id: "email", label: "Email", hint: "Greeting and closing." },
  { id: "note", label: "Notes", hint: "Short bullet points." },
  { id: "book", label: "Book", hint: "Full paragraphs." },
  { id: "custom", label: "Custom", hint: "Your own instructions." },
];

export const OPTION_TO_ENGINE: Record<string, string> = {
  raw: "exact",
  punctuation_fast: "clean",
  message: "message",
  email: "email",
  note: "note",
  book: "note",
  custom: "message",
};

export function getActiveProfile(): ProfileItem | undefined {
  const profiles = getStoredProfiles();
  let activeId: string | null = null;
  try {
    activeId = localStorage.getItem("dicty_active_profile");
  } catch {
    // Ignore storage restrictions.
  }
  return profiles.find((profile) => profile.id === activeId) || profiles[0];
}

export function syncProfileToRust(profile: ProfileItem): void {
  if (profile.whisperModel) {
    invoke("set_profile_model", { profileId: profile.id, modelId: profile.whisperModel }).catch(() => {});
  }
  if (profile.formatStyle) {
    invoke("set_profile_format_style", { profileId: profile.id, formatStyle: profile.formatStyle }).catch(() => {});
  }
  if (profile.customPrompt !== undefined) {
    invoke("set_profile_custom_prompt", { profileId: profile.id, customPrompt: profile.customPrompt || "" }).catch(() => {});
  }
  if (profile.tags) {
    invoke("set_profile_tags", { profileId: profile.id, tags: profile.tags }).catch(() => {});
  }
}

/// A pick by the user goes before the rules for single apps. A stand-in doesn't.
export function activateProfile(profile: ProfileItem, isUserPick = true): void {
  try {
    localStorage.setItem("dicty_active_profile", profile.id);
    if (profile.whisperModel) localStorage.setItem("dicty_active_model", profile.whisperModel);
  } catch {
    // Ignore storage restrictions.
  }
  syncProfileToRust(profile);
  if (profile.whisperModel) engineApi.setActiveModel(profile.whisperModel).catch(() => {});
  if (isUserPick) invoke("set_manual_override_active", { active: true }).catch(() => {});
  invoke("set_active_mode", { profileId: profile.id }).catch(() => {});
  const mode = engineModeForProfile(modesStore.getSnapshot(), profile);
  if (mode?.id) modesStore.setActiveMode(mode.id);
  window.dispatchEvent(new Event("storage"));
}

/// Changes how the active mode writes, like picking a style on the Modes page.
export function setActiveProfileStyle(style: string): void {
  const active = getActiveProfile();
  if (!active) return;
  const updated = { ...active, formatStyle: style as DictationFormatStyle };
  saveStoredProfiles(getStoredProfiles().map((p) => (p.id === updated.id ? updated : p)));
  syncProfileToRust(updated);
  const mode = engineModeForProfile(modesStore.getSnapshot(), updated);
  if (mode?.id) modesStore.updateModeFields(mode.id, { style: OPTION_TO_ENGINE[style] || "clean" });
  window.dispatchEvent(new Event("storage"));
}
