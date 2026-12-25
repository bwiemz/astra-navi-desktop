/**
 * What was done in a turn is remembered for the whole of it: over the segments of a long job, a
 * retry, an edit he cuts in with and another model taking over. What is made in between is not
 * lost to a step that is only handed in once more.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CascadeController, DEFAULT_CASCADE_CONFIG } from "../src/core/cascade.ts";
import { CascadeAwareSession } from "../src/core/cascadeSession.ts";
import { ClusterTurnLedger } from "../src/core/clusterTurnLedger.ts";
import { areGone, fullLook, madeSince, whereabouts } from "../src/core/madeSince.ts";
import type { ChatSessionLike, RepeatedCallRules } from "../src/core/openaiBackend.ts";
import type { MissionControl } from "../src/core/missions.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { ReminderStore } from "../src/core/reminders.ts";
import type { ChatSessionModelFunctions } from "../src/core/toolFunction.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { fakeHoldTimers } from "./helpers/fakeHoldTimers.ts";
import { expectNoThrownErrors, scriptedBrain, type Prompted } from "./helpers/scriptedBrain.ts";

const HELD = /already executed earlier in this turn/;
const sh = (command: string): [string, Record<string, unknown>] => [
  TOOLS.runCommand,
  { command, why: "because" },
];
const write = (path: string, content = "text"): [string, Record<string, unknown>] => [
  TOOLS.writeFile,
  { path, content },
];
const remind = (text: string): [string, Record<string, unknown>] => [
  TOOLS.setReminder,
  { text, in_minutes: 20 },
];
/** Long enough for the clock of the disk to tell what came first. */
const aMoment = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 25));

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "astra-cuts-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

/** Tools that really work in `dir`; `scripts` says what a command does to the files there. */
function desk(
  scripts: Record<string, () => unknown> = {},
  answer?: () => boolean,
): {
  ledger: ClusterTurnLedger;
  ran: string[];
  asked: string[];
  call: (made: [string, Record<string, unknown>]) => Promise<string>;
} {
  const ran: string[] = [];
  const asked: string[] = [];
  const act = (toolName: string, args: Record<string, unknown>): string => {
    const did = String(args["command"] ?? args["path"] ?? args["text"]);
    ran.push(did);
    if (toolName === TOOLS.writeFile) {
      mkdirSync(dirname(join(dir, did)), { recursive: true });
      writeFileSync(join(dir, did), String(args["content"]));
      return `Saved ${did}.`;
    }
    for (const part of did.split("&&")) {
      const [program, ...folders] = part.trim().split(/\s+/);
      if (program === "rm") {
        for (const folder of folders.slice(1)) {
          rmSync(join(dir, folder), { recursive: true, force: true });
        }
      }
    }
    return String(scripts[did]?.() ?? `did ${did}`);
  };
  const functions = Object.fromEntries(
    [TOOLS.runCommand, TOOLS.writeFile, TOOLS.setReminder].map((name) => [
      name,
      { handler: (args: Record<string, unknown>) => Promise.resolve(act(name, args)) },
    ]),
  ) as unknown as ChatSessionModelFunctions;
  const rules: RepeatedCallRules = {
    onlyLooks: () => false,
    askFirst: async (reason, run) => {
      asked.push(reason);
      return answer?.() ? await run() : "The user said no to this.";
    },
    watchCall: () => () => false,
    canAsk: () => answer !== undefined,
  };
  const ledger = new ClusterTurnLedger({ workspace: dir, home: dir });
  const guarded = ledger.guard(functions, rules);
  return {
    ledger,
    ran,
    asked,
    call: async ([toolName, args]) => {
      const result = String(await guarded[toolName]?.handler(args as never));
      await aMoment();
      return result;
    },
  };
}

const put = (path: string, text = "text"): void => {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
};

describe("a turn that was cut off and is gone on with", () => {
  it("does not do again what it did, however often it is cut off", async () => {
    const { ledger, ran, asked, call } = desk({}, () => false);
    await call(remind("bins"));
    for (let cut = 0; cut < 3; cut += 1) {
      ledger.interrupted();
      const again = await call(remind("bins"));
      expect(again).toMatch(HELD);
      expect(again).toContain("did bins");
      // One and the same computer answered all the time.
      expect(again).not.toMatch(/another computer/);
    }
    await call(remind("call mum"));
    expect(ran).toEqual(["bins", "call mum"]);
    expect(asked).toEqual([]);
  });

  it("lets the model do things twice that it means to, as long as it is not cut off", async () => {
    const { ledger, ran, call } = desk();
    await call(remind("bins"));
    await call(remind("bins"));
    ledger.interrupted();
    await call(remind("call mum"));
    await call(remind("call mum"));
    expect(ran).toEqual(["bins", "bins", "call mum", "call mum"]);
  });

  it("asks once more after a no only when he has said something new", async () => {
    const { ledger, ran, asked, call } = desk({}, () => asked.length > 1);
    await call(sh("./deploy.sh"));
    ledger.interrupted();
    await call(sh("./deploy.sh"));
    expect(await call(sh("./deploy.sh"))).toMatch(/not approved/);
    ledger.interrupted();
    expect(await call(sh("./deploy.sh"))).toMatch(/not approved/);
    expect(asked).toHaveLength(1);
    ledger.interrupted({ byUser: true });
    expect(await call(sh("./deploy.sh"))).toMatch(HELD);
    expect(await call(sh("./deploy.sh"))).toBe("did ./deploy.sh");
    expect(ran).toEqual(["./deploy.sh", "./deploy.sh"]);
    expect(asked[1]).toMatch(/already ran once in this reply/);
  });

  it("counts what was still running when it was cut off as something that may be done", async () => {
    let finish: () => void = () => undefined;
    const runs: string[] = [];
    const functions = {
      [TOOLS.runCommand]: {
        handler: ({ command }: { command: string }) => {
          runs.push(command);
          return new Promise<string>((resolve) => {
            finish = () => resolve(`did ${command}`);
          });
        },
      },
    } as unknown as ChatSessionModelFunctions;
    const ledger = new ClusterTurnLedger();
    const asked: string[] = [];
    const guarded = ledger.guard(functions, {
      onlyLooks: () => false,
      askFirst: (reason) => {
        asked.push(reason);
        return Promise.resolve("The user said no to this.");
      },
      watchCall: () => () => false,
    });
    const deploy = (): Promise<unknown> =>
      Promise.resolve(guarded[TOOLS.runCommand]?.handler({ command: "./deploy.sh" } as never));
    const first = deploy();
    await aMoment();
    ledger.interrupted({ byUser: true });
    expect(String(await deploy())).toMatch(/may have been done earlier/);
    expect(asked[0]).toMatch(/may have done this already: it had not come back/);

    // Once it is back, it is known.
    finish();
    await first;
    ledger.interrupted({ byUser: true });
    expect(String(await deploy())).toMatch(HELD);
    expect(runs).toEqual(["./deploy.sh"]);
  });

  it("tells the model what happened where nobody can be asked", async () => {
    const { ledger, ran, asked, call } = desk();
    await call(sh("./deploy.sh"));
    ledger.interrupted();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const held = await call(sh("./deploy.sh"));
      expect(held).toMatch(HELD);
      expect(held).toMatch(/no way to ask/);
      expect(held).toContain("did ./deploy.sh");
    }
    expect(ran).toEqual(["./deploy.sh"]);
    expect(asked).toEqual([]);
  });

  it("reads a skill again, whose text is only then known to be from outside", async () => {
    const ledger = new ClusterTurnLedger();
    let read = 0;
    const guarded = ledger.guard({
      [TOOLS.activateSkill]: { handler: () => Promise.resolve(`read ${(read += 1)}`) },
    } as unknown as ChatSessionModelFunctions);
    const activate = (): Promise<unknown> =>
      Promise.resolve(
        guarded[TOOLS.activateSkill]?.handler({ action: "activate", name: "notes" } as never),
      );
    expect(await activate()).toBe("read 1");
    ledger.interrupted();
    expect(await activate()).toBe("read 2");
    expect(ledger.handOverNote()).toBeNull();
  });

  it("holds a tool call for what a script too long to be read may have done", async () => {
    const { ledger, asked, call } = desk({}, () => false);
    const long = Array.from({ length: 1_000 }, (_, at) => `echo ${at} >> log.txt`).join("\n");
    await call(sh(`${long}\n./deploy.sh`));
    ledger.interrupted();
    await call(sh("./deploy.sh"));
    expect(asked[0]).toMatch(/may have done this already/);
    // No script sets one of her reminders.
    expect(await call(remind("bins"))).toBe("did bins");
  });
});

describe("a folder that is cleared away once more after a cut", () => {
  it("is kept when something was made in it since, and so is what made it", async () => {
    const { ledger, ran, asked, call } = desk({}, () => false);
    await call(sh("rm -rf out && mkdir out"));
    await call(write("out/report.txt", "sales"));
    ledger.interrupted();

    const held = await call(sh("rm -rf out && mkdir out"));
    expect(held).toMatch(HELD);
    expect(held).toMatch(/would also remove what was made since in out\./);
    // Names of files are not for a model that may be on another computer.
    expect(held).not.toContain("report.txt");
    expect(await call(write("out/report.txt", "sales"))).toMatch(HELD);
    expect(await call(sh("rm -rf out && mkdir out"))).toMatch(/not approved/);
    expect(asked).toEqual([
      "This already ran once in this reply. Now it would also remove what was made since: " +
        `${join("out", "report.txt")}. Say yes only if it should run once more.`,
    ]);
    expect(readFileSync(join(dir, "out/report.txt"), "utf8")).toBe("sales");
    expect(ran).toEqual(["rm -rf out && mkdir out", "out/report.txt"]);
  });

  it("is kept where nobody can be asked", async () => {
    const { ledger, call } = desk();
    await call(sh("rm -rf out"));
    await call(write("out/report.txt"));
    ledger.interrupted();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await call(sh("rm -rf out"))).toMatch(/no way to ask/);
    }
    expect(existsSync(join(dir, "out/report.txt"))).toBe(true);
  });

  it("goes on a yes, and what was in it is then made again without a word", async () => {
    const { ledger, asked, call } = desk({}, () => true);
    await call(sh("rm -rf out"));
    await call(write("out/report.txt", "sales"));
    ledger.interrupted();
    await call(sh("rm -rf out"));
    await call(sh("rm -rf out"));
    expect(existsSync(join(dir, "out/report.txt"))).toBe(false);
    expect(await call(write("out/report.txt", "sales"))).toBe("Saved out/report.txt.");
    expect(readFileSync(join(dir, "out/report.txt"), "utf8")).toBe("sales");
    expect(asked).toHaveLength(1);
  });

  it("goes without a question when there is nothing newer in it", async () => {
    const build = (): void => put("dist/app.js");
    const line = "rm -rf dist && npm run build";
    const { ledger, ran, call } = desk({ [line]: build }, () => false);
    await call(sh(line));
    await call(write("src/a.ts"));
    ledger.interrupted();
    expect(await call(sh(line))).toBe(`did ${line}`);
    await call(write("src/a.ts", "better"));
    expect(await call(sh(line))).toBe(`did ${line}`);
    expect(ran).toEqual([line, "src/a.ts", line, "src/a.ts", line]);
  });

  it("may be cleared as often as wanted by the model that did it last", async () => {
    const { ledger, asked, call } = desk({}, () => false);
    await call(write("a.ts"));
    ledger.interrupted();
    for (let round = 0; round < 3; round += 1) {
      expect(await call(sh("rm -rf out"))).toBe("did rm -rf out");
      await call(write("out/a.txt", String(round)));
    }
    expect(asked).toEqual([]);
  });

  it("is judged by what was done since when there is too much in it to look through", async () => {
    const line = "rm -rf dist && npm run build";
    const build = (): void => {
      for (let at = 0; at < 600; at += 1) put(`dist/${at}.js`);
    };
    const { ledger, asked, call } = desk({ [line]: build }, () => false);
    await call(sh(line));
    await call(write("src/a.ts"));
    ledger.interrupted();
    expect(await call(sh(line))).toBe(`did ${line}`);
    await call(sh("./make-report.sh"));
    ledger.interrupted();
    expect(await call(sh(line))).toMatch(/something may have been put there since/);
    await call(sh(line));
    expect(asked[0]).toMatch(/already ran twice.*something may have been put there since/);
  });

  it("is the same folder when it is cleared in other words", async () => {
    const { ledger, asked, call } = desk({}, () => false);
    await call(sh("rm -rf out && mkdir out"));
    await call(write("out/report.txt", "sales"));
    ledger.interrupted();
    expect(await call(sh("mkdir -p out && rm -rf ./out/*"))).toMatch(HELD);
    await call(sh("rm -r out"));
    expect(asked).toHaveLength(1);
    expect(existsSync(join(dir, "out/report.txt"))).toBe(true);
  });

  it("tells of a few folders by name when it is about many", async () => {
    const names = Array.from({ length: 6 }, (_, at) => `old${at}`);
    const { ledger, call } = desk({}, () => false);
    await call(sh(`rm -rf ${names.join(" ")}`));
    for (const name of names) await call(write(`${name}/a.txt`));
    ledger.interrupted();
    const held = await call(sh(`rm -rf ${names.join(" ")}`));
    expect(held).toContain("made since in old2. The same goes for other folders.");
    expect(held).not.toContain("made since in old3");
  });

  it("names what else it would remove, whatever is removed", async () => {
    const { ledger, asked, call } = desk({}, () => false);
    await call(sh("rm -rf photos-old"));
    await call(write("photos-old/new.txt"));
    ledger.interrupted();
    await call(sh("rm -rf photos-old"));
    await call(sh("rm -rf photos-old"));
    expect(asked[0]).toContain(join("photos-old", "new.txt"));
  });
});

describe("a build that is run once more after a cut", () => {
  const scripts = {
    "./build.sh": () => {
      rmSync(join(dir, "dist"), { recursive: true, force: true });
      put("dist/app.js");
    },
    "./add-licence.sh": () => put("dist/LICENCE"),
  };

  it("does not make way for itself over what was added to it", async () => {
    const { ledger, asked, call } = desk(scripts, () => false);
    await call(sh("./build.sh"));
    await call(sh("./add-licence.sh"));
    ledger.interrupted();
    expect(await call(sh("./build.sh"))).toMatch(HELD);
    expect(await call(sh("./add-licence.sh"))).toMatch(HELD);
    await call(sh("./build.sh"));
    expect(asked).toEqual([
      "This already ran once in this reply. Now it may also replace what was made since: " +
        `${join("dist", "LICENCE")}. Say yes only if it should run once more.`,
    ]);
    expect(existsSync(join(dir, "dist/LICENCE"))).toBe(true);
  });

  it.each([
    ["bash build.sh", "dist"],
    ["node scripts/build.js", "dist"],
    ["npm run build", join("packages", "app", "dist")],
    ["npm --prefix far/off/web run build", join("far", "off", "web", "dist")],
  ])("leaves what was added alone, however it is started: %s", async (line, output) => {
    const build = (): void => {
      rmSync(join(dir, output), { recursive: true, force: true });
      put(join(output, "app.js"));
    };
    const licence = (): void => put(join(output, "LICENCE"));
    const { ledger, ran, call } = desk({ [line]: build, "./add-licence.sh": licence }, () => false);
    await call(sh(line));
    await call(sh("./add-licence.sh"));
    ledger.interrupted();
    expect(await call(sh(line))).toMatch(/may also replace what was made since/);
    expect(await call(sh("./add-licence.sh"))).toMatch(HELD);
    expect(ran).toEqual([line, "./add-licence.sh"]);
    expect(existsSync(join(dir, output, "LICENCE"))).toBe(true);
  });

  it("is asked about when there is too much to look through and something was added", async () => {
    const big = {
      "./build.sh": () => {
        for (let at = 0; at < 600; at += 1) put(`dist/${at}.js`);
      },
      "./add-licence.sh": () => put("dist/LICENCE"),
    };
    const { ledger, asked, call } = desk(big, () => true);
    await call(sh("./build.sh"));
    await call(sh("git commit -am one"));
    ledger.interrupted();
    // Nothing has come or gone in there since.
    expect(await call(sh("./build.sh"))).toBe("did ./build.sh");
    expect(asked).toEqual([]);
    await call(sh("./add-licence.sh"));
    ledger.interrupted();
    const held = await call(sh("./build.sh"));
    expect(held).toMatch(/may (?:clear away|also replace)/);
    // One yes is enough for a build, until the turn is cut off again.
    for (let round = 0; round < 3; round += 1) {
      expect(await call(sh("./build.sh"))).toBe("did ./build.sh");
    }
    expect(asked).toHaveLength(1);
  });

  it("just runs when only builds and edits came after it", async () => {
    const both = { ...scripts, "npm run build:types": () => put("dist/app.d.ts") };
    const { ledger, asked, call } = desk(both, () => false);
    await call(sh("./build.sh"));
    await call(sh("npm run build:types"));
    await call(write("src/a.ts"));
    ledger.interrupted();
    expect(await call(sh("./build.sh"))).toBe("did ./build.sh");
    expect(await call(sh("npm run build:types"))).toBe("did npm run build:types");
    expect(asked).toEqual([]);
  });

  it("just runs when what was done since is somewhere else", async () => {
    const { ledger, asked, call } = desk(scripts, () => false);
    await call(sh("./build.sh"));
    await call(sh("git commit -am one"));
    ledger.interrupted();
    expect(await call(sh("./build.sh"))).toBe("did ./build.sh");
    expect(asked).toEqual([]);
  });
});

describe("a step whose result is no longer there", () => {
  it("is done again when all it did was to write a file", async () => {
    const { ledger, asked, call } = desk({}, () => false);
    const line = "echo sales > out/b.txt";
    await call(write("out/a.txt"));
    await call(sh(line));
    ledger.interrupted();
    expect(await call(write("out/a.txt"))).toMatch(HELD);
    rmSync(join(dir, "out"), { recursive: true });
    expect(await call(write("out/a.txt"))).toBe("Saved out/a.txt.");
    expect(await call(sh(line))).toBe(`did ${line}`);
    expect(asked).toEqual([]);
  });

  it("is asked about at once, with that fact, when it may have done more", async () => {
    const line = "./report.sh > out/report.txt";
    const { ledger, asked, call } = desk({ [line]: () => put("out/report.txt") }, () => false);
    await call(sh(line));
    ledger.interrupted();
    expect(await call(sh(line))).toMatch(HELD);
    rmSync(join(dir, "out"), { recursive: true });
    await call(sh(line));
    expect(asked).toEqual([
      "This already ran once in this reply. out/report.txt, which it wrote, is no longer there. " +
        "Say yes only if it should run once more.",
    ]);
  });
});

describe("what is looked at on the disk", () => {
  it("is what was made or changed since, the first few by name", async () => {
    const place = { workspace: dir, home: dir };
    for (const name of ["old.txt", "changed.txt"]) put(`out/deep/${name}`);
    await aMoment();
    const since = Date.now();
    expect(await madeSince(["out"], since, place)).toEqual({ names: [], hasMore: false });
    await aMoment();
    appendFileSync(join(dir, "out/deep/changed.txt"), "more");
    expect(await madeSince(["out"], since, place)).toEqual({
      names: [join("out", "deep", "changed.txt")],
      hasMore: false,
    });
    for (let at = 0; at < 5; at += 1) put(`out/new${at}.txt`);
    const many = await madeSince(["out"], since, place);
    expect(many?.names).toHaveLength(3);
    expect(many?.hasMore).toBe(true);
    // Every folder a build puts things in, here and one level down.
    put("app/dist/a.js");
    put("notes/a.txt");
    const outputs = await madeSince(["app/*"], since, place);
    expect(outputs?.names).toEqual([join("app", "dist", "a.js")]);
    rmSync(join(dir, "out"), { recursive: true });
    expect((await madeSince(["*"], since, place))?.names).toEqual([join("app", "dist", "a.js")]);
    put("packages/web/dist/b.js");
    expect((await madeSince(["*"], since, place))?.names).toEqual([
      join("app", "dist", "a.js"),
      join("packages", "web", "dist", "b.js"),
    ]);
    expect((await madeSince(["nowhere"], since, place))?.names).toEqual([]);
  });

  it("ends at one limit for everything a single call clears away", async () => {
    const place = { workspace: dir, home: dir };
    for (const folder of ["a", "b"]) {
      for (let at = 0; at < 300; at += 1) put(`${folder}/${at}.js`);
    }
    await aMoment();
    const nothing = { names: [], hasMore: false };
    const look = fullLook();
    expect(await madeSince(["a"], Date.now(), place, look)).toEqual(nothing);
    expect(await madeSince(["b"], Date.now(), place, look)).toBeNull();
    expect(await madeSince(["b"], Date.now(), place)).toEqual(nothing);
  });

  it.each(["$OUT/a", "%TEMP%\\a", "out/*.js", "-", "~other/a"])("is not %s", async (path) => {
    const place = { workspace: dir, home: dir };
    expect(await madeSince([path], 0, place)).toBeNull();
    expect(await areGone([path], place)).toBe(false);
    expect(whereabouts([path], place)("out")).toBe(true);
  });

  it("is nothing where the folder of the turn is not known", async () => {
    expect(await madeSince(["out"], 0, null)).toBeNull();
    expect(await areGone(["out"], null)).toBe(false);
    expect(whereabouts(["a.txt"], null)("out")).toBe(true);
    expect(whereabouts([], null)("out")).toBe(false);
  });

  it("does not depend on how deep the folder of the turn is", () => {
    const usual = Array.from({ length: 2_000 }, (_, at) => `src/part${at % 90}/file${at}.ts`);
    for (const deep of [dir, join(dir, "far/down/".repeat(40))]) {
      const isIn = whereabouts(usual, { workspace: deep, home: dir });
      expect(isIn("dist")).toBe(false);
      expect(isIn("src/part7")).toBe(true);
      expect(isIn("*")).toBe(false);
    }
  });

  it("tells a path in a folder from one beside it", () => {
    const place = { workspace: dir, home: dir };
    expect(whereabouts(["out/a.txt"], place)("out")).toBe(true);
    expect(whereabouts([join(dir, "Out", "a.txt")], place)("out")).toBe(true);
    expect(whereabouts(["out2/a.txt", "src/out.txt"], place)("out")).toBe(false);
    expect(whereabouts(["app/dist/a.txt"], place)("*")).toBe(true);
    expect(whereabouts(["src/a.txt"], place)("*")).toBe(false);
  });
});

describe("a call in a turn in which a lot was done", () => {
  const lines = (count: number, line: (at: number) => string): string =>
    Array.from({ length: count }, (_, at) => line(at)).join("\n");
  const folders = (from: number, count: number): string =>
    lines(count, (at) => `p${from + at}/dist`).replace(/\n/g, " ");

  it.each([
    ["one line that clears 900 folders", `rm -rf ${folders(0, 900)}`],
    ["200 lines that clear 20 each", lines(200, (at) => `rm -rf ${folders(at * 20, 20)}`)],
    ["200 lines that clean up", lines(200, () => "make clean")],
  ])("is looked up in no time: %s", async (_what, command) => {
    const ledger = new ClusterTurnLedger({ workspace: dir, home: dir });
    ledger.record(TOOLS.runCommand, { command }, "ok");
    for (let call = 0; call < 13; call += 1) {
      const written = lines(190, (at) => `echo ${at} > src/f${call}-${at}.txt`);
      ledger.record(TOOLS.runCommand, { command: written }, "ok");
    }
    ledger.interrupted();
    await ledger.isHeldRepeat(TOOLS.runCommand, { command });
    const before = process.cpuUsage();
    for (let round = 0; round < 5; round += 1) {
      await ledger.isHeldRepeat(TOOLS.runCommand, { command });
    }
    const { user, system } = process.cpuUsage(before);
    // Below 20 ms each on an idle computer, so this leaves room for a busy one.
    expect((user + system) / 5_000).toBeLessThan(150);
  });

  it("does not tell apart where thousands of long paths are", () => {
    const place = { workspace: dir, home: dir };
    const long = Array.from({ length: 2_000 }, (_, at) => `${`${at}`.repeat(9)}/`.repeat(60));
    const before = process.cpuUsage();
    expect(whereabouts(long, place)("dist")).toBe(true);
    const { user, system } = process.cpuUsage(before);
    expect((user + system) / 1_000).toBeLessThan(150);
    const usual = Array.from({ length: 2_000 }, (_, at) => `src/part${at % 90}/file${at}.ts`);
    expect(whereabouts(usual, place)("dist")).toBe(false);
    expect(whereabouts([...usual, "dist/a.js"], place)("dist")).toBe(true);
  });

  it("still knows of a call after hundreds under the same name", async () => {
    const ledger = new ClusterTurnLedger({ workspace: dir, home: dir });
    const inFolder = (folder: string) => ({ command: `cd ${folder} && ./deploy.sh` });
    ledger.record(TOOLS.runCommand, inFolder("shop"), "ok");
    ledger.interrupted();
    expect(await ledger.isHeldRepeat(TOOLS.runCommand, inFolder("blog"))).toBe(false);
    for (let at = 0; at < 400; at += 1) {
      ledger.record(TOOLS.runCommand, inFolder(`site${at}`), "ok");
    }
    expect(await ledger.isHeldRepeat(TOOLS.runCommand, inFolder("shop"))).toBe(true);
  });
});

describe("in the brain", () => {
  afterEach(() => expectNoThrownErrors());
  let home: string;
  let reminders: ReminderStore | null = null;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "astra-cuts-brain-"));
  });
  afterEach(async () => {
    await reminders?.flush();
    reminders?.dispose();
    reminders = null;
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  /** A brain that keeps reminders, where every question it asks is answered with yes. */
  async function brainWithReminders(): Promise<{
    rig: Awaited<ReturnType<typeof scriptedBrain>>;
    set: () => string[];
    use: (prompt: Prompted, made: [string, Record<string, unknown>]) => Promise<string>;
  }> {
    reminders = new ReminderStore(join(home, "reminders.json"), () => undefined);
    const store = reminders;
    const missions = { getLeaseGuard: () => null, running: () => [] };
    const rig = await scriptedBrain(home, {
      maxToolSteps: 4,
      holdTimers: fakeHoldTimers(),
      deps: {
        ship: {
          reminders,
          missions: missions as unknown as MissionControl,
          deckLogFile: join(home, "log.md"),
        },
      },
      onEmit: (event: BrainEvent) => {
        if (event.type !== "permission") return;
        queueMicrotask(() => rig.brain.answerPermission(event.request.id, "allow"));
      },
    });
    return {
      rig,
      set: () => store.list().map(({ text }) => text),
      use: async (prompt, [toolName, args]) => {
        const found = prompt.functions[toolName];
        if (!found) throw new Error(`no ${toolName}`);
        return String(await found.handler(args));
      },
    };
  }
  const sum: [string, Record<string, unknown>] = [TOOLS.calculate, { expression: "2 + 2" }];

  it("a long job that goes on by itself sets no reminder twice, and a new message may", async () => {
    const { rig, set, use } = await brainWithReminders();
    const results: string[] = [];
    rig.script.reply = async (prompt, turn) => {
      results.push(await use(prompt, remind("bins")));
      // Up to the last step of the segment, so that the job goes on in the next one.
      const sums = turn === 1 ? 3 : 0;
      for (let at = 0; at < sums; at += 1) {
        await use(prompt, [TOOLS.calculate, { expression: `${at} + 2` }]);
      }
      prompt.say(turn === 1 ? "Two folders are done, the others come next." : "All done.");
    };
    rig.brain.send("Check the folders and remind me of the bins");
    await rig.brain.whenIdle();
    expect(rig.prompts).toHaveLength(2);
    expect(results[1]).toMatch(HELD);
    expect(set()).toEqual(["bins"]);

    rig.brain.send("Remind me of the bins once more");
    await rig.brain.whenIdle();
    expect(set()).toEqual(["bins", "bins"]);
    await rig.brain.dispose();
  });

  it("a call that is held back is a step like any other, so the job still goes on", async () => {
    const { rig, set, use } = await brainWithReminders();
    rig.script.reply = async (prompt, turn) => {
      if (turn < 3) {
        await use(prompt, remind("bins"));
        await use(prompt, remind("mum"));
        await use(prompt, sum);
        await use(prompt, [TOOLS.calculate, { expression: `${turn} + 5` }]);
      }
      prompt.say(turn < 3 ? "Some folders are done, the others come next." : "All done.");
    };
    rig.brain.send("Check the folders and remind me of the bins and of mum");
    await rig.brain.whenIdle();
    expect(rig.prompts).toHaveLength(3);
    expect(set()).toEqual(["bins", "mum"]);
    await rig.brain.dispose();
  });

  it.each([
    ["may say that a step held back is done", "I've set the reminder for the bins.", true],
    ["may not say so of what was never done", "I've sent the email to Anna.", false],
  ])("she %s", async (_what, claim, stands) => {
    const { rig, set, use } = await brainWithReminders();
    rig.script.reply = async (prompt, turn) => {
      await use(prompt, remind("bins"));
      for (let at = 0; turn === 1 && at < 3; at += 1) {
        await use(prompt, [TOOLS.calculate, { expression: `${at} + 2` }]);
      }
      prompt.say(turn === 1 ? "Two folders are done, the others come next." : claim);
    };
    rig.brain.send("Check the folders and remind me of the bins");
    await rig.brain.whenIdle();
    const said = rig.events.map((event) => (event.type === "text" ? event.delta : "")).join("");
    expect(set()).toEqual(["bins"]);
    expect(said.includes(claim)).toBe(stands);
    await rig.brain.dispose();
  });

  it("an edit he cuts in with does not start the job over", async () => {
    const { rig, set, use } = await brainWithReminders();
    const results: string[] = [];
    rig.script.reply = async (prompt, turn) => {
      results.push(await use(prompt, remind("bins")));
      if (turn === 1) {
        expect(rig.brain.holdForWords()).toBe("held");
        rig.brain.send("and in blue, please");
        await use(prompt, sum);
      }
      prompt.say("Done.");
    };
    rig.brain.send("Remind me of the bins and paint the page green");
    await rig.brain.whenIdle();
    expect(rig.prompts).toHaveLength(2);
    expect(results[1]).toMatch(HELD);
    expect(set()).toEqual(["bins"]);
    await rig.brain.dispose();
  });

  it("nobody is asked, and she is told what happened, in an answer to another device", async () => {
    const { rig, use } = await brainWithReminders();
    const results: string[] = [];
    rig.script.reply = async (prompt) => {
      results.push(await use(prompt, remind("bins")));
      prompt.repeatedCalls?.ledger?.interrupted();
      results.push(await use(prompt, remind("bins")));
      prompt.say("Done.");
    };
    rig.brain.send("Remind me of the bins", { away: true });
    await rig.brain.whenIdle();
    expect(results[1]).toMatch(/no way to ask/);
    await rig.brain.dispose();
  });
});

describe("a larger model that answers in place of the first", () => {
  it("does not do again what the first one did", async () => {
    const { ledger, ran, call } = desk();
    const session = (reply: () => Promise<string>): ChatSessionLike =>
      ({
        prompt: reply,
        getChatHistory: () => [],
        setChatHistory: () => undefined,
        dispose: () => undefined,
      }) as unknown as ChatSessionLike;
    const results: string[] = [];
    const cascade = new CascadeAwareSession(
      session(async () => {
        await call(remind("bins"));
        return "I am not sure.";
      }),
      new CascadeController({
        config: { ...DEFAULT_CASCADE_CONFIG, enabled: true },
        escalationTarget: { provider: "openai", modelId: "larger" },
      }),
      () =>
        Promise.resolve({
          leavesMachine: false,
          targetLabel: "Larger",
          session: session(async () => {
            results.push(await call(remind("bins")));
            return "The reminder is set.";
          }),
        }),
    );
    await cascade.prompt("Remind me of the bins", {
      repeatedCalls: {
        ledger,
        onlyLooks: () => false,
        askFirst: (_reason, run) => run(),
        watchCall: () => () => false,
      },
    });
    expect(results[0]).toMatch(HELD);
    expect(ran).toEqual(["bins"]);
  });
});
