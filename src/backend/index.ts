import type { Router } from "express";
import type { WebSocket } from "ws";
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import { registerRoutes } from "./routes.js";
import { bridgeWebSocketToTcp, TcpSessionTokenStore } from "./tcp-proxy.js";

export async function activate(ctx: PluginContext): Promise<void> {
  const tokenStore = new TcpSessionTokenStore();
  ctx.disposables.add(() => tokenStore.clear());

  registerRoutes(ctx.http.router<Router>(), ctx, tokenStore);

  ctx.ws.route("/tcp", (connection) => {
    bridgeWebSocketToTcp({
      ws: connection.socket as WebSocket,
      request: connection.request,
      userId: connection.userId,
      tokenStore,
      log: ctx.log,
    });
  });
}

export async function deactivate(): Promise<void> {
  // Registered routes, sockets, and disposables are cleaned up by core.
}
