import { useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { engineApi } from "./engineApi";

/// Dicty can stay in the tray for weeks, so one check at the start is not enough.
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
/// The engine may still be starting, or the PC may be offline.
const RETRY_INTERVAL_MS = 60 * 1000;
const PROGRESS_INTERVAL_MS = 800;
/// Closing Dicty for the installer takes a few seconds. Still running after this
/// means that the installer didn't start.
const INSTALL_START_MS = 60 * 1000;
/// The version the user was last asked about, so each one is announced only once.
const ANNOUNCED_KEY = "dicty_announced_update";

export interface UpdateState {
  hasUpdate: boolean;
  isApplying: boolean;
  /// Downloaded percentage. At 100 the installer takes over and Dicty restarts.
  progress: number;
  error: string | null;
}

let state: UpdateState = { hasUpdate: false, isApplying: false, progress: 0, error: null };
const subscribers = new Set<() => void>();

function setState(change: Partial<UpdateState>) {
  state = { ...state, ...change };
  subscribers.forEach((notify) => notify());
}

function subscribe(notify: () => void) {
  subscribers.add(notify);
  return () => {
    subscribers.delete(notify);
  };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/// Asks the engine for a newer release. Returns null when it couldn't be checked.
async function fetchUpdate() {
  try {
    const version = (await invoke<string>("get_app_version")).replace(/^[vV]/, "");
    const info = await engineApi.checkForUpdates(version);
    if (!info?.latest_version || info.error) return null;
    setState({ hasUpdate: Boolean(info.has_update) });
    return info as { has_update: boolean; latest_version: string; download_url?: string; asset_name?: string };
  } catch (err) {
    console.warn("Failed to check for updates:", err);
    return null;
  }
}

/// Downloads the installer, which then closes Dicty, updates it in place and opens it
/// again. Settings, history and models stay as they are.
export async function applyUpdate(downloadUrl: string, assetName?: string | null): Promise<void> {
  if (state.isApplying) return;
  setState({ isApplying: true, progress: 0, error: null });
  try {
    const started = await engineApi.applyUpdate(downloadUrl, assetName || undefined);
    if (!started?.success) throw new Error(started?.error || "The update couldn't be started.");

    let downloadedAt = 0;
    let failedReads = 0;
    while (true) {
      await wait(PROGRESS_INTERVAL_MS);
      const progress = await engineApi.getUpdateProgress().catch(() => null);
      if (progress?.error) throw new Error(progress.error);
      if (progress) {
        failedReads = 0;
        setState({ progress: Math.max(state.progress, progress.progress ?? 0) });
        if (!progress.is_updating && state.progress < 100) {
          throw new Error("The download stopped. Please try again.");
        }
      } else if (state.progress < 100 && ++failedReads > 10) {
        // After the download the engine is meant to be gone.
        throw new Error("Dicty's engine stopped during the download. Please try again.");
      }
      if (state.progress >= 100) {
        downloadedAt ||= Date.now();
        if (Date.now() - downloadedAt > INSTALL_START_MS) {
          throw new Error("The installer didn't start. Please try again.");
        }
      }
    }
  } catch (err) {
    console.warn("The update failed:", err);
    const message = err instanceof Error ? err.message : String(err);
    setState({ isApplying: false, progress: 0, error: message });
  }
}

/// Looks for updates while Dicty runs, and asks once about each new version. Only the
/// main window may call this. Returns a function that stops it.
export function startUpdateChecks(): () => void {
  let isStopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unlisten: (() => void) | undefined;
  let hasAskedForInstallError = false;

  /// After a failed installation Dicty is opened again, and says so on the Updates page.
  const showInstallError = async () => {
    try {
      const error = await engineApi.takeInstallError();
      hasAskedForInstallError = true;
      if (!error || state.isApplying) return;
      setState({ error });
      await invoke("open_main_page", { page: "updates" });
    } catch (err) {
      console.warn("Failed to read the result of the last update:", err);
    }
  };

  const check = async () => {
    if (!hasAskedForInstallError) await showInstallError();
    const info = await fetchUpdate();
    if (isStopped) return;
    timer = setTimeout(check, info ? CHECK_INTERVAL_MS : RETRY_INTERVAL_MS);
    // Development builds have an old version number, so they'd always ask.
    if (import.meta.env.DEV || !info?.has_update || !info.download_url || state.isApplying) return;
    if (localStorage.getItem(ANNOUNCED_KEY) === info.latest_version) return;
    localStorage.setItem(ANNOUNCED_KEY, info.latest_version);
    emit("dicty:update-available", { version: info.latest_version }).catch(() => {});
  };
  check();

  // The user said yes in the notice window.
  listen<{ version?: string }>("dicty:update-now", async ({ payload }) => {
    const info = await fetchUpdate();
    // A newer version came out since the notice. The Updates page, which is open now, offers it.
    if (info?.has_update && info.latest_version !== payload?.version) return;
    if (info?.has_update && info.download_url) applyUpdate(info.download_url, info.asset_name);
    else if (!info) setState({ error: "The update couldn't be started. Please try again." });
  }).then((stop) => {
    if (isStopped) stop();
    else unlisten = stop;
  });

  return () => {
    isStopped = true;
    clearTimeout(timer);
    unlisten?.();
  };
}

export function useUpdateState(): UpdateState {
  return useSyncExternalStore(subscribe, () => state);
}

export function useUpdateAvailable(): boolean {
  return useUpdateState().hasUpdate;
}
