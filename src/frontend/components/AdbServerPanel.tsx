import { useTranslation } from "@termix-ssh/plugin-sdk/frontend";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@termix-ssh/plugin-sdk/ui";
import type { AdbServerClient } from "@yume-chan/adb";
import { MonitorSmartphone, RefreshCw, Wifi } from "lucide-react";
import { useState } from "react";
import { errorMessage } from "../api.js";
import { ConnectButtons } from "./ConnectButtons.js";
import { buttonClass, inputClass } from "./styles.js";

interface ServerDevice {
  serial: string;
  model?: string;
}

/**
 * ADB server mode: list devices known to the host's ADB server, pair and
 * connect Android 11+ wireless debugging, then mirror the selected device.
 */
export function AdbServerPanel({
  makeClient,
  connecting,
  onMirror,
  onCancel,
  onStatus,
  onError,
  onLog,
  children,
}: {
  makeClient: () => AdbServerClient;
  connecting: boolean;
  onMirror: (serial: string | undefined) => void;
  onCancel: () => void;
  onStatus: (msg: string) => void;
  onError: (msg: string | null) => void;
  onLog: (line: string) => void;
  /** Stream settings fields. */
  children?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const [devices, setDevices] = useState<ServerDevice[]>([]);
  const [selected, setSelected] = useState("");
  const [pairAddress, setPairAddress] = useState("");
  const [pairCode, setPairCode] = useState("");
  const [wirelessAddress, setWirelessAddress] = useState("");

  /** Runs one ADB server action, reporting failures the same way. */
  const run = async (action: () => Promise<void>) => {
    onError(null);
    try {
      await action();
    } catch (err) {
      onError(errorMessage(err));
      onStatus(t("ui.status.error"));
    }
  };

  const refresh = () =>
    run(async () => {
      onStatus(t("ui.status.querying"));
      const list = (await makeClient().getDevices()).map((d) => ({
        serial: d.serial,
        model: d.model,
      }));
      setDevices(list);
      if (list.length > 0 && !selected) {
        setSelected(list[0]?.serial);
      }
      onStatus(t("ui.status.serverReady", { count: list.length }));
    });

  const pair = () => {
    const address = pairAddress.trim();
    const code = pairCode.trim();
    if (!address || !code) {
      return;
    }
    return run(async () => {
      onStatus(t("ui.status.pairing", { address }));
      await makeClient().wireless.pair(address, code);
      onLog(t("ui.log.paired", { address }));
      onStatus(t("ui.status.paired"));
    });
  };

  const wirelessConnect = () => {
    const address = wirelessAddress.trim();
    if (!address) {
      return;
    }
    return run(async () => {
      onStatus(t("ui.status.serverConnecting", { address }));
      await makeClient().wireless.connect(address);
      onLog(t("ui.log.serverConnected", { address }));
      await refresh();
    });
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-end gap-2">
        <button type="button" onClick={() => void refresh()} className={buttonClass}>
          <RefreshCw className="h-3.5 w-3.5" />
          {t("ui.action.listDevices")}
        </button>
        {devices.length > 0 && (
          <Select value={selected} onValueChange={setSelected}>
            <SelectTrigger className="h-7 w-52 text-xs">
              <SelectValue placeholder={t("ui.server.selectDevice")} />
            </SelectTrigger>
            <SelectContent>
              {devices.map((d) => (
                <SelectItem key={d.serial} value={d.serial}>
                  {d.model ? `${d.model} (${d.serial})` : d.serial}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        {children}
        <ConnectButtons
          connecting={connecting}
          label={t("ui.action.mirror")}
          icon={MonitorSmartphone}
          onConnect={() => onMirror(selected || devices[0]?.serial)}
          onCancel={onCancel}
        />
      </div>

      <div className="flex flex-wrap items-end gap-2 border-t border-border pt-2">
        <input
          className={`w-44 text-xs ${inputClass}`}
          placeholder={t("ui.server.pairAddress")}
          value={pairAddress}
          onChange={(e) => setPairAddress(e.target.value)}
        />
        <input
          className={`w-28 text-xs ${inputClass}`}
          placeholder={t("ui.server.pairCode")}
          value={pairCode}
          onChange={(e) => setPairCode(e.target.value)}
        />
        <button type="button" onClick={() => void pair()} className={buttonClass}>
          {t("ui.action.pair")}
        </button>
        <input
          className={`w-44 text-xs ${inputClass}`}
          placeholder={t("ui.server.connectAddress")}
          value={wirelessAddress}
          onChange={(e) => setWirelessAddress(e.target.value)}
        />
        <button type="button" onClick={() => void wirelessConnect()} className={buttonClass}>
          <Wifi className="h-3 w-3" />
          {t("ui.action.adbConnect")}
        </button>
      </div>
    </div>
  );
}
