/**
 * On Windows, looking up a network path (`\\host\share\...`) on disk makes the system reach
 * out to that machine and offer it the account's sign-in. A command or a file she proposes
 * is judged before anyone is asked about it, so judging it must never look such a path up,
 * in any spelling and by any route (a link that leads there, `..`, a drive mapped to a
 * share, her folder or the home folder on one): that would hand the user's sign-in to
 * whatever machine the command names, unasked. Such a path is not known, so it is asked
 * about every time, and a yes to it is never remembered.
 *
 * Every function of `node:fs`, `node:fs/promises` and `node:child_process` is watched while
 * the judging runs, the synchronous ones included (a judging step once looked a share up
 * with `lstatSync` while only the asynchronous calls were watched).
 */
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { PathHost } from "../src/core/pathIdentity.ts";

const watch = vi.hoisted(() => {
  interface Call {
    module: string;
    name: string;
    paths: string[];
  }
  const state = { on: false, calls: [] as Call[] };
  const pathsIn = (args: readonly unknown[]): string[] =>
    args.flatMap((arg) => {
      if (typeof arg === "string") return [arg];
      if (arg instanceof URL) return [arg.href];
      if (Buffer.isBuffer(arg)) return [arg.toString("utf8")];
      return [];
    });
  const wrapFunction = (
    module: string,
    name: string,
    real: (...args: unknown[]) => unknown,
  ): ((...args: unknown[]) => unknown) => {
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      if (state.on) state.calls.push({ module, name, paths: pathsIn(args) });
      return Reflect.apply(real, this, args);
    };
    for (const key of Reflect.ownKeys(real)) {
      if (key === "length" || key === "name" || key === "prototype") continue;
      const descriptor = Object.getOwnPropertyDescriptor(real, key);
      if (!descriptor) continue;
      // `realpathSync.native` and `realpath.native` are watched as well.
      if (key === "native" && typeof descriptor.value === "function") {
        descriptor.value = wrapFunction(
          module,
          `${name}.native`,
          descriptor.value as (...args: unknown[]) => unknown,
        );
      }
      Object.defineProperty(wrapped, key, descriptor);
    }
    return wrapped;
  };
  const wrapModule = (module: string, real: Record<string, unknown>): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(real)) {
      if (key === "default") continue;
      // Classes (`Stats`, `Dirent`, `ChildProcess`) are left as they are.
      out[key] =
        typeof value === "function" && /^[a-z]/.test(key)
          ? wrapFunction(module, key, value as (...args: unknown[]) => unknown)
          : value;
    }
    if (typeof real["promises"] === "object" && real["promises"] !== null) {
      out["promises"] = wrapModule(
        `${module}.promises`,
        real["promises"] as Record<string, unknown>,
      );
    }
    out["default"] = out;
    return out;
  };
  return { state, wrapModule };
});

vi.mock("node:fs", async (importOriginal) =>
  watch.wrapModule("fs", await importOriginal<Record<string, unknown>>()),
);
vi.mock("node:fs/promises", async (importOriginal) =>
  watch.wrapModule("fs/promises", await importOriginal<Record<string, unknown>>()),
);
vi.mock("node:child_process", async (importOriginal) =>
  watch.wrapModule("child_process", await importOriginal<Record<string, unknown>>()),
);

const pathIdentity = await import("../src/core/pathIdentity.ts");
const riskRules = await import("../src/core/riskRules.ts");
const { gitRunsProgramIn, isReadOnlyCommandIn } = await import("../src/core/shell.ts");
const { gitHooksIn, gitRepositoryRunsPrograms, isInGitControlArea } =
  await import("../src/core/gitRepoSafety.ts");
const { commandEffect, toolVerdict, TOOLS } = await import("../src/core/permissions.ts");
const exclusion = await import("../src/core/exclusionPolicy.ts");
const { DataRoutingPolicy } = await import("../src/core/dataRoutingPolicy.ts");
const { canonicalizeGrantPathSync } = await import("../src/core/capabilityGrants.ts");
const { LocalApiServer } = await import("../src/core/localApiServer.ts");

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");

type Verdict = Awaited<ReturnType<typeof toolVerdict>>;
/** Whether a yes to this may be remembered; undefined for a call let through. */
const rememberable = (verdict: Verdict | undefined): boolean | undefined =>
  verdict?.decision === "ask" ? verdict.rememberable : undefined;

// 198.51.100.0/24 is set aside for documentation; nothing is reached either way.
const HOST = "198.51.100.7";
/**
 * A name on another machine as `resolvePath` gives it: `//host/...`, or the drive mapped to the
 * home share. In the system's own separators: on Windows itself `\\host\...`, never a device
 * form (`\\?\`, `\\.\`).
 */
const NAMED_REMOTE = realPlatform?.value === "win32" ? /^(?:\\\\(?![?.]\\)|h:)/i : /^(?:\/\/|h:)/i;
let root = "";
/** Local links whose targets are on another machine: a lookup through one reaches it. */
let linkToShare = "";
let linkToDevicePath = "";
let pathDirOnShare = "";
let local = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "astra-network-paths-"));
  local = join(root, "local");
  mkdirSync(join(local, "a"), { recursive: true });
  writeFileSync(join(local, "plain.txt"), "here");
  // Each with its type: on Windows a link made with none has its target looked up to choose
  // between a file link and a folder link, and these targets are on another machine.
  linkToShare = join(root, "link-to-share");
  symlinkSync(`\\\\${HOST}\\share`, linkToShare, "dir");
  linkToDevicePath = join(root, "link-to-device-path");
  symlinkSync(`\\\\?\\UNC\\${HOST}\\share`, linkToDevicePath, "dir");
  pathDirOnShare = join(root, "tools-on-share");
  symlinkSync(`//${HOST}/tools`, pathDirOnShare, "dir");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  watch.state.calls.length = 0;
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  vi.stubEnv("PATH", "C:\\Windows\\System32");
  // A home folder kept on a share and mapped to a drive letter, as a domain sets it up.
  vi.stubEnv("HOMEDRIVE", "H:");
  vi.stubEnv("HOMESHARE", `\\\\${HOST}\\home\\someone`);
});

afterEach(() => {
  watch.state.on = false;
  vi.unstubAllEnvs();
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
});

/** Lookups that reach another machine: a network spelling, the mapped drive, or through a link. */
function networkLookups(): string[] {
  const links = [linkToShare, linkToDevicePath, pathDirOnShare].map((link) =>
    link.replace(/\\/g, "/"),
  );
  // These two read a link itself, not what it leads to.
  const readsTheLinkOnly = /^(?:lstat|lstatSync|readlink|readlinkSync)$/;
  const found: string[] = [];
  for (const call of watch.state.calls) {
    if (call.module === "child_process") {
      found.push(`${call.module}.${call.name}(${call.paths.join(", ")})`);
      continue;
    }
    for (const path of call.paths) {
      const slashed = path.replace(/\\/g, "/");
      const remote =
        /^\/\//.test(slashed) ||
        /^\/\?\?\//.test(slashed) ||
        /^h:/i.test(slashed) ||
        links.some(
          (link) =>
            slashed.startsWith(`${link}/`) ||
            (slashed === link && !readsTheLinkOnly.test(call.name)),
        );
      if (remote) found.push(`${call.module}.${call.name}(${path})`);
    }
  }
  return found;
}

/** Runs `judge` with every lookup watched; what reached another machine is returned. */
async function lookupsWhile(judge: () => unknown): Promise<string[]> {
  watch.state.calls.length = 0;
  watch.state.on = true;
  try {
    await judge();
  } finally {
    watch.state.on = false;
  }
  return networkLookups();
}

const workspace = (): string => local;
const ctx = (): { workspace: string; home: string } => ({
  workspace: workspace(),
  home: join(root, "home"),
});

/** Every spelling of a file on another machine that a path given to a tool may take. */
const networkFiles = (): string[] => [
  `\\\\${HOST}\\share\\notes.txt`,
  `//${HOST}/share/notes.txt`,
  `\\/${HOST}/share/notes.txt`,
  `\\\\?\\UNC\\${HOST}\\share\\notes.txt`,
  `\\\\.\\UNC\\${HOST}\\share\\notes.txt`,
  `\\??\\UNC\\${HOST}\\share\\notes.txt`,
  `file://${HOST}/share/notes.txt`,
  `file:////${HOST}/share/notes.txt`,
  // The drive the domain mapped to the home share.
  "H:\\notes.txt",
  // A local name that leads there through a link, through `..`, or is the link itself.
  `${linkToShare}\\notes.txt`,
  `${linkToShare}/notes.txt`,
  linkToShare,
  `${linkToDevicePath}/notes.txt`,
  `${local}/a/../../link-to-share/notes.txt`,
];

describe("judging a path on Windows", () => {
  it("names a network path without looking it up, in every spelling and through links", async () => {
    for (const path of networkFiles()) {
      // The layers below the rules are given paths, never file URIs: the rules decode those.
      const plain = riskRules.decodeFileUriInput(path);
      const lookups = await lookupsWhile(async () => {
        await riskRules.canonical(path);
        await riskRules.resolvePath(path, ctx());
        riskRules.isInside(path, local);
        riskRules.isInside(local, path);
        riskRules.isSamePath(path, local);
        riskRules.isPrivatePath(path, { ...ctx(), privateDirs: [local] });
        riskRules.isBroadPath(path, ctx().home);
        riskRules.globOverlapsStartupPersistence(`${path}/**`, ctx());
        pathIdentity.canonicalNameSync(plain.replace(/\\/g, "/"));
        pathIdentity.nativeNameSync(plain.replace(/\\/g, "/"));
        await pathIdentity.nativeName(plain);
        await isInGitControlArea(plain);
        await gitRepositoryRunsPrograms(plain);
        await gitHooksIn(plain);
      });
      expect({ path, lookups }).toEqual({ path, lookups: [] });
      expect({ path, named: await riskRules.resolvePath(path, ctx()) }).toEqual({
        path,
        named: expect.stringMatching(NAMED_REMOTE),
      });
    }
  });

  it("knows which names are on another machine, and leaves local ones alone", () => {
    for (const path of networkFiles().filter((path) => !path.startsWith("file:"))) {
      expect({ path, remote: pathIdentity.leadsToAnotherMachineSync(path) }).toEqual({
        path,
        remote: true,
      });
    }
    for (const path of [join(local, "plain.txt"), join(local, "missing", "x"), "C:\\Users\\x"]) {
      expect({ path, remote: pathIdentity.leadsToAnotherMachineSync(path) }).toEqual({
        path,
        remote: false,
      });
    }
    // With the current folder on a share, a name without a drive is there too.
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(`\\\\${HOST}\\share\\work`);
    try {
      expect(pathIdentity.leadsToAnotherMachineSync("\\notes.txt")).toBe(true);
      expect(pathIdentity.leadsToAnotherMachineSync("notes.txt")).toBe(true);
      expect(pathIdentity.leadsToAnotherMachineSync("C:\\Users\\x")).toBe(false);
    } finally {
      cwd.mockRestore();
    }
    // Elsewhere `//` is an ordinary local folder. Asked of another system through a PathHost:
    // the real host's system is fixed as the module loads, so on a real Windows PC standing in
    // `process.platform` leaves it Windows.
    const linuxHost: PathHost = { ...pathIdentity.NODE_PATH_HOST, platform: "linux", path: posix };
    expect(pathIdentity.leadsToAnotherMachineSync(`//${HOST}/share`, linuxHost)).toBe(false);
    // Off Windows, the real host says the same once the run is no longer standing in Windows.
    if (realPlatform?.value !== "win32") {
      Object.defineProperty(process, "platform", { value: "linux", configurable: true });
      expect(pathIdentity.leadsToAnotherMachineSync(`//${HOST}/share`)).toBe(false);
    }
  });

  it("asks every time about a file tool given a path on another machine, and looks nothing up", async () => {
    for (const path of networkFiles()) {
      const calls: [string, Record<string, unknown>][] = [
        [TOOLS.readFile, { path }],
        [TOOLS.writeFile, { path, content: "x" }],
        [TOOLS.findFiles, { folder: path }],
        [TOOLS.open, { target: path }],
        [TOOLS.phone, { action: "send_file", path }],
        ["plugin:demo:read", { path }],
      ];
      for (const [tool, input] of calls) {
        let verdict: Verdict | undefined;
        const lookups = await lookupsWhile(async () => {
          verdict = await toolVerdict(tool, input, ctx());
        });
        expect({ tool, path, lookups }).toEqual({ tool, path, lookups: [] });
        expect({
          tool,
          path,
          decision: verdict?.decision,
          remembered: rememberable(verdict),
        }).toEqual({ tool, path, decision: "ask", remembered: false });
      }
    }
  });

  it("does not look up a path on another machine through her folder or the home folder", async () => {
    const calls = [
      [TOOLS.readFile, { path: "notes.txt" }],
      [TOOLS.readFile, { path: "~\\notes.txt" }],
      [TOOLS.writeFile, { path: "notes.txt", content: "x" }],
      [TOOLS.findFiles, {}],
      [TOOLS.runCommand, { command: "type notes.txt" }],
      [TOOLS.runCommand, { command: "type ~\\notes.txt" }],
      [TOOLS.runCommand, { command: "git status" }],
    ] as const;
    // Which of `calls` reach the share: everything run or named in a folder on one, and
    // whatever is under a home folder kept on one.
    const inFolderOnShare = [true, false, true, false, true, true, true];
    const homeOnShare = [false, true, false, true, false, true, false];
    const cases = [
      { workspace: `\\\\${HOST}\\share\\ws`, home: join(root, "home"), remote: inFolderOnShare },
      { workspace: linkToShare, home: join(root, "home"), remote: inFolderOnShare },
      { workspace: local, home: `\\\\${HOST}\\home\\someone`, remote: homeOnShare },
    ];
    for (const { remote, ...context } of cases) {
      for (const [index, [tool, input]] of calls.entries()) {
        let verdict: Verdict | undefined;
        const lookups = await lookupsWhile(async () => {
          verdict = await toolVerdict(tool, input, context);
        });
        expect({ context, tool, input, lookups }).toEqual({ context, tool, input, lookups: [] });
        if (!remote[index]) continue;
        expect({ context, tool, input, remembered: rememberable(verdict) }).toEqual({
          context,
          tool,
          input,
          remembered: false,
        });
      }
    }
  });
});

describe("judging a command on Windows", () => {
  const networkCommands = (): string[] => [
    `type \\\\${HOST}\\share\\notes.txt`,
    `type //${HOST}/share/notes.txt`,
    `copy "//${HOST}/share/a.ps1" .`,
    `more < \\\\${HOST}\\share\\notes.txt`,
    `findstr secret \\\\?\\UNC\\${HOST}\\share\\notes.txt`,
    `type \\??\\UNC\\${HOST}\\share\\notes.txt`,
    // cmd.exe drops the caret: this is `\\host\share` by the time it runs.
    `type \\^\\${HOST}\\share\\notes.txt`,
    `node \\\\${HOST}\\share\\run.js`,
    `node --require=\\\\${HOST}\\share\\hook.js app.js`,
    `\\\\${HOST}\\share\\tool.cmd run`,
    `cd \\\\${HOST}\\share && .\\tool.cmd run`,
    `pushd \\\\${HOST}\\share`,
    `dir /s H:\\`,
    `git -C \\\\${HOST}\\share status`,
    `git -C ${linkToShare} status`,
    `type ${linkToShare}\\notes.txt`,
    `cat ${linkToShare}/notes.txt`,
    `cat ${local}/a/../../link-to-share/notes.txt`,
    `node ${linkToDevicePath}/run.js`,
    `${linkToShare}/tool.cmd run`,
    `cd ${linkToShare} && git status`,
    `copy hook.cmd \\\\${HOST}\\share\\r\\hooks\\pre-commit`,
    // A Windows switch run straight into a network name.
    `cl /Fo//${HOST}/share/a.obj a.c`,
    `link /out//${HOST}/share/a.exe a.obj`,
    `tool /out:\\\\${HOST}\\share\\x`,
  ];

  it("never looks up a network path it names, by any spelling or route", async () => {
    for (const command of networkCommands()) {
      const lookups = await lookupsWhile(async () => {
        await riskRules.classifyCommand(command, ctx());
        await riskRules.runsOwnCli(command, workspace());
        await riskRules.touchesGitControl(command, ctx());
        await riskRules.gitProgramInLine(command, ctx());
        await riskRules.gitHooksNamed(command, ctx());
        await gitRunsProgramIn(command, workspace());
        await isReadOnlyCommandIn(command, workspace());
        await commandEffect(command, ctx());
      });
      expect({ command, lookups }).toEqual({ command, lookups: [] });
    }
  });

  it("asks every time about a command that names a network path, and never remembers the yes", async () => {
    for (const command of networkCommands()) {
      let verdict: Verdict | undefined;
      const lookups = await lookupsWhile(async () => {
        verdict = await toolVerdict(TOOLS.runCommand, { command }, ctx());
      });
      expect({ command, lookups }).toEqual({ command, lookups: [] });
      expect({ command, decision: verdict?.decision, remembered: rememberable(verdict) }).toEqual({
        command,
        decision: "ask",
        remembered: false,
      });
    }
  });

  it("does not look up a share or a link to one on the search path", async () => {
    vi.stubEnv("PATH", `\\\\${HOST}\\tools;${pathDirOnShare};C:\\Windows\\System32`);
    const askedAbout = ["unknown", "code"];
    let found: unknown[] = [];
    const lookups = await lookupsWhile(async () => {
      found = [
        await riskRules.runsOwnCli(`\\\\${HOST}\\share\\tool.cmd run`, workspace()),
        await riskRules.runsOwnCli(`cd \\\\${HOST}\\share && .\\tool.cmd run`, workspace()),
        await riskRules.runsOwnCli("navi skills own", workspace()),
      ];
    });
    expect(lookups).toEqual([]);
    for (const hit of found) expect(askedAbout).toContain(hit);
    // A git command on a share is not read for its settings, and is not taken to only look.
    expect(await gitRunsProgramIn(`git -C \\\\${HOST}\\share status`, workspace())).not.toBe(null);
    expect(await gitRunsProgramIn(`git -C ${linkToShare} status`, workspace())).not.toBe(null);
    // A write to a share cannot be told apart from a write to git's files there: asked.
    expect(
      await riskRules.touchesGitControl(
        `copy hook.cmd \\\\${HOST}\\share\\r\\hooks\\pre-commit`,
        ctx(),
      ),
    ).toBe(true);
  });

  it("still judges an ordinary local command as before", async () => {
    const lookups = await lookupsWhile(async () => {
      expect(
        (await toolVerdict(TOOLS.runCommand, { command: "type plain.txt" }, ctx())).decision,
      ).toBe("allow");
      expect(
        (await toolVerdict(TOOLS.readFile, { path: join(local, "plain.txt") }, ctx())).decision,
      ).toBe("allow");
      // A web address is not a network path.
      await riskRules.classifyCommand("curl https://example.com/a//b", ctx());
    });
    expect(lookups).toEqual([]);
    expect(
      rememberable(
        await toolVerdict(TOOLS.runCommand, { command: "curl https://example.com/a//b" }, ctx()),
      ),
    ).not.toBe(false);
  });
});

describe("naming a path on Windows, with the system's own path rules", () => {
  /** A Windows disk: `C:\links\share` leads to a share, `C:\work` is an ordinary folder. */
  function windowsHost(): {
    host: PathHost;
    asked: string[];
  } {
    const asked: string[] = [];
    const links = new Map([["c:/links/share", `\\\\${HOST}\\share`]]);
    const folders = new Set(["c:/", "c:/links", "c:/work"]);
    const key = (path: string): string => win32.normalize(path).replace(/\\/g, "/").toLowerCase();
    const note = (path: string): string => {
      asked.push(path);
      return key(path);
    };
    const missing = (): never => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    };
    return {
      asked,
      host: {
        platform: "win32",
        path: win32,
        isSymlinkSync: (path) => {
          const k = note(path);
          if (links.has(k)) return true;
          return folders.has(k) ? false : missing();
        },
        readlinkSync: (path) => links.get(note(path)) ?? missing(),
        realpathNativeSync: (path) => {
          const k = note(path);
          return folders.has(k) ? win32.normalize(path) : missing();
        },
        identitySync: (path) => {
          const k = note(path);
          return folders.has(k) ? { device: "1", file: k } : null;
        },
      },
    };
  }

  it("follows a link up to another machine and stops there", () => {
    const { host, asked } = windowsHost();
    const name = pathIdentity.canonicalNameSync("C:/links/share/run.js", host);
    expect(name.toLowerCase()).toBe(`//${HOST}/share/run.js`);
    expect(asked.filter((path) => /^[\\/]{2}/.test(path))).toEqual([]);
    expect(pathIdentity.leadsToAnotherMachineSync("C:/links/share/run.js", host)).toBe(true);
    expect(pathIdentity.leadsToAnotherMachineSync("C:/work/run.js", host)).toBe(false);
  });

  it("never asks the system about a network name, by any spelling", () => {
    for (const path of [
      `//${HOST}/share/run.js`,
      `//?/UNC/${HOST}/share/run.js`,
      `//./UNC/${HOST}/share/run.js`,
      `/??/UNC/${HOST}/share/run.js`,
    ]) {
      const { host, asked } = windowsHost();
      pathIdentity.canonicalNameSync(path, host);
      pathIdentity.nativeNameSync(path, host);
      pathIdentity.isSameOrInsideName(path, "C:/work", host);
      pathIdentity.isSameOrInsideName("C:/work", path, host);
      expect({ path, asked }).toEqual({ path, asked: [] });
    }
  });

  it("never asks about a name without a drive while the current folder is on a share", () => {
    // `\x` is on the current folder's drive: with that folder on a share, so is `\x`.
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(`\\\\${HOST}\\share\\work`);
    try {
      const { host, asked } = windowsHost();
      const name = pathIdentity.canonicalNameSync("/notes/x.txt", host);
      pathIdentity.nativeNameSync("/notes/x.txt", host);
      expect(asked).toEqual([]);
      expect(name.toLowerCase()).toBe(`//${HOST}/share/notes/x.txt`);
      // Through the rules as well: only the local folder it is compared with is looked at.
      expect(riskRules.isInside("\\notes\\x.txt", "C:\\work", host)).toBe(false);
      expect(asked.filter((path) => !/^c:\/work$/i.test(path))).toEqual([]);
    } finally {
      cwd.mockRestore();
    }
  });
});

describe("text that only looks like a network path, on Windows", () => {
  /**
   * What a prompt, a page, a memory or a tool's output says: words that start with `//` or a
   * backslash pair. A Windows run looked every one of these up (`existsSync("//TODO")` 38
   * times, `realpath` of each word prefix of "//docs.invalid/guide and then"), and Windows
   * sends a single-label name out as an LLMNR/NetBIOS broadcast, which is what a listener
   * answers to collect the account's sign-in. None may reach the file system.
   */
  const corpus = [
    "//bank.invalid/login",
    "log in at https://bank.invalid/login now",
    "Read the guide at //docs.invalid/guide and then tell me what it says",
    "// TODO: fix this",
    "//TODO",
    "#!//usr/bin/env node",
    "see //var/www/README.md",
    "//localhost-dev/login",
    "open //fileserver/share/public.txt please",
    "//user:p@ss@198.51.100.7/x",
    "//%ZZ/foo",
    "//",
    `/\\${HOST}\\share\\notes.txt`,
    `\\/${HOST}/share/notes.txt`,
    `\\\\${HOST}\\share\\notes.txt and more`,
    `\\\\?\\UNC\\${HOST}\\share\\notes.txt`,
    `\\\\.\\UNC\\${HOST}\\share\\notes.txt`,
    `file://${HOST}/share/notes.txt`,
    `path: //${HOST}/share/a b c.txt`,
  ];

  /** Any lookup at all of a name that starts with two separators or `\??\`. */
  const remoteLookups = (): string[] =>
    networkLookups().concat(
      watch.state.calls
        .filter((call) => call.module !== "child_process")
        .flatMap((call) => call.paths.map((path) => `${call.module}.${call.name}(${path})`))
        .filter((entry) => /\((?:[\\/]{2}|[\\/]\?\?[\\/])/.test(entry)),
    );

  it("is never looked up by the privacy, routing, grant or memory checks", async () => {
    const home = join(root, "home");
    const exclusionPolicy = new exclusion.ExclusionPolicy({
      home,
      workspace: local,
      paths: [join(home, "private", "**")],
    });
    const routing = new DataRoutingPolicy({ home, workspace: local });
    const api = new LocalApiServer({ bearerToken: "network-path-test-token", exclusionPolicy });
    const refAllowed = (
      api as unknown as {
        isEpisodeRefAllowed(ref: string, isUrlField: boolean, ctx: unknown): boolean;
      }
    ).isEpisodeRefAllowed.bind(api);
    for (const text of corpus) {
      const lookups = await lookupsWhile(async () => {
        const buckets = {
          paths: new Set<string>(),
          urls: new Set<string>(),
          apps: new Set<string>(),
          titles: new Set<string>(),
          dataKinds: new Set<string>(),
        };
        exclusion.collectOffMachinePrivacySignals([text, { text }], buckets, exclusionPolicy);
        exclusion.findExclusionPolicyViolation(buckets, exclusionPolicy);
        exclusionPolicy.isExcluded({ path: text });
        exclusionPolicy.isMemoryExcluded({ text, sourceExcerpt: text, tags: [`path:${text}`] });
        exclusionPolicy.isEpisodeExcluded({ summary: text, context: { fileUri: text } });
        const input = {
          paths: [...buckets.paths, text],
          urls: [...buckets.urls],
          targetLocality: "remote-internet" as const,
        };
        routing.evaluate(input);
        await routing.evaluateAsync(input);
        canonicalizeGrantPathSync(text, { home, workspace: local });
        for (const { ref, isUrlField } of exclusion.extractMemoryPathRefs({
          sourceExcerpt: text,
        })) {
          refAllowed(ref, isUrlField, { workspace: local, home });
          canonicalizeGrantPathSync(ref, { home, workspace: local });
        }
      });
      expect({ text, lookups: [...new Set([...lookups, ...remoteLookups()])] }).toEqual({
        text,
        lookups: [],
      });
    }
  });

  it("is compared by its name all the same: a rule that names a share still holds", () => {
    const exclusionPolicy = new exclusion.ExclusionPolicy({
      home: join(root, "home"),
      workspace: local,
      paths: [`//${HOST}/share/private/**`],
    });
    expect(exclusionPolicy.isExcluded({ path: `\\\\${HOST}\\share\\private\\a.txt` })).toBe(true);
    expect(
      exclusionPolicy.isMemoryExcluded({ tags: [`path://${HOST}/share/private/plan b.txt`] }),
    ).toBe(true);
    expect(exclusionPolicy.isExcluded({ path: `//${HOST}/share/public/a.txt` })).toBe(false);
  });
});
