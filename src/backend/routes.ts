import crypto from "node:crypto";
import type { Request, Response, Router } from "express";
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import type { ConnectionMode, TcpSessionTokenStore } from "./tcp-proxy.js";

export interface SavedDevice {
  id: string;
  label: string;
  host: string;
  port: number;
  mode: ConnectionMode;
  updatedAt: number;
}

const DEVICES_KV_PREFIX = "devices:";
const ADB_KEY_KV_PREFIX = "adb-key:";
const MAX_SAVED_DEVICES = 12;

function isValidHost(host: string): boolean {
  if (!host || host.length > 253) return false;
  return /^[a-zA-Z0-9._:-]+$/.test(host);
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function normalizeMode(value: unknown): ConnectionMode {
  return value === "adb-server" ? "adb-server" : "direct";
}

function devicesKey(userId: string): string {
  return `${DEVICES_KV_PREFIX}${userId}`;
}

async function readDevices(
  ctx: PluginContext,
  userId: string,
): Promise<SavedDevice[]> {
  const raw = await ctx.kv.get(devicesKey(userId));
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is SavedDevice =>
      Boolean(item) &&
      typeof item === "object" &&
      typeof (item as SavedDevice).host === "string" &&
      typeof (item as SavedDevice).port === "number",
  );
}

export function registerRoutes(
  router: Router,
  ctx: PluginContext,
  tokenStore: TcpSessionTokenStore,
): void {
  router.use(ctx.rbac.require("use") as never);

  const actor = () => (ctx.currentActor() as string | undefined) ?? "";

  router.post("/sessions", (req: Request, res: Response) => {
    const userId = actor();
    if (!userId) {
      return res.status(401).json({ error: "Authentication required" });
    }

    const mode = normalizeMode(req.body?.mode);
    const rawHost =
      typeof req.body?.host === "string" ? req.body.host.trim() : "";
    const host = mode === "adb-server" && !rawHost ? "127.0.0.1" : rawHost;
    const rawPort = Number(
      req.body?.port ?? (mode === "adb-server" ? 5037 : 5555),
    );

    if (!isValidHost(host)) {
      return res.status(400).json({ error: "Invalid host address" });
    }
    if (!isValidPort(rawPort)) {
      return res.status(400).json({ error: "Invalid TCP port (1-65535)" });
    }

    const issued = tokenStore.mint({
      userId,
      host,
      port: rawPort,
      mode,
    });
    res.json({
      token: issued.token,
      expiresAt: issued.expiresAt,
      host,
      port: rawPort,
      mode,
    });
  });

  router.get("/adb-key", async (_req: Request, res: Response) => {
    const userId = actor();
    if (!userId) return res.status(401).json({ error: "Authentication required" });

    const kvKey = `${ADB_KEY_KV_PREFIX}${userId}`;
    let privateKeyBase64 = await ctx.kv.get(kvKey);
    if (typeof privateKeyBase64 !== "string" || !privateKeyBase64) {
      const { privateKey } = crypto.generateKeyPairSync("rsa", {
        modulusLength: 2048,
        privateKeyEncoding: { type: "pkcs8", format: "der" },
        publicKeyEncoding: { type: "spki", format: "der" },
      });
      privateKeyBase64 = (privateKey as Buffer).toString("base64");
      await ctx.kv.set(kvKey, privateKeyBase64);
    }

    res.json({ privateKeyBase64, name: `TermixScrcpy@${userId}` });
  });

  router.get("/devices", async (_req: Request, res: Response) => {
    const userId = actor();
    if (!userId) return res.status(401).json({ error: "Authentication required" });
    const devices = await readDevices(ctx, userId);
    res.json({ devices });
  });

  router.post("/devices", async (req: Request, res: Response) => {
    const userId = actor();
    if (!userId) return res.status(401).json({ error: "Authentication required" });

    const mode = normalizeMode(req.body?.mode);
    const host = typeof req.body?.host === "string" ? req.body.host.trim() : "";
    const port = Number(req.body?.port);
    const labelRaw =
      typeof req.body?.label === "string" ? req.body.label.trim() : "";

    if (!isValidHost(host) || !isValidPort(port)) {
      return res.status(400).json({ error: "Invalid device host or port" });
    }

    const id = `${mode}:${host}:${port}`;
    const existing = await readDevices(ctx, userId);
    const entry: SavedDevice = {
      id,
      label: labelRaw || `${host}:${port}`,
      host,
      port,
      mode,
      updatedAt: Date.now(),
    };
    const next = [entry, ...existing.filter((d) => d.id !== id)].slice(
      0,
      MAX_SAVED_DEVICES,
    );
    await ctx.kv.set(devicesKey(userId), next);
    res.status(201).json({ devices: next });
  });

  router.delete("/devices/:id", async (req: Request, res: Response) => {
    const userId = actor();
    if (!userId) return res.status(401).json({ error: "Authentication required" });
    const id = typeof req.params.id === "string" ? req.params.id : "";
    const existing = await readDevices(ctx, userId);
    const next = existing.filter((d) => d.id !== id);
    await ctx.kv.set(devicesKey(userId), next);
    res.json({ devices: next });
  });
}
