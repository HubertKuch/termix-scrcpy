import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import net from "node:net";
import type { PluginLogger } from "@termix-ssh/plugin-sdk/backend";
import type { WebSocket } from "ws";
import { checkAdbService, parseFirstRequest } from "./adb-server-filter.js";
import type { TargetPolicy } from "./target-policy.js";

export type ConnectionMode = "direct" | "adb-server";

/** A checked target: `address` is already resolved and allowed by policy. */
export interface TcpTarget {
  userId: string;
  mode: ConnectionMode;
  /** What the user asked for, for logs only. */
  label: string;
  address: string;
  port: number;
  /**
   * Set for adb-server tunnels: the first request on the socket is checked
   * against this policy before anything reaches the ADB server.
   */
  adbPolicy?: TargetPolicy;
}

interface StoredToken extends TcpTarget {
  expiresAt: number;
}

export const TOKEN_TTL_MS = 60 * 1000;
export const MAX_PENDING_TOKENS_PER_USER = 20;
const CONNECT_TIMEOUT_MS = 10_000;
/** Bytes the browser may send before the TCP connect finishes. */
const MAX_PENDING_BYTES = 1024 * 1024;
/** Pause the TCP read side while the WebSocket has this much unsent. */
const WS_HIGH_WATER_BYTES = 4 * 1024 * 1024;

export class TooManyRequestsError extends Error {}

/**
 * Short-lived, single-use tokens minted by the authenticated /sessions route.
 * The WebSocket upgrade presents one to open exactly one TCP tunnel.
 */
export class TcpSessionTokenStore {
  private readonly tokens = new Map<string, StoredToken>();

  mint(target: TcpTarget): { token: string; expiresAt: number } {
    this.prune();
    let pending = 0;
    for (const entry of this.tokens.values()) {
      if (entry.userId === target.userId) {
        pending++;
      }
    }
    if (pending >= MAX_PENDING_TOKENS_PER_USER) {
      throw new TooManyRequestsError("Too many pending connection requests");
    }
    const token = crypto.randomBytes(24).toString("base64url");
    const expiresAt = Date.now() + TOKEN_TTL_MS;
    this.tokens.set(token, { ...target, expiresAt });
    return { token, expiresAt };
  }

  /** Consumes the token. Returns null if unknown, expired or someone else's. */
  consume(token: string, userId: string): TcpTarget | null {
    this.prune();
    const entry = this.tokens.get(token);
    if (!entry || !userId || entry.userId !== userId) {
      return null;
    }
    this.tokens.delete(token);
    const { expiresAt: _expiresAt, ...target } = entry;
    return target;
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

/** Open tunnels per user, so one account cannot exhaust the host's sockets. */
export class TunnelRegistry {
  private readonly open = new Map<string, Set<() => void>>();

  constructor(private readonly maxPerUser: () => number) {}

  /** Registers a tunnel. Returns a release function, or null over the limit. */
  acquire(userId: string, close: () => void): (() => void) | null {
    const set = this.open.get(userId) ?? new Set();
    if (set.size >= this.maxPerUser()) {
      return null;
    }
    set.add(close);
    this.open.set(userId, set);
    return () => {
      set.delete(close);
      if (set.size === 0) {
        this.open.delete(userId);
      }
    };
  }

  closeAll(): void {
    for (const set of this.open.values()) {
      for (const close of [...set]) {
        close();
      }
    }
    this.open.clear();
  }
}

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data);
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data.map(toBuffer));
  }
  return Buffer.from(String(data));
}

export function extractTokenFromRequest(request: unknown): string | null {
  const req = request as Partial<IncomingMessage> | undefined;
  const rawUrl = typeof req?.url === "string" ? req.url : "/";
  try {
    return new URL(rawUrl, "http://localhost").searchParams.get("token");
  } catch {
    return null;
  }
}

/**
 * Bridges an authenticated Termix WebSocket to a raw TCP socket toward the
 * target adbd daemon or the admin-configured ADB server.
 */
export function bridgeWebSocketToTcp(params: {
  ws: WebSocket;
  request: unknown;
  userId: string;
  tokenStore: TcpSessionTokenStore;
  tunnels: TunnelRegistry;
  log: PluginLogger;
}): void {
  const { ws, request, userId, tokenStore, tunnels, log } = params;
  const rawToken = extractTokenFromRequest(request);
  const target = rawToken ? tokenStore.consume(rawToken, userId) : null;

  if (!target) {
    ws.close(1008, "Unauthorized or expired session token");
    return;
  }

  let closed = false;
  let tcpReady = false;
  let pendingBytes = 0;
  let bytesUp = 0;
  let bytesDown = 0;
  const pendingOutbound: Buffer[] = [];
  const startedAt = Date.now();
  const where = `${target.label} (${target.address}:${target.port})`;

  let tcp: net.Socket | null = null;

  const teardown = (wsCode = 1000, wsReason = "Closed") => {
    if (closed) {
      return;
    }
    closed = true;
    release?.();
    pendingOutbound.length = 0;
    if (tcp && !tcp.destroyed) {
      tcp.destroy();
    }
    if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
      try {
        ws.close(wsCode, wsReason);
      } catch {
        ws.terminate();
      }
    }
    log.info(
      `tunnel closed user=${userId} mode=${target.mode} target=${where} ` +
        `up=${bytesUp} down=${bytesDown} durationMs=${Date.now() - startedAt} reason="${wsReason}"`,
    );
  };

  const release = tunnels.acquire(userId, () => teardown(1001, "Plugin stopping"));
  if (!release) {
    log.warn(`tunnel refused user=${userId} target=${where}: tunnel limit reached`);
    ws.close(1013, "Too many open connections");
    return;
  }

  log.info(`tunnel open user=${userId} mode=${target.mode} target=${where}`);

  const socket = net.createConnection({ host: target.address, port: target.port });
  tcp = socket;
  socket.setNoDelay(true);
  socket.setTimeout(CONNECT_TIMEOUT_MS);

  socket.once("connect", () => {
    tcpReady = true;
    socket.setTimeout(0);
    for (const chunk of pendingOutbound.splice(0)) {
      socket.write(chunk);
    }
    pendingBytes = 0;
  });

  socket.on("timeout", () => teardown(1011, "TCP connect timeout"));

  socket.on("data", (chunk: Buffer) => {
    if (closed || ws.readyState !== ws.OPEN) {
      return;
    }
    bytesDown += chunk.length;
    ws.send(chunk, { binary: true });
    if (ws.bufferedAmount > WS_HIGH_WATER_BYTES) {
      socket.pause();
      const resume = () => {
        if (closed) {
          return;
        }
        if (ws.bufferedAmount > WS_HIGH_WATER_BYTES / 2) {
          setTimeout(resume, 10);
        } else {
          socket.resume();
        }
      };
      setTimeout(resume, 10);
    }
  });

  socket.on("error", (err) => {
    log.warn(`tunnel error user=${userId} target=${where}: ${err.message}`);
    teardown(1011, err.message.slice(0, 120));
  });

  socket.once("close", () => teardown(1000, "TCP closed"));

  /** Bytes held back until the first ADB server request has been checked. */
  const adbPolicy = target.adbPolicy;
  let inspecting: Buffer | null = adbPolicy ? Buffer.alloc(0) : null;

  const refuseAdbRequest = (reason: string) => {
    log.warn(`adb request refused user=${userId}: ${reason}`);
    if (ws.readyState === ws.OPEN) {
      const message = Buffer.from(reason, "utf8");
      const header = message.length.toString(16).padStart(4, "0");
      // The ADB server's own failure reply, so the client shows the reason.
      ws.send(Buffer.concat([Buffer.from(`FAIL${header}`, "latin1"), message]), { binary: true });
    }
    teardown(1000, "ADB request refused");
  };

  ws.on("message", (raw) => {
    if (closed) {
      return;
    }
    let chunk = toBuffer(raw);
    bytesUp += chunk.length;
    if (inspecting && adbPolicy) {
      inspecting = Buffer.concat([inspecting, chunk]);
      const parsed = parseFirstRequest(inspecting);
      if (!parsed.done) {
        return;
      }
      if ("error" in parsed) {
        return refuseAdbRequest(parsed.error);
      }
      const reason = checkAdbService(parsed.service, adbPolicy);
      if (reason) {
        return refuseAdbRequest(reason);
      }
      chunk = inspecting;
      inspecting = null;
    }
    if (!tcpReady) {
      pendingBytes += chunk.length;
      if (pendingBytes > MAX_PENDING_BYTES) {
        teardown(1009, "Too much data before connect");
        return;
      }
      pendingOutbound.push(chunk);
      return;
    }
    if (!socket.write(chunk)) {
      // TCP side is slow: stop reading the WebSocket until it drains.
      ws.pause();
      socket.once("drain", () => ws.resume());
    }
  });

  ws.once("close", () => teardown());
  ws.on("error", (err) => {
    log.warn(`tunnel websocket error user=${userId}: ${err.message}`);
    teardown(1011, "WebSocket error");
  });
}
