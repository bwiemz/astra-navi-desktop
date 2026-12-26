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
  utimesSync,
  writeFileSync,
} from "node:fs";
import type * as FileSystem from "node:fs/promises";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CascadeController, DEFAULT_CASCADE_CONFIG } from "../src/core/cascade.ts";
import { CascadeAwareSession } from "../src/core/cascadeSession.ts";
import { ClusterTurnLedger } from "../src/core/clusterTurnLedger.ts";
import { LookLeft, madeSince, Picture, Written } from "../src/core/madeSince.ts";
import {
  OpenAiCompatibleSession,
  type ChatSessionLike,
  type RepeatedCallRules,
} from "../src/core/openaiBackend.ts";
import type { MissionControl } from "../src/core/missions.ts";
import { TOOLS } from "../src/core/permissions.ts";
import { ReminderStore } from "../src/core/reminders.ts";
import type { ChatSessionModelFunctions } from "../src/core/toolFunction.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { fakeHoldTimers } from "./helpers/fakeHoldTimers.ts";
import { expectNoThrownErrors, scriptedBrain, type Prompted } from "./helpers/scriptedBrain.ts";

/** What another disk tells otherwise than the one the tests are run on. */
interface Disk {
  /** It lists by name, as NTFS does. */
  isSorted?: boolean;
  /** It takes so long for every 50 names. */
  waitMs?: number;
  /** Its clock is that much ahead of the one of this program, or behind. */
  aheadMs?: number;
  /**
   * It keeps dates as FAT does on Windows: when a file was written in steps of two seconds, when it
   * was made in steps of ten milliseconds, and not at all when it or a folder was changed.
   */
  isFat?: boolean;
  /** Files were born long ago: they have taken the place of others by the same name. */
  isReborn?: boolean;
}
/** By itself Windows dates files up to 16 ms ahead, and Linux up to 10 ms behind: 20 with that. */
const [AHEAD_MS, BEHIND_MS] = process.platform === "win32" ? [4, 20] : [20, 10];
const DISKS: [string, Disk][] = [
  ["this disk", {}],
  ["a disk that is ahead", { isSorted: true, aheadMs: AHEAD_MS }],
  ["a disk that is behind", { aheadMs: -BEHIND_MS }],
  ["a FAT disk", { isSorted: true, isFat: true }],
];
const disk = vi.hoisted(() => ({ now: {} as Disk }));
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof FileSystem>();
  async function* listed(folder: string) {
    const all = await real.readdir(folder, { withFileTypes: true });
    all.sort((a, b) => (a.name.toUpperCase() < b.name.toUpperCase() ? -1 : 1));
    for (const [at, entry] of all.entries()) {
      if (at % 50 === 0) await new Promise((done) => setTimeout(done, disk.now.waitMs ?? 0));
      yield entry;
    }
  }
  return {
    ...real,
    opendir: async (...asked: [string, { bufferSize: number }]) =>
      disk.now.isSorted ? listed(asked[0]) : await real.opendir(...asked),
    lstat: async (...asked: [string, { bigint?: false }?]) => {
      const info = await real.lstat(...asked);
      const { aheadMs = 0, isFat = false, isReborn = false } = disk.now;
      if (isReborn) return Object.assign(info, { birthtimeMs: 1_000_000 });
      if (aheadMs === 0 && !isFat) return info;
      const [ctimeMs, birthtimeMs] = [info.ctimeMs + aheadMs, info.birthtimeMs + aheadMs];
      const mtimeMs = isFat && info.isDirectory() ? birthtimeMs : info.mtimeMs + aheadMs;
      const steps = {
        mtimeMs: mtimeMs - (mtimeMs % 2_000),
        birthtimeMs: birthtimeMs - (birthtimeMs % 10),
      };
      // What is not kept is the first day of 1601 there.
      return Object.assign(
        info,
        isFat ? { ctimeMs: -11_644_473_600_000, ...steps } : { ctimeMs, mtimeMs, birthtimeMs },
      );
    },
  };
});
afterEach(() => {
  disk.now = {};
});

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
/** Long enough to tell what came first by a clock that is not the one of the disk. */
const aMoment = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60));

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
  rules: RepeatedCallRules;
  tools: ChatSessionModelFunctions;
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
      {
        description: name,
        params: { type: "object", properties: { command: { type: "string" } } },
        handler: (args: Record<string, unknown>) => Promise.resolve(act(name, args)),
      },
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
    rules,
    tools: guarded,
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

describe("a job that goes on by itself", () => {
  const DEPLOYED_BEFORE_EDIT =
    "This already ran once in this reply. Since then this was done: write_file app.conf. " +
    "Say yes only if it should run once more.";

  it.each([
    ["goes on by itself", {}],
    ["is gone on with as he cuts in", { byUser: true }],
  ])("asks at once about what an edit may have been for: %s", async (_what, cut) => {
    let answer = false;
    const { ledger, ran, asked, call } = desk({}, () => answer);
    await call(sh("./deploy.sh"));
    await call(write("app.conf", "port=8080"));
    ledger.interrupted(cut);
    expect(await call(sh("./deploy.sh"))).toMatch(/not approved/);
    expect(asked).toEqual([DEPLOYED_BEFORE_EDIT]);

    ledger.interrupted({ byUser: true });
    answer = true;
    expect(await call(sh("./deploy.sh"))).toBe("did ./deploy.sh");
    expect(ran).toEqual(["./deploy.sh", "app.conf", "./deploy.sh"]);
  });

  it("asks one question when it is all done from the top, and does no deed twice", async () => {
    const { ledger, ran, asked, call } = desk({}, () => false);
    const deeds = [sh("./deploy.sh"), sh("./send.sh"), remind("bins"), sh("./pay.sh 5")];
    for (const step of [...deeds, write("app.conf")]) await call(step);
    ledger.interrupted();
    for (const step of deeds) expect(await call(step)).toMatch(HELD);
    await call(write("app.conf"));
    expect(asked).toEqual([
      expect.stringMatching(
        /Since then this was done: set_reminder.*; \.\/pay\.sh 5; write_file app\.conf\./,
      ) as string,
    ]);
    expect(ran.filter((did) => did !== "app.conf")).toHaveLength(deeds.length);
  });

  it("asks nothing in a loop it is in, once it has done something new", async () => {
    const { ledger, ran, asked, call } = desk({}, () => false);
    for (let round = 0; round < 6; round += 1) {
      await call(write("app.conf", `port=${round}`));
      await call(sh("./app"));
      await call(sh(`git commit -am ${round}`));
      await call(sh("git push"));
      if (round % 2 === 1) ledger.interrupted();
    }
    expect(ran).toHaveLength(24);
    expect(asked).toEqual([]);
  });

  it("keeps the newer text of a file, whatever new it has done", async () => {
    const { ledger, asked, call } = desk({}, () => false);
    for (const content of ["old", "new"]) await call(write("app.conf", content));
    ledger.interrupted();
    expect(await call(write("app.conf", "old"))).toMatch(HELD);
    await call(sh("./app"));
    expect(await call(write("app.conf", "old"))).toMatch(/not approved/);
    expect(readFileSync(join(dir, "app.conf"), "utf8")).toBe("new");
    expect(asked).toEqual([expect.stringMatching(/replace .* since: app\.conf\./) as string]);
  });

  it("sets no reminder twice, whatever new it has done", async () => {
    const { ledger, ran, call } = desk({}, () => false);
    await call(remind("bins"));
    ledger.interrupted();
    await call(sh("./new.sh"));
    expect(await call(remind("bins"))).toMatch(HELD);
    expect(ran).toEqual(["bins", "./new.sh"]);
  });

  it("is asked about each time it is cut off, with how often it was done", async () => {
    const { ledger, asked, call } = desk({}, () => true);
    await call(sh("./deploy.sh"));
    for (let round = 0; round < 4; round += 1) {
      await call(write("app.conf", `port=${round}`));
      ledger.interrupted();
      expect(await call(sh("./deploy.sh"))).toBe("did ./deploy.sh");
    }
    expect(asked.map((reason) => / ran (.*?) in this/.exec(reason)?.[1])).toEqual([
      "once",
      "twice",
      "3 times",
      "4 times",
    ]);
  });

  it("is not asked about again after a no, and does not happen, whatever new is done", async () => {
    const { ledger, ran, asked, call } = desk({}, () => false);
    await call(sh("./deploy.sh"));
    await call(write("app.conf"));
    ledger.interrupted();
    await call(sh("./deploy.sh"));
    await call(sh("./new.sh"));
    expect(await call(sh("./deploy.sh"))).toMatch(/not approved/);
    ledger.interrupted();
    await call(sh("./newer.sh"));
    expect(await call(sh("./deploy.sh"))).toMatch(/not approved/);
    expect(asked).toHaveLength(1);
    expect(ran.filter((did) => did === "./deploy.sh")).toHaveLength(1);
  });

  it("gives no receipt for a second run that was wanted and did not happen", async () => {
    const receipts: unknown[] = [];
    const ledger = new ClusterTurnLedger({ workspace: dir, home: dir });
    const deploy = { handler: () => Promise.resolve("deployed") };
    const tools = { [TOOLS.runCommand]: deploy } as unknown as ChatSessionModelFunctions;
    const guarded = ledger.guard(tools, {
      onlyLooks: () => false,
      askFirst: () => Promise.resolve("The user said no to this."),
      watchCall: () => () => false,
      canAsk: () => false,
      onHeld: ({ made }) => receipts.push(made?.result ?? null),
    });
    const run = (command: string): unknown =>
      guarded[TOOLS.runCommand]?.handler({ command, why: "x" } as never);
    await run("./deploy.sh");
    ledger.interrupted();
    await run("./deploy.sh");
    ledger.record(TOOLS.writeFile, { path: "app.conf", content: "8080" }, "Saved app.conf.");
    ledger.interrupted();
    await run("./deploy.sh");
    expect(receipts).toEqual(["deployed", null]);
  });
});

describe("a conversation that was shortened to fit the model's context", () => {
  const sent = (...lines: string[]): { tool_calls: object[] }[] =>
    lines.map((command) => ({
      tool_calls: [
        { function: { name: "run_command", arguments: JSON.stringify(sh(command)[1]) } },
      ],
    }));

  it("cuts off the calls that are no longer in it, and only those", async () => {
    const { ledger, ran, asked, call } = desk({}, () => false);
    for (const line of ["./deploy.sh", "ls", "./notify.sh team"]) await call(sh(line));
    ledger.shortenedTo(sent("./deploy.sh", "ls", "./notify.sh team") as never);
    expect(ledger.handOverNote()).toBeNull();
    ledger.shortenedTo(sent("ls", "./notify.sh team") as never);
    // What the model still sees it may do once more, as before.
    await call(sh("./notify.sh team"));
    await call(write("notes.md"));
    await call(sh("bash deploy.sh"));
    expect(ran.join(" ; ")).toBe(
      "./deploy.sh ; ls ; ./notify.sh team ; ./notify.sh team ; notes.md",
    );
    expect(asked).toEqual([expect.stringMatching(/^This already ran once/) as string]);
  });

  it.each([
    [8_192, 1],
    [32_768, 2],
  ])(
    "happens as a session makes room in %i tokens: a deploy runs %i times",
    async (size, times) => {
      const looks = Array.from({ length: 9 }, (_, at) => `cat part${at}.md`);
      const lines = ["./deploy.sh", ...looks, "bash deploy.sh"];
      const fetchImpl = async (): Promise<Response> => {
        const line = lines.shift();
        const call = { name: "run_command", arguments: JSON.stringify({ command: line }) };
        const message = line
          ? { content: "", tool_calls: [{ id: line, type: "function", function: call }] }
          : { content: "Done." };
        return Response.json({ choices: [{ message }] });
      };
      const { ledger, ran, rules, tools } = desk(
        Object.fromEntries(looks.map((line) => [line, () => "lorem ipsum dolor ".repeat(150)])),
      );
      const session = new OpenAiCompatibleSession(
        {
          provider: "openai-compatible",
          preset: "custom",
          baseUrl: "http://127.0.0.1:9/v1",
          model: "test",
          apiKey: "",
        },
        "You are Astra Navi.",
        fetchImpl,
        size,
      );
      await session.prompt("Deploy it and read the parts", {
        functions: tools,
        repeatedCalls: { ...rules, ledger },
        maxToolSteps: 20,
      });
      expect(ran.filter((line) => line.endsWith("deploy.sh"))).toHaveLength(times);
    },
  );
});

describe.each(DISKS)("a folder that is cleared away once more after a cut: %s", (_, other) => {
  beforeEach(() => {
    disk.now = other;
  });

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
    // The same text in it changes nothing.
    await call(write("out/report.txt", "sales"));
    expect(await call(sh("rm -rf out && mkdir out"))).toMatch(/not approved/);
    expect(asked).toEqual([
      "Part of this (rm -rf out) already ran once in this reply. Now it would also remove " +
        `what was made since: ${join("out", "report.txt")}. Say yes only if it should run once more.`,
    ]);
    expect(readFileSync(join(dir, "out/report.txt"), "utf8")).toBe("sales");
    expect(ran.filter((did) => did.startsWith("rm"))).toHaveLength(1);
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

  it("is kept when there is too much in it to look through, but it is known what was made", async () => {
    const line = "rm -rf dist && npm run build";
    const build = (): void => {
      for (let at = 0; at < 600; at += 1) put(`dist/${at}.js`);
    };
    const report = "./make-report.sh > dist/report.txt";
    const tools = { [line]: build, [report]: () => put("dist/report.txt") };
    const { ledger, asked, call } = desk(tools, () => false);
    await call(sh(line));
    await call(write("src/a.ts"));
    ledger.interrupted();
    expect(await call(sh(line))).toBe(`did ${line}`);
    await call(sh(report));
    ledger.interrupted();
    expect(await call(sh(line))).toMatch(/what was made since in dist/);
    await call(sh(line));
    expect(asked[0]).toMatch(/already ran twice.*what was made since: dist.report\.txt\./);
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
    expect(held).toContain("made since in old0, old1, old2 and other places.");
    expect(held).not.toContain("old3,");
  });

  it("goes without a question when builds have made again what is in it", async () => {
    const loop = {
      "npm run build": () => put("dist/app.js"),
      "./add-licence.sh": () => put("dist/LICENCE"),
    };
    const { ledger, asked, call } = desk(loop, () => false);
    for (let round = 0; round < 3; round += 1) {
      await call(sh("rm -rf dist"));
      expect(existsSync(join(dir, "dist"))).toBe(false);
      await call(sh("npm run build"));
      ledger.interrupted();
    }
    expect(asked).toEqual([]);
    await call(sh("./add-licence.sh"));
    ledger.interrupted();
    expect(await call(sh("rm -rf dist"))).toMatch(/in dist\./);
    await call(sh("rm -rf dist"));
    expect(asked).toEqual([expect.stringContaining(join("dist", "LICENCE")) as string]);
    expect(existsSync(join(dir, "dist/LICENCE"))).toBe(true);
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

describe.each(DISKS)("a build that is run once more after a cut: %s", (_, other) => {
  beforeEach(() => {
    disk.now = other;
  });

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
    await call(sh("./add-licence.sh"));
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
    expect(ran).toEqual([line, "./add-licence.sh"]);
    expect(existsSync(join(dir, output, "LICENCE"))).toBe(true);
  });

  it.each(["public", "site/en", "_book"])(
    "fills a folder whatever it is called: %s",
    async (output) => {
      const build = (): void => {
        rmSync(join(dir, output), { recursive: true, force: true });
        put(join(output, "index.html"));
      };
      const { ledger, ran, asked, call } = desk({ "node build.js": build }, () => false);
      put(join(output, "old.html"));
      await call(sh("node build.js"));
      await call(write(`${output}/extra.txt`));
      ledger.interrupted();
      for (let time = 0; time < 2; time += 1) {
        expect(await call(sh("node build.js"))).toMatch(HELD);
      }
      expect(asked).toEqual([
        "This already ran once in this reply. Now it may also replace what was made since: " +
          `${join(output, "extra.txt")}. Say yes only if it should run once more.`,
      ]);
      expect(ran).toEqual(["node build.js", `${output}/extra.txt`]);
      expect(existsSync(join(dir, output, "extra.txt"))).toBe(true);
    },
  );

  it("fills a folder on Windows, too, where files take over the dates of older ones", async () => {
    disk.now = { isReborn: true };
    const system = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const { ledger, asked, call } = desk(
        { "node build.js": () => put("_book/a.html") },
        () => false,
      );
      put("src/a.js");
      await aMoment();
      await call(sh("node build.js"));
      await call(write("src/b.js"));
      ledger.interrupted();
      expect(await call(sh("node build.js"))).toBe("did node build.js");
      await call(write("_book/extra.txt"));
      ledger.interrupted();
      expect(await call(sh("node build.js"))).toMatch(HELD);
      expect(asked).toEqual([]);
    } finally {
      Object.defineProperty(process, "platform", { value: system });
    }
  });

  it("just runs when it only adds to a folder with other things in it", async () => {
    const { ledger, asked, call } = desk(
      { "node build.js": () => put("src/made.js") },
      () => false,
    );
    put("src/a.js");
    await aMoment();
    await call(sh("node build.js"));
    await call(write("src/b.js"));
    ledger.interrupted();
    expect(await call(sh("node build.js"))).toBe("did node build.js");
    expect(asked).toEqual([]);
  });

  it.each([0, 5])("is asked about when something was added to too much, %s ms slow", async (ms) => {
    disk.now = { ...other, waitMs: ms };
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
    expect(await call(sh("./build.sh"))).toMatch(HELD);
    // One yes is enough for a build, until the turn is cut off again.
    for (let round = 0; round < 3; round += 1) {
      expect(await call(sh("./build.sh"))).toBe("did ./build.sh");
    }
    expect(asked).toEqual([
      expect.stringContaining("may also replace what was made since: dist") as string,
    ]);
  });

  it.each<[string, boolean, [string, Record<string, unknown>]]>([
    ["a program", true, sh("./gen.sh")],
    ["a program that is sent to a file", true, sh("./gen.sh > log.txt")],
    ["a copy of nobody knows how much", true, sh("cp -r assets dist/")],
    ["a file somewhere", true, sh('echo x > "$OUT/a.js"')],
    ["clicks", true, [TOOLS.operate, { action: "click", name: "Export" }]],
    ["a tool of someone else", true, ["archive.unpack", { archive: "a.zip" }]],
    ["a commit", false, sh('git add -A && git commit -m "one"')],
    ["a named file", false, sh("echo x > notes.txt && cp notes.txt more.txt")],
    ["a file of a tool", false, write("notes.txt")],
    ["a test", false, sh("npm test")],
    ["packages", false, sh("npm install left-pad")],
    ["a reminder", false, remind("bins")],
  ])("goes by what came since where the disk cannot tell: %s", async (_, isHeld, between) => {
    for (let at = 0; at < 600; at += 1) put(`dist/${at}.js`);
    await aMoment();
    const ledger = new ClusterTurnLedger({ workspace: dir, home: dir });
    const build = { command: "./build.sh" };
    ledger.record(TOOLS.runCommand, build, "ok");
    ledger.record(between[0], between[1], "ok");
    ledger.interrupted();
    expect(await ledger.isHeldRepeat(TOOLS.runCommand, build)).toBe(isHeld);
  });

  it("is asked about for what was added before another build, and not for what that one made", async () => {
    const both = { ...scripts, "npm run build:types": () => put("dist/app.d.ts") };
    const { ledger, asked, call } = desk(both, () => false);
    await call(sh("./build.sh"));
    await call(sh("./add-licence.sh"));
    await call(sh("npm run build:types"));
    ledger.interrupted();
    await call(sh("./build.sh"));
    await call(sh("./build.sh"));
    expect(asked).toEqual([
      expect.stringContaining(`since: ${join("dist", "LICENCE")}.`) as string,
    ]);
  });

  it("is asked about for a file that is older than the build, but was put there after it", async () => {
    const copy = "cp -p ../old/* dist/";
    const added = (): void => {
      put("dist/old.js");
      utimesSync(join(dir, "dist/old.js"), 1_000_000, 1_000_000);
    };
    const { ledger, asked, call } = desk({ ...scripts, [copy]: added }, () => false);
    await call(sh("./build.sh"));
    await call(sh(copy));
    ledger.interrupted();
    await call(sh("./build.sh"));
    await call(sh("./build.sh"));
    expect(asked).toEqual([expect.stringContaining(join("dist", "old.js")) as string]);
  });

  it.each(["before", "after"])(
    "is asked about for what somebody else has put there %s the cut",
    async (when) => {
      const { ledger, asked, call } = desk(scripts, () => false);
      await call(sh("./build.sh"));
      if (when === "after") ledger.interrupted();
      put("dist/mine.txt");
      if (when === "before") ledger.interrupted();
      await call(sh("./build.sh"));
      await call(sh("./build.sh"));
      expect(asked).toEqual([expect.stringContaining(join("dist", "mine.txt")) as string]);
    },
  );

  it.each([true, false])("goes by dates where nobody looked in time: added %s", async (isAdded) => {
    const ledger = new ClusterTurnLedger({ workspace: dir, home: dir });
    const did = async (command: string, make: () => void): Promise<void> => {
      const beganAt = Date.now();
      make();
      ledger.record(TOOLS.runCommand, { command }, "ok", beganAt);
      await aMoment();
    };
    await did("./build.sh", scripts["./build.sh"]);
    if (isAdded) await did("./add-licence.sh", scripts["./add-licence.sh"]);
    await did("npm run build:types", () => put("dist/app.d.ts"));
    ledger.interrupted();
    const build = { command: "./build.sh" };
    expect(await ledger.isHeldRepeat(TOOLS.runCommand, build)).toBe(isAdded);
  });

  it("just runs when it had not come to its end when it was cut off", async () => {
    const { ledger, rules } = desk({}, () => false);
    let end = (): void => undefined;
    let runs = 0;
    const build = async (): Promise<string> => {
      runs += 1;
      put("dist/a.js", String(runs));
      if (runs === 1) await new Promise<void>((resolve) => (end = resolve));
      put("dist/b.js", String(runs));
      return "ok";
    };
    const tool = { description: "", params: { type: "object", properties: {} }, handler: build };
    const tools = ledger.guard({ [TOOLS.runCommand]: tool } as never, rules);
    const line = { command: "./build.sh" } as never;
    const first = tools[TOOLS.runCommand]?.handler(line);
    await aMoment();
    ledger.interrupted();
    put("dist/late.js");
    expect(await tools[TOOLS.runCommand]?.handler(line)).toBe("ok");
    end();
    await first;
    expect(runs).toBe(2);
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

describe.each(DISKS)("a step whose result is no longer there: %s", (_, other) => {
  beforeEach(() => {
    disk.now = other;
  });

  it("is done again when all it did was to write a file", async () => {
    const line = "echo sales > out/b.txt";
    const { ledger, asked, call } = desk({ [line]: () => put("out/b.txt") }, () => false);
    await call(write("out/a.txt"));
    await call(sh(line));
    ledger.interrupted();
    rmSync(join(dir, "out"), { recursive: true });
    expect(await call(write("out/a.txt"))).toBe("Saved out/a.txt.");
    expect(await call(sh(line))).toBe(`did ${line}`);
    expect(asked).toEqual([]);
  });

  it("is made once more for a job that begins with it, and what that job sends is not", async () => {
    const { ledger, ran, asked, call } = desk({}, () => false);
    const job = [
      write("key.json", "secret"),
      sh("./deploy.sh --key key.json"),
      sh("rm -f key.json"),
    ];
    for (const step of job) await call(step);
    ledger.interrupted();
    for (const step of job) await call(step);
    expect(existsSync(join(dir, "key.json"))).toBe(false);
    expect(ran).toEqual([
      "key.json",
      "./deploy.sh --key key.json",
      "rm -f key.json",
      "key.json",
      "rm -f key.json",
    ]);
    // Written once more all the same, it is this model's own to take away.
    expect(await call(job[0] as [string, Record<string, unknown>])).toBe("Saved key.json.");
    expect(await call(sh("rm -f key.json"))).toBe("did rm -f key.json");
    expect(existsSync(join(dir, "key.json"))).toBe(false);
    expect(asked).toEqual([]);
  });

  it("keeps a file that something else has put there since it was removed", async () => {
    const { ledger, asked, call } = desk(
      { "./make-notes.sh": () => put("notes.txt") },
      () => false,
    );
    await call(sh("rm -f notes.txt"));
    await call(sh("./make-notes.sh"));
    ledger.interrupted();
    expect(await call(sh("rm -f notes.txt"))).toMatch(HELD);
    expect(await call(sh("rm -f notes.txt"))).toMatch(/not approved/);
    expect(asked).toEqual([expect.stringContaining("notes.txt") as string]);
    expect(existsSync(join(dir, "notes.txt"))).toBe(true);
  });
});

describe("what is looked at on the disk", () => {
  const made = (
    paths: string[],
    from: number,
    written: string[] = [],
    look = new LookLeft(),
    isUnclear = false,
  ) => {
    const place = { workspace: dir, home: dir };
    const call = { from, to: from };
    const since = { call, after: 1, until: 1, written: new Written(written, place), isUnclear };
    const build = { ...call, no: 1, part: 0, isAgain: true };
    const turn = { place, picture: new Picture(), count: 1, calls: [build] };
    return madeSince({ paths, isCertain: true, isWide: false }, since, turn, look);
  };

  it("is what was made or changed since, the first few by name", async () => {
    for (const name of ["old.txt", "changed.txt"]) put(`out/deep/${name}`);
    await aMoment();
    const since = Date.now();
    expect(await made(["out"], since)).toEqual([]);
    await aMoment();
    appendFileSync(join(dir, "out/deep/changed.txt"), "more");
    expect(await made(["out"], since)).toEqual([join("out", "deep", "changed.txt")]);
    for (let at = 0; at < 5; at += 1) put(`out/new${at}.txt`);
    // One more than are named: then there are "more".
    expect((await made(["out"], since)).length).toBeGreaterThan(3);
    // Every folder a build puts things in, here and up to two levels down.
    put("app/dist/a.js");
    put("notes/a.txt");
    expect(await made(["app/*"], since)).toEqual([join("app", "dist", "a.js")]);
    rmSync(join(dir, "out"), { recursive: true });
    put("packages/web/dist/b.js");
    expect((await made(["*"], since)).sort()).toEqual([
      join("app", "dist", "a.js"),
      join("packages", "web", "dist", "b.js"),
    ]);
    expect(await made(["nowhere"], since)).toEqual([]);
  });

  it("ends at one limit for everything a single call clears away", async () => {
    for (let at = 0; at < 900; at += 1) put(`a/${at}.js`);
    const look = new LookLeft();
    await made(["a"], Date.now(), [], look);
    put("b/new.js");
    expect(await made(["b"], 0, [], look)).toEqual([]);
    expect(await made(["b"], 0)).toEqual([join("b", "new.js")]);
    // What a call is known to have written costs no look.
    expect(await made(["b"], 0, ["b/new.js"], look)).toEqual([join("b", "new.js")]);
    // Where one may have put anything anywhere, not having looked is no answer.
    expect(await made(["b"], 0, [], look, true)).toEqual(["b (too much to look through)"]);
    expect(await made(["b"], Date.now() + 100, [], new LookLeft(), true)).toEqual([]);
  });

  it("is not known where there are too many folders to find the ones builds go to", async () => {
    for (let at = 0; at < 220; at += 1) mkdirSync(join(dir, "src", `m${at}`), { recursive: true });
    const since = Date.now() + 100;
    expect(await made(["*"], since, [], new LookLeft(), true)).toEqual([
      expect.stringMatching(/ \(too much to look through\)$/) as string,
    ]);
    expect(await made(["*"], since)).toEqual([]);
    rmSync(join(dir, "src"), { recursive: true });
    expect(await made(["*"], since, [], new LookLeft(), true)).toEqual([]);
  });

  it("is what was written to a folder of which it cannot be told that a build filled it", async () => {
    const written = Array.from({ length: 100 }, (_, at) => `f${at}/a.txt`);
    const since = Date.now() - 1_000;
    for (const path of written) put(path);
    expect(await made(["*"], since, written.slice(0, 5))).toEqual([]);
    expect(await made(["*"], since, written)).not.toEqual([]);
  });

  it("is not what was added to many folders that no build has filled", async () => {
    const written = Array.from({ length: 20 }, (_, at) => `f${at}/new.txt`);
    for (const path of written)
      for (let at = 0; at < 10; at += 1) put(join(dirname(path), `${at}.txt`));
    await aMoment();
    const since = Date.now();
    await aMoment();
    for (const path of written) put(path);
    expect(await made(["*"], since, written)).toEqual([]);
  });

  it.each(["$OUT/a", "%TEMP%\\a", "out/*.js", "-", "~other/a", "//host/a"])(
    "is not %s",
    async (path) => {
      expect(await made([path], 0)).toEqual([]);
    },
  );

  it("is only what is known to be written where the folder of the turn is not known", async () => {
    const since = { call: { from: 0, to: 0 }, after: 1, until: 1, isUnclear: true };
    const written = new Written(["notes/a.txt", "notes2/b.txt", "app/dist/c.txt"], null);
    const inside = (path: string): Promise<string[]> =>
      madeSince(
        { paths: [path], isCertain: true, isWide: false },
        { ...since, written },
        null,
        new LookLeft(),
      );
    put("notes/other.txt");
    expect(await inside("notes")).toEqual([join("notes", "a.txt")]);
    expect(await inside("*")).toEqual([join("app", "dist", "c.txt")]);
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

  it.each([
    ["as a job goes on by itself", false],
    ["as he cuts in with an edit", true],
  ])("a model that has done something new may not repeat a deploy %s", async (_what, isEdit) => {
    const { rig, use } = await brainWithReminders();
    const isHeld: (boolean | undefined)[] = [];
    rig.script.reply = async (prompt, turn) => {
      const ledger = prompt.repeatedCalls?.ledger;
      const deploy = { command: "./deploy.sh" };
      ledger?.record(TOOLS.runCommand, turn === 1 ? deploy : { command: "./new.sh" }, "ok");
      if (turn === 2) isHeld.push(await ledger?.isHeldRepeat(TOOLS.runCommand, deploy));
      if (turn === 1 && isEdit) {
        rig.brain.holdForWords();
        rig.brain.send("and in blue, please");
      }
      for (let at = 0; turn === 1 && at < 4; at += 1) {
        await use(prompt, [TOOLS.calculate, { expression: `${at} + 2` }]);
      }
      prompt.say(turn === 1 ? "Two folders are done, the others come next." : "All done.");
    };
    rig.brain.send("Deploy the folders");
    await rig.brain.whenIdle();
    expect(isHeld).toEqual([true]);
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
