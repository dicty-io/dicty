import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AudioLines,
  BookOpen,
  Check,
  Clock,
  Copy,
  Cpu,
  Info,
  RefreshCw,
  Type,
  Zap,
} from "lucide-react";
import { SettingsPageHeader } from "../components/SettingsPageHeader";
import { engineFetch } from "../services/engineClient";
import { ALL_SPEECH_RECOGNITION_MODELS } from "../types/profiles";

type Period = "day" | "week" | "month" | "all";
type Range = "10" | "50" | "100" | "all";

interface Run {
  id: string;
  timestamp?: string;
  mode?: string;
  model_id?: string;
  model_name?: string;
  audio_duration_s?: number;
  word_count?: number;
  engine_ms?: number;
  end_to_end_ms?: number;
  whisper_latency_ms?: number;
  whisper_ms?: number;
  llm_latency_ms?: number;
  reformat_model?: string;
  format_style?: string;
  correction_latency_ms?: number;
  correction_model?: string;
  pasted?: boolean;
}

interface SpeechModelStats {
  model_id: string;
  model_name?: string;
  provider?: string;
  is_cloud?: boolean;
  count: number;
  median_ms: number;
  p90_ms: number;
  fixed_overhead_ms?: number | null;
  ms_per_audio_s?: number | null;
}

interface TextModelStats {
  reformat_model?: string;
  correction_model?: string;
  count: number;
  median_ms: number;
  p90_ms: number;
}

interface Stats {
  total_words?: number;
  avg_speaking_wpm?: number;
  avg_engine_wpm?: number;
  total_recordings?: number;
  librarian_updates?: number;
}

interface Hardware {
  os?: string;
  chip?: string;
  cpu_cores?: number;
  memory_gb?: number;
  gpu_accel?: string;
}

const PERIODS: { id: Period; label: string }[] = [
  { id: "day", label: "Today" },
  { id: "week", label: "This week" },
  { id: "month", label: "This month" },
  { id: "all", label: "All time" },
];
const RANGES: { id: Range; label: string; limit: number }[] = [
  { id: "10", label: "10", limit: 10 },
  { id: "50", label: "50", limit: 50 },
  { id: "100", label: "100", limit: 100 },
  { id: "all", label: "All", limit: 5000 },
];

/// The steps between stopping the recording and the pasted text. The order is fixed,
/// so a step keeps its color.
const STAGES = [
  { id: "speech", label: "Transcription", color: "var(--chart-1)" },
  { id: "formatting", label: "Formatting", color: "var(--chart-2)" },
  { id: "correction", label: "Correction", color: "var(--chart-3)" },
  { id: "rest", label: "Everything else and paste", color: "var(--chart-neutral)" },
] as const;

const TYPING_WPM = 40;
const REFRESH_MS = 8000;
const PLOT_HEIGHT = 160;
const CARD = "p-5 rounded-2xl bg-white/[0.025] border border-white/10";

const formatMs = (ms: number) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`);

function formatDuration(seconds?: number): string {
  if (!seconds) return "–";
  if (seconds < 60) return `${seconds.toFixed(1)} s`;
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

/// What typing the same words would have taken, minus the time it took to say them.
function formatTimeSaved(words = 0, speakingWpm = 0): string {
  const minutes = words / TYPING_WPM - words / (speakingWpm || 150);
  if (minutes <= 0) return "–";
  if (minutes < 1) return "<1 min";
  return minutes >= 60 ? `${(minutes / 60).toFixed(1)} h` : `${Math.floor(minutes)} min`;
}

function modeLabel(mode?: string): string {
  if (!mode) return "Dictation";
  const names: Record<string, string> = { focused_meeting: "Meeting", file_transcription: "File" };
  return names[mode] || mode.charAt(0).toUpperCase() + mode.slice(1);
}

function modelLabel(id?: string, name?: string): string {
  return ALL_SPEECH_RECOGNITION_MODELS.find((model) => model.id === id)?.name || name || id || "Unknown";
}

/// One model can run on a whole recording or while the user speaks.
function speechModelLabel({ model_id, model_name, provider = "", is_cloud }: SpeechModelStats): string {
  const base = modelLabel(model_id, model_name);
  if (provider.includes("live")) return `${base} · live`;
  if (provider.includes("segmented")) return `${base} · segmented`;
  return is_cloud ? `${base} · batch` : base;
}

function percentile(sorted: number[], share: number): number {
  if (!sorted.length) return 0;
  const position = (sorted.length - 1) * share;
  const low = Math.floor(position);
  const high = Math.min(low + 1, sorted.length - 1);
  return sorted[low] + (sorted[high] - sorted[low]) * (position - low);
}

/// Splits the measured total into its steps. Older entries lack some measurements.
function stagesOf(run: Run): Record<(typeof STAGES)[number]["id"], number> {
  const total = run.end_to_end_ms || 0;
  const formatting = run.llm_latency_ms || 0;
  const correction = run.correction_latency_ms || 0;
  const measured = run.whisper_latency_ms || run.whisper_ms;
  const speech = Math.min(total, measured || Math.max(0, (run.engine_ms || total) - formatting - correction));
  return { speech, formatting, correction, rest: Math.max(0, total - speech - formatting - correction) };
}

/// The next round number, for the top of an axis.
function niceCeil(value: number): number {
  const step = 10 ** Math.floor(Math.log10(Math.max(value, 1)));
  return [1, 2, 2.5, 5, 10].map((factor) => factor * step).find((candidate) => candidate >= value) || value;
}

const Tile: React.FC<{ icon: React.ReactNode; label: string; value: string; title?: string }> = (props) => (
  <div className="p-4 rounded-2xl bg-white/[0.025] border border-white/10 min-w-0" title={props.title}>
    <div className="flex items-center gap-2 text-[11px] text-white/55">
      <span className="text-[#87B996]">{props.icon}</span>
      {props.label}
    </div>
    <div className="text-lg font-bold tracking-tight text-white mt-1 truncate">{props.value}</div>
  </div>
);

const Axis: React.FC<{ max: number; format: (value: number) => string }> = ({ max, format }) => (
  <>
    {[1, 0.5, 0].map((share) => (
      <div
        key={share}
        className="absolute left-0 right-0 border-t border-white/10 pointer-events-none"
        style={{ bottom: share * PLOT_HEIGHT }}
      >
        <span className="absolute right-full pr-2 -translate-y-1/2 text-[10px] text-white/50 tabular-nums whitespace-nowrap">
          {format(max * share)}
        </span>
      </div>
    ))}
  </>
);

/// One bar per dictation, oldest on the left.
const RunsChart: React.FC<{ runs: Run[] }> = ({ runs }) => {
  const [hovered, setHovered] = useState<Run | null>(null);
  const totals = runs.map((run) => run.end_to_end_ms || 0).sort((a, b) => a - b);
  const median = percentile(totals, 0.5);
  // One long meeting would flatten all other bars.
  const cap = niceCeil(Math.min(totals[totals.length - 1], median * 3));
  const shown = hovered && runs.includes(hovered) ? hovered : null;
  const isDense = runs.length > 50;

  return (
    <div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-white/65 mb-3">
        {STAGES.map((stage) => (
          <span key={stage.id} className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm" style={{ background: stage.color }} />
            {stage.label}
          </span>
        ))}
        <span className="flex items-center gap-1.5">
          <span className="w-3 border-t border-dashed border-white/60" />
          Median {formatMs(median)}
        </span>
      </div>
      <div className="relative ml-12" style={{ height: PLOT_HEIGHT }} onMouseLeave={() => setHovered(null)}>
        <Axis max={cap} format={formatMs} />
        <div className="absolute inset-0 flex items-end">
          {runs.map((run) => {
            const total = run.end_to_end_ms || 0;
            const scale = (Math.min(total, cap) / cap) * (PLOT_HEIGHT / (total || 1));
            const stages = stagesOf(run);
            return (
              <button
                key={run.id}
                type="button"
                onMouseEnter={() => setHovered(run)}
                onFocus={() => setHovered(run)}
                onBlur={() => setHovered(null)}
                aria-label={`${modeLabel(run.mode)}, ${formatMs(total)}`}
                className={`relative flex-1 min-w-0 h-full flex flex-col-reverse items-center focus:outline-none ${
                  isDense ? "" : "px-px"
                } ${shown && shown !== run ? "opacity-45" : ""}`}
              >
                <span
                  className="w-full max-w-[22px] flex flex-col-reverse overflow-hidden rounded-t"
                  style={{ gap: isDense ? 0 : 1 }}
                >
                  {STAGES.map((stage) =>
                    stages[stage.id] > 0 ? (
                      <span
                        key={stage.id}
                        className="block w-full"
                        style={{ height: Math.max(1, stages[stage.id] * scale), background: stage.color }}
                      />
                    ) : null
                  )}
                </span>
                {total > cap && !isDense && <span className="text-[9px] leading-none text-white/70 mb-0.5">↑</span>}
              </button>
            );
          })}
        </div>
        <div
          className="absolute left-0 right-0 border-t border-dashed border-white/60 pointer-events-none"
          style={{ bottom: (Math.min(median, cap) / cap) * PLOT_HEIGHT }}
        />
      </div>
      <div className="ml-12 mt-1 flex justify-between text-[10px] text-white/50">
        <span>Oldest</span>
        <span>Newest</span>
      </div>

      <div className="mt-3 min-h-[44px] rounded-xl bg-white/[0.03] px-3 py-2 text-[11px] text-white/65 flex flex-wrap items-center gap-x-4 gap-y-1">
        {shown ? (
          <>
            <strong className="text-white">{formatMs(shown.end_to_end_ms || 0)}</strong>
            <span>{shown.timestamp ? new Date(shown.timestamp).toLocaleString() : ""}</span>
            <span>
              {modeLabel(shown.mode)} · {modelLabel(shown.model_id, shown.model_name)}
            </span>
            <span>
              {formatDuration(shown.audio_duration_s)} audio, {shown.word_count ?? 0} words
              {shown.pasted === false ? ", copied" : ""}
            </span>
            {STAGES.map((stage) => {
              const ms = stagesOf(shown)[stage.id];
              const model =
                stage.id === "formatting"
                  ? shown.reformat_model
                  : stage.id === "correction"
                    ? shown.correction_model
                    : null;
              return ms > 0 ? (
                <span key={stage.id} className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-sm" style={{ background: stage.color }} />
                  {stage.label} {formatMs(ms)}
                  {model ? ` (${model})` : ""}
                </span>
              ) : null;
            })}
          </>
        ) : (
          <span>
            Point at a bar for details.
            {totals.some((total) => total > cap) ? " Bars with ↑ or at the top line are longer than shown." : ""}
          </span>
        )}
      </div>
    </div>
  );
};

/// How often each latency occurs, for more runs than there is room for bars.
const Histogram: React.FC<{ runs: Run[] }> = ({ runs }) => {
  const [hovered, setHovered] = useState<number | null>(null);
  const totals = runs.map((run) => run.end_to_end_ms || 0).sort((a, b) => a - b);
  const p90 = percentile(totals, 0.9);
  const width = niceCeil(Math.max(p90 * 1.2, 100) / 10);
  // The last bucket holds everything that took longer.
  const buckets = Array.from({ length: 11 }, (_, index) => ({
    from: index * width,
    count: totals.filter((total) => Math.min(10, Math.floor(total / width)) === index).length,
  }));
  const max = niceCeil(Math.max(...buckets.map((bucket) => bucket.count)));
  const name = (index: number) =>
    index === 10
      ? `${formatMs(10 * width)} or more`
      : `${formatMs(index * width)} to ${formatMs((index + 1) * width)}`;

  return (
    <div>
      <div className="relative ml-12" style={{ height: PLOT_HEIGHT }} onMouseLeave={() => setHovered(null)}>
        <Axis max={max} format={(value) => (Number.isInteger(value) ? String(value) : "")} />
        <div className="absolute inset-0 flex items-end">
          {buckets.map((bucket, index) => (
            <button
              key={index}
              type="button"
              onMouseEnter={() => setHovered(index)}
              onFocus={() => setHovered(index)}
              onBlur={() => setHovered(null)}
              aria-label={`${name(index)}: ${bucket.count}`}
              className="flex-1 h-full flex items-end px-0.5 focus:outline-none"
            >
              <span
                className="block w-full rounded-t"
                style={{
                  height: (bucket.count / max) * PLOT_HEIGHT,
                  background: "var(--chart-1)",
                  opacity: hovered === null || hovered === index ? 1 : 0.45,
                }}
              />
            </button>
          ))}
        </div>
      </div>
      <div className="ml-12 mt-1 flex text-[10px] text-white/50 tabular-nums">
        {buckets.map((bucket, index) => (
          <span key={index} className="flex-1 pl-0.5 whitespace-nowrap">
            {index % 2 === 0 ? `${formatMs(bucket.from)}${index === 10 ? "+" : ""}` : ""}
          </span>
        ))}
      </div>
      <p className="mt-3 rounded-xl bg-white/[0.03] px-3 py-2 text-[11px] text-white/65">
        {hovered === null
          ? `${runs.length} dictations. Median ${formatMs(percentile(totals, 0.5))}, 9 out of 10 are faster than ${formatMs(p90)}.`
          : `${name(hovered)}: ${buckets[hovered].count} of ${runs.length} dictations.`}
      </p>
    </div>
  );
};

const Table: React.FC<{
  title: string;
  columns: { label: string; title?: string }[];
  rows: React.ReactNode[][];
}> = ({ title, columns, rows }) => (
  <div className={`${CARD} space-y-3`}>
    <h3 className="text-xs font-semibold text-white/90">{title}</h3>
    <div className="overflow-x-auto">
      <table className="w-full text-xs">
        <thead>
          <tr className="border-b border-white/10 text-white/50 text-[11px]">
            {columns.map((column, index) => (
              <th
                key={column.label}
                title={column.title}
                className={`pb-2 font-semibold whitespace-nowrap ${index === 0 ? "text-left" : "text-right pl-4"} ${
                  column.title ? "cursor-help" : ""
                }`}
              >
                {column.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody className="divide-y divide-white/[0.06]">
          {rows.map((row, index) => (
            <tr key={index}>
              {row.map((cell, column) => (
                <td
                  key={column}
                  className={`py-2 ${
                    column === 0 ? "text-white font-medium" : "text-right pl-4 text-white/70 tabular-nums whitespace-nowrap"
                  }`}
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  </div>
);

const MEDIAN = { label: "Median", title: "Half of the runs were faster than this." };
const P90 = { label: "90%", title: "9 out of 10 runs were faster than this." };

async function getJson<T>(path: string): Promise<T> {
  const response = await engineFetch(path);
  if (!response.ok) throw new Error(`${path} answered ${response.status}`);
  return response.json();
}

export const InsightsView: React.FC = () => {
  const [period, setPeriod] = useState<Period>("week");
  const [range, setRange] = useState<Range>("50");
  const [stats, setStats] = useState<Stats | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [speech, setSpeech] = useState<SpeechModelStats[]>([]);
  const [formatting, setFormatting] = useState<TextModelStats[]>([]);
  const [corrections, setCorrections] = useState<TextModelStats[]>([]);
  const [hardware, setHardware] = useState<Hardware | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [hasFailed, setHasFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const activeModel = localStorage.getItem("dicty_active_model") || "base.en";

  const load = useCallback(
    async (isCurrent: () => boolean = () => true) => {
      setIsLoading(true);
      const limit = RANGES.find((item) => item.id === range)?.limit;
      const results = await Promise.allSettled([
        getJson<Stats>(`/stats?period=${period}`),
        getJson<{ items: Run[] }>(`/metrics/recent?limit=${limit}`),
        getJson<{ models: SpeechModelStats[] }>(`/metrics/models?period=${period}`),
        getJson<{ models: TextModelStats[] }>(`/metrics/formatting?period=${period}`),
        getJson<{ models: TextModelStats[] }>(`/metrics/corrections?period=${period}`),
        getJson<Hardware>("/metrics/hardware"),
      ]);
      if (!isCurrent()) return;
      const [newStats, recent, models, formats, fixes, machine] = results;
      if (newStats.status === "fulfilled") setStats(newStats.value);
      // The engine lists the newest first. The chart reads from left to right.
      if (recent.status === "fulfilled") setRuns([...(recent.value.items || [])].reverse());
      if (models.status === "fulfilled") setSpeech(models.value.models || []);
      if (formats.status === "fulfilled") setFormatting(formats.value.models || []);
      if (fixes.status === "fulfilled") setCorrections(fixes.value.models || []);
      if (machine.status === "fulfilled") setHardware(machine.value);
      setHasFailed(results.every((result) => result.status === "rejected"));
      setIsLoading(false);
    },
    [period, range]
  );

  useEffect(() => {
    let stopped = false;
    const isCurrent = () => !stopped;
    load(isCurrent);
    const timer = setInterval(() => load(isCurrent), REFRESH_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [load]);

  const hardwareSummary = useMemo(
    () =>
      hardware
        ? [
            hardware.chip,
            hardware.cpu_cores && `${hardware.cpu_cores} cores`,
            hardware.memory_gb && `${hardware.memory_gb} GB`,
            hardware.gpu_accel,
            hardware.os,
          ]
            .filter(Boolean)
            .join(" · ")
        : "",
    [hardware]
  );

  const speechRows = speech.map((model) => [
    speechModelLabel(model),
    model.is_cloud ? "Cloud" : "This PC",
    model.count,
    formatMs(model.median_ms),
    formatMs(model.p90_ms),
    model.fixed_overhead_ms != null ? formatMs(model.fixed_overhead_ms) : "–",
    model.ms_per_audio_s != null ? `+${model.ms_per_audio_s.toFixed(1)} ms` : "–",
  ]);
  const textRows = (models: TextModelStats[]) =>
    models.map((model) => [
      model.reformat_model || model.correction_model || "Unknown",
      model.count,
      formatMs(model.median_ms),
      formatMs(model.p90_ms),
    ]);

  const copyMarkdown = async () => {
    const table = (head: string[], rows: React.ReactNode[][]) =>
      [head, head.map(() => "---"), ...rows].map((row) => `| ${row.join(" | ")} |`).join("\n");
    const totals = runs.map((run) => run.end_to_end_ms || 0).sort((a, b) => a - b);
    const text = [
      `**Dicty latency** (${hardwareSummary})`,
      `Last ${runs.length} dictations: median ${formatMs(percentile(totals, 0.5))}, 90% under ${formatMs(percentile(totals, 0.9))}`,
      speech.length &&
        table(["Speech model", "Where", "Runs", "Median", "90%", "Fixed part", "Per second of audio"], speechRows),
      formatting.length && table(["Formatting model", "Runs", "Median", "90%"], textRows(formatting)),
      corrections.length && table(["Correction model", "Runs", "Median", "90%"], textRows(corrections)),
    ]
      .filter(Boolean)
      .join("\n\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.warn("Failed to copy the latency stats:", err);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto p-8 max-w-5xl mx-auto w-full space-y-5 select-none">
      <div className="flex items-start justify-between gap-4">
        <SettingsPageHeader
          title="Insights"
          description="Your dictation speed, the time you saved, and how fast each model works."
        />
        <div className="flex items-center gap-2 shrink-0">
          <select
            value={period}
            onChange={(event) => setPeriod(event.target.value as Period)}
            aria-label="Period"
            className="bg-white/[0.06] hover:bg-white/10 border border-white/15 rounded-xl px-3 py-2 text-xs text-white focus:outline-none cursor-pointer"
          >
            {PERIODS.map((item) => (
              <option key={item.id} value={item.id} className="bg-[#181B20] text-white">
                {item.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={() => load()}
            title="Refresh"
            aria-label="Refresh"
            className="p-2 rounded-xl bg-white/[0.04] hover:bg-white/10 text-white/70 hover:text-white border border-white/10 transition"
          >
            <RefreshCw className={`w-4 h-4 ${isLoading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {hasFailed && (
        <p role="alert" className="p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-xs text-amber-300">
          Dicty&apos;s engine isn&apos;t answering, so these numbers may be out of date.
        </p>
      )}

      <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
        <Tile
          icon={<Type className="w-3.5 h-3.5" />}
          label="Words spoken"
          value={(stats?.total_words ?? 0).toLocaleString()}
          title={`In ${stats?.total_recordings ?? 0} dictations`}
        />
        <Tile
          icon={<AudioLines className="w-3.5 h-3.5" />}
          label="Speaking speed"
          value={stats?.avg_speaking_wpm ? `${stats.avg_speaking_wpm} words/min` : "–"}
        />
        <Tile
          icon={<Zap className="w-3.5 h-3.5" />}
          label="Transcription speed"
          value={stats?.avg_engine_wpm ? `${stats.avg_engine_wpm.toLocaleString()} words/min` : "–"}
          title="How fast the speech model turns your voice into text."
        />
        <Tile icon={<Cpu className="w-3.5 h-3.5" />} label="Speech model" value={modelLabel(activeModel)} />
        <Tile
          icon={<Clock className="w-3.5 h-3.5" />}
          label="Time saved"
          value={formatTimeSaved(stats?.total_words, stats?.avg_speaking_wpm)}
          title={`Compared with typing ${TYPING_WPM} words per minute.`}
        />
        <Tile
          icon={<BookOpen className="w-3.5 h-3.5" />}
          label="Librarian edits, all time"
          value={String(stats?.librarian_updates ?? 0)}
        />
      </div>

      <div className={`${CARD} space-y-4`}>
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-xs font-semibold text-white/90 flex items-center gap-1.5">
              {range === "all" ? "How long dictations take" : `Your last ${runs.length || ""} dictations`}
              <span
                title="Transcription is the speech model. Formatting and correction are the text model. The rest is stopping the microphone, going back to your app and pasting."
                className="text-white/40 cursor-help"
              >
                <Info className="w-3.5 h-3.5" />
              </span>
            </h3>
            <p className="text-[11px] text-white/50 mt-0.5">
              Time from stopping the recording until the text is pasted.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <div className="inline-flex p-1 rounded-xl bg-white/[0.04] border border-white/10 text-[11px]">
              {RANGES.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={range === item.id}
                  onClick={() => setRange(item.id)}
                  className={`px-2.5 py-1 rounded-lg transition ${
                    range === item.id ? "bg-[#5D6658] text-white font-semibold" : "text-white/60 hover:text-white"
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={copyMarkdown}
              disabled={!runs.length}
              title="Copy the numbers as Markdown"
              aria-label="Copy the numbers as Markdown"
              className="p-2 rounded-xl bg-white/[0.04] hover:bg-white/10 disabled:opacity-40 text-white/70 border border-white/10 transition"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-[#87B996]" /> : <Copy className="w-3.5 h-3.5" />}
            </button>
          </div>
        </div>
        {runs.length === 0 ? (
          <p className="py-10 text-center text-xs text-white/50">
            {isLoading ? "Loading…" : "Nothing measured yet. Dictate something to see how long it takes."}
          </p>
        ) : range === "all" ? (
          <Histogram runs={runs} />
        ) : (
          <RunsChart runs={runs} />
        )}
      </div>

      {speech.length > 0 && (
        <Table
          title="Speech models"
          columns={[
            { label: "Model" },
            { label: "Runs on" },
            { label: "Runs" },
            MEDIAN,
            P90,
            {
              label: "Fixed part",
              title: "What every dictation takes, however long it is: stopping the microphone, going back to your app and pasting.",
            },
            {
              label: "Per second of audio",
              title: "Extra time for each second you speak. Needs 3 or more dictations that differ by at least 5 seconds.",
            },
          ]}
          rows={speechRows}
        />
      )}
      {formatting.length > 0 && (
        <Table
          title="Text models for formatting"
          columns={[{ label: "Model" }, { label: "Runs" }, MEDIAN, P90]}
          rows={textRows(formatting)}
        />
      )}
      {corrections.length > 0 && (
        <Table
          title="Text models for self-correction"
          columns={[{ label: "Model" }, { label: "Runs" }, MEDIAN, P90]}
          rows={textRows(corrections)}
        />
      )}
      {hardwareSummary && <p className="text-[11px] text-white/40">{hardwareSummary}</p>}
    </div>
  );
};
