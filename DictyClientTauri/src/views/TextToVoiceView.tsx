import React, { useEffect, useMemo, useState } from "react";
import {
  AlertCircle,
  AudioWaveform,
  CheckCircle2,
  Circle,
  Download,
  Globe,
  Keyboard,
  Loader2,
  Play,
  RotateCcw,
  Sparkles,
  Square,
  Timer,
  Trash2,
  Users,
  Volume2,
  X,
} from "lucide-react";
import { SettingsPageHeader } from "../components/SettingsPageHeader";
import { ToggleSwitch } from "../components/ToggleSwitch";
import {
  PACING_DEFAULTS,
  readAloud,
  readAloudSettings,
  stopReadingAloud,
  useReadAloudSettings,
  useReadAloudStatus,
  type VoiceEngine,
} from "../services/readAloud";
import { getStoredShortcuts } from "../services/shortcuts";
import { ttsVoices, useVoices, type Voice } from "../services/ttsVoices";

const ENGINES: { id: VoiceEngine; name: string; languages: string; description: string }[] = [
  {
    id: "kokoro",
    name: "Kokoro",
    languages: "US · UK",
    description: "English voices. Two of them can be blended into one.",
  },
  {
    id: "silero",
    name: "Silero (48 kHz)",
    languages: "DE · RU · ES · UA",
    description: "German, Russian, Spanish and Ukrainian voices. Each language is a separate download.",
  },
];

const LANGUAGES = [
  { id: "all", label: "All" },
  { id: "de", label: "German" },
  { id: "ru", label: "Russian" },
  { id: "es", label: "Spanish" },
  { id: "uk", label: "Ukrainian" },
];

const SAMPLES: Record<string, string> = {
  en: "Dicty transforms written text into clear speech. Adjust the cadence, pause timing, and voice personality to hear the difference immediately.",
  de: "Dicty verwandelt geschriebenen Text in klare und natürliche Sprache. Überprüfe die Qualität und die Betonung.",
  ru: "Dicty преобразует написанный текст в четкую и выразительную речь. Проверь качество и интонацию.",
  uk: "Dicty перетворює текст на природне та виразне мовлення. Налаштуйте темп та паузи для ідеального звучання.",
  es: "Dicty convierte el texto escrito en voz clara y natural. Ajusta el tempo y las pausas a tu preferencia.",
};
const sampleFor = (voice: Voice | undefined) => SAMPLES[voice?.lang || "en"] || SAMPLES.en;

const CARD = "p-5 rounded-2xl bg-white/[0.025] border border-white/10";
const SELECT =
  "w-full bg-white/[0.06] hover:bg-white/10 border border-white/15 rounded-xl px-3 py-2 text-xs text-white focus:outline-none cursor-pointer";

const voiceLabel = (voice: Voice) => `${voice.name} (${voice.accent}, ${voice.gender})`;

const CardTitle: React.FC<{ icon: React.ReactNode; children: React.ReactNode }> = ({ icon, children }) => (
  <h3 className="text-xs font-semibold text-white/90 flex items-center gap-2">
    <span className="text-[#87B996]">{icon}</span>
    {children}
  </h3>
);

const SliderRow: React.FC<{
  title: string;
  description: string;
  value: number;
  display: string;
  min: number;
  max: number;
  step: number;
  onChange: (value: number) => void;
}> = ({ title, description, value, display, min, max, step, onChange }) => (
  <div>
    <div className="flex items-start justify-between gap-4">
      <div>
        <div className="text-xs font-medium text-white/90">{title}</div>
        <div className="text-[11px] text-white/50 mt-0.5">{description}</div>
      </div>
      <span className="text-xs font-bold text-[#87B996] tabular-nums">{display}</span>
    </div>
    <input
      type="range"
      min={min}
      max={max}
      step={step}
      value={value}
      onChange={(event) => onChange(Number(event.target.value))}
      aria-label={title}
      aria-valuetext={display}
      className="w-full mt-2 accent-[#87B996] cursor-pointer"
    />
  </div>
);

const ProgressBar: React.FC<{ percent: number; message: string }> = ({ percent, message }) => (
  <div className="space-y-1.5" role="status">
    <div className="flex justify-between gap-4 text-[11px] text-white/70">
      <span className="truncate">{message || "Downloading…"}</span>
      <span className="font-bold tabular-nums">{Math.round(percent)}%</span>
    </div>
    <div className="h-1.5 rounded-full bg-white/10 overflow-hidden">
      <div
        className="h-full rounded-full bg-[#87B996] transition-all"
        style={{ width: `${Math.max(2, Math.min(100, percent))}%` }}
      />
    </div>
  </div>
);

const Segment: React.FC<{ isActive: boolean; onClick: () => void; children: React.ReactNode }> = ({
  isActive,
  onClick,
  children,
}) => (
  <button
    type="button"
    aria-pressed={isActive}
    onClick={onClick}
    className={`flex-1 py-2 rounded-xl border text-xs font-medium transition-all ${
      isActive
        ? "bg-[#5D6658]/30 border-[#87B996]/50 text-white"
        : "bg-white/[0.02] border-white/10 text-white/60 hover:text-white"
    }`}
  >
    {children}
  </button>
);

export const TextToVoiceView: React.FC = () => {
  const settings = useReadAloudSettings();
  const { loaded, kokoroInstalled, voices, download, error } = useVoices();
  const status = useReadAloudStatus();
  const shortcut = useMemo(() => getStoredShortcuts().keys.speak, []);
  const [language, setLanguage] = useState("all");
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const isKokoro = settings.engine === "kokoro";
  const engineVoices = voices.filter((voice) => voice.engine === settings.engine);
  const selected = voices.find((voice) => voice.id === settings.voice);
  const blend = voices.find((voice) => voice.id === settings.blendVoice);
  const isBlending = isKokoro && settings.blending;
  const isReady = isKokoro ? kokoroInstalled : selected?.installed === true;

  const [sampleText, setSampleText] = useState(sampleFor(undefined));
  const sample = sampleFor(selected);
  useEffect(() => setSampleText(sample), [sample]);

  const pickEngine = (engine: VoiceEngine) => {
    if (engine === settings.engine) return;
    const candidates = voices.filter((voice) => voice.engine === engine);
    const voice = candidates.find((candidate) => candidate.installed) || candidates[0];
    // Without the list of voices, the engine would keep a voice of the other one.
    if (!voice) return;
    setLanguage("all");
    readAloudSettings.update({ engine, voice: voice.id });
  };

  const listenTo = (voice: Voice) => {
    readAloudSettings.update({ voice: voice.id });
    readAloud({
      voice: voice.id,
      text: voice.lang === "en" ? `Hello! I am ${voice.name}. How can I help you today?` : sampleFor(voice),
    });
  };

  const isDownloadingVoice = (voice: Voice) => {
    if (!download) return false;
    // All voices of a language come in one download.
    const target = voices.find((other) => other.id === download.voiceId);
    return download.voiceId === voice.id || (!!target && target.lang === voice.lang);
  };

  const isActive = status !== "idle";
  const persona = isBlending
    ? `${selected?.name || settings.voice} (${Math.round((1 - settings.blendRatio) * 100)}%) + ${
        blend?.name || settings.blendVoice
      } (${Math.round(settings.blendRatio * 100)}%)`
    : selected
      ? voiceLabel(selected)
      : settings.voice;

  const renderVoice = (voice: Voice) => {
    const isSelected = settings.voice === voice.id;
    return (
      <div
        key={voice.id}
        className={`flex items-center gap-3 pr-3 rounded-xl border transition-all ${
          isSelected
            ? "bg-[#5D6658]/30 border-[#87B996]/50"
            : "bg-white/[0.02] border-white/10 hover:bg-white/[0.04]"
        }`}
      >
        <button
          type="button"
          aria-pressed={isSelected}
          onClick={() => readAloudSettings.update({ voice: voice.id })}
          className="flex-1 min-w-0 flex items-center gap-3 p-3 text-left"
        >
          {isSelected ? (
            <CheckCircle2 className="w-4 h-4 text-[#87B996] shrink-0" />
          ) : (
            <Circle className="w-4 h-4 text-white/30 shrink-0" />
          )}
          <span className="min-w-0">
            <span className="flex items-center gap-2 text-xs font-semibold text-white">
              {voice.name}
              <span className="font-normal text-[11px] text-white/50">
                {voice.accent}, {voice.gender}
              </span>
            </span>
            <span className="block text-[11px] text-white/50 mt-0.5 truncate">{voice.description}</span>
          </span>
        </button>

        {voice.installed ? (
          <>
            <button
              type="button"
              onClick={() => listenTo(voice)}
              title={`Listen to ${voice.name}`}
              aria-label={`Listen to ${voice.name}`}
              className="p-2 rounded-full bg-white/[0.05] hover:bg-white/10 text-white/70 transition"
            >
              <Volume2 className="w-3.5 h-3.5" />
            </button>
            {voice.engine === "silero" &&
              (confirmDelete === voice.id ? (
                <button
                  type="button"
                  onClick={() => {
                    setConfirmDelete(null);
                    ttsVoices.remove(voice.id);
                  }}
                  onBlur={() => setConfirmDelete(null)}
                  autoFocus
                  className="px-2.5 py-1.5 rounded-lg bg-red-500/20 text-red-300 text-[11px] font-medium"
                >
                  Delete all {LANGUAGES.find((item) => item.id === voice.lang)?.label} voices?
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(voice.id)}
                  title="Delete to free disk space"
                  aria-label={`Delete ${voice.name}`}
                  className="p-2 rounded-full bg-white/[0.05] hover:bg-white/10 text-white/70 transition"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              ))}
          </>
        ) : voice.engine !== "silero" ? null : isDownloadingVoice(voice) ? (
          <span className="flex items-center gap-1.5 text-[11px] font-bold text-white/80 tabular-nums">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
            {Math.round(download?.percent || 0)}%
          </span>
        ) : (
          <button
            type="button"
            disabled={!!download}
            onClick={() => ttsVoices.download(voice.id)}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/[0.06] hover:bg-white/10 disabled:opacity-40 text-white/85 text-[11px] font-medium transition"
          >
            <Download className="w-3.5 h-3.5" />
            Download
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="flex-1 overflow-y-auto p-8 max-w-4xl mx-auto w-full space-y-5 select-none">
      <SettingsPageHeader
        title="Text to Voice"
        description={`Select text in any app and press ${
          shortcut || "your shortcut"
        } to hear it read aloud. The voices run on this PC.`}
      />

      {!loaded && (
        <div className={`${CARD} flex items-center gap-2.5 text-xs text-white/60`} role="status">
          <Loader2 className="w-4 h-4 animate-spin" />
          Waiting for Dicty&apos;s engine to list the voices…
        </div>
      )}

      {error && (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-red-500/10 border border-red-500/30 flex items-center gap-2.5 text-xs text-red-300"
        >
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span className="flex-1">{error}</span>
          <button type="button" onClick={ttsVoices.dismissError} aria-label="Close" className="p-1 hover:opacity-70">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      <div className={`${CARD} space-y-3`}>
        <CardTitle icon={<AudioWaveform className="w-4 h-4" />}>Voice engine</CardTitle>
        <div className="grid grid-cols-2 gap-3">
          {ENGINES.map((engine) => {
            const isSelected = settings.engine === engine.id;
            return (
              <button
                key={engine.id}
                type="button"
                aria-pressed={isSelected}
                onClick={() => pickEngine(engine.id)}
                className={`p-3.5 rounded-xl border text-left flex flex-col justify-start transition-all ${
                  isSelected
                    ? "bg-[#5D6658]/30 border-[#87B996]/50"
                    : "bg-white/[0.02] border-white/10 hover:border-white/20"
                }`}
              >
                <span className="flex items-center gap-2">
                  <span className="text-xs font-bold text-white">{engine.name}</span>
                  <span className="text-[10px] font-semibold text-white/50">{engine.languages}</span>
                  {isSelected && <CheckCircle2 className="w-3.5 h-3.5 text-[#87B996] ml-auto" />}
                </span>
                <span className="block text-[11px] text-white/50 mt-1 leading-relaxed">{engine.description}</span>
              </button>
            );
          })}
        </div>
      </div>

      {loaded && isKokoro && !kokoroInstalled && (
        <div className={`${CARD} space-y-3`}>
          <div className="flex items-center justify-between gap-4">
            <div>
              <h3 className="text-xs font-semibold text-white">Download the Kokoro voices</h3>
              <p className="text-[11px] text-white/50 mt-0.5">
                About 140 MB, once. After that they work without an internet connection.
              </p>
            </div>
            {!download && (
              <button
                type="button"
                onClick={() => ttsVoices.download()}
                className="px-4 py-2 rounded-xl bg-[#5D6658] hover:bg-[#6c7766] text-white text-xs font-semibold flex items-center gap-2 shrink-0 transition"
              >
                <Download className="w-3.5 h-3.5" />
                Download
              </button>
            )}
          </div>
          {download && <ProgressBar percent={download.percent} message={download.message} />}
        </div>
      )}
      {loaded && !isKokoro && download && (
        <div className={CARD}>
          <ProgressBar percent={download.percent} message={download.message} />
        </div>
      )}

      <div className={`${CARD} space-y-3`}>
        <div className="flex items-center justify-between">
          <CardTitle icon={<Volume2 className="w-4 h-4" />}>Try it</CardTitle>
          <button
            type="button"
            onClick={() => setSampleText(sample)}
            className="flex items-center gap-1.5 text-[11px] text-white/50 hover:text-white transition"
          >
            <RotateCcw className="w-3 h-3" />
            Reset sample text
          </button>
        </div>
        <textarea
          value={sampleText}
          onChange={(event) => setSampleText(event.target.value)}
          rows={3}
          placeholder="Type or paste some text…"
          aria-label="Text to read aloud"
          className="w-full bg-black/40 border border-white/10 rounded-xl p-3 text-xs text-white placeholder-white/30 focus:outline-none focus:border-[#5D6658] resize-none leading-relaxed select-text"
        />
        <div className="flex items-center justify-between gap-4">
          <span className="text-[11px] text-white/50 truncate">Voice: {persona}</span>
          <button
            type="button"
            onClick={() => (isActive ? stopReadingAloud() : readAloud({ text: sampleText }))}
            disabled={!isActive && (!isReady || !sampleText.trim())}
            className="px-5 py-2 rounded-xl bg-[#5D6658] hover:bg-[#6c7766] disabled:opacity-40 text-white text-xs font-semibold flex items-center gap-2 shrink-0 transition"
          >
            {status === "generating" ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : isActive ? (
              <Square className="w-3.5 h-3.5 fill-current" />
            ) : (
              <Play className="w-3.5 h-3.5 fill-current" />
            )}
            {isActive ? "Stop" : "Play"}
          </button>
        </div>
      </div>

      {loaded && (
        <div className={`${CARD} space-y-3.5`}>
          <CardTitle icon={isKokoro ? <Users className="w-4 h-4" /> : <Globe className="w-4 h-4" />}>Voice</CardTitle>

          {isKokoro ? (
            <div className="flex gap-2">
              <Segment isActive={!isBlending} onClick={() => readAloudSettings.update({ blending: false })}>
                One voice
              </Segment>
              <Segment isActive={isBlending} onClick={() => readAloudSettings.update({ blending: true })}>
                Blend two voices
              </Segment>
            </div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {LANGUAGES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={language === item.id}
                  onClick={() => setLanguage(item.id)}
                  className={`px-2.5 py-1 rounded-lg text-[11px] font-medium border transition ${
                    language === item.id
                      ? "bg-[#5D6658]/30 border-[#87B996]/50 text-white"
                      : "bg-white/[0.04] border-transparent text-white/60 hover:text-white"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
          )}

          {isBlending ? (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                {(
                  [
                    ["Main voice", settings.voice, (voice: string) => readAloudSettings.update({ voice })],
                    [
                      "Second voice",
                      settings.blendVoice,
                      (blendVoice: string) => readAloudSettings.update({ blendVoice }),
                    ],
                  ] as const
                ).map(([label, value, onChange]) => (
                  <label key={label} className="space-y-1.5 text-[11px] font-medium text-white/60">
                    <span className="block">{label}</span>
                    <select value={value} onChange={(event) => onChange(event.target.value)} className={SELECT}>
                      {engineVoices.map((voice) => (
                        <option key={voice.id} value={voice.id} className="bg-[#181B20] text-white">
                          {voiceLabel(voice)}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
              </div>
              {settings.voice === settings.blendVoice ? (
                <p className="text-[11px] text-amber-300">Pick two different voices to blend them.</p>
              ) : (
                <SliderRow
                  title="Blend"
                  description={`From only ${selected?.name || "the main voice"} to only ${
                    blend?.name || "the second voice"
                  }.`}
                  value={settings.blendRatio}
                  display={`${Math.round(settings.blendRatio * 100)}% ${blend?.name || ""}`}
                  min={0}
                  max={1}
                  step={0.05}
                  onChange={(blendRatio) => readAloudSettings.update({ blendRatio })}
                />
              )}
            </div>
          ) : (
            <div className="space-y-2">
              {engineVoices.filter((voice) => isKokoro || language === "all" || voice.lang === language).map(renderVoice)}
            </div>
          )}
        </div>
      )}

      <div className={`${CARD} space-y-5`}>
        <div className="flex items-center justify-between">
          <CardTitle icon={<Timer className="w-4 h-4" />}>Speed and pauses</CardTitle>
          <button
            type="button"
            onClick={() => readAloudSettings.update(PACING_DEFAULTS)}
            className="text-[11px] text-white/50 hover:text-white transition"
          >
            Reset defaults
          </button>
        </div>
        <SliderRow
          title="Speed"
          description="You can also change it in the player while it reads."
          value={settings.speed}
          display={`${settings.speed.toFixed(2)}x`}
          min={0.5}
          max={2}
          step={0.05}
          onChange={(speed) => readAloudSettings.update({ speed })}
        />
        <SliderRow
          title="Pause after a sentence"
          description="Silence between two sentences."
          value={settings.sentencePause}
          display={`${settings.sentencePause.toFixed(2)} s`}
          min={0.05}
          max={0.8}
          step={0.05}
          onChange={(sentencePause) => readAloudSettings.update({ sentencePause })}
        />
        <SliderRow
          title="Pause at a comma"
          description="Short break at commas, semicolons and dashes."
          value={settings.clausePause}
          display={`${settings.clausePause.toFixed(2)} s`}
          min={0.02}
          max={0.3}
          step={0.02}
          onChange={(clausePause) => readAloudSettings.update({ clausePause })}
        />
        {isKokoro && (
          <SliderRow
            title="Expressiveness"
            description="How much the voice varies its melody and rhythm."
            value={settings.expressiveness}
            display={`${Math.round(settings.expressiveness * 100)}%`}
            min={0}
            max={1}
            step={0.05}
            onChange={(expressiveness) => readAloudSettings.update({ expressiveness })}
          />
        )}
      </div>

      <div className={`${CARD} flex items-center justify-between gap-6`}>
        <div>
          <div className="text-xs font-semibold text-white flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-[#87B996]" />
            Save what is read aloud
          </div>
          <p className="text-[11px] text-white/50 mt-0.5 leading-relaxed">
            Keeps the text and the audio in your History. When this is off, or in Incognito, nothing is saved.
          </p>
        </div>
        <ToggleSwitch
          checked={settings.saveRecordings}
          onChange={(saveRecordings) => readAloudSettings.update({ saveRecordings })}
          ariaLabel="Save what is read aloud"
        />
      </div>

      <button
        type="button"
        onClick={() => window.dispatchEvent(new CustomEvent("dicty:navigate", { detail: { tab: "shortcuts" } }))}
        className={`${CARD} w-full flex items-center gap-3 text-left hover:bg-white/[0.04] transition`}
      >
        <Keyboard className="w-4 h-4 text-[#87B996] shrink-0" />
        <span>
          <span className="block text-xs font-semibold text-white">Shortcut: {shortcut || "Not set"}</span>
          <span className="block text-[11px] text-white/50 mt-0.5">
            Works in any app. You can change it on the Keyboard Shortcuts page.
          </span>
        </span>
      </button>
    </div>
  );
};
