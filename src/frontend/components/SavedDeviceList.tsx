import { useTranslation } from "@termix-ssh/plugin-sdk/frontend";
import { Trash2 } from "lucide-react";
import type { SavedDevice } from "../api.js";

export function SavedDeviceList({
  devices,
  onPick,
  onRemove,
}: {
  devices: SavedDevice[];
  onPick: (device: SavedDevice) => void;
  onRemove: (device: SavedDevice) => void;
}) {
  const { t } = useTranslation();
  if (devices.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-1">
      <span className="text-xs text-muted-foreground">{t("ui.recent")}</span>
      {devices.map((d) => (
        <span
          key={d.id}
          className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-xs"
        >
          <button type="button" onClick={() => onPick(d)} className="hover:underline">
            {d.label}
          </button>
          <button
            type="button"
            aria-label={t("ui.action.remove", { label: d.label })}
            onClick={() => onRemove(d)}
            className="text-muted-foreground hover:text-destructive"
          >
            <Trash2 className="h-3 w-3" />
          </button>
        </span>
      ))}
    </div>
  );
}
