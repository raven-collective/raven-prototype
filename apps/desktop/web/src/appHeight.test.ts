import { describe, expect, test } from "bun:test";
import { appHeight, type ScreenReading } from "./appHeight";

// An iPhone 17 Pro Max opened from its home screen, under the status bar.
const phone: ScreenReading = { installed: true, keyboard: false, visibleHeight: 956, innerWidth: 440, innerHeight: 956, screenWidth: 440, screenHeight: 956, topInset: 62 };

describe("Raven's height on an iPhone", () => {
  test("fills the screen when WebKit's height is short or tall by the status bar", () => {
    for (const innerHeight of [894, 956, 1018]) expect(appHeight({ ...phone, innerHeight })).toBe(956);
  });
  test("is never taller than the screen before the inset is known", () => {
    expect(appHeight({ ...phone, innerHeight: 1018, topInset: 0 })).toBe(956);
  });
  test("keeps to the page when the status bar is above it", () => {
    expect(appHeight({ ...phone, innerHeight: 894, topInset: 0 })).toBe(894);
  });
  test("takes what the keyboard leaves", () => {
    expect(appHeight({ ...phone, keyboard: true, visibleHeight: 560 })).toBe(560);
    expect(appHeight({ ...phone, installed: false, keyboard: true, visibleHeight: 500 })).toBe(500);
  });
  test("leaves a Safari tab to the browser", () => {
    expect(appHeight({ ...phone, installed: false, innerHeight: 800 })).toBeNull();
  });
  test("follows a turned phone", () => {
    expect(appHeight({ ...phone, innerWidth: 956, innerHeight: 440, topInset: 0 })).toBe(440);
    expect(appHeight({ ...phone, innerWidth: 956, innerHeight: 502, topInset: 0 })).toBe(440);
  });
  test("keeps an iPad window at its own size", () => {
    const pad = { ...phone, screenWidth: 1024, screenHeight: 1366, topInset: 24 };
    expect(appHeight({ ...pad, innerWidth: 500, innerHeight: 1366 })).toBe(1366);
    expect(appHeight({ ...pad, innerWidth: 1024, innerHeight: 700 })).toBe(700);
    expect(appHeight({ ...pad, innerWidth: 1366, innerHeight: 1024 })).toBe(1024);
  });
});
