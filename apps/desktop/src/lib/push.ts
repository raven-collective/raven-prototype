// Notifications while Raven is closed. The server sends them through the browser maker's
// push service (Apple, Google, Mozilla or Microsoft), encrypted for this device alone. Only
// the web app has this: desktop and Android notify from the running app.
// Nothing is registered until the person turns it on here.

import { api } from "@/lib/api";
import { loadNotificationSettings } from "@/lib/notifications";
import { isAppleMobile, isInstalled, isWeb } from "@/lib/platform";

const ENDPOINT_KEY = "raven.web.pushEndpoint";

export type PushAvailability =
  | "ready"
  /** iPhone and iPad allow it only for an app added to the home screen. */
  | "needsInstall"
  /** The server has no push keys. */
  | "notOffered"
  | "unsupported"
  | "blocked";

export const pushKey = (properties: Record<string, unknown> | undefined): string | null => {
  const push = properties?.push as { publicKey?: unknown } | undefined;
  return typeof push?.publicKey === "string" && push.publicKey ? push.publicKey : null;
};

export function pushAvailability(properties: Record<string, unknown> | undefined): PushAvailability {
  if (!isWeb) return "unsupported";
  if (!pushKey(properties)) return "notOffered";
  if (isAppleMobile && !isInstalled()) return "needsInstall";
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return "unsupported";
  return Notification.permission === "denied" ? "blocked" : "ready";
}

const bytesFrom = (value: string) => Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (char) => char.charCodeAt(0));
const sameKey = (left: ArrayBuffer | null | undefined, right: Uint8Array) => Boolean(left) && new Uint8Array(left!).every((byte, index) => byte === right[index]);

async function current() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

const remembered = () => localStorage.getItem(ENDPOINT_KEY);
/** Whether this device gets notifications from the server, so the page need not show its own. */
export const pushIsOn = () => isWeb && Boolean(remembered()) && "Notification" in window && Notification.permission === "granted";

async function register(subscription: PushSubscription) {
  const { knocks, messages, messageText, events } = loadNotificationSettings();
  const { endpoint, keys } = subscription.toJSON();
  await api.savePushSubscription({ endpoint: endpoint ?? "", p256dh: keys?.p256dh ?? "", auth: keys?.auth ?? "", knocks, messages, messageText, events });
  localStorage.setItem(ENDPOINT_KEY, subscription.endpoint);
}

/** Turns it on. Must run from a tap: that is when a browser will ask. */
export async function turnOnPush(properties: Record<string, unknown> | undefined) {
  const key = pushKey(properties);
  if (!key) throw new Error("This server doesn’t send notifications.");
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Notifications are blocked. Allow them for Raven in your phone’s or browser’s settings.");
  const registration = await navigator.serviceWorker.ready;
  const applicationServerKey = bytesFrom(key);
  let subscription = await registration.pushManager.getSubscription();
  // Made for another server's key: a device has one at a time.
  if (subscription && !sameKey(subscription.options.applicationServerKey, applicationServerKey)) {
    await subscription.unsubscribe();
    subscription = null;
  }
  subscription ??= await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  await register(subscription);
}

export async function turnOffPush() {
  localStorage.removeItem(ENDPOINT_KEY);
  await api.deletePushSubscription().catch(() => undefined);
  await (await current())?.unsubscribe().catch(() => undefined);
}

/**
 * After signing in, switching accounts or changing a setting: the server hears which
 * account this device is on and what it wants. Does nothing unless it was turned on.
 */
export async function syncPush(properties: Record<string, unknown> | undefined) {
  if (!pushIsOn()) return;
  if (!pushKey(properties)) return;
  const subscription = await current();
  // The browser dropped or renewed it. Renewing needs no question: permission stands.
  if (subscription && sameKey(subscription.options.applicationServerKey, bytesFrom(pushKey(properties)!))) await register(subscription);
  else await turnOnPush(properties);
}

/** Seconds between two "Raven is on screen" while it is. The server forgets one after 70. */
const FRONT_EVERY_MS = 45_000;

/** Keeps the server's idea of this device right while someone is signed in. */
export function followPush(properties: Record<string, unknown> | undefined): () => void {
  if (!pushKey(properties)) return () => undefined;
  void syncPush(properties).catch(() => undefined);
  const tell = () => tellInFront(document.visibilityState === "visible");
  tell();
  const timer = window.setInterval(() => {
    if (document.visibilityState === "visible") tell();
  }, FRONT_EVERY_MS);
  document.addEventListener("visibilitychange", tell);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener("visibilitychange", tell);
  };
}

/** Tells the server this device has Raven on screen, so it does not also send a notification. */
export function tellInFront(front: boolean) {
  if (!pushIsOn()) return;
  void api.setPushFront(front).catch(() => undefined);
}

/** Shows a notification from the page, for a browser without push. False while Raven is in front. */
export async function notifyHere(title: string, body: string): Promise<boolean> {
  if (document.visibilityState === "visible" && document.hasFocus()) return false;
  // The server sends it; two for one message would be noise.
  if (pushIsOn()) return true;
  if (!("Notification" in window) || Notification.permission !== "granted") return false;
  const registration = await navigator.serviceWorker?.getRegistration();
  const options = { body, icon: "icon-192.png", tag: title };
  if (registration) await registration.showNotification(title, options);
  else new Notification(title, options);
  return true;
}
