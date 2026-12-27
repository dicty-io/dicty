import React, { useEffect, useState } from "react";
import { EyeOff } from "lucide-react";
import { ToggleSwitch } from "./ToggleSwitch";
import { engineApi } from "../services/engineApi";
import {
  dictationSettings,
  uniqueDevices,
  useDictationSettings,
  type ActivationStyle,
  type MediaBehavior,
} from "../services/dictationSettings";

const SELECT_CLASS =
  "bg-white/[0.06] hover:bg-white/10 border border-white/15 rounded-xl px-3 py-1.5 text-xs text-white focus:outline-none cursor-pointer w-48 shrink-0";
const OPTION_CLASS = "bg-[#181B20] text-white";

const MEDIA_OPTIONS: { id: MediaBehavior; label: string }[] = [
  { id: "pause", label: "Pause (Default)" },
  { id: "keep_playing", label: "Keep playing" },
  { id: "lower", label: "Lower volume" },
  { id: "mute", label: "Mute" },
];

const Row: React.FC<{
  title: React.ReactNode;
  description: string;
  children: React.ReactNode;
}> = ({ title, description, children }) => (
  <div className="flex items-center justify-between gap-6 py-3.5 first:pt-0 last:pb-0">
    <div className="min-w-0">
      <span className="text-xs font-semibold text-white flex items-center gap-1.5">{title}</span>
      <span className="text-[11px] text-white/50 block mt-0.5 leading-relaxed">{description}</span>
    </div>
    {children}
  </div>
);

/// The "Dictation & Playback" section of the macOS preferences.
export const DictationPlaybackSettings: React.FC = () => {
  const settings = useDictationSettings();
  const update = dictationSettings.update;
  const [devices, setDevices] = useState<string[]>([]);

  useEffect(() => {
    let isMounted = true;
    engineApi
      .getDevices()
      .then((res) => {
        if (isMounted && Array.isArray(res?.devices)) {
          setDevices(uniqueDevices<{ name: string }>(res.devices).map((device) => device.name));
        }
      })
      .catch(() => {});
    return () => {
      isMounted = false;
    };
  }, []);

  // Keep an unplugged microphone visible instead of silently showing another one.
  const isMissing = !!settings.inputDeviceName && !devices.includes(settings.inputDeviceName);

  return (
    <div className="space-y-4">
      <h3 className="text-base font-semibold text-white tracking-tight">Dictation & Playback</h3>

      <div className="p-5 rounded-2xl bg-white/[0.03] border border-white/10 divide-y divide-white/[0.06]">
        <Row title="Microphone" description="The input Dicty records from.">
          <select
            value={settings.inputDeviceName}
            onChange={(e) => update({ inputDeviceName: e.target.value })}
            aria-label="Microphone"
            className={SELECT_CLASS}
          >
            <option value="" className={OPTION_CLASS}>
              System default
            </option>
            {isMissing && (
              <option value={settings.inputDeviceName} className={OPTION_CLASS}>
                {settings.inputDeviceName} (not connected)
              </option>
            )}
            {devices.map((name) => (
              <option key={name} value={name} className={OPTION_CLASS}>
                {name}
              </option>
            ))}
          </select>
        </Row>

        <Row
          title="Activation style"
          description={
            settings.activationStyle === "hold"
              ? "Push-to-talk: hold the shortcut to speak, release it when you're done."
              : "Toggle: press the shortcut once to start, press it again to stop."
          }
        >
          <select
            value={settings.activationStyle}
            onChange={(e) => update({ activationStyle: e.target.value as ActivationStyle })}
            aria-label="Activation style"
            className={SELECT_CLASS}
          >
            <option value="toggle" className={OPTION_CLASS}>
              Toggle (Default)
            </option>
            <option value="hold" className={OPTION_CLASS}>
              Hold to talk
            </option>
          </select>
        </Row>

        <Row
          title="Auto-paste dictation"
          description="Types the text into the app in front. When off, it is only copied to the clipboard."
        >
          <ToggleSwitch
            checked={settings.autoPaste}
            onChange={(value) => update({ autoPaste: value })}
            ariaLabel="Auto-paste dictation"
          />
        </Row>

        {settings.autoPaste && (
          <Row
            title="Restore clipboard after paste"
            description="Keeps the links, text, files and images you copied before on the clipboard after dictating."
          >
            <ToggleSwitch
              checked={settings.restoreClipboard}
              onChange={(value) => update({ restoreClipboard: value })}
              ariaLabel="Restore clipboard after paste"
            />
          </Row>
        )}

        {settings.autoPaste && (
          <Row
            title="Learn from my corrections"
            description="When you fix a misheard word right after dictating, Dicty offers to add it to Words. Reads only the text around what it typed, never password fields, and is off in Incognito."
          >
            <ToggleSwitch
              checked={settings.learnFromEdits}
              onChange={(value) => update({ learnFromEdits: value })}
              ariaLabel="Learn from my corrections"
            />
          </Row>
        )}

        <Row
          title={
            <>
              Incognito mode <EyeOff className="w-3.5 h-3.5 text-white/50" />
            </>
          }
          description="Recordings are deleted right after transcription and the text is left out of your history."
        >
          <ToggleSwitch
            checked={settings.incognito}
            onChange={(value) => update({ incognito: value })}
            ariaLabel="Incognito mode"
          />
        </Row>

        <Row
          title="Email sender name"
          description="Used to sign off emails written with the Email style, instead of [Your Name]."
        >
          <input
            type="text"
            value={settings.authorName}
            onChange={(e) => update({ authorName: e.target.value })}
            placeholder="Bruce Wayne"
            aria-label="Email sender name"
            className="bg-black/30 border border-white/15 rounded-xl px-3 py-1.5 text-xs text-white placeholder:text-white/30 focus:outline-none focus:border-white/30 w-48 shrink-0"
          />
        </Row>

        <Row
          title="Playback when recording"
          description="What happens to music and videos while you dictate. Meetings are never affected."
        >
          <select
            value={settings.mediaBehavior}
            onChange={(e) => update({ mediaBehavior: e.target.value as MediaBehavior })}
            aria-label="Playback when recording"
            className={SELECT_CLASS}
          >
            {MEDIA_OPTIONS.map((option) => (
              <option key={option.id} value={option.id} className={OPTION_CLASS}>
                {option.label}
              </option>
            ))}
          </select>
        </Row>

        {settings.mediaBehavior === "pause" && (
          <Row
            title="Resume media after recording"
            description="Starts playback again in the apps Dicty paused, and only in those."
          >
            <ToggleSwitch
              checked={settings.resumeMedia}
              onChange={(value) => update({ resumeMedia: value })}
              ariaLabel="Resume media after recording"
            />
          </Row>
        )}
      </div>
    </div>
  );
};
