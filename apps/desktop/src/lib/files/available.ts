import { isTauri } from "@tauri-apps/api/core";
import { isAndroid } from "@/mobileNative/platform";
import { isWeb } from "@/lib/platform";

/**
 * Whether this build can send and download files. The desktop app has a native transfer
 * engine; the web and Android apps use the one in `web/src/native/transfers.ts`.
 * Under bun test there is no window, and it counts as the desktop.
 */
export const canTransferFiles = isWeb || isAndroid || typeof window === "undefined" || isTauri();
