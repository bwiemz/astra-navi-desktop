import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { assertWindowsPrograms } from "../../requirePrograms.ts";

// Run only by tests/testGuards.test.ts, as a Vitest of its own, to show what a Windows PC with
// none of the programs on PATH is told: the check the real configs make as they load, given
// such a PC. It matches no test file; nothing is meant to get that far.
assertWindowsPrograms("win32", { Path: "C:\\Windows\\System32" }, () => false);

export default defineConfig({
  test: {
    root: fileURLToPath(new URL("../../..", import.meta.url)),
    include: ["tests/fixtures/requirePrograms/*.fixture.ts"],
  },
});
