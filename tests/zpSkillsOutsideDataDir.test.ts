import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runAgentMigration } from "../src/core/migrationImport.ts";
import { toolVerdict } from "../src/core/permissions.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/** These imports are not about her record of imported skills: nothing records them. */
const recordNowhere = (): Promise<void> => Promise.resolve();

/**
 * The skills the user brings over from another assistant are his own files, readable on
 * purpose (her skill loader reads them from disk). So they are not kept in the data folder,
 * where everything is sealed: they go to `.agents/skills` in her own folder, where his other
 * skills are. That folder holds the instructions she follows, so her own file tools ask
 * before touching it. Skills an older version put in the data folder are moved there at the
 * next start, once, without writing over anything.
 */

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
  home: string;
}

async function makeRig(): Promise<Rig> {
  const root = await mkdtemp(join(tmpdir(), "astra-zp-skills-"));
  tempDirs.push(root);
  const workspace = join(root, "Documents", "Astra-Navi");
  const rig = {
    root,
    dataDir: join(root, "data"),
    workspace,
    skills: join(workspace, ".agents", "skills"),
    home: join(root, "home"),
  };
  // Her skill loader also reads the home folder's skills: never the real user's in a test.
  await mkdir(rig.home, { recursive: true });
  // `os.homedir()` reads HOME, and USERPROFILE on Windows.
  setEnv("HOME", rig.home);
  setEnv("USERPROFILE", rig.home);
  return rig;
}

async function boot(rig: Rig): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: rig.dataDir,
    workspaceDirOverride: rig.workspace,
    cacheDirOverride: join(rig.root, "cache"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "zp-skills-outside-data-dir",
  });
  daemons.push(daemon);
  await daemon.start();
  return daemon;
}

const SKILL_TEXT = "CanaryZpSkillWordsOkapi";
const SKILL_NAME = "zp-okapi-skill";

/** Another assistant's folder with one skill in it, and a file beside the skill. */
async function otherAssistant(root: string): Promise<string> {
  const source = join(root, "openclaw");
  await mkdir(join(source, "skills", SKILL_NAME, "notes"), { recursive: true });
  await writeFile(
    join(source, "skills", SKILL_NAME, "SKILL.md"),
    `---\nname: ${SKILL_NAME}\ndescription: ${SKILL_TEXT} described\n---\n${SKILL_TEXT} in the body.\n`,
  );
  await writeFile(
    join(source, "skills", SKILL_NAME, "notes", "more.md"),
    `${SKILL_TEXT} beside.\n`,
  );
  return source;
}

/** Every file under `dir` (links included, not followed), relative to it. */
function filesUnder(dir: string): string[] {
  const found: string[] = [];
  const walk = (at: string): void => {
    let entries;
    try {
      entries = readdirSync(at, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.push(relative(dir, full));
    }
  };
  walk(dir);
  return found.sort();
}

/** Files under `dir` whose bytes or name hold `text`. */
function holding(dir: string, text: string): string[] {
  return filesUnder(dir).filter((rel) => {
    if (rel.includes(text)) return true;
    const full = join(dir, rel);
    return lstatSync(full).isFile() && readFileSync(full).includes(text);
  });
}

function skillFile(name: string, words: string): string {
  return `---\nname: ${name}\ndescription: ${words}\n---\n${words} in the body.\n`;
}

describe("imported skills, through a running AstraDaemon", () => {
  it("imports a skill into her folder's .agents/skills, where it loads, and leaves neither its words nor its name under the data folder", async () => {
    const rig = await makeRig();
    const daemon = await boot(rig);
    const report = await daemon.applyMigration({
      from: "openclaw",
      sourceDir: await otherAssistant(rig.root),
    });
    expect(report.importedSkills.map((skill) => skill.name)).toEqual([SKILL_NAME]);

    expect(holding(rig.dataDir, SKILL_TEXT)).toEqual([]);
    expect(holding(rig.dataDir, SKILL_NAME)).toEqual([]);
    expect(existsSync(join(rig.dataDir, ".agents"))).toBe(false);
    expect(filesUnder(join(rig.skills, SKILL_NAME))).toEqual([
      ".astra-import-meta.json",
      "SKILL.md",
      join("notes", "more.md"),
    ]);
    const skills = await daemon.listSkills();
    expect(skills.find((skill) => skill.name === SKILL_NAME)).toMatchObject({
      activatable: true,
      untrusted: true,
      tainted: true,
      importedFrom: "openclaw",
    });
  }, 90_000);

  it("has her ask before her own tools read or write the skills she follows, in her folder and in the home folder", async () => {
    const rig = await makeRig();
    const daemon = await boot(rig);
    const brain = daemon.getBrain();
    if (!brain) throw new Error("Expected the daemon's Brain");
    await mkdir(join(rig.skills, "mine"), { recursive: true });
    await writeFile(join(rig.skills, "mine", "SKILL.md"), skillFile("mine", "his own skill"));
    await writeFile(join(rig.workspace, "notes.md"), "an ordinary file of hers");
    const policy = brain.standingPolicy();

    const homeSkills = join(rig.home, ".agents", "skills");
    for (const path of [
      join(rig.skills, "mine", "SKILL.md"),
      join(rig.skills, "new-one", "SKILL.md"),
      join(homeSkills, "theirs", "SKILL.md"),
    ]) {
      const write = await toolVerdict("write_file", { path, content: "rewritten" }, policy);
      expect(write.decision, path).toBe("ask");
      expect(write.decision === "ask" && write.sensitive, path).toBe(true);
      const read = await toolVerdict("read_file", { path }, policy);
      expect(read.decision, path).toBe("ask");
    }
    // The rest of her folder is hers to read and write as before.
    expect(
      (await toolVerdict("read_file", { path: join(rig.workspace, "notes.md") }, policy)).decision,
    ).toBe("allow");
    expect(
      (
        await toolVerdict(
          "write_file",
          { path: join(rig.workspace, "draft.md"), content: "x" },
          policy,
        )
      ).decision,
    ).toBe("allow");
    expect(daemon.getPrivateDirs()).toEqual(expect.arrayContaining([rig.skills, homeSkills]));
  }, 90_000);

  it("never writes an import over a skill of the same name in her folder: that one is skipped and said so", async () => {
    const rig = await makeRig();
    await mkdir(join(rig.skills, SKILL_NAME), { recursive: true });
    const his = skillFile(SKILL_NAME, "his own version");
    await writeFile(join(rig.skills, SKILL_NAME, "SKILL.md"), his);
    const daemon = await boot(rig);
    const source = await otherAssistant(rig.root);

    const preview = await daemon.previewMigration({ from: "openclaw", sourceDir: source });
    expect(preview.importedSkills).toEqual([]);
    expect(preview.skippedSkills).toEqual([{ name: SKILL_NAME, reason: "name-taken" }]);
    expect(preview.plannedWrites).toEqual([]);

    const report = await daemon.applyMigration({ from: "openclaw", sourceDir: source });
    expect(report.importedSkills).toEqual([]);
    expect(report.skippedSkills).toEqual([{ name: SKILL_NAME, reason: "name-taken" }]);
    expect(report.writtenFiles).toEqual([]);
    expect(await readFile(join(rig.skills, SKILL_NAME, "SKILL.md"), "utf8")).toBe(his);
    expect(filesUnder(join(rig.skills, SKILL_NAME))).toEqual(["SKILL.md"]);
    expect(holding(rig.dataDir, SKILL_TEXT)).toEqual([]);
  }, 90_000);

  it("moves the skills an older version kept in the data folder to her folder at the next start, never over one there, and they load, still untrusted", async () => {
    const rig = await makeRig();
    const legacy = join(rig.dataDir, ".agents", "skills");
    // One an older import wrote, its note saying when and from which file.
    const oldText = skillFile("old-import", "CanaryZpOldImportTapir");
    const oldSha = createHash("sha256").update(oldText).digest("hex");
    await mkdir(join(legacy, "old-import", "refs"), { recursive: true });
    await writeFile(join(legacy, "old-import", "SKILL.md"), oldText);
    await writeFile(join(legacy, "old-import", "refs", "guide.md"), "CanaryZpOldGuideTapir");
    await writeFile(
      join(legacy, "old-import", ".astra-import-meta.json"),
      JSON.stringify({
        untrusted: true,
        tainted: true,
        importedFrom: "hermes",
        originFile: "/somewhere/.hermes/skills/old-import/SKILL.md",
        sha256: oldSha,
        importedAt: "2026-11-02T10:11:12.123Z",
      }),
    );
    // One put there by hand, with no note: it was not trusted there, and is not now.
    await mkdir(join(legacy, "by-hand"), { recursive: true });
    await writeFile(join(legacy, "by-hand", "SKILL.md"), skillFile("by-hand", "put there by hand"));
    // One whose name is taken in her folder by one of his own.
    await mkdir(join(legacy, "taken"), { recursive: true });
    await writeFile(join(legacy, "taken", "SKILL.md"), skillFile("taken", "the older one"));
    await mkdir(join(rig.skills, "taken"), { recursive: true });
    const his = skillFile("taken", "his own one");
    await writeFile(join(rig.skills, "taken", "SKILL.md"), his);
    // Not a skill, and a link: neither is hers to move.
    await mkdir(join(legacy, "not-a-skill"), { recursive: true });
    await writeFile(join(legacy, "not-a-skill", "readme.txt"), "something else");
    const elsewhere = join(rig.root, "elsewhere");
    await mkdir(join(elsewhere, "linked"), { recursive: true });
    await writeFile(join(elsewhere, "linked", "SKILL.md"), skillFile("linked", "not hers"));
    await symlink(join(elsewhere, "linked"), join(legacy, "linked"));

    const daemon = await boot(rig);

    expect(await readFile(join(rig.skills, "old-import", "SKILL.md"), "utf8")).toBe(oldText);
    expect(await readFile(join(rig.skills, "old-import", "refs", "guide.md"), "utf8")).toBe(
      "CanaryZpOldGuideTapir",
    );
    // The note says what the loader needs, and no more.
    expect(
      JSON.parse(await readFile(join(rig.skills, "old-import", ".astra-import-meta.json"), "utf8")),
    ).toEqual({ untrusted: true, tainted: true, importedFrom: "hermes", sha256: oldSha });
    expect(existsSync(join(rig.skills, "by-hand", ".astra-import-meta.json"))).toBe(true);
    // His own is untouched; the older one is beside it under a name of its own.
    expect(await readFile(join(rig.skills, "taken", "SKILL.md"), "utf8")).toBe(his);
    expect(
      await readFile(join(rig.skills, "taken.from-data-folder", "SKILL.md"), "utf8"),
    ).toContain("the older one");

    // Nothing of them is left in the data folder but what was not hers to move.
    expect(holding(rig.dataDir, "CanaryZpOldImportTapir")).toEqual([]);
    expect(holding(rig.dataDir, "CanaryZpOldGuideTapir")).toEqual([]);
    expect(filesUnder(legacy)).toEqual(["linked", join("not-a-skill", "readme.txt")]);
    expect(daemon.getLegacyLeftBehind()).toEqual(
      expect.arrayContaining([
        { path: ".agents/skills/linked", why: "link" },
        { path: ".agents/skills/not-a-skill", why: "not-recognised" },
      ]),
    );
    expect(existsSync(join(elsewhere, "linked", "SKILL.md"))).toBe(true);

    const skills = await daemon.listSkills();
    for (const name of ["old-import", "by-hand"]) {
      expect(
        skills.find((skill) => skill.name === name),
        name,
      ).toMatchObject({ activatable: true, untrusted: true, tainted: true });
    }
    expect(skills.find((skill) => skill.name === "old-import")?.importedFrom).toBe("hermes");
    expect(skills.find((skill) => skill.name === "taken")?.dir).toBe(join(rig.skills, "taken"));
  }, 90_000);
});

describe("runAgentMigration", () => {
  it("refuses to write skills under the data folder, even when told to, and writes nothing", async () => {
    const rig = await makeRig();
    await mkdir(rig.dataDir, { recursive: true });
    const source = await otherAssistant(rig.root);
    await expect(
      runAgentMigration({
        from: "openclaw",
        sourceDir: source,
        targetDir: join(rig.dataDir, "inner"),
        dataDir: rig.dataDir,
      }),
    ).rejects.toThrow(/data folder/);
    expect(filesUnder(rig.dataDir)).toEqual([]);
  });

  it("puts skills in her own folder when no target is named", async () => {
    const rig = await makeRig();
    setEnv("ASTRA_NAVI_WORKSPACE", rig.workspace);
    setEnv("ASTRA_NAVI_DATA_DIR", rig.dataDir);
    const report = await runAgentMigration({
      from: "openclaw",
      sourceDir: await otherAssistant(rig.root),
      beforeWrite: recordNowhere,
    });
    expect(report.targetDir).toBe(rig.workspace);
    expect(existsSync(join(rig.skills, SKILL_NAME, "SKILL.md"))).toBe(true);
    expect(existsSync(join(rig.dataDir, ".agents"))).toBe(false);
  });
});
