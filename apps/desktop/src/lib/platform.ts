import { isAndroid } from "@/mobileNative/platform";

/** The app in a browser or on a home screen (`web/`). There is no Rust beneath it. */
export const isWeb = typeof __RAVEN_WEB__ === "boolean" && __RAVEN_WEB__;
/** The Windows, macOS and Linux app, and the tests. */
export const isDesktopApp = !isWeb && !isAndroid;

const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
/** An iPhone or iPad. iPadOS says it is a Mac, but no Mac has a touch screen. */
export const isAppleMobile = /iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && typeof navigator !== "undefined" && navigator.maxTouchPoints > 1);

/** Whether the web app was opened from its icon rather than a browser tab. */
export function isInstalled() {
  return matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
}

/** What the account's list of devices calls this one. */
export function webDevice(): { os: string; device: string } {
  if (/iPhone|iPod/.test(agent)) return { os: "iOS", device: "Raven on iPhone" };
  if (isAppleMobile) return { os: "iPadOS", device: "Raven on iPad" };
  if (/Android/.test(agent)) return { os: "Android", device: "Raven in a browser" };
  return { os: /Win/.test(agent) ? "Windows" : /Mac/.test(agent) ? "macOS" : /Linux|X11/.test(agent) ? "Linux" : "Unknown", device: "Raven in a browser" };
}
