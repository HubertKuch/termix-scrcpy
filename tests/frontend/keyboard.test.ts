import { describe, expect, it } from "vitest";
import { AndroidKeyCode, mapKeyboardEventToAndroid } from "../../src/frontend/scrcpy-session.js";

const key = (code: string, mods: Partial<KeyboardEvent> = {}) =>
  ({
    code,
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    ...mods,
  }) as KeyboardEvent;

describe("mapKeyboardEventToAndroid", () => {
  it("maps KeyboardEvent.code names to Android key codes", () => {
    expect(mapKeyboardEventToAndroid(key("KeyA"))?.keyCode).toBe(AndroidKeyCode.KeyA);
    expect(mapKeyboardEventToAndroid(key("ShiftLeft"))?.keyCode).toBe(AndroidKeyCode.ShiftLeft);
    expect(mapKeyboardEventToAndroid(key("MetaRight"))?.keyCode).toBe(AndroidKeyCode.MetaRight);
  });

  it("sets meta state from modifiers", () => {
    expect(mapKeyboardEventToAndroid(key("KeyA", { shiftKey: true }))?.metaState).not.toBe(0);
  });

  it("ignores unknown codes and inherited object keys", () => {
    expect(mapKeyboardEventToAndroid(key("NotAKey"))).toBeNull();
    expect(mapKeyboardEventToAndroid(key("toString"))).toBeNull();
  });
});
