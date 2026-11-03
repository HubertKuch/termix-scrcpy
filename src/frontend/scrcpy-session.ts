import type { Adb } from "@yume-chan/adb";
import { AdbScrcpyClient, AdbScrcpyOptions3_3_3 } from "@yume-chan/adb-scrcpy";
import {
  AndroidKeyCode,
  AndroidKeyEventAction,
  AndroidKeyEventMeta,
  AndroidMotionEventAction,
  AndroidMotionEventButton,
  ScrcpyPointerId,
  type ScrcpyControlMessageWriter,
} from "@yume-chan/scrcpy";
import {
  BitmapVideoFrameRenderer,
  WebCodecsVideoDecoder,
} from "@yume-chan/scrcpy-decoder-webcodecs";
import { ReadableStream, WritableStream } from "@yume-chan/stream-extra";
import {
  getScrcpyServerBytes,
  SCRCPY_DEVICE_SERVER_PATH,
  SCRCPY_SERVER_VERSION,
} from "../shared/scrcpy-server-bin.js";

export interface ScrcpySessionConfig {
  maxSize: number;
  videoBitRate: number;
  maxFps: number;
}

export interface ScrcpySessionHandle {
  client: AdbScrcpyClient<AdbScrcpyOptions3_3_3<true>>;
  decoder: WebCodecsVideoDecoder;
  controller: ScrcpyControlMessageWriter | undefined;
  videoSize: { width: number; height: number };
  close: () => Promise<void>;
}

function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

export async function startScrcpySession(params: {
  adb: Adb;
  canvas: HTMLCanvasElement;
  config: ScrcpySessionConfig;
  signal?: AbortSignal;
  onStatus?: (message: string) => void;
  onLog?: (line: string) => void;
  onSizeChanged?: (size: { width: number; height: number }) => void;
  onExit?: () => void;
}): Promise<ScrcpySessionHandle> {
  const { adb, canvas, config, signal, onStatus, onLog, onSizeChanged, onExit } = params;

  const checkAborted = async () => {
    if (signal?.aborted) {
      await adb.close().catch(() => {});
      throw new Error("Connection cancelled");
    }
  };

  if (!WebCodecsVideoDecoder.isSupported) {
    throw new Error(
      "WebCodecs VideoDecoder API is unavailable in this browser/WebView.",
    );
  }

  await checkAborted();
  onStatus?.(`Pushing scrcpy-server v${SCRCPY_SERVER_VERSION}...`);
  await AdbScrcpyClient.pushServer(
    adb,
    bytesStream(getScrcpyServerBytes()),
    SCRCPY_DEVICE_SERVER_PATH,
  );

  await checkAborted();
  onStatus?.("Starting scrcpy stream...");
  const options = new AdbScrcpyOptions3_3_3(
    {
      tunnelForward: true,
      video: true,
      audio: false,
      control: true,
      videoCodec: "h264",
      maxSize: config.maxSize,
      videoBitRate: config.videoBitRate,
      maxFps: config.maxFps,
      cleanup: true,
    },
    { version: SCRCPY_SERVER_VERSION },
  );

  const client = await AdbScrcpyClient.start(
    adb,
    SCRCPY_DEVICE_SERVER_PATH,
    options,
  );

  if (signal?.aborted) {
    await client.close().catch(() => {});
    await adb.close().catch(() => {});
    throw new Error("Connection cancelled");
  }

  void client.output
    .pipeTo(
      new WritableStream<string>({
        write(line) {
          onLog?.(line);
        },
      }),
    )
    .catch(() => {});

  const videoStream = await client.videoStream;
  const renderer = new BitmapVideoFrameRenderer(canvas);
  const decoder = new WebCodecsVideoDecoder({
    codec: videoStream.metadata.codec,
    renderer,
  });

  const videoSize = {
    width: videoStream.width || videoStream.metadata.width || 1080,
    height: videoStream.height || videoStream.metadata.height || 1920,
  };
  onSizeChanged?.({ ...videoSize });

  const unsubSize = videoStream.sizeChanged(({ width, height }) => {
    videoSize.width = width;
    videoSize.height = height;
    onSizeChanged?.({ width, height });
  });

  void videoStream.stream
    .pipeTo(decoder.writable)
    .catch((err: unknown) => {
      onLog?.(
        `Video pipeline ended: ${err instanceof Error ? err.message : String(err)}`,
      );
    });

  void client.exited
    .catch(() => {})
    .finally(() => {
      onExit?.();
    });

  onStatus?.("Connected");

  let closed = false;
  return {
    client,
    decoder,
    controller: client.controller,
    videoSize,
    async close() {
      if (closed) return;
      closed = true;
      unsubSize();
      try {
        await client.close();
      } catch {
        // Ignore errors while tearing down remote server.
      }
      try {
        decoder.dispose();
      } catch {
        // Ignore decoder cleanup errors.
      }
      try {
        await adb.close();
      } catch {
        // Ignore ADB transport close errors.
      }
    },
  };
}

export function clientToVideoCoords(
  event: { clientX: number; clientY: number },
  canvas: HTMLCanvasElement,
  videoSize: { width: number; height: number },
): { x: number; y: number } | null {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  if (videoSize.width <= 0 || videoSize.height <= 0) return null;

  const relX = Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 1);
  const relY = Math.min(Math.max((event.clientY - rect.top) / rect.height, 0), 1);

  return {
    x: Math.round(relX * videoSize.width),
    y: Math.round(relY * videoSize.height),
  };
}

export function mapBrowserButtons(buttons: number): number {
  let mask = 0;
  if (buttons & 1) mask |= AndroidMotionEventButton.Primary;
  if (buttons & 2) mask |= AndroidMotionEventButton.Secondary;
  if (buttons & 4) mask |= AndroidMotionEventButton.Tertiary;
  return mask;
}

export function mapActionButton(button: number): number {
  switch (button) {
    case 0:
      return AndroidMotionEventButton.Primary;
    case 1:
      return AndroidMotionEventButton.Tertiary;
    case 2:
      return AndroidMotionEventButton.Secondary;
    default:
      return AndroidMotionEventButton.None;
  }
}

export function mapKeyboardEventToAndroid(
  event: KeyboardEvent,
): { keyCode: AndroidKeyCode; metaState: AndroidKeyEventMeta } | null {
  const code = event.code;
  let keyCode: AndroidKeyCode | undefined;

  if (code in AndroidKeyCode) {
    keyCode = AndroidKeyCode[code as keyof typeof AndroidKeyCode];
  } else {
    switch (code) {
      case "ControlLeft":
        keyCode = AndroidKeyCode.ControlLeft;
        break;
      case "ControlRight":
        keyCode = AndroidKeyCode.ControlRight;
        break;
      case "ShiftLeft":
        keyCode = AndroidKeyCode.ShiftLeft;
        break;
      case "ShiftRight":
        keyCode = AndroidKeyCode.ShiftRight;
        break;
      case "AltLeft":
        keyCode = AndroidKeyCode.AltLeft;
        break;
      case "AltRight":
        keyCode = AndroidKeyCode.AltRight;
        break;
      case "MetaLeft":
        keyCode = AndroidKeyCode.MetaLeft;
        break;
      case "MetaRight":
        keyCode = AndroidKeyCode.MetaRight;
        break;
      default:
        keyCode = undefined;
    }
  }

  if (keyCode === undefined) return null;

  let metaState = AndroidKeyEventMeta.None as number;
  if (event.shiftKey) metaState |= AndroidKeyEventMeta.Shift;
  if (event.altKey) metaState |= AndroidKeyEventMeta.Alt;
  if (event.ctrlKey) metaState |= AndroidKeyEventMeta.Ctrl;
  if (event.metaKey) metaState |= AndroidKeyEventMeta.Meta;

  return { keyCode, metaState: metaState as AndroidKeyEventMeta };
}

export {
  AndroidKeyCode,
  AndroidKeyEventAction,
  AndroidMotionEventAction,
  AndroidMotionEventButton,
  ScrcpyPointerId,
};
