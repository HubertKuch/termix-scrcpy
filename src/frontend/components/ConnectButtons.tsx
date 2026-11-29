import { useTranslation } from "@termix-ssh/plugin-sdk/frontend";
import { type LucideIcon, Plug, X } from "lucide-react";
import { dangerButtonClass, primaryButtonClass } from "./styles.js";

export function ConnectButtons({
  connecting,
  label,
  icon: Icon = Plug,
  onConnect,
  onCancel,
}: {
  connecting: boolean;
  label: string;
  icon?: LucideIcon;
  onConnect: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <button
        type="button"
        disabled={connecting}
        onClick={onConnect}
        className={primaryButtonClass}
      >
        <Icon className="h-3.5 w-3.5" />
        {connecting ? t("ui.action.connecting") : label}
      </button>
      {connecting && (
        <button type="button" onClick={onCancel} className={dangerButtonClass}>
          <X className="h-3.5 w-3.5" />
          {t("ui.action.cancel")}
        </button>
      )}
    </>
  );
}
