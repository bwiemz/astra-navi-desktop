import { link, mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, join, parse } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TOOLS, type PolicyContext } from "../src/core/permissions.ts";
import {
  commandQuestionFacts,
  toolQuestionFacts,
  type ToolSurroundings,
} from "../src/core/questionFacts.ts";
import { diskOf, NODE_DISK_HOST } from "../src/core/questionFacts/ownDisk.ts";
import { buildActionPreview } from "../src/core/riskRules.ts";
import { SENT, SENT_ALONG, type QuestionFacts } from "../src/shared/questionFacts.ts";
import { standInDisk } from "./helpers/standInDisk.ts";

const STAYS = SENT.nothing.text;
const MAYBE = SENT.fileNotByHer.text;
const CANT_TELL = SENT.unknown.text;
const goesTo = SENT_ALONG.file;

const askedOf = (
  toolName: string,
  path: string,
  around: ToolSurroundings,
): Promise<QuestionFacts> => {
  const input = { path, content: "one line" };
  return toolQuestionFacts(
    {
      toolName,
      input,
      title: "Save this file?",
      detail: path,
      sensitive: false,
      preview: buildActionPreview(toolName, input, {}, around.policy),
    },
    { thinksHere: true, limits: { ms: 5000 }, ...around },
  );
};
const writes = (path: string, around: ToolSurroundings): Promise<QuestionFacts> =>
  askedOf(TOOLS.writeFile, path, around);

const KIM = "C:\\Users\\kim";
const windows = standInDisk({
  platform: "win32",
  drive: "D:\\",
  disks: {
    "C:\\": { dev: 0xaaaa_0001n },
    // The upper half of the number does not always come along.
    "D:\\": { dev: 0x7777_bbbb_0002n },
    "E:\\": { dev: 3n, top: 0n },
    "G:\\": { dev: 0x1983_1116n, top: 2n },
    "P:\\": { dev: 5n, top: 1n },
    "R:\\": { dev: 6n, named: null },
    "S:\\": { named: `${KIM}\\projects` },
    "V:\\": { dev: 7n, top: 0x600n },
    "W:\\": { named: "\\\\dav.example.com@SSL\\DavWWWRoot\\" },
    "Z:\\": { named: "\\\\nas\\home\\" },
    "\\\\nas\\home\\": { dev: 8n },
    "\\\\wsl.localhost\\Ubuntu\\": { dev: 9n },
    "\\\\dav.example.com@SSL\\DavWWWRoot\\": { dev: 10n },
    "C:\\mnt\\second": { dev: 0xbbbb_0002n },
    "C:\\mnt\\google": { dev: 0x1983_1116n, top: 2n },
  },
  folders: [
    `${KIM}\\Astra-Navi`,
    `${KIM}\\Documents\\Astra-Navi`,
    `${KIM}\\OneDrive\\Dokumente`,
    `${KIM}\\OneDrive - Contoso`,
    `${KIM}\\Contoso\\Team - Files`,
    `${KIM}\\Kim Dropbox\\Kim`,
    `${KIM}\\My Drive`,
    `${KIM}\\Nextcloud`,
    `${KIM}\\Box`,
    `${KIM}\\Sync`,
    `${KIM}\\Testdrive`,
    `${KIM}\\projects\\game`,
    `${KIM}\\Pictures`,
    "D:\\data",
    "D:\\x",
    "C:\\Program Files\\App",
  ],
  files: {
    [`${KIM}\\Astra-Navi\\plan.md`]: 1,
    [`${KIM}\\Astra-Navi\\both.md`]: 2,
    [`${KIM}\\Pictures\\old.txt`]: 1,
  },
  links: {
    [`${KIM}\\nas`]: "\\\\nas\\home\\kim",
    [`${KIM}\\docs`]: `${KIM}\\OneDrive\\Dokumente`,
    [`${KIM}\\more`]: "D:\\data",
    [`${KIM}\\Astra-Navi\\out`]: `${KIM}\\Pictures`,
  },
  short: {
    "C:\\PROGRA~1": "C:\\Program Files",
    [`${KIM}\\ONEDRI~1`]: `${KIM}\\OneDrive - Contoso`,
  },
  env: {
    OneDrive: `${KIM}\\OneDrive - Contoso`,
    OneDriveCommercial: `${KIM}\\Contoso`,
    OneDriveConsumer: "",
  },
});
const onWindows: ToolSurroundings = {
  policy: { home: KIM, workspace: `${KIM}\\Astra-Navi` },
  host: windows,
};

const mac = standInDisk({
  platform: "darwin",
  disks: {
    "/": { type: 26 },
    "/Volumes/Work": { type: 26 },
    "/Volumes/STICK": { type: 28 },
    "/Volumes/share": { type: 30 },
    "/Volumes/GoogleDrive": { type: 31 },
  },
  folders: [
    "/Users/kim/Astra",
    "/Users/kim/Documents/Taxes",
    "/Users/kim/Desktop",
    "/Users/kim/Pictures",
    "/Users/kim/Library/Mobile Documents/com~apple~CloudDocs",
    "/Users/kim/Library/CloudStorage/OneDrive-Personal",
    "/Users/kim/Library/CloudStorage/SomethingNew-kim",
    "/private/tmp",
  ],
  links: { "/tmp": "/private/tmp", "/Users/kim/papers": "/Users/kim/Documents" },
});
const onMac: ToolSurroundings = {
  policy: { home: "/Users/kim", workspace: "/Users/kim/Astra" },
  host: mac,
};

describe("is anything sent, for a file she writes on Windows", () => {
  it.each([
    ["her own folder", `${KIM}\\Astra-Navi\\note.txt`, STAYS],
    ["a new folder in it", `${KIM}\\Astra-Navi\\a\\b\\note.txt`, STAYS],
    ["a file of hers that is there", `${KIM}\\Astra-Navi\\plan.md`, STAYS],
    ["the same in small letters", `${KIM.toLowerCase()}\\astra-navi\\plan.md`, STAYS],
    ["the same with forward slashes", "C:/Users/kim/Astra-Navi/note.txt", STAYS],
    ["a file named after a service", `${KIM}\\Astra-Navi\\Dropbox`, STAYS],
    ["the user's own folder", `${KIM}\\note.txt`, MAYBE],
    ["a folder of his", `${KIM}\\Pictures\\old.txt`, MAYBE],
    ["a link out of her own folder", `${KIM}\\Astra-Navi\\out\\note.txt`, MAYBE],
    ["another disk", "D:\\data\\note.txt", MAYBE],
    ["a junction to another disk", `${KIM}\\more\\note.txt`, MAYBE],
    ["no drive, so the current one", "/x/note.txt", MAYBE],
    ["a short name", "C:\\PROGRA~1\\App\\note.txt", MAYBE],
    ["a letter that stands for a folder", "S:\\game\\note.txt", MAYBE],
    ["a folder that is called something with drive", `${KIM}\\Testdrive\\note.txt`, MAYBE],
    ["a name that is a word of its own", `${KIM}\\Box\\note.txt`, MAYBE],
    ["a folder that several services use", `${KIM}\\Sync\\note.txt`, MAYBE],
    ["OneDrive", `${KIM}\\OneDrive\\note.txt`, goesTo("OneDrive")],
    ["a junction into OneDrive", `${KIM}\\docs\\note.txt`, goesTo("OneDrive")],
    ["OneDrive of a company", `${KIM}\\OneDrive - Contoso\\note.txt`, goesTo("OneDrive")],
    ["the same by its short name", `${KIM}\\ONEDRI~1\\note.txt`, goesTo("OneDrive")],
    [
      "a library that OneDrive keeps under the company's name",
      `${KIM}\\Contoso\\Team - Files\\note.txt`,
      goesTo("OneDrive"),
    ],
    ["Dropbox with a name in front", `${KIM}\\Kim Dropbox\\Kim\\note.txt`, goesTo("Dropbox")],
    ["Nextcloud", `${KIM}\\Nextcloud\\new\\note.txt`, goesTo("Nextcloud")],
    ["Google Drive's folder", `${KIM}\\My Drive\\note.txt`, goesTo("Google Drive")],
    ["Google Drive's own drive", "G:\\Můj disk\\note.txt", goesTo("Google Drive")],
    ["the same in a folder", "C:\\mnt\\google\\note.txt", goesTo("Google Drive")],
    ["a stick", "E:\\note.txt", CANT_TELL],
    ["a drive that a program makes up", "P:\\note.txt", CANT_TELL],
    ["a drive that the system has no name for", "R:\\note.txt", CANT_TELL],
    ["a disk with ReFS", "V:\\note.txt", CANT_TELL],
    ["a disk in a folder of another", "C:\\mnt\\second\\note.txt", CANT_TELL],
    ["a letter for a network folder", "Z:\\note.txt", CANT_TELL],
    ["a letter for a web folder", "W:\\note.txt", CANT_TELL],
    ["a link to a network folder", `${KIM}\\nas\\note.txt`, CANT_TELL],
    ["a network folder", "\\\\nas\\home\\note.txt", CANT_TELL],
    ["the same with forward slashes", "//nas/home/note.txt", CANT_TELL],
    ["the same as a device", "\\\\?\\UNC\\nas\\home\\note.txt", CANT_TELL],
    ["a Linux in Windows", "\\\\wsl.localhost\\Ubuntu\\home\\kim\\note.txt", CANT_TELL],
    ["its older name", "\\\\wsl$\\Ubuntu\\home\\kim\\note.txt", CANT_TELL],
    ["the other end of a remote session", "\\\\tsclient\\C\\note.txt", CANT_TELL],
    ["a device's name", `${KIM}\\Astra-Navi\\NUL`, CANT_TELL],
    ["a port with an ending", `${KIM}\\Astra-Navi\\com1.txt`, CANT_TELL],
    ["the folder that a drive was left in", "D:note.txt", CANT_TELL],
    ["a drive that is not there", "Q:\\note.txt", CANT_TELL],
    ["a file under a second name", `${KIM}\\Astra-Navi\\both.md`, CANT_TELL],
  ])("%s", async (_what, path, text) => {
    const { sent } = await writes(path, onWindows);
    expect(sent.text).toBe(text);
    // Amber is only for what is not known at all, so that it is still seen where it stands.
    expect(sent.tone).toBe(text === CANT_TELL ? "care" : "plain");
    expect(sent.answer).toBe(
      text === STAYS ? "no" : text === MAYBE || text === CANT_TELL ? "unknown" : "yes",
    );
  });

  it("says it of her own folder too when that lies on such a disk", async () => {
    const on = (workspace: string): Promise<QuestionFacts> =>
      writes(`${workspace}\\note.txt`, { ...onWindows, policy: { home: KIM, workspace } });
    expect((await on(`${KIM}\\OneDrive\\Dokumente\\Astra-Navi`)).sent.text).toBe(
      goesTo("OneDrive"),
    );
    expect((await on("E:\\Astra-Navi")).sent.text).toBe(CANT_TELL);
    expect((await on("Z:\\Astra-Navi")).sent.text).toBe(CANT_TELL);
    expect((await on("D:\\Astra-Navi")).sent.text).toBe(STAYS);
    // Google Drive takes these along where they are, and nothing about them tells.
    expect((await on(`${KIM}\\Documents\\Astra-Navi`)).sent.text).toBe(MAYBE);
    expect((await on(`${KIM}\\desktop`)).sent.text).toBe(MAYBE);
    expect((await on(`${KIM}\\Documents2`)).sent.text).toBe(STAYS);
  });
});

describe("where a file goes on Windows, with a warning only where a link leads elsewhere", () => {
  it.each([
    ["no drive", "/x/note.txt", "D:\\x"],
    ["the same, written the other way", "\\x\\note.txt", "D:\\x"],
    ["a small drive letter", "d:\\x\\note.txt", "D:\\x"],
    ["forward slashes", "D:/x/note.txt", "D:\\x"],
    ["a short name", "C:\\PROGRA~1\\App\\note.txt", "C:\\Program Files\\App"],
    ["a letter that stands for a folder", "S:\\game\\note.txt", "projects > game"],
    ["his folder in small letters", "c:/users/kim/pictures/note.txt", "Pictures"],
  ])("%s", async (_what, path, place) => {
    const { touches, warnings } = await writes(path, onWindows);
    expect(touches.text).toBe(`"note.txt" in ${place}`);
    expect(warnings).toEqual([]);
  });

  it.each([
    ["a junction", `${KIM}\\more\\note.txt`, "D:\\data", "More leads to another place: D:\\data."],
    [
      "a link in her own folder",
      `${KIM}\\Astra-Navi\\out\\note.txt`,
      "Pictures",
      "Astra-Navi > out leads to another place: Pictures.",
    ],
  ])("%s", async (_what, path, place, warning) => {
    const { touches, warnings } = await writes(path, onWindows);
    expect(touches.text).toBe(`"note.txt" in ${place}`);
    expect(warnings).toEqual([warning]);
  });
});

describe("is anything sent, for a file she writes on a Mac", () => {
  it.each([
    ["her own folder", "/Users/kim/Astra/note.txt", STAYS],
    ["the user's own folder", "/Users/kim/note.txt", MAYBE],
    ["another folder of his", "/Users/kim/Pictures/note.txt", MAYBE],
    ["the documents, which iCloud may take along", "/Users/kim/Documents/note.txt", MAYBE],
    ["another disk of the same kind", "/Volumes/Work/note.txt", MAYBE],
    ["the folder for passing things", "/tmp/note.txt", MAYBE],
    [
      "iCloud Drive",
      "/Users/kim/Library/Mobile Documents/com~apple~CloudDocs/note.txt",
      goesTo("iCloud"),
    ],
    [
      "OneDrive where the system keeps such folders",
      "/Users/kim/Library/CloudStorage/OneDrive-Personal/note.txt",
      goesTo("OneDrive"),
    ],
    [
      "a service that is not known",
      "/Users/kim/Library/CloudStorage/SomethingNew-kim/note.txt",
      MAYBE,
    ],
    ["a stick", "/Volumes/STICK/note.txt", CANT_TELL],
    ["a network folder", "/Volumes/share/note.txt", CANT_TELL],
    ["a drive that a program makes up", "/Volumes/GoogleDrive/note.txt", CANT_TELL],
  ])("%s", async (_what, path, text) => {
    expect((await writes(path, onMac)).sent.text).toBe(text);
  });

  it("never says no in the documents, not even in her own folder there", async () => {
    const workspace = "/Users/kim/Documents/Astra-Navi";
    const there = { ...onMac, policy: { home: "/Users/kim", workspace } };
    expect((await writes(`${workspace}/note.txt`, there)).sent.text).toBe(MAYBE);
    expect((await writes(`${workspace.toUpperCase()}/note.txt`, there)).sent.answer).not.toBe("no");
  });

  it.runIf(process.platform !== "win32")("says the same on Linux, where a folder can be shared as well", async () => {
    const names = ["Documents/Astra-Navi", "Dokumente/Astra-Navi", "Astra-Navi"];
    const host = standInDisk({
      platform: "linux",
      disks: { "/": { type: 0xef53 } },
      folders: [...names.map((name) => `/home/kim/${name}`), "/srv/astra"],
    });
    const write = async (workspace: string): Promise<string> => {
      const around = {
        host,
        policy: { home: "/home/kim", workspace },
        thinksHere: true,
        searchPath: "/usr/bin",
        limits: { ms: 5000 },
      };
      const about = { title: "Run this command?" };
      return (await commandQuestionFacts(`echo hi > ${workspace}/note.txt`, about, around)).sent.text;
    };
    // In Documents, by whatever name, somebody may have a program that copies all of it.
    expect(await write("/home/kim/Documents/Astra-Navi")).toBe(SENT.changeNotByHer.text);
    expect(await write("/home/kim/Dokumente/Astra-Navi")).toBe(SENT.changeNotByHer.text);
    expect(await write("/home/kim/Astra-Navi")).toBe(STAYS);
    expect(await write("/srv/astra")).toBe(STAYS);
  });

  it.runIf(process.platform !== "win32")("tells of a command what it does to files", async () => {
    const searchPath = "/usr/bin";
    const sentBy = async (command: string): Promise<string> => {
      const about = { title: "Run this command?" };
      const around = { ...onMac, thinksHere: true, searchPath, limits: { ms: 5000 } };
      return (await commandQuestionFacts(command, about, around)).sent.text;
    };
    expect(await sentBy("rm ~/Pictures/old.txt")).toBe(STAYS);
    expect(await sentBy("rm ~/Documents/Taxes/old.txt")).toBe(SENT.changeNotByHer.text);
    expect(await sentBy("rm ~/papers/old.txt")).toBe(SENT.changeNotByHer.text);
    expect(await sentBy("cat ~/Documents/Taxes/old.txt")).toBe(CANT_TELL);
    expect(await sentBy("echo hi > note.txt")).toBe(STAYS);
    expect(await sentBy("mv note.txt /Volumes/share/note.txt")).toBe(CANT_TELL);
  });
});

describe("what she reads and what she writes, where her brain is not on this PC", () => {
  it("says that a file she writes tells her brain nothing new, and one she reads does", async () => {
    const here = `${KIM}\\Astra-Navi\\plan.md`;
    const at = (tool: string, path: string, thinksHere: boolean): Promise<QuestionFacts> =>
      askedOf(tool, path, { ...onWindows, thinksHere });
    expect((await at(TOOLS.writeFile, here, false)).sent).toMatchObject(SENT.nothingNew);
    expect((await at(TOOLS.writeFile, `${KIM}\\note.txt`, false)).sent.text).toBe(MAYBE);
    expect((await at(TOOLS.writeFile, "Z:\\note.txt", false)).sent.text).toBe(CANT_TELL);
    expect((await at(TOOLS.readFile, here, false)).sent).toMatchObject(SENT.brain);
    expect((await at(TOOLS.readFile, here, true)).sent.text).toBe(STAYS);
    expect((await at(TOOLS.readFile, "Z:\\plan.md", true)).sent.text).toBe(CANT_TELL);
  });
});

describe("on this machine", () => {
  const made: string[] = [];
  afterEach(async () => {
    while (made.length > 0) await rm(made.pop() ?? "", { recursive: true, force: true });
  });
  async function realFolder(): Promise<{ home: string; policy: PolicyContext }> {
    const home = await realpath(await mkdtemp(join(tmpdir(), "astra-disk-")));
    made.push(home);
    await mkdir(join(home, "hers"));
    await mkdir(join(home, "notes"));
    return { home, policy: { home, workspace: join(home, "hers") } };
  }

  it("finds a file named alone in her own folder, as the tool does", async () => {
    const { policy } = await realFolder();
    const { touches, sent, undo } = await writes("note.txt", {
      policy,
      copiesKept: () => Promise.resolve(true),
    });
    expect(touches.text).toBe('"note.txt" in hers');
    expect(undo.answer).toBe("yes");
    expect(sent.text).toBe(STAYS);
  });

  it("is calm about a file beside it, and never says no there", async () => {
    const { home, policy } = await realFolder();
    expect((await writes(join(home, "notes", "note.txt"), { policy })).sent.text).toBe(MAYBE);
    await mkdir(join(home, "Dropbox"));
    expect((await writes(join(home, "Dropbox", "note.txt"), { policy })).sent.text).toBe(
      goesTo("Dropbox"),
    );
    await writeFile(join(home, "notes", "one.txt"), "x");
    await link(join(home, "notes", "one.txt"), join(home, "hers", "two.txt"));
    expect((await writes(join(home, "hers", "two.txt"), { policy })).sent.text).toBe(CANT_TELL);
  });

  it.runIf(process.platform === "win32")(
    "knows a real Windows disk, whatever way its folder is written",
    async () => {
      const { home, policy } = await realFolder();
      const { root } = parse(home);
      // The number that the whole rule stands on.
      expect((await stat(root, { bigint: true })).ino).toBe(0x5000000000005n);
      expect(await diskOf(join(home, "not", "there"), NODE_DISK_HOST)).toEqual({
        own: true,
        service: null,
      });
      expect((await diskOf(homedir(), NODE_DISK_HOST)).own).toBe(true);
      for (const folder of [
        home,
        home.toLowerCase(),
        home.replaceAll("\\", "/"),
        // As the system gives it, which on a build machine is the short name.
        join(tmpdir(), basename(home)),
      ]) {
        const seen = await writes(join(folder, "hers", "note.txt"), { policy });
        expect(seen.sent.text, folder).toBe(STAYS);
        expect(seen.touches.text, folder).toBe('"note.txt" in hers');
        expect(seen.warnings, folder).toEqual([]);
      }
      const noDrive = home.slice(root.length - 1);
      if (root.toLowerCase() === parse(process.cwd()).root.toLowerCase()) {
        expect((await writes(join(noDrive, "hers", "note.txt"), { policy })).warnings).toEqual([]);
      }
    },
  );

  it.runIf(process.platform === "win32")("warns of a real junction, and only of that", async () => {
    const { home, policy } = await realFolder();
    await symlink(join(home, "notes"), join(home, "hers", "way"), "junction");
    const seen = await writes(join(home, "hers", "way", "note.txt"), { policy });
    expect(seen.warnings).toEqual(["Hers > way leads to another place: notes."]);
    expect(seen.touches.text).toBe('"note.txt" in notes');
    expect(seen.sent.text).toBe(MAYBE);
    expect((await writes(join(home, "hers", "nul"), { policy })).sent.text).toBe(CANT_TELL);
  });
});
