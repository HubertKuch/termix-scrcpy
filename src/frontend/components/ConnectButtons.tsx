import { Plug, X, type LucideIcon } from "lucide-react";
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
  return (
    <>
      <button type="button" disabled={connecting} onClick={onConnect} className={primaryButtonClass}>
        <Icon className="h-3.5 w-3.5" />
        {connecting ? "Connecting..." : label}
      </button>
      {connecting && (
        <button type="button" onClick={onCancel} className={dangerButtonClass}>
          <X className="h-3.5 w-3.5" />
          Cancel
        </button>
      )}
    </>
  );
}
