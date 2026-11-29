import type { TermixApp } from "@termix-ssh/plugin-sdk/frontend";
import type { OpenWsTarget } from "./adb-ws-stream.js";

export type ConnectionMode = "direct" | "adb-server";

export interface SavedDevice {
  id: string;
  label: string;
  host: string;
  port: number;
  updatedAt: number;
}

export type SessionEndpoint =
  | { mode: "direct"; host: string; port: number }
  | { mode: "adb-server" };

export interface AdbKey {
  privateKeyBase64: string;
  name: string;
}

/** Calls to this plugin's backend routes. */
export function createApi(app: TermixApp) {
  return {
    /**
     * Returns a function that mints a single-use session token and builds the
     * WebSocket URL for one TCP tunnel. Called once per socket.
     */
    openTarget(endpoint: SessionEndpoint): OpenWsTarget {
      return async () => {
        const { data } = await app.api.post<{ token: string }>("/sessions", endpoint);
        const target = await app.wsUrl("/tcp");
        if (!target) {
          throw new Error("Could not resolve Termix WebSocket URL");
        }
        const url = new URL(target.url, window.location.href);
        url.searchParams.set("token", data.token);
        return { url: url.toString(), protocols: target.protocols };
      };
    },

    async adbKey(): Promise<AdbKey> {
      const { data } = await app.api.get<AdbKey>("/adb-key");
      return data;
    },

    async listDevices(): Promise<SavedDevice[]> {
      const { data } = await app.api.get<{ devices?: SavedDevice[] }>("/devices");
      return data.devices ?? [];
    },

    async saveDevice(host: string, port: number): Promise<SavedDevice[]> {
      const { data } = await app.api.post<{ devices?: SavedDevice[] }>("/devices", { host, port });
      return data.devices ?? [];
    },

    async removeDevice(id: string): Promise<SavedDevice[]> {
      const { data } = await app.api.delete<{ devices?: SavedDevice[] }>(
        `/devices/${encodeURIComponent(id)}`,
      );
      return data.devices ?? [];
    },
  };
}

export type ScrcpyApi = ReturnType<typeof createApi>;

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
