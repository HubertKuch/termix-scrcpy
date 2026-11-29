import { useTranslation } from "@termix-ssh/plugin-sdk/frontend";
import {
  Circle,
  type LucideIcon,
  Power,
  RotateCw,
  Square,
  Undo2,
  Unplug,
  Volume2,
  VolumeX,
} from "lucide-react";
import { AndroidKeyCode } from "../scrcpy-session.js";
import { buttonClass } from "./styles.js";

const KEYS: Array<{ label: string; icon: LucideIcon; keyCode: AndroidKeyCode }> = [
  { label: "ui.key.back", icon: Undo2, keyCode: AndroidKeyCode.AndroidBack },
  { label: "ui.key.home", icon: Circle, keyCode: AndroidKeyCode.AndroidHome },
  { label: "ui.key.recents", icon: Square, keyCode: AndroidKeyCode.AndroidAppSwitch },
  { label: "ui.key.volumeUp", icon: Volume2, keyCode: AndroidKeyCode.VolumeUp },
  { label: "ui.key.volumeDown", icon: VolumeX, keyCode: AndroidKeyCode.VolumeDown },
  { label: "ui.key.power", icon: Power, keyCode: AndroidKeyCode.Power },
];

/** Android navigation and hardware keys shown while a session runs. */
export function DeviceControls({
  onKey,
  onRotate,
  onDisconnect,
}: {
  onKey: (keyCode: AndroidKeyCode) => void;
  onRotate: () => void;
  onDisconnect: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {KEYS.map(({ label, icon: Icon, keyCode }) => (
        <button key={label} type="button" onClick={() => onKey(keyCode)} className={buttonClass}>
          <Icon className="h-3.5 w-3.5" /> {t(label)}
        </button>
      ))}
      <button type="button" onClick={onRotate} className={buttonClass}>
        <RotateCw className="h-3.5 w-3.5" /> {t("ui.action.rotate")}
      </button>
      <button
        type="button"
        onClick={onDisconnect}
        className="ml-auto inline-flex items-center gap-1 rounded border border-destructive px-2.5 py-1 text-xs text-destructive"
      >
        <Unplug className="h-3.5 w-3.5" /> {t("ui.action.disconnect")}
      </button>
    </div>
  );
}
