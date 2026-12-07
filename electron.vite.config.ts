import { resolve } from "node:path";
import { defineConfig } from "electron-vite";

export default defineConfig({
  main: {
    build: {
      outDir: "out",
      emptyOutDir: false,
      rollupOptions: {
        input: {
          "main/index": resolve(import.meta.dirname, "src/main/index.ts"),
          "cli/index": resolve(import.meta.dirname, "src/cli/index.ts"),
        },
        external: ["sharp", "onnxruntime-node"],
      },
    },
  },
  preload: {
    build: {
      rollupOptions: {
        input: {
          index: resolve(import.meta.dirname, "src/preload/index.ts"),
          settings: resolve(import.meta.dirname, "src/preload/settings.ts"),
          workbench: resolve(import.meta.dirname, "src/preload/workbench.ts"),
          subtitles: resolve(import.meta.dirname, "src/preload/subtitles.ts"),
        },
        // A sandboxed preload script has to be CommonJS.
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    root: resolve(import.meta.dirname, "src/renderer"),
    build: {
      target: "esnext",
      rollupOptions: {
        input: {
          index: resolve(import.meta.dirname, "src/renderer/index.html"),
          settings: resolve(import.meta.dirname, "src/renderer/settings.html"),
          workbench: resolve(import.meta.dirname, "src/renderer/workbench.html"),
          subtitles: resolve(import.meta.dirname, "src/renderer/subtitles.html"),
        },
      },
    },
  },
});
