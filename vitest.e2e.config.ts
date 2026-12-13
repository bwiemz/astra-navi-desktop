import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { assertSupportedNode } from "./tests/requireNode.ts";
import { assertWindowsPrograms } from "./tests/requirePrograms.ts";
import { WINDOWS_LIMIT_FLOOR_MS } from "./tests/helpers/testLimit.ts";

// Older Node fails the suites in scattered, misleading places; stop before anything runs.
assertSupportedNode();
// On Windows: stops before any test if a program the suites run is not on PATH (see the file).
assertWindowsPrograms();

// Starting a process costs several times as much on Windows as on Linux (see vitest.config.ts),
// and these tests start many. A Windows PC had no E2E test past 30 s, so Windows gets twice that
// as margin, not more: 60 s still fails a test that hangs. Linux keeps 30 s.
const timeoutMs = process.platform === "win32" ? WINDOWS_LIMIT_FLOOR_MS : 30_000;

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
    // Removes, when the run ends, each test home a file's own cleanup never removed (see the file).
    globalSetup: ["./tests/helpers/testHomeLedger.ts"],
    // The network guard goes first: nothing may load before it can refuse a connection.
    setupFiles: ["./tests/setupNetworkGuard.ts", "./tests/setup.ts"],
    environment: "node",
    fileParallelism: false,
    testTimeout: timeoutMs,
    hookTimeout: timeoutMs,
    server: {
      deps: {
        inline: ["babylon-mmd"],
      },
    },
  },
});
