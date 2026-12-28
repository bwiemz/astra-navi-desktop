import { execFileSync, spawn } from "node:child_process";
import {
  chmod,
  link,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  truncate,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { commandQuestionFacts } from "../src/core/questionFacts.ts";
import { SnapshotUndoManager, type UndoResult } from "../src/core/snapshotUndo.ts";
import { LOOKED_AT_ONCE } from "../src/core/snapshotUndo/helpers.ts";
import type { QuestionFacts } from "../src/shared/questionFacts.ts";
import { PRIVATE_PLACE, undoWords, type UndoOutcome } from "../src/shared/undoWords.ts";
import { undoTold } from "./helpers/undoTold.ts";

const COPY = "Yes. She keeps a copy first.";
const MB = 1024 * 1024;
const CANT_TELL = "I can't tell. Treat it as a no.";

const folders: string[] = [];
afterEach(async () => {
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    // Nothing is taken out of a folder that is closed, not even by its owner.
    if (process.platform === "linux") execFileSync("chmod", ["-R", "u+rwX", folder]);
    await rm(folder, { recursive: true, force: true });
  }
});

/** A file system lets root into everything, whatever a mode says. */
const ORDINARY_USER = process.getuid?.() !== 0;

/** Every name under `root`, byte for byte, with its mode and its contents, or where it leads. */
async function everything(root: string, at = ""): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  const onDisk = (rel: string): Buffer => Buffer.from(rel === "" ? "" : `/${rel}`, "latin1");
  for (const name of await readdir(Buffer.concat([Buffer.from(root), onDisk(at)]), "latin1")) {
    const rel = at === "" ? name : `${at}/${name}`;
    const path = Buffer.concat([Buffer.from(root), onDisk(rel)]);
    const info = await lstat(path);
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isSymbolicLink()) found[rel] = `-> ${await readlink(path)}`;
    else if (info.isDirectory()) {
      found[rel] = `folder ${mode}`;
      Object.assign(found, await everything(root, rel));
    } else found[rel] = `${mode} ${info.isFile() ? await readFile(path, "utf8") : "special"}`;
  }
  return found;
}

/** Her own tools over a real home, with every question answered yes. */
async function herTools(): Promise<{
  home: string;
  workspace: string;
  undo: SnapshotUndoManager;
  run: (command: string) => Promise<string>;
  write: (path: string, content: string) => Promise<string>;
  /** What the last question said. The look at the disk behind it may take 150 ms at most. */
  card: () => QuestionFacts | null;
  /** The same question's answer, however long the look takes on a busy PC. */
  promised: (command: string) => Promise<string>;
  /** The copy that the last change was made with. */
  copy: () => string;
  takeBack: () => Promise<UndoResult>;
}> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "astra-promise-")));
  folders.push(root);
  const home = join(root, "home");
  const workspace = join(home, "workspace");
  await mkdir(join(workspace, "sub", "deep"), { recursive: true });
  await mkdir(join(home, "notes"));
  for (const name of ["a.txt", "b.txt", "a.txt.bak", "sub/in.txt", "sub/deep/d.txt"]) {
    await writeFile(join(workspace, name), `ORIGINAL ${name}\n`);
  }
  await writeFile(join(home, "notes", "far.txt"), "ORIGINAL far\n");
  await symlink("a.txt", join(workspace, "to-a"));
  await symlink(join(home, "notes"), join(workspace, "to-notes"));
  const undo = new SnapshotUndoManager({
    unsealedForTestsOnly: true,
    snapshotRoot: join(root, "copies"),
    home,
    enableNativeSnapshots: false,
  });
  let facts: QuestionFacts | null = null;
  let copy = "";
  const host = {
    policy: () => ({ workspace, home }),
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    audit: () => undefined,
    step: () => 1,
    snapshotsAvailable: (bytes?: number) => undo.assertCanKeepCopies(bytes),
    snapshotBeforeChange: async (
      request: Parameters<NonNullable<ToolHost["snapshotBeforeChange"]>>[0],
    ) => {
      const record = await undo.capturePreChange(request);
      copy = record.snapshotId;
      return record;
    },
    snapshotAfterChange: async (id: string) => void (await undo.recordPostChange(id)),
    ask: (question: { facts?: QuestionFacts }) => {
      facts = question.facts ?? null;
      return Promise.resolve(true);
    },
  } as unknown as ToolHost;
  const tools = createTools(host);
  const call = async (tool: string, input: object): Promise<string> => {
    facts = null;
    copy = "";
    const handler = tools[tool]?.handler as ((input: object) => Promise<unknown>) | undefined;
    // The shell's own `~` is her test home, never the real one.
    const before = process.env["HOME"];
    process.env["HOME"] = home;
    try {
      return String(await handler?.(input));
    } finally {
      if (before === undefined) delete process.env["HOME"];
      else process.env["HOME"] = before;
    }
  };
  return {
    home,
    workspace,
    undo,
    run: (command) => call(TOOLS.runCommand, { command, why: "test" }),
    write: (path, content) => call(TOOLS.writeFile, { path, content }),
    card: () => facts,
    promised: async (command) => {
      const about = { title: "Run this command?" };
      const policy = { workspace, home };
      const limits = { ms: 20_000 };
      const copiesKept = (): Promise<boolean> => Promise.resolve(true);
      const said = await commandQuestionFacts(command, about, { policy, limits, copiesKept });
      return said.undo.text;
    },
    copy: () => copy,
    takeBack: () => undo.undo(copy),
  };
}

const LONG_NAME = `${"n".repeat(251)}.txt`;

/** A folder as it comes from a disc: nothing can be put into it or taken out. */
async function discIn(workspace: string): Promise<void> {
  const inner = join(workspace, "disc", "photos");
  await mkdir(inner, { recursive: true });
  await writeFile(join(inner, "one.jpg"), "photo\n");
  await chmod(inner, 0o555);
  await chmod(join(workspace, "disc"), 0o555);
}

/** The path in `folder` of a name that is not text: `caf\xe9.txt`, as old programs wrote it. */
const notText = (folder: string): Buffer =>
  Buffer.concat([Buffer.from(join(folder, "caf")), Buffer.from([0xe9]), Buffer.from(".txt")]);

describe.runIf(process.platform === "linux")("a promised undo", () => {
  it.each([
    ["a plain file", "echo new > a.txt"],
    ["a name with %20 in it", "echo new > 'tax%202025.txt'"],
    ["a name that decodes to the home folder", "echo new > %7E"],
    ["a name that decodes to a path", "echo new > a%2Fb"],
    ["a name that ends in a space", "echo new > 'end.txt '"],
    ["a name that starts with a space", "cp a.txt ' start.txt'"],
    ["the place itself, not one its name decodes to", "cp a.txt %61.txt && cp b.txt a.txt"],
    ["a folder that is there", "cp a.txt sub"],
    ["a folder that is there, over a file in it", "cp a.txt sub/in.txt && cp sub/in.txt ."],
    ["a new folder", "mkdir fresh"],
    ["new folders on the way", "mkdir -p fresh/one/two"],
    ["a new folder and what is put in it", "mkdir -p fresh/one && cp a.txt b.txt fresh/one"],
    ["a folder copied to a new name", "cp -r sub fresh"],
    ["a new link", "ln -s b.txt fresh"],
    ["a link in place of a file", "ln -sf b.txt a.txt"],
    ["a link put in the folder a link leads to", "ln -sf ../workspace/sub to-notes"],
    ["a link put there although told not to go through links", "ln -sfn ../workspace/sub to-notes/"],
    ["a link put in a folder that is none (-n)", "ln -sfn ../a.txt sub"],
    ["a second name in place of a file", "ln -f b.txt a.txt"],
    ["a link copied over a file (-P)", "cp -P to-a b.txt"],
    ["a link copied over a file (-d)", "cp -d to-a b.txt"],
    ["a link copied over a file (-a)", "cp -a to-a b.txt"],
    ["a link copied over a file (-R)", "cp -R to-notes b.txt"],
    ["a link made by cp", "cp -s ~/notes/far.txt fresh"],
    ["the backup sed names by a *", "sed -i'*.bak' s/ORIGINAL/x/ a.txt"],
    ["the backup sed names by several *", "sed -i'*.*' s/ORIGINAL/x/ a.txt"],
    ["the backup sed names plainly", "sed -i.bak s/ORIGINAL/x/ a.txt"],
    ["a mode", "chmod 600 a.txt"],
    ["a file that is moved", "mv a.txt fresh"],
    ["a file moved over another", "mv -f a.txt b.txt"],
    ["a file that is emptied", "truncate -s 0 a.txt"],
    ["a file behind a link to its folder", "cp a.txt to-notes/far.txt"],
    ["two changes of one place", "echo new > a.txt && chmod 600 a.txt"],
    ["a file with as long a name as there can be", `echo new > ${LONG_NAME}`],
    ["a new folder with folders in it that are closed to writing", "cp -r disc fresh"],
    ["a mode of a file and not of a folder that she makes", "cp a.txt fresh && chmod 600 fresh"],
  ])("takes back %s", async (_what, command) => {
    const her = await herTools();
    await writeFile(join(her.workspace, LONG_NAME), "ORIGINAL long\n");
    await discIn(her.workspace);
    for (const name of ["tax%202025.txt", "%7E", "a%2Fb", "end.txt ", "%61.txt"]) {
      await writeFile(join(her.workspace, name), `ORIGINAL ${name}\n`);
    }
    const before = await everything(her.home);
    expect(await her.promised(command)).toBe(COPY);

    await her.run(command);
    expect(await everything(her.home)).not.toEqual(before);
    expect([COPY, CANT_TELL]).toContain(her.card()?.undo.text);

    const result = await her.takeBack();
    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.restoredPaths.length + result.removedPaths.length).toBeGreaterThan(0);
    expect(await everything(her.home)).toEqual(before);
  });

  it("puts back the text of a file she wrote, whatever its name decodes to", async () => {
    const her = await herTools();
    for (const name of ["tax%202025.txt", "end ", "plain.txt"]) {
      const path = join(her.home, "notes", name);
      await writeFile(path, "MINE\n");
      await her.write(path, "hers\n");
      expect(await readFile(path, "utf8")).toBe("hers\n");
      expect(her.card()?.undo.text).toBe(COPY);
      expect(await her.takeBack()).toMatchObject({ ok: true, restoredPaths: [path] });
      expect(await readFile(path, "utf8")).toBe("MINE\n");
    }
  });

  it("puts back a folder with names in it that start with dots", async () => {
    const her = await herTools();
    for (const name of ["...", "..dots", "..folder/in.txt"]) {
      await mkdir(join(her.workspace, "sub", "..folder"), { recursive: true });
      await writeFile(join(her.workspace, "sub", name), "ORIGINAL dots\n");
    }
    const before = await everything(her.home);
    await her.run("rm -r sub");
    expect(await her.takeBack()).toMatchObject({ ok: true });
    expect(await everything(her.home)).toEqual(before);
  });

  it("gives a file back the date it had with its text", async () => {
    const her = await herTools();
    const old = new Date("2020-01-02T03:04:05Z");
    const places = [join(her.workspace, "a.txt"), join(her.workspace, "sub", "in.txt")];
    for (const place of places) await utimes(place, old, old);
    await her.run("echo new > a.txt && cp a.txt sub/in.txt && cp -r sub/deep sub/fresh");
    expect(await her.takeBack()).toMatchObject({ ok: true });
    for (const place of places) expect((await lstat(place)).mtime).toEqual(old);
    await her.run("rm -r sub");
    expect(await her.takeBack()).toMatchObject({ ok: true });
    expect((await lstat(join(her.workspace, "sub", "in.txt"))).mtime).toEqual(old);
  });

  it.runIf(!ORDINARY_USER)("gives a folder and all in it back to the one it belonged to", async () => {
    const her = await herTools();
    const places = ["", "in.txt", "deep", "deep/d.txt"].map((name) => join(her.workspace, "sub", name));
    const owners = (): Promise<number[]> =>
      Promise.all(places.map(async (place) => (await lstat(place)).uid));
    await her.run("chown -R 1234 sub");
    expect(await owners()).toEqual([1234, 1234, 1234, 1234]);
    expect(await her.takeBack()).toMatchObject({ ok: true });
    expect(await owners()).toEqual([0, 0, 0, 0]);
  });

  it("takes the folders away again that a new file needed", async () => {
    const her = await herTools();
    const before = await everything(her.home);
    await her.write(join(her.workspace, "new", "deeper", "note.md"), "x");
    expect(await her.takeBack()).toMatchObject({ ok: true });
    expect(await everything(her.home)).toEqual(before);
  });

  it("can itself be taken back, links and new folders too", async () => {
    const her = await herTools();
    await discIn(her.workspace);
    for (const command of [
      "ln -sf b.txt a.txt",
      "cp -r sub fresh && ln -s ../a.txt fresh/up",
      "mkdir -p fresh/one",
      "cp -r disc fresh",
    ]) {
      const before = await everything(her.workspace);
      await her.run(command);
      const after = await everything(her.workspace);
      const result = await her.takeBack();
      expect(await everything(her.workspace)).toEqual(before);
      const again = await her.undo.undo(result.preUndoSnapshotId ?? "");
      expect(again, `${command}: ${undoTold(again)}`).toMatchObject({ ok: true });
      expect(await everything(her.workspace)).toEqual(after);
      execFileSync("chmod", ["-R", "u+rwX", her.workspace]);
      execFileSync("chmod", ["-R", "u-w", join(her.workspace, "disc")]);
      await rm(join(her.workspace, "fresh"), { recursive: true, force: true });
      await rm(join(her.workspace, "a.txt"));
      await writeFile(join(her.workspace, "a.txt"), "ORIGINAL a.txt\n");
    }
  });
});

describe.runIf(process.platform === "linux")("no promise is made", () => {
  it.each([
    ["a file with a second name", "echo new > twin.txt"],
    ["a folder that is there and a second name", "cp a.txt sub && cp b.txt twin.txt"],
    ["what a link leads to", "echo new > to-a"],
    ["what a link the line makes leads to", "ln -sf ~/notes/far.txt b.txt && echo new > b.txt"],
    ["what lies behind such a link", "ln -s ~/notes fresh && echo new > fresh/far.txt"],
    ["a copied folder with a link in it that is then written behind", "cp -r linked fresh && echo new > fresh/way/far.txt"],
    ["a backup sed puts somewhere by a *", "sed -i'sub/*' s/ORIGINAL/x/ a.txt"],
    ["a file she may not open any more", "chmod 000 a.txt"],
    ["a pipe", "echo new > pipe"],
    ["a quoted ~", "echo new > '~/far.txt'"],
    ["a private place", "echo new > .env"],
    ["the ways of cp that keep an old copy", "cp -b b.txt a.txt"],
    ["what may go behind a link that the line makes", "ln -s sub fresh && cp --remove-destination b.txt fresh"],
    ["a link put behind another that the line makes", "ln -s sub fresh ; touch b.txt ; ln -s sub fresh"],
    ["a link in place of a link to a folder (-n)", "ln -sfn sub to-notes"],
    ["a link in place of a link to a folder (--no-dereference)", "ln -sf --no-dereference sub to-notes"],
    ["a link in place of a link to a folder (-T)", "ln -sfT sub to-notes"],
    ["a copied folder with a name in it that is not text", "cp -r odd fresh"],
    ["a new folder that is closed to her afterwards", "mkdir fresh && cp a.txt fresh && chmod 600 fresh"],
    ["a new folder with a folder in it that npm fills", "cp -r project fresh"],
  ])("for %s", async (_what, command) => {
    const her = await herTools();
    await mkdir(join(her.workspace, "odd"));
    await writeFile(notText(join(her.workspace, "odd")), "ORIGINAL odd\n");
    await mkdir(join(her.workspace, "project", "node_modules"), { recursive: true });
    await link(join(her.home, "notes", "far.txt"), join(her.workspace, "twin.txt"));
    await mkdir(join(her.workspace, "linked"));
    await symlink(join(her.home, "notes"), join(her.workspace, "linked", "way"));
    if (command.endsWith("pipe")) {
      execFileSync("mkfifo", [join(her.workspace, "pipe")]);
      // Something reads it, or the command would wait for ever.
      spawn("cat", [join(her.workspace, "pipe")], { stdio: "ignore", timeout: 10_000 });
    }
    const before = await everything(her.home);
    expect(await her.promised(command)).toBe(CANT_TELL);
    await her.run(command);
    expect(her.card()?.undo.text).toBe(CANT_TELL);
    if (command.endsWith("pipe")) return;
    // And whatever is undone all the same, it is said how far.
    if (her.copy() === "") return;
    const result = await her.takeBack();
    if (result.ok) expect(await everything(her.home)).toEqual(before);
    else expect(result.skippedPaths.length > 0 || result.partial === true).toBe(true);
  });

  it.runIf(ORDINARY_USER)("for a file she may put another in place of, but not read", async () => {
    for (const command of [
      "cp -f a.txt shut.txt",
      "cp --remove-destination a.txt shut.txt",
      "ln -sf a.txt shut.txt",
      "mv a.txt shut.txt",
    ]) {
      const her = await herTools();
      await writeFile(join(her.workspace, "shut.txt"), "MINE\n");
      await chmod(join(her.workspace, "shut.txt"), 0o000);
      expect(await her.promised(command)).not.toBe(COPY);
      await her.run(command);
      expect(await her.takeBack()).toMatchObject({ ok: false });
    }
  });

  it("names a place no copy was kept of as not put back", async () => {
    const her = await herTools();
    const reply = await her.run("cp b.txt a.txt && cp b.txt to-a && echo KEY > .env");
    expect(reply).toContain("No undo copy was kept of");
    expect(reply).not.toContain(".env;");
    const result = await her.takeBack();
    expect(result.ok).toBe(false);
    expect(await readFile(join(her.workspace, "a.txt"), "utf8")).toBe("ORIGINAL a.txt\n");
    expect(result.skippedPaths).toEqual([
      expect.objectContaining({ path: join(her.workspace, "to-a"), why: "noCopy" }),
      expect.objectContaining({ path: PRIVATE_PLACE, why: "noCopy" }),
    ]);
    expect(undoWords([result])).toBe(
      'Only partly undone: 1 put back. Not as before: "to-a" (there was no copy of it), a private place (there was no copy of it).',
    );
  });

  it("tells of what went behind a link that the command made first", async () => {
    for (const command of [
      "ln -s sub fresh && mv b.txt fresh",
      "ln -s sub fresh ; touch b.txt ; ln -s sub fresh",
    ]) {
      const her = await herTools();
      expect(await her.promised(command)).not.toBe(COPY);
      await her.run(command);
      const result = await her.takeBack();
      expect(result).toMatchObject({
        ok: false,
        skippedPaths: [{ path: join(her.workspace, "fresh"), why: "noCopy" }],
      });
      expect(undoWords([result])).toMatch(/^Only partly undone: \d put back\. Not as before: "fresh"/);
    }
  });

  it("is over once nothing more can come back, and says the same when asked again", async () => {
    const her = await herTools();
    const [b, link] = [join(her.workspace, "b.txt"), join(her.workspace, "to-a")];
    await her.run("echo new | tee b.txt to-a");
    const left = [{ path: link, why: "noCopy" }];
    expect(await her.takeBack()).toMatchObject({
      ok: false,
      finished: true,
      restoredPaths: [b],
      skippedPaths: left,
    });
    const again = await her.takeBack();
    expect(again).toMatchObject({ ok: false, stopped: "already", skippedPaths: left });
    expect(undoWords([again])).toBe(
      'Nothing was undone. Not as before: "to-a" (there was no copy of it).',
    );
  });

  it("does not tell of a place that turned out not to lie behind a link", async () => {
    const her = await herTools();
    await mkdir(join(her.workspace, "links"));
    await symlink("../b.txt", join(her.workspace, "links", "to-b"));
    const before = await everything(her.home);
    // What is copied has a link in it: the new file could have been one, and was not.
    await her.run("cp -r links fresh && echo new > fresh/z.txt");
    expect(await her.takeBack()).toMatchObject({ ok: true, skippedPaths: [] });
    expect(await everything(her.home)).toEqual(before);
    // This one was, whatever stands there afterwards.
    await her.run("cp -r links fresh && echo new > fresh/to-b; rm fresh/to-b; echo x > fresh/to-b");
    const result = await her.takeBack();
    expect(result.ok).toBe(false);
    expect(result.skippedPaths).toMatchObject([
      { path: join(her.workspace, "fresh", "to-b"), why: "noCopy" },
    ]);
  });

  it("looks through a very large folder it keeps no copy of only when it is undone", async () => {
    const her = await herTools();
    const modules = join(her.workspace, "sub", "node_modules");
    await mkdir(modules);
    for (let at = 0; at <= LOOKED_AT_ONCE; at += 1) await writeFile(join(modules, `${at}.js`), "");
    await her.run("cp a.txt sub/in.txt && rm -r sub/deep && mv sub sub2 && mv sub2 sub");
    const record = await her.undo.getSnapshot(her.copy());
    const left = record?.targets.find(({ path }) => path === join(her.workspace, "sub"));
    expect(left?.dirOmittedEntries).toMatchObject([{ path: modules }]);
    expect(left?.dirOmittedEntries?.[0]?.touched).toBeUndefined();
    expect((await her.takeBack()).skippedPaths).toEqual([]);

    await her.run(`chmod -R go-w sub && cp a.txt sub/node_modules/${LOOKED_AT_ONCE}.js`);
    expect((await her.takeBack()).skippedPaths).toMatchObject([{ path: modules, why: "noCopy" }]);
  });

  it("tells of what no copy is kept of in a folder only when it was changed", async () => {
    const her = await herTools();
    const project = join(her.workspace, "project");
    const names = [".git", "node_modules"].map((name) => join(project, name));
    for (const place of [...names, join(her.workspace, "new", "node_modules")]) {
      await mkdir(place, { recursive: true });
      await writeFile(join(place, "text"), place.includes("new") ? "NEW\n" : "OLD\n");
    }
    await writeFile(join(project, "a.txt"), "ORIGINAL project\n");
    const before = await everything(her.home);

    // Of the same length and with the same date, which cp gives it: it is still seen.
    await her.run("cp -rp new/. project");
    const nothing = await her.takeBack();
    expect(nothing).toMatchObject({ ok: false, restoredPaths: [], removedPaths: [] });
    expect(nothing.unchanged).toBeUndefined();
    expect(undoWords([nothing])).toBe(
      'Nothing was undone. Not as before: "node_modules" (there was no copy of it).',
    );
    await writeFile(join(project, "node_modules", "text"), "OLD\n");

    await her.run("chmod -R 700 project");
    const some = await her.takeBack();
    expect(some.ok).toBe(false);
    expect(some.skippedPaths.map(({ path, why }) => [path, why])).toEqual(
      names.map((path) => [path, "noCopy"]),
    );
    expect(undoWords([some])).toMatch(/^Only partly undone: \d put back\. Not as before: "\.git" /);
    for (const name of names) {
      await chmod(name, 0o755);
      await chmod(join(name, "text"), 0o644);
    }
    expect(await everything(her.home)).toEqual(before);

    await her.run("cp a.txt b.txt project");
    expect(await her.takeBack()).toMatchObject({ ok: true });
    expect(await everything(her.home)).toEqual(before);
  });

  it("tells of a file it can't copy because its name is not text", async () => {
    const her = await herTools();
    const odd = join(her.workspace, "odd");
    await mkdir(odd);
    await writeFile(notText(odd), "MINE\n");
    await writeFile(join(odd, "plain.txt"), "ORIGINAL plain\n");
    const before = await everything(her.home);

    await her.run("cp a.txt b.txt odd");
    expect(await her.takeBack()).toMatchObject({ ok: true });
    expect(await everything(her.home)).toEqual(before);

    await her.run("rm -r odd");
    const result = await her.takeBack();
    expect(result).toMatchObject({ ok: false, skippedPaths: [{ why: "noCopy" }] });
    expect(await readFile(join(odd, "plain.txt"), "utf8")).toBe("ORIGINAL plain\n");
    expect(undoWords([result])).toMatch(/^Only partly undone: \d put back\. Not as before: "caf/);
  });

  it("says that the other name of a file keeps the new text", async () => {
    const her = await herTools();
    const far = join(her.home, "notes", "far.txt");
    await link(far, join(her.workspace, "twin.txt"));
    await her.run("echo new > twin.txt");
    const result = await her.takeBack();
    expect(result.ok).toBe(false);
    expect(await readFile(join(her.workspace, "twin.txt"), "utf8")).toBe("ORIGINAL far\n");
    expect(await readFile(far, "utf8")).toBe("new\n");
    expect(result.skippedPaths).toMatchObject([{ why: "otherName" }]);
    // That stays so, however often it is tried, and is never passed over in silence.
    const again = await her.takeBack();
    expect(again).toMatchObject({ ok: false, restoredPaths: [], skippedPaths: result.skippedPaths });
  });

  it("says that a file which had another name comes back as one of its own", async () => {
    const her = await herTools();
    const far = join(her.home, "notes", "far.txt");
    const twin = join(her.workspace, "twin.txt");
    await link(far, twin);
    await her.run("rm twin.txt");
    const result = await her.takeBack();
    expect(await readFile(twin, "utf8")).toBe("ORIGINAL far\n");
    expect((await lstat(far)).nlink).toBe(1);
    expect(result).toMatchObject({ ok: false, skippedPaths: [{ path: twin, why: "ownFile" }] });
    expect(undoWords([result])).toContain(
      '"twin.txt" (it is a file of its own now, no longer one with its other name)',
    );
  });
});

describe.runIf(process.platform === "linux")("what changed since is his", () => {
  it("keeps a new folder with something of his in it, and says so", async () => {
    const her = await herTools();
    await her.run("cp -r sub fresh");
    await writeFile(join(her.workspace, "fresh", "deep", "his.txt"), "his");
    const result = await her.takeBack();
    expect(result).toMatchObject({ ok: false, restoredPaths: [], removedPaths: [] });
    expect(result.skippedPaths).toMatchObject([
      { path: join(her.workspace, "fresh"), why: "holdsHis" },
    ]);
    expect(await readFile(join(her.workspace, "fresh", "in.txt"), "utf8")).toContain("ORIGINAL");
    expect(undoWords([result])).toBe(
      'Nothing was undone. "fresh" is still there, because something else is in it now.',
    );
  });

  it.each([
    ["a file he changed", async (at: string) => writeFile(join(at, "in.txt"), "his")],
    ["a file he took away", async (at: string) => rm(join(at, "in.txt"))],
    ["a link he made", async (at: string) => symlink("in.txt", join(at, "his"))],
    ["a folder he made", async (at: string) => mkdir(join(at, "his"))],
    ["a project he started", async (at: string) => mkdir(join(at, ".git"))],
  ])("keeps a new folder with %s", async (_what, change) => {
    const her = await herTools();
    await her.run("cp -r sub fresh");
    await change(join(her.workspace, "fresh"));
    const before = await everything(her.workspace);
    expect(await her.takeBack()).toMatchObject({ ok: false, removedPaths: [] });
    expect(await everything(her.workspace)).toEqual(before);
  });

  it("keeps a new folder on the way that he has put something into", async () => {
    const her = await herTools();
    await her.write(join(her.workspace, "new", "deeper", "note.md"), "x");
    await writeFile(join(her.workspace, "new", "his.txt"), "his");
    const result = await her.takeBack();
    expect(result.ok).toBe(false);
    expect(await readdir(join(her.workspace, "new"))).toEqual(["his.txt"]);
    expect(result.skippedPaths).toMatchObject([{ path: join(her.workspace, "new") }]);
  });

  it("leaves a link alone that leads elsewhere now, and what it leads to", async () => {
    const her = await herTools();
    const at = join(her.workspace, "a.txt");
    const far = join(her.home, "notes", "far.txt");
    for (const command of ["ln -sf b.txt a.txt", "ln -s b.txt fresh"]) {
      await her.run(command);
      const name = command.endsWith("fresh") ? join(her.workspace, "fresh") : at;
      await unlink(name);
      await symlink(far, name);
      expect(await her.takeBack()).toMatchObject({ ok: false, restoredPaths: [], removedPaths: [] });
      expect(await readlink(name)).toBe(far);
      expect(await readFile(far, "utf8")).toBe("ORIGINAL far\n");
    }
  });

  it("never writes through the link that stands in a file's place", async () => {
    const her = await herTools();
    const far = join(her.home, "notes", "far.txt");
    await her.run("ln -sf ~/notes/far.txt a.txt");
    // He goes on writing through it: that is another file, and it keeps his text.
    await writeFile(far, "his\n");
    expect(await her.takeBack()).toMatchObject({ ok: true });
    expect((await lstat(join(her.workspace, "a.txt"))).isSymbolicLink()).toBe(false);
    expect(await readFile(join(her.workspace, "a.txt"), "utf8")).toBe("ORIGINAL a.txt\n");
    expect(await readFile(far, "utf8")).toBe("his\n");
  });

  it("does not go behind a link that came to stand for a folder on the way", async () => {
    const her = await herTools();
    await her.run("mkdir -p fresh/one && cp a.txt fresh/one/a.txt");
    const away = join(her.home, "away");
    await mkdir(join(away, "one"), { recursive: true });
    await writeFile(join(away, "one", "a.txt"), "ORIGINAL a.txt\n");
    await rm(join(her.workspace, "fresh"), { recursive: true });
    await symlink(away, join(her.workspace, "fresh"));
    const before = await everything(her.home);
    expect(await her.takeBack()).toMatchObject({ ok: false, restoredPaths: [], removedPaths: [] });
    expect(await everything(her.home)).toEqual(before);
  });

  it("keeps a mode and a date that he gave since", async () => {
    const her = await herTools();
    const at = join(her.workspace, "a.txt");
    await her.run("chmod 600 a.txt");
    await chmod(at, 0o640);
    expect(await her.takeBack()).toMatchObject({ ok: false });
    expect((await lstat(at)).mode & 0o777).toBe(0o640);

    const old = new Date("2020-01-02T03:04:05Z");
    await utimes(at, old, old);
    await her.run("touch a.txt");
    expect(await her.takeBack()).toMatchObject({ ok: true });
    expect((await lstat(at)).mtime).toEqual(old);
  });
});

describe.runIf(process.platform === "linux")("the rights he gave since are his", () => {
  it("puts the text back into a file and leaves it its rights, and says so", async () => {
    const her = await herTools();
    const places = [join(her.workspace, "a.txt"), join(her.workspace, "sub", "in.txt")];
    for (const [at, command] of [
      [places[0] ?? "", "echo new > a.txt"],
      [places[1] ?? "", "chmod -R g+w sub && echo new > sub/in.txt"],
    ] as const) {
      const text = await readFile(at, "utf8");
      await her.run(command);
      await chmod(at, 0o600);
      const result = await her.takeBack();
      expect(await readFile(at, "utf8")).toBe(text);
      expect((await lstat(at)).mode & 0o777).toBe(0o600);
      expect(result).toMatchObject({ ok: false, skippedPaths: [{ path: at, why: "rights" }] });
      expect(undoWords([result])).toMatch(
        /^Only partly undone: \d put back\. Not as before: "\w+\.txt" \(it keeps the rights it was given since then\)\.$/,
      );
    }
  });

  it("says nothing of rights that are again as they were before", async () => {
    const her = await herTools();
    await her.run("echo new > a.txt && chmod 600 a.txt");
    await chmod(join(her.workspace, "a.txt"), 0o644);
    expect(await her.takeBack()).toMatchObject({ ok: true });
  });

  it("does not take away what she made once he has given it other rights", async () => {
    const her = await herTools();
    await her.run("cp a.txt fresh.sh");
    await chmod(join(her.workspace, "fresh.sh"), 0o755);
    expect(await her.takeBack()).toMatchObject({ ok: false, removedPaths: [] });

    await her.run("cp -r sub fresh");
    await chmod(join(her.workspace, "fresh", "deep"), 0o700);
    const kept = await everything(her.home);
    const result = await her.takeBack();
    expect(result).toMatchObject({ ok: false, removedPaths: [], skippedPaths: [{ why: "changed" }] });
    expect(await everything(her.home)).toEqual(kept);
  });

  it("keeps a new folder on the way that he has given other rights", async () => {
    const her = await herTools();
    const [fresh, one, two] = ["fresh", "fresh/one", "fresh/one/two"].map((name) =>
      join(her.workspace, name),
    ) as [string, string, string];
    await her.run("mkdir -p fresh/one/two");
    await chmod(fresh, 0o711);
    expect(await her.takeBack()).toMatchObject({
      ok: false,
      removedPaths: [two, one],
      skippedPaths: [{ path: fresh, why: "changed" }],
    });
    expect((await lstat(fresh)).mode & 0o777).toBe(0o711);
  });

  it.runIf(ORDINARY_USER)("does not say he changed a file that she closed herself", async () => {
    const her = await herTools();
    await her.run("echo new > fresh && chmod 000 fresh");
    const result = await her.takeBack();
    expect(result).toMatchObject({ ok: false, skippedPaths: [{ why: "unsafe" }] });
    expect(undoWords([result])).toBe(
      'Nothing was undone. Not as before: "fresh" (it could not be put back safely).',
    );
  });

  it("leaves a folder closed that it opened to take something out, when it stays", async () => {
    const her = await herTools();
    await discIn(her.workspace);
    await her.run("cp -r disc fresh");
    const inner = join(her.workspace, "fresh", "photos");
    const record = await her.undo.getSnapshot(her.copy());
    expect(record?.targets[0]?.dirAfterDirs).toEqual(["photos"]);
    const manager = her.undo as unknown as {
      removeEmptyFolder: (folder: string, skipped: { path: string }[]) => Promise<boolean>;
    };
    vi.spyOn(manager, "removeEmptyFolder").mockImplementation((path, skipped) => {
      skipped.push({ path });
      return Promise.resolve(false);
    });
    expect(await her.takeBack()).toMatchObject({ ok: false });
    expect((await lstat(inner)).mode & 0o777).toBe(0o555);
    expect((await lstat(join(inner, ".."))).mode & 0o777).toBe(0o555);
  });
});

describe.runIf(process.platform === "linux")("an undo that did only a part", () => {
  it("can be finished later, and leaves alone what it put back before", async () => {
    const her = await herTools();
    const [a, b] = [join(her.workspace, "a.txt"), join(her.workspace, "b.txt")];
    const fresh = join(her.workspace, "fresh");
    await her.run("cp sub/in.txt a.txt && echo new > b.txt && mkdir fresh");
    await writeFile(b, "MINE\n");
    const first = await her.takeBack();
    expect(first).toMatchObject({ ok: false, restoredPaths: [a], removedPaths: [fresh] });
    expect(first.skippedPaths).toMatchObject([{ path: b, why: "changed" }]);
    expect(first.finished).toBeUndefined();

    // What came back is his to change, and to have a folder of the same name again.
    await writeFile(a, "MINE TOO\n");
    await mkdir(fresh);
    expect(await her.takeBack()).toMatchObject({ ok: false, skippedPaths: [{ path: b }] });
    await writeFile(b, "new\n");
    expect(await her.takeBack()).toMatchObject({ ok: true, finished: true, restoredPaths: [b] });
    expect(await readFile(a, "utf8")).toBe("MINE TOO\n");
    expect(await readFile(b, "utf8")).toBe("ORIGINAL b.txt\n");
    expect((await lstat(fresh)).isDirectory()).toBe(true);
    expect(await her.takeBack()).toMatchObject({ ok: false, stopped: "already" });
  });

  it("is finished once he put the rest back himself, in a folder too", async () => {
    const her = await herTools();
    const deep = join(her.workspace, "sub", "deep", "d.txt");
    await her.run("cp a.txt b.txt sub && cp a.txt sub/in.txt && cp a.txt sub/deep/d.txt");
    await writeFile(deep, "MINE\n");
    expect(await her.takeBack()).toMatchObject({ ok: false, skippedPaths: [{ path: deep }] });
    await writeFile(deep, "ORIGINAL sub/deep/d.txt\n");
    expect(await her.takeBack()).toMatchObject({ ok: false, unchanged: true, finished: true });
    expect(await her.takeBack()).toMatchObject({ stopped: "already" });
  });

  it("does not make a folder again that it had put back and he took away", async () => {
    const her = await herTools();
    const sub = join(her.workspace, "sub");
    await her.run("rm -r sub && echo new > a.txt");
    await writeFile(join(her.workspace, "a.txt"), "MINE\n");
    expect(await her.takeBack()).toMatchObject({ ok: false, skippedPaths: [{ why: "changed" }] });
    expect((await lstat(sub)).isDirectory()).toBe(true);
    await rm(sub, { recursive: true });
    await her.takeBack();
    await expect(lstat(sub)).rejects.toThrow("ENOENT");
  });
});

describe.runIf(process.platform === "linux")("what an undo has to copy first", () => {
  const roomFor = (undo: SnapshotUndoManager, bytes: number) =>
    vi
      .spyOn(undo as unknown as { roomForCopies: () => Promise<number> }, "roomForCopies")
      .mockResolvedValue(bytes);

  it("takes back a new folder that holds more than a copy from before may", async () => {
    const her = await herTools();
    const project = join(her.workspace, "project");
    await mkdir(project);
    for (let at = 0; at < 501; at += 1) await writeFile(join(project, `${at}.txt`), `${at}\n`);
    const before = await everything(her.home);
    await her.run("cp -r project project-old && echo hers > a.txt");
    expect(await her.takeBack()).toMatchObject({ ok: true, finished: true });
    expect(await everything(her.home)).toEqual(before);
  });

  it("puts the rest back when there is no room to copy one thing, and that one once there is", async () => {
    const her = await herTools();
    const film = join(her.workspace, "film.mkv");
    await writeFile(film, "f".repeat(5_000));
    const before = await everything(her.home);
    await her.run("mkdir fresh && cp film.mkv a.txt fresh && cp sub/in.txt a.txt && cp film.mkv b.txt");
    const full = roomFor(her.undo, 4_000);
    const [a, b] = [join(her.workspace, "a.txt"), join(her.workspace, "b.txt")];
    const fresh = join(her.workspace, "fresh");
    const first = await her.takeBack();
    expect(first).toMatchObject({ ok: false, restoredPaths: [a], removedPaths: [] });
    expect(first.finished).toBeUndefined();
    expect(first.skippedPaths).toMatchObject([
      { path: fresh, why: "noNewCopy" },
      { path: b, why: "noNewCopy" },
    ]);
    expect(undoWords([first])).toBe(
      'Only partly undone: 1 put back. Not as before: "fresh" (no copy of how it is now could be kept first), "b.txt" (no copy of how it is now could be kept first).',
    );
    expect(await readdir(fresh)).toEqual(["a.txt", "film.mkv"]);
    // No half of a copy is kept of what stayed.
    const kept = await her.undo.getSnapshot(first.preUndoSnapshotId ?? "");
    expect(kept?.targets.map((target) => target.path)).toEqual([a]);
    expect(kept?.partial).toBeUndefined();

    full.mockRestore();
    expect(await her.takeBack()).toMatchObject({ ok: true, finished: true });
    expect(await everything(her.home)).toEqual(before);
  });

  it("touches nothing, and keeps no empty copy, when there is room for none of it", async () => {
    const her = await herTools();
    await her.run("cp b.txt a.txt");
    const after = await everything(her.home);
    roomFor(her.undo, 3);
    const result = await her.takeBack();
    expect(result).toMatchObject({ ok: false, stopped: "noNewCopy", restoredPaths: [] });
    expect(undoWords([result])).toBe(
      'Nothing was undone. Not as before: "a.txt" (no copy of how it is now could be kept first).',
    );
    expect(await everything(her.home)).toEqual(after);
    expect((await her.undo.listSnapshots()).map((kept) => kept.snapshotId)).toEqual([her.copy()]);
  });

  it("says yes only where the disk has room for the copy, and some to spare", async () => {
    const her = await herTools();
    const film = join(her.workspace, "film.mp4");
    await writeFile(film, "");
    await truncate(film, 20 * MB);
    const full = roomFor(her.undo, 25 * MB);
    await her.run("echo new > a.txt");
    expect(her.card()?.undo.text).toBe(COPY);
    expect(await her.takeBack()).toMatchObject({ ok: true });
    await her.run("echo new > film.mp4");
    expect(her.card()?.undo.text).toBe(CANT_TELL);
    await truncate(film, 20 * MB);
    full.mockResolvedValue(200 * MB);
    await her.run("echo new > film.mp4");
    expect(her.card()?.undo.text).toBe(COPY);
  });

  it.each([
    ["a file", "cp a.txt fresh", "a.txt"],
    ["what a link leads to", "cp to-a fresh", "a.txt"],
    ["a file another program reads", "cat a.txt > fresh", "a.txt"],
    ["a file in a folder", "cp -r sub fresh", "sub/deep/d.txt"],
  ])("leaves the last copy of %s that he took away himself", async (_what, command, his) => {
    const her = await herTools();
    await her.run(command);
    await unlink(join(her.workspace, his));
    const result = await her.takeBack();
    const fresh = join(her.workspace, command.startsWith("cp -r") ? "fresh/deep/d.txt" : "fresh");
    expect(await readFile(fresh, "utf8"), undoTold(result)).toBe(`ORIGINAL ${his}\n`);
    expect(result.skippedPaths).toMatchObject([{ path: fresh, why: "kept", because: "source" }]);
    expect(undoWords([result])).toMatch(
      /"(fresh|d\.txt)" is still .*, because the file it was copied from is gone or was changed\.$/,
    );
  });

  it.each([
    ["a few megabytes", COPY, "cp 5m.bin fresh"],
    ["a film", CANT_TELL, "cp 300m.bin fresh"],
    ["a film over a file", CANT_TELL, "cp 300m.bin a.txt"],
    ["a film into a new folder", CANT_TELL, "mkdir films && cp 300m.bin films"],
    ["a folder with a film in it", CANT_TELL, "cp -r films fresh"],
    ["a second name for a film", CANT_TELL, "ln 300m.bin fresh"],
    ["several that are too large together", CANT_TELL, "cat 200m.bin 200m.bin > fresh"],
    ["one that is read by <", CANT_TELL, "cat < 300m.bin > fresh"],
    ["one that is read by a program beside another", CANT_TELL, "cat 300m.bin | tee fresh a.txt"],
    ["a device without an end", CANT_TELL, "head -c 5G /dev/zero > fresh"],
    ["the device with nothing in it", COPY, "cat /dev/null > a.txt"],
    ["a link to a film", COPY, "ln -s 300m.bin fresh"],
  ])("promises no undo of more than it surely has room for: %s", async (_what, said, command) => {
    const her = await herTools();
    await mkdir(join(her.workspace, "films"));
    for (const [name, megabytes] of [
      ["5m.bin", 5],
      ["200m.bin", 200],
      ["300m.bin", 300],
      ["films/one.bin", 300],
    ] as const) {
      await writeFile(join(her.workspace, name), "");
      await truncate(join(her.workspace, name), megabytes * 1024 * 1024);
    }
    expect(await her.promised(command)).toBe(said);
  });
});

describe.runIf(process.platform === "linux")("a variable that is set on its own", () => {
  it("leaves open where the rest of the line goes", async () => {
    const her = await herTools();
    await mkdir(join(her.home, "other"));
    await writeFile(join(her.home, "other", "n.txt"), "ORIGINAL other\n");
    const command = `HOME=${join(her.home, "other")} > z.txt; cp a.txt ~/n.txt`;
    expect(await her.promised(command)).toBe(CANT_TELL);
    expect(await her.run(command)).toContain("Undo is unavailable for this command");
    expect(her.copy()).toBe("");
  });

  it("is what leaves it open, and not that there are two commands", async () => {
    const her = await herTools();
    const command = "echo > z.txt; cp a.txt ~/n.txt";
    expect(await her.promised(command)).toBe(COPY);
    await her.run(command);
    expect(await her.takeBack()).toMatchObject({ ok: true });
  });
});

describe.runIf(process.platform === "linux")("nothing put back is never a success", () => {
  it("says so when everything is as it was", async () => {
    const her = await herTools();
    await her.run("cp missing.txt a.txt");
    const result = await her.takeBack();
    expect(result).toMatchObject({ ok: false, unchanged: true, restoredPaths: [], removedPaths: [] });
    expect(undoWords([result])).toBe("There was nothing to undo: everything is as it was before.");
    // It is not used up by that.
    expect(await her.takeBack()).toMatchObject({ ok: false, unchanged: true });
  });

  it("goes on with the other files when one cannot be put back, and can be tried again", async () => {
    const her = await herTools();
    await her.run("cp a.txt sub/in.txt && cp a.txt b.txt");
    const record = await her.undo.getSnapshot(her.copy());
    const copyOf = record?.targets.find((target) => target.path.endsWith("in.txt"))?.backupRelPath;
    expect(copyOf).toBeTruthy();
    const manager = her.undo as unknown as {
      restoreCopy: (...args: unknown[]) => Promise<void>;
    };
    const restore = manager.restoreCopy.bind(her.undo);
    const full = vi
      .spyOn(manager, "restoreCopy")
      .mockImplementation((...args) =>
        String(args[1]) === copyOf ? Promise.reject(new Error("disk full")) : restore(...args),
      );
    const first = await her.takeBack();
    expect(first).toMatchObject({ ok: false, restoredPaths: [join(her.workspace, "b.txt")] });
    expect(first.skippedPaths).toMatchObject([
      { path: join(her.workspace, "sub", "in.txt"), why: "unsafe" },
    ]);
    full.mockRestore();
    expect(await her.takeBack()).toMatchObject({
      ok: true,
      restoredPaths: [join(her.workspace, "sub", "in.txt")],
    });
  });

  it("refuses a record whose new folders are not on the way to its places", async () => {
    const her = await herTools();
    await her.write(join(her.workspace, "new", "note.md"), "x");
    const manifest = join(folders.at(-1) ?? "", "copies", her.copy(), "manifest.json");
    const record = JSON.parse(await readFile(manifest, "utf8")) as { newFolders: string[] };
    expect(record.newFolders).toEqual([join(her.workspace, "new")]);
    const empty = join(her.home, "empty");
    await mkdir(empty);
    await writeFile(manifest, JSON.stringify({ ...record, newFolders: [empty] }));
    expect(await her.takeBack()).toMatchObject({ ok: false, removedPaths: [] });
    expect((await lstat(empty)).isDirectory()).toBe(true);
  });
});

describe("the words for what an undo did", () => {
  const outcome = (more: Partial<UndoOutcome> = {}): UndoOutcome => ({
    ok: false,
    restoredPaths: [],
    removedPaths: [],
    skippedPaths: [],
    ...more,
  });

  it("says yes only for what was put back", () => {
    expect(undoWords([outcome({ ok: true, restoredPaths: ["/a"] })])).toBe(
      "Undone. One file is as before.",
    );
    expect(undoWords([outcome({ ok: true, restoredPaths: ["/a", "/b"] })])).toBe(
      "Undone. 2 files are as before.",
    );
    expect(undoWords([outcome({ ok: true, removedPaths: ["/a"] })])).toBe(
      "Undone. What was new is gone again.",
    );
    expect(undoWords([outcome({ ok: true, restoredPaths: ["/a"], removedPaths: ["/b"] })])).toBe(
      "Undone. One file is as before, and what was new is gone again.",
    );
    for (const nothing of [
      outcome(),
      outcome({ unchanged: true }),
      outcome({ stopped: "already" }),
      outcome({ stopped: "noNewCopy" }),
      outcome({ skippedPaths: [{ path: "/a", why: "noCopy" }] }),
    ]) {
      expect(undoWords([nothing])).not.toMatch(/^Undone|^Only partly/);
    }
    expect(undoWords([])).toBe("Nothing was undone: the copy from before can't be used.");
  });

  it("names what is not as before, three at most, and nothing that hides in a name", () => {
    const skippedPaths = ["a", "b\u202e\nc", 'd"e', "f", "g"].map((name) => ({
      path: `/home/kim/${name}`,
      why: "changed" as const,
    }));
    expect(undoWords([outcome({ restoredPaths: ["/x"], skippedPaths })])).toBe(
      `Only partly undone: 1 put back. Not as before: "a" (changed again since then), "b c" (changed again since then), "d'e" (changed again since then) and 2 more.`,
    );
    expect(undoWords([outcome({ skippedPaths })])).toBe(
      "Nothing was undone: the files were changed again since then.",
    );
  });

  it("does not count a place twice, and speaks of a whole task at once", () => {
    const first = outcome({ ok: true, restoredPaths: ["/a"] });
    expect(undoWords([first, first, outcome({ unchanged: true })])).toBe(
      "Undone. One file is as before.",
    );
    expect(undoWords([outcome({ stopped: "already" }), first])).toBe(
      "Undone. One file is as before.",
    );
    expect(undoWords([first, outcome({ partial: true })])).toBe(
      "Only partly undone: 1 put back. The copy from before did not hold everything.",
    );
    expect(undoWords([outcome({ ok: true, restoredPaths: ["/a"], onlyFolder: true })])).toBe(
      "Undone. One file is as before. What it changed outside its folder, if anything, stays as it is.",
    );
  });
});
