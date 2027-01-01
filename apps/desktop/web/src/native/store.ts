// Bytes kept in this browser: prepared photos, staged library files and files being sent.
// IndexedDB holds them, so a message that has not gone out yet survives a reload.

const DATABASE = "raven-web";
const STORES = ["attachments", "library", "files", "transfers"] as const;
export type StoreName = (typeof STORES)[number];

let opening: Promise<IDBDatabase> | null = null;

function open(): Promise<IDBDatabase> {
  opening ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => {
      for (const name of STORES) if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name);
    };
    request.onsuccess = () => {
      // iOS closes databases behind a page's back; the next use opens it again.
      request.result.onclose = () => { opening = null; };
      resolve(request.result);
    };
    request.onerror = () => reject(request.error ?? new Error("This browser can’t keep files for Raven."));
  }).catch((error: unknown) => {
    opening = null;
    throw error;
  });
  return opening;
}

async function run<T>(store: StoreName, mode: IDBTransactionMode, use: (objects: IDBObjectStore) => IDBRequest<T>, again = true): Promise<T> {
  const database = await open();
  let transaction: IDBTransaction;
  try {
    transaction = database.transaction(store, mode);
  } catch (error) {
    opening = null;
    if (again) return run(store, mode, use, false);
    throw error;
  }
  return new Promise<T>((resolve, reject) => {
    const request = use(transaction.objectStore(store));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onerror = transaction.onabort = () => reject(transaction.error ?? request.error ?? new Error("Storage failed."));
  });
}

const below = (prefix: string) => IDBKeyRange.bound(prefix, `${prefix}\uffff`);

export const store = {
  get: <T>(name: StoreName, key: string) => run<T | undefined>(name, "readonly", (objects) => objects.get(key) as IDBRequest<T | undefined>),
  put: (name: StoreName, key: string, value: unknown) => run(name, "readwrite", (objects) => objects.put(value, key)),
  remove: (name: StoreName, key: string) => run(name, "readwrite", (objects) => objects.delete(key)),
  /** What is kept under every key that starts with `prefix`, by the rest of the key. */
  under: async <T>(name: StoreName, prefix: string) => {
    const found = new Map<string, T>();
    for (const key of await run(name, "readonly", (objects) => objects.getAllKeys(below(prefix)))) {
      const value = await run<T | undefined>(name, "readonly", (objects) => objects.get(key) as IDBRequest<T | undefined>);
      if (value !== undefined) found.set(String(key).slice(prefix.length), value);
    }
    return found;
  },
  removeUnder: (name: StoreName, prefix: string) => run(name, "readwrite", (objects) => objects.delete(below(prefix))),
  keys: async (name: StoreName) => (await run(name, "readonly", (objects) => objects.getAllKeys())).map(String),
  all: <T>(name: StoreName) => run<T[]>(name, "readonly", (objects) => objects.getAll() as IDBRequest<T[]>),
};

let saver: ((blob: Blob, name: string) => Promise<boolean>) | null = null;
/** The Android app's own way of saving, set once at the start. */
export const saveWith = (next: typeof saver) => { saver = next; };

/** A phone's browser may only open its share sheet from a tap. The Android app saves without one. */
export const savesFromTap = () => !saver && matchMedia("(pointer: coarse)").matches;

/** Saves bytes the way this device does: the share sheet on a phone, a download elsewhere. */
export async function saveBlob(blob: Blob, name: string): Promise<boolean> {
  if (saver) return saver(blob, name);
  const touch = matchMedia("(pointer: coarse)").matches;
  if (touch && typeof navigator.canShare === "function") {
    const file = new File([blob], name, { type: blob.type || "application/octet-stream" });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file] });
        return true;
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return false;
        // The tap that asked for it is too long ago: fall through to a plain download.
      }
    }
  }
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}

/** Asks for files with the browser's own picker. Empty when it is closed without choosing. */
export function pickFiles(options: { accept?: string; multiple?: boolean } = {}): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = options.accept ?? "";
    input.multiple = options.multiple ?? false;
    input.style.display = "none";
    const finish = (files: File[]) => {
      input.remove();
      resolve(files);
    };
    input.addEventListener("change", () => finish([...(input.files ?? [])]), { once: true });
    input.addEventListener("cancel", () => finish([]), { once: true });
    document.body.append(input);
    input.click();
  });
}
