// Theme files: saved and opened as plain CSS.

import { registerCommands } from "./bus";
import { pickFiles, saveBlob } from "./store";
import { plainName } from "./transfers";

registerCommands({
  save_theme_file: async (bytes: Uint8Array<ArrayBuffer>, options) => {
    const name = plainName(decodeURIComponent(options?.headers?.["X-Raven-Theme-Name"] ?? "theme.css"));
    return (await saveBlob(new Blob([bytes], { type: "text/css" }), name)) ? name : null;
  },
  open_theme_file: async () => {
    const [file] = await pickFiles({ accept: ".css,text/css" });
    return file ? { name: file.name, text: await file.text() } : null;
  },
});
