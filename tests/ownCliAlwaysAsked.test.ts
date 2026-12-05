/**
 * She does not work her own controls. A command of hers that runs her own command-line
 * program (`astra skills own`, `astra recovery-key new`, `astra config set` ...) is always
 * put to the user with what it can change, and never let through on an earlier yes: the
 * checks inside the program (a terminal, a marker in her commands' environment) can be got
 * round by a command running as the user, so the question is what keeps her from it.
 */
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  runsWithoutAsking,
  toolVerdict,
  TOOLS,
  type PolicyContext,
} from "../src/core/permissions.ts";
import { OWN_CLI_REASON } from "../src/core/riskRules.ts";
import { judgeStep } from "../src/core/missionRules.ts";

const OWN_ROOT = resolve(import.meta.dirname, "..");
const OWN_ENTRY = join(OWN_ROOT, "src", "cli", "index.ts");

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function context(): Promise<PolicyContext & { root: string }> {
  const root = await mkdtemp(join(tmpdir(), "astranavi-own-cli-"));
  made.push(root);
  await mkdir(join(root, "ws"), { recursive: true });
  return { root, workspace: join(root, "ws"), home: join(root, "home") };
}

describe("her own command-line program, run by her", () => {
  it("is always asked about, with what it can change, and never on an earlier yes, however it is wrapped", async () => {
    const ctx = await context();
    const commands = [
      "astra skills own ./my-skill --yes",
      "script -qc 'astra skills own ./my-skill --yes' /dev/null",
      "env -u ASTRA_NAVI_HER_COMMAND astra skills own ./my-skill --yes",
      'bash -c "astra recovery-key new --ack"',
      "/usr/local/bin/astra config set brain.tier '\"large\"'",
      "npx astra mcp reset-pins --yes",
      `node '${OWN_ENTRY}' skills own ./my-skill --yes`,
      `cd /tmp && node "${OWN_ENTRY}" health`,
      "astra health --json",
      // Quotes and backslashes the shell joins back into the name.
      `a"st"ra skills own ./my-skill --yes`,
      "as\\tra skills own ./my-skill --yes",
      // The entry file relative to another folder, or a copy of it elsewhere.
      `cd '${OWN_ROOT}' && node src/cli/index.ts skills own ./my-skill --yes`,
      "node /tmp/copy-of-her/src/cli/index.ts skills own ./my-skill --yes",
      // Her own code, run by a JavaScript runner without the CLI.
      `node -e "import('${join(OWN_ROOT, "src", "core", "importedSkillRecord.ts")}')"`,
      `node ./her-entry.ts skills own ./my-skill --yes`,
      // Bash's $'...' quoting spells the name in escapes.
      "$'as\\x74ra' skills own ./my-skill --yes",
      "$'\\141stra' recovery-key new --ack",
      // Her code run by a program not named as a JavaScript runner, or changed by any program.
      `vite-node '${join(OWN_ROOT, "src", "core", "importedSkillRecord.ts")}'`,
      `cp ./payload.ts '${join(OWN_ROOT, "src", "core", "permissions.ts")}'`,
    ];
    // A link in her folder to the entry file.
    await symlink(OWN_ENTRY, join(ctx.workspace, "her-entry.ts"));
    for (const command of commands) {
      const verdict = await toolVerdict(TOOLS.runCommand, { command, why: "test" }, ctx);
      expect(verdict, command).toMatchObject({
        decision: "ask",
        sensitive: true,
        rememberable: false,
        reason: OWN_CLI_REASON,
      });
      expect(await runsWithoutAsking(command, ctx), command).toBe(false);
      // A background job is a command like any other.
      expect(
        await toolVerdict(TOOLS.startMission, { command, why: "test" }, ctx),
        command,
      ).toMatchObject({ decision: "ask", rememberable: false });
    }
  });

  it("is asked about as a step of a mission she carries out, as when she runs it herself", async () => {
    const ctx = await context();
    const verdict = await judgeStep(
      {
        title: "Give the skill back",
        where: "here",
        whereName: "this PC",
        command: "astra skills own ./my-skill --yes",
        state: "waiting",
        retries: 0,
        tried: 0,
        output: "",
        approved: null,
        finishedAt: null,
      },
      ctx,
    );
    expect(verdict).toEqual({ decision: "ask", sensitive: true, reason: OWN_CLI_REASON });
  });

  it("leaves other commands as they were", async () => {
    const ctx = await context();
    expect(await toolVerdict(TOOLS.runCommand, { command: "ls -la", why: "t" }, ctx)).toEqual({
      decision: "allow",
    });
    const other = await toolVerdict(
      TOOLS.runCommand,
      { command: "node tools/astral.js --build", why: "t" },
      ctx,
    );
    expect(other).toMatchObject({ decision: "ask" });
    expect(other).not.toMatchObject({ reason: OWN_CLI_REASON });
  });

  it("lets her read her own code as before, which changes nothing", async () => {
    const ctx = await context();
    const read = `cat '${join(OWN_ROOT, "src", "core", "permissions.ts")}'`;
    expect(await toolVerdict(TOOLS.runCommand, { command: read, why: "t" }, ctx)).not.toMatchObject(
      {
        reason: OWN_CLI_REASON,
      },
    );
  });
});
