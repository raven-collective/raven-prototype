// `@tauri-apps/api/core` in the Android app. Android's Rust side has the audio and video
// engines but no file transfers, theme files or account export; those run here in the page,
// with the web app's code, and every other command goes to Rust as before.

import * as tauri from "../../../node_modules/@tauri-apps/api/core.js";
import { invoke as answer, headerJson, registerCommands, type CommandArgs, type CommandOptions } from "./bus";
import "./misc";
import { saveBlob, saveWith } from "./store";
import "./themes";
import { plainName } from "./transfers";

export * from "../../../node_modules/@tauri-apps/api/core.js";

/** A multiple of three, so each piece is whole base64. */
const PIECE = 384 * 1024;

const base64 = (bytes: Uint8Array) => {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
};

// A WebView can neither share nor download a file, so Rust writes it to the phone's Downloads.
saveWith(async (blob, name) => {
  const id = crypto.randomUUID();
  for (let at = 0; ; at += PIECE) {
    const last = at + PIECE >= blob.size;
    const data = base64(new Uint8Array(await blob.slice(at, at + PIECE).arrayBuffer()));
    await tauri.invoke("mobile_native_save", { id, data, name, contentType: blob.type || "application/octet-stream", last });
    if (last) return true;
  }
});

registerCommands({
  notifications_supported: () => true,
  notify_knock: ({ title, body }: { title: string; body: string }) => tauri.invoke("mobile_native_notify", { title, body }),
  notify_message: ({ title, body }: { title: string; body: string }) => tauri.invoke("mobile_native_notify", { title, body }),
  attachment_save: (bytes: Uint8Array<ArrayBuffer>, options) => {
    const { name, contentType } = headerJson(options, "X-Raven-Attachment");
    return saveBlob(new Blob([bytes], { type: typeof contentType === "string" ? contentType : "" }), plainName(typeof name === "string" ? name : "image"));
  },
});

const HERE = /^(transfer_|account_export_|notif|startup_page_ready$|diagnostics_|overlay_is_supported$|overlay_update_snapshot$|activity_running_apps$|(open|save)_theme_file$|attachment_save$)/;

export function invoke<T>(name: string, args?: tauri.InvokeArgs, options?: tauri.InvokeOptions): Promise<T> {
  return HERE.test(name) ? answer<T>(name, args as CommandArgs, options as CommandOptions | undefined) : tauri.invoke<T>(name, args, options);
}
