import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertCircle, BookA, CloudAlert, DownloadCloud, Sparkles } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { engineApi } from "../services/engineApi";
import type { CloudFallback } from "../services/speechModel";
import { ALL_SPEECH_RECOGNITION_MODELS, getStoredProfiles } from "../types/profiles";

type Notice =
  | { kind: "error"; message: string }
  | { kind: "cloud"; fallback: CloudFallback }
  | { kind: "app_rule"; appId: string; appName: string; modeId: string }
  | { kind: "vocabulary"; heard: string; corrected: string }
  | { kind: "learning_offer" }
  | { kind: "update"; version: string };

/// How long an unanswered notice stays. The cloud one explains a setup problem.
const VISIBLE_MS: Record<Notice["kind"], number> = {
  error: 8000,
  cloud: 20000,
  app_rule: 15000,
  vocabulary: 15000,
  learning_offer: 15000,
  update: 30000,
};

const PROVIDER_NAMES: Record<string, string> = {
  deepgram: "Deepgram",
  groq: "Groq",
  elevenlabs: "ElevenLabs",
};

/// Questions wait until the user is done dictating. Problems are shown at once.
const isQuestion = (notice: Notice) => notice.kind !== "error" && notice.kind !== "cloud";

function modelName(id: string | undefined, fallback: string): string {
  if (!id) return fallback;
  return ALL_SPEECH_RECOGNITION_MODELS.find((model) => model.id === id)?.name || id;
}

function cloudMessage({ model, model_name, reason, provider, local_model }: CloudFallback): string {
  const cloud = model_name || modelName(model, "The cloud model");
  const local = modelName(local_model, "a local model");
  if (reason === "not_logged_in") {
    return `${cloud} needs Dicty Cloud: sign in to use it. Using ${local} on this PC until then.`;
  }
  if (reason === "no_api_key") {
    const name = provider ? PROVIDER_NAMES[provider] || provider : "";
    const key = name ? `a key from ${name}` : "an API key";
    return `${cloud} needs ${key} or a Dicty Cloud sign-in. Using ${local} on this PC until then.`;
  }
  return `${cloud} didn't respond, so this dictation used ${local} on this PC.`;
}

const PrimaryButton: React.FC<{ onClick: () => void; children: React.ReactNode }> = (props) => (
  <button
    type="button"
    onClick={props.onClick}
    className="px-3 py-1 rounded-full bg-[#5D6658] hover:brightness-110 text-white text-[11px] font-semibold whitespace-nowrap transition"
  >
    {props.children}
  </button>
);

const SecondaryButton: React.FC<{ onClick: () => void; children: React.ReactNode }> = (props) => (
  <button
    type="button"
    onClick={props.onClick}
    className="px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/20 text-white/85 text-[11px] font-medium whitespace-nowrap transition"
  >
    {props.children}
  </button>
);

const QuietButton: React.FC<{ onClick: () => void; children: React.ReactNode }> = (props) => (
  <button
    type="button"
    onClick={props.onClick}
    className="px-1.5 py-1 text-white/60 hover:text-white text-[11px] whitespace-nowrap transition"
  >
    {props.children}
  </button>
);

/// The small window at the top of the screen for problems and questions, after the
/// banners of the macOS app. It shows one notice at a time.
export const NoticeView: React.FC = () => {
  const [current, setCurrent] = useState<Notice | null>(null);
  const currentRef = useRef<Notice | null>(null);
  const queueRef = useRef<Notice[]>([]);
  const isBusyRef = useRef(false);
  const windowRef = useRef<Promise<unknown>>(Promise.resolve());
  const isSavingRef = useRef(false);
  const shownCloudRef = useRef(new Set<string>());
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [isHovered, setIsHovered] = useState(false);

  const show = useCallback((notice: Notice | null) => {
    currentRef.current = notice;
    setCurrent(notice);
    setIsHovered(false);
    if (notice?.kind === "learning_offer") {
      // Asked only once, whatever the answer is.
      emit("dicty:learning-answer", {}).catch(() => {});
    }
  }, []);

  const showNext = useCallback(() => {
    const queue = queueRef.current;
    const index = queue.findIndex((notice) => !isBusyRef.current || !isQuestion(notice));
    show(index >= 0 ? queue.splice(index, 1)[0] : null);
  }, [show]);

  const add = useCallback(
    (notice: Notice) => {
      const queue = queueRef.current;
      const shown = currentRef.current;
      if (!isQuestion(notice)) {
        // A question that a problem pushes aside comes back afterwards.
        if (shown && isQuestion(shown)) queue.unshift(shown);
        show(notice);
        return;
      }
      // Only the latest question of each kind is still about what the user just did.
      queueRef.current = [...queue.filter((other) => other.kind !== notice.kind), notice];
      if (!shown || shown.kind === notice.kind) showNext();
    },
    [show, showNext]
  );

  useEffect(() => {
    let stopped = false;
    const unlisteners: (() => void)[] = [];
    const on = <T,>(event: string, handler: (payload: T) => void) => {
      listen<T>(event, (e) => handler(e.payload)).then((unlisten) => {
        if (stopped) unlisten();
        else unlisteners.push(unlisten);
      });
    };

    on<{ error?: string } | string>("dicty:backend-error", (payload) => {
      const message = typeof payload === "string" ? payload : payload?.error;
      add({ kind: "error", message: message || "Something went wrong. Please try again." });
    });
    on<CloudFallback>("dicty:cloud-fallback", (fallback) => {
      if (!fallback?.reason) return;
      const key = `${fallback.model}|${fallback.reason}`;
      if (!fallback.always && shownCloudRef.current.has(key)) return;
      shownCloudRef.current.add(key);
      add({ kind: "cloud", fallback });
    });
    on<{ app_id?: string; app_name?: string; mode_id?: string }>("dicty:app-rule-suggestion", (p) => {
      if (p?.app_id && p.mode_id) {
        add({ kind: "app_rule", appId: p.app_id, appName: p.app_name || p.app_id, modeId: p.mode_id });
      }
    });
    on<{ heard?: string; corrected?: string }>("dicty:vocabulary-suggestion", (p) => {
      if (p?.heard && p.corrected) add({ kind: "vocabulary", heard: p.heard, corrected: p.corrected });
    });
    on<null>("dicty:learning-offer", () => add({ kind: "learning_offer" }));
    on<{ version?: string }>("dicty:update-available", (p) => {
      if (p?.version) add({ kind: "update", version: p.version });
    });
    // Turning learning off also withdraws what it wanted to suggest.
    on<null>("dicty:learning-stopped", () => {
      queueRef.current = queueRef.current.filter((notice) => notice.kind !== "vocabulary");
      if (currentRef.current?.kind === "vocabulary") showNext();
    });
    on<{ is_recording?: boolean; status?: string; error?: string }>("dicty:recording-state-changed", (p) => {
      const wasBusy = isBusyRef.current;
      isBusyRef.current = p?.is_recording === true || p?.status === "processing";
      if (isBusyRef.current && !wasBusy) {
        // An older problem says nothing about the new recording. Questions wait.
        const shown = currentRef.current;
        if (shown && isQuestion(shown)) queueRef.current.unshift(shown);
        show(null);
      } else if (p?.error) {
        console.warn("The recording failed:", p.error);
        add({ kind: "error", message: "The recording couldn't be processed. Please try again." });
      } else if (!isBusyRef.current && !currentRef.current) {
        showNext();
      }
    });

    return () => {
      stopped = true;
      unlisteners.forEach((unlisten) => unlisten());
    };
  }, [add, show, showNext]);

  // The window is as high as the text needs, and gone when there is nothing to say.
  useLayoutEffect(() => {
    const height = cardRef.current ? cardRef.current.offsetHeight + 12 : 0;
    // One after the other, so that a late "hide" can't close a newer notice.
    windowRef.current = windowRef.current
      .then(() => invoke("set_notice_visible", { visible: !!current, height }))
      .catch(() => {});
  }, [current]);

  useEffect(() => {
    if (!current || isHovered) return;
    const timer = setTimeout(showNext, VISIBLE_MS[current.kind]);
    return () => clearTimeout(timer);
  }, [current, isHovered, showNext]);

  if (!current) return null;

  const run = async (request: () => Promise<unknown>) => {
    if (isSavingRef.current) return;
    isSavingRef.current = true;
    try {
      await request();
      // Something else may have pushed the question aside in the meantime.
      queueRef.current = queueRef.current.filter((notice) => notice !== current);
      if (currentRef.current === current) showNext();
    } catch (err) {
      console.warn("Failed to save the answer:", err);
      // The question comes back after this, so the user can try again.
      add({ kind: "error", message: "Dicty couldn't save that. Please try again." });
    } finally {
      isSavingRef.current = false;
    }
  };
  const openPage = (page: string) => {
    invoke("open_main_page", { page }).catch(() => {});
    showNext();
  };

  let icon: React.ReactNode;
  let text: React.ReactNode;
  let actions: React.ReactNode;
  switch (current.kind) {
    case "error":
      icon = <AlertCircle className="w-4 h-4 text-red-400" />;
      text = current.message;
      actions = <QuietButton onClick={showNext}>OK</QuietButton>;
      break;
    case "cloud": {
      const { reason } = current.fallback;
      icon = <CloudAlert className="w-4 h-4 text-amber-400" />;
      text = cloudMessage(current.fallback);
      actions = (
        <>
          {reason === "not_logged_in" && (
            <PrimaryButton onClick={() => openPage("account")}>Sign in</PrimaryButton>
          )}
          {reason === "no_api_key" && (
            <>
              <SecondaryButton onClick={() => openPage("account")}>Sign in</SecondaryButton>
              <PrimaryButton onClick={() => openPage("api_keys")}>Add API key</PrimaryButton>
            </>
          )}
          <QuietButton onClick={showNext}>OK</QuietButton>
        </>
      );
      break;
    }
    case "app_rule": {
      const { appId, appName, modeId } = current;
      const mode = getStoredProfiles().find((profile) => profile.id === modeId)?.name || modeId;
      icon = <Sparkles className="w-4 h-4 text-amber-400" />;
      text = (
        <>
          Always use <strong>{mode}</strong> in {appName}?
        </>
      );
      actions = (
        <>
          <PrimaryButton onClick={() => run(() => engineApi.acceptAppRuleSuggestion(appId, modeId, appName))}>
            Yes
          </PrimaryButton>
          <SecondaryButton onClick={showNext}>Not now</SecondaryButton>
          <QuietButton onClick={() => run(() => engineApi.suppressAppRuleSuggestion(appId))}>
            Don't ask for this app
          </QuietButton>
        </>
      );
      break;
    }
    case "vocabulary": {
      const { heard, corrected } = current;
      icon = <BookA className="w-4 h-4 text-white/85" />;
      text = (
        <>
          Add <strong>{corrected}</strong> to Words? <span className="text-white/60">Heard “{heard}”</span>
        </>
      );
      actions = (
        <>
          <PrimaryButton onClick={() => run(() => engineApi.acceptLearnedWord(heard, corrected))}>Add</PrimaryButton>
          <SecondaryButton onClick={() => run(() => engineApi.dismissLearnedWord(heard, corrected, false))}>
            Not now
          </SecondaryButton>
          <QuietButton onClick={() => run(() => engineApi.dismissLearnedWord(heard, corrected, true))}>Never</QuietButton>
        </>
      );
      break;
    }
    case "learning_offer": {
      const answer = (enable: boolean) => {
        emit("dicty:learning-answer", { enable }).catch(() => {});
        showNext();
      };
      icon = <BookA className="w-4 h-4 text-white/85" />;
      text = "Learn misheard words when you fix them? Dicty reads only the text around what it typed.";
      actions = (
        <>
          <PrimaryButton onClick={() => answer(true)}>Turn on</PrimaryButton>
          <SecondaryButton onClick={() => answer(false)}>No thanks</SecondaryButton>
        </>
      );
      break;
    }
    case "update": {
      const { version } = current;
      const update = () => {
        emit("dicty:update-now", { version }).catch(() => {});
        // Shows the progress, and what went wrong if it fails.
        openPage("updates");
      };
      icon = <DownloadCloud className="w-4 h-4 text-white/85" />;
      text = (
        <>
          <strong>Dicty {current.version}</strong> is available. Your data is kept.
        </>
      );
      actions = (
        <>
          <PrimaryButton onClick={update}>Update now</PrimaryButton>
          <SecondaryButton onClick={showNext}>Later</SecondaryButton>
        </>
      );
      break;
    }
  }

  return (
    <div className="w-full p-1.5 select-none">
      <div
        ref={cardRef}
        role={current.kind === "error" ? "alert" : "status"}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        className="flex items-center gap-3 px-3.5 py-2.5 min-h-[48px] rounded-xl border border-white/15 text-white"
        style={{ backgroundColor: "rgba(24, 28, 34, 0.97)" }}
      >
        <span className="shrink-0">{icon}</span>
        <p className="flex-1 min-w-0 text-xs font-medium leading-snug line-clamp-3 break-words">{text}</p>
        <div className="flex items-center gap-1.5 shrink-0">{actions}</div>
      </div>
    </div>
  );
};
