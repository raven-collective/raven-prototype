// Files of a message going up and down, in the page. The browser version of
// src-tauri/src/transfers: the same pieces, checked by the same hashes, so a file sent from
// a phone continues where it stopped and is the file that was sent.
//
// The Android app uses this too: its Rust side has no transfer engine.

import { RAVEN_CLIENT_VERSION } from "@/lib/api";
import type { PickedFile, Transfer, TransferAccount } from "@/lib/files/transfers";
import { emit, headerJson, registerCommands } from "./bus";
import { inCall } from "@/lib/inCall";
import { pickFiles, saveBlob, store } from "./store";

const PARALLEL_CHUNKS = 3;
/** Kept for a reload as well as in memory. Larger files would fill a phone's storage. */
const KEEP_LIMIT = 64 * 1024 * 1024;
const HASH_HEADER = "X-Chunk-SHA256";
const TELL_MS = 250;
/** How long to leave a hand-over alone once the day's limit is reached. */
const LIMIT_MS = 60_000;
/** With nothing moving for this long, the card says what is being waited for. */
const QUIET_MS = 3000;

const fail = (code: string, message: string) => ({ code, message });
type Failure = ReturnType<typeof fail>;

/** A chunk's SHA-256 by its place, kept to work out what the whole file adds up to. */
type Hashes = (string | null)[];

interface Job {
  view: Transfer;
  hashes?: Hashes;
  chunkSize: number;
  file: Blob | null;
  parts: (Blob | null)[];
  abort: AbortController | null;
  /** A hand-over being received whose pieces are all kept in this browser, so a reload loses none. */
  kept?: boolean;
  /** Received, and the same as what was sent. */
  checked?: boolean;
  /** The server has been told that it was received. */
  heard?: boolean;
}

let account: TransferAccount | null = null;
let token = "";
const jobs = new Map<string, Job>();
const picked = new Map<string, File>();
let told: number | undefined;
const pending = new Set<string>();

function tell(job: Job, now = false) {
  pending.add(job.view.id);
  const send = () => {
    window.clearTimeout(told);
    told = undefined;
    const changed = [...pending].flatMap((id) => (jobs.has(id) ? [{ ...jobs.get(id)!.view }] : []));
    pending.clear();
    if (changed.length) void emit("transfers:changed", changed);
  };
  if (now) send();
  else told ??= window.setTimeout(send, TELL_MS);
}

const hex = (buffer: ArrayBuffer) => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
export const sha256 = async (bytes: ArrayBuffer) => hex(await crypto.subtle.digest("SHA-256", bytes));

/** What to call a file for the person, without a path or a name their device would refuse. */
export const plainName = (name: string) => name.replace(/[\\/\u0000-\u001f]/g, "_").slice(0, 200) || "file";

function request(path: string, init: RequestInit = {}) {
  if (!account) throw fail("not-connected", "Sign in to send and download files.");
  return fetch(`${account.server}${path}`, { ...init, headers: { "X-Session-ID": token, "X-Raven-Client-Version": RAVEN_CLIENT_VERSION, ...(init.headers as Record<string, string>) }, cache: "no-store" });
}

async function refusal(response: Response): Promise<Failure> {
  const message = ((await response.json().catch(() => null)) as { error?: string } | null)?.error ?? "The server refused this file.";
  const code = response.status === 404 ? "gone" : response.status === 409 ? "stopped" : response.status === 413 ? "quota" : response.status === 507 ? "disk-full" : response.status === 401 || response.status === 403 ? "not-allowed" : "network";
  return fail(code, message);
}
const passing = (status: number) => status === 408 || status === 429 || status >= 500;

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
  const stop = () => { window.clearTimeout(timer); reject(signal.reason); };
  const timer = window.setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
  signal.addEventListener("abort", stop, { once: true });
});

/** Repeats one request until it is answered. A lost network only makes it wait. */
async function persistently(job: Job, signal: AbortSignal, path: string, init?: () => RequestInit): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted();
    try {
      const response = await request(path, { ...init?.(), signal });
      if (response.ok) {
        if (job.view.waitingFor === "network") {
          Object.assign(job.view, { state: "running", waitingFor: null });
          tell(job);
        }
        return response;
      }
      if (!passing(response.status)) throw await refusal(response);
      await wait(Math.max(1000 * 2 ** Math.min(attempt, 5), Number(response.headers.get("Retry-After") ?? 0) * 1000), signal);
    } catch (error) {
      if (signal.aborted || !(error instanceof TypeError)) throw error;
      Object.assign(job.view, { state: "waiting", waitingFor: "network", bytesPerSecond: 0 });
      tell(job);
      await wait(1000 * 2 ** Math.min(attempt, 5), signal);
    }
  }
}

const base = ({ view }: Job) => `/v1/chat/conversations/${encodeURIComponent(view.conversationId)}/attachments/${encodeURIComponent(view.attachmentId)}/file`;

function speed(job: Job) {
  let from = Date.now();
  let bytes = 0;
  return (added: number) => {
    bytes += added;
    job.view.doneBytes = Math.min(job.view.size, job.view.doneBytes + added);
    const seconds = (Date.now() - from) / 1000;
    if (seconds >= 1) {
      const now = bytes / seconds;
      job.view.bytesPerSecond = job.view.bytesPerSecond ? job.view.bytesPerSecond * 0.6 + now * 0.4 : now;
      from = Date.now();
      bytes = 0;
    }
    tell(job);
  };
}

/** Runs `work` over the numbers still to do, a few at a time. */
async function inParallel(numbers: number[], work: (index: number) => Promise<void>) {
  const queue = [...numbers];
  await Promise.all(Array.from({ length: Math.min(PARALLEL_CHUNKS, queue.length) }, async () => {
    for (let next = queue.shift(); next !== undefined; next = queue.shift()) await work(next);
  }));
}

// ---- files handed over ----------------------------------------------------------------
// Not stored on the server, so there is nothing to send ahead. One long poll names every
// file on offer and is told which chunks are wanted now.

interface Wait { wanted: { id: string; chunks: number[]; digest: boolean }[]; ended: { id: string; state: string }[]; limited: boolean }

const offered = () => [...jobs.values()].filter((job) => job.view.handOver && job.view.kind === "upload" && job.view.state !== "complete" && job.view.state !== "failed" && job.view.state !== "paused");
let serving: AbortController | null = null;
/** Ends the poll that names the files on offer, so that the next one names the right ones. */
let reask: AbortController | null = null;
const held = new Map<string, () => void>();

/** Only one page of this browser may bring a file: another may have lost it. False when one already does. */
function hold(id: string): Promise<boolean> {
  if (!navigator.locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    void navigator.locks.request(`raven.hand-over.${id}`, { ifAvailable: true }, (lock) => {
      resolve(lock !== null);
      return lock ? new Promise<void>((release) => held.set(id, release)) : undefined;
    });
  });
}

function endOffer(job: Job, received: boolean) {
  const { id } = job.view;
  held.get(id)?.();
  held.delete(id);
  void store.remove("transfers", id).catch(() => undefined);
  job.file = null;
  if (received) {
    Object.assign(job.view, { state: "complete", doneBytes: job.view.size, bytesPerSecond: 0, waitingFor: null });
    tell(job, true);
  } else {
    jobs.delete(id);
    void emit("transfers:removed", { id });
  }
}

/** This page can't read the file any more, so nobody should wait for it. */
function failOffer(job: Job, failure: Failure) {
  const path = `${base(job)}/stop`;
  held.get(job.view.id)?.();
  held.delete(job.view.id);
  void store.remove("transfers", job.view.id).catch(() => undefined);
  Object.assign(job.view, { state: "failed", error: failure, bytesPerSecond: 0, waitingFor: null });
  tell(job, true);
  void request(path, { method: "POST" }).catch(() => undefined);
}

async function serve(signal: AbortSignal): Promise<boolean> {
  const sending = new Map<string, Set<number>>();
  const hashing = new Set<string>();
  const queue: { job: Job; index: number }[] = [];
  const meters = new Map<string, ReturnType<typeof speed>>();
  let lanes = 0;
  let failures = 0;

  const read = async (job: Job, index: number) => {
    const body = await job.file!.slice(index * job.chunkSize, (index + 1) * job.chunkSize).arrayBuffer().catch(() => { throw fail("missing", "The file can’t be read any more. Send it again."); });
    const hash = await sha256(body);
    (job.hashes ??= [])[index] = hash;
    return { body, hash };
  };
  const bring = async (job: Job, index: number) => {
    const fresh = !job.hashes?.[index];
    const { body, hash } = await read(job, index);
    Object.assign(job.view, { state: "running", waitingFor: null });
    await persistently(job, signal, `${base(job)}/chunks/${index}`, () => ({ method: "PUT", body, headers: { [HASH_HEADER]: hash, "Content-Type": "application/octet-stream" } }));
    let moved = meters.get(job.view.id);
    if (!moved) meters.set(job.view.id, (moved = speed(job)));
    moved(fresh ? body.byteLength : 0);
  };
  const went = (job: Job) => (error: unknown) => {
    if (signal.aborted || !jobs.has(job.view.id)) return;
    const { code, message } = (error ?? {}) as Partial<Failure>;
    if (code === "missing" || code === "changed") failOffer(job, fail(code, message ?? ""));
    else if (code === "gone" || code === "stopped") endOffer(job, false);
  };
  const pump = () => {
    // Calls come first: one piece at a time while in one.
    while (lanes < (inCall() ? 1 : PARALLEL_CHUNKS) && queue.length) {
      const { job, index } = queue.shift()!;
      lanes += 1;
      void bring(job, index).catch(went(job)).finally(() => {
        lanes -= 1;
        sending.get(job.view.id)?.delete(index);
        pump();
        window.setTimeout(() => {
          if (!signal.aborted && job.view.state === "running" && !sending.get(job.view.id)?.size) waitFor(job, "receiver");
        }, QUIET_MS);
      });
    }
  };
  const sumUp = async (job: Job) => {
    hashing.add(job.view.id);
    try {
      const count = Math.ceil(job.view.size / job.chunkSize);
      const all: string[] = [];
      for (let index = 0; index < count; index += 1) all.push(job.hashes?.[index] ?? (await read(job, index)).hash);
      const body = JSON.stringify({ sha256: await digestOf(all) });
      await persistently(job, signal, `${base(job)}/digest`, () => ({ method: "POST", body, headers: { "Content-Type": "application/json" } }));
    } catch (error) {
      went(job)(error);
    } finally {
      hashing.delete(job.view.id);
    }
  };

  for (;;) {
    signal.throwIfAborted();
    const offers = offered().slice(0, 50);
    if (!offers.length) return true;
    const busy = [...sending.values()].reduce((sum, chunks) => sum + chunks.size, 0);
    const again = new AbortController();
    reask = again;
    const stop = () => again.abort();
    signal.addEventListener("abort", stop, { once: true });
    try {
      const response = await request("/v1/chat/hand-overs/wait", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ files: offers.map(({ view }) => ({ id: view.id, sending: [...(sending.get(view.id) ?? [])], hashing: hashing.has(view.id) })), room: Math.max(0, 8 - busy) }),
        signal: again.signal,
      });
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) return false;
        failures += 1;
        for (const job of offers) waitFor(job, "network");
        await wait(passing(response.status) ? 1000 * 2 ** Math.min(failures, 5) : LIMIT_MS, signal);
        continue;
      }
      failures = 0;
      const { wanted, ended, limited } = (await response.json()) as Wait;
      for (const { id, state } of ended) {
        const job = jobs.get(id);
        if (job) endOffer(job, state === "received");
      }
      for (const { id, chunks, digest } of wanted) {
        const job = jobs.get(id);
        if (!job) continue;
        const mine = sending.get(id) ?? new Set();
        sending.set(id, mine);
        for (const index of chunks) if (!mine.has(index)) { mine.add(index); queue.push({ job, index }); }
        if (digest && !hashing.has(id)) void sumUp(job);
      }
      pump();
      for (const job of offers) if (jobs.has(job.view.id) && job.view.state !== "complete" && !sending.get(job.view.id)?.size) waitFor(job, limited ? "limit" : "receiver");
      if (limited) await wait(LIMIT_MS, signal);
      // All it may bring is on its way. Ask again once some of it has gone.
      while ([...sending.values()].reduce((sum, chunks) => sum + chunks.size, 0) >= 8 && !again.signal.aborted) await wait(50, signal);
    } catch (error) {
      if (signal.aborted) throw error;
      if (again.signal.aborted) continue;
      failures += 1;
      for (const job of offers) if (!sending.get(job.view.id)?.size) waitFor(job, "network");
      await wait(1000 * 2 ** Math.min(failures, 5), signal);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }
}

/** Starts bringing the files on offer, or makes sure the ones being brought are the right ones. */
function serveOffers() {
  if (serving) {
    reask?.abort();
    return;
  }
  if (!account || !offered().length) return;
  const abort = new AbortController();
  serving = abort;
  void serve(abort.signal).catch(() => false).then((more) => {
    if (serving !== abort) return;
    serving = null;
    // One may have been offered just as the last one ended.
    if (more && offered().length) window.setTimeout(serveOffers, 1000);
  });
}

async function upload(job: Job, signal: AbortSignal) {
  const layout = (await (await persistently(job, signal, base(job))).json()) as { state: string; size: number; chunkSize: number; hashes: string[] };
  if (layout.state === "complete") return;
  if (layout.state === "stopped") throw fail("stopped", "This file was stopped.");
  if (!job.file) throw fail("missing", "Raven no longer has this file. Send it again.");
  if (job.file.size !== layout.size) throw fail("changed", "The file changed after you picked it. Send it again.");
  const missing = layout.hashes.flatMap((hash, index) => (hash ? [] : [index]));
  job.view.doneBytes = Math.min(layout.size, (layout.hashes.length - missing.length) * layout.chunkSize);
  const moved = speed(job);
  await inParallel(missing, async (index) => {
    const body = await job.file!.slice(index * layout.chunkSize, (index + 1) * layout.chunkSize).arrayBuffer().catch(() => { throw fail("missing", "The file can’t be read any more. Send it again."); });
    const hash = await sha256(body);
    await persistently(job, signal, `${base(job)}/chunks/${index}`, () => ({ method: "PUT", body, headers: { [HASH_HEADER]: hash, "Content-Type": "application/octet-stream" } }));
    moved(body.byteLength);
  });
}

// A file handed over is nowhere else, so what has arrived is kept until it is saved.

const partsOf = (id: string) => `part:${id}:`;
const receiving = ({ view }: Job) => view.handOver === true && view.kind === "download";

async function note(job: Job) {
  if (!account || !job.kept) return;
  await store.put("transfers", job.view.id, { ...account, view: { ...job.view }, chunkSize: job.chunkSize, file: null, checked: job.checked } satisfies Kept).catch(() => { job.kept = false; });
}

/** Lets go of what was kept of a file that was received, or never will be. */
async function letGo(id: string) {
  held.get(id)?.();
  held.delete(id);
  await store.remove("transfers", id).catch(() => undefined);
  await store.removeUnder("files", partsOf(id)).catch(() => undefined);
}

/** Until it is heard, the other person's Raven keeps offering the file. */
function tellReceived(job: Job) {
  if (job.heard) return;
  job.heard = true;
  void persistently(job, new AbortController().signal, `${base(job)}/received`, () => ({ method: "POST" })).catch(() => undefined);
}

/** What a file adds up to: the SHA-256 of its chunks' SHA-256s, one after the other. */
export async function digestOf(hashes: string[]): Promise<string> {
  const bytes = new Uint8Array(hashes.length * 32);
  hashes.forEach((hash, index) => { for (let at = 0; at < 32; at += 1) bytes[index * 32 + at] = parseInt(hash.slice(at * 2, at * 2 + 2), 16); });
  return sha256(bytes.buffer);
}

/** Checks a file that was handed over against what its sender says it adds up to, reading it again. */
async function checkHandOver(job: Job, signal: AbortSignal) {
  const hashes: string[] = [];
  for (const part of job.parts) hashes.push(await sha256(await part!.arrayBuffer()));
  const digest = await digestOf(hashes);
  for (;;) {
    const response = await persistently(job, signal, `${base(job)}/digest`);
    if (response.status === 204) {
      waitFor(job, "sender");
      await wait(500, signal);
      continue;
    }
    if (((await response.json()) as { sha256: string }).sha256 === digest) return;
    job.parts = [];
    job.view.doneBytes = 0;
    await store.removeUnder("files", partsOf(job.view.id)).catch(() => undefined);
    throw fail("io", "The file arrived damaged. Try again.");
  }
}

function waitFor(job: Job, waitingFor: Transfer["waitingFor"]) {
  if (job.view.state === "waiting" && job.view.waitingFor === waitingFor) return;
  Object.assign(job.view, { state: "waiting", waitingFor, bytesPerSecond: 0 });
  tell(job);
}

async function download(job: Job, signal: AbortSignal) {
  const chunks = Math.ceil(job.view.size / job.chunkSize);
  if (receiving(job) && job.kept === undefined) {
    job.kept = await hold(job.view.id);
    await note(job);
  }
  job.parts.length = chunks;
  const missing = Array.from({ length: chunks }, (_, index) => index).filter((index) => !job.parts[index]);
  const moved = speed(job);
  let asking = 0;
  let away = job.view.handOver === true;
  let movedAt = Date.now();
  const quiet = window.setInterval(() => {
    if (receiving(job) && job.view.state === "running" && Date.now() - movedAt > QUIET_MS) waitFor(job, "sender");
  }, 1000);
  const arrive = inParallel(missing, async (index) => {
    for (let damaged = 0; ;) {
      // One connection while the sender is away, and during a call.
      if (job.view.handOver) while (asking > 0 && (away || inCall())) await wait(200, signal);
      asking += 1;
      const response = await persistently(job, signal, `${base(job)}/chunks/${index}`).finally(() => { asking -= 1; });
      if (response.status === 204) {
        const why = response.headers.get("X-Hand-Over");
        // "arriving": the sender is bringing it, over a slow connection.
        away = why !== "arriving";
        if (away) waitFor(job, why === "limit" ? "limit" : "sender");
        if (job.view.handOver && away) await wait(why === "limit" ? LIMIT_MS : 500, signal);
        continue;
      }
      const body = await response.arrayBuffer().catch(() => null);
      const expected = response.headers.get(HASH_HEADER);
      const sound = body && (!expected || expected === (await sha256(body)));
      signal.throwIfAborted();
      if (sound) {
        away = false;
        Object.assign(job.view, { state: "running", waitingFor: null });
        // As a Blob, the browser may move it out of memory.
        job.parts[index] = new Blob([body]);
        // With no room for it, the page still has it.
        if (job.kept) await store.put("files", `${partsOf(job.view.id)}${index}`, job.parts[index]).catch(() => { job.kept = false; });
        moved(body.byteLength);
        movedAt = Date.now();
        return;
      }
      damaged += 1;
      if (damaged > 3) throw fail("io", "The file arrived damaged. Try again.");
    }
  });
  await arrive.finally(() => window.clearInterval(quiet));
  if (job.view.handOver && !job.checked) {
    await checkHandOver(job, signal);
    job.checked = true;
    await note(job);
  }
  job.file = new Blob(job.parts as Blob[], { type: "application/octet-stream" });
  job.parts = [];
}

async function run(job: Job) {
  if (job.view.handOver && job.view.kind === "upload") {
    Object.assign(job.view, { state: "waiting", waitingFor: "receiver", error: null, bytesPerSecond: 0 });
    tell(job, true);
    serveOffers();
    return;
  }
  if (job.abort) return;
  const abort = new AbortController();
  job.abort = abort;
  Object.assign(job.view, { state: "running", waitingFor: null, error: null, bytesPerSecond: 0 });
  tell(job, true);
  try {
    await (job.view.kind === "upload" ? upload(job, abort.signal) : download(job, abort.signal));
    Object.assign(job.view, { state: "complete", doneBytes: job.view.size, bytesPerSecond: 0, waitingFor: null });
    if (job.view.kind === "upload") {
      job.file = null;
      await store.remove("transfers", job.view.id).catch(() => undefined);
    } else {
      job.view.path = job.view.name;
      // It is safe here once it is kept. Otherwise only once it is saved.
      if (receiving(job) && job.kept) tellReceived(job);
      // A phone may only open its share sheet from a tap, so there the card offers it.
      if (!matchMedia("(pointer: coarse)").matches) await save(job);
    }
  } catch (error) {
    if (abort.signal.aborted) return;
    // The other chunks on their way would go on after this one gave up, and call it running again.
    abort.abort(new DOMException("Failed", "AbortError"));
    const known = error && typeof error === "object" && "code" in error && "message" in error ? (error as Failure) : fail("io", "That didn’t work. Try again.");
    Object.assign(job.view, { state: "failed", error: { code: String(known.code), message: known.message }, bytesPerSecond: 0, waitingFor: null });
    if (receiving(job) && (known.code === "gone" || known.code === "stopped")) await letGo(job.view.id);
  } finally {
    if (job.abort === abort) job.abort = null;
    tell(job, true);
  }
}

function pause(job: Job, state: Transfer["state"] = "paused") {
  job.abort?.abort(new DOMException("Paused", "AbortError"));
  job.abort = null;
  Object.assign(job.view, { state, bytesPerSecond: 0, waitingFor: null });
  tell(job, true);
  if (receiving(job)) void note(job);
  if (job.view.handOver && job.view.kind === "upload") serveOffers();
}

const jobOf = (id: string) => {
  const job = jobs.get(id);
  if (!job) throw fail("gone", "That file is no longer being moved.");
  return job;
};
const newView = (kind: Transfer["kind"], id: string, args: { conversationId: string; attachmentId: string; name: string; size: number; handOver?: boolean }): Transfer => ({
  id, kind, conversationId: args.conversationId, attachmentId: args.attachmentId, name: plainName(args.name), size: args.size, doneBytes: 0, bytesPerSecond: 0, state: "queued", waitingFor: null, slowed: false, error: null, path: null, ...(args.handOver ? { handOver: true } : {}),
});

interface Kept { server: string; userId: string; view: Transfer; chunkSize: number; file: Blob | null; checked?: boolean }

async function restore() {
  for (const kept of await store.all<Kept>("transfers").catch(() => [])) {
    if (!account || kept.server !== account.server || kept.userId !== account.userId || jobs.has(kept.view.id)) continue;
    const handOver = kept.view.handOver === true;
    // Another page of this browser is bringing it.
    if (handOver && !(await hold(kept.view.id))) continue;
    if (!account) return;
    const job: Job = { view: { ...kept.view, state: "queued", error: null }, chunkSize: kept.chunkSize, file: kept.file, parts: [], abort: null };
    if (receiving(job)) {
      Object.assign(job, { kept: true, checked: kept.checked });
      for (const [index, part] of await store.under<Blob>("files", partsOf(kept.view.id)).catch(() => new Map<string, Blob>())) job.parts[Number(index)] = part;
      // `reduce` skips the places still empty.
      job.view.doneBytes = job.parts.reduce((sum, part) => sum + (part?.size ?? 0), 0);
      if (kept.view.state === "paused") job.view.state = "paused";
      if (!account) return;
      jobs.set(kept.view.id, job);
      continue;
    }
    jobs.set(kept.view.id, job);
    // Too large to keep: it went when its page closed.
    if (handOver && !kept.file) failOffer(job, fail("missing", "The page with this file was closed, so it is no longer handed over. Send it again."));
  }
  for (const job of jobs.values()) if (job.view.state === "queued") void run(job);
}

async function pick(file: File): Promise<PickedFile> {
  const path = `web:${crypto.randomUUID()}/${plainName(file.name)}`;
  picked.set(path, file);
  if (file.size <= KEEP_LIMIT) await store.put("files", path, file).catch(() => undefined);
  return describe(path, file);
}
const describe = (path: string, file: File): PickedFile => ({ path, name: plainName(file.name), size: file.size, modifiedMs: file.lastModified, contentType: file.type || "application/octet-stream" });
const pickedFile = async (path: string) => picked.get(path) ?? (await store.get<File>("files", path).catch(() => undefined)) ?? null;
async function forget(path: string) {
  picked.delete(path);
  await store.remove("files", path).catch(() => undefined);
}

/** Hands files the browser gave the page (dropped, pasted, shared) to the composer. */
export const adoptFiles = (files: File[]) => Promise.all(files.map(pick));
export { pickedFile };

async function openSaved(id: string) {
  const job = jobOf(id);
  if (!job.file) throw fail("missing", "The file is no longer here. Download it again.");
  await save(job);
}

/** Saves a file that has arrived. One that was handed over is then no longer kept here. */
async function save(job: Job) {
  if (!(await saveBlob(job.file!, job.view.name)) || !receiving(job)) return;
  tellReceived(job);
  await letGo(job.view.id);
}

const settings = { folder: "Your browser’s downloads", askEachTime: false };

registerCommands({
  transfer_connect: async ({ account: next, token: session }: { account: TransferAccount; token: string }) => {
    account = { ...next, server: next.server.replace(/\/+$/, "") };
    token = session;
    await restore();
    return [...jobs.values()].map(({ view }) => ({ ...view }));
  },
  transfer_disconnect: async ({ account: old, forget: forgetAll }: { account: TransferAccount; forget: boolean }) => {
    serving?.abort(new DOMException("Signed out", "AbortError"));
    serving = null;
    for (const release of held.values()) release();
    held.clear();
    for (const job of jobs.values()) job.abort?.abort(new DOMException("Signed out", "AbortError"));
    jobs.clear();
    account = null;
    token = "";
    if (!forgetAll) return;
    for (const kept of await store.all<Kept>("transfers").catch(() => [])) if (kept.userId === old.userId) await letGo(kept.view.id);
  },
  transfer_list: () => [...jobs.values()].map(({ view }) => ({ ...view })),
  transfer_upload: async ({ conversationId, attachmentId, name, file, chunkSize, handOver }: { conversationId: string; attachmentId: string; name: string; file: PickedFile; chunkSize: number; handOver?: boolean }) => {
    const running = jobs.get(attachmentId);
    if (running) return { ...running.view };
    const bytes = await pickedFile(file.path);
    if (!bytes) throw fail("missing", "Raven no longer has this file. Pick it again.");
    const job: Job = { view: newView("upload", attachmentId, { conversationId, attachmentId, name, size: file.size, handOver }), chunkSize, file: bytes, parts: [], abort: null };
    jobs.set(attachmentId, job);
    if (handOver) await hold(attachmentId);
    // One that is handed over is noted even when it is too large to keep, so that the offer can be taken back.
    if (account && (handOver || bytes.size <= KEEP_LIMIT)) await store.put("transfers", attachmentId, { ...account, view: job.view, chunkSize, file: bytes.size <= KEEP_LIMIT ? bytes : null } satisfies Kept).catch(() => undefined);
    await forget(file.path);
    void run(job);
    return { ...job.view };
  },
  transfer_download: ({ conversationId, attachmentId, name, size, chunkSize, handOver }: { conversationId: string; attachmentId: string; name: string; size: number; chunkSize: number; handOver?: boolean }) => {
    const id = `d:${attachmentId}`;
    const job: Job = jobs.get(id) ?? { view: newView("download", id, { conversationId, attachmentId, name, size, handOver }), chunkSize, file: null, parts: [], abort: null };
    jobs.set(id, job);
    if (job.file) return openSaved(id).then(() => ({ ...job.view }));
    void run(job);
    return { ...job.view };
  },
  transfer_pause: ({ id }: { id: string }) => {
    const job = jobOf(id);
    pause(job);
    return { ...job.view };
  },
  transfer_resume: ({ id }: { id: string }) => {
    const job = jobOf(id);
    void run(job);
    return { ...job.view };
  },
  transfer_cancel: async ({ id }: { id: string }) => {
    const job = jobs.get(id);
    if (!job) return;
    const unfinished = job.view.kind === "upload" && job.view.state !== "complete";
    job.abort?.abort(new DOMException("Cancelled", "AbortError"));
    jobs.delete(id);
    held.get(id)?.();
    held.delete(id);
    if (job.view.handOver && job.view.kind === "upload") serveOffers();
    await letGo(id);
    void emit("transfers:removed", { id });
    if (unfinished && account) await request(`${base(job)}/stop`, { method: "POST" }).catch(() => undefined);
  },
  transfer_show: ({ id }: { id: string }) => openSaved(id),
  transfer_open: ({ id }: { id: string }) => openSaved(id),
  transfer_can_open: () => true,
  transfer_pick_files: async () => adoptFiles(await pickFiles({ multiple: true })),
  transfer_inspect_paths: async ({ paths }: { paths: string[] }) => {
    const found: PickedFile[] = [];
    for (const path of paths) {
      const file = await pickedFile(path);
      if (file) found.push(describe(path, file));
    }
    return found;
  },
  transfer_clipboard_files: () => [],
  transfer_stage: (bytes: Uint8Array<ArrayBuffer>, options) => {
    const { name } = headerJson(options, "X-Raven-File");
    return pick(new File([bytes], typeof name === "string" ? name : "file"));
  },
  transfer_discard: ({ path }: { path: string }) => forget(path),
  transfer_settings_get: () => ({ ...settings }),
  transfer_settings_set: () => ({ ...settings }),
  transfer_pick_folder: () => null,
  account_export_download: async ({ account: whose, token: session }: { account: TransferAccount; token: string }) => {
    const response = await fetch(`${whose.server.replace(/\/+$/, "")}/v1/account/export`, { headers: { "X-Session-ID": session, "X-Raven-Client-Version": RAVEN_CLIENT_VERSION } }).catch(() => { throw fail("network", "The server could not be reached. Try again."); });
    if (!response.ok || !response.body) throw await refusal(response);
    const parts: BlobPart[] = [];
    let receivedBytes = 0;
    const reader = response.body.getReader();
    for (let piece = await reader.read(); !piece.done; piece = await reader.read()) {
      parts.push(piece.value as Uint8Array<ArrayBuffer>);
      receivedBytes += piece.value.length;
      void emit("account-export:progress", { receivedBytes });
    }
    const name = /filename="?([^";]+)"?/.exec(response.headers.get("Content-Disposition") ?? "")?.[1] ?? "raven-data.zip";
    return (await saveBlob(new Blob(parts, { type: "application/zip" }), plainName(name))) ? plainName(name) : null;
  },
});

window.addEventListener("online", () => {
  // Waiting transfers are counting down; start them again at once.
  for (const job of jobs.values()) if (job.view.waitingFor === "network" && job.abort) { pause(job, "queued"); void run(job); }
});
