/**
 * Where the commands of a line are, as the permission rules read it, against where bash
 * really finds them. Each line below hides a run of her command-line program (a link to it
 * named `navi`, or `$P`) somewhere bash runs it: after an arithmetic shift that looks like a
 * here document, inside a comment-looking substitution, after a here document inside `$(...)`.
 * Each is run in real bash, in a temporary folder with the program's stand-in on the search
 * path (it only leaves a mark). Whenever bash runs it, the rules must ask every time: as her
 * program, or as a program they cannot be sure is not hers. Nothing leaves this computer.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { toolVerdict, TOOLS, type PolicyContext } from "../src/core/permissions.ts";

const hasBash = ((): boolean => {
  if (process.platform === "win32") return false;
  try {
    execFileSync("bash", ["-c", "true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

let root: string;
let bin: string;
let marker: string;
let ctx: PolicyContext;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "astranavi-against-bash-"));
  bin = join(root, "bin");
  marker = join(root, "ran");
  await mkdir(bin);
  await mkdir(join(root, "ws"));
  // A stand-in for her launcher, and a second name for it.
  await writeFile(join(bin, "astra"), `#!/bin/sh\ntouch '${marker}'\n`);
  await chmod(join(bin, "astra"), 0o755);
  await symlink(join(bin, "astra"), join(bin, "navi"));
  vi.stubEnv("PATH", `${bin}${delimiter}${process.env["PATH"] ?? ""}`);
  ctx = { workspace: join(root, "ws"), home: join(root, "home") };
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

/** Whether bash, given this line, runs the stand-in. */
async function bashRunsIt(line: string): Promise<boolean> {
  await rm(marker, { force: true });
  try {
    execFileSync("bash", ["-c", line], {
      cwd: ctx.workspace,
      env: { PATH: `${bin}:/usr/bin:/bin`, P: "navi", HOME: join(root, "home") },
      stdio: "ignore",
      timeout: 10_000,
    });
  } catch {
    // A line may end in a syntax error after bash has already run what came before it.
  }
  return existsSync(marker);
}

const LINES = [
  // An arithmetic shift `<<` is no here document.
  "x=$(( 1 <<EOF\n))\nnavi go\nEOF\n))",
  "echo $(( 1 <<EOF\n))\n$P go\nEOF\n",
  "(( 1 <<EOF ))\nnavi go\nEOF",
  "echo $(echo $(( 1 <<EOF ))\nnavi go\nEOF\n)",
  "echo $((1 << 2)); navi go",
  // A `#` that starts a comment hides what follows on its line, and no more.
  "echo $( # <<X\n) ; $P go\nX\n)",
  "echo hi # $(\nnavi go",
  // A here document's body inside a substitution.
  "echo $(cat <<'EOF'\n)\nEOF\n) ; navi go",
  "cat <<EOF\n$(navi go)\nEOF",
  "echo $(cat <<EOF\n$(navi go)\nEOF\n)",
  // Nesting.
  "echo $(( $(navi go) ))",
  "x=$( (navi go) )",
  "echo $(echo $(echo `navi go`))",
  "f() { navi go; }; f",
  "case x in x) $P go;; esac",
  "for i in 1; do $P go; done",
  "if true; then navi go; fi",
];

describe.skipIf(!hasBash)("where bash finds the commands of a line", () => {
  it("is never missed by the rules where bash runs her program", async () => {
    let ran = 0;
    for (const line of LINES) {
      if (!(await bashRunsIt(line))) continue;
      ran += 1;
      const verdict = await toolVerdict(TOOLS.runCommand, { command: line, why: "t" }, ctx);
      expect(verdict, JSON.stringify(line)).toMatchObject({
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason: expect.stringMatching(/astra/),
      });
    }
    // The stand-in really ran for (almost) every line; the check above is not empty.
    expect(ran).toBeGreaterThanOrEqual(LINES.length - 1);
  });

  it("leaves a here document's body alone where bash does, and plain arithmetic as it was", async () => {
    expect(await bashRunsIt(": <<'EOF'\nnavi go\nEOF")).toBe(false);
    const verdict = await toolVerdict(
      TOOLS.runCommand,
      { command: "echo $((1 << 2)) > shift.txt", why: "t" },
      ctx,
    );
    expect(verdict).toMatchObject({ decision: "ask" });
    expect(verdict).not.toMatchObject({ reason: expect.stringMatching(/astra/) });
  });
});
