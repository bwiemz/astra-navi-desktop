/**
 * The soak's sandbox (phase 10 slice 2, 5f0faf's condition (a), R32): inside bwrap the machine
 * is read-only, the real data folders are empty, only the run's root and --out are writable,
 * /dev/shm is the run's own (R38), and only loopback exists.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  hiddenDirs,
  innerSetup,
  markInnerStarted,
  ROOT_PREFIX,
  rootAfterRun,
  rootHome,
  sandboxArgs,
  sandboxFacts,
  sandboxSpawnOptions,
  soakChildEnv,
  trappedIn,
} from "../evals/evening/soak/sandbox.ts";
import { testLimit } from "./helpers/testLimit.ts";

const bwrapAvailable =
  process.platform === "linux" && spawnSync("bwrap", ["--version"]).status === 0;

/**
 * What the sandboxed program reports: write codes, listings and network interfaces. `writes`
 * are more paths to try writing (a write that succeeds is removed again at once).
 */
const PROBE = `
const fs = require("node:fs");
const os = require("node:os");
const [models, data, repo, out, ...writes] = process.argv.slice(1);
const code = (path) => { try { fs.writeFileSync(path, "x", { flag: "wx" }); return "ok"; } catch (e) { return e.code; } };
const tried = (path) => { const c = code(path); if (c === "ok") fs.rmSync(path); return c; };
console.log(JSON.stringify({
  models: code(models + "/x"),
  data: fs.readdirSync(data),
  dataWrite: tried(data + "/w"),
  modelsList: fs.readdirSync(models).sort(),
  repo: repo ? code(repo + "/x") : null,
  out: out ? code(out + "/y") : null,
  writes: writes.map(tried),
  nets: Object.keys(os.networkInterfaces()),
}));
`;

/** Lists /dev/shm, writes the named file there and leaves it, then lists /dev/shm again. */
const SHM_PROBE = `
const fs = require("node:fs");
const before = fs.readdirSync("/dev/shm");
fs.writeFileSync("/dev/shm/" + process.argv[1], "x", { flag: "wx" });
console.log(JSON.stringify({ before, after: fs.readdirSync("/dev/shm") }));
`;

function inSandbox(opts: {
  models: string;
  hide: string[];
  readOnly?: string[];
  writable?: string[];
  args: string[];
}): Record<string, unknown> {
  const argv = sandboxArgs({
    models: opts.models,
    hide: opts.hide,
    readOnly: opts.readOnly ?? [],
    writable: opts.writable ?? [],
    command: [process.execPath, "-e", PROBE, ...opts.args],
  });
  const out = execFileSync("nice", argv, { encoding: "utf8" });
  return JSON.parse(out) as Record<string, unknown>;
}

describe("sandboxArgs", () => {
  it(
    "orders the mounts so later ones win: all read-only, /dev, a private /dev/shm over it, /proc, tmpfs, read-only, models, writable, tmpfs read-only again, then the network (R32, R38)",
    () => {
      const argv = sandboxArgs({
        models: "/m",
        hide: ["/h"],
        readOnly: ["/r"],
        writable: ["/tmp/astra-evening-soak-x", "/r/out"],
        command: ["cmd", "a"],
      });
      expect(argv.slice(0, 8)).toEqual([
        "-n",
        "39",
        "ionice",
        "-c3",
        "bwrap",
        "--ro-bind",
        "/",
        "/",
      ]);
      // Nothing is writable the whole machine over: no `--bind /` or `--dev-bind /` anywhere.
      expect(argv.filter((arg, i) => arg === "/" && argv[i - 1] !== "--ro-bind")).toEqual(["/"]);
      const at = (...needle: string[]): number =>
        argv.findIndex((_, i) => needle.every((n, j) => argv[i + j] === n));
      const order = [
        at("--ro-bind", "/", "/"),
        at("--dev-bind", "/dev", "/dev"),
        // After the /dev bind, which would otherwise bring the machine's /dev/shm back (R38).
        at("--tmpfs", "/dev/shm"),
        at("--proc", "/proc"),
        at("--tmpfs", "/h"),
        at("--ro-bind", "/r", "/r"),
        at("--ro-bind", "/m", "/m"),
        at("--bind", "/tmp/astra-evening-soak-x", "/tmp/astra-evening-soak-x"),
        at("--bind", "/r/out", "/r/out"),
        at("--remount-ro", "/h"),
        at("--unshare-net"),
        at("--die-with-parent"),
        at("cmd", "a"),
      ];
      expect(order.every((n) => n >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
    },
    testLimit(5_000),
  ); // pure string work
});

describe("sandboxSpawnOptions (R27)", () => {
  it(
    "spawns the sandbox in its own session, so a Ctrl-C in the terminal reaches only the outer",
    () => {
      expect(sandboxSpawnOptions({ PATH: "/bin" })).toEqual({
        stdio: "inherit",
        env: { PATH: "/bin" },
        detached: true,
      });
    },
    testLimit(5_000), // pure
  );
});

describe.skipIf(!bwrapAvailable)("the soak's sandbox (bwrap)", () => {
  let base = "";
  let models = "";
  let data = "";
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "astra-sandbox-"));
    models = join(base, "models");
    data = join(base, "data");
    await mkdir(models);
    await mkdir(data);
    await writeFile(join(models, "brain.gguf"), "g");
    await writeFile(join(data, "secret.txt"), "s");
  }, testLimit(10_000)); // makes three small files
  afterAll(async () => {
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }, testLimit(10_000)); // removes one temp folder

  it(
    "hides the data, keeps the models read-only, and leaves only loopback",
    () => {
      const seen = inSandbox({ models, hide: [data], args: [models, data, "", ""] });
      expect(seen["models"]).toBe("EROFS");
      expect(seen["data"]).toEqual([]);
      // The emptied folder is read-only too: nothing written there is lost unseen (R32).
      expect(seen["dataWrite"]).toBe("EROFS");
      expect(seen["modelsList"]).toEqual(["brain.gguf"]);
      expect(seen["nets"]).toEqual(["lo"]);
    },
    testLimit(30_000),
  ); // starts bwrap and node

  it(
    "refuses a write in the home outside the hidden folders and in /tmp outside the root, and lets the root and --out be written (R32)",
    async () => {
      // The test's own home (a temporary one), outside every hidden folder: nothing is made there.
      const probe = join(homedir(), `.astra-soak-probe-${process.pid}`);
      const root = join(base, "astra-evening-soak-root");
      const out = join(base, "out");
      await mkdir(root);
      await mkdir(out);
      const seen = inSandbox({
        models,
        hide: [data],
        writable: [root, out],
        args: [models, data, "", out, probe, join(tmpdir(), `outside-${process.pid}`), root + "/w"],
      });
      try {
        expect(seen["writes"]).toEqual(["EROFS", "EROFS", "ok"]);
        expect(seen["out"]).toBe("ok");
      } finally {
        // Only if the sandbox failed and the write went through.
        await rm(probe, { force: true });
      }
      expect(await readdir(out)).toEqual(["y"]);
      expect(existsSync(probe)).toBe(false);
    },
    testLimit(30_000),
  ); // starts bwrap and node

  it(
    "keeps a models folder inside a hidden folder readable and unwritable",
    async () => {
      const inner = join(data, "models");
      await mkdir(inner);
      await writeFile(join(inner, "brain.gguf"), "g");
      const seen = inSandbox({ models: inner, hide: [data], args: [inner, data, "", ""] });
      expect(seen["modelsList"]).toEqual(["brain.gguf"]);
      expect(seen["models"]).toBe("EROFS");
      expect(seen["data"]).toEqual(["models"]);
      await rm(inner, { recursive: true, force: true });
    },
    testLimit(30_000),
  ); // starts bwrap and node

  it(
    "empties a runtime folder passed as hidden (R25)",
    () => {
      const runtime = join(base, "run");
      mkdirSync(runtime);
      writeFileSync(join(runtime, "bus"), "socket");
      const seen = inSandbox({ models, hide: [runtime], args: [models, runtime, "", ""] });
      expect(seen["data"]).toEqual([]);
    },
    testLimit(30_000), // starts bwrap and node
  );

  it(
    "gives the run a /dev/shm of its own: empty at the start, and nothing written there reaches the machine's (R38)",
    async () => {
      // One file in the machine's /dev/shm the run must not see, and one the run writes in its own.
      const name = `astra-soak-shm-${process.pid}-${randomUUID()}`;
      const host = join("/dev/shm", `${name}-host`);
      const inner = join("/dev/shm", `${name}-run`);
      await writeFile(host, "machine", { flag: "wx" });
      try {
        const argv = sandboxArgs({
          models,
          hide: [data],
          readOnly: [],
          writable: [],
          command: [process.execPath, "-e", SHM_PROBE, `${name}-run`],
        });
        const seen = JSON.parse(execFileSync("nice", argv, { encoding: "utf8" })) as {
          before: string[];
          after: string[];
        };
        expect(seen.before).toEqual([]);
        // The write went through in there, so its absence out here is the sandbox's doing.
        expect(seen.after).toEqual([`${name}-run`]);
        expect(existsSync(inner)).toBe(false);
        expect(existsSync(host)).toBe(true);
      } finally {
        await rm(host, { force: true });
        // Only if the sandbox failed and the run's file landed in the machine's /dev/shm.
        await rm(inner, { force: true });
      }
    },
    testLimit(30_000),
  ); // starts bwrap and node

  it(
    "makes the checkout read-only but keeps --out inside it writable (R21)",
    async () => {
      const repo = join(base, "repo");
      const out = join(repo, "out");
      await mkdir(out, { recursive: true });
      const seen = inSandbox({
        models,
        hide: [data],
        readOnly: [repo],
        writable: [out],
        args: [models, data, repo, out],
      });
      expect(seen["repo"]).toBe("EROFS");
      expect(seen["out"]).toBe("ok");
      expect((await readdir(out)).sort()).toEqual(["y"]);
    },
    testLimit(30_000),
  ); // starts bwrap and node
});

describe("sandboxFacts and hiddenDirs", () => {
  let base = "";
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "astra-facts-"));
  }, testLimit(10_000)); // makes one temp folder
  afterAll(async () => {
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }, testLimit(10_000)); // removes one temp folder

  it(
    "reports a writable models folder, and cleans its probe file",
    async () => {
      const models = join(base, "models");
      await mkdir(models);
      const facts = await sandboxFacts(models, []);
      expect(facts.modelsWritable).toBe(true);
      expect(await readdir(models)).toEqual([]);
    },
    testLimit(10_000),
  ); // a write and a remove

  it(
    "counts a hidden folder that lists an entry as visible, and an empty one as hidden",
    async () => {
      const full = join(base, "full");
      const empty = join(base, "empty");
      await mkdir(full);
      await mkdir(empty);
      await writeFile(join(full, "a"), "a");
      const facts = await sandboxFacts(join(base, "missing"), [full, empty]);
      expect(facts.hiddenVisible).toEqual([full]);
      expect(facts.modelsWritable).toBe(false);
    },
    testLimit(10_000),
  ); // two listings

  it(
    "does not count the way to a models folder inside a hidden folder as a leak",
    async () => {
      const hidden = join(base, "hidden");
      await mkdir(join(hidden, "models"), { recursive: true });
      const facts = await sandboxFacts(join(hidden, "models"), [hidden]);
      expect(facts.hiddenVisible).toEqual([]);
      await writeFile(join(hidden, "secret"), "s");
      const leaked = await sandboxFacts(join(hidden, "models"), [hidden]);
      expect(leaked.hiddenVisible).toEqual([hidden]);
    },
    testLimit(10_000), // a few small writes and listings
  );

  it(
    "lists only existing data and config folders",
    async () => {
      const home = join(base, "home");
      const cfg = join(home, ".config");
      await mkdir(join(home, ".local", "share", "astra-navi"), { recursive: true });
      await mkdir(join(cfg, "astra-navi-dev"), { recursive: true });
      await mkdir(join(cfg, "ai-chan"), { recursive: true });
      await mkdir(join(cfg, "other"), { recursive: true });
      const found = await hiddenDirs({}, home, null);
      expect(found.sort()).toEqual(
        [
          join(home, ".local", "share", "astra-navi"),
          join(cfg, "ai-chan"),
          join(cfg, "astra-navi-dev"),
        ].sort(),
      );
      const moved = await hiddenDirs(
        { XDG_DATA_HOME: join(base, "nowhere") },
        join(base, "empty"),
        null,
      );
      expect(moved).toEqual([]);
    },
    testLimit(10_000),
  ); // a few mkdirs and listings

  it(
    "also hides an owner-set data folder, her Documents folders, the packaged app's profile and her caches (M5)",
    async () => {
      const home = join(base, "home5");
      const owned = join(base, "owned-data");
      const documents = join(home, "Documents", "Astra-Navi");
      const packaged = join(home, ".config", "Astra Navi Desktop");
      const cache = join(home, ".cache", "astra-navi-models");
      for (const dir of [owned, documents, packaged, cache, join(home, ".cache", "other")]) {
        await mkdir(dir, { recursive: true });
      }
      const found = await hiddenDirs(
        { ASTRA_NAVI_DATA_DIR: owned, AI_CHAN_DATA_DIR: join(base, "absent") },
        home,
        null,
      );
      expect(found.sort()).toEqual([cache, documents, owned, packaged].sort());
    },
    testLimit(10_000),
  ); // a few mkdirs and listings

  it(
    "hides /run/user/<uid> when XDG_RUNTIME_DIR is unset and that folder exists (T5)",
    async () => {
      const uid = process.getuid?.() ?? 0;
      const runtime = `/run/user/${uid}`;
      const found = await hiddenDirs({}, join(base, "nohome"), uid);
      expect(found).toEqual(existsSync(runtime) ? [runtime] : []);
      // Set, it is the one hidden; the /run/user fallback is not added beside it.
      const set = join(base, "runtime-set");
      await mkdir(set);
      expect(await hiddenDirs({ XDG_RUNTIME_DIR: set }, join(base, "nohome"), uid)).toEqual([set]);
    },
    testLimit(10_000),
  ); // two listings

  it(
    "finds --out inside a hidden folder by its real path, through a symlink (T5 (2))",
    async () => {
      const hidden = join(base, "hidden-real");
      const link = join(base, "link-to-hidden");
      await mkdir(hidden);
      await symlink(hidden, link);
      // The --out does not exist yet: its nearest existing parent is resolved.
      expect(await trappedIn(join(link, "new", "out"), [hidden])).toBe(hidden);
      expect(await trappedIn(join(hidden, "x"), [link])).toBe(link);
      expect(await trappedIn(join(base, "elsewhere"), [hidden])).toBeNull();
    },
    testLimit(10_000),
  ); // a mkdir, a symlink and a few realpaths

  it(
    "reports a folder that took a probe file, and cleans the probe (R32)",
    async () => {
      const open = join(base, "open");
      await mkdir(open);
      const facts = await sandboxFacts(join(base, "missing"), [], [open, join(base, "absent")]);
      expect(facts.outsideWritable).toEqual([open]);
      expect(await readdir(open)).toEqual([]);
    },
    testLimit(10_000),
  ); // a write and a remove
});

// The soak runs only on Linux, under bwrap, and its root is literally under /tmp (R31); these
// checks make such a root and expect POSIX paths, so they do not apply anywhere else.
describe.skipIf(process.platform !== "linux")("the soak's environment checks", () => {
  let base = "";
  /** A run root as the outer makes it: literally under /tmp (R31). */
  let root = "";
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "astra-inner-"));
    root = await mkdtemp(ROOT_PREFIX);
  }, testLimit(10_000)); // makes two temp folders
  afterAll(async () => {
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }, testLimit(10_000)); // removes two temp folders

  it(
    "finds a real data folder even when EVENING_SOAK_HIDDEN says there is none",
    async () => {
      const share = join(base, "share");
      const data = join(share, "astra-navi");
      const models = join(base, "models");
      await mkdir(data, { recursive: true });
      await mkdir(models);
      await writeFile(join(data, "secret.txt"), "s");
      const env: NodeJS.ProcessEnv = {
        XDG_DATA_HOME: share,
        XDG_CONFIG_HOME: join(base, "none"),
        XDG_CACHE_HOME: join(base, "none"),
        // Set, so this machine's own /run/user/<uid> is not added.
        XDG_RUNTIME_DIR: join(base, "no-runtime"),
        EVENING_SOAK_MODELS: models,
        EVENING_SOAK_HIDDEN: "[]",
        EVENING_SOAK_ROOT: root,
      };
      const setup = await innerSetup(env, join(base, "home"), models);
      expect(setup.reasons).toEqual([]);
      expect(setup.hidden).toEqual([data]);
      expect(setup.root).toBe(root);
      expect((await sandboxFacts(setup.models, setup.hidden)).hiddenVisible).toEqual([data]);
    },
    testLimit(10_000), // a few small writes and listings
  );

  it(
    "refuses an empty, relative, other or malformed models/hidden setting",
    async () => {
      const home = join(base, "home");
      const good = {
        EVENING_SOAK_MODELS: "/m",
        EVENING_SOAK_HIDDEN: "[]",
        EVENING_SOAK_ROOT: root,
        XDG_RUNTIME_DIR: join(base, "no-runtime"),
      };
      expect((await innerSetup(good, home, "/m")).reasons).toEqual([]);
      for (const bad of ["", "models", "/elsewhere"]) {
        const setup = await innerSetup({ ...good, EVENING_SOAK_MODELS: bad }, home, "/m");
        expect(setup.reasons).toHaveLength(1);
        expect(setup.models).toBe("/m");
      }
      for (const bad of ["nonsense", '{"a":1}', '["relative"]', "[1]", ""]) {
        const setup = await innerSetup({ ...good, EVENING_SOAK_HIDDEN: bad }, home, "/m");
        expect(setup.reasons).toHaveLength(1);
      }
      // R31: a root the outer made under /tmp, and nothing else.
      for (const bad of [
        "",
        "astra-evening-soak-x",
        base,
        `/var/tmp/${root.slice("/tmp/".length)}`,
        `${root}-missing`,
        join(root, "inside"),
      ]) {
        const setup = await innerSetup({ ...good, EVENING_SOAK_ROOT: bad }, home, "/m");
        expect(setup.reasons).toEqual([expect.stringMatching(/^EVENING_SOAK_ROOT/)]);
      }
    },
    testLimit(10_000), // pure checks and a few lstats
  );

  it(
    "removes a root no inner ever marked, as did not start, and keeps one it did (R35, N7)",
    async () => {
      const fresh = join(base, "fresh-root");
      await mkdir(fresh);
      // bwrap failed to set up (exit 1) before the inner ran: nothing to keep, exit 2.
      expect(rootAfterRun(fresh, 1)).toEqual({ remove: true, code: 2 });
      markInnerStarted(fresh);
      expect(rootAfterRun(fresh, 0)).toEqual({ remove: false, code: 0 });
      expect(rootAfterRun(fresh, 1)).toEqual({ remove: false, code: 1 });
      expect(rootAfterRun(fresh, 3)).toEqual({ remove: false, code: 3 });
      // A preflight refusal ran nothing either.
      expect(rootAfterRun(fresh, 2)).toEqual({ remove: true, code: 2 });
    },
    testLimit(10_000), // a mkdir and a small write
  );

  it(
    "makes the run's own home, caches, temp and runtime folders inside the root (R32)",
    async () => {
      const env = await rootHome(root);
      expect(Object.keys(env).sort()).toEqual(
        [
          "CUDA_CACHE_PATH",
          "HOME",
          "TMPDIR",
          "XDG_CACHE_HOME",
          "XDG_CONFIG_HOME",
          "XDG_DATA_HOME",
          "XDG_RUNTIME_DIR",
          "XDG_STATE_HOME",
        ].sort(),
      );
      for (const dir of Object.values(env)) {
        expect(dir.startsWith(`${root}/`)).toBe(true);
        expect(statSync(dir).isDirectory()).toBe(true);
      }
      expect(statSync(env["XDG_RUNTIME_DIR"] ?? "").mode & 0o777).toBe(0o700);
    },
    testLimit(10_000), // a few mkdirs
  );

  it(
    "reports the runtime folder as hidden",
    async () => {
      const runtime = join(base, "runtime");
      await mkdir(runtime);
      const found = await hiddenDirs({ XDG_RUNTIME_DIR: runtime }, join(base, "nohome"), null);
      expect(found).toEqual([runtime]);
    },
    testLimit(10_000), // one mkdir and listing
  );

  it(
    "gives the child no socket pointers but keeps the soak's own variables",
    () => {
      const env = soakChildEnv(
        {
          DBUS_SESSION_BUS_ADDRESS: "a",
          SSH_AUTH_SOCK: "b",
          SSH_AGENT_PID: "c",
          WAYLAND_DISPLAY: "d",
          DISPLAY: "e",
          PATH: "/bin",
        },
        "/m",
        ["/h"],
        "/tmp/astra-evening-soak-x",
      );
      for (const name of [
        "DBUS_SESSION_BUS_ADDRESS",
        "SSH_AUTH_SOCK",
        "SSH_AGENT_PID",
        "WAYLAND_DISPLAY",
        "DISPLAY",
      ]) {
        expect(env[name]).toBeUndefined();
      }
      expect(env["PATH"]).toBe("/bin");
      expect(env["EVENING_SOAK_INNER"]).toBe("1");
      expect(env["EVENING_SOAK_MODELS"]).toBe("/m");
      expect(env["EVENING_SOAK_HIDDEN"]).toBe('["/h"]');
      expect(env["EVENING_SOAK_ROOT"]).toBe("/tmp/astra-evening-soak-x");
      expect(env["UV_THREADPOOL_SIZE"]).toBe("2");
    },
    testLimit(5_000), // pure
  );
});
