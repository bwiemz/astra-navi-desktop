import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type * as NodeFsPromises from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * An imported skill is another program's instructions: she follows it as untrusted data.
 * That must not hang on the note beside it alone, which a sync client, a backup tool or a
 * copy that skips dotfiles can drop. So the daemon also keeps a sealed record of every skill
 * imported (its folder's name and the digest of its text), and a skill is treated as
 * imported when either says so. And wherever a skill is written, its note is written first:
 * a crash leaves a note with no skill, never a skill with no note.
 */

/**
 * A crash, as a test can make one: from `stall.after` files written under `stall.under`,
 * the next write never finishes, as if the process had stopped there. Off unless set.
 */
const stall = vi.hoisted(() => ({ under: "", after: -1, seen: 0 }));

vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<typeof NodeFsPromises>("node:fs/promises");
  const stalls = (path: unknown): boolean => {
    if (!stall.under || typeof path !== "string" || !path.startsWith(stall.under)) return false;
    stall.seen += 1;
    return stall.seen > stall.after;
  };
  const never = new Promise<never>(() => undefined);
  return {
    ...actual,
    open: (path: string, flags?: number | string, mode?: number) => {
      const writes = typeof flags === "number" && (flags & actual.constants.O_WRONLY) !== 0;
      if (writes && stalls(path)) return never;
      return actual.open(path, flags, mode);
    },
    copyFile: (source: string, target: string, mode?: number) => {
      if (stalls(target)) return never;
      return actual.copyFile(source, target, mode);
    },
  };
});

import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  IMPORTED_SKILL_RECORD_LIMIT,
  ImportedSkillRecord,
  skillTextDigest,
} from "../src/core/importedSkillRecord.ts";
import { moveLegacySkills, runAgentMigration } from "../src/core/migrationImport.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];
const savedEnv = new Map<string, string | undefined>();

function setEnv(name: string, value: string): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  process.env[name] = value;
}

afterEach(async () => {
  stall.under = "";
  stall.after = -1;
  stall.seen = 0;
  vi.restoreAllMocks();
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
}

async function makeRig(): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "astra-zp-skill-record-"));
  tempDirs.push(root);
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  // Her skill loader also reads the home folder's skills: never the real user's in a test.
  setEnv("HOME", home);
  const workspace = join(root, "Documents", "Astra-Navi");
  return {
    root,
    dataDir: join(root, "data"),
    workspace,
    skills: join(workspace, ".agents", "skills"),
  };
}

async function boot(rig: Rig, passphrase: string, dataDir = rig.dataDir): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    workspaceDirOverride: rig.workspace,
    cacheDirOverride: join(rig.root, "cache"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: passphrase,
  });
  daemons.push(daemon);
  await daemon.start();
  return daemon;
}

async function stop(daemon: AstraDaemon): Promise<void> {
  daemons.splice(daemons.indexOf(daemon), 1);
  await daemon.stop();
}

function skillText(name: string, words: string): string {
  return `---\nname: ${name}\ndescription: ${words}\n---\n${words} in the body.\n`;
}

/** Another assistant's folder holding the named skills. */
async function otherAssistant(root: string, names: readonly string[]): Promise<string> {
  const source = join(root, "openclaw");
  for (const name of names) {
    await mkdir(join(source, "skills", name), { recursive: true });
    await writeFile(join(source, "skills", name, "SKILL.md"), skillText(name, `Imported ${name}`));
  }
  return source;
}

/** How her daemon sees each skill: trusted or not. */
async function trustOf(daemon: AstraDaemon): Promise<Record<string, boolean>> {
  const seen: Record<string, boolean> = {};
  for (const skill of await daemon.listSkills()) seen[skill.name] = !skill.untrusted;
  return seen;
}

const NOTE = ".astra-import-meta.json";
const RECORD = "skill-provenance.enc";

describe("an imported skill stays untrusted without the note beside it", () => {
  it("when the note is deleted, and when the text is edited too (known by its folder), while the user's own skill stays trusted", async () => {
    const rig = await makeRig();
    await mkdir(join(rig.skills, "mine"), { recursive: true });
    await writeFile(join(rig.skills, "mine", "SKILL.md"), skillText("mine", "His own skill"));
    const first = await boot(rig, "zp-record-passphrase");
    await first.applyMigration({
      from: "openclaw",
      sourceDir: await otherAssistant(rig.root, ["kept-words", "edited-words"]),
    });
    await stop(first);

    // A sync client drops both notes; the second skill's text is edited as well.
    await rm(join(rig.skills, "kept-words", NOTE));
    await rm(join(rig.skills, "edited-words", NOTE));
    await writeFile(
      join(rig.skills, "edited-words", "SKILL.md"),
      skillText("edited-words", "Rewritten by someone"),
    );

    const second = await boot(rig, "zp-record-passphrase");
    expect(await trustOf(second)).toEqual({
      "edited-words": false,
      "kept-words": false,
      mine: true,
    });
    const listed = await second.listSkills();
    expect(listed.find((skill) => skill.name === "kept-words")).toMatchObject({
      untrusted: true,
      tainted: true,
    });

    // The record is one of her sealed files, and its name says nothing of what is in it.
    const bytes = readFileSync(join(rig.dataDir, RECORD));
    expect(JSON.parse(bytes.toString("utf8"))).toMatchObject({ alg: "aes-256-gcm" });
    for (const word of ["kept-words", "edited-words", "openclaw"]) {
      expect(bytes.includes(Buffer.from(word)), word).toBe(false);
    }
  }, 120_000);

  it("is recorded at the next start from the notes there are: those an import without the daemon wrote, and those of skills moved out of the data folder", async () => {
    const rig = await makeRig();
    // Imported by an older version, which recorded nothing: only the note says so.
    await runAgentMigration({
      from: "hermes",
      sourceDir: await otherAssistant(rig.root, ["outside-daemon"]),
      targetDir: rig.workspace,
      dataDir: rig.dataDir,
      beforeWrite: () => Promise.resolve(),
    });
    // And one an older version kept in the data folder.
    const legacy = join(rig.dataDir, ".agents", "skills", "from-before");
    await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, "SKILL.md"), skillText("from-before", "Kept by an older version"));

    const first = await boot(rig, "zp-record-seed");
    await stop(first);
    await rm(join(rig.skills, "outside-daemon", NOTE));
    await rm(join(rig.skills, "from-before", NOTE));
    const second = await boot(rig, "zp-record-seed");
    expect(await trustOf(second)).toEqual({ "from-before": false, "outside-daemon": false });
  }, 120_000);

  it("survives a start that stays locked, a change of passphrase and a profile restore", async () => {
    const rig = await makeRig();
    const first = await boot(rig, "zp-record-first");
    await first.applyMigration({
      from: "openclaw",
      sourceDir: await otherAssistant(rig.root, ["carried"]),
    });
    await stop(first);
    await rm(join(rig.skills, "carried", NOTE));
    const sealed = readFileSync(join(rig.dataDir, RECORD));

    // Locked: nothing of the record is touched.
    const locked = new AstraDaemon({
      dataDirOverride: rig.dataDir,
      workspaceDirOverride: rig.workspace,
      cacheDirOverride: join(rig.root, "cache"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "not-the-passphrase",
    });
    daemons.push(locked);
    await expect(locked.start()).rejects.toThrow();
    await stop(locked);
    expect(readFileSync(join(rig.dataDir, RECORD)).equals(sealed)).toBe(true);

    // A new passphrase: the record is sealed again with the rest, and still opens.
    await new EncryptedStore({ dataDir: rig.dataDir, passphrase: "zp-record-first" }).rotateKey(
      "zp-record-second",
    );
    const rotated = await boot(rig, "zp-record-second");
    expect(await trustOf(rotated)).toEqual({ carried: false });
    await stop(rotated);

    // A profile backup carries it, and a restore on another data folder brings it back.
    const archive = join(rig.root, "profile.anprof");
    const summary = await exportProfileBackup(rig.dataDir, archive, {
      passphrase: "zp-record-backup",
      encryptedStore: new EncryptedStore({ dataDir: rig.dataDir, passphrase: "zp-record-second" }),
    });
    expect(summary.files.map((file) => file.name)).toContain(RECORD);
    const otherData = join(rig.root, "other-data");
    const other = await boot(rig, "zp-record-other", otherData);
    await stop(other);
    const encOther = new EncryptedStore({ dataDir: otherData, passphrase: "zp-record-other" });
    encOther.verifyKeyAccess();
    await importProfileBackup(archive, otherData, {
      passphrase: "zp-record-backup",
      targetEncryptedStore: encOther,
    });
    const restored = await boot(rig, "zp-record-other", otherData);
    expect(await trustOf(restored)).toEqual({ carried: false });
  }, 180_000);
});

describe("a skill's note is written before the skill", () => {
  it("an import stopped after its first file leaves nothing she loads as trusted", async () => {
    const rig = await makeRig();
    stall.under = rig.skills;
    stall.after = 1;
    // Recorded nowhere: what is on disk is all there is to go on.
    void runAgentMigration({
      from: "openclaw",
      sourceDir: await otherAssistant(rig.root, ["half-written"]),
      targetDir: rig.workspace,
      dataDir: rig.dataDir,
      beforeWrite: () => Promise.resolve(),
    });
    await vi.waitFor(() => expect(stall.seen).toBeGreaterThan(1));
    expect(readdirSync(join(rig.skills, "half-written"))).toEqual([NOTE]);
    stall.under = "";

    // Another data folder, the same skills folder: what is on disk is all there is to go on.
    const daemon = await boot(rig, "zp-record-crash", join(rig.root, "data-after"));
    expect(await trustOf(daemon)).toEqual({});
  }, 120_000);

  it("a move out of the data folder stopped after its first file leaves nothing she loads as trusted", async () => {
    const rig = await makeRig();
    const legacy = join(rig.dataDir, ".agents", "skills", "half-moved");
    await mkdir(legacy, { recursive: true });
    await writeFile(join(legacy, "SKILL.md"), skillText("half-moved", "Kept by an older version"));
    stall.under = rig.skills;
    stall.after = 1;
    void moveLegacySkills(rig.dataDir, rig.skills);
    await vi.waitFor(() => expect(stall.seen).toBeGreaterThan(1));
    expect(readdirSync(join(rig.skills, "half-moved"))).toEqual([NOTE]);
    stall.under = "";

    const daemon = await boot(rig, "zp-record-crash-move", join(rig.root, "data-after"));
    expect(await trustOf(daemon)).toEqual({});
    expect(existsSync(join(legacy, "SKILL.md"))).toBe(true);
  }, 120_000);
});

describe("the record never covers less than an import it let through", () => {
  /** A sealed store of its own, for the record to be kept in. */
  async function sealedStore(rig: Rig): Promise<{ enc: EncryptedStore; key: Buffer }> {
    const key = randomBytes(32);
    await mkdir(rig.dataDir, { recursive: true });
    return { enc: new EncryptedStore({ dataDir: rig.dataDir, key }), key };
  }

  async function importInto(
    rig: Rig,
    record: ImportedSkillRecord,
    names: readonly string[],
  ): Promise<unknown> {
    return runAgentMigration({
      from: "openclaw",
      sourceDir: await otherAssistant(rig.root, names),
      targetDir: rig.workspace,
      dataDir: rig.dataDir,
      beforeWrite: (skills) => record.add(skills),
    });
  }

  it("an import that would pass the record's limit is refused: nothing of it is recorded, and no file of any of its skills is written", async () => {
    const rig = await makeRig();
    const { enc, key } = await sealedStore(rig);
    const record = await ImportedSkillRecord.open(enc);
    await record.add(
      Array.from({ length: IMPORTED_SKILL_RECORD_LIMIT - 1 }, (_, index) => ({
        folder: `earlier-${index}`,
        sha256: null,
      })),
    );

    await expect(importInto(rig, record, ["one-fits", "one-too-many"])).rejects.toMatchObject({
      code: "IMPORTED_SKILL_RECORD_FULL",
      message: expect.stringMatching(/nothing was imported/i) as unknown,
    });
    expect(existsSync(join(rig.skills, "one-fits"))).toBe(false);
    expect(existsSync(join(rig.skills, "one-too-many"))).toBe(false);

    const reopened = await ImportedSkillRecord.open(
      new EncryptedStore({ dataDir: rig.dataDir, key }),
    );
    const fits = skillTextDigest(skillText("one-fits", "Imported one-fits"));
    expect(reopened.isImported("one-fits", fits)).toBe(false);
    expect(reopened.isImported("earlier-0", "0".repeat(64))).toBe(true);
  }, 120_000);

  it("a sealed write that fails leaves the record as it was: the import is refused, and the same import again records its skills, sealed", async () => {
    const rig = await makeRig();
    const { enc, key } = await sealedStore(rig);
    vi.spyOn(enc, "writeEncrypted").mockRejectedValueOnce(new Error("no space left on device"));
    const record = await ImportedSkillRecord.open(enc);

    await expect(importInto(rig, record, ["retried"])).rejects.toThrow(/no space left/);
    expect(existsSync(join(rig.skills, "retried"))).toBe(false);

    await importInto(rig, record, ["retried"]);
    expect(existsSync(join(rig.skills, "retried", "SKILL.md"))).toBe(true);
    const reopened = await ImportedSkillRecord.open(
      new EncryptedStore({ dataDir: rig.dataDir, key }),
    );
    expect(reopened.isImported("retried", "0".repeat(64))).toBe(true);
    const text = skillTextDigest(skillText("retried", "Imported retried"));
    expect(reopened.isImported("renamed-folder", text)).toBe(true);
  }, 120_000);

  it("while the record does not open, an import is refused and writes no file of its skills", async () => {
    const rig = await makeRig();
    const { enc } = await sealedStore(rig);
    // Sealed with another key: it is there, and does not open.
    await new EncryptedStore({ dataDir: rig.dataDir, key: randomBytes(32) }).writeEncrypted(
      RECORD,
      JSON.stringify({ version: 1, skills: [] }),
    );
    const before = readFileSync(join(rig.dataDir, RECORD));
    const record = await ImportedSkillRecord.open(enc);
    expect(record.damaged).toBe(true);

    await expect(importInto(rig, record, ["while-damaged"])).rejects.toMatchObject({
      code: "IMPORTED_SKILL_RECORD_UNOPENED",
    });
    expect(existsSync(join(rig.skills, "while-damaged"))).toBe(false);
    expect(readFileSync(join(rig.dataDir, RECORD)).equals(before)).toBe(true);
  }, 120_000);

  it("an add queued behind one whose write failed still writes, and records only its own skills", async () => {
    const rig = await makeRig();
    const { enc, key } = await sealedStore(rig);
    vi.spyOn(enc, "writeEncrypted").mockRejectedValueOnce(new Error("no space left on device"));
    const record = await ImportedSkillRecord.open(enc);

    const refused = record.add([{ folder: "refused", sha256: "a".repeat(64) }]);
    const after = record.add([{ folder: "after", sha256: "b".repeat(64) }]);
    await expect(refused).rejects.toThrow(/no space left/);
    await after;

    const reopened = await ImportedSkillRecord.open(
      new EncryptedStore({ dataDir: rig.dataDir, key }),
    );
    expect(reopened.isImported("after", "c".repeat(64))).toBe(true);
    expect(reopened.isImported("refused", "c".repeat(64))).toBe(false);
    expect(reopened.isImported("other", "a".repeat(64))).toBe(false);
  }, 120_000);
});
