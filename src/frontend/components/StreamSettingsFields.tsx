import { useTranslation } from "@termix-ssh/plugin-sdk/frontend";
import type { ScrcpySessionConfig } from "../scrcpy-session.js";
import { Field } from "./Field.js";
import { inputClass } from "./styles.js";

export interface StreamSettings {
  maxSize: string;
  bitRateMbps: string;
  maxFps: string;
}

export const DEFAULT_STREAM_SETTINGS: StreamSettings = {
  maxSize: "1080",
  bitRateMbps: "4",
  maxFps: "60",
};

/** Turns the form's text values into a clamped session config. */
export function toSessionConfig(settings: StreamSettings): ScrcpySessionConfig {
  return {
    maxSize: Math.max(320, Number(settings.maxSize) || 1080),
    videoBitRate: Math.max(500_000, (Number(settings.bitRateMbps) || 4) * 1_000_000),
    maxFps: Math.max(15, Math.min(120, Number(settings.maxFps) || 60)),
  };
}

export function StreamSettingsFields({
  value,
  onChange,
}: {
  value: StreamSettings;
  onChange: (next: StreamSettings) => void;
}) {
  const { t } = useTranslation();
  const bind = (key: keyof StreamSettings) => ({
    value: value[key],
    onChange: (e: { target: { value: string } }) => onChange({ ...value, [key]: e.target.value }),
  });
  return (
    <>
      <Field label={t("ui.field.maxSize")}>
        <input className={`w-20 ${inputClass}`} inputMode="numeric" {...bind("maxSize")} />
      </Field>
      <Field label={t("ui.field.mbps")}>
        <input className={`w-16 ${inputClass}`} inputMode="numeric" {...bind("bitRateMbps")} />
      </Field>
      <Field label={t("ui.field.fps")}>
        <input className={`w-16 ${inputClass}`} inputMode="numeric" {...bind("maxFps")} />
      </Field>
    </>
  );
}
