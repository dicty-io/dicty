// How Dicty sits on the desktop: taskbar button and place of the recording
// overlay. Stored in localStorage and applied by the native layer.

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export type OverlayDock = "bottom" | "top" | "freeform";

const TASKBAR_KEY = "dicty_show_in_taskbar";
const DOCK_KEY = "overlayDockPosition";
const ORIGIN_KEY = "dicty_overlay_origin";

export function getShowInTaskbar(): boolean {
  return localStorage.getItem(TASKBAR_KEY) !== "false";
}

export function setShowInTaskbar(show: boolean): void {
  localStorage.setItem(TASKBAR_KEY, String(show));
  invoke("set_show_in_taskbar", { show }).catch((err) => {
    console.warn("Failed to change the taskbar button:", err);
  });
}

export function getOverlayDock(): OverlayDock {
  const stored = localStorage.getItem(DOCK_KEY);
  return stored === "top" || stored === "freeform" ? stored : "bottom";
}

function applyOverlayDock(): void {
  const [x, y] = (localStorage.getItem(ORIGIN_KEY) || "").split(",").map(Number);
  const hasOrigin = Number.isInteger(x) && Number.isInteger(y);
  invoke("set_overlay_placement", {
    dock: getOverlayDock(),
    x: hasOrigin ? x : null,
    y: hasOrigin ? y : null,
  }).catch(() => {});
}

export function setOverlayDock(dock: OverlayDock): void {
  localStorage.setItem(DOCK_KEY, dock);
  applyOverlayDock();
}

/// Applies the stored choices. Call once, from the main window.
export function startDesktopSettingsSync(): () => void {
  invoke("set_show_in_taskbar", { show: getShowInTaskbar() }).catch(() => {});
  applyOverlayDock();

  let stopped = false;
  let unlisten: (() => void) | null = null;
  // Dragging the overlay switches it to the place where it was dropped.
  listen<{ x: number; y: number }>("dicty:overlay-moved", (event) => {
    localStorage.setItem(ORIGIN_KEY, `${event.payload.x},${event.payload.y}`);
    localStorage.setItem(DOCK_KEY, "freeform");
    window.dispatchEvent(new Event("storage"));
  }).then(
    (fn) => {
      if (stopped) fn();
      else unlisten = fn;
    },
    () => {}
  );
  return () => {
    stopped = true;
    unlisten?.();
  };
}
