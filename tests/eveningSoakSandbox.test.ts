/**
 * The soak's sandbox (phase 10 slice 2, 5f0faf's condition (a)): inside bwrap the real data
 * folders are empty, the models and the checkout are read-only, and only loopback exists.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  hiddenDirs,
  innerSetup,
  sandboxArgs,
  sandboxFacts,
  sandboxSpawnOptions,
  soakChildEnv,
} from "../evals/evening/soak/sandbox.ts";
import { testLimit } from "./helpers/testLimit.ts";

const bwrapAvailable =
  process.platform === "linux" && spawnSync("bwrap", ["--version"]).status === 0;

/** What the sandboxed program reports: write codes, listings and network interfaces. */
const PROBE = `
const fs = require("node:fs");
const os = require("node:os");
const [models, data, repo, out] = process.argv.slice(1);
const code = (path) => { try { fs.writeFileSync(path, "x"); return "ok"; } catch (e) { return e.code; } };
console.log(JSON.stringify({
  models: code(models + "/x"),
  data: fs.readdirSync(data),
  modelsList: fs.readdirSync(models).sort(),
  repo: repo ? code(repo + "/x") : null,
  out: out ? code(out + "/y") : null,
  nets: Object.keys(os.networkInterfaces()),
}));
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
    ...(opts.writable ? { writable: opts.writable } : {}),
    command: [process.execPath, "-e", PROBE, ...opts.args],
  });
  const out = execFileSync("nice", argv, { encoding: "utf8" });
  return JSON.parse(out) as Record<string, unknown>;
}

describe("sandboxArgs", () => {
  it(
    "orders the mounts: tmpfs, read-only, models, writable, then the network",
    () => {
      const argv = sandboxArgs({
        models: "/m",
        hide: ["/h"],
        readOnly: ["/r"],
        writable: ["/r/out"],
        command: ["cmd", "a"],
      });
      expect(argv.slice(0, 7)).toEqual(["-n", "19", "ionice", "-c3", "bwrap", "--dev-bind", "/"]);
      const at = (...needle: string[]): number =>
        argv.findIndex((_, i) => needle.every((n, j) => argv[i + j] === n));
      const order = [
        at("--tmpfs", "/h"),
        at("--ro-bind", "/r", "/r"),
        at("--ro-bind", "/m", "/m"),
        at("--bind", "/r/out", "/r/out"),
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
      expect(seen["modelsList"]).toEqual(["brain.gguf"]);
      expect(seen["nets"]).toEqual(["lo"]);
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
      const found = await hiddenDirs({}, home);
      expect(found.sort()).toEqual(
        [
          join(home, ".local", "share", "astra-navi"),
          join(cfg, "ai-chan"),
          join(cfg, "astra-navi-dev"),
        ].sort(),
      );
      const moved = await hiddenDirs({ XDG_DATA_HOME: join(base, "nowhere") }, join(base, "empty"));
      expect(moved).toEqual([]);
    },
    testLimit(10_000),
  ); // a few mkdirs and listings
});

describe("the soak's environment checks", () => {
  let base = "";
  beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "astra-inner-"));
  }, testLimit(10_000)); // makes one temp folder
  afterAll(async () => {
    await rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }, testLimit(10_000)); // removes one temp folder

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
        EVENING_SOAK_MODELS: models,
        EVENING_SOAK_HIDDEN: "[]",
      };
      const setup = await innerSetup(env, join(base, "home"), models);
      expect(setup.reasons).toEqual([]);
      expect(setup.hidden).toEqual([data]);
      expect((await sandboxFacts(setup.models, setup.hidden)).hiddenVisible).toEqual([data]);
    },
    testLimit(10_000), // a few small writes and listings
  );

  it(
    "refuses an empty, relative, other or malformed models/hidden setting",
    async () => {
      const home = join(base, "home");
      const good = { EVENING_SOAK_MODELS: "/m", EVENING_SOAK_HIDDEN: "[]" };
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
    },
    testLimit(10_000), // pure checks
  );

  it(
    "reports the runtime folder as hidden",
    async () => {
      const runtime = join(base, "runtime");
      await mkdir(runtime);
      const found = await hiddenDirs({ XDG_RUNTIME_DIR: runtime }, join(base, "nohome"));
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
      expect(env["UV_THREADPOOL_SIZE"]).toBe("2");
    },
    testLimit(5_000), // pure
  );
});
