import { useSyncExternalStore } from "react";

// Dialogs, menus and popovers are all Radix: they sit in portals under the body and close
// on Escape, the top one first.
const OPEN = ':is([role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"])[data-state="open"]';
const layerOpen = () => document.querySelector(OPEN) !== null;

/** Closes what is open on top of the page, for a phone's Back. False when nothing is. */
export function closeTopLayer(): boolean {
  if (!layerOpen()) return false;
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  return true;
}

function watch(changed: () => void) {
  const observer = new MutationObserver(changed);
  observer.observe(document.body, { childList: true });
  return () => observer.disconnect();
}

/** Whether a dialog, menu or popover is open. */
export const useLayerOpen = () => useSyncExternalStore(watch, layerOpen, () => false);
