import { useCallback, useEffect, useRef, useState } from "react";
import type { Adb } from "@yume-chan/adb";
import { connectDirectAdb, createWsAdbServerClient } from "./adb-ws-stream.js";
import { errorMessage, type ScrcpyApi } from "./api.js";
import {
  startScrcpySession,
  type ScrcpySessionConfig,
  type ScrcpySessionHandle,
} from "./scrcpy-session.js";

export type ConnectionPhase = "idle" | "connecting" | "connected";

export type ConnectTarget =
  | { mode: "direct"; host: string; port: number }
  | { mode: "adb-server"; serial?: string };

const MAX_LOG_LINES = 40;

/**
 * Owns one scrcpy session: connecting (cancellable), the running session and
 * teardown. Each connect gets a run id so late callbacks from a cancelled run
 * cannot touch the state of the next one.
 */
export function useScrcpyConnection(api: ScrcpyApi) {
  const [phase, setPhase] = useState<ConnectionPhase>("idle");
  const [status, setStatus] = useState("Idle");
  const [error, setError] = useState<string | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [videoSize, setVideoSize] = useState({ width: 0, height: 0 });

  const sessionRef = useRef<ScrcpySessionHandle | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const runRef = useRef(0);

  const appendLog = useCallback((line: string) => {
    setLogs((prev) => [...prev.slice(-(MAX_LOG_LINES - 1)), line]);
  }, []);

  /** Invalidates the current run and aborts whatever it is waiting on. */
  const stopRun = useCallback(() => {
    runRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const cancel = useCallback(() => {
    stopRun();
    setPhase("idle");
    setStatus("Cancelled");
  }, [stopRun]);

  const disconnect = useCallback(async () => {
    stopRun();
    const current = sessionRef.current;
    sessionRef.current = null;
    setPhase("idle");
    setVideoSize({ width: 0, height: 0 });
    await current?.close();
    setStatus("Disconnected");
  }, [stopRun]);

  useEffect(
    () => () => {
      abortRef.current?.abort();
      void sessionRef.current?.close();
    },
    [],
  );

  const connect = useCallback(
    async (target: ConnectTarget, config: ScrcpySessionConfig, canvas: HTMLCanvasElement) => {
      const runId = ++runRef.current;
      const isCurrent = () => runRef.current === runId;
      const abort = new AbortController();
      abortRef.current = abort;
      const reportStatus = (msg: string) => {
        if (isCurrent()) setStatus(msg);
      };

      setError(null);
      setPhase("connecting");
      setStatus("Preparing connection...");
      setLogs([]);

      try {
        let adb: Adb;
        if (target.mode === "direct") {
          adb = await connectDirectAdb(
            api.openTarget(target),
            () => api.adbKey(),
            `${target.host}:${target.port}`,
            reportStatus,
            abort.signal,
            appendLog,
          );
        } else {
          const client = createWsAdbServerClient(
            api.openTarget({ mode: "adb-server" }),
            abort.signal,
          );
          setStatus("Connecting via ADB server...");
          adb = await client.createAdb(target.serial ? { serial: target.serial } : { tcp: true });
        }

        const handle = await startScrcpySession({
          adb,
          canvas,
          config,
          signal: abort.signal,
          onStatus: reportStatus,
          onLog: appendLog,
          onSizeChanged: setVideoSize,
          onExit: () => {
            if (!isCurrent()) return;
            sessionRef.current = null;
            setPhase("idle");
            setStatus("Session exited");
          },
        });

        if (!isCurrent() || abort.signal.aborted) {
          await handle.close();
          return false;
        }
        abortRef.current = null;
        sessionRef.current = handle;
        setPhase("connected");
        return true;
      } catch (err) {
        if (!isCurrent() || abort.signal.aborted) return false;
        abortRef.current = null;
        setError(errorMessage(err));
        setStatus("Connection failed");
        setPhase("idle");
        return false;
      }
    },
    [api, appendLog],
  );

  return {
    phase,
    status,
    setStatus,
    error,
    setError,
    logs,
    appendLog,
    videoSize,
    /** The running session, for input handlers. Null when not connected. */
    session: () => sessionRef.current,
    connect,
    cancel,
    disconnect,
  };
}

export type ScrcpyConnection = ReturnType<typeof useScrcpyConnection>;
