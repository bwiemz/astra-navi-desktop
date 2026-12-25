import { resolve } from "node:path";
import { defineConfig } from "electron-vite";
import { asciiBundle } from "./scripts/ascii-bundle.ts";

/**
 * PostCSS settings given here, so that Vite looks for no PostCSS config file. The project has
 * none, and on Windows Vite's search for one never reaches the folder it should stop at (it
 * compares `C:/…` with `C:\…`), so every build walked from its root up to the drive's, through
 * the user's profile, and would have loaded a `postcss.config.*`, a `.postcssrc` or a
 * `package.json` "postcss" field it found above the checkout. Empty settings are what an
 * unsuccessful search gives, so the output is the same.
 */
const css = { postcss: {} };

export default defineConfig({
  main: {
    css,
    plugins: [asciiBundle()],
    build: {
      outDir: "out",
      emptyOutDir: false,
      minify: true,
      sourcemap: "hidden",
      rollupOptions: {
        input: {
          // What is started is a few lines that set V8 up and then import the program.
          "main/index": resolve(import.meta.dirname, "src/entry/main/index.ts"),
          "main/program": resolve(import.meta.dirname, "src/main/index.ts"),
          "cli/index": resolve(import.meta.dirname, "src/entry/cli/index.ts"),
          "cli/program": resolve(import.meta.dirname, "src/cli/index.ts"),
          // The process that makes her voice, started by src/core/voice/kokoroProcess.ts.
          "voice/kokoroHost": resolve(import.meta.dirname, "src/core/voice/kokoroHost.ts"),
        },
        external: ["sharp", "onnxruntime-node", "typescript"],
        output: { charset: "ascii" },
      },
    },
  },
  preload: {
    css,
    plugins: [
      {
        name: "assert-self-contained-sandboxed-preloads",
        generateBundle(_options, bundle) {
          for (const [fileName, output] of Object.entries(bundle)) {
            if (output.type !== "chunk") continue;
            if (!output.isEntry) {
              this.error(
                `Sandboxed Electron preload build emitted non-entry chunk "${fileName}". ` +
                  "Sandboxed preload scripts (`sandbox: true`) cannot load relative ./chunks/*.cjs; inline shared constants or use `import type` only.",
              );
            }
            if (/\brequire\(\s*["']\.\.?\//.test(output.code)) {
              this.error(
                `Sandboxed Electron preload entry "${fileName}" contains a relative require("./..." or "../..."), which fails under sandbox: true.`,
              );
            }
          }
        },
      },
    ],
    build: {
      emptyOutDir: true,
      minify: true,
      rollupOptions: {
        input: {
          index: resolve(import.meta.dirname, "src/preload/index.ts"),
          settings: resolve(import.meta.dirname, "src/preload/settings.ts"),
          workbench: resolve(import.meta.dirname, "src/preload/workbench.ts"),
          subtitles: resolve(import.meta.dirname, "src/preload/subtitles.ts"),
          coach: resolve(import.meta.dirname, "src/preload/coach.ts"),
        },
        // Sandboxed Electron preload scripts (`sandbox: true`) MUST be single self-contained
        // CommonJS files with zero relative `require("./chunks/...")` splits.
        output: { format: "cjs", entryFileNames: "[name].cjs" },
      },
    },
  },
  renderer: {
    root: resolve(import.meta.dirname, "src/renderer"),
    css,
    build: {
      target: "esnext",
      minify: true,
      rollupOptions: {
        input: {
          index: resolve(import.meta.dirname, "src/renderer/index.html"),
          settings: resolve(import.meta.dirname, "src/renderer/settings.html"),
          workbench: resolve(import.meta.dirname, "src/renderer/workbench.html"),
          subtitles: resolve(import.meta.dirname, "src/renderer/subtitles.html"),
          coach: resolve(import.meta.dirname, "src/renderer/coach.html"),
        },
      },
    },
  },
});
