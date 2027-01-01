import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { api, RAVEN_CLIENT_VERSION, subscribeUpdateRequired } from "@/lib/api";
import { isWeb } from "@/lib/platform";
import { compareVersions, type AvailableUpdate, type PastRelease, type RavenUpdater, type UpdaterSnapshot } from "@/lib/updater";

/** The file the desktop app checks too (`src-tauri/src/updater.rs`). */
const MANIFEST_URL = "https://updates.rvn.bluehour.cloud/latest.json";
const FIRST_CHECK_MS = 10_000;
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

interface Manifest {
  version?: string;
  notes?: string;
  history?: PastRelease[];
  platforms?: Record<string, { url?: string } | undefined>;
}

/** The Android app this manifest offers, when it is newer than the one running. */
export function androidUpdate(manifest: Manifest, currentVersion: string): AvailableUpdate | null {
  const url = manifest.platforms?.["android-aarch64"]?.url;
  if (!manifest.version || !url?.startsWith("https://") || compareVersions(manifest.version, currentVersion) <= 0) return null;
  return { version: manifest.version, notes: manifest.notes ?? "", history: manifest.history, downloadUrl: url };
}

/**
 * The shared views' updater on a phone. Android installs an app only from a file the person
 * opens, and only over one signed with the same key, so Raven says that a version is out and
 * hands its file to the phone's browser. The web app updates by itself; there, and here, the
 * server can still refuse an old client.
 */
export function usePhoneUpdater(): RavenUpdater {
  const [updateRequired, setUpdateRequired] = useState(() => api.getUpdateRequired());
  const [state, setState] = useState<UpdaterSnapshot | null>(() => (isWeb ? null : { currentVersion: RAVEN_CLIENT_VERSION, phase: "idle", busy: false, busyReason: "" }));
  const [error, setError] = useState("");
  useEffect(() => subscribeUpdateRequired(setUpdateRequired), []);

  const check = useCallback(async (asked: boolean) => {
    if (isWeb) return;
    setError("");
    if (asked) setState((current) => current && { ...current, phase: "checking" });
    try {
      const response = await fetch(MANIFEST_URL, { cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(20_000) });
      if (!response.ok) throw new Error(String(response.status));
      const available = androidUpdate(await response.json() as Manifest, RAVEN_CLIENT_VERSION);
      setState((current) => current && { ...current, available, phase: available ? "available" : "idle", lastCheckedAtMs: Date.now() });
    } catch {
      // A check nobody asked for fails quietly and runs again later.
      setState((current) => current && { ...current, phase: current.available ? "available" : "idle" });
      if (asked) setError("Raven couldn’t check for updates. Check your connection and try again.");
    }
  }, []);

  useEffect(() => {
    if (isWeb) return;
    const first = window.setTimeout(() => void check(false), FIRST_CHECK_MS);
    const again = window.setInterval(() => void check(false), CHECK_EVERY_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(again);
    };
  }, [check]);

  const url = state?.available?.downloadUrl;
  const checkNow = useCallback(() => check(true), [check]);
  const download = useCallback(async () => {
    if (!url) return;
    setError("");
    await invoke("plugin:opener|open_url", { url }).catch(() => setError("Your phone has no browser to download it with."));
  }, [url]);
  const checkCompatibility = useCallback(async () => {
    await api.checkCompatibility();
  }, []);

  return useMemo(
    () => ({ state, loading: false, error, updateRequired, checkNow, download, install: nothing, setBusy: nothing, checkCompatibility }),
    [state, error, updateRequired, checkNow, download, checkCompatibility],
  );
}

const nothing = async () => undefined;
