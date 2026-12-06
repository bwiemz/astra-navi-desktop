import { homedir } from "node:os";
import { describe, it } from "vitest";
import { reportLeftBehind } from "./report.ts";

// Not part of the suite: tests/testHomeRemoval.test.ts runs this file. Every test in it is
// skipped, as a file of tests for another system is: Vitest then runs none of its hooks, so the
// setup's cleanup never runs, while the setup module has already made the file's home.

reportLeftBehind({ file: "skippedFile", home: homedir() });

describe.skip("tests for another system", () => {
  it("is never run here", () => {});
});
