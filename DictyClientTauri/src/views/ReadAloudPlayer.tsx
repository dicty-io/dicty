import React, { useCallback, useEffect, useRef, useState } from "react";
import { Loader2, Pause, Play, X } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { engineFetch } from "../services/engineClient";
import {
  readAloudSettings,
  useReadAloudSettings,
  type ReadAloudRequest,
  type ReadAloudStatus,
} from "../services/readAloud";
import { isVoiceInstalled } from "../services/ttsVoices";

const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
const ORIGIN_KEY = "dicty_player_origin";
/// Long texts take a while, but the user should hear about an engine that hangs.
const TIMEOUT_MS = 180_000;

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

/// "silero:ru_xenia" and "af_heart" are called Xenia and Heart.
function voiceName(id: string): string {
  const name = id.replace(/^silero:/, "").replace(/^[a-z]{2}_/, "").replace(/_/g, " ");
  return name.charAt(0).toUpperCase() + name.slice(1);
}

function showPlayer() {
  const [x, y] = (localStorage.getItem(ORIGIN_KEY) || "").split(",").map(Number);
  const hasOrigin = Number.isInteger(x) && Number.isInteger(y);
  invoke("set_player_visible", {
    visible: true,
    x: hasOrigin ? x : null,
    y: hasOrigin ? y : null,
  }).catch(() => {});
}

function hidePlayer() {
  invoke<[number, number] | null>("set_player_visible", { visible: false, x: null, y: null })
    .then((origin) => {
      if (Array.isArray(origin)) localStorage.setItem(ORIGIN_KEY, origin.join(","));
    })
    .catch(() => {});
}

async function describeFailure(response: Response | null, voices: string[]): Promise<string> {
  for (const voice of voices) {
    if ((await isVoiceInstalled(voice)) === false) {
      return `The voice ${voiceName(voice)} isn't downloaded yet. You can get it on the Text to Voice page.`;
    }
  }
  if (!response) return "Dicty's engine didn't answer, so the text can't be read aloud. Please try again.";
  const detail = await response
    .json()
    .then((body) => (typeof body?.detail === "string" ? body.detail : ""))
    .catch(() => "");
  return `The text can't be read aloud. ${detail || `The engine answered with error ${response.status}.`}`;
}

/// The small player that floats over other apps while Dicty reads something aloud,
/// after FloatingAudioHUD of the macOS app. All read-aloud audio plays here.
export const ReadAloudPlayer: React.FC = () => {
  const settings = useReadAloudSettings();
  const [status, setStatus] = useState<ReadAloudStatus>("idle");
  const [label, setLabel] = useState("");
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioUrlRef = useRef<string | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const statusRef = useRef<ReadAloudStatus>("idle");
  const isRecordingRef = useRef(false);
  /// The speed is already in the audio. Only a change after that is added on top.
  const renderedSpeedRef = useRef(1);

  const change = useCallback((next: ReadAloudStatus) => {
    statusRef.current = next;
    setStatus(next);
    emit("dicty:read-aloud-state", { status: next }).catch(() => {});
  }, []);

  const clearAudio = useCallback(() => {
    requestRef.current?.abort();
    requestRef.current = null;
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
    }
    if (audioUrlRef.current) URL.revokeObjectURL(audioUrlRef.current);
    audioUrlRef.current = null;
    setTime(0);
    setDuration(0);
  }, []);

  const stop = useCallback(() => {
    clearAudio();
    change("idle");
    hidePlayer();
  }, [change, clearAudio]);

  const speak = useCallback(
    async ({ text, voice }: ReadAloudRequest) => {
      if (!text?.trim()) return;
      clearAudio();
      const { blending, blendVoice, blendRatio, ...options } = readAloudSettings.get();
      const mainVoice = voice || options.voice;
      const isBlend = !voice && blending && options.engine === "kokoro" && blendVoice !== mainVoice;
      const controller = new AbortController();
      requestRef.current = controller;
      setLabel(isBlend ? `${voiceName(mainVoice)} + ${voiceName(blendVoice)}` : voiceName(mainVoice));
      change("generating");
      showPlayer();

      const fail = async (response: Response | null) => {
        const message = await describeFailure(response, isBlend ? [mainVoice, blendVoice] : [mainVoice]);
        if (requestRef.current !== controller) return;
        stop();
        emit("dicty:backend-error", { error: message }).catch(() => {});
      };
      const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
      let response: Response | null = null;
      try {
        response = await engineFetch("/tts/speak", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            text,
            voice: mainVoice,
            ...(isBlend ? { blend_voice: blendVoice, blend_ratio: blendRatio } : {}),
            speed: options.speed,
            expressiveness: options.expressiveness,
            sentence_pause: options.sentencePause,
            clause_pause: options.clausePause,
            // Incognito keeps nothing on disk.
            save_record: options.saveRecordings && localStorage.getItem("dicty_incognito") !== "true",
          }),
        });
        if (!response.ok) {
          await fail(response);
          return;
        }
        const blob = await response.blob();
        const audio = audioRef.current;
        if (requestRef.current !== controller || !audio) return;
        audioUrlRef.current = URL.createObjectURL(blob);
        renderedSpeedRef.current = options.speed;
        audio.src = audioUrlRef.current;
        // The new source has reset the rate to the old default.
        audio.defaultPlaybackRate = readAloudSettings.get().speed / options.speed;
        audio.playbackRate = audio.defaultPlaybackRate;
        // The microphone would record the voice. It waits until the user presses play.
        if (isRecordingRef.current) {
          change("paused");
          return;
        }
        await audio.play().catch((err) => {
          // A recording that started right now paused it.
          if (err?.name !== "AbortError") throw err;
          if (requestRef.current === controller) change("paused");
        });
      } catch (err) {
        // A newer request, or the user, stopped this one.
        if (requestRef.current !== controller) return;
        console.warn("Failed to read aloud:", err);
        await fail(null);
      } finally {
        clearTimeout(timeout);
      }
    },
    [change, clearAudio, stop]
  );

  useEffect(() => {
    let stopped = false;
    const unlisteners: (() => void)[] = [];
    const on = <T,>(event: string, handler: (payload: T) => void) => {
      listen<T>(event, (e) => handler(e.payload)).then(
        (unlisten) => {
          if (stopped) unlisten();
          else unlisteners.push(unlisten);
        },
        () => {}
      );
    };
    on<ReadAloudRequest>("dicty:read-aloud", speak);
    on<null>("dicty:read-aloud-stop", stop);
    on<null>("dicty:read-aloud-state-request", () => change(statusRef.current));
    // Otherwise the microphone picks up the voice. The start may still fail, so only
    // the engine's own report below keeps the next text from playing.
    on<null>("dicty:recording-starting", () => audioRef.current?.pause());
    on<{ is_recording?: boolean }>("dicty:recording-state-changed", (payload) => {
      if (typeof payload?.is_recording !== "boolean") return;
      isRecordingRef.current = payload.is_recording;
      if (payload.is_recording) audioRef.current?.pause();
    });
    return () => {
      stopped = true;
      unlisteners.forEach((unlisten) => unlisten());
    };
  }, [change, speak, stop]);

  useEffect(() => {
    if (audioRef.current) audioRef.current.playbackRate = settings.speed / renderedSpeedRef.current;
  }, [settings.speed]);

  // The audio reports its position only four times a second.
  useEffect(() => {
    if (status !== "playing") return;
    const timer = setInterval(() => setTime(audioRef.current?.currentTime ?? 0), 100);
    return () => clearInterval(timer);
  }, [status]);

  const seek = (seconds: number) => {
    if (audioRef.current) audioRef.current.currentTime = seconds;
    setTime(seconds);
  };
  const togglePlay = () => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.paused) audio.play().catch(() => {});
    else audio.pause();
  };
  const nextSpeed = SPEEDS.find((speed) => speed > settings.speed + 0.001) ?? SPEEDS[0];
  const progress = duration > 0 ? Math.min(100, (time / duration) * 100) : 0;
  const isGenerating = status === "generating";

  return (
    <div className="w-screen h-screen p-1.5 select-none">
      <audio
        ref={audioRef}
        onPlay={() => change("playing")}
        onPause={(event) => {
          if (audioUrlRef.current && !event.currentTarget.ended) change("paused");
        }}
        onLoadedMetadata={(event) => setDuration(event.currentTarget.duration)}
        onEnded={stop}
        className="hidden"
      />
      <div
        data-tauri-drag-region
        className="h-full flex items-center gap-2.5 px-3.5 rounded-full border border-white/25 text-white"
        style={{ backgroundColor: "rgba(31, 36, 46, 0.97)" }}
      >
        {isGenerating ? (
          <Loader2 className="w-4 h-4 mx-1.5 animate-spin text-white/80 shrink-0" />
        ) : (
          <button
            type="button"
            onClick={togglePlay}
            aria-label={status === "paused" ? "Resume" : "Pause"}
            title={status === "paused" ? "Resume" : "Pause"}
            className="w-7 h-7 rounded-full bg-white/20 hover:bg-white/30 flex items-center justify-center shrink-0 transition"
          >
            {status === "paused" ? (
              <Play className="w-3.5 h-3.5 fill-current" />
            ) : (
              <Pause className="w-3.5 h-3.5 fill-current" />
            )}
          </button>
        )}

        <div className="flex-1 min-w-0" data-tauri-drag-region>
          <input
            type="range"
            min={0}
            max={duration || 1}
            step={0.05}
            value={Math.min(time, duration || 1)}
            disabled={isGenerating}
            onChange={(event) => seek(Number(event.target.value))}
            aria-label="Position"
            aria-valuetext={`${formatTime(time)} of ${formatTime(duration)}`}
            className="player-timeline block w-full"
            style={{ "--progress": `${progress}%` } as React.CSSProperties}
          />
          <div
            data-tauri-drag-region
            className="flex justify-between gap-2 mt-0.5 text-[10px] leading-tight text-white/65 tabular-nums"
          >
            <span className="text-white/90 pointer-events-none">{formatTime(time)}</span>
            <span className="truncate pointer-events-none">{isGenerating ? `Preparing ${label}…` : label}</span>
            <span className="pointer-events-none">{formatTime(duration)}</span>
          </div>
        </div>

        <button
          type="button"
          onClick={() => readAloudSettings.update({ speed: nextSpeed })}
          title={`Speed. Click for ${nextSpeed}x.`}
          aria-label={`Speed ${settings.speed}x. Change to ${nextSpeed}x.`}
          className="min-w-[38px] px-1.5 py-1 rounded-md bg-white/10 hover:bg-white/20 text-[11px] font-bold text-white/85 tabular-nums shrink-0 transition"
        >
          {settings.speed}x
        </button>
        <button
          type="button"
          onClick={stop}
          aria-label="Stop reading"
          title="Stop reading"
          className="w-6 h-6 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center text-white/75 shrink-0 transition"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
};
