import React, { useRef, useState } from "react";
import { AlertCircle, Check, Copy, FileAudio, Languages, RefreshCw, UploadCloud } from "lucide-react";

import { WHISPER_LANGUAGES } from "./ModelsView";
import { SpeechOptions } from "../components/SpeechOptions";
import { FeatureHelpButton } from "../components/FeatureHelpModal";
import { dictationSettings } from "../services/dictationSettings";
import { chooseFile, editTranscript, transcribeFile, useFileTranscription } from "../services/fileTranscription";

function formatSize(bytes: number): string {
  return bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} KB`;
}

export const TranscribeFileView: React.FC = () => {
  const { file, isRunning, text, error } = useFileTranscription();
  const [modelId, setModelId] = useState("");
  const [language, setLanguage] = useState(() => dictationSettings.get().language);
  const [targetLanguage, setTargetLanguage] = useState("none");
  const [isTargeted, setIsTargeted] = useState(false);
  const [copied, setCopied] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleDrop = (event: React.DragEvent) => {
    event.preventDefault();
    setIsTargeted(false);
    if (event.dataTransfer.files[0]) chooseFile(event.dataTransfer.files[0]);
  };

  const handleCopy = () => {
    navigator.clipboard.writeText(text || "");
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="w-full flex-1 overflow-y-auto p-8 max-w-4xl mx-auto space-y-6 select-none">
      <div>
        <div className="flex items-center gap-2.5">
          <h2 className="text-xl font-bold text-white tracking-tight">Transcribe Local File</h2>
          <FeatureHelpButton topic="transcribe" label="File Transcription Guide" />
        </div>
        <p className="text-xs text-white/50 mt-1">
          Turn a sound or video file into text. The result is also saved in History.
        </p>
      </div>

      <div className="grid grid-cols-2 gap-4 items-start">
        <SpeechOptions
          modelId={modelId}
          onModelChange={setModelId}
          language={language}
          onLanguageChange={setLanguage}
          disabled={isRunning}
        />
        <div className="space-y-1.5 p-3 rounded-xl bg-white/[0.03] border border-white/10">
          <label className="block space-y-1.5">
            <span className="text-[11px] font-bold tracking-wider uppercase text-white/50 flex items-center gap-1.5">
              <Languages className="w-3 h-3" />
              Translate to
            </span>
            <select
              value={targetLanguage}
              onChange={(event) => setTargetLanguage(event.target.value)}
              disabled={isRunning}
              className="w-full bg-black/30 border border-white/10 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-[#5D6658] disabled:opacity-50"
            >
              <option value="none" className="bg-[#141716]">
                Same as the audio
              </option>
              {WHISPER_LANGUAGES.filter((item) => item.code !== "auto").map((item) => (
                <option key={item.code} value={item.code} className="bg-[#141716]">
                  {item.name}
                </option>
              ))}
            </select>
          </label>
          <p className="text-[11px] text-white/45">A translation uses your text model.</p>
        </div>
      </div>

      <div
        onDragOver={(event) => {
          event.preventDefault();
          setIsTargeted(true);
        }}
        onDragLeave={() => setIsTargeted(false)}
        onDrop={handleDrop}
        className={`p-8 rounded-3xl border-2 border-dashed transition-all text-center space-y-3 ${
          isTargeted ? "bg-[#87B996]/10 border-[#87B996]" : "bg-white/[0.02] border-white/15"
        }`}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="audio/*,video/*,.mkv"
          className="hidden"
          onChange={(event) => {
            if (event.target.files?.[0]) chooseFile(event.target.files[0]);
            // So that the same file can be chosen again.
            event.target.value = "";
          }}
        />
        {file ? (
          <FileAudio className="w-9 h-9 mx-auto text-[#87B996]" />
        ) : (
          <UploadCloud className="w-9 h-9 mx-auto text-white/40" />
        )}
        <div>
          <p className="text-sm font-semibold text-white break-words">
            {file ? file.name : "Drag a sound or video file here"}
          </p>
          <p className="text-xs text-white/45 mt-0.5">{file ? formatSize(file.size) : "MP3, WAV, M4A, MP4, MOV, MKV"}</p>
        </div>
        <div className="flex justify-center gap-2">
          <button
            type="button"
            disabled={isRunning}
            onClick={() => fileInputRef.current?.click()}
            className="px-3 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/10 disabled:opacity-40 text-xs font-medium text-white transition"
          >
            {file ? "Choose another file" : "Browse files"}
          </button>
          {file && (
            <button
              type="button"
              disabled={isRunning}
              onClick={() => chooseFile(null)}
              className="px-3 py-1.5 rounded-lg text-xs text-white/60 hover:text-white hover:bg-white/[0.06] disabled:opacity-40 transition"
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {error && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-red-500/10 border border-red-500/25 flex items-start gap-2 text-xs text-red-300"
        >
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span className="min-w-0 break-words select-text">{error}</span>
        </div>
      )}

      {file && text === null && (
        <div className="space-y-2">
          <button
            type="button"
            disabled={isRunning}
            onClick={() => transcribeFile({ modelId, language, targetLanguage })}
            className="w-full py-2.5 rounded-xl bg-[#5D6658] hover:brightness-110 disabled:opacity-70 text-white text-xs font-semibold flex items-center justify-center gap-2 transition"
          >
            {isRunning && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
            {isRunning ? "Transcribing…" : "Transcribe file"}
          </button>
          {isRunning && (
            <p role="status" className="text-center text-[11px] text-white/50">
              A long file can take a few minutes. You can use other pages meanwhile.
            </p>
          )}
        </div>
      )}

      {text !== null && (
        <div className="p-4 rounded-2xl bg-white/[0.04] border border-white/15 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-white">Transcript</span>
            <button
              type="button"
              onClick={handleCopy}
              className="px-3 py-1 rounded-lg bg-white/[0.06] hover:bg-white/10 text-white text-xs font-medium flex items-center gap-1.5 transition"
            >
              {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
              {copied ? "Copied" : "Copy text"}
            </button>
          </div>
          <textarea
            aria-label="Transcript"
            value={text}
            onChange={(event) => editTranscript(event.target.value)}
            className="w-full min-h-[200px] max-h-[400px] bg-black/30 border border-white/10 rounded-xl p-3 text-xs text-white/90 leading-relaxed select-text resize-y focus:outline-none focus:border-[#5D6658]"
          />
        </div>
      )}
    </div>
  );
};
