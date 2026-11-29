import { type TabProps, type TermixApp, useTranslation } from "@termix-ssh/plugin-sdk/frontend";
import { Smartphone } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { createWsAdbServerClient } from "./adb-ws-stream.js";
import { type ConnectionMode, createApi, type SavedDevice } from "./api.js";
import { AdbServerPanel } from "./components/AdbServerPanel.js";
import { ConnectButtons } from "./components/ConnectButtons.js";
import { DeviceControls } from "./components/DeviceControls.js";
import { Field } from "./components/Field.js";
import { LogPanel } from "./components/LogPanel.js";
import { SavedDeviceList } from "./components/SavedDeviceList.js";
import { ScreenView } from "./components/ScreenView.js";
import {
  DEFAULT_STREAM_SETTINGS,
  StreamSettingsFields,
  toSessionConfig,
} from "./components/StreamSettingsFields.js";
import { inputClass } from "./components/styles.js";
import { type AndroidKeyCode, AndroidKeyEventAction } from "./scrcpy-session.js";
import { type ConnectTarget, useScrcpyConnection } from "./use-scrcpy-connection.js";

export function createScrcpyTab(app: TermixApp) {
  const api = createApi(app);

  return function ScrcpyTab({ isVisible }: TabProps) {
    const { t } = useTranslation();
    const [mode, setMode] = useState<ConnectionMode>("direct");
    const [host, setHost] = useState("192.168.1.100");
    const [port, setPort] = useState("5555");
    const [stream, setStream] = useState(DEFAULT_STREAM_SETTINGS);
    const [canUseAdbServer, setCanUseAdbServer] = useState(false);
    const [savedDevices, setSavedDevices] = useState<SavedDevice[]>([]);

    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const stageRef = useRef<HTMLDivElement | null>(null);
    const conn = useScrcpyConnection(api);
    const connected = conn.phase === "connected";
    const connecting = conn.phase === "connecting";

    useEffect(() => {
      // Saved devices are a convenience: the tab works without them.
      if (isVisible) {
        api.listDevices().then(setSavedDevices, () => {});
      }
    }, [isVisible]);

    useEffect(() => {
      void app.hasPermission("adb-server").then(setCanUseAdbServer);
    }, []);

    const makeServerClient = useCallback(
      () => createWsAdbServerClient(api.openTarget({ mode: "adb-server" })),
      [],
    );

    const start = async (target: ConnectTarget) => {
      const canvas = canvasRef.current;
      if (!canvas || conn.phase !== "idle") {
        return;
      }
      const ok = await conn.connect(target, toSessionConfig(stream), canvas);
      if (!ok) {
        return;
      }
      stageRef.current?.focus();
      if (target.mode === "direct") {
        api.saveDevice(target.host, target.port).then(setSavedDevices, () => {});
      }
    };

    const connectDirect = () => {
      const cleanHost = host.trim();
      if (!cleanHost) {
        conn.setError(t("ui.error.deviceIpRequired"));
        return;
      }
      void start({ mode: "direct", host: cleanHost, port: Number(port) || 5555 });
    };

    const sendKey = async (keyCode: AndroidKeyCode) => {
      const ctrl = conn.session()?.controller;
      if (!ctrl) {
        return;
      }
      for (const action of [AndroidKeyEventAction.Down, AndroidKeyEventAction.Up]) {
        await ctrl.injectKeyCode({ action, keyCode, repeat: 0, metaState: 0 });
      }
    };

    const streamFields = <StreamSettingsFields value={stream} onChange={setStream} />;

    const modeButton = (value: ConnectionMode, label: string) => (
      <button
        type="button"
        disabled={connected || connecting}
        onClick={() => setMode(value)}
        className={`rounded border px-2 py-1 text-xs ${
          mode === value ? "border-primary font-semibold" : "border-border text-muted-foreground"
        }`}
      >
        {label}
      </button>
    );

    return (
      <div className="flex h-full min-h-0 flex-col gap-3 p-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
          <div className="flex items-center gap-2">
            <Smartphone className="h-4 w-4" />
            <span className="font-semibold">{t("ui.title")}</span>
            <span className="rounded border border-border px-2 py-0.5 text-xs text-muted-foreground">
              {conn.status}
            </span>
            {conn.videoSize.width > 0 && (
              <span className="text-xs text-muted-foreground">
                {conn.videoSize.width}x{conn.videoSize.height}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1">
            {modeButton("direct", t("ui.mode.direct"))}
            {canUseAdbServer && modeButton("adb-server", t("ui.mode.adbServer"))}
          </div>
        </div>

        {!connected && (
          <fieldset
            onKeyDown={(e: KeyboardEvent<HTMLFieldSetElement>) => {
              if (
                mode === "direct" &&
                e.key === "Enter" &&
                (e.target as HTMLElement)?.tagName === "INPUT"
              ) {
                e.preventDefault();
                connectDirect();
              }
            }}
            className="flex min-w-0 flex-col gap-2 rounded border border-border p-3"
          >
            {mode === "direct" ? (
              <div className="flex flex-wrap items-end gap-2">
                <Field label={t("ui.field.deviceIp")}>
                  <input
                    className={`w-44 ${inputClass}`}
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder="192.168.1.100"
                    required
                  />
                </Field>
                <Field label={t("ui.field.adbPort")}>
                  <input
                    className={`w-24 ${inputClass}`}
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                    placeholder="5555"
                    inputMode="numeric"
                    required
                  />
                </Field>
                {streamFields}
                <ConnectButtons
                  connecting={connecting}
                  label={t("ui.action.connect")}
                  onConnect={connectDirect}
                  onCancel={conn.cancel}
                />
              </div>
            ) : (
              <AdbServerPanel
                makeClient={makeServerClient}
                connecting={connecting}
                onMirror={(serial) => void start({ mode: "adb-server", serial })}
                onCancel={conn.cancel}
                onStatus={conn.setStatus}
                onError={conn.setError}
                onLog={conn.appendLog}
              >
                {streamFields}
              </AdbServerPanel>
            )}

            {mode === "direct" && (
              <SavedDeviceList
                devices={savedDevices}
                onPick={(d) => {
                  setHost(d.host);
                  setPort(String(d.port));
                }}
                onRemove={(d) => api.removeDevice(d.id).then(setSavedDevices, () => {})}
              />
            )}
          </fieldset>
        )}

        {conn.error && (
          <div className="rounded border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {conn.error}
          </div>
        )}

        {connected && (
          <DeviceControls
            onKey={(keyCode) => void sendKey(keyCode)}
            onRotate={() => void conn.session()?.controller?.rotateDevice()}
            onDisconnect={() => void conn.disconnect()}
          />
        )}

        <ScreenView
          canvasRef={canvasRef}
          stageRef={stageRef}
          session={conn.session}
          showHint={!connected && !connecting}
        />

        <LogPanel logs={conn.logs} open={connecting || Boolean(conn.error)} />
      </div>
    );
  };
}
