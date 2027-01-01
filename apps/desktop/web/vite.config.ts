import path from "node:path";
import autoprefixer from "autoprefixer";
import tailwindcss from "tailwindcss";
import { defineConfig, mergeConfig } from "vite";
import desktopTailwind from "../tailwind.config";
import desktopConfig from "../vite.config";

// The official server unless the build names another. Not the repo's .env, which points at
// a local API a phone can't reach.
const apiUrl = process.env.VITE_RAVEN_API_URL ?? "https://mimir.rvn.bluehour.cloud";

// Desktop's config (the `@` alias, the client version, its Tailwind theme) with the web
// entry, server and output. There is no Rust here: every Tauri module becomes
// `src/native/tauri.ts`, which answers the same commands in JavaScript.
export default defineConfig((env) =>
  mergeConfig(desktopConfig(env), {
    define: { __RAVEN_WEB__: "true", "import.meta.env.VITE_RAVEN_API_URL": JSON.stringify(apiUrl) },
    root: __dirname,
    publicDir: path.resolve(__dirname, "public"),
    // Relative paths, so the same build works in the Android app and under /app/ on the web.
    base: "./",
    resolve: {
      alias: [
        { find: /^@tauri-apps\/.*$/, replacement: path.resolve(__dirname, "src/native/tauri.ts") },
        // Frames come as a media stream, not over Raven's own local socket.
        { find: /^(?:@\/components\/media|\.|\.\.)\/VideoSurface$/, replacement: path.resolve(__dirname, "src/native/VideoSurface.tsx") },
        { find: /^(?:@\/shells\/ravenv1|\.|\.\.)\/usePictureInPicture$/, replacement: path.resolve(__dirname, "src/native/usePictureInPicture.ts") },
      ],
    },
    css: { postcss: { plugins: [tailwindcss({ ...desktopTailwind, content: [path.resolve(__dirname, "index.html"), path.resolve(__dirname, "src/**/*.tsx"), path.resolve(__dirname, "../src/**/*.{ts,tsx}")] }), autoprefixer()] } },
    build: { outDir: "dist", emptyOutDir: true },
    server: { port: 1421 },
  }),
);
