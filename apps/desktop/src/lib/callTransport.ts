import { useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";

/**
 * How a call travels. UDP is the normal way and the better one: a late packet is skipped.
 * TCP gets through networks that block UDP, but a lost packet holds up what comes after it.
 * LiveKit moves a call to TCP by itself when UDP fails; the choice here is the person's.
 */
export type CallTransport = "udp" | "tcp";

export interface TransportReading {
  transport: CallTransport;
  /** Through the server's relay on the port web pages use. */
  relayed: boolean;
}

const KEY = "raven.call.transport";
const POLL_MS = 3000;

let preferred: CallTransport = read();
const listeners = new Set<() => void>();

function read(): CallTransport {
  try {
    return localStorage.getItem(KEY) === "tcp" ? "tcp" : "udp";
  } catch {
    return "udp";
  }
}

const set = (transport: CallTransport, now: boolean) => invoke<void>("call_transport_set", { transport, now });
// The engines start out with UDP.
if (preferred === "tcp") void set("tcp", false).catch(() => undefined);

export const preferredTransport = () => preferred;

/** Keeps the choice on this device, and moves the call that is going on. */
export async function chooseTransport(transport: CallTransport, inCall: boolean) {
  preferred = transport;
  try {
    localStorage.setItem(KEY, transport);
  } catch {
    // It still applies until Raven closes.
  }
  for (const listener of listeners) listener();
  await set(transport, inCall);
}

export function usePreferredTransport() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    preferredTransport,
    preferredTransport,
  );
}

/** What carries the call now; null outside a call and until it is known. */
export function useTransportReading(connected: boolean): TransportReading | null {
  const [reading, setReading] = useState<TransportReading | null>(null);
  useEffect(() => {
    if (!connected) return setReading(null);
    let live = true;
    const look = () => {
      if (document.visibilityState === "hidden") return;
      invoke<TransportReading | null>("call_transport_get")
        .then((next) => {
          if (live && next) setReading((now) => (now?.transport === next.transport && now.relayed === next.relayed ? now : next));
        })
        .catch(() => undefined);
    };
    look();
    const soon = window.setTimeout(look, 800);
    const timer = window.setInterval(look, POLL_MS);
    return () => {
      live = false;
      window.clearTimeout(soon);
      window.clearInterval(timer);
    };
  }, [connected]);
  return reading;
}

/** TCP that nobody asked for: the network did not let UDP through. */
export const fellBack = (reading: TransportReading | null, choice: CallTransport) => reading?.transport === "tcp" && choice === "udp";

export function transportExplanation(reading: TransportReading | null, choice: CallTransport): string {
  if (!reading) return "Raven is still finding out.";
  if (reading.transport === "udp" && choice === "tcp") return "TCP didn’t get through on this network, so the call stayed on UDP.";
  if (reading.transport === "udp") return "This is the usual way, and the one with the least delay.";
  const way = reading.relayed ? "The call goes through your server’s relay, on the port web pages use. " : "";
  if (fellBack(reading, choice)) return `${way}UDP didn’t get through on this network, so Raven moved the call to TCP. Voices may arrive a little later.`;
  return `${way}You chose this. Voices may arrive a little later than over UDP.`;
}
