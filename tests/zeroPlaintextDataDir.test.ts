import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  dropOldClockTimes,
  EncryptedStore,
  KEY_SLOTS_FILE,
  KEY_UPGRADE_LOCK_FILE,
  RECOVERY_ENVELOPE_FILE,
  SELF_CHECKED_SEALED_FILES,
} from "../src/core/encryptedStore.ts";
import { quarantineLockedDataDir } from "../src/core/keyRecovery.ts";
import {
  exportProfileBackup,
  inspectProfileBackup,
  keptAcrossRestore,
  PROFILE_STATE_FILES,
} from "../src/core/profileBackup.ts";
import { ensureLocalCopyKey, SNAPSHOT_KEY_FILE } from "../src/core/snapshotVault.ts";
import { WorkflowRecorder, type WorkflowSpec } from "../src/core/workflowRecorder.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import { benchmarkFirstLaunchHardware, type HardwareProfile } from "../src/core/hardwareTuner.ts";
import { hardwareProfileFile, userCacheDir } from "../src/core/transientDirs.ts";
import {
  allNeedles,
  auditHerDb,
  CANARY,
  CANARY_TIME,
  clockTimesIn,
  exerciseDaemon,
  findCanaries,
  listFiles,
  makeRig,
  newDaemon,
  type Needle,
  notAnEnvelope,
  PROBE,
  rpc,
  textNeedles,
} from "./helpers/zpDataDir.ts";

/**
 * The whole claim, "nothing readable under the data folder": a real `AstraDaemon` on a
 * temporary data folder is used as broadly as it can be without a model or the network,
 * and afterwards every file under the data folder has to be a sealed envelope (the real
 * format, whatever the file is called) or be on the short list below, where each entry
 * says why it may be readable and is checked for what it holds. her.db is on that list:
 * its tables are audited column by column, and its bytes (with `-wal` and `-shm`) searched
 * for every canary, the clock times and the kinds among them.
 */

interface Allowed {
  match: RegExp;
  /** Why a file that is not a sealed envelope may be here. */
  reason: string;
  /** A socket, which holds no bytes on disk: anything else under this name is refused. */
  socket?: true;
  /** What the file must still not hold, beyond the canaries: returns each thing found. */
  check(bytes: Buffer, rel: string): string[];
}

/** JSON whose every key is one of `keys` and which holds no clock time. */
function onlyTheseKeys(keys: readonly string[]): Allowed["check"] {
  return (bytes) => {
    const problems: string[] = [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString("utf8"));
    } catch {
      return ["is not JSON"];
    }
    const walk = (value: unknown, path: string): void => {
      if (Array.isArray(value)) value.forEach((item, i) => walk(item, `${path}[${i}]`));
      else if (typeof value === "object" && value !== null) {
        for (const [key, inner] of Object.entries(value)) {
          if (!keys.includes(key)) problems.push(`unexpected field ${path}.${key}`);
          walk(inner, `${path}.${key}`);
        }
      }
    };
    walk(parsed, "");
    for (const time of clockTimesIn(bytes)) problems.push(`holds a clock time (${time})`);
    return problems;
  };
}

/**
 * Where "Start fresh" moves data that would not unlock: a folder with a random name. What
 * is moved there keeps its name, so each entry below also covers its copy in such a folder.
 */
const ASIDE = String.raw`(?:quarantined-locked\/q-[0-9a-f]{16}\/)?`;

const ALLOWED_READABLE: readonly Allowed[] = [
  {
    match: new RegExp(String.raw`^${ASIDE}her\.db(?:-wal|-shm)?$`),
    reason:
      "The SQLite database and its side files: a database cannot be one envelope and still be " +
      "queried. Every column is audited below (sealed, a keyed digest, blinded tokens, a row " +
      "id or counter, or an id made at random) and its bytes are searched for every canary.",
    check: () => [],
  },
  {
    match: /^daemon\.sock$/,
    reason:
      "The local socket her own programs reach her through, when the data folder is not the " +
      "default one (otherwise it is in the runtime folder). A socket has no content on disk.",
    socket: true,
    check: () => [],
  },
  {
    match: /^key-upgrade\.lock$/,
    reason:
      "Held while her key is changed, so two programs cannot both do it; removed afterwards, " +
      "left only by a crash. A process number and a random token, no clock time.",
    check: onlyTheseKeys(["pid", "token"]),
  },
  {
    match: /\.enc\.unopened-[0-9a-f]{16}$/,
    reason:
      "A sealed file that would not open, kept under another name instead of being written " +
      "over: its bytes are whatever was found, which she cannot read either. The name is " +
      "random and says only which file it was.",
    check: () => [],
  },
  {
    match: /^config-rejected-unopened\/config-rejected\.enc\.[0-9a-f]{16}$/,
    reason:
      "The list of settings files she refused, when it no longer opens: moved here instead " +
      "of being written over. Its bytes are whatever was found, which she cannot read " +
      "either; the name is random.",
    check: () => [],
  },
  {
    match: new RegExp(String.raw`^${ASIDE}(?:mcp-tools\.lock|config-rejected)\.enc$`),
    reason:
      "Sealed like any other file. After a key change that found it damaged, a note stands " +
      "in its place until the user resets it: which file, the random name it is kept " +
      "under, and one of her program's own sentences. No clock time.",
    check: (bytes, rel) =>
      notAnEnvelope(bytes) === null
        ? []
        : onlyTheseKeys(["setAside", "name", "keptAs", "why"])(bytes, rel),
  },
  {
    match: new RegExp(String.raw`^${ASIDE}key-slots\.json$`),
    reason:
      "Her data key, wrapped: once by the secret in the OS keyring and once by the recovery " +
      "key. It has to be readable before anything can be unsealed. It holds ciphertext, " +
      "nonces and a random store id, nothing the user brought.",
    check: onlyTheseKeys([
      "magic",
      "version",
      "storeId",
      "keyCheck",
      "passphrase",
      "recovery",
      "resealPending",
      "kdf",
      "salt",
      "iv",
      "tag",
      "ciphertext",
      // Kept so an older version reads the file; holds "-", never a time (checked below).
      "createdAt",
      "acknowledged",
    ]),
  },
  {
    match: /^startup-state\.json$/,
    reason:
      "What stops a start that keeps crashing. It is read before her key is available, so " +
      "it cannot be sealed: a count of interrupted starts, a yes or no, and one of her " +
      "program's own sentences. No clock time.",
    check: onlyTheseKeys(["consecutiveCrashes", "safeMode", "manualReason"]),
  },
  {
    match: new RegExp(String.raw`^${ASIDE}recovery-envelope\.json$`),
    reason:
      "Her data key wrapped by the recovery key, kept apart so a lost keyring can be " +
      "recovered from. Ciphertext and KDF parameters only.",
    check: onlyTheseKeys(["magic", "version", "alg", "kdf", "salt", "iv", "tag", "ciphertext"]),
  },
  {
    match: /^\.agents\/skills\/[^/]+\/\.astra-import-meta\.json$/,
    reason:
      "The note kept with a skill the user imported from another assistant: that it is not " +
      "trusted, which of the two programs it came from, and a digest of its text. It says " +
      "neither when it was imported nor which file it came from.",
    check: onlyTheseKeys(["untrusted", "tainted", "importedFrom", "sha256"]),
  },
  {
    match: /^\.agents\/skills\/[^/]+\/(?!\.astra-import-meta\.json$)./,
    reason:
      "NOT SEALED, and the one entry here that is the user's own: the skills he imported " +
      "from another assistant (each SKILL.md and the files beside it), kept as that program " +
      "had them, because her skill loader reads skill folders from disk. Whoever reads the " +
      "disk reads the name and the whole text of each. The test below shows that this text " +
      "is in these files and nowhere else under the data folder.",
    check: () => [],
  },
  // The four below cannot be made by a test without a model, the network or a character
  // model of the user's: they are here from reading the code, and are searched for every
  // canary like any other file.
  {
    match: /^models\//,
    reason:
      "AI models downloaded from their public sources (and a download not yet finished): " +
      "the same bytes for everyone, too large to seal, and safe to delete. Their names say " +
      "which public models are on this machine.",
    check: () => [],
  },
  {
    match: /^voice-env\//,
    reason:
      "The Python environment of the full voice, made by the setup command from public " +
      "packages: program files, the same for everyone who installs them.",
    check: () => [],
  },
  {
    match: /^bin\//,
    reason:
      "Helper programs the user puts there himself for her to run (a public model server): " +
      "program files, nothing she writes.",
    check: () => [],
  },
  {
    match: /^model\.(?:astranavi|aichan)(?:\.tmp)?$/,
    reason:
      "The character model the user imported, sealed in its own bundle format (every file " +
      "in it and its index encrypted under a key that is itself kept in a sealed envelope). " +
      "Not an EncryptedStore envelope, so it is named here: the bundle's marker, then ciphertext.",
    check: (bytes) =>
      bytes.subarray(0, 8).toString("ascii") === "AICHAN02" ? [] : ["is not a sealed bundle"],
  },
];

const dirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

/** Each file under `dataDir` that is neither a sealed envelope nor allowed, and why. */
function unaccountedFiles(dataDir: string): string[] {
  const problems: string[] = [];
  for (const rel of listFiles(dataDir)) {
    const full = join(dataDir, rel);
    const stat = lstatSync(full);
    const allowed = ALLOWED_READABLE.find((entry) => entry.match.test(rel));
    if (allowed?.socket) {
      if (!stat.isSocket()) problems.push(`${rel}: not a socket`);
      continue;
    }
    if (!stat.isFile()) {
      problems.push(`${rel}: not a regular file`);
      continue;
    }
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      problems.push(`${rel}: open to other accounts (${(stat.mode & 0o777).toString(8)})`);
    }
    const bytes = readFileSync(full);
    if (allowed) {
      for (const found of allowed.check(bytes, rel)) problems.push(`${rel}: ${found}`);
      continue;
    }
    const why = notAnEnvelope(bytes);
    if (why !== null) problems.push(`${rel}: not a sealed envelope (${why})`);
  }
  return problems;
}

/** Each file or folder name under `dataDir` that says a clock time. */
function namesWithClockTime(dataDir: string): string[] {
  return listFiles(dataDir).filter(
    (rel) => clockTimesIn(Buffer.from(rel.replace(/T(\d\d)-(\d\d)/g, "T$1:$2"))).length > 0,
  );
}

/**
 * Each file or folder name under `dataDir` that holds a canary, whatever its case: a name
 * made from what the user called something is as readable as the file's bytes.
 */
function canariesInNames(dataDir: string, needles: readonly Needle[]): string[] {
  const hits: string[] = [];
  for (const rel of listFiles(dataDir)) {
    const lowered = rel.toLowerCase();
    for (const needle of needles) {
      if (needle.bytes.toString("utf8") !== needle.label) continue; // the text itself, once
      if (lowered.includes(needle.label.toLowerCase())) hits.push(`${rel}: ${needle.label}`);
    }
  }
  return hits;
}

/** The words of the skill the tests import: readable in its own files, and only there. */
const READABLE_SKILL_TEXT = "ReadableZpSkillTextPangolin";
/** The folder of the other assistant the skill is imported from: named nowhere afterwards. */
const OTHER_ASSISTANT_FOLDER = "CanaryZpOtherAssistantFolderSerow";
const SKILL_NOTE = ".astra-import-meta.json";

/** Another assistant's folder with one skill in it, a file beside it included. */
async function otherAssistantWithASkill(root: string): Promise<string> {
  const source = join(root, OTHER_ASSISTANT_FOLDER);
  await mkdir(join(source, "skills", "zp-skill", "notes"), { recursive: true });
  await writeFile(
    join(source, "skills", "zp-skill", "SKILL.md"),
    `---\nname: zp-skill\ndescription: ${READABLE_SKILL_TEXT} described\n---\n${READABLE_SKILL_TEXT} in the body.\n`,
  );
  await writeFile(
    join(source, "skills", "zp-skill", "notes", "more.md"),
    `${READABLE_SKILL_TEXT} beside it.\n`,
  );
  return source;
}

/**
 * Points the home folder at an empty one until the test ends: her skill loader also looks
 * in the home folder, and a test must not read what the real user keeps there.
 */
async function useEmptyHome(root: string): Promise<void> {
  const before = process.env["HOME"];
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  process.env["HOME"] = home;
  closers.push(() => {
    if (before === undefined) delete process.env["HOME"];
    else process.env["HOME"] = before;
  });
}

/** Each file under `dataDir` whose bytes hold `text`. */
function filesHolding(dataDir: string, text: string): string[] {
  return listFiles(dataDir).filter((rel) => {
    const full = join(dataDir, rel);
    return lstatSync(full).isFile() && readFileSync(full).includes(text);
  });
}

describe("nothing readable under the data folder", () => {
  it("keeps neither the time nor the file a skill was imported from in the note beside it, and takes both out of a note an older version wrote", async () => {
    const rig = await makeRig("astra-zp-skill-note-", dirs);
    await useEmptyHome(rig.root);
    const source = await otherAssistantWithASkill(rig.root);
    const first = newDaemon(rig);
    closers.push(() => first.stop());
    await first.start();
    const report = (await rpc(first, "migration.apply", {
      from: "openclaw",
      sourceDir: source,
    })) as { importedSkills: { name: string }[] };
    expect(report.importedSkills.map((skill) => skill.name)).toEqual(["zp-skill"]);
    await first.stop();
    const skillDir = join(rig.dataDir, ".agents", "skills", "zp-skill");
    const note = (): unknown => JSON.parse(readFileSync(join(skillDir, SKILL_NOTE), "utf8"));
    const written = note() as { sha256: string };
    expect(written).toEqual({
      untrusted: true,
      tainted: true,
      importedFrom: "openclaw",
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    });
    expect(filesHolding(rig.dataDir, OTHER_ASSISTANT_FOLDER)).toEqual([]);

    // As an older version wrote it, and beside another skill a note that is a link.
    const older = {
      untrusted: true,
      tainted: true,
      importedFrom: "hermes",
      originFile: join(source, "skills", "zp-skill", "SKILL.md"),
      sha256: written.sha256,
      importedAt: "2026-11-02T10:11:12.123Z",
    };
    await writeFile(join(skillDir, SKILL_NOTE), `${JSON.stringify(older, null, 2)}\n`, {
      mode: 0o600,
    });
    const outside = join(rig.root, "outside-note.json");
    await writeFile(outside, JSON.stringify(older), { mode: 0o600 });
    const linkedDir = join(rig.dataDir, ".agents", "skills", "zp-linked");
    await mkdir(linkedDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") await symlink(outside, join(linkedDir, SKILL_NOTE));

    const second = newDaemon(rig);
    closers.push(() => second.stop());
    await second.start();
    expect(note()).toEqual({
      untrusted: true,
      tainted: true,
      importedFrom: "hermes",
      sha256: written.sha256,
    });
    if (process.platform !== "win32") {
      expect(lstatSync(join(skillDir, SKILL_NOTE)).mode & 0o077).toBe(0);
    }
    // What the link points at is not hers to change.
    expect(JSON.parse(readFileSync(outside, "utf8"))).toEqual(older);
    // She still knows the skill, as one she does not trust, and where it came from.
    const skills = (await rpc(second, "skills.list", {})) as {
      name: string;
      untrusted: boolean;
      tainted: boolean;
      importedFrom?: string;
    }[];
    expect(skills.find((skill) => skill.name === "zp-skill")).toMatchObject({
      untrusted: true,
      tainted: true,
      importedFrom: "hermes",
    });
    await second.stop();
    await rm(linkedDir, { recursive: true, force: true });
    expect(unaccountedFiles(rig.dataDir)).toEqual([]);
  }, 60_000);

  it("takes the clock time out of the names an older version gave what it set aside, and gives none to what is set aside now", async () => {
    const rig = await makeRig("astra-zp-names-", dirs);
    const first = newDaemon(rig);
    closers.push(() => first.stop());
    await first.start();
    await first.getMemoryStore()?.save({ kind: "fact", text: "CanaryZpNamesFact" });
    const enc = first.getEncryptedStore();
    if (!enc) throw new Error("The daemon did not start its encrypted store.");
    await first.stop();

    // As an older version left them: a backup, an unopened file and a "Start fresh" folder,
    // each named by when it was made.
    const oldBackup = "pre-migration.her-db.2026-11-02T10-11-12-123Z-abcdef12.enc";
    const oldUnopened = "missions.enc.unopened-1793611872123";
    const oldAside = join(rig.dataDir, "quarantined-locked", "2026-11-03T08-00-00-000Z-a1b2c3");
    await enc.writeEncrypted(oldBackup, "bytes of an older database");
    await writeFile(join(rig.dataDir, oldUnopened), "what would not open", { mode: 0o600 });
    await mkdir(oldAside, { recursive: true, mode: 0o700 });
    await copyFile(join(rig.dataDir, "memory.enc"), join(oldAside, "memory.enc"));
    // (Not the very slots in use: a folder holding those means they were left behind.)
    const slots = JSON.parse(readFileSync(join(rig.dataDir, KEY_SLOTS_FILE), "utf8")) as object;
    await writeFile(
      join(oldAside, KEY_SLOTS_FILE),
      JSON.stringify({ ...slots, storeId: "0".repeat(32) }),
      { mode: 0o600 },
    );
    // A development build set a damaged list of refused settings aside by the clock too.
    const oldSettingsAside = join(rig.dataDir, "config-rejected-unopened");
    await mkdir(oldSettingsAside, { recursive: true, mode: 0o700 });
    await writeFile(join(oldSettingsAside, "config-rejected.enc.1793611872123"), "an old list", {
      mode: 0o600,
    });
    expect(namesWithClockTime(rig.dataDir)).toHaveLength(5);

    const second = newDaemon(rig);
    closers.push(() => second.stop());
    await second.start();
    await second.stop();
    expect(namesWithClockTime(rig.dataDir)).toEqual([]);
    const names = readdirSync(rig.dataDir);
    // The backup still opens, under its new name, to the same bytes.
    const backups = names.filter((name) => /^pre-migration\.her-db\.[0-9a-f]{16}\.enc$/.test(name));
    expect(backups).toHaveLength(1);
    expect((await enc.readEncrypted(backups[0] ?? "")).toString("utf8")).toBe(
      "bytes of an older database",
    );
    const unopened = names.filter((name) => /^missions\.enc\.unopened-[0-9a-f]{16}$/.test(name));
    expect(unopened).toHaveLength(1);
    expect(readFileSync(join(rig.dataDir, unopened[0] ?? ""), "utf8")).toBe("what would not open");
    const asides = readdirSync(join(rig.dataDir, "quarantined-locked"));
    expect(asides).toHaveLength(1);
    expect(asides[0]).toMatch(/^q-[0-9a-f]{16}$/);
    expect(readdirSync(join(rig.dataDir, "quarantined-locked", asides[0] ?? "")).sort()).toEqual([
      KEY_SLOTS_FILE,
      "memory.enc",
    ]);
    const settingsAside = readdirSync(oldSettingsAside);
    expect(settingsAside).toHaveLength(1);
    expect(settingsAside[0]).toMatch(/^config-rejected\.enc\.[0-9a-f]{16}$/);
    expect(readFileSync(join(oldSettingsAside, settingsAside[0] ?? ""), "utf8")).toBe(
      "an old list",
    );
    expect(unaccountedFiles(rig.dataDir)).toEqual([]);

    // What is set aside now: a sealed list that does not open, MCP tool pins that a key
    // change finds damaged, a list of refused settings that a start finds damaged, then
    // all of her data.
    await writeFile(join(rig.dataDir, "zp-list.enc"), "not a sealed list", { mode: 0o600 });
    const list = new SealedDocument(join(rig.dataDir, "zp-list.json"), enc);
    await expect(list.read()).rejects.toThrow();
    await list.write("[]");
    await writeFile(join(rig.dataDir, "mcp-tools.lock.enc"), "pins that do not open", {
      mode: 0o600,
    });
    const rotated = await enc.rotateKey(randomBytes(32));
    expect(rotated.setAside.map((kept) => kept.name)).toEqual(["mcp-tools.lock.enc"]);
    const note = JSON.parse(readFileSync(join(rig.dataDir, "mcp-tools.lock.enc"), "utf8")) as {
      keptAs: string;
    };
    expect(Object.keys(note).sort()).toEqual(["keptAs", "name", "setAside", "why"]);
    expect(note.keptAs).toMatch(/^mcp-tools\.lock\.enc\.unopened-[0-9a-f]{16}$/);
    expect(readFileSync(join(rig.dataDir, note.keptAs), "utf8")).toBe("pins that do not open");
    await writeFile(join(rig.dataDir, "config-rejected.enc"), "a list that does not open", {
      mode: 0o600,
    });
    const third = newDaemon(rig);
    closers.push(() => third.stop());
    await third.start();
    await third.stop();
    expect(existsSync(join(rig.dataDir, "config-rejected.enc"))).toBe(false);
    const nowAside = readdirSync(oldSettingsAside);
    expect(nowAside).toHaveLength(2);
    for (const name of nowAside) expect(name).toMatch(/^config-rejected\.enc\.[0-9a-f]{16}$/);
    expect(namesWithClockTime(rig.dataDir)).toEqual([]);
    expect(unaccountedFiles(rig.dataDir)).toEqual([]);
    const moved = await quarantineLockedDataDir(rig.dataDir, { confirmQuarantine: true });
    expect(moved.movedFiles).toEqual(expect.arrayContaining(["her.db", "memory.enc"]));
    expect(namesWithClockTime(rig.dataDir)).toEqual([]);
    expect(
      listFiles(rig.dataDir).filter((rel) =>
        /(?:^|\/)zp-list\.enc\.unopened-[0-9a-f]{16}$/.test(rel),
      ),
    ).toHaveLength(1);
    const asideNow = readdirSync(join(rig.dataDir, "quarantined-locked"));
    expect(asideNow).toHaveLength(2);
    for (const name of asideNow) expect(name).toMatch(/^q-[0-9a-f]{16}$/);
    expect(unaccountedFiles(rig.dataDir)).toEqual([]);
  }, 120_000);

  it("goes on to the rest when one older backup does not open, and takes the times out of the key files kept with data set aside", async () => {
    const rig = await makeRig("astra-zp-leftovers-", dirs);
    const daemon = newDaemon(rig);
    closers.push(() => daemon.stop());
    await daemon.start();
    const enc = daemon.getEncryptedStore();
    if (!enc) throw new Error("The daemon did not start its encrypted store.");
    await daemon.stop();

    const stamp = "2026-11-02T10-11-12-123Z";
    const damaged = `pre-migration.her-db.${stamp}-00000000.enc`;
    await writeFile(join(rig.dataDir, damaged), "not a sealed backup", { mode: 0o600 });
    await enc.writeEncrypted(`pre-migration.memory.${stamp}-11111111.enc`, "an older memory file");
    await writeFile(join(rig.dataDir, "agenda.enc.unopened-1793611872123"), "x", { mode: 0o600 });
    const aside = join(rig.dataDir, "quarantined-locked", `${stamp}-a1b2c3`);
    await mkdir(aside, { recursive: true, mode: 0o700 });
    // As an older version wrote them: each slot and the envelope said when it was made.
    const withTimes = (value: unknown): unknown =>
      typeof value === "object" && value !== null
        ? Object.fromEntries(
            Object.entries(value).map(([key, inner]) => [
              key,
              key === "createdAt" ? "2026-10-01T07:00:00.000Z" : withTimes(inner),
            ]),
          )
        : value;
    const slots: unknown = JSON.parse(readFileSync(join(rig.dataDir, KEY_SLOTS_FILE), "utf8"));
    await writeFile(join(aside, KEY_SLOTS_FILE), JSON.stringify(withTimes(slots)), { mode: 0o600 });
    const envelope = {
      magic: "ASTRANAVI_RECOVERY_ENVELOPE_V1",
      version: 1,
      alg: "aes-256-gcm",
      kdf: "scrypt",
      salt: "c2FsdA==",
      iv: "aXY=",
      tag: "dGFn",
      ciphertext: "Y2lwaGVydGV4dA==",
      createdAt: "2026-10-01T07:00:00.000Z",
    };
    for (const folder of [aside, rig.dataDir]) {
      await writeFile(join(folder, RECOVERY_ENVELOPE_FILE), JSON.stringify(envelope), {
        mode: 0o600,
      });
    }
    expect(clockTimesIn(readFileSync(join(aside, KEY_SLOTS_FILE)))).not.toEqual([]);

    // The damaged backup is named as what could not be replaced; everything else was.
    await expect(dropOldClockTimes(enc)).rejects.toThrow(/1 could not be replaced/);
    expect(namesWithClockTime(rig.dataDir)).toEqual([damaged]);
    const asides = readdirSync(join(rig.dataDir, "quarantined-locked"));
    expect(asides).toHaveLength(1);
    expect(asides[0]).toMatch(/^q-[0-9a-f]{16}$/);
    const moved = join(rig.dataDir, "quarantined-locked", asides[0] ?? "");
    for (const file of [
      join(moved, KEY_SLOTS_FILE),
      join(moved, RECOVERY_ENVELOPE_FILE),
      join(rig.dataDir, RECOVERY_ENVELOPE_FILE),
    ]) {
      expect(clockTimesIn(readFileSync(file)), file).toEqual([]);
    }
    // The envelope is otherwise as it was, and the slots still hold what they held.
    expect(JSON.parse(readFileSync(join(moved, RECOVERY_ENVELOPE_FILE), "utf8"))).toEqual(
      Object.fromEntries(Object.entries(envelope).filter(([key]) => key !== "createdAt")),
    );
    const keptSlots = JSON.parse(readFileSync(join(moved, KEY_SLOTS_FILE), "utf8")) as Record<
      string,
      unknown
    >;
    expect(keptSlots["storeId"]).toBe((slots as Record<string, unknown>)["storeId"]);
    await rm(join(rig.dataDir, damaged));
    expect(unaccountedFiles(rig.dataDir)).toEqual([]);
  }, 60_000);

  it("writes no clock time into the lock it holds while her key is changed", async () => {
    const rig = await makeRig("astra-zp-lock-", dirs);
    await mkdir(rig.dataDir, { recursive: true });
    const passphrase = "zp-lock-passphrase-not-a-secret";
    const seed = new EncryptedStore({ dataDir: rig.dataDir, passphrase });
    await seed.writeEncrypted("notes.enc", "sealed before key slots");
    await seed.rotateKey(passphrase);
    await rm(join(rig.dataDir, KEY_SLOTS_FILE));

    // The lock is there only while the change runs: it is read as often as the loop turns.
    const seen = new Set<string>();
    let done = false;
    const lock = join(rig.dataDir, KEY_UPGRADE_LOCK_FILE);
    const watching = (async (): Promise<void> => {
      while (!done) {
        try {
          const body = readFileSync(lock, "utf8");
          if (body.length > 0) seen.add(body);
        } catch {
          // Not there at this moment.
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
    })();
    const store = new EncryptedStore({ dataDir: rig.dataDir, passphrase });
    expect(await store.upgradeLegacyKeyMaterial()).toBe(true);
    done = true;
    await watching;

    expect(seen.size).toBeGreaterThan(0);
    const entry = ALLOWED_READABLE.find((allowed) => allowed.match.test(KEY_UPGRADE_LOCK_FILE));
    for (const body of seen) {
      expect(entry?.check(Buffer.from(body), KEY_UPGRADE_LOCK_FILE)).toEqual([]);
    }
    expect(existsSync(lock)).toBe(false);
  }, 60_000);

  it("keeps what was measured of this machine's hardware in the user's cache folder, and removes an older version's copy from the data folder at start", async () => {
    const rig = await makeRig("astra-zp-hardware-", dirs);
    await mkdir(rig.dataDir, { recursive: true });
    const legacy = join(rig.dataDir, "hardware-profile.json");
    await writeFile(
      legacy,
      JSON.stringify({
        version: 1,
        benchmarkedAt: "2026-11-30T08:00:00.000Z",
        profile: { gpuName: "CanaryZpGpuNameGharial", totalVramBytes: 1, systemRamBytes: 1 },
      }),
    );
    await writeFile(`${legacy}.tmp`, "{}");

    const daemon = newDaemon(rig);
    closers.push(() => daemon.stop());
    await daemon.start();
    expect(existsSync(legacy)).toBe(false);
    expect(existsSync(`${legacy}.tmp`)).toBe(false);
    expect(findCanaries(rig.dataDir, textNeedles(["CanaryZpGpuNameGharial"]))).toEqual([]);

    // Where it is kept now: the cache folder (the tests' own, see tests/setup.ts).
    const cacheFile = hardwareProfileFile();
    expect(cacheFile.startsWith(`${rig.dataDir}/`)).toBe(false);
    expect(cacheFile.startsWith(`${userCacheDir()}/`)).toBe(true);
    const measured = await benchmarkFirstLaunchHardware(cacheFile, {
      probe: () =>
        Promise.resolve({
          gpuName: "CanaryZpGpuNameGharial",
          totalVramBytes: 8 * 1024 ** 3,
          systemRamBytes: 16 * 1024 ** 3,
        } as HardwareProfile),
      force: true,
    });
    expect(measured.fromCache).toBe(false);
    expect(existsSync(cacheFile)).toBe(true);
    expect(listFiles(rig.dataDir).filter((rel) => rel.includes("hardware"))).toEqual([]);
    await rm(cacheFile, { force: true });
  }, 60_000);

  it("gives a recorded workflow a file name that says nothing, also one an earlier build named after it", async () => {
    const rig = await makeRig("astra-zp-workflow-name-", dirs);
    const first = newDaemon(rig);
    closers.push(() => first.stop());
    await first.start();
    const enc = first.getEncryptedStore();
    if (!enc) throw new Error("The daemon did not start its encrypted store.");
    await rpc(first, "workflow.recordStart", { name: "CanaryZpWorkflowNameGrebe" });
    await rpc(first, "workflow.recordStep", {
      tier: "os_api",
      tool: "calculate",
      args: { expression: "40 + 2" },
      preCheck: { kind: "always_pass" },
    });
    const recorded = (await rpc(first, "workflow.recordStop", {})) as { id: string };
    await first.stop();
    // The id is made from the name he gave it, and is what he types to run it.
    expect(recorded.id).toMatch(/^wf-canaryzpworkflownamegrebe-/);
    const workflowFiles = (): string[] =>
      readdirSync(rig.dataDir).filter((name) => name.startsWith("workflow-"));
    const [sealedAs] = workflowFiles();
    expect(workflowFiles()).toHaveLength(1);
    expect(sealedAs).toMatch(/^workflow-[0-9a-f]{16}\.enc$/);

    // As an earlier build left it: sealed under a name made from its id.
    const named = `workflow-${recorded.id}.enc`;
    await enc.writeEncrypted(named, await enc.readEncrypted(sealedAs ?? ""));
    await rm(join(rig.dataDir, sealedAs ?? ""));

    const second = newDaemon(rig);
    closers.push(() => second.stop());
    await second.start();
    const listed = (await rpc(second, "workflow.list", {})) as {
      workflows: { id: string; name: string }[];
    };
    expect(listed.workflows.map((w) => [w.id, w.name])).toEqual([
      [recorded.id, "CanaryZpWorkflowNameGrebe"],
    ]);
    await second.stop();
    // Sealed again under a random name, and the file named after it is gone.
    const after = workflowFiles();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatch(/^workflow-[0-9a-f]{16}\.enc$/);
    expect(after[0]).not.toBe(sealedAs);
  }, 60_000);

  it("keeps the newest when one workflow is found in two files, forgets all of them when it is deleted, and never writes over one that is still readable", async () => {
    const rig = await makeRig("astra-zp-workflow-twice-", dirs);
    const first = newDaemon(rig);
    closers.push(() => first.stop());
    await first.start();
    const enc = first.getEncryptedStore();
    if (!enc) throw new Error("The daemon did not start its encrypted store.");
    await rpc(first, "workflow.recordStart", { name: "Morning round" });
    await rpc(first, "workflow.recordStep", {
      tier: "os_api",
      tool: "calculate",
      args: { expression: "40 + 2" },
      preCheck: { kind: "always_pass" },
    });
    const { id } = (await rpc(first, "workflow.recordStop", {})) as { id: string };
    await first.stop();
    const workflowFiles = (): string[] =>
      readdirSync(rig.dataDir).filter((name) => name.startsWith("workflow-"));
    const [original] = workflowFiles();
    const bytes = await enc.readEncrypted(original ?? "");
    const spec = JSON.parse(bytes.toString("utf8")) as WorkflowSpec;

    // As a rename cut short would leave it, with an edit saved meanwhile under the old
    // name: the same workflow three times, the newest in the file named after its id.
    const edited = {
      ...spec,
      description: "the newer edit",
      updatedAt: "2099-01-01T00:00:00.000Z",
    };
    await enc.writeEncrypted(`workflow-${id}.enc`, JSON.stringify(edited));
    await enc.writeEncrypted("workflow-00000000000000aa.enc", bytes);
    const recorder = new WorkflowRecorder({ dataDir: rig.dataDir, encryptedStore: enc });
    expect((await recorder.load(id))?.description).toBe("the newer edit");
    expect((await recorder.list()).map((w) => [w.id, w.description])).toEqual([
      [id, "the newer edit"],
    ]);
    const kept = workflowFiles();
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatch(/^workflow-[0-9a-f]{16}\.enc$/);
    expect((await enc.readEncrypted(kept[0] ?? "")).toString("utf8")).toContain("the newer edit");
    await expect(recorder.saveNew(spec)).rejects.toThrow(/EEXIST/);

    // Deleted, it is gone from every file that held it.
    await enc.writeEncrypted("workflow-00000000000000bb.enc", bytes);
    expect(await recorder.delete(id)).toBe(true);
    expect(workflowFiles()).toEqual([]);
    expect(await recorder.list()).toEqual([]);
    expect(await recorder.delete(id)).toBe(false);

    // A readable copy an older version left, not yet sealed, is not written over either.
    const older = { ...spec, id: "wf-older-readable" };
    await mkdir(join(rig.dataDir, "workflows"), { recursive: true, mode: 0o700 });
    const readable = join(rig.dataDir, "workflows", `${older.id}.json`);
    await writeFile(readable, JSON.stringify(older), { mode: 0o600 });
    await expect(
      recorder.saveNew({ ...older, description: "an import under the same id" }),
    ).rejects.toThrow(/EEXIST/);
    expect(readFileSync(readable, "utf8")).toBe(JSON.stringify(older));
    expect(workflowFiles()).toEqual([]);
  }, 60_000);

  it("names a damaged copy key as damage under the right key, and does not start on it", async () => {
    const rig = await makeRig("astra-zp-damaged-key-", dirs);
    const first = newDaemon(rig);
    closers.push(() => first.stop());
    await first.start();
    const enc = first.getEncryptedStore();
    if (!enc) throw new Error("The daemon did not start its encrypted store.");
    ensureLocalCopyKey(enc);
    await first.stop();

    const file = join(rig.dataDir, SNAPSHOT_KEY_FILE);
    const envelope = JSON.parse(readFileSync(file, "utf8")) as { ciphertext: string };
    const bytes = Buffer.from(envelope.ciphertext, "base64");
    bytes[0] = (bytes[0] ?? 0) ^ 0x01;
    await writeFile(file, JSON.stringify({ ...envelope, ciphertext: bytes.toString("base64") }));

    const store = new EncryptedStore({
      dataDir: rig.dataDir,
      keyring: rig.keyring,
      secretBackend: PROBE,
    });
    expect(() => store.verifyKeyAccess()).toThrow(
      /is damaged: snapshot-key\.enc does not open with the key that opens the rest/,
    );
    const again = newDaemon(rig);
    closers.push(() => again.stop());
    await expect(again.start()).rejects.toThrow(/is damaged: snapshot-key\.enc does not open/);
  }, 60_000);

  it("every allow-list entry says why", () => {
    for (const entry of ALLOWED_READABLE) expect(entry.reason.length).toBeGreaterThan(40);
  });

  it("leaves only sealed envelopes and the allow-listed files after a broad use of her, with no canary, clock time or kind in any byte", async () => {
    const rig = await makeRig("astra-zp-whole-", dirs);
    // Listening on her local socket as well, which a data folder of her own holds.
    await useEmptyHome(rig.root);
    const daemon = newDaemon(rig, { ipc: true });
    closers.push(() => daemon.stop());
    await daemon.start();
    const socket = join(rig.dataDir, "daemon.sock");
    if (process.platform !== "win32" && Buffer.byteLength(socket) <= 96) {
      expect(lstatSync(socket).isSocket()).toBe(true);
    }
    const exercised = await exerciseDaemon(daemon, rig);
    // A skill brought over from another assistant. Its words are the one thing of the
    // user's that stays readable (the allow-list says so, and where); the folder it came
    // from is a canary like any other.
    const imported = (await rpc(daemon, "migration.apply", {
      from: "openclaw",
      sourceDir: await otherAssistantWithASkill(rig.root),
    })) as { importedSkills: { name: string }[] };
    expect(imported.importedSkills.map((skill) => skill.name)).toEqual(["zp-skill"]);
    const needles = [...allNeedles(exercised), ...textNeedles([OTHER_ASSISTANT_FOLDER])];

    /** Everything found that should not be there, of every kind, so one run shows it all. */
    const check = (when: string): void => {
      const found: string[] = unaccountedFiles(rig.dataDir).map((p) => `file ${p}`);
      // The imported skill's words: in the skill's own files, and nowhere else.
      for (const rel of filesHolding(rig.dataDir, READABLE_SKILL_TEXT)) {
        if (!/^\.agents\/skills\/zp-skill\/(?:SKILL\.md|notes\/more\.md)$/.test(rel)) {
          found.push(`the imported skill's text outside its own files: ${rel}`);
        }
      }
      for (const hit of findCanaries(rig.dataDir, needles)) found.push(`canary ${hit}`);
      for (const hit of canariesInNames(rig.dataDir, needles)) {
        found.push(`canary in a file name: ${hit}`);
      }
      // No clock time at all in her.db or its side files, whoever wrote it.
      for (const name of ["her.db", "her.db-wal", "her.db-shm"]) {
        let bytes: Buffer;
        try {
          bytes = readFileSync(join(rig.dataDir, name));
        } catch {
          continue;
        }
        for (const time of clockTimesIn(bytes)) found.push(`clock time in ${name}: ${time}`);
      }
      // No file or folder name says when it was made.
      for (const rel of namesWithClockTime(rig.dataDir)) {
        found.push(`clock time in a file name: ${rel}`);
      }
      for (const problem of auditHerDb(join(rig.dataDir, "her.db")).problems) {
        found.push(`her.db ${problem}`);
      }
      expect(found, when).toEqual([]);
    };

    // While she runs: the write-ahead log is part of what is on disk.
    check("while she runs");

    await daemon.stop();
    check("after she stops");
    const audit = auditHerDb(join(rig.dataDir, "her.db"));
    // The audit saw rows in the tables the exercise fills: an empty table proves nothing.
    for (const table of [
      "turns",
      "turn_words",
      "actions",
      "action_snapshots",
      "play_sessions",
      "standing_orders",
      "episodes",
      "episode_contexts",
      "episode_feedback",
      "episode_thresholds",
      "episode_words",
      "memory_facts",
      "memory_edges",
      "memory_words",
      "memory_vectors",
      "owner_rules",
      "connector_items",
      "connector_words",
      "sync_tombstones",
      "sync_meta",
      "cost_audit",
    ]) {
      expect(audit.checked[table] ?? 0, `rows audited in ${table}`).toBeGreaterThan(0);
    }

    // The walk was over what the exercise is meant to leave: her settings, the keys and
    // small state of the Station, the fleet, A2A, search and workflows, and the copy key.
    const top = readdirSync(rig.dataDir);
    for (const name of [
      "config.enc",
      "exclusions.enc",
      "station-tls.enc",
      "station-devices.enc",
      "station-account.enc",
      "a2a-identity.enc",
      "a2a-peers.enc",
      "a2a-nonces.enc",
      "search-count.enc",
      "workflows-signing-key.enc",
      "sync-identity.enc",
      "conversation.enc",
      "offline-outbox.enc",
      SNAPSHOT_KEY_FILE,
    ]) {
      expect(top, name).toContain(name);
    }
    expect(top.filter((name) => /^workflow-[0-9a-f]{16}\.enc$/.test(name))).toHaveLength(2);
    expect(top.filter((name) => /^workflow-/.test(name))).toHaveLength(2);
    expect(top.filter((name) => /^fleet-[0-9a-f]{16}\.enc$/.test(name))).toHaveLength(1);
    expect(top).not.toContain("config.json");
    expect(listFiles(join(rig.dataDir, ".agents"))).toEqual([
      `skills/zp-skill/${SKILL_NOTE}`,
      "skills/zp-skill/SKILL.md",
      "skills/zp-skill/notes/more.md",
    ]);
    expect(filesHolding(rig.dataDir, READABLE_SKILL_TEXT)).toHaveLength(2);

    // What a restore does with each sealed file at the top of the folder is decided, not
    // left to chance: a backup carries it, or it is this computer's own and stays, or it
    // is one of the two files that are checked by what owns them.
    const undecided = top.filter(
      (name) =>
        name.endsWith(".enc") &&
        !PROFILE_STATE_FILES.some((known) => known === name) &&
        !keptAcrossRestore(name) &&
        !SELF_CHECKED_SEALED_FILES.has(name),
    );
    expect(undecided).toEqual([]);
    // A backup of all of this is one a restore accepts (it refuses more than 32 files).
    const archive = join(rig.root, "whole.anprof");
    const summary = await exportProfileBackup(rig.dataDir, archive, {
      passphrase: "a-passphrase-for-the-whole-folder-test",
      encryptedStore: new EncryptedStore({
        dataDir: rig.dataDir,
        keyring: rig.keyring,
        secretBackend: PROBE,
      }),
    });
    expect(PROFILE_STATE_FILES.length).toBeLessThanOrEqual(32);
    expect(summary.files.length).toBeLessThanOrEqual(32);
    expect(
      (
        await inspectProfileBackup(archive, {
          passphrase: "a-passphrase-for-the-whole-folder-test",
        })
      ).files.map((file) => file.name),
    ).toEqual(summary.files.map((file) => file.name));
    check("after a backup was made of it");

    // And she still has all of it: the same data folder, started again. A settings file
    // left in the folder that she cannot accept is kept sealed, and the file removed.
    await writeFile(
      join(rig.dataDir, "config.json"),
      JSON.stringify({ contextSize: "vast", character: { userAddress: CANARY.rejectedSetting } }),
      { mode: 0o600 },
    );
    const again = newDaemon(rig);
    closers.push(() => again.stop());
    await again.start();
    expect(existsSync(join(rig.dataDir, "config.json"))).toBe(false);
    const refused = await again.rejectedConfig({ showText: true });
    expect(refused).toHaveLength(1);
    expect(refused[0]?.text).toContain(CANARY.rejectedSetting);
    const settings = again.getConfigStore().value;
    expect(settings.character.userAddress).toBe(CANARY.userAddress);
    expect(settings.wave2.pluginConnections["home-assistant-mqtt"]?.settings["token"]).toBe(
      CANARY.pluginToken,
    );
    expect(settings.helperModels.whisper).toBe(true);
    expect(settings.search.braveApiKey).toBe(CANARY.braveKey);
    expect(
      again
        .getMemoryStore()
        ?.getExclusionPolicy()
        ?.listRules()
        .some((rule) => rule.id === "canary-rule"),
    ).toBe(true);
    const workflows = (await rpc(again, "workflow.list", {})) as { workflows: { name: string }[] };
    expect(workflows.workflows.map((workflow) => workflow.name)).toContain(CANARY.workflow);
    expect(workflows.workflows).toHaveLength(2);
    expect(again.getSearchBudget()?.status().used).toBe(1);
    const memory = again.getMemoryStore();
    const episode = again.getEpisodicGraph()?.getEpisode(exercised.expectBack.episodeId);
    expect(memory?.get(exercised.expectBack.memoryId)?.namespace).toBe(CANARY.namespace);
    expect(episode?.activeApp).toBe(CANARY.episodeApp);
    expect(episode?.sourceTurnId).toBe(CANARY.sourceTurn);
    // Her episode and the two changes of a fact that name the same turn: found by its keyed digest.
    expect(again.getEpisodicGraph()?.listByTurn(CANARY.sourceTurn)).toHaveLength(3);
    // With background timers off these two are read in by hand, as their timers would.
    const orders = again.getStandingOrders();
    await orders?.start();
    orders?.dispose();
    expect(orders?.list().map((order) => [order.title, order.createdAt])).toEqual([
      [CANARY.orderTitle, CANARY_TIME.orderCreated],
    ]);
    await (again.getGameWatch() as unknown as { load(): Promise<void> } | null)?.load();
    expect(
      again
        .getGameWatch()
        ?.log()
        .map((sitting) => sitting.game),
    ).toEqual([CANARY.game]);
    expect(again.getActionLog()?.query({ tool: CANARY.tool })[0]?.at).toBe(CANARY_TIME.action);
    expect(again.getActionLog()?.verifyChain().ok).toBe(true);
    expect(episode?.at).toBe(CANARY_TIME.episode);
    const found = (await rpc(again, "connectors.search", { query: CANARY.connectorBody })) as {
      results: { title?: string; timestamp: string; sourceKind: string }[];
    };
    expect(found.results).toHaveLength(1);
    expect(found.results[0]?.sourceKind).toBe("email");
    expect(found.results[0]?.timestamp).toBe(CANARY_TIME.connector);
    const costAudit = again.getSafetyHandle()?.costAudit;
    if (!costAudit) throw new Error("The daemon did not start its cost audit.");
    expect(
      costAudit.query({ taskId: CANARY.auditTask }).map((entry) => entry.disclosedTargets),
    ).toEqual([[CANARY.auditTarget]]);
    expect(costAudit.verifyChain().ok).toBe(true);
    const undone = (await rpc(again, "safety.undo", { snapshotId: exercised.snapshotId })) as {
      ok: boolean;
    };
    expect(undone.ok).toBe(true);
    expect(readFileSync(exercised.overwritten, "utf8")).toBe(`${CANARY.overwrittenText}\n`);
    await again.stop();
    check("after a second run");
  }, 180_000);
});
