import crypto from "node:crypto";
import { promisify } from "node:util";
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import type { Request, Response, Router } from "express";
import {
  buildPolicy,
  parseAdbServerAddress,
  resolveDirectTarget,
  TargetRefusedError,
} from "./target-policy.js";
import { type TcpSessionTokenStore, type TcpTarget, TooManyRequestsError } from "./tcp-proxy.js";

export interface SavedDevice {
  id: string;
  label: string;
  host: string;
  port: number;
  updatedAt: number;
}

const DEVICES_KV_PREFIX = "devices:";
const ADB_KEY_KV_PREFIX = "adb-key:";
const MAX_SAVED_DEVICES = 12;
const MAX_LABEL_LENGTH = 64;

const generateKeyPair = promisify(crypto.generateKeyPair);

/** A new ADB RSA key as base64 PKCS#8 DER, generated off the event loop. */
async function newAdbKey(): Promise<string> {
  const { privateKey } = await generateKeyPair("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "der" },
    publicKeyEncoding: { type: "spki", format: "der" },
  });
  return privateKey.toString("base64");
}

export const PERMISSION_USE = "use";
export const PERMISSION_ADB_SERVER = "adb-server";

/** A host name or IP literal. Anything else is refused before DNS. */
function parseHost(value: unknown): string | null {
  const host = typeof value === "string" ? value.trim() : "";
  if (!host || host.length > 253) {
    return null;
  }
  return /^\[?[a-zA-Z0-9._:-]+\]?$/.test(host) ? host : null;
}

function parsePort(value: unknown): number | null {
  const port = typeof value === "number" ? value : Number(value);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
}

function isSavedDevice(item: unknown): item is SavedDevice {
  const d = item as SavedDevice;
  return (
    Boolean(d) &&
    typeof d === "object" &&
    typeof d.id === "string" &&
    typeof d.host === "string" &&
    typeof d.port === "number"
  );
}

export function registerRoutes(
  router: Router,
  ctx: PluginContext,
  tokenStore: TcpSessionTokenStore,
): void {
  router.use(ctx.rbac.require(PERMISSION_USE) as never);

  // Every route needs a signed-in user; RBAC above already checked the permission.
  router.use((_req: Request, res: Response, next: () => void) => {
    if (!ctx.currentActor()) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    next();
  });

  const actor = () => ctx.currentActor() as string;
  const devicesKey = () => `${DEVICES_KV_PREFIX}${actor()}`;
  const adbKeyKey = () => `${ADB_KEY_KV_PREFIX}${actor()}`;

  /** In-flight key creation per user, so parallel first requests share one key. */
  const creatingKeys = new Map<string, Promise<string>>();

  const loadOrCreateKey = async (userId: string): Promise<string> => {
    const kvKey = `${ADB_KEY_KV_PREFIX}${userId}`;
    const existing = await ctx.kv.get(kvKey);
    if (typeof existing === "string" && existing) {
      return existing;
    }

    let pending = creatingKeys.get(userId);
    if (!pending) {
      pending = newAdbKey()
        .then(async (key) => {
          await ctx.kv.set(kvKey, key);
          return key;
        })
        .finally(() => creatingKeys.delete(userId));
      creatingKeys.set(userId, pending);
    }
    return pending;
  };

  const readDevices = async (): Promise<SavedDevice[]> => {
    const raw = await ctx.kv.get(devicesKey());
    return Array.isArray(raw) ? raw.filter(isSavedDevice) : [];
  };

  router.get("/capabilities", async (_req: Request, res: Response) => {
    res.json({ adbServer: await ctx.rbac.has(PERMISSION_ADB_SERVER) });
  });

  router.post("/sessions", async (req: Request, res: Response) => {
    const userId = actor();
    const mode = req.body?.mode === "adb-server" ? "adb-server" : "direct";

    try {
      let target: Omit<TcpTarget, "userId" | "mode">;
      if (mode === "adb-server") {
        if (!(await ctx.rbac.has(PERMISSION_ADB_SERVER))) {
          return res.status(403).json({ error: "ADB server mode is not allowed for your role" });
        }
        const settings = await ctx.settings.getAll("admin");
        const server = parseAdbServerAddress(settings.adbServerAddress);
        target = { ...server, label: "adb-server", adbPolicy: buildPolicy(settings) };
      } else {
        const host = parseHost(req.body?.host);
        const port = parsePort(req.body?.port);
        if (!host) {
          return res.status(400).json({ error: "Invalid host address" });
        }
        if (!port) {
          return res.status(400).json({ error: "Invalid TCP port (1-65535)" });
        }
        const policy = buildPolicy(await ctx.settings.getAll("admin"));
        const resolved = await resolveDirectTarget(host, port, policy);
        target = { ...resolved, label: `${host}:${port}` };
      }

      const issued = tokenStore.mint({ userId, mode, ...target });
      res.json({ token: issued.token, expiresAt: issued.expiresAt, mode });
    } catch (err) {
      if (err instanceof TargetRefusedError) {
        ctx.log.warn(`target refused user=${userId}: ${err.message}`);
        return res.status(403).json({ error: err.message });
      }
      if (err instanceof TooManyRequestsError) {
        return res.status(429).json({ error: err.message });
      }
      ctx.log.error(`session error user=${userId}: ${(err as Error).message}`);
      res.status(500).json({ error: "Could not prepare the connection" });
    }
  });

  /**
   * The user's ADB private key. adbd's AUTH challenge is signed in the browser
   * by @yume-chan/adb, so the key has to reach it. It is per user, never shared,
   * and can be rotated with DELETE (the phone then asks to authorize again).
   */
  router.get("/adb-key", async (_req: Request, res: Response) => {
    const privateKeyBase64 = await loadOrCreateKey(actor());
    res.setHeader("Cache-Control", "no-store");
    res.json({ privateKeyBase64, name: `TermixScrcpy@${actor()}` });
  });

  router.delete("/adb-key", async (_req: Request, res: Response) => {
    await ctx.kv.delete(adbKeyKey());
    ctx.log.info(`adb key rotated user=${actor()}`);
    res.status(204).end();
  });

  router.get("/devices", async (_req: Request, res: Response) => {
    res.json({ devices: await readDevices() });
  });

  router.post("/devices", async (req: Request, res: Response) => {
    const host = parseHost(req.body?.host);
    const port = parsePort(req.body?.port);
    if (!host || !port) {
      return res.status(400).json({ error: "Invalid device host or port" });
    }
    const label =
      typeof req.body?.label === "string" ? req.body.label.trim().slice(0, MAX_LABEL_LENGTH) : "";

    const id = `${host}:${port}`;
    const entry: SavedDevice = { id, label: label || id, host, port, updatedAt: Date.now() };
    const next = [entry, ...(await readDevices()).filter((d) => d.id !== id)].slice(
      0,
      MAX_SAVED_DEVICES,
    );
    await ctx.kv.set(devicesKey(), next);
    res.status(201).json({ devices: next });
  });

  router.delete("/devices/:id", async (req: Request, res: Response) => {
    const id = String(req.params.id ?? "");
    const next = (await readDevices()).filter((d) => d.id !== id);
    await ctx.kv.set(devicesKey(), next);
    res.json({ devices: next });
  });
}
