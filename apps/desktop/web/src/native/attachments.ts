// Photos for a message, prepared in the page: turned upright, resized, stripped of where
// and when they were taken, with a small preview and a blurred placeholder. The browser
// version of src-tauri/src/attachments; the limits are the server's.

import { rgbaToThumbHash } from "thumbhash";
import type { PreparedAttachment } from "@/lib/chat/types";
import { headerJson, registerCommands } from "./bus";
import { saveBlob, store } from "./store";
import { pickedFile } from "./transfers";

const INPUT_LIMIT = 50 * 1024 * 1024;
const FULL_LIMIT = 10 * 1024 * 1024;
const PREVIEW_LIMIT = 512 * 1024;
const FULL_SIDE = 2560;
const PREVIEW_SIDE = 960;
const KEEP_AS_IS = 500 * 1024;

const MESSAGES = {
  unsupported: "Raven can send JPEG, PNG, GIF and WebP images.",
  tooLarge: "That image is too large to send.",
  damaged: "That image is damaged and can’t be opened.",
  io: "The image could not be kept on this device.",
} as const;
const fail = (code: keyof typeof MESSAGES) => ({ code, message: MESSAGES[code] });

type Format = "image/jpeg" | "image/png" | "image/gif" | "image/webp";
const ascii = (bytes: Uint8Array, start: number, length: number) => String.fromCharCode(...bytes.subarray(start, start + length));

export function sniffImage(bytes: Uint8Array): Format | null {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === "PNG") return "image/png";
  if (ascii(bytes, 0, 4) === "GIF8") return "image/gif";
  if (ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return "image/webp";
  return null;
}

/** Whether a GIF or WebP moves. Redrawing one would keep only its first picture. */
export function isAnimated(bytes: Uint8Array, format: Format): boolean {
  if (format === "image/webp") return ascii(bytes, 12, 4) === "VP8X" && ((bytes[20] ?? 0) & 0x02) !== 0;
  if (format !== "image/gif") return false;
  let at = 13 + ((bytes[10]! & 0x80) !== 0 ? 3 * 2 ** ((bytes[10]! & 7) + 1) : 0);
  const skipBlocks = () => {
    while (at < bytes.length && bytes[at] !== 0) at += bytes[at]! + 1;
    at += 1;
  };
  for (let frames = 0; at < bytes.length;) {
    if (bytes[at] === 0x21) {
      at += 2;
      skipBlocks();
    } else if (bytes[at] === 0x2c) {
      frames += 1;
      if (frames > 1) return true;
      const flags = bytes[at + 9]!;
      at += 10 + ((flags & 0x80) !== 0 ? 3 * 2 ** ((flags & 7) + 1) : 0) + 1;
      skipBlocks();
    } else return false;
  }
  return false;
}

/** Whether a file carries anything beyond the picture: a place, a camera, a comment. */
function carriesMetadata(bytes: Uint8Array, format: Format): boolean {
  const head = ascii(bytes, 0, Math.min(bytes.length, 4096));
  if (format === "image/jpeg") {
    for (let at = 2; at + 4 < bytes.length && bytes[at] === 0xff;) {
      const marker = bytes[at + 1]!;
      if (marker === 0xda) return false;
      if ((marker >= 0xe1 && marker <= 0xef && marker !== 0xe2 && marker !== 0xee) || marker === 0xfe) return true;
      at += 2 + ((bytes[at + 2]! << 8) | bytes[at + 3]!);
    }
    return false;
  }
  if (format === "image/webp") return ascii(bytes, 12, 4) === "VP8X" && ((bytes[20] ?? 0) & 0x0c) !== 0;
  return /eXIf|tEXt|iTXt|zTXt|tIME/.test(head) || /eXIf|tEXt|iTXt|zTXt/.test(ascii(bytes, Math.max(0, bytes.length - 2048), Math.min(2048, bytes.length)));
}

function draw(source: CanvasImageSource, width: number, height: number, side: number) {
  const ratio = Math.min(1, side / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * ratio));
  canvas.height = Math.max(1, Math.round(height * ratio));
  const context = canvas.getContext("2d", { willReadFrequently: side <= 100 })!;
  context.imageSmoothingQuality = "high";
  context.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas;
}

const encode = (canvas: HTMLCanvasElement, type: string, quality?: number) =>
  new Promise<Blob>((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject(fail("damaged"))), type, quality));

function hasAlpha(canvas: HTMLCanvasElement) {
  const { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
  for (let at = 3; at < data.length; at += 4) if (data[at]! < 255) return true;
  return false;
}

/** Safari can't write WebP and answers with PNG instead; either keeps transparency. */
async function encodeFit(make: (side: number) => HTMLCanvasElement, side: number, alpha: boolean, qualities: number[], limit: number) {
  for (let size = side; size >= 64; size = Math.round(size * 0.75)) {
    const canvas = make(size);
    for (const quality of qualities) {
      const blob = await encode(canvas, alpha ? "image/webp" : "image/jpeg", quality);
      if (blob.size <= limit) return { blob, canvas };
      if (blob.type === "image/png") break;
    }
  }
  throw fail("tooLarge");
}

interface Stored { full: Blob; preview: Blob }

async function prepare(bytes: Uint8Array<ArrayBuffer>, name: string, mode: "standard" | "full"): Promise<PreparedAttachment> {
  if (bytes.length > INPUT_LIMIT) throw fail("tooLarge");
  const format = sniffImage(bytes);
  // iPhone photos: the picker gives JPEG, but a file or a paste can still be HEIC, which Safari opens.
  const original = new Blob([bytes], { type: format ?? "image/heic" });
  const animated = format !== null && isAnimated(bytes, format);
  if (animated && bytes.length > FULL_LIMIT) throw fail("tooLarge");
  let picture: ImageBitmap;
  try {
    picture = await createImageBitmap(original, { imageOrientation: "from-image" });
  } catch {
    throw fail(format ? "damaged" : "unsupported");
  }
  try {
    const { width, height } = picture;
    if (width > 16384 || height > 16384 || width * height > 100_000_000) throw fail("tooLarge");
    const small = draw(picture, width, height, 100);
    const placeholder = btoa(String.fromCharCode(...rgbaToThumbHash(small.width, small.height, small.getContext("2d")!.getImageData(0, 0, small.width, small.height).data)));
    const alpha = format !== "image/jpeg" && hasAlpha(small);
    const make = (side: number) => draw(picture, width, height, side);

    let full = original;
    let size = { width, height };
    const fits = mode === "full" || Math.max(width, height) <= FULL_SIDE;
    const keep = animated || (format !== null && fits && !carriesMetadata(bytes, format) && bytes.length <= (mode === "full" ? FULL_LIMIT : KEEP_AS_IS));
    if (!keep) {
      const side = mode === "full" ? Math.max(width, height) : Math.min(FULL_SIDE, Math.max(width, height));
      const made = await encodeFit(make, side, alpha, mode === "full" ? [0.95, 0.9, 0.8] : [0.85, 0.75], FULL_LIMIT);
      full = made.blob;
      size = { width: made.canvas.width, height: made.canvas.height };
    }
    const reuse = !animated && Math.max(size.width, size.height) <= PREVIEW_SIDE && full.size <= PREVIEW_LIMIT;
    const preview = reuse ? null : await encodeFit(make, PREVIEW_SIDE, alpha, [0.78, 0.6, 0.45], PREVIEW_LIMIT);
    const handle = crypto.randomUUID();
    await store.put("attachments", handle, { full, preview: preview?.blob ?? full } satisfies Stored).catch(() => { throw fail("io"); });
    const variant = (kind: string, blob: Blob, w: number, h: number) => ({ variant: kind, contentType: blob.type, size: blob.size, width: w, height: h });
    return {
      handle, kind: "image", contentType: full.type, size: full.size, name, ...size, placeholder, animated,
      variants: [variant("full", full, size.width, size.height), preview ? variant("preview", preview.blob, preview.canvas.width, preview.canvas.height) : variant("preview", full, size.width, size.height)],
    } as PreparedAttachment;
  } finally {
    picture.close();
  }
}

async function read(handle: string, variant: string): Promise<ArrayBuffer> {
  const kept = await store.get<Stored>("attachments", handle);
  const blob = kept?.[variant as keyof Stored];
  if (!blob) throw { code: "io", message: "That image is no longer on this device. Add it again." };
  return blob.arrayBuffer();
}

registerCommands({
  attachment_prepare: async (args: Uint8Array<ArrayBuffer> | { path: string; mode: string }, options) => {
    if (!(args instanceof Uint8Array)) {
      const file = await pickedFile(args.path);
      if (!file) throw fail("io");
      return prepare(new Uint8Array(await file.arrayBuffer()), file.name, args.mode === "full" ? "full" : "standard");
    }
    const { name, mode } = headerJson(options, "X-Raven-Attachment");
    return prepare(args, typeof name === "string" ? name : "image", mode === "full" ? "full" : "standard");
  },
  attachment_read: ({ handle, variant }: { handle: string; variant: string }) => read(handle, variant),
  attachment_discard: ({ handle }: { handle: string }) => store.remove("attachments", handle).then(() => undefined),
  attachment_sweep: async ({ keep }: { keep: string[] }) => {
    for (const handle of await store.keys("attachments")) if (!keep.includes(handle)) await store.remove("attachments", handle);
  },
  attachment_save: (args: Uint8Array<ArrayBuffer>, options) => {
    const { name, contentType } = headerJson(options, "X-Raven-Attachment");
    return saveBlob(new Blob([args], { type: typeof contentType === "string" ? contentType : "application/octet-stream" }), typeof name === "string" ? name : "image");
  },
});
