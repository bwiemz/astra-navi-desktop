import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Run only by tests/testHomeRemoval.test.ts, as a Vitest of its own with the real setup files,
// to show what is left of a test file's home when the file ends. Its files are not matched by
// the real configs.
export default defineConfig({
  test: {
    root: fileURLToPath(new URL("../../..", import.meta.url)),
    include: ["tests/fixtures/testHome/*.fixture.ts"],
    globalSetup: ["./tests/helpers/testHomeLedger.ts"],
    setupFiles: ["./tests/setupNetworkGuard.ts", "./tests/setup.ts"],
  },
});
