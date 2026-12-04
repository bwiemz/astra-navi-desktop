import { defineConfig } from "vitest/config";
import { assertSupportedNode } from "./tests/requireNode.ts";

// Older Node fails the suites in scattered, misleading places; stop before anything runs.
assertSupportedNode();

export default defineConfig({
  test: {
    setupFiles: ["./tests/setup.ts"],
    server: {
      deps: {
        inline: ["babylon-mmd"],
      },
    },
  },
});
