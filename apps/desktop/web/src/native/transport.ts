// UDP or TCP for the call's connections, in the browser. The desktop and Android apps do the
// same in `src-tauri/src/call_transport.rs`, which explains it.

import { type Room, RoomEvent } from "livekit-client";
import type { CallTransport, TransportReading } from "@/lib/callTransport";
import { registerCommands } from "./bus";

const MOVE_TIMEOUT_MS = 20_000;
/** Longer than the server remembers that a connection was moved to TCP. */
const REMEMBERED_MS = 10 * 60_000;

let preferred: CallTransport = "udp";
let backToUdp = -Infinity;
const rooms = new Set<Room>();
let sound: (() => Room | null) | null = null;

/** Which connection to report on: the one that carries the sound. */
export function reportTransportOf(room: () => Room | null) {
  sound = room;
}

const standing = (room: Room) => room.state === "connected";

/** The library asks the server for TCP or TLS. The server takes UDP in the same message, and then uses whatever works best again. */
async function move(room: Room, to: CallTransport) {
  const { client } = room.engine;
  const send = client.sendSimulateScenario.bind(client);
  if (to === "udp") {
    client.sendSimulateScenario = (request) => {
      if (request.scenario.case === "switchCandidateProtocol") request.scenario.value = 0;
      return send(request);
    };
  }
  try {
    await room.simulateScenario("force-tcp");
  } finally {
    client.sendSimulateScenario = send;
  }
}

/** Takes on a connection that was just made, and moves it first if the server would not put it where it belongs. */
export async function joined(room: Room) {
  for (const old of rooms) if (old.state === "disconnected") rooms.delete(old);
  rooms.add(room);
  if (preferred !== "tcp" && performance.now() - backToUdp > REMEMBERED_MS) return;
  const to = preferred;
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      window.clearTimeout(timer);
      room.off(RoomEvent.Reconnected, back);
      room.off(RoomEvent.Disconnected, lost);
      if (error) reject(error);
      else resolve();
    };
    const back = () => finish();
    const lost = () => finish(new Error(to === "tcp" ? "the connection did not come back over TCP. Choose UDP and join again" : "the connection did not come back over UDP"));
    const timer = window.setTimeout(lost, MOVE_TIMEOUT_MS);
    room.on(RoomEvent.Reconnected, back);
    room.on(RoomEvent.Disconnected, lost);
    move(room, to).catch(lost);
  });
}

type Entry = Record<string, unknown> & { type: string; id: string };

export function readTransport(entries: Iterable<Entry>): (TransportReading & { carried: number }) | null {
  const byId = new Map<string, Entry>();
  let chosen: string | undefined;
  for (const entry of entries) {
    byId.set(entry.id, entry);
    if (entry.type === "transport" && typeof entry.selectedCandidatePairId === "string") chosen = entry.selectedCandidatePairId;
  }
  const carried = (pair: Entry) => Number(pair.bytesSent ?? 0) + Number(pair.bytesReceived ?? 0);
  // Firefox names no chosen pair on the transport; it marks the pair itself.
  const pair = (chosen && byId.get(chosen)) || [...byId.values()].filter((entry) => entry.type === "candidate-pair" && (entry.selected || entry.nominated || carried(entry) > 0)).sort((a, b) => carried(b) - carried(a))[0];
  const local = pair && byId.get(String(pair.localCandidateId));
  if (!pair || !local) return null;
  // A relayed candidate is "udp" after the relay's own side of it; what counts is the way to the relay.
  const relay = local.relayProtocol as string | undefined;
  return { transport: (relay || local.protocol) === "udp" ? "udp" : "tcp", relayed: Boolean(relay), carried: carried(pair) };
}

registerCommands({
  call_transport_get: async (): Promise<TransportReading | null> => {
    const room = sound?.();
    if (!room || !standing(room)) return null;
    const ways = room.engine.pcManager;
    const reports = await Promise.all([ways?.publisher.getStats(), ways?.subscriber?.getStats()]);
    const readings = reports.flatMap((report) => {
      const reading = report ? readTransport([...(report as unknown as Map<string, Entry>).values()]) : null;
      return reading ? [reading] : [];
    });
    const best = readings.sort((a, b) => b.carried - a.carried)[0];
    return best ? { transport: best.transport, relayed: best.relayed } : null;
  },
  call_transport_set: async ({ transport, now }: { transport: CallTransport; now: boolean }) => {
    if (preferred === "tcp" && transport === "udp") backToUdp = performance.now();
    preferred = transport;
    if (now) await Promise.all([...rooms].filter(standing).map((room) => move(room, transport)));
  },
});
