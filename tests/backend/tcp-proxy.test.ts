import net from "node:net";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  bridgeWebSocketToTcp,
  TcpSessionTokenStore,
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
    if (fn) await fn();
  }
});

describe("TcpSessionTokenStore", () => {
  it("consumes direct tokens once and rejects mismatched users", () => {
    const store = new TcpSessionTokenStore();
    const { token } = store.mint({
      userId: "user-1",
      host: "192.168.1.50",
      port: 5555,
      mode: "direct",
    });

    expect(store.authorize(token, "user-2")).toBeNull();
    expect(store.authorize(token, "user-1")).toMatchObject({
      host: "192.168.1.50",
      port: 5555,
      mode: "direct",
    });
    expect(store.authorize(token, "user-1")).toBeNull();
  });

  it("allows reusing adb-server tokens within TTL for the same user", () => {
    const store = new TcpSessionTokenStore();
    const { token } = store.mint({
      userId: "user-1",
      host: "127.0.0.1",
      port: 5037,
      mode: "adb-server",
    });

    expect(store.authorize(token, "user-1")).not.toBeNull();
    expect(store.authorize(token, "user-1")).not.toBeNull();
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
      host: "127.0.0.1",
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
