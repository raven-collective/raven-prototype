// `@tauri-apps/api/event` in the Android app: events of the work that runs in the page
// (androidCore.ts) come from the page, all others from Rust.

import * as tauri from "../../../node_modules/@tauri-apps/api/event.js";
import { listen as listenHere } from "./bus";

export * from "../../../node_modules/@tauri-apps/api/event.js";

export function listen<T>(event: string, handler: tauri.EventCallback<T>, options?: tauri.Options): Promise<tauri.UnlistenFn> {
  return /^(transfers|account-export):/.test(event) ? listenHere<T>(event, handler) : tauri.listen<T>(event, handler, options);
}
