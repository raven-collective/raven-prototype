import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";
import desktopPackage from "./package.json";

const repoRoot = path.resolve(__dirname, "../..");

function apiUrlFromEnv(value: string | undefined) {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

const android = process.env.TAURI_ENV_PLATFORM === "android";

/**
 * Android has no Rust file transfers, theme files or account export: the page does those with
 * the web app's code (web/src/native/androidCore.ts). Only Raven's own source is redirected.
 */
const androidPageCommands: Plugin = {
  name: "raven-android-page-commands",
  enforce: "pre",
  resolveId(source) {
    if (source === "@tauri-apps/api/core") return path.resolve(__dirname, "web/src/native/androidCore.ts");
    if (source === "@tauri-apps/api/event") return path.resolve(__dirname, "web/src/native/androidEvent.ts");
    return null;
  },
};

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, repoRoot, "");
  const apiUrl =
    apiUrlFromEnv(env.VITE_RAVEN_API_URL ?? process.env.VITE_RAVEN_API_URL) ??
    apiUrlFromEnv(env.RAVEN_API_ADDR ?? process.env.RAVEN_API_ADDR);

  if (apiUrl) {
    process.env.VITE_RAVEN_API_URL = apiUrl;
  }

  return {
    envDir: repoRoot,
    define: {
      __RAVEN_CLIENT_VERSION__: JSON.stringify(desktopPackage.version),
      __RAVEN_WEB__: "false",
      __RAVEN_ANDROID__: JSON.stringify(android),
    },
    plugins: [react(), ...(android ? [androidPageCommands] : [])],
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "./src"),
      },
    },
    server: {
      port: 1420,
      strictPort: true,
      host: "127.0.0.1",
      watch: {
        ignored: ["**/src-tauri/**"],
      },
    },
    clearScreen: false,
  };
});
