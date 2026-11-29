import type { AddressInfo } from "node:net";
import net from "node:net";
import { AdbCommand, AdbPacketHeader, calculateChecksum } from "@yume-chan/adb";
import { encodeUtf8 } from "@yume-chan/struct";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import {
  bridgeWebSocketToTcp,
  TcpSessionTokenStore,
  TunnelRegistry,
} from "../../src/backend/tcp-proxy.js";
import { connectDirectAdb } from "../../src/frontend/adb-ws-stream.js";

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

function encodeAdbPacket(command: number, arg0: number, arg1: number, payload: Uint8Array): Buffer {
  const header = AdbPacketHeader.serialize({
    command,
    arg0,
    arg1,
    payloadLength: payload.length,
    checksum: calculateChecksum(payload),
    magic: (command ^ 0xffffffff) | 0,
  });
  return Buffer.concat([Buffer.from(header), Buffer.from(payload)]);
}

describe("ADB daemon auth over WS->TCP bridge", () => {
  it("completes CNXN -> AUTH(Token/Signature/PublicKey) -> CNXN", async () => {
    const seenCommands: Array<{ command: number; arg0: number }> = [];

    const mockAdbd = net.createServer((socket) => {
      let buf = Buffer.alloc(0);
      let authStep = 0;

      socket.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 24) {
          const header = {
            command: buf.readUInt32LE(0),
            arg0: buf.readUInt32LE(4),
            arg1: buf.readUInt32LE(8),
            payloadLength: buf.readUInt32LE(12),
          };
          if (buf.length < 24 + header.payloadLength) {
            break;
          }
          buf = buf.subarray(24 + header.payloadLength);
          seenCommands.push({ command: header.command, arg0: header.arg0 });

          if (header.command === AdbCommand.Connect) {
            socket.write(encodeAdbPacket(AdbCommand.Auth, 1, 0, Buffer.alloc(20, 7)));
          } else if (header.command === AdbCommand.Auth) {
            authStep += 1;
            if (authStep === 1) {
              // Signature not recognized -> request again so client sends PublicKey
              socket.write(encodeAdbPacket(AdbCommand.Auth, 1, 0, Buffer.alloc(20, 8)));
            } else {
              // PublicKey accepted -> send CNXN
              socket.write(
                encodeAdbPacket(
                  AdbCommand.Connect,
                  0x01000001,
                  1024 * 1024,
                  encodeUtf8("device::ro.product.model=TestPhone;"),
                ),
              );
            }
          }
        }
      });
    });

    await new Promise<void>((resolve) => mockAdbd.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => new Promise<void>((r) => mockAdbd.close(() => r())));
    const tcpPort = (mockAdbd.address() as AddressInfo).port;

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

    // Expose ws globally for Node test environment
    const prevWs = globalThis.WebSocket;
    (globalThis as Record<string, unknown>).WebSocket = WebSocket;
    cleanup.push(() => {
      (globalThis as Record<string, unknown>).WebSocket = prevWs;
    });

    const fakeKeyBase64 = Buffer.from(
      await (async () => {
        const crypto = await import("node:crypto");
        const { privateKey } = crypto.generateKeyPairSync("rsa", {
          modulusLength: 2048,
          privateKeyEncoding: { type: "pkcs8", format: "der" },
          publicKeyEncoding: { type: "spki", format: "der" },
        });
        return privateKey as Buffer;
      })(),
    ).toString("base64");

    const adb = await connectDirectAdb({
      openTarget: async () => ({ url: `ws://127.0.0.1:${wsPort}/tcp?token=${token}` }),
      loadKey: async () => ({ privateKeyBase64: fakeKeyBase64, name: "TermixScrcpy@test" }),
      serial: `127.0.0.1:${tcpPort}`,
    });

    expect(adb.banner.model).toBe("TestPhone");
    expect(seenCommands).toEqual([
      { command: AdbCommand.Connect, arg0: 0x01000001 },
      { command: AdbCommand.Auth, arg0: 2 },
      { command: AdbCommand.Auth, arg0: 3 },
    ]);
    await adb.close();
  });
});
