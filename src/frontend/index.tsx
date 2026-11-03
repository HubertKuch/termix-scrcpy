import {
  Circle,
  MonitorSmartphone,
  Plug,
  Power,
  RefreshCw,
  RotateCw,
  Smartphone,
  Square,
  Trash2,
  Undo2,
  Unplug,
  Volume2,
  VolumeX,
  Wifi,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import {
  type TabProps,
  type TermixApp,
} from "@termix-ssh/plugin-sdk/frontend";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@termix-ssh/plugin-sdk/ui";
import type { AdbServerClient } from "@yume-chan/adb";
import {
  connectDirectAdb,
  createWsAdbServerClient,
  type OpenWsTarget,
} from "./adb-ws-stream.js";
import {
  AndroidKeyCode,
  AndroidKeyEventAction,
  AndroidMotionEventAction,
  clientToVideoCoords,
  mapActionButton,
  mapBrowserButtons,
  mapKeyboardEventToAndroid,
  ScrcpyPointerId,
  startScrcpySession,
  type ScrcpySessionHandle,
} from "./scrcpy-session.js";

const TAB_ID = "scrcpy";

type ConnectionMode = "direct" | "adb-server";

interface SavedDevice {
  id: string;
  label: string;
  host: string;
  port: number;
  mode: ConnectionMode;
  updatedAt: number;
}

interface AdbDeviceSummary {
  serial: string;
  state: string;
  model?: string;
}

function buildOpenWsTarget(
  app: TermixApp,
  endpoint: { mode: ConnectionMode; host: string; port: number },
): OpenWsTarget {
  return async () => {
    const { data } = await app.api.post<{ token: string }>("/sessions", endpoint);
    const target = await app.wsUrl("/tcp");
    if (!target) {
      throw new Error("Could not resolve Termix WebSocket URL");
    }
    const url = new URL(target.url, window.location.href);
    url.searchParams.set("token", data.token);
    return {
      url: url.toString(),
      protocols: target.protocols,
    };
  };
}

function createScrcpyTab(app: TermixApp) {
  return function ScrcpyTab({ isVisible }: TabProps) {
    const [mode, setMode] = useState<ConnectionMode>("direct");
    const [host, setHost] = useState("192.168.1.100");
    const [port, setPort] = useState("5555");
    const [serverHost, setServerHost] = useState("127.0.0.1");
    const [serverPort, setServerPort] = useState("5037");

    // Wireless debugging pairing & connect via ADB server
    const [pairAddress, setPairAddress] = useState("");
    const [pairCode, setPairCode] = useState("");
    const [wirelessAddress, setWirelessAddress] = useState("");
    const [serverDevices, setServerDevices] = useState<AdbDeviceSummary[]>([]);
    const [selectedSerial, setSelectedSerial] = useState("");

    // Stream settings
    const [maxSize, setMaxSize] = useState("1080");
    const [bitRateMbps, setBitRateMbps] = useState("4");
    const [maxFps, setMaxFps] = useState("60");

    // Runtime state
    const [status, setStatus] = useState("Idle");
    const [error, setError] = useState<string | null>(null);
    const [connected, setConnected] = useState(false);
    const [connecting, setConnecting] = useState(false);
    const [videoSize, setVideoSize] = useState({ width: 0, height: 0 });
    const [savedDevices, setSavedDevices] = useState<SavedDevice[]>([]);
    const [logs, setLogs] = useState<string[]>([]);

    const canvasRef = useRef<HTMLCanvasElement | null>(null);
    const stageRef = useRef<HTMLDivElement | null>(null);
    const sessionRef = useRef<ScrcpySessionHandle | null>(null);
    const connectAbortRef = useRef<AbortController | null>(null);
    const connectRunRef = useRef(0);
    const activePointerIdRef = useRef<number | null>(null);

    const appendLog = useCallback((line: string) => {
      setLogs((prev) => [...prev.slice(-39), line]);
    }, []);

    const loadSavedDevices = useCallback(async () => {
      try {
        const { data } = await app.api.get<{ devices: SavedDevice[] }>(
          "/devices",
        );
        setSavedDevices(data.devices ?? []);
      } catch {
        // Non-fatal in POC if KV is unavailable in test mocks.
      }
    }, []);

    useEffect(() => {
      if (isVisible) void loadSavedDevices();
    }, [isVisible, loadSavedDevices]);

    const cancelConnect = useCallback(() => {
      connectRunRef.current += 1;
      connectAbortRef.current?.abort();
      connectAbortRef.current = null;
      setConnecting(false);
      setConnected(false);
      setStatus("Cancelled");
    }, []);

    const disconnect = useCallback(async () => {
      connectRunRef.current += 1;
      connectAbortRef.current?.abort();
      connectAbortRef.current = null;
      const current = sessionRef.current;
      sessionRef.current = null;
      setConnected(false);
      setConnecting(false);
      setVideoSize({ width: 0, height: 0 });
      if (current) {
        await current.close();
      }
      setStatus("Disconnected");
    }, []);

    useEffect(() => {
      return () => {
        connectAbortRef.current?.abort();
        void sessionRef.current?.close();
      };
    }, []);

    const saveCurrentTarget = useCallback(
      async (targetHost: string, targetPort: number, targetMode: ConnectionMode) => {
        try {
          const { data } = await app.api.post<{ devices: SavedDevice[] }>(
            "/devices",
            {
              host: targetHost,
              port: targetPort,
              mode: targetMode,
              label:
                targetMode === "adb-server"
                  ? `ADB Server ${targetHost}:${targetPort}`
                  : `${targetHost}:${targetPort}`,
            },
          );
          setSavedDevices(data.devices ?? []);
        } catch {
          // Ignore save failure in POC.
        }
      },
      [],
    );

    const removeSavedDevice = useCallback(async (id: string) => {
      try {
        const { data } = await app.api.delete<{ devices: SavedDevice[] }>(
          `/devices/${encodeURIComponent(id)}`,
        );
        setSavedDevices(data.devices ?? []);
      } catch {
        // Ignore.
      }
    }, []);

    const makeServerClient = useCallback((): AdbServerClient => {
      const parsedPort = Number(serverPort) || 5037;
      const openTarget = buildOpenWsTarget(app, {
        mode: "adb-server",
        host: serverHost.trim() || "127.0.0.1",
        port: parsedPort,
      });
      return createWsAdbServerClient(openTarget);
    }, [serverHost, serverPort]);

    const refreshServerDevices = useCallback(async () => {
      setError(null);
      try {
        setStatus("Querying ADB server...");
        const client = makeServerClient();
        const list = await client.getDevices();
        const mapped = list.map((d) => ({
          serial: d.serial,
          state: "device",
          model: d.model,
        }));
        setServerDevices(mapped);
        if (mapped.length > 0 && !selectedSerial) {
          setSelectedSerial(mapped[0].serial);
        }
        setStatus(`ADB server ready (${mapped.length} device(s))`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        setStatus("Error");
      }
    }, [makeServerClient, selectedSerial]);

    const handlePairDevice = async () => {
      if (!pairAddress.trim() || !pairCode.trim()) return;
      setError(null);
      try {
        setStatus(`Pairing ${pairAddress.trim()}...`);
        const client = makeServerClient();
        await client.wireless.pair(pairAddress.trim(), pairCode.trim());
        appendLog(`Paired ${pairAddress.trim()}`);
        setStatus("Paired. Now connect using the IP:port shown on device.");
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    };

    const handleWirelessConnect = async () => {
      if (!wirelessAddress.trim()) return;
      setError(null);
      try {
        setStatus(`Connecting ADB server to ${wirelessAddress.trim()}...`);
        const client = makeServerClient();
        await client.wireless.connect(wirelessAddress.trim());
        appendLog(`ADB server connected to ${wirelessAddress.trim()}`);
        await refreshServerDevices();
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    };

    const connect = async () => {
      if (connecting || connected) return;

      const canvas = canvasRef.current;
      if (!canvas) {
        setError("Canvas element not mounted");
        return;
      }

      const runId = ++connectRunRef.current;
      const abortController = new AbortController();
      connectAbortRef.current = abortController;

      setError(null);
      setConnecting(true);
      setStatus("Preparing connection...");
      setLogs([]);

      try {
        const parsedMaxSize = Math.max(320, Number(maxSize) || 1080);
        const parsedBitRate = Math.max(500_000, (Number(bitRateMbps) || 4) * 1_000_000);
        const parsedMaxFps = Math.max(15, Math.min(120, Number(maxFps) || 60));

        let adb;
        if (mode === "direct") {
          const cleanHost = host.trim();
          const parsedPort = Number(port) || 5555;
          if (!cleanHost) {
            throw new Error("Device IP is required");
          }
          const openTarget = buildOpenWsTarget(app, {
            mode: "direct",
            host: cleanHost,
            port: parsedPort,
          });
          adb = await connectDirectAdb(
            openTarget,
            async () => {
              const { data } = await app.api.get<{
                privateKeyBase64: string;
                name: string;
              }>("/adb-key");
              return data;
            },
            `${cleanHost}:${parsedPort}`,
            (msg) => {
              if (connectRunRef.current === runId) setStatus(msg);
            },
            abortController.signal,
            appendLog,
          );
          void saveCurrentTarget(cleanHost, parsedPort, "direct");
        } else {
          const cleanServerHost = serverHost.trim() || "127.0.0.1";
          const parsedServerPort = Number(serverPort) || 5037;
          const client = createWsAdbServerClient(
            buildOpenWsTarget(app, {
              mode: "adb-server",
              host: cleanServerHost,
              port: parsedServerPort,
            }),
            abortController.signal,
          );
          const targetSerial = selectedSerial || serverDevices[0]?.serial;
          setStatus("Connecting via ADB server...");
          adb = await client.createAdb(
            targetSerial ? { serial: targetSerial } : { tcp: true },
          );
          void saveCurrentTarget(cleanServerHost, parsedServerPort, "adb-server");
        }

        const handle = await startScrcpySession({
          adb,
          canvas,
          config: {
            maxSize: parsedMaxSize,
            videoBitRate: parsedBitRate,
            maxFps: parsedMaxFps,
          },
          signal: abortController.signal,
          onStatus: (msg) => {
            if (connectRunRef.current === runId) setStatus(msg);
          },
          onLog: appendLog,
          onSizeChanged: setVideoSize,
          onExit: () => {
            if (connectRunRef.current !== runId) return;
            sessionRef.current = null;
            setConnected(false);
            setConnecting(false);
            setStatus("Session exited");
          },
        });

        if (connectRunRef.current !== runId || abortController.signal.aborted) {
          await handle.close();
          return;
        }

        connectAbortRef.current = null;
        sessionRef.current = handle;
        setConnected(true);
        setConnecting(false);
        stageRef.current?.focus();
      } catch (err) {
        if (connectRunRef.current !== runId || abortController.signal.aborted) {
          return;
        }
        connectAbortRef.current = null;
        const msg = err instanceof Error ? err.message : String(err);
        setError(msg);
        setStatus("Connection failed");
        setConnecting(false);
        setConnected(false);
      }
    };

    const sendKeyClick = async (keyCode: AndroidKeyCode) => {
      const ctrl = sessionRef.current?.controller;
      if (!ctrl) return;
      await ctrl.injectKeyCode({
        action: AndroidKeyEventAction.Down,
        keyCode,
        repeat: 0,
        metaState: 0,
      });
      await ctrl.injectKeyCode({
        action: AndroidKeyEventAction.Up,
        keyCode,
        repeat: 0,
        metaState: 0,
      });
    };

    const handlePointer = (
      action: AndroidMotionEventAction,
      e: ReactPointerEvent<HTMLCanvasElement>,
    ) => {
      const session = sessionRef.current;
      const canvas = canvasRef.current;
      if (!session?.controller || !canvas) return;

      const coords = clientToVideoCoords(e, canvas, session.videoSize);
      if (!coords) return;

      const pointerId =
        e.pointerType === "touch"
          ? BigInt(e.pointerId)
          : ScrcpyPointerId.Mouse;

      if (action === AndroidMotionEventAction.Down) {
        activePointerIdRef.current = e.pointerId;
        canvas.setPointerCapture(e.pointerId);
        stageRef.current?.focus();
      } else if (
        action === AndroidMotionEventAction.Up ||
        action === AndroidMotionEventAction.Cancel
      ) {
        if (activePointerIdRef.current === e.pointerId) {
          activePointerIdRef.current = null;
        }
      } else if (
        action === AndroidMotionEventAction.Move &&
        e.buttons === 0 &&
        e.pointerType !== "touch"
      ) {
        return;
      }

      const pressure =
        action === AndroidMotionEventAction.Up ||
        action === AndroidMotionEventAction.Cancel
          ? 0
          : 1;

      void session.controller.injectTouch({
        action,
        pointerId,
        pointerX: coords.x,
        pointerY: coords.y,
        videoWidth: session.videoSize.width,
        videoHeight: session.videoSize.height,
        pressure,
        actionButton: mapActionButton(e.button),
        buttons: mapBrowserButtons(e.buttons),
      });
    };

    const handleWheel = (e: ReactWheelEvent<HTMLCanvasElement>) => {
      const session = sessionRef.current;
      const canvas = canvasRef.current;
      if (!session?.controller || !canvas) return;
      const coords = clientToVideoCoords(e, canvas, session.videoSize);
      if (!coords) return;

      const clampDelta = (v: number) => Math.max(-1, Math.min(1, -v / 120));
      void session.controller.injectScroll({
        pointerX: coords.x,
        pointerY: coords.y,
        videoWidth: session.videoSize.width,
        videoHeight: session.videoSize.height,
        scrollX: clampDelta(e.deltaX),
        scrollY: clampDelta(e.deltaY),
        buttons: 0,
      });
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
      const ctrl = sessionRef.current?.controller;
      if (!ctrl) return;
      const mapped = mapKeyboardEventToAndroid(e.nativeEvent);
      if (mapped) {
        e.preventDefault();
        void ctrl.injectKeyCode({
          action: AndroidKeyEventAction.Down,
          keyCode: mapped.keyCode,
          repeat: e.repeat ? 1 : 0,
          metaState: mapped.metaState,
        });
      } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        void ctrl.injectText(e.key);
      }
    };

    const handleKeyUp = (e: React.KeyboardEvent<HTMLDivElement>) => {
      const ctrl = sessionRef.current?.controller;
      if (!ctrl) return;
      const mapped = mapKeyboardEventToAndroid(e.nativeEvent);
      if (mapped) {
        e.preventDefault();
        void ctrl.injectKeyCode({
          action: AndroidKeyEventAction.Up,
          keyCode: mapped.keyCode,
          repeat: 0,
          metaState: mapped.metaState,
        });
      }
    };

    return (
      <div className="flex h-full min-h-0 flex-col gap-3 p-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
          <div className="flex items-center gap-2">
            <Smartphone className="h-4 w-4" />
            <span className="font-semibold">Scrcpy (Wi-Fi ADB POC)</span>
            <span className="rounded border border-border px-2 py-0.5 text-xs text-muted-foreground">
              {status}
            </span>
            {videoSize.width > 0 && (
              <span className="text-xs text-muted-foreground">
                {videoSize.width}x{videoSize.height}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={connected || connecting}
              onClick={() => setMode("direct")}
              className={`rounded border px-2 py-1 text-xs ${
                mode === "direct"
                  ? "border-primary font-semibold"
                  : "border-border text-muted-foreground"
              }`}
            >
              Direct TCP (IP:5555)
            </button>
            <button
              type="button"
              disabled={connected || connecting}
              onClick={() => setMode("adb-server")}
              className={`rounded border px-2 py-1 text-xs ${
                mode === "adb-server"
                  ? "border-primary font-semibold"
                  : "border-border text-muted-foreground"
              }`}
            >
              ADB Server (5037)
            </button>
          </div>
        </div>

        {!connected && (
          <div
            onKeyDown={(e: ReactKeyboardEvent<HTMLDivElement>) => {
              if (e.key === "Enter" && (e.target as HTMLElement)?.tagName === "INPUT") {
                e.preventDefault();
                void connect();
              }
            }}
            className="flex flex-col gap-2 rounded border border-border p-3"
          >
            {mode === "direct" ? (
              <div className="flex flex-wrap items-end gap-2">
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">Device IP</span>
                  <input
                    className="w-44 rounded border border-border bg-transparent px-2 py-1"
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder="192.168.1.100"
                    required
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">ADB Port</span>
                  <input
                    className="w-24 rounded border border-border bg-transparent px-2 py-1"
                    value={port}
                    onChange={(e) => setPort(e.target.value)}
                    placeholder="5555"
                    required
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">Max Size</span>
                  <input
                    className="w-20 rounded border border-border bg-transparent px-2 py-1"
                    value={maxSize}
                    onChange={(e) => setMaxSize(e.target.value)}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">Mbps</span>
                  <input
                    className="w-16 rounded border border-border bg-transparent px-2 py-1"
                    value={bitRateMbps}
                    onChange={(e) => setBitRateMbps(e.target.value)}
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="text-xs text-muted-foreground">FPS</span>
                  <input
                    className="w-16 rounded border border-border bg-transparent px-2 py-1"
                    value={maxFps}
                    onChange={(e) => setMaxFps(e.target.value)}
                  />
                </label>
                <button
                  type="button"
                  disabled={connecting}
                  onClick={() => void connect()}
                  className="inline-flex items-center gap-1 rounded border border-primary px-3 py-1 font-medium"
                >
                  <Plug className="h-3.5 w-3.5" />
                  {connecting ? "Connecting..." : "Connect"}
                </button>
                {connecting && (
                  <button
                    type="button"
                    onClick={cancelConnect}
                    className="inline-flex items-center gap-1 rounded border border-destructive px-3 py-1 font-medium text-destructive"
                  >
                    <X className="h-3.5 w-3.5" />
                    Cancel
                  </button>
                )}
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-end gap-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-muted-foreground">ADB Server Host</span>
                    <input
                      className="w-36 rounded border border-border bg-transparent px-2 py-1"
                      value={serverHost}
                      onChange={(e) => setServerHost(e.target.value)}
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-xs text-muted-foreground">Port</span>
                    <input
                      className="w-20 rounded border border-border bg-transparent px-2 py-1"
                      value={serverPort}
                      onChange={(e) => setServerPort(e.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => void refreshServerDevices()}
                    className="inline-flex items-center gap-1 rounded border border-border px-2.5 py-1 text-xs"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    List Devices
                  </button>
                  {serverDevices.length > 0 && (
                    <Select
                      value={selectedSerial}
                      onValueChange={setSelectedSerial}
                    >
                      <SelectTrigger className="h-7 w-52 text-xs">
                        <SelectValue placeholder="Select device" />
                      </SelectTrigger>
                      <SelectContent>
                        {serverDevices.map((d) => (
                          <SelectItem key={d.serial} value={d.serial}>
                            {d.model ? `${d.model} (${d.serial})` : d.serial}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                  <button
                    type="button"
                    disabled={connecting}
                    onClick={() => void connect()}
                    className="inline-flex items-center gap-1 rounded border border-primary px-3 py-1 font-medium"
                  >
                    <MonitorSmartphone className="h-3.5 w-3.5" />
                    {connecting ? "Connecting..." : "Mirror Selected"}
                  </button>
                  {connecting && (
                    <button
                      type="button"
                      onClick={cancelConnect}
                      className="inline-flex items-center gap-1 rounded border border-destructive px-3 py-1 font-medium text-destructive"
                    >
                      <X className="h-3.5 w-3.5" />
                      Cancel
                    </button>
                  )}
                </div>

                <div className="flex flex-wrap items-end gap-2 border-t border-border pt-2">
                  <input
                    className="w-44 rounded border border-border bg-transparent px-2 py-1 text-xs"
                    placeholder="Pair IP:port (192.168.1.x:37123)"
                    value={pairAddress}
                    onChange={(e) => setPairAddress(e.target.value)}
                  />
                  <input
                    className="w-28 rounded border border-border bg-transparent px-2 py-1 text-xs"
                    placeholder="6-digit code"
                    value={pairCode}
                    onChange={(e) => setPairCode(e.target.value)}
                  />
                  <button
                    type="button"
                    onClick={() => void handlePairDevice()}
                    className="rounded border border-border px-2 py-1 text-xs"
                  >
                    Pair
                  </button>

                  <input
                    className="w-44 rounded border border-border bg-transparent px-2 py-1 text-xs"
                    placeholder="Connect IP:port"
                    value={wirelessAddress}
                    onChange={(e) => setWirelessAddress(e.target.value)}
                  />
                  <button
                    type="button"
                    onClick={() => void handleWirelessConnect()}
                    className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs"
                  >
                    <Wifi className="h-3 w-3" />
                    adb connect
                  </button>
                </div>
              </div>
            )}

            {savedDevices.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1">
                <span className="text-xs text-muted-foreground">Recent:</span>
                {savedDevices.map((d) => (
                  <span
                    key={d.id}
                    className="inline-flex items-center gap-1 rounded border border-border px-2 py-0.5 text-xs"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        setMode(d.mode);
                        if (d.mode === "direct") {
                          setHost(d.host);
                          setPort(String(d.port));
                        } else {
                          setServerHost(d.host);
                          setServerPort(String(d.port));
                        }
                      }}
                      className="hover:underline"
                    >
                      {d.label}
                    </button>
                    <button
                      type="button"
                      aria-label={`Remove ${d.label}`}
                      onClick={() => void removeSavedDevice(d.id)}
                      className="text-muted-foreground hover:text-destructive"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="rounded border border-destructive/50 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {error}
          </div>
        )}

        {connected && (
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => void sendKeyClick(AndroidKeyCode.AndroidBack)}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs"
            >
              <Undo2 className="h-3.5 w-3.5" /> Back
            </button>
            <button
              type="button"
              onClick={() => void sendKeyClick(AndroidKeyCode.AndroidHome)}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs"
            >
              <Circle className="h-3.5 w-3.5" /> Home
            </button>
            <button
              type="button"
              onClick={() => void sendKeyClick(AndroidKeyCode.AndroidAppSwitch)}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs"
            >
              <Square className="h-3.5 w-3.5" /> Recents
            </button>
            <button
              type="button"
              onClick={() => void sendKeyClick(AndroidKeyCode.VolumeUp)}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs"
            >
              <Volume2 className="h-3.5 w-3.5" /> Vol+
            </button>
            <button
              type="button"
              onClick={() => void sendKeyClick(AndroidKeyCode.VolumeDown)}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs"
            >
              <VolumeX className="h-3.5 w-3.5" /> Vol-
            </button>
            <button
              type="button"
              onClick={() => void sendKeyClick(AndroidKeyCode.Power)}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs"
            >
              <Power className="h-3.5 w-3.5" /> Power
            </button>
            <button
              type="button"
              onClick={() => void sessionRef.current?.controller?.rotateDevice()}
              className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs"
            >
              <RotateCw className="h-3.5 w-3.5" /> Rotate
            </button>
            <button
              type="button"
              onClick={() => void disconnect()}
              className="ml-auto inline-flex items-center gap-1 rounded border border-destructive px-2.5 py-1 text-xs text-destructive"
            >
              <Unplug className="h-3.5 w-3.5" /> Disconnect
            </button>
          </div>
        )}

        <div
          ref={stageRef}
          tabIndex={0}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded border border-border bg-black/90 outline-none"
        >
          <canvas
            ref={canvasRef}
            onContextMenu={(e) => e.preventDefault()}
            onPointerDown={(e) => handlePointer(AndroidMotionEventAction.Down, e)}
            onPointerMove={(e) => handlePointer(AndroidMotionEventAction.Move, e)}
            onPointerUp={(e) => handlePointer(AndroidMotionEventAction.Up, e)}
            onPointerCancel={(e) =>
              handlePointer(AndroidMotionEventAction.Cancel, e)
            }
            onWheel={handleWheel}
            className="max-h-full max-w-full touch-none object-contain"
          />
          {!connected && !connecting && (
            <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 p-4 text-center text-xs text-muted-foreground">
              <p>Direct TCP requires ADB listening on TCP (e.g. `adb tcpip 5555`).</p>
              <p>
                Android 11+ Wireless Debugging with pairing code works via ADB
                Server mode (port 5037).
              </p>
            </div>
          )}
        </div>

        {logs.length > 0 && (
          <details
            open={connecting || Boolean(error)}
            className="rounded border border-border px-2 py-1 text-xs"
          >
            <summary className="cursor-pointer text-muted-foreground">
              Scrcpy logs ({logs.length})
            </summary>
            <pre className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap font-mono text-[11px]">
              {logs.join("\n")}
            </pre>
          </details>
        )}
      </div>
    );
  };
}

export function activate(app: TermixApp): void {
  app.registerRailItem({
    id: TAB_ID,
    icon: Smartphone,
    titleKey: "tab.title",
    kind: "tab",
    permission: "use",
  });
  app.registerTab(TAB_ID, createScrcpyTab(app), {
    icon: Smartphone,
    titleKey: "tab.title",
    singleton: true,
    hostless: true,
  });
}
