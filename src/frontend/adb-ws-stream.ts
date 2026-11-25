import {
  Adb,
  AdbDaemonTransport,
  AdbPacket,
  AdbPacketSerializeStream,
  AdbServerClient,
  type AdbCredentialStore,
  type AdbDaemonConnection,
  type AdbPacketData,
  type AdbPacketInit,
  type AdbPrivateKey,
} from "@yume-chan/adb";
import {
  Consumable,
  MaybeConsumable,
  PushReadableStream,
  StructDeserializeStream,
  TransformStream,
  type ReadableWritablePair,
} from "@yume-chan/stream-extra";
import type { PluginWsTarget } from "@termix-ssh/plugin-sdk/frontend";

export type OpenWsTarget = () => Promise<PluginWsTarget>;

export interface CancelSignal {
  readonly aborted: boolean;
  addEventListener(
    type: "abort",
    listener: () => void,
    options?: { once?: boolean },
  ): void;
  removeEventListener(type: "abort", listener: () => void): void;
}

function throwIfAborted(signal?: CancelSignal): void {
  if (signal?.aborted) {
    throw new Error("Connection cancelled");
  }
}

function openWebSocket(
  target: PluginWsTarget,
  signal?: CancelSignal,
): Promise<WebSocket> {
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(target.url, target.protocols);
    ws.binaryType = "arraybuffer";

    const cleanup = () => {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };

    const onOpen = () => {
      cleanup();
      resolve(ws);
    };
    const onError = () => {
      cleanup();
      reject(new Error("WebSocket connection to the Termix tunnel failed"));
    };
    const onAbort = () => {
      cleanup();
      try {
        ws.close(1000, "Cancelled");
      } catch {
        // Ignore close errors while aborting.
      }
      reject(new Error("Connection cancelled"));
    };

    ws.addEventListener("open", onOpen);
    ws.addEventListener("error", onError);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface WsStreamPair
  extends ReadableWritablePair<Uint8Array, MaybeConsumable<Uint8Array>> {
  close: () => Promise<void>;
  closed: Promise<undefined>;
}

/**
 * Wraps a connected binary WebSocket in a Web Streams pair compatible with
 * both @yume-chan/adb daemon transport and AdbServerClient.
 */
export function wrapWebSocketAsStream(
  ws: WebSocket,
  onLog?: (line: string) => void,
): WsStreamPair {
  let resolveClosed!: () => void;
  const closed = new Promise<undefined>((resolve) => {
    resolveClosed = () => resolve(undefined);
  });

  const readable = new PushReadableStream<Uint8Array>((controller) => {
    ws.addEventListener("message", (event: MessageEvent<ArrayBuffer | Blob>) => {
      if (event.data instanceof ArrayBuffer) {
        void controller.enqueue(new Uint8Array(event.data));
      } else if (event.data instanceof Blob) {
        void event.data
          .arrayBuffer()
          .then((buf) => controller.enqueue(new Uint8Array(buf)));
      }
    });
    ws.addEventListener("close", (event: CloseEvent) => {
      const detail = `code=${event.code}${event.reason ? ` reason=${event.reason}` : ""} clean=${event.wasClean}`;
      onLog?.(`WebSocket closed (${detail})`);
      if (event.code !== 1000) {
        controller.error(new Error(`WebSocket closed (${detail})`));
      } else {
        try {
          controller.close();
        } catch {
          // Ignore if already closed.
        }
      }
      resolveClosed();
    });
    ws.addEventListener("error", () => {
      onLog?.("WebSocket transport error event");
      controller.error(new Error("WebSocket transport error"));
      resolveClosed();
    });
  });

  const writable = new MaybeConsumable.WritableStream<Uint8Array>({
    write(chunk) {
      if (ws.readyState !== WebSocket.OPEN) {
        throw new Error("WebSocket is not open");
      }
      ws.send(new Uint8Array(chunk));
    },
    close() {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, "Stream closed");
      }
    },
  });

  return {
    readable,
    writable,
    closed,
    async close() {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, "Closed by client");
      }
      await closed;
    },
  };
}

export function createDaemonConnectionFromWs(
  ws: WebSocket,
  onLog?: (line: string) => void,
): AdbDaemonConnection {
  const raw = wrapWebSocketAsStream(ws, onLog);
  const serializer = new AdbPacketSerializeStream();
  void serializer.readable.pipeTo(raw.writable).catch(() => {
    // Ignore downstream close errors during teardown.
  });

  const readable = raw.readable.pipeThrough(
    new StructDeserializeStream(AdbPacket),
  ) as unknown as AdbDaemonConnection["readable"];

  return {
    readable,
    writable: serializer.writable as unknown as AdbDaemonConnection["writable"],
  };
}

export type LoadAdbPrivateKey = () => Promise<{
  privateKeyBase64: string;
  name: string;
}>;

function decodeBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Fetches and caches the user's RSA PKCS#8 key from Termix's backend KV store,
 * avoiding IndexedDB/SubtleCrypto which are blocked in Termix's opaque sandbox iframe.
 */
export function createBackendCredentialStore(
  loadKey: LoadAdbPrivateKey,
): AdbCredentialStore {
  let cached: AdbPrivateKey | null = null;

  const ensureKey = async (): Promise<AdbPrivateKey> => {
    if (cached) return cached;
    const { privateKeyBase64, name } = await loadKey();
    cached = {
      buffer: decodeBase64(privateKeyBase64),
      name,
    };
    return cached;
  };

  return {
    generateKey: ensureKey,
    async *iterateKeys() {
      yield await ensureKey();
    },
  };
}

function commandName(cmd: number): string {
  switch (cmd) {
    case 0x48545541:
      return "AUTH";
    case 0x45534c43:
      return "CLSE";
    case 0x4e584e43:
      return "CNXN";
    case 0x59414b4f:
      return "OKAY";
    case 0x4e45504f:
      return "OPEN";
    case 0x45545257:
      return "WRTE";
    default:
      return `0x${cmd.toString(16)}`;
  }
}

/**
 * Connects directly to an Android adbd daemon listening on TCP (e.g. IP:5555)
 * through the Termix backend WebSocket->TCP bridge.
 */
export async function connectDirectAdb(
  openTarget: OpenWsTarget,
  loadKey: LoadAdbPrivateKey,
  serial: string,
  onStatus?: (message: string) => void,
  signal?: CancelSignal,
  onLog?: (line: string) => void,
): Promise<Adb> {
  throwIfAborted(signal);
  onStatus?.("Loading ADB key...");
  const credentialStore = createBackendCredentialStore(loadKey);
  const key = await credentialStore.generateKey();
  onLog?.(`Loaded ADB RSA key (${key.buffer.byteLength}B, ${key.name ?? "unnamed"})`);
  throwIfAborted(signal);

  onStatus?.("Opening WebSocket TCP tunnel...");
  const target = await openTarget();
  onLog?.("Opening WebSocket tunnel...");
  throwIfAborted(signal);
  const ws = await openWebSocket(target, signal);
  onLog?.("WebSocket tunnel opened");

  const onAbortAfterOpen = () => {
    try {
      ws.close(1000, "Cancelled");
    } catch {
      // Ignore.
    }
  };
  signal?.addEventListener("abort", onAbortAfterOpen, { once: true });

  const baseConnection = createDaemonConnectionFromWs(ws, onLog);
  let rxCount = 0;
  let authTokenCount = 0;

  const noReplyTimer = setTimeout(() => {
    if (rxCount === 0 && !signal?.aborted) {
      const hint =
        "No ADB response yet (if local adb/scrcpy already holds port 5555, run 'adb disconnect' or use ADB Server 5037 mode)";
      onStatus?.(hint);
      onLog?.(hint);
    }
  }, 4_000);

  const connection: AdbDaemonConnection = {
    readable: baseConnection.readable.pipeThrough(
      new TransformStream<AdbPacketData, AdbPacketData>({
        transform(packet, controller) {
          rxCount += 1;
          onLog?.(
            `RX ${commandName(packet.command)} arg0=${packet.arg0} len=${packet.payload.byteLength}`,
          );
          if (packet.command === 0x48545541) {
            authTokenCount += 1;
            onStatus?.(
              authTokenCount === 1
                ? "Device requested ADB signature..."
                : "Sent ADB public key — tap Allow on phone...",
            );
          } else if (packet.command === 0x4e584e43) {
            onStatus?.("ADB handshake complete!");
          }
          controller.enqueue(packet);
        },
      }),
    ) as unknown as AdbDaemonConnection["readable"],
    writable: (() => {
      const tx = new TransformStream<
        Consumable<AdbPacketInit>,
        Consumable<AdbPacketInit>
      >({
        transform(chunk, controller) {
          const pkt = chunk.value;
          onLog?.(
            `TX ${commandName(pkt.command)} arg0=${pkt.arg0} len=${pkt.payload.byteLength}`,
          );
          controller.enqueue(chunk);
        },
      });
      void tx.readable.pipeTo(baseConnection.writable).catch(() => {});
      return tx.writable as unknown as AdbDaemonConnection["writable"];
    })(),
  };

  try {
    onStatus?.("Sending ADB CNXN (waiting for phone)...");
    const transport = await AdbDaemonTransport.authenticate({
      serial,
      connection,
      credentialStore,
    });
    throwIfAborted(signal);
    return new Adb(transport);
  } catch (err) {
    onLog?.(`Auth failed: ${err instanceof Error ? err.message : String(err)}`);
    onAbortAfterOpen();
    throw err;
  } finally {
    clearTimeout(noReplyTimer);
    signal?.removeEventListener("abort", onAbortAfterOpen);
  }
}

/**
 * Creates an AdbServerClient communicating with a local/remote ADB server
 * (default 127.0.0.1:5037) over the Termix WebSocket->TCP bridge.
 */
export function createWsAdbServerClient(
  openTarget: OpenWsTarget,
  signal?: CancelSignal,
): AdbServerClient {
  const connector: AdbServerClient.ServerConnector = {
    async connect(options) {
      const mergedSignal = (options?.signal ?? signal) as
        | CancelSignal
        | undefined;
      throwIfAborted(mergedSignal);
      const target = await openTarget();
      throwIfAborted(mergedSignal);
      const ws = await openWebSocket(target, mergedSignal);
      return wrapWebSocketAsStream(ws);
    },
    addReverseTunnel() {
      throw new Error(
        "Reverse ADB tunnels are not supported in WebSocket bridge mode; tunnelForward is used instead.",
      );
    },
    removeReverseTunnel() {},
    clearReverseTunnels() {},
  };
  return new AdbServerClient(connector);
}

export type { AdbPacketData, AdbPacketInit, Consumable };
