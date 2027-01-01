import { useEffect, useRef } from "react";
import { isWeb } from "@/lib/platform";

const indexOf = (state: unknown) => (state as { raven?: number } | null)?.raven ?? 0;

/**
 * In a browser, its own Back (and the swipe on a phone) walks Raven's history instead of
 * leaving the page. `index` is the place in that history; `setIndex` goes to another one.
 */
export function useBrowserHistory(index: number, setIndex: (index: number) => void) {
  const go = useRef(setIndex);
  go.current = setIndex;
  useEffect(() => {
    if (!isWeb) return;
    // Reloaded or opened again: Raven starts at Home, so this entry is the first.
    window.history.replaceState({ raven: 0 }, "");
    const onPop = (event: PopStateEvent) => go.current(indexOf(event.state));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  useEffect(() => {
    if (!isWeb) return;
    const at = indexOf(window.history.state);
    if (index > at) window.history.pushState({ raven: index }, "");
    else if (index < at) window.history.go(index - at);
  }, [index]);
}
