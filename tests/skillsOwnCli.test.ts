import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  ImportedSkillRecord,
  skillTextDigest,
  type ImportedSkillEntry,
} from "../src/core/importedSkillRecord.ts";
import { runCommand } from "../src/core/shell.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * `astra skills own <folder> --yes` gives a skill recorded as imported back to the user: it
 * loads as theirs from her next start. Only in a terminal (input and output), only with
 * --yes, never while an import note is beside it, and not in a command of hers as she runs it
 * (guards against running it by accident or from a script: a command of hers that would start
 * it is asked about first, which is what stops her). It takes that folder's entry and the
 * digest of its text out of the record, and nothing else.
 */

const RECORD = "skill-provenance.enc";
const NOTE = ".astra-import-meta.json";
const PASSPHRASE = "skills-own-cli-pass";
const CLI_PATH = resolve(import.meta.dirname, "..", "src", "cli", "index.ts");

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];
const savedEnv = new Map<string, string | undefined>();

function setEnv(name: string, value: string): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  process.env[name] = value;
}

afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()?.stop();
  for (const [name, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
  savedEnv.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

interface Rig {
  root: string;
  dataDir: string;
  workspace: string;
  skills: string;
  /** How many daemons the CLI made: none when it refused before touching her data. */
  daemonsMade: number;
}

async function makeRig(): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "astra-skills-own-"));
  tempDirs.push(root);
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  setEnv("HOME", home);
  const workspace = join(root, "Documents", "Astra-Navi");
  const dataDir = join(root, "data");
  setEnv("ASTRA_NAVI_DATA_DIR", dataDir);
  setEnv("ASTRA_NAVI_WORKSPACE", workspace);
  // A CLI started as a separate process opens her data with this, never with a keyring.
  setEnv("ASTRA_NAVI_PASSPHRASE", PASSPHRASE);
  return {
    root,
    dataDir,
    workspace,
    skills: join(workspace, ".agents", "skills"),
    daemonsMade: 0,
  };
}

function newDaemon(rig: Rig): AstraDaemon {
  const daemon = new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    cacheDirOverride: join(rig.root, "cache"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: PASSPHRASE,
  });
  daemons.push(daemon);
  return daemon;
}

async function boot(rig: Rig): Promise<AstraDaemon> {
  const daemon = newDaemon(rig);
  await daemon.start();
  return daemon;
}

async function stop(daemon: AstraDaemon): Promise<void> {
  daemons.splice(daemons.indexOf(daemon), 1);
  await daemon.stop();
}

/** Imports skills `texts` (folder name to text) from another assistant, through her daemon. */
async function importSkills(
  rig: Rig,
  texts: Record<string, string>,
  { keepNotes = [] as readonly string[] } = {},
): Promise<void> {
  const source = join(rig.root, "openclaw");
  for (const [name, text] of Object.entries(texts)) {
    await mkdir(join(source, "skills", name), { recursive: true });
    await writeFile(join(source, "skills", name, "SKILL.md"), text);
  }
  const daemon = await boot(rig);
  await daemon.applyMigration({ from: "openclaw", sourceDir: source });
  await stop(daemon);
  for (const name of Object.keys(texts)) {
    if (!keepNotes.includes(name)) await rm(join(rig.skills, name, NOTE));
  }
}

function skillText(name: string): string {
  return `---\nname: ${name}\ndescription: Imported ${name}\n---\nImported ${name} in the body.\n`;
}

async function trustAtNextStart(rig: Rig): Promise<Record<string, boolean>> {
  const daemon = await boot(rig);
  const seen: Record<string, boolean> = {};
  for (const skill of await daemon.listSkills()) seen[skill.name] = !skill.untrusted;
  await stop(daemon);
  return seen;
}

async function recordEntries(rig: Rig): Promise<ImportedSkillEntry[]> {
  const enc = new EncryptedStore({ dataDir: rig.dataDir, passphrase: PASSPHRASE });
  const parsed = JSON.parse((await enc.readEncrypted(RECORD)).toString("utf8")) as {
    skills: ImportedSkillEntry[];
  };
  return parsed.skills;
}

function terminalIn(isTTY: boolean): NodeJS.ReadableStream {
  return Object.assign(new PassThrough(), { isTTY });
}

async function own(
  rig: Rig,
  args: readonly string[],
  terminal: { stdin: boolean; stdout: boolean } = { stdin: true, stdout: true },
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(["skills", "own", ...args], {
    stdin: terminalIn(terminal.stdin),
    stdout: {
      isTTY: terminal.stdout,
      write: (chunk) => {
        stdout += chunk;
      },
    },
    stderr: {
      isTTY: terminal.stdout,
      write: (chunk) => {
        stderr += chunk;
      },
    },
    createDaemon: () => {
      rig.daemonsMade += 1;
      return newDaemon(rig);
    },
  });
  return { code, stdout, stderr };
}

describe("astra skills own <folder> --yes", () => {
  it("is refused, touching nothing, unless its input and its output are both a terminal", async () => {
    const rig = await makeRig();
    await importSkills(rig, { "not-from-a-pipe": skillText("not-from-a-pipe") });
    const before = await readFile(join(rig.dataDir, RECORD));

    for (const terminal of [
      { stdin: false, stdout: true },
      { stdin: true, stdout: false },
      { stdin: false, stdout: false },
    ]) {
      const run = await own(rig, ["not-from-a-pipe", "--yes"], terminal);
      expect(run.code).toBe(1);
      expect(run.stderr).toMatch(/runs only in a terminal you type in/);
      expect(run.stderr).toMatch(/Nothing was changed/);
    }
    expect(rig.daemonsMade).toBe(0);
    expect((await readFile(join(rig.dataDir, RECORD))).equals(before)).toBe(true);
    expect(await trustAtNextStart(rig)).toEqual({ "not-from-a-pipe": false });
  }, 120_000);

  it("is refused without --yes, saying what it would do", async () => {
    const rig = await makeRig();
    await importSkills(rig, { "asked-first": skillText("asked-first") });
    const before = await readFile(join(rig.dataDir, RECORD));

    const run = await own(rig, ["asked-first"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/load as yours from her next start/);
    expect(run.stderr).toMatch(/run it again with --yes/);
    expect(rig.daemonsMade).toBe(0);
    expect((await readFile(join(rig.dataDir, RECORD))).equals(before)).toBe(true);
    expect(await trustAtNextStart(rig)).toEqual({ "asked-first": false });
  }, 120_000);

  it("is refused while an import note is beside the skill", async () => {
    const rig = await makeRig();
    await importSkills(rig, { "still-noted": skillText("still-noted") }, {
      keepNotes: ["still-noted"],
    });
    const before = await readFile(join(rig.dataDir, RECORD));

    const run = await own(rig, ["still-noted", "--yes"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/remove the note first if you are sure/);
    expect(run.stderr).toMatch(/Nothing was changed/);
    expect((await readFile(join(rig.dataDir, RECORD))).equals(before)).toBe(true);
    expect(await trustAtNextStart(rig)).toEqual({ "still-noted": false });
  }, 120_000);

  it("in a terminal, with --yes and no note: the skill loads as the user's at her next start, every other entry kept", async () => {
    const rig = await makeRig();
    // "twin" has the very same text (named by its folder): its entry stays, without the digest
    // that would go on taking the user's skill for an imported one.
    const sharedText = "---\ndescription: The same text in two folders\n---\nThe same body.\n";
    await importSkills(rig, {
      "made-mine": sharedText,
      twin: sharedText,
      "still-theirs": skillText("still-theirs"),
    });
    const before = await recordEntries(rig);
    expect(before.map((entry) => entry.folder).sort()).toEqual([
      "made-mine",
      "still-theirs",
      "twin",
    ]);
    expect(await trustAtNextStart(rig)).toEqual({
      "made-mine": false,
      twin: false,
      "still-theirs": false,
    });

    const run = await own(rig, ["made-mine", "--yes"]);
    expect(run.stderr).not.toMatch(/Nothing was changed/);
    expect(run.code).toBe(0);
    expect(run.stdout).toMatch(/"made-mine" is no longer recorded as imported/);

    const digest = skillTextDigest(sharedText);
    expect(before.filter((entry) => entry.sha256 === digest)).toHaveLength(2);
    expect(await recordEntries(rig)).toEqual(
      before
        .filter((entry) => entry.folder !== "made-mine")
        .map((entry) => (entry.sha256 === digest ? { ...entry, sha256: null } : entry)),
    );
    expect(await trustAtNextStart(rig)).toEqual({
      "made-mine": true,
      twin: false,
      "still-theirs": false,
    });

    // Asked again, there is nothing left to change.
    const again = await own(rig, ["made-mine", "--yes"]);
    expect(again.code).toBe(0);
    expect(again.stdout).toMatch(/was not recorded as imported\. Nothing was changed/);
  }, 180_000);

  it("is refused, saying so, when the record does not open; the record can be added to after", async () => {
    const rig = await makeRig();
    await importSkills(rig, { "record-unopened": skillText("record-unopened") });
    // Sealed with her key, but not a record: it opens, and does not read as one.
    const enc = new EncryptedStore({ dataDir: rig.dataDir, passphrase: PASSPHRASE });
    await enc.writeEncrypted(RECORD, "not a record");
    const before = await readFile(join(rig.dataDir, RECORD));

    const run = await own(rig, ["record-unopened", "--yes"]);
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(/record of imported skills does not open.*Nothing was changed/);
    expect((await readFile(join(rig.dataDir, RECORD))).equals(before)).toBe(true);

    // The same record object goes on: a refused disown leaves nothing behind it in the way.
    const record = await ImportedSkillRecord.open(enc);
    await expect(record.disown("record-unopened", [])).rejects.toThrow(/does not open/);
    await expect(record.add([{ folder: "after", sha256: null }])).rejects.toThrow(
      /does not open/,
    );
    await enc.writeEncrypted(RECORD, JSON.stringify({ version: 1, skills: [] }));
    const fresh = await ImportedSkillRecord.open(enc);
    await expect(fresh.disown("nowhere", [])).resolves.toBe(0);
    await fresh.add([{ folder: "after", sha256: null }]);
    expect((await recordEntries(rig)).map((entry) => entry.folder)).toEqual(["after"]);
  }, 120_000);

  it("is not undone by a daemon that was running meanwhile and then records another import", async () => {
    const rig = await makeRig();
    await importSkills(rig, { "owned-while-running": skillText("owned-while-running") });
    const running = await boot(rig);

    const run = await own(rig, ["owned-while-running", "--yes"]);
    expect(run.code).toBe(0);
    // The daemon that was running knew the skill as imported, and records a new import now.
    const source = join(rig.root, "hermes");
    await mkdir(join(source, "skills", "later-import"), { recursive: true });
    await writeFile(join(source, "skills", "later-import", "SKILL.md"), skillText("later-import"));
    await running.applyMigration({ from: "openclaw", sourceDir: source });
    await stop(running);

    expect((await recordEntries(rig)).map((entry) => entry.folder).sort()).toEqual([
      "later-import",
    ]);
    expect(await trustAtNextStart(rig)).toEqual({
      "owned-while-running": true,
      "later-import": false,
    });
  }, 180_000);

  it("is refused in her own run_command as she runs it, and wrapped in a terminal of its own", async () => {
    const rig = await makeRig();
    await importSkills(rig, { "not-hers-to-give": skillText("not-hers-to-give") });
    const before = await readFile(join(rig.dataDir, RECORD));
    const command = `"${process.execPath}" "${CLI_PATH}" skills own not-hers-to-give --yes`;

    const plain = await runCommand(command, { cwd: rig.root, timeoutMs: 60_000 });
    expect(plain.exitCode).toBe(1);
    expect(plain.output).toMatch(/runs only in a terminal you type in/);

    if (process.platform === "linux" && existsSync("/usr/bin/script")) {
      // `script` gives the command a terminal of its own: what is refused then is her command.
      const wrapped = await runCommand(`script -qec '${command}' /dev/null`, {
        cwd: rig.root,
        timeoutMs: 60_000,
      });
      expect(wrapped.output).toMatch(/does not run in a command she started/);
      expect(wrapped.output).not.toMatch(/runs only in a terminal/);
    }

    expect((await readFile(join(rig.dataDir, RECORD))).equals(before)).toBe(true);
    expect(await trustAtNextStart(rig)).toEqual({ "not-hers-to-give": false });
  }, 180_000);
});
