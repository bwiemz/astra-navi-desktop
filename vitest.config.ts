import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { assertSupportedNode } from "./tests/requireNode.ts";
import { assertWindowsPrograms } from "./tests/requirePrograms.ts";
import { WINDOWS_LIMIT_FLOOR_MS } from "./tests/helpers/testLimit.ts";

// Older Node fails the suites in scattered, misleading places; stop before anything runs.
assertSupportedNode();
// On Windows: stops before any test if a program the suites run is not on PATH (see the file).
assertWindowsPrograms();

// Starting a process (the CLI, a daemon, PowerShell, cmd.exe) costs several times as much on
// Windows as on Linux: on a Windows PC about 20 tests that start the CLI or a daemon ran past the
// 5 s default in three runs in a row, tests that take 0.4 to 4 s here. Windows gets 60 s, which
// still fails a test that hangs; Linux keeps Vitest's defaults (5 s a test, 10 s a hook). A
// test's own limit replaces this, so one below 60 s goes through `testLimit` (see that file).
const WINDOWS_TIMEOUTS = {
  testTimeout: WINDOWS_LIMIT_FLOOR_MS,
  hookTimeout: WINDOWS_LIMIT_FLOOR_MS,
};

export default defineConfig({
  resolve: {
    alias: {
      // The real package would fetch Electron's binary from the internet the first time a test
      // loads it; no test runs that binary (see the file).
      electron: fileURLToPath(new URL("./tests/helpers/electronInPlainNode.ts", import.meta.url)),
    },
  },
  test: {
    // Removes, when the run ends, each test home a file's own cleanup never removed (see the file).
    globalSetup: ["./tests/helpers/testHomeLedger.ts"],
    // The network guard goes first: nothing may load before it can refuse a connection.
    setupFiles: ["./tests/setupNetworkGuard.ts", "./tests/setup.ts"],
    ...(process.platform === "win32" ? WINDOWS_TIMEOUTS : {}),
    server: {
      deps: {
        inline: ["babylon-mmd"],
      },
    },
  },
});
