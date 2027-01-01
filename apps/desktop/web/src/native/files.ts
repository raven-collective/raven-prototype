// GIFs and stickers on their way into the library, which the desktop app stages on disk.

import { headerJson, registerCommands } from "./bus";
import { store } from "./store";
import { pickedFile, plainName, sha256 } from "./transfers";

const LIBRARY_LIMIT = 20 * 1024 * 1024;

/** What a GIF or sticker file is, by its first bytes. TGS is gzip, so its name decides. */
export function sniffLibraryFile(bytes: Uint8Array, name: string): string | null {
  const text = (start: number, length: number) => String.fromCharCode(...bytes.subarray(start, start + length));
  if (text(0, 4) === "GIF8") return "image/gif";
  if (bytes[0] === 0x89 && text(1, 3) === "PNG") return "image/png";
  if (text(0, 4) === "RIFF" && text(8, 4) === "WEBP") return "image/webp";
  if (text(4, 4) === "ftyp") return "video/mp4";
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "video/webm";
  if (bytes[0] === 0x1f && bytes[1] === 0x8b && /\.tgs$/i.test(name)) return "application/x-tgsticker";
  return null;
}

registerCommands({
  library_stage: async (args: Uint8Array<ArrayBuffer> | { path: string }, options) => {
    const dropped = args instanceof Uint8Array ? null : await pickedFile(args.path);
    if (!(args instanceof Uint8Array) && !dropped) throw { code: "io" };
    const bytes = args instanceof Uint8Array ? args : new Uint8Array(await dropped!.arrayBuffer());
    const given = dropped?.name ?? headerJson(options, "X-Raven-Library").name;
    const name = plainName(typeof given === "string" ? given : "file");
    if (bytes.length > LIBRARY_LIMIT) throw { code: "tooLarge" };
    const contentType = sniffLibraryFile(bytes, name);
    if (!contentType) throw { code: "unsupported" };
    const handle = crypto.randomUUID();
    await store.put("library", handle, new Blob([bytes], { type: contentType }));
    return { handle, name, contentType, size: bytes.length, sha256: await sha256(bytes.slice().buffer) };
  },
  library_read: async ({ handle }: { handle: string }) => {
    const blob = await store.get<Blob>("library", handle);
    if (!blob) throw { code: "io" };
    return blob.arrayBuffer();
  },
  library_discard: ({ handle }: { handle: string }) => store.remove("library", handle).then(() => undefined),
  library_pick_pack: () => null,
  read_ravenpack: () => { throw { code: "notPack" }; },
});
