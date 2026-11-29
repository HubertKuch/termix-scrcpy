import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import type { Router } from "express";
import type { WebSocket } from "ws";
import { registerRoutes } from "./routes.js";
import { parseAdbServerAddress, parseNetworks, parsePorts } from "./target-policy.js";
import { bridgeWebSocketToTcp, TcpSessionTokenStore, TunnelRegistry } from "./tcp-proxy.js";

const DEFAULT_MAX_TUNNELS = 8;

export async function activate(ctx: PluginContext): Promise<void> {
  const tokenStore = new TcpSessionTokenStore();
  let maxTunnels = Number(await ctx.settings.get("maxTunnelsPerUser")) || DEFAULT_MAX_TUNNELS;
  ctx.settings.onChange("maxTunnelsPerUser", (value) => {
    maxTunnels = Number(value) || DEFAULT_MAX_TUNNELS;
  });
  const tunnels = new TunnelRegistry(() => maxTunnels);

  ctx.disposables.add(() => {
    tokenStore.clear();
    tunnels.closeAll();
  });

  ctx.settings.onValidate("admin", (values) => {
    const errors: Record<string, string> = {};
    const check = (key: string, parse: (v: unknown) => unknown) => {
      if (!(key in values)) {
        return;
      }
      try {
        parse(values[key]);
      } catch (err) {
        errors[key] = (err as Error).message;
      }
    };
    check("allowedNetworks", parseNetworks);
    check("allowedPorts", parsePorts);
    check("adbServerAddress", parseAdbServerAddress);
    return errors;
  });

  registerRoutes(ctx.http.router<Router>(), ctx, tokenStore);

  ctx.ws.route("/tcp", (connection) => {
    bridgeWebSocketToTcp({
      ws: connection.socket as WebSocket,
      request: connection.request,
      userId: connection.userId,
      tokenStore,
      tunnels,
      log: ctx.log,
    });
  });
}

export async function deactivate(): Promise<void> {
  // Routes, sockets and disposables are cleaned up by core.
}
