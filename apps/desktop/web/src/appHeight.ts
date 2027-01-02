export interface ScreenReading {
  /** Opened from the home screen, without Safari's bars. */
  installed: boolean;
  keyboard: boolean;
  /** What the keyboard leaves. */
  visibleHeight: number;
  innerWidth: number;
  innerHeight: number;
  /** As upright: an iPhone doesn't swap these when it is turned. */
  screenWidth: number;
  screenHeight: number;
  /** `safe-area-inset-top`: above 0 when the page reaches under the status bar. */
  topInset: number;
}

/**
 * How tall Raven should be on an iPhone or iPad, in pixels; null leaves it to `100dvh`.
 *
 * On the home screen, with the page under the status bar, WebKit's own heights are off by the
 * height of that bar: too short leaves a strip below Raven, too tall pushes its bottom bar off
 * the screen. The screen's height is right there, and nothing is ever taller than the screen.
 */
export function appHeight(reading: ScreenReading): number | null {
  if (reading.keyboard) return reading.visibleHeight;
  if (!reading.installed) return null;
  const short = Math.min(reading.screenWidth, reading.screenHeight);
  const long = Math.max(reading.screenWidth, reading.screenHeight);
  // Turned sideways, or an iPad window narrower than its screen, is not the whole upright screen.
  if (reading.innerWidth > short) return Math.min(reading.innerHeight, short);
  if (reading.topInset > 0 && Math.abs(reading.innerWidth - short) <= 1 && Math.abs(long - reading.innerHeight) <= reading.topInset + 2) return long;
  return Math.min(reading.innerHeight, long);
}
