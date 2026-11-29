import type { AddressInfo } from "node:net";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  bridgeWebSocketToTcp,
  MAX_PENDING_TOKENS_PER_USER,
  TcpSessionTokenStore,
  TooManyRequestsError,
  TunnelRegistry,
} from "../../src/backend/tcp-proxy.js";

const silentLog = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanup.length > 0) {
    const fn = cleanup.pop();
    if (fn) {
      await fn();
    }
  }
});

const target = {
  userId: "user-1",
  mode: "direct" as const,
  label: "phone",
  address: "192.168.1.50",
  port: 5555,
};

describe("TcpSessionTokenStore", () => {
  it("consumes tokens once and rejects other users", () => {
    const store = new TcpSessionTokenStore();
    const { token } = store.mint(target);

    expect(store.consume(token, "user-2")).toBeNull();
    expect(store.consume(token, "user-1")).toMatchObject({ address: "192.168.1.50", port: 5555 });
    expect(store.consume(token, "user-1")).toBeNull();
  });

  it("limits pending tokens per user", () => {
    const store = new TcpSessionTokenStore();
    for (let i = 0; i < MAX_PENDING_TOKENS_PER_USER; i++) {
      store.mint(target);
    }
    expect(() => store.mint(target)).toThrow(TooManyRequestsError);
    expect(() => store.mint({ ...target, userId: "user-2" })).not.toThrow();
  });
});

describe("TunnelRegistry", () => {
  it("refuses tunnels over the per-user limit and frees slots on release", () => {
    const registry = new TunnelRegistry(() => 2);
    const a = registry.acquire("u", () => {});
    const b = registry.acquire("u", () => {});
    expect(a && b).toBeTruthy();
    expect(registry.acquire("u", () => {})).toBeNull();
    a?.();
    expect(registry.acquire("u", () => {})).not.toBeNull();
  });
});

describe("bridgeWebSocketToTcp", () => {
  it("proxies binary traffic between WebSocket and TCP server", async () => {
    const tcpServer = net.createServer((socket) => {
      socket.on("data", (chunk) => socket.write(chunk));
    });
    await new Promise<void>((resolve) => tcpServer.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((r) => tcpServer.close(() => r())));
    const tcpPort = (tcpServer.address() as AddressInfo).port;

    const store = new TcpSessionTokenStore();
    const { token } = store.mint({
      userId: "user-1",
      label: "test",
      address: "127.0.0.1",
      port: tcpPort,
      mode: "direct",
    });

    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    cleanup.push(() => new Promise<void>((r) => wss.close(() => r())));
    const wsPort = (wss.address() as AddressInfo).port;

    wss.on("connection", (ws, request) => {
      bridgeWebSocketToTcp({
        ws,
        request,
        userId: "user-1",
        tokenStore: store,
        tunnels: new TunnelRegistry(() => 4),
        log: silentLog,
      });
    });

    const client = new WebSocket(`ws://127.0.0.1:${wsPort}/tcp?token=${token}`);
    cleanup.push(() => client.close());

    const echoed = await new Promise<Buffer>((resolve, reject) => {
      client.once("open", () => {
        client.send(Buffer.from("CNXN-PING"));
      });
      client.once("message", (data) => {
        resolve(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
      });
      client.once("error", reject);
    });

    expect(echoed.toString("utf8")).toBe("CNXN-PING");
  });
});
