import { useCallback, useMemo, useState } from "react";
import type { RavenView } from "@/shells/ravenv1/state";
import { useBrowserHistory } from "@/shells/ravenv1/useBrowserHistory";

/** The desktop views, plus the two lists desktop keeps in its sidebar, which are screens of their
 * own here: spaces and their rooms, and people with their conversations. */
export type MobileView = RavenView | { kind: "places" } | { kind: "messages" };

const HOME: MobileView = { kind: "home" };

function viewKey(view: MobileView) {
  switch (view.kind) {
    // The list of settings is a place, and each page opens over it.
    case "settings":
      return view.section ? "settings:page" : "settings";
    case "tree-settings":
      return view.section ? `tree-settings:page:${view.id}` : `tree-settings:${view.id}`;
    case "home":
    case "mixer":
    case "places":
    case "messages":
    case "licences":
      return view.kind;
    case "tree-preview":
      return `${view.kind}:${view.result.tree.id}`;
    default:
      return `${view.kind}:${view.id}`;
  }
}

const TABS: ReadonlySet<string> = new Set(["home", "places", "messages", "settings"]);
/** A screen the bar at the bottom opens. */
export const isTab = (view: MobileView) => TABS.has(viewKey(view));

/** Opens `next` on top of the stack. A tab starts over from Home, so Back never walks through old tabs. Another section of the same place (a settings
 * category) replaces the top instead, so Back leaves the place in one step. */
export function pushView(stack: MobileView[], next: MobileView): MobileView[] {
  const top = stack[stack.length - 1];
  if (top && viewKey(top) === viewKey(next)) return [...stack.slice(0, -1), next];
  if (isTab(next)) return next.kind === "home" ? [HOME] : [HOME, next];
  return [...stack, next];
}

/** A Back stack for system Back. Key its owner by user to start over at Home. */
export function useMobileNativeNavigation() {
  const [stack, setStack] = useState<MobileView[]>([HOME]);
  const navigate = useCallback((next: MobileView) => setStack((current) => pushView(current, next)), []);
  const goBack = useCallback(() => setStack((current) => (current.length > 1 ? current.slice(0, -1) : current)), []);
  useBrowserHistory(stack.length - 1, (index) => setStack((current) => current.slice(0, index + 1)));
  const canGoBack = stack.length > 1;
  const navigation = useMemo(() => ({ canGoBack, goBack, navigate }), [canGoBack, goBack, navigate]);
  return { view: stack[stack.length - 1] ?? HOME, navigation };
}
