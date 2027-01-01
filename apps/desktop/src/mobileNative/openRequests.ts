import type { RavenView } from "@/shells/ravenv1/state";

/** Something outside the page asking for a place in Raven: a tapped notification. */
const waiting: RavenView[] = [];
let handler: ((view: RavenView) => void) | null = null;

/** "chat:<id>", "nest:<id>", "user:<id>" or "tree:<id>"; anything else opens Home. */
export function viewFromOpen(open: string): RavenView {
  const [, kind, id] = /^(chat|nest|user|tree):([\w-]{1,64})$/.exec(open) ?? [];
  return kind && id ? { kind: kind as "chat" | "nest" | "user" | "tree", id } : { kind: "home" };
}

export function requestOpen(open: string) {
  const view = viewFromOpen(open);
  if (handler) handler(view);
  else waiting.splice(0, waiting.length, view);
}

/** The signed-in shell takes them. One that came before it was ready is handed over now. */
export function subscribeOpenRequests(next: (view: RavenView) => void): () => void {
  handler = next;
  const view = waiting.pop();
  if (view) next(view);
  return () => {
    if (handler === next) handler = null;
  };
}
