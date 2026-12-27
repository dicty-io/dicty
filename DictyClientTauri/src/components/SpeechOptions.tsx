import React, { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { engineApi } from "../services/engineApi";
import { WHISPER_LANGUAGES } from "../views/ModelsView";

interface SpeechModel {
  id: string;
  name: string;
  category?: string;
  is_cloud?: boolean;
  is_downloaded?: boolean;
}

interface Props {
  modelId: string;
  onModelChange: (modelId: string) => void;
  language: string;
  onLanguageChange: (language: string) => void;
  disabled?: boolean;
}

const LABEL = "text-[11px] font-bold tracking-wider uppercase text-white/50 block";
const SELECT =
  "w-full bg-black/30 border border-white/10 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-[#5D6658] disabled:opacity-50";

const isEnglishOnly = (id: string) => id.endsWith(".en") || id === "distil-large-v3";

/// The speech model and spoken language for transcribing a recording or a file.
export const SpeechOptions: React.FC<Props> = ({
  modelId,
  onModelChange,
  language,
  onLanguageChange,
  disabled,
}) => {
  const [models, setModels] = useState<SpeechModel[]>([]);
  const activeId = localStorage.getItem("dicty_active_model") || "base.en";

  useEffect(() => {
    let isShown = true;
    engineApi
      .getModels()
      .then((res) => {
        const all: SpeechModel[] = res?.models || [];
        const usable = all.filter((model) => model.category !== "text" && (model.is_downloaded || model.is_cloud));
        usable.sort((a, b) => Number(!!a.is_cloud) - Number(!!b.is_cloud) || a.name.localeCompare(b.name));
        if (isShown) setModels(usable);
      })
      .catch(() => {});
    return () => {
      isShown = false;
    };
  }, []);

  const activeName = models.find((model) => model.id === activeId)?.name || activeId;
  const languageName = WHISPER_LANGUAGES.find((item) => item.code === language)?.name || language;
  const cannotHear = isEnglishOnly(modelId || activeId) && language !== "en" && language !== "auto";

  return (
    <div className="space-y-3 p-3 rounded-xl bg-white/[0.03] border border-white/10">
      <label className="block space-y-1.5">
        <span className={LABEL}>Speech model</span>
        <select value={modelId} onChange={(event) => onModelChange(event.target.value)} disabled={disabled} className={SELECT}>
          <option value="" className="bg-[#141716]">
            The one in use ({activeName})
          </option>
          {models.map((model) => (
            <option key={model.id} value={model.id} className="bg-[#141716]">
              {model.name} · {isEnglishOnly(model.id) ? "English only" : "Multilingual"}
              {model.is_cloud ? " · Cloud" : ""}
            </option>
          ))}
        </select>
      </label>

      <label className="block space-y-1.5">
        <span className={LABEL}>Spoken language</span>
        <select value={language} onChange={(event) => onLanguageChange(event.target.value)} disabled={disabled} className={SELECT}>
          {WHISPER_LANGUAGES.map((item) => (
            <option key={item.code} value={item.code} className="bg-[#141716]">
              {item.name}
            </option>
          ))}
        </select>
      </label>

      {cannotHear && (
        <p className="flex items-start gap-2 text-[11px] text-amber-300 leading-snug">
          <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-px" />
          This model only understands English, not {languageName}. Choose a multilingual one.
        </p>
      )}
    </div>
  );
};
