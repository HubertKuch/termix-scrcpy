import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import net from "node:net";
import type { WebSocket } from "ws";
import type { PluginLogger } from "@termix-ssh/plugin-sdk/backend";

export type ConnectionMode = "direct" | "adb-server";

export interface TcpTargetToken {
  userId: string;
  host: string;
  port: number;
  mode: ConnectionMode;
  expiresAt: number;
}

const TOKEN_TTL_MS = 5 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 10_000;

/**
 * Stores short-lived, user-scoped TCP proxy tokens minted by authenticated HTTP routes.
 * Direct ADB connections consume the token once; adb-server mode allows reusing it
 * during its TTL because AdbServerClient opens multiple short-lived control sockets.
 */
export class TcpSessionTokenStore {
  private readonly tokens = new Map<string, TcpTargetToken>();

  mint(params: {
    userId: string;
    host: string;
    port: number;
    mode: ConnectionMode;
  }): { token: string; expiresAt: number } {
    this.prune();
    const token = crypto.randomBytes(24).toString("base64url");
    const expiresAt = Date.now() + TOKEN_TTL_MS;
    this.tokens.set(token, { ...params, expiresAt });
    return { token, expiresAt };
  }

  authorize(token: string, userId: string): TcpTargetToken | null {
    this.prune();
    const entry = this.tokens.get(token);
    if (!entry) return null;
    if (!userId || entry.userId !== userId) return null;
    if (entry.mode === "direct") {
      this.tokens.delete(token);
    }
    return entry;
  }

  clear(): void {
    this.tokens.clear();
  }

  private prune(): void {
    const now = Date.now();
    for (const [key, entry] of this.tokens) {
      if (entry.expiresAt <= now) {
        this.tokens.delete(key);
      }
    }
  }
}

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data.map((item) => toBuffer(item)));
  }
  if (
    data &&
    typeof data === "object" &&
    (data as { type?: unknown }).type === "Buffer" &&
    Array.isArray((data as { data?: unknown }).data)
  ) {
    return Buffer.from((data as { data: number[] }).data);
  }
  return Buffer.from(String(data));
}

export function extractTokenFromRequest(request: unknown): string | null {
  const req = request as Partial<IncomingMessage> | undefined;
  const rawUrl = typeof req?.url === "string" ? req.url : "/";
  try {
    const parsed = new URL(rawUrl, "http://localhost");
    return parsed.searchParams.get("token");
  } catch {
    return null;
  }
}

/**
 * Bridges an authenticated Termix WebSocket connection to a raw TCP socket
 * toward the target Android adbd daemon or local ADB server.
 */
export function bridgeWebSocketToTcp(params: {
  ws: WebSocket;
  request: unknown;
  userId: string;
  tokenStore: TcpSessionTokenStore;
  log: PluginLogger;
}): void {
  const { ws, request, userId, tokenStore, log } = params;
  const rawToken = extractTokenFromRequest(request);
  const target = rawToken ? tokenStore.authorize(rawToken, userId) : null;

  if (!target) {
    ws.close(1008, "Unauthorized or expired session token");
    return;
  }

  const tcp = net.createConnection({ host: target.host, port: target.port });
  tcp.setNoDelay(true);
  tcp.setTimeout(CONNECT_TIMEOUT_MS);

  let closed = false;
  const pendingOutbound: Buffer[] = [];
  let tcpReady = false;

  const teardown = (wsCode = 1000, wsReason = "Closed") => {
    if (closed) return;
    closed = true;
    pendingOutbound.length = 0;
    if (!tcp.destroyed) tcp.destroy();
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
      try {
        ws.close(wsCode, wsReason);
      } catch {
        ws.terminate();
      }
    }
  };

  tcp.once("connect", () => {
    tcpReady = true;
    tcp.setTimeout(0);
    for (const chunk of pendingOutbound.splice(0)) {
      if (!tcp.destroyed) tcp.write(chunk);
    }
  });

  tcp.on("timeout", () => {
    log.warn(`TCP connect timeout to ${target.host}:${target.port}`);
    teardown(1011, "TCP connect timeout");
  });

  tcp.on("data", (chunk: Buffer) => {
    if (closed || ws.readyState !== ws.OPEN) return;
    ws.send(chunk, { binary: true });
  });

  tcp.on("error", (err) => {
    log.warn(`TCP error (${target.host}:${target.port}): ${err.message}`);
    teardown(1011, err.message.slice(0, 120));
  });

  tcp.once("close", () => {
    teardown(1000, "TCP closed");
  });

  ws.on("message", (raw) => {
    if (closed) return;
    const chunk = toBuffer(raw);
    if (!tcpReady) {
      pendingOutbound.push(chunk);
      return;
    }
    if (!tcp.destroyed) {
      tcp.write(chunk);
    }
  });

  ws.once("close", () => {
    teardown();
  });

  ws.on("error", (err) => {
    log.warn(`WebSocket error: ${err.message}`);
    teardown(1011, "WebSocket error");
  });
}
