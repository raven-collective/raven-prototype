// The rest of what the interface asks its computer for, where a browser has an answer.

import { registerCommands } from "./bus";

const ONCE_KEY = "raven.web.errors";

/** Recent interface errors stay in this browser, as ui-errors.log does on the desktop. */
function logError(entry: unknown) {
  console.error("[raven]", entry);
  try {
    const kept = JSON.parse(sessionStorage.getItem(ONCE_KEY) ?? "[]") as unknown[];
    sessionStorage.setItem(ONCE_KEY, JSON.stringify([...kept.slice(-49), { at: new Date().toISOString(), entry }]));
  } catch {
    // Nowhere to keep it; the console has it.
  }
}

registerCommands({
  diagnostics_log_ui_error: logError,
  startup_page_ready: () => undefined,
  window_show_main: () => window.focus(),
  overlay_is_supported: () => false,
  overlay_update_snapshot: () => undefined,
  activity_running_apps: () => [],
});
