import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { assertSupportedNode } from "./tests/requireNode.ts";

// Older Node fails the suites in scattered, misleading places; stop before anything runs.
assertSupportedNode();

export default defineConfig({
  resolve: {
    alias: {
      // The real package would fetch Electron's binary from the internet the first time a test
      // loads it; no test runs that binary (see the file).
      electron: fileURLToPath(new URL("./tests/helpers/electronInPlainNode.ts", import.meta.url)),
    },
  },
  test: {
    include: ["tests/e2e/**/*.e2e.ts"],
    // On Windows: stops before any test if a program the suites run is not on PATH (see the file).
    globalSetup: ["./tests/requirePrograms.ts"],
    // The network guard goes first: nothing may load before it can refuse a connection.
    setupFiles: ["./tests/setupNetworkGuard.ts", "./tests/setup.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    server: {
      deps: {
        inline: ["babylon-mmd"],
      },
    },
  },
});
