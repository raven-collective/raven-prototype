// What a browser page needs that the desktop window and the Android app have by themselves.

import { isAppleMobile } from "@/lib/platform";
import { requestOpen } from "@/mobileNative/openRequests";
import { inCall } from "./native/callHost";

const LONG_PRESS_MS = 450;

/** iPhone never says "contextmenu", which opens the menus of messages, rooms and people. */
function longPressMenus() {
  let timer = 0;
  let start: { x: number; y: number } | null = null;
  let opened = false;
  const cancel = () => {
    window.clearTimeout(timer);
    start = null;
  };
  document.addEventListener("touchstart", (event) => {
    cancel();
    opened = false;
    const touch = event.touches[0];
    const target = event.target as Element | null;
    if (event.touches.length !== 1 || !touch || !target || target.closest("input, textarea, [contenteditable=true], [role=slider]")) return;
    start = { x: touch.clientX, y: touch.clientY };
    timer = window.setTimeout(() => {
      // Claimed by whoever shows a menu there; otherwise the press stays a press.
      opened = !target.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: touch.clientX, clientY: touch.clientY, button: 2 }));
    }, LONG_PRESS_MS);
  }, { passive: true });
  document.addEventListener("touchmove", (event) => {
    const touch = event.touches[0];
    if (start && touch && Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 10) cancel();
  }, { passive: true });
  document.addEventListener("touchcancel", cancel, { passive: true });
  document.addEventListener("touchend", (event) => {
    cancel();
    // The finger lifting must not also tap what is under it, which would close the menu.
    if (opened && event.cancelable) event.preventDefault();
    opened = false;
  }, { passive: false });
}

/** iPhone lays its keyboard over the page. Raven takes the height that is left. */
function fitAboveKeyboard() {
  const viewport = window.visualViewport;
  if (!viewport) return;
  const fit = () => {
    // Zoomed in by hand: the page keeps its size.
    if (viewport.scale > 1.01) return;
    const keyboard = window.innerHeight - viewport.height > 120;
    const root = document.documentElement;
    if (keyboard) root.style.setProperty("--app-height", `${viewport.height}px`);
    else root.style.removeProperty("--app-height");
    if (keyboard && (viewport.offsetTop > 0 || window.scrollY > 0)) window.scrollTo(0, 0);
  };
  viewport.addEventListener("resize", fit);
  viewport.addEventListener("scroll", fit);
}

function registerWorker() {
  // The optional Android wrapper carries the page itself, so it has nothing to keep.
  if (!("serviceWorker" in navigator) || "Capacitor" in window || !import.meta.env.PROD) return;
  navigator.serviceWorker.addEventListener("message", (event) => {
    const data = event.data as { type?: string; open?: string } | null;
    if (data?.type === "raven-open") requestOpen(data.open ?? "");
  });
  void navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).catch(() => undefined);
}

export function installPage() {
  if (isAppleMobile) {
    longPressMenus();
    fitAboveKeyboard();
  }
  registerWorker();
  window.addEventListener("beforeunload", (event) => {
    // Closing the tab ends the call for this person.
    if (inCall()) event.preventDefault();
  });
}
