import type { CallHost, CaptureKind } from "@/lib/callHost";
import { setInCall } from "@/lib/inCall";
import { primeMicrophone, startAudio } from "./audio";

const GRANTED_KEY = "raven.web.captureGranted";
const granted = new Set<CaptureKind>();
try {
  for (const kind of JSON.parse(localStorage.getItem(GRANTED_KEY) ?? "[]") as CaptureKind[]) granted.add(kind);
} catch {
  // Asked again when it is needed.
}

/** Browsers that answer are believed over what this page remembers. */
async function ask(kind: CaptureKind): Promise<PermissionState | null> {
  try {
    return (await navigator.permissions.query({ name: kind as PermissionName })).state;
  } catch {
    return null;
  }
}
function note(kind: CaptureKind, allowed: boolean) {
  if (allowed) granted.add(kind);
  else granted.delete(kind);
  try {
    localStorage.setItem(GRANTED_KEY, JSON.stringify([...granted]));
  } catch {
    // Only a memory of the answer; the browser holds the answer itself.
  }
}
for (const kind of ["microphone", "camera"] as const) void ask(kind).then((state) => state && note(kind, state === "granted"));

const ended = new Set<() => void>();
/** Whether this page is in a call, or on its way into one. */
export { inCall } from "@/lib/inCall";
export function onCallEnded(run: () => void): () => void {
  ended.add(run);
  return () => ended.delete(run);
}

/**
 * A call in a browser. Joining is the tap that lets the page play sound, and the moment to
 * ask for the microphone: while the entry counts down, not after people expect a voice.
 */
export function createWebCallHost(): CallHost {
  return {
    beginCall: async (call) => {
      setInCall(true);
      void startAudio();
      if (!call?.listenOnly) void primeMicrophone().then((allowed) => note("microphone", allowed));
    },
    endCall: async () => {
      setInCall(false);
      for (const run of [...ended]) run();
    },
    requestCapture: async (kind) => {
      if (kind === "camera") return (await ask("camera")) !== "denied";
      const allowed = await primeMicrophone();
      note("microphone", allowed);
      return allowed;
    },
    capturePermitted: (kind) => granted.has(kind),
    subscribe: () => () => undefined,
  };
}
