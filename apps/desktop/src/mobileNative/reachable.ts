import { mobileNativeCommands } from "./media";

// Raven's Android app uses no push service. Someone who wants knocks while Raven is in the
// background lets it stay connected, which Android shows as a quiet notification. Off until
// they turn it on; kept on this phone only.
const KEY = "raven.android.stayReachable";

export const staysReachable = () => localStorage.getItem(KEY) === "on";

export async function setStaysReachable(on: boolean) {
  await mobileNativeCommands.stayReachable(on);
  if (on) localStorage.setItem(KEY, "on");
  else localStorage.removeItem(KEY);
}

/** While someone is signed in: starts again what they chose, and stops it when they sign out. */
export function followReachable(): () => void {
  if (!staysReachable()) return () => undefined;
  void mobileNativeCommands.stayReachable(true).catch(() => undefined);
  return () => void mobileNativeCommands.stayReachable(false).catch(() => undefined);
}
