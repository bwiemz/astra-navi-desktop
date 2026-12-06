import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { reportLeftBehind } from "./report.ts";

// Not part of the suite: tests/testHomeRemoval.test.ts runs this file. Its test leaves, in the
// data folder the setup gives each file, a folder that cannot be removed: on Windows that is a
// file still open (her database, held by a daemon still exiting); on POSIX a folder with no
// write permission keeps what is in it the same way. Windows has no such permission, and root
// ignores it, so there the test does not run.
const canHold = process.platform !== "win32" && process.getuid?.() !== 0;

it.skipIf(!canHold)("leaves a folder in its data folder that cannot be removed", () => {
  const dataDir = process.env["ASTRA_NAVI_DATA_DIR"] ?? "";
  expect(dataDir).not.toBe("");
  const held = join(dataDir, "held");
  mkdirSync(held);
  writeFileSync(join(held, "her.db"), "still open");
  chmodSync(held, 0o500);
  reportLeftBehind({ file: "heldInDataFolder", home: homedir(), held });
});
