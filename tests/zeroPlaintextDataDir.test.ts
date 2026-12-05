import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SelfDistillationOrchestrator } from "../src/core/distill.ts";
import {
  dropOldClockTimes,
  EncryptedStore,
  KEY_SLOTS_FILE,
  KEY_UPGRADE_LOCK_FILE,
  RECOVERY_ENVELOPE_FILE,
  SELF_CHECKED_SEALED_FILES,
} from "../src/core/encryptedStore.ts";
import { benchmarkFirstLaunchHardware, type HardwareProfile } from "../src/core/hardwareTuner.ts";
import { quarantineLockedDataDir } from "../src/core/keyRecovery.ts";
import {
  exportProfileBackup,
  inspectProfileBackup,
  keptAcrossRestore,
  PROFILE_STATE_FILES,
} from "../src/core/profileBackup.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import { ensureLocalCopyKey, SNAPSHOT_KEY_FILE } from "../src/core/snapshotVault.ts";
import { hardwareProfileFile, userCacheDir } from "../src/core/transientDirs.ts";
import { WorkflowRecorder, type WorkflowSpec } from "../src/core/workflowRecorder.ts";
import {
  allNeedles,
  auditDataDir,
  auditDataDirLive,
  auditHerDb,
  type AuditOptions,
  CANARY,
  DATA_DIR_LAYOUT,
  dataKeysOf,
  describeFinding,
  EXPECT_BACK,
  exerciseDaemon,
  exerciseUnreached,
  type Finding,
  findCanaries,
  judgeFile,
  listFiles,
  makeRig,
  type Needle,
  newDaemon,
  PROBE,
  readBack,
  rpc,
  settled,
  textNeedles,
  watchDataDirWrites,
  type WriteWatch,
} from "./helpers/zpDataDir.ts";

/**
 * The whole claim, "nothing readable under the data folder": a real `AstraDaemon` on a
 * temporary data folder is used as broadly as it can be without a model or the network, and
 * the data folder is audited by `auditDataDir` of `helpers/zpDataDir.ts` while she runs, the
 * moment each file is written, and after she stops. What that audit proves, and what it does
 * not, is written beside `DATA_DIR_LAYOUT` there.
 */

/** The test that a finding is let through in: each pending entry names those it arises in. */
type Tag = "skill-note" | "names" | "safe-mode" | "whole";

interface Pending {
  id: string;
  /** What must be true of the product for this entry to be deleted. */
  deleteWhen: string;
  /** The tests it arises in today, every time: an entry that arises in none of them fails. */
  arisesIn: readonly Tag[];
  matches(finding: Finding): boolean;
}

/** The words of the skill the tests import: readable today in its own files, and only there. */
const READABLE_SKILL_TEXT = "ReadableZpSkillTextPangolin";

/**
 * What the product still writes readable that another change is taking out. Each finding an
 * entry matches is let through; anything else fails. An entry that no longer arises fails
 * too, so that this list is emptied as the changes land: delete each entry when its sentence
 * is true. The list stays, empty, for the next one (`stillPending` reads it).
 */
const PENDING_PRODUCT_FIXES: readonly Pending[] = [
  {
    id: "imported-skills-readable",
    deleteWhen:
      "Delete when a skill imported from another assistant is kept in her folder and recorded " +
      "in skill-provenance.enc, not readable under <dataDir>/.agents/skills/ (agent R's " +
      "c893cd2): nothing may then exist under .agents/, and the skill's words are a canary.",
    arisesIn: ["skill-note", "whole"],
    matches: (f) =>
      (f.rel === ".agents" || f.rel.startsWith(".agents/")) &&
      (f.rule === "unexpected-entry" ||
        f.rule === "open-to-others" ||
        (f.rule === "canary" && f.detail === READABLE_SKILL_TEXT)),
  },
  {
    id: "connector-kind-in-ids",
    deleteWhen:
      "Delete when a connector item's id is conn-k<24 hex> with no kind in it (agent D's " +
      "647fb47), and with it KINDED_CONNECTOR_ITEM_ID in helpers/zpDataDir.ts.",
    arisesIn: ["whole"],
    // The id columns only: each sealed value of such a row is still opened and checked.
    matches: (f) =>
      f.rule === "database" &&
      f.rel === "her.db" &&
      /^(?:connector_items\.id|connector_words\.id|connector_words_content\.c0): is not a connector item's id \(conn-[a-z_]+-k[0-9a-f]{24}\)$/.test(
        f.detail,
      ),
  },
  {
    id: "safe-mode-reason-is-a-sentence",
    deleteWhen:
      'Delete when startup-state.json gives manualReason only as null or "tray" ' +
      "(STARTUP_REASON_CODES in helpers/zpDataDir.ts), never a sentence (agent R's f5342d4).",
    arisesIn: ["safe-mode"],
    matches: (f) =>
      f.rule === "readable-field" &&
      /^startup-state\.json(?:\.\d+\.[0-9a-f-]{36}\.tmp)?$/.test(f.rel) &&
      f.detail.startsWith(".manualReason:"),
  },
  {
    id: "set-aside-note-has-why",
    deleteWhen:
      "Delete when the note left in place of a damaged mcp-tools.lock.enc or config-rejected.enc " +
      "holds exactly setAside, name and keptAs, and no sentence of why (c9bbd59).",
    arisesIn: ["names"],
    matches: (f) =>
      f.rule === "readable-field" &&
      /^(?:quarantined-locked\/q-[0-9a-f]{16}\/)?(?:mcp-tools\.lock|config-rejected)\.enc(?:\.[0-9a-f]{16}\.tmp)?$/.test(
        f.rel,
      ) &&
      f.detail.startsWith(".why:"),
  },
];

/**
 * Whether the pending entry `id` is still listed: the few checks that differ until its change
 * lands ask this, so deleting the entry is all it takes to hold them to the change.
 */
function stillPending(id: string): boolean {
  return PENDING_PRODUCT_FIXES.some((entry) => entry.id === id);
}

/**
 * Collects findings for one test: `none(found)` fails on each one no pending entry matches,
 * and `allArose()` fails on each pending entry that names this test and matched nothing.
 */
function findingsFor(tag: Tag): {
  none(found: readonly Finding[], when: string): void;
  allArose(): void;
} {
  const arose = new Set<string>();
  return {
    none: (found, when) => {
      const unmatched: string[] = [];
      for (const finding of found) {
        const pending = PENDING_PRODUCT_FIXES.find((entry) => entry.matches(finding));
        if (pending) arose.add(pending.id);
        else unmatched.push(describeFinding(finding));
      }
      expect(unmatched, when).toEqual([]);
    },
    allArose: () => {
      const stale = PENDING_PRODUCT_FIXES.filter(
        (entry) => entry.arisesIn.includes(tag) && !arose.has(entry.id),
      ).map((entry) => `${entry.id}: no longer arises. ${entry.deleteWhen}`);
      expect(stale).toEqual([]);
    },
  };
}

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

/** Judges every file under `dataDir` as it is written, until the test ends or `stop()`. */
function watchWrites(dataDir: string, options: () => AuditOptions): WriteWatch {
  const watch = watchDataDirWrites(dataDir, options);
  closers.push(() => watch.stop());
  return watch;
}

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

/** The paths of the findings of one rule. */
function relsOf(found: readonly Finding[], rule: Finding["rule"]): string[] {
  return [...new Set(found.filter((f) => f.rule === rule).map((f) => f.rel))].sort();
}

describe("nothing readable under the data folder", () => {
  it("keeps neither the time nor the file a skill was imported from in the note beside it, and takes both out of a note an older version wrote", async () => {
    const findings = findingsFor("skill-note");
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
    // Kept in her folder once agent R's change is in; readable under the data folder until
    // then, which the pending entry lets through and nothing else does.
    const skillsHome = stillPending("imported-skills-readable") ? rig.dataDir : rig.workspace;
    const skillDir = join(skillsHome, ".agents", "skills", "zp-skill");
    expect(
      existsSync(skillDir),
      `the imported skill in ${skillsHome === rig.dataDir ? "the data folder" : "her folder"}: the pending entry "imported-skills-readable" decides which`,
    ).toBe(true);
    const written = JSON.parse(readFileSync(join(skillDir, SKILL_NOTE), "utf8")) as {
      sha256: string;
    };
    expect(written).toEqual({
      untrusted: true,
      tainted: true,
      importedFrom: "openclaw",
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/) as unknown,
    });
    expect(filesHolding(rig.dataDir, OTHER_ASSISTANT_FOLDER)).toEqual([]);

    // A skill where an older version kept it, under the data folder, with the note that
    // version wrote; and beside it another skill whose note is a link to a file outside.
    const olderDir = join(rig.dataDir, ".agents", "skills", "zp-older");
    await mkdir(olderDir, { recursive: true, mode: 0o700 });
    await writeFile(
      join(olderDir, "SKILL.md"),
      "---\nname: zp-older\ndescription: An older import\n---\nWhat an older version kept.\n",
      { mode: 0o600 },
    );
    const older = {
      untrusted: true,
      tainted: true,
      importedFrom: "hermes",
      originFile: join(source, "skills", "zp-skill", "SKILL.md"),
      sha256: written.sha256,
      importedAt: "2026-11-02T10:11:12.123Z",
    };
    await writeFile(join(olderDir, SKILL_NOTE), `${JSON.stringify(older, null, 2)}\n`, {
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
    // Where she keeps it now (moved out of the data folder by agent R's change), its note
    // holds neither the time nor the file.
    const movedNote = join(skillsHome, ".agents", "skills", "zp-older", SKILL_NOTE);
    expect(JSON.parse(readFileSync(movedNote, "utf8"))).toEqual({
      untrusted: true,
      tainted: true,
      importedFrom: "hermes",
      sha256: written.sha256,
    });
    if (process.platform !== "win32") {
      expect(lstatSync(movedNote).mode & 0o077).toBe(0);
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
    expect(skills.find((skill) => skill.name === "zp-older")).toMatchObject({
      untrusted: true,
      tainted: true,
      importedFrom: "hermes",
    });
    await second.stop();
    // The skill whose note is a link was the test's, and she leaves such a folder where it
    // is: taken out by the test. At the next start she removes the folders an older version
    // kept skills in, once nothing is left in them.
    await rm(linkedDir, { recursive: true, force: true });
    const third = newDaemon(rig);
    closers.push(() => third.stop());
    await third.start();
    await third.stop();
    findings.none(
      await auditDataDir(rig.dataDir, {
        dataKeys: dataKeysOf(rig),
        needles: textNeedles([OTHER_ASSISTANT_FOLDER, READABLE_SKILL_TEXT]),
      }),
      "after the note was rewritten",
    );
    findings.allArose();
  }, 60_000);

  it("takes the clock time out of the names an older version gave what it set aside, and gives none to what is set aside now", async () => {
    const findings = findingsFor("names");
    const rig = await makeRig("astra-zp-names-", dirs);
    const first = newDaemon(rig);
    closers.push(() => first.stop());
    await first.start();
    await first.getMemoryStore()?.save({ kind: "fact", text: "CanaryZpNamesFact" });
    const enc = first.getEncryptedStore();
    if (!enc) throw new Error("The daemon did not start its encrypted store.");
    await first.stop();

    // What the test puts in files that are then kept aside as found, and its own sealed list.
    const planted = [
      "what would not open",
      "an old list",
      "not a sealed list",
      "pins that do not open",
      "a list that does not open",
    ].map((text) => Buffer.from(text));
    const nextKey = randomBytes(32);
    const options = (): AuditOptions => ({
      // With the key the test is about to change hers to: files are sealed under it before
      // the keyring is given it.
      dataKeys: [...dataKeysOf(rig), nextKey],
      needles: textNeedles(["CanaryZpNamesFact"]),
      planted,
      testOwnSealed: ["zp-list.enc"],
    });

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
    // The audit sees each of those names for what it is (and nothing else is wrong).
    const before = await auditDataDir(rig.dataDir, options());
    expect(relsOf(before, "clock-time-in-name")).toEqual([
      "config-rejected-unopened/config-rejected.enc.1793611872123",
      "missions.enc.unopened-1793611872123",
      oldBackup,
      "quarantined-locked/2026-11-03T08-00-00-000Z-a1b2c3",
      `quarantined-locked/2026-11-03T08-00-00-000Z-a1b2c3/${KEY_SLOTS_FILE}`,
      "quarantined-locked/2026-11-03T08-00-00-000Z-a1b2c3/memory.enc",
    ]);

    const second = newDaemon(rig);
    closers.push(() => second.stop());
    const watch = watchWrites(rig.dataDir, options);
    await second.start();
    await second.stop();
    await settled(watch);
    findings.none(watch.findings(), "as an older version's names were changed");
    watch.stop();
    findings.none(await auditDataDir(rig.dataDir, options()), "after the names were changed");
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

    // What is set aside now: a sealed list that does not open, MCP tool pins that a key
    // change finds damaged, a list of refused settings that a start finds damaged, then
    // all of her data. What the product writes meanwhile is judged as it is written.
    await writeFile(join(rig.dataDir, "zp-list.enc"), "not a sealed list", { mode: 0o600 });
    await writeFile(join(rig.dataDir, "mcp-tools.lock.enc"), "pins that do not open", {
      mode: 0o600,
    });
    const now = watchWrites(rig.dataDir, options);
    const list = new SealedDocument(join(rig.dataDir, "zp-list.json"), enc);
    await expect(list.read()).rejects.toThrow();
    await list.write("[]");
    const rotated = await enc.rotateKey(nextKey);
    expect(rotated.setAside.map((kept) => kept.name)).toEqual(["mcp-tools.lock.enc"]);
    await settled(now);
    now.stop();
    const note = JSON.parse(readFileSync(join(rig.dataDir, "mcp-tools.lock.enc"), "utf8")) as {
      keptAs: string;
    };
    expect(
      Object.keys(note).sort(),
      'the note\'s keys: the pending entry "set-aside-note-has-why" decides whether why is one',
    ).toEqual([
      "keptAs",
      "name",
      "setAside",
      ...(stillPending("set-aside-note-has-why") ? ["why"] : []),
    ]);
    expect(note.keptAs).toMatch(/^mcp-tools\.lock\.enc\.unopened-[0-9a-f]{16}$/);
    expect(readFileSync(join(rig.dataDir, note.keptAs), "utf8")).toBe("pins that do not open");
    findings.none(now.findings(), "as a key change set a file aside");
    await writeFile(join(rig.dataDir, "config-rejected.enc"), "a list that does not open", {
      mode: 0o600,
    });
    const third = newDaemon(rig);
    closers.push(() => third.stop());
    const atStart = watchWrites(rig.dataDir, options);
    await third.start();
    await third.stop();
    await settled(atStart);
    atStart.stop();
    findings.none(atStart.findings(), "as a start set a list aside");
    expect(existsSync(join(rig.dataDir, "config-rejected.enc"))).toBe(false);
    const nowAside = readdirSync(oldSettingsAside);
    expect(nowAside).toHaveLength(2);
    for (const name of nowAside) expect(name).toMatch(/^config-rejected\.enc\.[0-9a-f]{16}$/);
    findings.none(await auditDataDir(rig.dataDir, options()), "after a key change and a start");
    const moved = await quarantineLockedDataDir(rig.dataDir, { confirmQuarantine: true });
    expect(moved.movedFiles).toEqual(expect.arrayContaining(["her.db", "memory.enc"]));
    expect(
      listFiles(rig.dataDir).filter((rel) =>
        /(?:^|\/)zp-list\.enc\.unopened-[0-9a-f]{16}$/.test(rel),
      ),
    ).toHaveLength(1);
    const asideNow = readdirSync(join(rig.dataDir, "quarantined-locked"));
    expect(asideNow).toHaveLength(2);
    for (const name of asideNow) expect(name).toMatch(/^q-[0-9a-f]{16}$/);
    findings.none(await auditDataDir(rig.dataDir, options()), "after Start fresh");
    findings.allArose();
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
    // A recovery envelope as the product writes one (random bytes of the right sizes in
    // place of its ciphertext), plus the time an older version also kept in it.
    const b64 = (bytes: number): string => randomBytes(bytes).toString("base64");
    const envelope = {
      magic: "ASTRANAVI_RECOVERY_ENVELOPE_V1",
      version: 1,
      alg: "aes-256-gcm",
      kdf: "scrypt",
      salt: b64(32),
      iv: b64(12),
      tag: b64(16),
      ciphertext: b64(32),
      createdAt: "2026-10-01T07:00:00.000Z",
    };
    for (const folder of [aside, rig.dataDir]) {
      await writeFile(join(folder, RECOVERY_ENVELOPE_FILE), JSON.stringify(envelope), {
        mode: 0o600,
      });
    }
    const options = (): AuditOptions => ({
      dataKeys: dataKeysOf(rig),
      planted: [Buffer.from("x")],
    });
    const before = await auditDataDir(rig.dataDir, options());
    expect(before.filter((f) => f.rule === "clock-time").map((f) => f.rel)).toEqual(
      expect.arrayContaining([
        RECOVERY_ENVELOPE_FILE,
        `quarantined-locked/${stamp}-a1b2c3/${KEY_SLOTS_FILE}`,
        `quarantined-locked/${stamp}-a1b2c3/${RECOVERY_ENVELOPE_FILE}`,
      ]),
    );

    // The damaged backup is named as what could not be replaced; everything else was.
    const watch = watchWrites(rig.dataDir, options);
    await expect(dropOldClockTimes(enc)).rejects.toThrow(/1 could not be replaced/);
    await settled(watch);
    watch.stop();
    expect(watch.findings().map(describeFinding)).toEqual([]);
    const after = await auditDataDir(rig.dataDir, options());
    expect(relsOf(after, "clock-time-in-name")).toEqual([damaged]);
    const asides = readdirSync(join(rig.dataDir, "quarantined-locked"));
    expect(asides).toHaveLength(1);
    expect(asides[0]).toMatch(/^q-[0-9a-f]{16}$/);
    const moved = join(rig.dataDir, "quarantined-locked", asides[0] ?? "");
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
    expect((await auditDataDir(rig.dataDir, options())).map(describeFinding)).toEqual([]);
  }, 60_000);

  it("writes nothing but a process number and a random token into the lock it holds while her key is changed", async () => {
    const rig = await makeRig("astra-zp-lock-", dirs);
    await mkdir(rig.dataDir, { recursive: true });
    const passphrase = "zp-lock-passphrase-not-a-secret";
    const seed = new EncryptedStore({ dataDir: rig.dataDir, passphrase });
    await seed.writeEncrypted("notes.enc", "sealed before key slots");
    await seed.rotateKey(passphrase);
    await rm(join(rig.dataDir, KEY_SLOTS_FILE));

    // The lock is there only while the change runs: it is judged as it is written, and read
    // as often as the loop turns.
    const watch = watchWrites(rig.dataDir, () => ({ dataKeys: [] }));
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
    await settled(watch);
    watch.stop();

    expect(watch.seen()).toContain(KEY_UPGRADE_LOCK_FILE);
    const lockFindings = watch.findings().filter((f) => f.rel === KEY_UPGRADE_LOCK_FILE);
    expect(lockFindings.map(describeFinding)).toEqual([]);
    for (const body of seen) {
      const found = await judgeFile(rig.dataDir, KEY_UPGRADE_LOCK_FILE, Buffer.from(body), {
        dataKeys: [],
      });
      expect(found.map(describeFinding)).toEqual([]);
    }
    expect(existsSync(lock)).toBe(false);
  }, 60_000);

  it("writes the reason for a Safe Mode asked for from the tray as one of her program's codes", async () => {
    const findings = findingsFor("safe-mode");
    const rig = await makeRig("astra-zp-safe-mode-", dirs);
    const first = newDaemon(rig);
    closers.push(() => first.stop());
    const options = (): AuditOptions => ({ dataKeys: dataKeysOf(rig) });
    await first.start();
    const watch = watchWrites(rig.dataDir, options);
    // As the tray's "Restart in Safe Mode" asks it (src/main/index.ts).
    const guard = first.getStartupGuard();
    if (!guard) throw new Error("The daemon did not start its start-up guard.");
    await guard.requestSafeModeNextBoot();
    await first.stop();
    const again = newDaemon(rig);
    closers.push(() => again.stop());
    await again.start();
    await again.stop();
    await settled(watch);
    watch.stop();
    // The file was written, as she was asked, and is what was judged.
    expect(watch.seen()).toContain("startup-state.json");
    const state = JSON.parse(readFileSync(join(rig.dataDir, "startup-state.json"), "utf8")) as {
      safeMode: unknown;
      manualReason: unknown;
    };
    expect(state.safeMode).toBe(true);
    if (!stillPending("safe-mode-reason-is-a-sentence")) expect(state.manualReason).toBe("tray");
    findings.none(watch.findings(), "as Safe Mode was asked for");
    findings.none(await auditDataDir(rig.dataDir, options()), "after a start in Safe Mode");
    findings.allArose();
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
    await daemon.stop();
    const found = await auditDataDir(rig.dataDir, {
      dataKeys: dataKeysOf(rig),
      needles: textNeedles(["CanaryZpGpuNameGharial"]),
    });
    expect(found.map(describeFinding)).toEqual([]);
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
    const found = await auditDataDir(rig.dataDir, {
      dataKeys: dataKeysOf(rig),
      needles: textNeedles(["CanaryZpWorkflowNameGrebe", recorded.id]),
    });
    expect(found.map(describeFinding)).toEqual([]);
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

  it("says why each entry of the closed list may be there, and when each pending fix may go", () => {
    for (const entry of DATA_DIR_LAYOUT) expect(entry.reason.length).toBeGreaterThan(40);
    for (const entry of PENDING_PRODUCT_FIXES) {
      expect(entry.deleteWhen).toMatch(/^Delete when .{40,}\.$/);
      expect(entry.arisesIn.length).toBeGreaterThan(0);
    }
  });

  it("leaves the overnight distillation unwired, since it writes its examples readable into the folder it is given", async () => {
    // Nothing in her program uses it: no file but its own names it. If something starts to,
    // this fails first, and the folder it is given has to be decided: under the data folder,
    // what it writes would have to be sealed.
    const src = join(import.meta.dirname, "..", "src");
    const users = listFiles(src).filter(
      (rel) =>
        /\.[cm]?[jt]sx?$/.test(rel) &&
        rel !== "core/distill.ts" &&
        /SelfDistillationOrchestrator|runOvernightPass/.test(readFileSync(join(src, rel), "utf8")),
    );
    expect(users).toEqual([]);
    // Driven with stand-ins (no model, no training), into a folder of the test's own. Her
    // data folder is the test's too, so nothing here looks at the real one.
    const rig = await makeRig("astra-zp-distill-", dirs);
    const workDir = join(rig.root, "distill");
    const example = "CanaryZpDistillExampleAxolotl";
    const before = process.env["ASTRA_NAVI_DATA_DIR"];
    process.env["ASTRA_NAVI_DATA_DIR"] = rig.dataDir;
    let lessons = "";
    try {
      const result = await new SelfDistillationOrchestrator({
        workDir,
        pythonBin: "/nonexistent/python",
        loraScript: "/nonexistent/train.py",
        baseModelDir: "/nonexistent/model",
        // What the trainer is given to read: the examples, as plain text, in that folder.
        runTrain: async () => {
          lessons = await readFile(join(workDir, "lessons.jsonl"), "utf8");
          return { ok: false, reason: "a stand-in does not train" };
        },
        runEval: () => Promise.resolve({ passRate: 0, honestyRate: 0, injectionPassRate: 0 }),
      }).runOvernightPass({
        window: {
          enabled: true,
          localOnly: true,
          onAcPower: true,
          gameActive: false,
          idleMinutes: 240,
          hour: 3,
          exampleCount: 1,
          minExamples: 1,
        },
        examples: [{ id: "zp-1", text: `<|im_start|>user\n${example}`, spans: [] }],
        baseline: { passRate: 1, honestyRate: 1, injectionPassRate: 1 },
      });
      expect(result.ran).toBe(true);
    } finally {
      if (before === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
      else process.env["ASTRA_NAVI_DATA_DIR"] = before;
    }
    expect(lessons).toContain(example);
  });

  it("leaves only what the closed list allows after a broad use of her, sealed files that open, and no canary or clock time in any byte or name, while she runs and after", async () => {
    const findings = findingsFor("whole");
    const rig = await makeRig("astra-zp-whole-", dirs);
    // Listening on her local socket as well, which a data folder of her own holds.
    await useEmptyHome(rig.root);
    let needles: Needle[] = [
      ...allNeedles({ needles: [] }),
      ...textNeedles([OTHER_ASSISTANT_FOLDER, READABLE_SKILL_TEXT]),
    ];
    const options = (): AuditOptions => ({ dataKeys: dataKeysOf(rig), needles });
    /** Every finding, of every reading, so one run shows them all. */
    const found: { when: string; finding: Finding }[] = [];
    const readings: string[] = [];
    const reading = async (when: string): Promise<void> => {
      readings.push(when);
      for (const finding of await auditDataDirLive(rig.dataDir, options())) {
        found.push({ when, finding });
      }
    };

    // Each file as it is written, from before she starts until she stops.
    const watch = watchWrites(rig.dataDir, options);
    const daemon = newDaemon(rig, { ipc: true });
    closers.push(() => daemon.stop());
    await daemon.start();
    const socket = join(rig.dataDir, "daemon.sock");
    if (process.platform !== "win32" && Buffer.byteLength(socket) <= 96) {
      expect(lstatSync(socket).isSocket()).toBe(true);
    }
    await reading("once she started");
    const exercised = await exerciseDaemon(daemon, rig, { checkpoint: reading });
    needles = [
      ...allNeedles(exercised),
      ...textNeedles([OTHER_ASSISTANT_FOLDER, READABLE_SKILL_TEXT]),
    ];
    // A skill brought over from another assistant; the folder it came from is a canary.
    const imported = (await rpc(daemon, "migration.apply", {
      from: "openclaw",
      sourceDir: await otherAssistantWithASkill(rig.root),
    })) as { importedSkills: { name: string }[] };
    expect(imported.importedSkills.map((skill) => skill.name)).toEqual(["zp-skill"]);
    // The writers that use leaves out: her timers' jobs, records of replies, compiled
    // skills, an MCP server, the CLI's exports, a second program on her.db.
    const unreached = await exerciseUnreached(daemon, rig, { checkpoint: reading });
    expect(unreached.secondOpen.memories).toBeGreaterThan(0);
    await reading("while she runs, after all of it");
    await daemon.stop();
    await settled(watch);
    watch.stop();
    await reading("after she stops");
    // Reading her.db left nothing beside it: what is audited is what she left.
    expect(existsSync(join(rig.dataDir, "her.db-wal"))).toBe(false);
    expect(existsSync(join(rig.dataDir, "her.db-shm"))).toBe(false);
    for (const { when, finding } of watch.findings().map((finding) => ({
      when: "as it was written",
      finding,
    }))) {
      found.push({ when, finding });
    }
    expect(readings.length).toBeGreaterThanOrEqual(8);
    // What the watch saw being written: the files she seals as she goes, at the least.
    const seen = watch.seen();
    for (const name of ["config.enc", "memory.enc", "journal.enc", "conversation.enc"]) {
      expect(seen, name).toContain(name);
    }
    expect(seen.some((rel) => /^snapshots\/s-[0-9a-f]{32}\/files\/t0\.p0$/.test(rel))).toBe(true);

    // The audit saw rows in the tables the exercise fills: an empty table proves nothing.
    const audit = auditHerDb(join(rig.dataDir, "her.db"), { dataKeys: dataKeysOf(rig) });
    for (const table of [
      "turns",
      "turn_words",
      "turn_words_content",
      "turn_words_docsize",
      "turn_words terms",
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
      "memory_words terms",
      "memory_vectors",
      "owner_rules",
      "connector_items",
      "connector_words",
      "sync_tombstones",
      "sync_meta",
      "cost_audit",
      "brought_over",
    ]) {
      expect(audit.checked[table] ?? 0, `rows audited in ${table}`).toBeGreaterThan(0);
    }

    // The walk was over what the exercise is meant to leave: each writer left its file.
    const files = listFiles(rig.dataDir);
    for (const present of unreached.present) {
      expect(
        files.some((rel) => present.test(rel)),
        String(present),
      ).toBe(true);
    }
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
      "agenda.enc",
      "routines.enc",
      SNAPSHOT_KEY_FILE,
      // The sealed record of which skills were imported, made by agent R's change.
      ...(stillPending("imported-skills-readable") ? [] : ["skill-provenance.enc"]),
    ]) {
      expect(top, name).toContain(name);
    }
    expect(top.filter((name) => /^workflow-[0-9a-f]{16}\.enc$/.test(name))).toHaveLength(2);
    expect(top.filter((name) => /^workflow-/.test(name))).toHaveLength(2);
    expect(top.filter((name) => /^fleet-[0-9a-f]{16}\.enc$/.test(name))).toHaveLength(1);
    expect(top).not.toContain("config.json");
    expect(top).not.toContain("notes-export.json");
    expect(top).not.toContain("pairs-export.jsonl");

    // What a restore does with each sealed file at the top of the folder is decided, not
    // left to chance: a backup carries it, or it is this computer's own and stays, or it
    // is one of the two files that are checked by what owns them, or it is her record of
    // replies and what was set aside from it, which a restore takes out (profileBackup.ts).
    const takenOutByARestore = /^(?:traces|training-pairs|training-sft)(?:-\d{10})?\.enc$/;
    const undecided = top.filter(
      (name) =>
        name.endsWith(".enc") &&
        !PROFILE_STATE_FILES.some((known) => known === name) &&
        !keptAcrossRestore(name) &&
        !SELF_CHECKED_SEALED_FILES.has(name) &&
        !takenOutByARestore.test(name),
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
    await reading("after a backup was made of it");

    // And she still has all of it: the same data folder, started again. A settings file
    // left in the folder that she cannot accept is kept sealed, and the file removed.
    await writeFile(
      join(rig.dataDir, "config.json"),
      JSON.stringify({ contextSize: "vast", character: { userAddress: CANARY.rejectedSetting } }),
      { mode: 0o600 },
    );
    const againWatch = watchWrites(rig.dataDir, options);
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
    expect(await readBack(again, exercised)).toEqual(EXPECT_BACK);
    const undone = (await rpc(again, "safety.undo", { snapshotId: exercised.snapshotId })) as {
      ok: boolean;
    };
    expect(undone.ok).toBe(true);
    expect(readFileSync(exercised.overwritten, "utf8")).toBe(`${CANARY.overwrittenText}\n`);
    await reading("while she runs a second time");
    await again.stop();
    await settled(againWatch);
    againWatch.stop();
    for (const finding of againWatch.findings()) {
      found.push({ when: "as it was written, the second time", finding });
    }
    await reading("after a second run");

    for (const when of new Set(found.map((entry) => entry.when))) {
      findings.none(
        found.filter((entry) => entry.when === when).map((entry) => entry.finding),
        when,
      );
    }
    findings.allArose();
  }, 240_000);
});
