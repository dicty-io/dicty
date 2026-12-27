// The tray menu is drawn by the native layer. Its choices come from here, and a
// pick in the menu comes back here.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { activateProfile, getActiveProfile, setActiveProfileStyle, STYLE_OPTIONS } from "./activeProfile";
import { dictationSettings, uniqueDevices } from "./dictationSettings";
import { engineApi } from "./engineApi";
import { getStoredProfiles } from "../types/profiles";

const DEFAULT_DEVICE = { id: "", label: "Windows default" };

let deviceNames: string[] = [];
let lastSent = "";

function trayState() {
  const settings = dictationSettings.get();
  const active = getActiveProfile();
  const devices = [...deviceNames];
  // Keep an unplugged microphone visible instead of silently showing another one.
  if (settings.inputDeviceName && !devices.includes(settings.inputDeviceName)) {
    devices.push(settings.inputDeviceName);
  }
  return {
    modes: getStoredProfiles().map((profile) => ({ id: profile.id, label: profile.name })),
    active_mode: active?.id || "",
    styles:
      active?.modeType === "dictation" ? STYLE_OPTIONS.map(({ id, label }) => ({ id, label })) : [],
    active_style: active?.formatStyle || "",
    devices: [DEFAULT_DEVICE, ...devices.map((name) => ({ id: name, label: name }))],
    active_device: settings.inputDeviceName,
    incognito: settings.incognito,
  };
}

function push() {
  const state = trayState();
  const serialized = JSON.stringify(state);
  if (serialized === lastSent) return;
  lastSent = serialized;
  invoke("update_tray_menu", { state }).catch(() => {
    lastSent = "";
  });
}

async function refreshDevices() {
  const res = await engineApi.getDevices();
  if (Array.isArray(res?.devices)) {
    deviceNames = uniqueDevices<{ name: string }>(res.devices).map((device) => device.name);
  }
  push();
}

function onAction(kind: string, value: string) {
  switch (kind) {
    case "mode": {
      const profile = getStoredProfiles().find((p) => p.id === value);
      if (profile) activateProfile(profile);
      break;
    }
    case "style":
      setActiveProfileStyle(value);
      break;
    case "device":
      dictationSettings.update({ inputDeviceName: value });
      break;
    case "incognito":
      dictationSettings.update({ incognito: !dictationSettings.get().incognito });
      break;
    case "open":
      if (value === "tutorial") {
        window.dispatchEvent(new CustomEvent("dicty:open-onboarding"));
      } else {
        window.dispatchEvent(new CustomEvent("dicty:navigate", { detail: { tab: value } }));
      }
      break;
  }
}

/// Keeps the tray menu up to date. Call once, from the main window.
export function startTrayMenuSync(): () => void {
  let stopped = false;
  const unlisteners: (() => void)[] = [];
  const keep = (unlisten: () => void) => {
    if (stopped) unlisten();
    else unlisteners.push(unlisten);
  };

  push();
  // The engine can take a while to start.
  const loadDevices = async () => {
    for (let attempt = 0; attempt < 10 && !stopped; attempt++) {
      try {
        await refreshDevices();
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * (attempt + 1), 5000)));
      }
    }
  };
  loadDevices();

  listen<{ kind: string; value: string }>("dicty:tray-action", (event) => {
    onAction(event.payload.kind, event.payload.value);
  }).then(keep, () => {});

  // The mode shortcut changes the mode in the native layer only.
  listen<{ profile_id?: string }>("dicty:mode-changed", (event) => {
    const id = event.payload?.profile_id;
    if (id && id !== localStorage.getItem("dicty_active_profile")) {
      localStorage.setItem("dicty_active_profile", id);
      window.dispatchEvent(new Event("storage"));
    }
    push();
  }).then(keep, () => {});

  const onDevicesChanged = () => {
    refreshDevices().catch(() => {});
  };
  navigator.mediaDevices?.addEventListener("devicechange", onDevicesChanged);
  // In case Windows did not announce a new microphone.
  listen<{ is_recording?: boolean }>("dicty:recording-state-changed", (event) => {
    if (event.payload?.is_recording === false) refreshDevices().catch(() => {});
  }).then(keep, () => {});

  const unsubscribe = dictationSettings.subscribe(push);
  window.addEventListener("storage", push);
  window.addEventListener("blur", push);
  return () => {
    stopped = true;
    unlisteners.forEach((unlisten) => unlisten());
    unsubscribe();
    navigator.mediaDevices?.removeEventListener("devicechange", onDevicesChanged);
    window.removeEventListener("storage", push);
    window.removeEventListener("blur", push);
  };
}
