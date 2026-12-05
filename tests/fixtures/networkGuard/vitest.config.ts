import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Run only by tests/networkGuard.test.ts, as a Vitest of its own, to show that a test which
// reaches off this machine is failed. Its one file is not matched by the real configs.
export default defineConfig({
  test: {
    root: fileURLToPath(new URL("../../..", import.meta.url)),
    include: ["tests/fixtures/networkGuard/*.fixture.ts"],
    setupFiles: ["./tests/setupNetworkGuard.ts"],
  },
});
