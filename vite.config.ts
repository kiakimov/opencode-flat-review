import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"
import { gui } from "@opencode/plugin/gui/vite"
import { buildFileIcons } from "./build/file-icons.ts"

const moduleID = "virtual:flat-review-file-icons"
export default defineConfig({
  // The same bundle runs in Electron main: the entity decoder must not require a browser document at import time.
  resolve: {
    alias: {
      "decode-named-character-reference": fileURLToPath(new URL("./index.js", import.meta.resolve("decode-named-character-reference"))),
    },
  },
  plugins: [
    gui(),
    {
      name: "flat-review-file-icons",
      resolveId: (id) => id === moduleID ? `\0${moduleID}` : undefined,
      load: (id) => id === `\0${moduleID}` ? `export default ${JSON.stringify(buildFileIcons())}` : undefined,
    },
  ],
})
