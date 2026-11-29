import { useTranslation } from "@termix-ssh/plugin-sdk/frontend";
import {
  type KeyboardEvent,
  type PointerEvent,
  type RefObject,
  useRef,
  type WheelEvent,
} from "react";
import {
  AndroidKeyEventAction,
  AndroidMotionEventAction,
  clientToVideoCoords,
  mapActionButton,
  mapBrowserButtons,
  mapKeyboardEventToAndroid,
  ScrcpyPointerId,
  type ScrcpySessionHandle,
} from "../scrcpy-session.js";

/**
 * The video canvas. Forwards pointer, wheel and keyboard input to the running
 * session's controller.
 */
export function ScreenView({
  canvasRef,
  stageRef,
  session,
  showHint,
}: {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  stageRef: RefObject<HTMLDivElement | null>;
  session: () => ScrcpySessionHandle | null;
  showHint: boolean;
}) {
  const { t } = useTranslation();
  const activePointerRef = useRef<number | null>(null);

  const handlePointer = (action: AndroidMotionEventAction, e: PointerEvent<HTMLCanvasElement>) => {
    const current = session();
    const canvas = canvasRef.current;
    if (!current?.controller || !canvas) {
      return;
    }

    const coords = clientToVideoCoords(e, canvas, current.videoSize);
    if (!coords) {
      return;
    }

    const isRelease =
      action === AndroidMotionEventAction.Up || action === AndroidMotionEventAction.Cancel;

    if (action === AndroidMotionEventAction.Down) {
      activePointerRef.current = e.pointerId;
      canvas.setPointerCapture(e.pointerId);
      stageRef.current?.focus();
    } else if (isRelease) {
      if (activePointerRef.current === e.pointerId) {
        activePointerRef.current = null;
      }
    } else if (e.buttons === 0 && e.pointerType !== "touch") {
      // Hover without a button pressed: Android has nothing to do with it.
      return;
    }

    void current.controller.injectTouch({
      action,
      pointerId: e.pointerType === "touch" ? BigInt(e.pointerId) : ScrcpyPointerId.Mouse,
      pointerX: coords.x,
      pointerY: coords.y,
      videoWidth: current.videoSize.width,
      videoHeight: current.videoSize.height,
      pressure: isRelease ? 0 : 1,
      actionButton: mapActionButton(e.button),
      buttons: mapBrowserButtons(e.buttons),
    });
  };

  const handleWheel = (e: WheelEvent<HTMLCanvasElement>) => {
    const current = session();
    const canvas = canvasRef.current;
    if (!current?.controller || !canvas) {
      return;
    }
    const coords = clientToVideoCoords(e, canvas, current.videoSize);
    if (!coords) {
      return;
    }

    const clampDelta = (v: number) => Math.max(-1, Math.min(1, -v / 120));
    void current.controller.injectScroll({
      pointerX: coords.x,
      pointerY: coords.y,
      videoWidth: current.videoSize.width,
      videoHeight: current.videoSize.height,
      scrollX: clampDelta(e.deltaX),
      scrollY: clampDelta(e.deltaY),
      buttons: 0,
    });
  };

  const handleKey = (e: KeyboardEvent<HTMLDivElement>, down: boolean) => {
    const ctrl = session()?.controller;
    if (!ctrl) {
      return;
    }
    const mapped = mapKeyboardEventToAndroid(e.nativeEvent);
    if (mapped) {
      e.preventDefault();
      void ctrl.injectKeyCode({
        action: down ? AndroidKeyEventAction.Down : AndroidKeyEventAction.Up,
        keyCode: mapped.keyCode,
        repeat: down && e.repeat ? 1 : 0,
        metaState: mapped.metaState,
      });
    } else if (down && e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      void ctrl.injectText(e.key);
    }
  };

  return (
    <div
      ref={stageRef}
      role="application"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: the stage takes keyboard input for the phone
      tabIndex={0}
      onKeyDown={(e) => handleKey(e, true)}
      onKeyUp={(e) => handleKey(e, false)}
      className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded border border-border bg-black/90 outline-none"
    >
      <canvas
        ref={canvasRef}
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={(e) => handlePointer(AndroidMotionEventAction.Down, e)}
        onPointerMove={(e) => handlePointer(AndroidMotionEventAction.Move, e)}
        onPointerUp={(e) => handlePointer(AndroidMotionEventAction.Up, e)}
        onPointerCancel={(e) => handlePointer(AndroidMotionEventAction.Cancel, e)}
        onWheel={handleWheel}
        className="max-h-full max-w-full touch-none object-contain"
      />
      {showHint && (
        <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 p-4 text-center text-xs text-muted-foreground">
          <p>{t("ui.hint.direct")}</p>
          <p>{t("ui.hint.adbServer")}</p>
        </div>
      )}
    </div>
  );
}
