// Dicty Audio Feedback Service
// Supports:
// 1. Built-in Windows Media Sounds (Speech On, Speech Off, Windows Ding, Chimes, etc.) via native PlaySoundW
// 2. Synthesized Studio Chimes via Web Audio API (zero external assets required)
// 3. Custom user-selected audio files (.wav, .mp3, .ogg, .m4a) via HTML5 Audio / Data URL

import { invoke } from "@tauri-apps/api/core";

export interface SystemSoundEntry {
  id: string;
  name: string;
  path: string;
}

export const DEFAULT_WINDOWS_SOUNDS: SystemSoundEntry[] = [
  { id: "Speech On", name: "Speech On (Recommended Start)", path: "C:\\Windows\\Media\\Speech On.wav" },
  { id: "Speech Off", name: "Speech Off (Recommended Stop)", path: "C:\\Windows\\Media\\Speech Off.wav" },
  { id: "Windows Ding", name: "Windows Ding", path: "C:\\Windows\\Media\\Windows Ding.wav" },
  { id: "Windows Notify", name: "Windows Notify", path: "C:\\Windows\\Media\\Windows Notify.wav" },
  { id: "Windows Generic", name: "Windows Generic Notification", path: "C:\\Windows\\Media\\Windows Notify System Generic.wav" },
  { id: "Navigation Start", name: "Navigation Start", path: "C:\\Windows\\Media\\Windows Navigation Start.wav" },
  { id: "Hardware Insert", name: "Hardware Insert", path: "C:\\Windows\\Media\\Windows Hardware Insert.wav" },
  { id: "Hardware Remove", name: "Hardware Remove", path: "C:\\Windows\\Media\\Windows Hardware Remove.wav" },
  { id: "Chimes", name: "Chimes", path: "C:\\Windows\\Media\\chimes.wav" },
  { id: "Chord", name: "Chord", path: "C:\\Windows\\Media\\chord.wav" },
  { id: "Ding", name: "Ding", path: "C:\\Windows\\Media\\ding.wav" },
  { id: "Notify", name: "Notify", path: "C:\\Windows\\Media\\notify.wav" },
  { id: "Tada", name: "Tada", path: "C:\\Windows\\Media\\tada.wav" },
  { id: "Speech Sleep", name: "Speech Sleep", path: "C:\\Windows\\Media\\Speech Sleep.wav" },
  { id: "Windows Balloon", name: "Windows Balloon", path: "C:\\Windows\\Media\\Windows Balloon.wav" },
];

/// Sends the stored sound choices to the native layer, which plays the cues.
export async function syncStoredSoundConfig(): Promise<void> {
  const get = (key: string, fallback: string) => localStorage.getItem(key) || fallback;
  const generation = ++soundConfigGeneration;
  // One at a time, so that an older choice can't overwrite the file of a newer one.
  const paths = cueQueue.then(() => Promise.all([nativeCuePath("start"), nativeCuePath("stop")]));
  cueQueue = paths.catch(() => {});
  const [startPath, stopPath] = await paths;
  // A newer choice was made while this one was being prepared.
  if (generation !== soundConfigGeneration) return;
  await invoke("save_sound_config", {
    config: {
      sound_feedback: localStorage.getItem("dicty_sound_feedback") !== "false",
      sound_volume: getStoredVolume(),
      start_sound_type: get("dicty_start_sound_type", "Built-in"),
      start_sound_name: get("dicty_start_sound_name", "Speech On"),
      start_sound_path: startPath,
      stop_sound_type: get("dicty_stop_sound_type", "Built-in"),
      stop_sound_name: get("dicty_stop_sound_name", "Speech Off"),
      stop_sound_path: stopPath,
    },
  }).catch(() => {});
}

type Cue = "start" | "stop";

let soundConfigGeneration = 0;
let cueQueue: Promise<unknown> = Promise.resolve();

const DEFAULT_CUE_PATHS: Record<Cue, string> = {
  start: "C:\\Windows\\Media\\Speech On.wav",
  stop: "C:\\Windows\\Media\\Speech Off.wav",
};

const CUE_SAMPLE_RATE = 44100;
/// A cue is a short signal. Longer files are cut, so they can't run into the dictation.
const MAX_CUE_SECONDS = 5;

/// What each cue file holds now, so it is only written when the choice changes.
const writtenCues: Partial<Record<Cue, { source: string; path: string }>> = {};

/// The file the native layer plays. It can only play PCM WAV files, so chimes
/// and files the user picked are converted first.
async function nativeCuePath(cue: Cue): Promise<string> {
  const type = localStorage.getItem(`dicty_${cue}_sound_type`) || "Built-in";
  const data = localStorage.getItem(`dicty_${cue}_sound_data`) || "";
  const builtIn = localStorage.getItem(`dicty_${cue}_sound_path`) || DEFAULT_CUE_PATHS[cue];
  if (type === "Built-in" || type === "None") return builtIn;

  const source = type === "Custom" ? data : "chime";
  if (!source) return DEFAULT_CUE_PATHS[cue];
  const written = writtenCues[cue];
  if (written?.source === source) return written.path;
  try {
    const samples = type === "Custom" ? await decodeCue(data) : await renderChime(cue);
    const path = await invoke<string>("save_cue_sound", encodeWav(samples), { headers: { cue } });
    writtenCues[cue] = { source, path };
    return path;
  } catch (err) {
    console.warn(`Failed to prepare the ${cue} sound:`, err);
    return DEFAULT_CUE_PATHS[cue];
  }
}

async function decodeCue(dataUrl: string): Promise<Float32Array> {
  const bytes = await (await fetch(dataUrl)).arrayBuffer();
  const decoded = await new OfflineAudioContext(1, 1, CUE_SAMPLE_RATE).decodeAudioData(bytes);
  const length = Math.min(decoded.length, CUE_SAMPLE_RATE * MAX_CUE_SECONDS);
  const mono = new Float32Array(length);
  for (let channel = 0; channel < decoded.numberOfChannels; channel++) {
    const samples = decoded.getChannelData(channel);
    for (let i = 0; i < length; i++) mono[i] += samples[i] / decoded.numberOfChannels;
  }
  return mono;
}

async function renderChime(cue: Cue): Promise<Float32Array> {
  const ctx = new OfflineAudioContext(1, Math.round(CUE_SAMPLE_RATE * 0.4), CUE_SAMPLE_RATE);
  scheduleChime(ctx, cue, 1);
  return (await ctx.startRendering()).getChannelData(0);
}

/// 16-bit mono PCM.
function encodeWav(samples: Float32Array): Uint8Array {
  const view = new DataView(new ArrayBuffer(44 + samples.length * 2));
  const text = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, CUE_SAMPLE_RATE, true);
  view.setUint32(28, CUE_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, i) => {
    view.setInt16(44 + i * 2, Math.max(-1, Math.min(1, sample)) * 0x7fff, true);
  });
  return new Uint8Array(view.buffer);
}

let audioCtx: AudioContext | null = null;
let lastStartSoundTime = 0;
let lastStopSoundTime = 0;

function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  if (!audioCtx) {
    const AudioContextClass = window.AudioContext || (window as any).webkitAudioContext;
    if (AudioContextClass) {
      audioCtx = new AudioContextClass();
    }
  }
  if (audioCtx && audioCtx.state === "suspended") {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

export function getStoredVolume(): number {
  if (typeof window === "undefined") return 70;
  const raw = localStorage.getItem("dicty_sound_volume");
  if (raw !== null) {
    const parsed = parseInt(raw, 10);
    if (!isNaN(parsed) && parsed >= 0 && parsed <= 100) return parsed;
  }
  return 70;
}

/**
 * Ascending chime for the start: C5 (523Hz) -> G5 (784Hz).
 * Descending chime for the stop: G5 (784Hz) -> E5 (659Hz) -> C5 (523Hz).
 */
const CHIMES: Record<Cue, { gain: number; notes: { freq: number; delay: number; duration: number }[] }> = {
  start: {
    gain: 0.22,
    notes: [
      { freq: 523.25, delay: 0, duration: 0.12 },
      { freq: 783.99, delay: 0.08, duration: 0.22 },
    ],
  },
  stop: {
    gain: 0.18,
    notes: [
      { freq: 783.99, delay: 0, duration: 0.09 },
      { freq: 659.25, delay: 0.06, duration: 0.09 },
      { freq: 523.25, delay: 0.12, duration: 0.22 },
    ],
  },
};

function scheduleChime(ctx: BaseAudioContext, cue: Cue, volume: number) {
  const { gain: level, notes } = CHIMES[cue];
  notes.forEach(({ freq, delay, duration }) => {
    const time = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = "sine";
    osc.frequency.setValueAtTime(freq, time);

    gain.gain.setValueAtTime(0.001, time);
    gain.gain.exponentialRampToValueAtTime(level * volume, time + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, time + duration);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(time);
    osc.stop(time + duration);
  });
}

function playChime(cue: Cue, volPercent?: number) {
  const ctx = getAudioContext();
  const vol = (volPercent ?? getStoredVolume()) / 100;
  if (ctx && vol > 0) scheduleChime(ctx, cue, vol);
}

export function playSynthesizedStartChime(volPercent?: number) {
  playChime("start", volPercent);
}

export function playSynthesizedStopChime(volPercent?: number) {
  playChime("stop", volPercent);
}

/**
 * Fetches all available system sounds from Windows Media directory via Tauri,
 * falling back to the curated default catalog.
 */
export async function getAvailableSystemSounds(): Promise<SystemSoundEntry[]> {
  try {
    const systemSounds = await invoke<SystemSoundEntry[]>("get_available_system_sounds");
    if (systemSounds && systemSounds.length > 0) {
      // Prioritize Speech On and Speech Off at top of list
      const prioritized = ["Speech On", "Speech Off", "Windows Ding", "Windows Notify", "chimes", "chord", "ding", "notify", "tada"];
      return [...systemSounds].sort((a, b) => {
        const indexA = prioritized.indexOf(a.id);
        const indexB = prioritized.indexOf(b.id);
        if (indexA !== -1 && indexB !== -1) return indexA - indexB;
        if (indexA !== -1) return -1;
        if (indexB !== -1) return 1;
        return a.name.localeCompare(b.name);
      });
    }
  } catch (err) {
    console.debug("Native get_available_system_sounds unavailable, using default catalog:", err);
  }
  return DEFAULT_WINDOWS_SOUNDS;
}

/**
 * Previews any selected sound configuration immediately in the UI.
 */
export async function playSoundPreview(
  type: string,
  _name: string,
  path: string,
  dataUrl?: string,
  isStopSound: boolean = false,
  volPercent?: number
) {
  if (type === "None") {
    return;
  }

  const vol = volPercent ?? getStoredVolume();
  if (vol <= 0) return;

  if (type === "Synthesized") {
    if (isStopSound) {
      playSynthesizedStopChime(vol);
    } else {
      playSynthesizedStartChime(vol);
    }
    return;
  }

  if (type === "Custom") {
    if (dataUrl) {
      try {
        const audio = new Audio(dataUrl);
        audio.volume = (vol / 100) * 0.85;
        await audio.play();
        return;
      } catch (e) {
        console.warn("Failed to play custom audio dataUrl:", e);
      }
    }
    if (path) {
      try {
        await invoke("play_system_sound", { path, volume: vol });
        return;
      } catch (e) {
        console.warn("Failed to play custom audio path natively:", e);
      }
    }
    // Fallback if custom file failed
    if (isStopSound) playSynthesizedStopChime(vol);
    else playSynthesizedStartChime(vol);
    return;
  }

  // Built-in system sound
  if (path) {
    try {
      await invoke("play_system_sound", { path, volume: vol });
      return;
    } catch (e) {
      console.debug("play_system_sound via Tauri failed, falling back to Web Audio:", e);
    }
  }

  // Fallback to Web Audio synthesis
  if (isStopSound) {
    playSynthesizedStopChime(vol);
  } else {
    playSynthesizedStartChime(vol);
  }
}

/**
 * Plays configured start recording sound.
 */
export function playStartSound() {
  if (typeof window === "undefined") return;
  if (localStorage.getItem("dicty_sound_feedback") === "false") {
    return;
  }

  const now = Date.now();
  if (now - lastStartSoundTime < 250) {
    return; // Debounce rapid triggers
  }
  lastStartSoundTime = now;

  const vol = getStoredVolume();
  invoke("play_dictation_sound", { isStart: true, volume: vol }).catch(() => {
    // Fallback if running outside Tauri
    const type = localStorage.getItem("dicty_start_sound_type") || "Built-in";
    const name = localStorage.getItem("dicty_start_sound_name") || "Speech On";
    const path = localStorage.getItem("dicty_start_sound_path") || "C:\\Windows\\Media\\Speech On.wav";
    const dataUrl = localStorage.getItem("dicty_start_sound_data") || "";
    playSoundPreview(type, name, path, dataUrl, false, vol);
  });
}

/**
 * Plays configured stop recording sound.
 */
export function playStopSound() {
  if (typeof window === "undefined") return;
  if (localStorage.getItem("dicty_sound_feedback") === "false") {
    return;
  }

  const now = Date.now();
  if (now - lastStopSoundTime < 250) {
    return; // Debounce rapid triggers
  }
  lastStopSoundTime = now;

  const vol = getStoredVolume();
  invoke("play_dictation_sound", { isStart: false, volume: vol }).catch(() => {
    // Fallback if running outside Tauri
    const type = localStorage.getItem("dicty_stop_sound_type") || "Built-in";
    const name = localStorage.getItem("dicty_stop_sound_name") || "Speech Off";
    const path = localStorage.getItem("dicty_stop_sound_path") || "C:\\Windows\\Media\\Speech Off.wav";
    const dataUrl = localStorage.getItem("dicty_stop_sound_data") || "";
    playSoundPreview(type, name, path, dataUrl, true, vol);
  });
}
