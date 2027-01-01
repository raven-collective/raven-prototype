// Files of a message going up and down, in the page. The browser version of
// src-tauri/src/transfers: the same pieces, checked by the same hashes, so a file sent from
// a phone continues where it stopped and is the file that was sent.
//
// The Android app uses this too: its Rust side has no transfer engine.

import { RAVEN_CLIENT_VERSION } from "@/lib/api";
import type { PickedFile, Transfer, TransferAccount } from "@/lib/files/transfers";
import { emit, headerJson, registerCommands } from "./bus";
import { pickFiles, saveBlob, store } from "./store";

const PARALLEL_CHUNKS = 3;
/** Kept for a reload as well as in memory. Larger files would fill a phone's storage. */
const KEEP_LIMIT = 64 * 1024 * 1024;
const HASH_HEADER = "X-Chunk-SHA256";
const TELL_MS = 250;

const fail = (code: string, message: string) => ({ code, message });
type Failure = ReturnType<typeof fail>;

interface Job {
  view: Transfer;
  chunkSize: number;
  file: Blob | null;
  parts: (Blob | null)[];
  abort: AbortController | null;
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
  const timer = window.setTimeout(resolve, ms);
  signal.addEventListener("abort", () => { window.clearTimeout(timer); reject(signal.reason); }, { once: true });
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

async function download(job: Job, signal: AbortSignal) {
  const chunks = Math.ceil(job.view.size / job.chunkSize);
  job.parts.length = chunks;
  const missing = Array.from({ length: chunks }, (_, index) => index).filter((index) => !job.parts[index]);
  const moved = speed(job);
  await inParallel(missing, async (index) => {
    for (let damaged = 0; ;) {
      const response = await persistently(job, signal, `${base(job)}/chunks/${index}`);
      if (response.status === 204) {
        Object.assign(job.view, { state: "waiting", waitingFor: "sender", bytesPerSecond: 0 });
        tell(job);
        continue;
      }
      const body = await response.arrayBuffer().catch(() => null);
      const expected = response.headers.get(HASH_HEADER);
      const sound = body && (!expected || expected === (await sha256(body)));
      signal.throwIfAborted();
      if (sound) {
        Object.assign(job.view, { state: "running", waitingFor: null });
        // As a Blob, the browser may move it out of memory.
        job.parts[index] = new Blob([body]);
        moved(body.byteLength);
        return;
      }
      damaged += 1;
      if (damaged > 3) throw fail("io", "The file arrived damaged. Try again.");
    }
  });
  job.file = new Blob(job.parts as Blob[], { type: "application/octet-stream" });
  job.parts = [];
}

async function run(job: Job) {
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
      // A phone may only open its share sheet from a tap, so there the card offers it.
      if (!matchMedia("(pointer: coarse)").matches) await saveBlob(job.file!, job.view.name);
    }
  } catch (error) {
    if (abort.signal.aborted) return;
    // The other chunks on their way would go on after this one gave up, and call it running again.
    abort.abort(new DOMException("Failed", "AbortError"));
    const known = error && typeof error === "object" && "code" in error && "message" in error ? (error as Failure) : fail("io", "That didn’t work. Try again.");
    Object.assign(job.view, { state: "failed", error: { code: String(known.code), message: known.message }, bytesPerSecond: 0, waitingFor: null });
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
}

const jobOf = (id: string) => {
  const job = jobs.get(id);
  if (!job) throw fail("gone", "That file is no longer being moved.");
  return job;
};
const newView = (kind: Transfer["kind"], id: string, args: { conversationId: string; attachmentId: string; name: string; size: number }): Transfer => ({
  id, kind, conversationId: args.conversationId, attachmentId: args.attachmentId, name: plainName(args.name), size: args.size, doneBytes: 0, bytesPerSecond: 0, state: "queued", waitingFor: null, slowed: false, error: null, path: null,
});

interface Kept { server: string; userId: string; view: Transfer; chunkSize: number; file: Blob }

async function restore() {
  for (const kept of await store.all<Kept>("transfers").catch(() => [])) {
    if (!account || kept.server !== account.server || kept.userId !== account.userId || jobs.has(kept.view.id)) continue;
    jobs.set(kept.view.id, { view: { ...kept.view, state: "queued", error: null }, chunkSize: kept.chunkSize, file: kept.file, parts: [], abort: null });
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
  await saveBlob(job.file, job.view.name);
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
    for (const job of jobs.values()) job.abort?.abort(new DOMException("Signed out", "AbortError"));
    jobs.clear();
    account = null;
    token = "";
    if (!forgetAll) return;
    for (const kept of await store.all<Kept>("transfers").catch(() => [])) if (kept.userId === old.userId) await store.remove("transfers", kept.view.id);
  },
  transfer_list: () => [...jobs.values()].map(({ view }) => ({ ...view })),
  transfer_upload: async ({ conversationId, attachmentId, name, file, chunkSize }: { conversationId: string; attachmentId: string; name: string; file: PickedFile; chunkSize: number }) => {
    const running = jobs.get(attachmentId);
    if (running) return { ...running.view };
    const bytes = await pickedFile(file.path);
    if (!bytes) throw fail("missing", "Raven no longer has this file. Pick it again.");
    const job: Job = { view: newView("upload", attachmentId, { conversationId, attachmentId, name, size: file.size }), chunkSize, file: bytes, parts: [], abort: null };
    jobs.set(attachmentId, job);
    if (account && bytes.size <= KEEP_LIMIT) await store.put("transfers", attachmentId, { ...account, view: job.view, chunkSize, file: bytes } satisfies Kept).catch(() => undefined);
    await forget(file.path);
    void run(job);
    return { ...job.view };
  },
  transfer_download: ({ conversationId, attachmentId, name, size, chunkSize }: { conversationId: string; attachmentId: string; name: string; size: number; chunkSize: number }) => {
    const id = `d:${attachmentId}`;
    const job: Job = jobs.get(id) ?? { view: newView("download", id, { conversationId, attachmentId, name, size }), chunkSize, file: null, parts: [], abort: null };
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
    await store.remove("transfers", id).catch(() => undefined);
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
