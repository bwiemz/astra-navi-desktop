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
import type { QuestionFacts } from "../src/shared/questionFacts.ts";
import { PRIVATE_PLACE, undoWords, type UndoOutcome } from "../src/shared/undoWords.ts";

const COPY = "Yes. She keeps a copy first.";
const CANT_TELL = "I can't tell. Treat it as a no.";

const folders: string[] = [];
afterEach(async () => {
  while (folders.length > 0) await rm(folders.pop() ?? "", { recursive: true, force: true });
});

/** Every name under `root` with its mode and its contents, or where it leads. */
async function everything(root: string, at = ""): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const name of await readdir(join(root, at))) {
    const rel = at === "" ? name : `${at}/${name}`;
    const path = join(root, rel);
    const info = await lstat(path);
    const mode = (info.mode & 0o7777).toString(8);
    if (info.isSymbolicLink()) found[rel] = `-> ${await readlink(path)}`;
    else if (info.isDirectory()) {
      found[rel] = `folder ${mode}`;
      Object.assign(found, await everything(root, rel));
    } else found[rel] = `${mode} ${await readFile(path, "utf8")}`;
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
    snapshotsAvailable: () => undo.assertCanKeepCopies(),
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

describe.runIf(process.platform === "linux")("a promised undo", () => {
  it.each([
    ["a plain file", "echo new > a.txt"],
    ["a name with %20 in it", "echo new > 'tax%202025.txt'"],
    ["a name that decodes to the home folder", "echo new > %7E"],
    ["a name that decodes to a path", "echo new > a%2Fb"],
    ["a name that ends in a space", "echo new > 'end.txt '"],
    ["a name that starts with a space", "cp a.txt ' start.txt'"],
    ["the place itself, not one its name decodes to", "cp a.txt %61.txt && cp b.txt a.txt"],
    ["a new folder", "mkdir fresh"],
    ["new folders on the way", "mkdir -p fresh/one/two"],
    ["a new folder and what is put in it", "mkdir -p fresh/one && cp a.txt b.txt fresh/one"],
    ["a folder copied to a new name", "cp -r sub fresh"],
    ["a new link", "ln -s b.txt fresh"],
    ["a link in place of a file", "ln -sf b.txt a.txt"],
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
    ["a file behind a link to its folder", "cp a.txt to-notes/far.txt"],
    ["two changes of one place", "echo new > a.txt && chmod 600 a.txt"],
  ])("takes back %s", async (_what, command) => {
    const her = await herTools();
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

  it("takes the folders away again that a new file needed", async () => {
    const her = await herTools();
    const before = await everything(her.home);
    await her.write(join(her.workspace, "new", "deeper", "note.md"), "x");
    expect(await her.takeBack()).toMatchObject({ ok: true });
    expect(await everything(her.home)).toEqual(before);
  });

  it("can itself be taken back, links and new folders too", async () => {
    const her = await herTools();
    for (const command of [
      "ln -sf b.txt a.txt",
      "cp -r sub fresh && ln -s ../a.txt fresh/up",
      "mkdir -p fresh/one",
    ]) {
      const before = await everything(her.workspace);
      await her.run(command);
      const after = await everything(her.workspace);
      const result = await her.takeBack();
      expect(await everything(her.workspace)).toEqual(before);
      expect(await her.undo.undo(result.preUndoSnapshotId ?? "")).toMatchObject({ ok: true });
      expect(await everything(her.workspace)).toEqual(after);
      await rm(join(her.workspace, "fresh"), { recursive: true, force: true });
      await rm(join(her.workspace, "a.txt"));
      await writeFile(join(her.workspace, "a.txt"), "ORIGINAL a.txt\n");
    }
  });
});

describe.runIf(process.platform === "linux")("no promise is made", () => {
  it.each([
    ["a file with a second name", "echo new > twin.txt"],
    ["a folder that is there", "cp a.txt sub"],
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
  ])("for %s", async (_what, command) => {
    const her = await herTools();
    await link(join(her.home, "notes", "far.txt"), join(her.workspace, "twin.txt"));
    await mkdir(join(her.workspace, "linked"));
    await symlink(join(her.home, "notes"), join(her.workspace, "linked", "way"));
    if (command.endsWith("pipe")) {
      execFileSync("mkfifo", [join(her.workspace, "pipe")]);
      // Something reads it, or the command would wait for ever.
      spawn("cat", [join(her.workspace, "pipe")], { stdio: "ignore", timeout: 10_000 });
    }
    expect(await her.promised(command)).toBe(CANT_TELL);
    await her.run(command);
    expect(her.card()?.undo.text).toBe(CANT_TELL);
    if (command.endsWith("pipe")) return;
    // And whatever is undone all the same, it is said how far.
    if (her.copy() === "") return;
    const before = await everything(her.home);
    const result = await her.takeBack();
    if (result.ok) expect(await everything(her.home)).not.toEqual(before);
    else expect(result.skippedPaths.length > 0 || result.partial === true).toBe(true);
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
      { path: join(her.workspace, "fresh", "deep", "his.txt"), why: "changed" },
    ]);
    expect(await readFile(join(her.workspace, "fresh", "in.txt"), "utf8")).toContain("ORIGINAL");
    expect(undoWords([result])).toBe(
      "Nothing was undone: the files were changed again since then.",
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
