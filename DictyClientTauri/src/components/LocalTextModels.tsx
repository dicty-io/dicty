import React, { useCallback, useEffect, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, Circle, Download, Trash2, X } from "lucide-react";
import { engineFetch } from "../services/engineClient";
import { modesStore, useModesStore } from "../services/modesStore";
import { setTextModel, useTextModel } from "../services/textModel";

interface LocalModel {
  id: string;
  name: string;
  tag: string;
  description: string;
  size_bytes: number;
  approx_ram: string;
  downloaded: boolean;
  is_active: boolean;
}

interface AddonStatus {
  installed: boolean;
  installing: boolean;
  stage: string;
  progress: number;
  downloaded_bytes: number;
  total_bytes: number;
  error: string | null;
  target_model_id?: string;
  available_models: LocalModel[];
}

const POLL_MS = 700;

function formatSize(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}

const STAGES: Record<string, string> = {
  starting: "Starting",
  cancelling: "Cancelling",
};

/// The text models that run on this PC: download, choose and delete them. Dicty uses
/// them for cleanup and modes when AI runs "On this PC".
export const LocalTextModels: React.FC = () => {
  const [status, setStatus] = useState<AddonStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const isShownRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wasInstallingRef = useRef(false);
  const { provider } = useTextModel();
  const isLocal = useModesStore().capabilities?.ai_location === "local" || provider === "local";

  const refresh = useCallback(async () => {
    if (timerRef.current) clearTimeout(timerRef.current);
    let next: AddonStatus | null = null;
    try {
      const response = await engineFetch("/addons/local-llm/status");
      if (response.ok) next = await response.json();
    } catch {
      // The engine is still starting.
    }
    if (!isShownRef.current) return;
    if (next) {
      setStatus(next);
      if (wasInstallingRef.current && !next.installing) {
        setError(next.error);
        const target = next.target_model_id;
        // The engine switched to the model that was just downloaded.
        if (!next.error && target && next.available_models.some((model) => model.id === target && model.is_active)) {
          setTextModel({ provider: "local", model: target });
        }
        modesStore.refresh().catch(() => {});
      }
      wasInstallingRef.current = next.installing;
    }
    if (!next || next.installing) timerRef.current = setTimeout(refresh, next ? POLL_MS : 2000);
  }, []);

  useEffect(() => {
    isShownRef.current = true;
    refresh();
    return () => {
      isShownRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [refresh]);

  const send = async (path: string, method: string, body?: object): Promise<boolean> => {
    setError(null);
    let failure = "Dicty's engine didn't answer. Please try again.";
    let isDone = false;
    try {
      const response = await engineFetch(path, {
        method,
        ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
      });
      isDone = response.ok;
      if (!isDone) failure = (await response.json().catch(() => null))?.detail || failure;
    } catch {
      // Reported below.
    }
    // An install that didn't start has no result to wait for.
    if (!isDone && path.endsWith("/install")) wasInstallingRef.current = false;
    await refresh();
    if (!isDone) setError(failure);
    return isDone;
  };

  const choose = async (model: LocalModel) => {
    if (await send("/addons/local-llm/models/select", "POST", { model_id: model.id })) {
      setTextModel({ provider: "local", model: model.id });
    }
  };

  const remove = async (model: LocalModel) => {
    setConfirmDelete(null);
    await send(`/addons/local-llm/models/${encodeURIComponent(model.id)}`, "DELETE");
    modesStore.refresh().catch(() => {});
  };

  if (!status) {
    return <p className="px-2 py-3 text-xs text-white/50">Waiting for Dicty&apos;s engine to list the models…</p>;
  }

  return (
    <div className="space-y-1.5">
      {error && (
        <div
          role="alert"
          className="mx-1 p-2.5 rounded-lg bg-red-500/10 border border-red-500/30 flex items-center gap-2 text-[11px] text-red-300"
        >
          <AlertCircle className="w-3.5 h-3.5 shrink-0" />
          <span className="flex-1 break-words min-w-0">{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label="Close" className="p-0.5 hover:opacity-70">
            <X className="w-3 h-3" />
          </button>
        </div>
      )}

      {status.available_models.map((model) => {
        const isInUse = isLocal && model.is_active;
        const isDownloading = status.installing && status.target_model_id === model.id;
        return (
          <div
            key={model.id}
            className={`rounded-lg border transition ${
              isInUse ? "bg-[#278C40]/20 border-[#278C40]/40" : "border-transparent hover:bg-white/[0.04]"
            }`}
          >
            <div className="flex items-center gap-2 pr-2">
              <button
                type="button"
                aria-pressed={isInUse}
                disabled={!model.downloaded || isInUse}
                onClick={() => choose(model)}
                className="flex-1 min-w-0 flex items-center gap-2.5 px-2.5 py-2 text-left"
              >
                {isInUse ? (
                  <CheckCircle2 className="w-4 h-4 text-[#87B996] shrink-0" />
                ) : (
                  <Circle className={`w-4 h-4 shrink-0 ${model.downloaded ? "text-white/40" : "text-white/15"}`} />
                )}
                <span className="min-w-0">
                  <span className="flex items-center gap-2 text-xs font-semibold text-white">
                    {model.name}
                    <span className="px-1.5 py-0.5 rounded bg-white/[0.06] text-[9px] font-semibold text-white/60">
                      {model.tag}
                    </span>
                  </span>
                  <span className="block text-[11px] text-white/50 leading-snug mt-0.5">{model.description}</span>
                </span>
              </button>
              <span className="text-[10px] text-white/50 text-right whitespace-nowrap tabular-nums">
                {formatSize(model.size_bytes)}
                <span className="block text-white/40">{model.approx_ram} RAM</span>
              </span>
              <div className="w-[92px] flex justify-end">
                {isDownloading ? (
                  <button
                    type="button"
                    onClick={() => send("/addons/local-llm/cancel", "POST")}
                    className="px-2 py-1 rounded-lg bg-white/[0.06] hover:bg-white/10 text-[11px] text-white/80 transition"
                  >
                    Cancel
                  </button>
                ) : !model.downloaded ? (
                  <button
                    type="button"
                    disabled={status.installing}
                    onClick={() => {
                      wasInstallingRef.current = true;
                      send("/addons/local-llm/install", "POST", { model_id: model.id });
                    }}
                    className="flex items-center gap-1.5 px-2 py-1 rounded-lg bg-white/[0.06] hover:bg-white/10 disabled:opacity-40 text-[11px] font-medium text-white/85 transition"
                  >
                    <Download className="w-3 h-3" />
                    Download
                  </button>
                ) : confirmDelete === model.id ? (
                  <button
                    type="button"
                    autoFocus
                    onBlur={() => setConfirmDelete(null)}
                    onClick={() => remove(model)}
                    className="px-2 py-1 rounded-lg bg-red-500/20 text-red-300 text-[11px] font-medium"
                  >
                    Delete it?
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDelete(model.id)}
                    title="Delete to free disk space"
                    aria-label={`Delete ${model.name}`}
                    className="p-1.5 rounded-lg text-white/40 hover:text-white hover:bg-white/10 transition"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>
            {isDownloading && (
              <div className="px-2.5 pb-2 space-y-1" role="status">
                <div className="h-1 rounded-full bg-white/10 overflow-hidden">
                  <div
                    className="h-full rounded-full bg-[#87B996] transition-all"
                    style={{ width: `${Math.max(2, Math.round(status.progress * 100))}%` }}
                  />
                </div>
                <div className="flex justify-between text-[10px] text-white/55 tabular-nums">
                  <span>{STAGES[status.stage] || "Downloading"}…</span>
                  <span>
                    {formatSize(status.downloaded_bytes)} of {formatSize(status.total_bytes)}
                  </span>
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};
