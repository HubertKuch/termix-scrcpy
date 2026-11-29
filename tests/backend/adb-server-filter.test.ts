import type { AddressInfo } from "node:net";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { checkAdbService, parseFirstRequest } from "../../src/backend/adb-server-filter.js";
import { buildPolicy } from "../../src/backend/target-policy.js";
import {
  bridgeWebSocketToTcp,
  TcpSessionTokenStore,
  TunnelRegistry,
} from "../../src/backend/tcp-proxy.js";

const policy = buildPolicy({});
const request = (service: string) =>
  Buffer.from(service.length.toString(16).padStart(4, "0") + service, "latin1");

describe("parseFirstRequest", () => {
  it("waits for the whole request", () => {
    const full = request("host:version");
    expect(parseFirstRequest(full.subarray(0, 3))).toEqual({ done: false });
    expect(parseFirstRequest(full.subarray(0, 8))).toEqual({ done: false });
    expect(parseFirstRequest(full)).toEqual({ done: true, service: "host:version", length: 16 });
  });

  it("rejects malformed and oversized headers", () => {
    expect(parseFirstRequest(Buffer.from("zzzzhost"))).toMatchObject({ error: expect.any(String) });
    expect(parseFirstRequest(Buffer.from("ffffxx"))).toMatchObject({ error: expect.any(String) });
  });
});

describe("checkAdbService", () => {
  it.each([
    "host:version",
    "host:devices-l",
    "host:track-devices-l",
    "host:tport:serial:192.168.1.5:37000",
    "host:connect:192.168.1.5:37123",
    "host:pair:123456:192.168.1.5:40111",
    "host:disconnect:192.168.1.5:37123",
  ])("allows %s", (service) => {
    expect(checkAdbService(service, policy)).toBeNull();
  });

  it.each([
    ["host:kill", "Stopping"],
    ["host-serial:abc:forward:tcp:8080;tcp:80", "forwarding"],
    ["host:forward:tcp:8080;tcp:80", "forwarding"],
    ["host:connect:127.0.0.1:5555", "never"],
    ["host:connect:169.254.169.254:30000", "never"],
    ["host:connect:8.8.8.8:5555", "Public"],
    ["host:connect:192.168.1.5:22", "Port 22"],
    ["host:connect:evil.example:5555", "IP:port"],
    ["host:pair:123456:127.0.0.1:40111", "never"],
  ])("refuses %s", (service, reason) => {
    expect(checkAdbService(service, policy)).toContain(reason);
  });
});

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanup.length) {
    await cleanup.pop()?.();
  }
});

describe("adb-server tunnel", () => {
  async function setup() {
    const received: Buffer[] = [];
    const server = net.createServer((s) => s.on("data", (d: Buffer) => received.push(d)));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanup.push(() => new Promise<void>((r) => server.close(() => r())));

    const store = new TcpSessionTokenStore();
    const { token } = store.mint({
      userId: "u",
      mode: "adb-server",
      label: "adb-server",
      address: "127.0.0.1",
      port: (server.address() as AddressInfo).port,
      adbPolicy: policy,
    });

    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => wss.once("listening", r));
    cleanup.push(() => new Promise<void>((r) => wss.close(() => r())));
    const log = { debug() {}, info() {}, warn() {}, error() {} };
    wss.on("connection", (ws, req) =>
      bridgeWebSocketToTcp({
        ws,
        request: req,
        userId: "u",
        tokenStore: store,
        tunnels: new TunnelRegistry(() => 4),
        log,
      }),
    );
    const client = new WebSocket(
      `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/tcp?token=${token}`,
    );
    cleanup.push(() => client.close());
    await new Promise((r) => client.once("open", r));
    return { client, received };
  }

  it("answers FAIL and never forwards a refused request", async () => {
    const { client, received } = await setup();
    const reply = new Promise<string>((r) => client.once("message", (d) => r(String(d))));
    client.send(request("host:kill"));
    expect(await reply).toMatch(/^FAIL[0-9a-f]{4}Stopping/);
    await new Promise((r) => setTimeout(r, 50));
    expect(received).toHaveLength(0);
  });

  it("forwards an allowed request split across frames", async () => {
    const { client, received } = await setup();
    const req = request("host:version");
    client.send(req.subarray(0, 6));
    client.send(req.subarray(6));
    await new Promise((r) => setTimeout(r, 100));
    expect(Buffer.concat(received).toString()).toBe(req.toString());
  });
});
