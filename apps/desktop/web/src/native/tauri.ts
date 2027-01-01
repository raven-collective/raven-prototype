// Every `@tauri-apps/*` module, in the web app. Commands and events go to the browser
// engines in this folder; a window is the page itself. A name the interface starts
// importing that is missing below fails the web build, so it is looked at before it ships.

import "./audio";
import "./video";
import "./attachments";
import "./files";
import "./misc";
import "./notify";
import "./themes";
import { emit, invoke, listen } from "./bus";
import { adoptFiles } from "./transfers";

export { emit, invoke, listen };
/** Code paths for the desktop app's own window, tray and links stay off in a browser. */
export const isTauri = (): boolean => false;

type Unlisten = () => void;
const nothing: Unlisten = () => undefined;

/** The page as a window: what it can't do resolves quietly, as the desktop's callers expect. */
class PageWindow {
  readonly label = "main";
  listen = listen;
  once = listen;
  emit = emit;
  isMinimized = async () => document.visibilityState !== "visible";
  isVisible = async () => document.visibilityState === "visible";
  isFocused = async () => document.hasFocus();
  isMaximized = async () => false;
  isFullscreen = async () => Boolean(document.fullscreenElement);
  setFocus = async () => window.focus();
  setBadgeCount = async (count?: number) => {
    if (count) await navigator.setAppBadge?.(count);
    else await navigator.clearAppBadge?.();
  };
  onFocusChanged = async (handler: (event: { payload: boolean }) => void): Promise<Unlisten> => {
    const focus = () => handler({ payload: true });
    const blur = () => handler({ payload: false });
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", blur);
    };
  };
  onResized = async (handler: () => void): Promise<Unlisten> => {
    window.addEventListener("resize", handler);
    return () => window.removeEventListener("resize", handler);
  };
  onMoved = async (): Promise<Unlisten> => nothing;
  onCloseRequested = async (): Promise<Unlisten> => nothing;
  minimize = async () => undefined;
  toggleMaximize = async () => undefined;
  startDragging = async () => undefined;
  close = async () => undefined;
  /** The unread mark on the installed app's icon. */
  setOverlayIcon = async (icon?: unknown) => {
    if (icon) await navigator.setAppBadge?.();
    else await navigator.clearAppBadge?.();
  };
}
const page = new PageWindow();
export const getCurrentWindow = () => page;
export type Window = PageWindow;
export const currentMonitor = async () => null;
export const availableMonitors = async () => [];
export class PhysicalSize { constructor(readonly width: number, readonly height: number) {} }
export class PhysicalPosition { constructor(readonly x: number, readonly y: number) {} }
export class Image { static new = async () => new Image(); }

export class WebviewWindow {
  constructor() {
    throw new Error("A browser keeps Raven in one window.");
  }
  static getByLabel = async () => null;
}
export const getAllWebviewWindows = async () => [];
export const getCurrentWebviewWindow = getCurrentWindow;

type DropPayload = { type: "enter" | "drop"; paths: string[] } | { type: "over" } | { type: "leave" };

/** Files dragged over the page, as the desktop's webview reports them. */
export const getCurrentWebview = () => ({
  label: "main",
  onDragDropEvent: async (handler: (event: { payload: DropPayload }) => void): Promise<Unlisten> => {
    const carriesFiles = (event: DragEvent) => event.dataTransfer?.types.includes("Files") ?? false;
    let inside = 0;
    const enter = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      inside += 1;
      if (inside === 1) handler({ payload: { type: "enter", paths: ["file"] } });
    };
    const leave = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      inside = Math.max(0, inside - 1);
      if (inside === 0) handler({ payload: { type: "leave" } });
    };
    const over = (event: DragEvent) => carriesFiles(event) && event.preventDefault();
    const drop = (event: DragEvent) => {
      if (!carriesFiles(event)) return;
      event.preventDefault();
      inside = 0;
      void adoptFiles([...(event.dataTransfer?.files ?? [])]).then((files) => handler({ payload: { type: "drop", paths: files.map((file) => file.path) } }));
    };
    const events = { dragenter: enter, dragleave: leave, dragover: over, drop } as const;
    for (const [name, listener] of Object.entries(events)) window.addEventListener(name as "drop", listener);
    return () => {
      for (const [name, listener] of Object.entries(events)) window.removeEventListener(name as "drop", listener);
    };
  },
});

/** The phone layout keeps its own history on the web (see mobileNative/navigation.ts). */
export const onBackButtonPress = async () => ({ unregister: async () => undefined });
