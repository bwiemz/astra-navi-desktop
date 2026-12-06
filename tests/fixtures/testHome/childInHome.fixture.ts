import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { reportLeftBehind } from "./report.ts";

// Not part of the suite: tests/testHomeRemoval.test.ts runs this file. Its test leaves what a
// test that timed out leaves: a process it started, still running, working in its home folder.
// Windows cannot remove a folder a process works in while that process runs.

it("leaves a process it started running in its home folder", async () => {
  const work = join(homedir(), "work");
  mkdirSync(work);
  writeFileSync(join(homedir(), "marker.txt"), "left by the test");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: work,
    stdio: "ignore",
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  reportLeftBehind({ file: "childInHome", home: homedir(), pid: child.pid });
  expect(child.exitCode).toBeNull();
});
