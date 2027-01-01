// What the audio and video engines both need to know.

import { DisconnectReason, type Room, RoomEvent } from "livekit-client";

/** Ids of the people whose screen share is being watched. A share's sound plays only while it is. */
export const watching = new Set<string>();
const watchers = new Set<() => void>();
export function onWatchingChanged(listener: () => void) {
  watchers.add(listener);
}
export function setWatching(userId: string, watched: boolean) {
  if (watching.has(userId) === watched) return;
  if (watched) watching.add(userId);
  else watching.delete(userId);
  for (const listener of watchers) listener();
}
export function clearWatching() {
  watching.clear();
}

export interface Loss { reason: string; recoverable: boolean; message: string }

/** Why a room was lost, in the native engines' words. */
export function lossFor(reason: DisconnectReason | undefined): Loss {
  switch (reason) {
    case DisconnectReason.DUPLICATE_IDENTITY:
      return { reason: "duplicateIdentity", recoverable: false, message: "You joined this call from another device." };
    case DisconnectReason.PARTICIPANT_REMOVED:
      return { reason: "participantRemoved", recoverable: false, message: "You were removed from this call." };
    case DisconnectReason.ROOM_DELETED:
    case DisconnectReason.ROOM_CLOSED:
      return { reason: "roomClosed", recoverable: false, message: "This call has ended." };
    case DisconnectReason.SERVER_SHUTDOWN:
      return { reason: "serverShutdown", recoverable: true, message: "The server is restarting. Reconnecting…" };
    default:
      return { reason: "connectionLost", recoverable: true, message: "The connection was lost. Reconnecting…" };
  }
}

const ENTRY_TIMEOUT_MS = 10_000;

/** Waits until the server opens a held entry: it lifts the connection's permissions. */
export function waitUntilOpened(room: Room): Promise<void> {
  const opened = () => room.localParticipant.permissions?.canSubscribe === true;
  if (opened()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      window.clearTimeout(timer);
      room.off(RoomEvent.ParticipantPermissionsChanged, check);
      room.off(RoomEvent.Disconnected, lost);
      if (error) reject(error);
      else resolve();
    };
    const check = () => opened() && finish();
    const lost = () => finish(new Error("The connection was lost while joining."));
    const timer = window.setTimeout(() => finish(new Error("The server did not open the call in time.")), ENTRY_TIMEOUT_MS);
    room.on(RoomEvent.ParticipantPermissionsChanged, check);
    room.on(RoomEvent.Disconnected, lost);
  });
}

/** Runs asynchronous work one piece at a time, in order. A failure does not stop the next. */
export function serial() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const next = tail.then(work, work);
    tail = next.catch(() => undefined);
    return next;
  };
}

/** One call per turn of the event loop, however many changes asked for it. */
export function coalesced(run: () => void) {
  let queued = false;
  return () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      run();
    });
  };
}

export function readJson<T>(key: string, fallback: T): T {
  try {
    return (JSON.parse(localStorage.getItem(key) ?? "null") as T | null) ?? fallback;
  } catch {
    return fallback;
  }
}
export function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Remembering a setting is a convenience; it still applies until the page closes.
  }
}

/** A capture failure as a sentence for the person. */
export function captureError(error: unknown, what: "microphone" | "camera" | "screen"): Error {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    return new Error(what === "screen" ? "Nothing was shared." : `Raven is not allowed to use your ${what}. Allow it for this site in your browser’s settings.`);
  }
  if (name === "NotFoundError" || name === "OverconstrainedError") return new Error(`No ${what} was found.`);
  if (name === "NotReadableError" || name === "AbortError") return new Error(`Another app is using your ${what}.`);
  return error instanceof Error && error.message ? error : new Error(`Your ${what} could not be opened.`);
}
