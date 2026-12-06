import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { howItEnded, type ChildEnd } from "./helpers/killedChild.ts";

/**
 * The crash tests (keyChangeCrash, sealedLogAppendCrash) kill a child at a chosen moment and
 * must see that it was killed, not that it stopped by itself. On Windows a kill shows as exit
 * code 1 with no signal, as a program's own `exit(1)` does; the child's own-exit mark tells the
 * two apart. Real children here; Windows' reading of their ends is applied by name.
 */

const HELPER = pathToFileURL(resolve(import.meta.dirname, "helpers", "killedChild.ts")).href;

function runChild(body: string): Promise<ChildEnd> {
  const source = `const { markOwnExit } = await import(${JSON.stringify(HELPER)});\nmarkOwnExit();\n${body}`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  return new Promise((done) => {
    child.on("close", (code, signal) => done({ code, signal, stdout }));
  });
}

describe("telling a killed child from one that ended by itself", () => {
  it("a child that kills itself is killed", async () => {
    const end = await runChild(`process.kill(process.pid, "SIGKILL");`);
    expect(howItEnded(end)).toBe("killed");
  });

  it.each([
    ["sets exit code 1 and finishes", `process.exitCode = 1;`],
    ["calls process.exit(1)", `process.exit(1);`],
    ["throws", `throw new Error("on purpose");`],
  ])("a child that %s ended by itself, read as Windows reads an end too", async (_what, body) => {
    const end = await runChild(body);
    expect(end.code).toBe(1);
    expect(howItEnded(end)).toMatch(/^ended by itself/);
    // Exit code 1 and no signal is what Windows reports for a kill: the mark still tells.
    expect(howItEnded({ ...end, signal: null }, "win32")).toMatch(/^ended by itself/);
  });

  it("reads each platform's report of an end without the mark", () => {
    const silent = { stdout: "" };
    expect(howItEnded({ ...silent, code: null, signal: "SIGKILL" }, "linux")).toBe("killed");
    expect(howItEnded({ ...silent, code: 1, signal: null }, "linux")).not.toBe("killed");
    expect(howItEnded({ ...silent, code: null, signal: "SIGTERM" }, "darwin")).not.toBe("killed");
    expect(howItEnded({ ...silent, code: 1, signal: null }, "win32")).toBe("killed");
    // Killed by its parent (a timeout, say): Windows reports the signal sent, not a crash point.
    expect(howItEnded({ ...silent, code: null, signal: "SIGTERM" }, "win32")).not.toBe("killed");
    expect(howItEnded({ ...silent, code: 0, signal: null }, "win32")).not.toBe("killed");
  });
});
