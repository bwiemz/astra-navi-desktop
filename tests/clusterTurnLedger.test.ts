import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClusterRoutedChatSession } from "../src/core/clusterChatSession.ts";
import { ClusterFailoverController } from "../src/core/clusterFailover.ts";
import { ClusterTurnLedger, isReadOnlyClusterToolCall } from "../src/core/clusterTurnLedger.ts";
import { INVOKE_TOOL_NAME, TOOL_SEARCH_NAME } from "../src/core/deferredToolCatalog.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import type { ChatSessionLike, RepeatedCallRules } from "../src/core/openaiBackend.ts";
import { TOOLS, toolVerdict } from "../src/core/permissions.ts";
import type {
  ProviderAdapter,
  ProviderCompletionRequest,
  ProviderResponse,
} from "../src/core/providers/types.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import type { ChatSessionModelFunctions } from "../src/core/toolFunction.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { startOpenAiPinnedPqcTestPeer } from "./helpers/clusterTestPeers.ts";
import { expectNoThrownErrors, scriptedBrain } from "./helpers/scriptedBrain.ts";
import { testLimit } from "./helpers/testLimit.ts";

const cleanups: (() => Promise<void>)[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-turn-ledger-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/** Her commands run in cmd.exe on Windows and in a POSIX shell elsewhere, and are read as such. */
function onSystem(platform: "linux" | "win32"): void {
  beforeEach(() => void vi.spyOn(process, "platform", "get").mockReturnValue(platform));
  afterEach(() => void vi.restoreAllMocks());
}

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

type Call = (tool: string, args: Record<string, unknown>) => Promise<string>;

/** Tools that write down what really ran, and a way to call them. */
function toolbox(answer: (did: string) => string = (did) => `did ${did}`): {
  ran: string[];
  functions: ChatSessionModelFunctions;
  through(functions: ChatSessionModelFunctions): Call;
} {
  const ran: string[] = [];
  const functions = Object.fromEntries(
    [
      "run_command",
      "write_file",
      "read_file",
      "sound",
      "windows",
      "operate",
      "deck_log",
      "missions",
      "remote",
      "mcp:web.look",
      "mcp:web.press",
    ].map((name) => [
      name,
      {
        description: name,
        params: { type: "object", properties: {}, additionalProperties: true },
        handler: async (input: Record<string, unknown>) => {
          const said = ["command", "path", "key", "keys", "text"].map((given) => input[given]);
          const did = String(said.find((value) => value !== undefined) ?? name);
          const result = answer(did);
          ran.push(did);
          return result;
        },
      },
    ]),
  ) as unknown as ChatSessionModelFunctions;
  const through =
    (from: ChatSessionModelFunctions): Call =>
    async (tool, args) => {
      const fn = from[tool];
      if (!fn) throw new Error(`no tool ${tool}`);
      return String(await fn.handler(args as never));
    };
  return { ran, functions, through };
}

/** Rules that let a second run through only when `answer` says so, and count the questions. */
function askingRules(answer: () => boolean): RepeatedCallRules & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    onlyLooks: (toolName) => toolName === "mcp:web.look",
    askFirst: async (reason, run) => {
      asked.push(reason);
      return answer() ? await run() : "The user said no to this.";
    },
    watchCall: () => () => false,
  };
}

const HELD = /already executed earlier in this turn/i;
const MAY_BE_DONE = /may have been done earlier in this turn/;
const sh = (command: string, why = "because"): Record<string, unknown> => ({ command, why });

/** A reply in which a peer made `before` and then dropped out. */
async function handedOver(
  before: [string, Record<string, unknown>][],
  rules?: RepeatedCallRules,
  answer?: (did: string) => string,
): Promise<{ ledger: ClusterTurnLedger; ran: string[]; call: Call }> {
  const { ran, functions, through } = toolbox(answer);
  const ledger = new ClusterTurnLedger();
  const call = through(ledger.guard(functions, rules));
  ledger.answering("cluster");
  for (const [tool, args] of before) await call(tool, args);
  ledger.answering("local");
  return { ledger, ran, call };
}

describe("a change made before the hand-over", () => {
  it("does not run again after a second change, a look, or other words for the reason", async () => {
    const { ran, call } = await handedOver([
      ["run_command", sh("./deploy.sh", "Deploy")],
      ["run_command", sh("./notify.sh", "Tell the team")],
      ["run_command", sh("ls", "Look")],
    ]);
    for (const why of ["You asked me to deploy", "Once more"]) {
      const again = await call("run_command", sh("./deploy.sh", why));
      expect(again).toMatch(HELD);
      expect(again).toMatch(/before the hand-over/);
      expect(again).toContain("did ./deploy.sh");
    }
    expect(await call("run_command", sh("./notify.sh"))).toMatch(HELD);
    expect(ran).toEqual(["./deploy.sh", "./notify.sh", "ls"]);
  });

  it("is still held after new changes and after a second drop", async () => {
    const { ledger, ran, call } = await handedOver([["run_command", sh("./deploy.sh")]]);
    await call("write_file", { path: "notes.txt", content: "a" });
    expect(await call("run_command", sh("./deploy.sh"))).toMatch(HELD);
    ledger.answering("cluster");
    expect(await call("write_file", { path: "notes.txt", content: "a" })).toMatch(HELD);
    await call("run_command", sh("./notify.sh"));
    ledger.answering("local");
    for (const command of ["./deploy.sh", "./notify.sh"]) {
      expect(await call("run_command", sh(command))).toMatch(HELD);
    }
    expect(ran).toEqual(["./deploy.sh", "notes.txt", "./notify.sh"]);
  });

  it.each([
    "./deploy.sh 2>&1",
    "./deploy.sh | tail -5",
    "echo Deploying && ./deploy.sh",
    "npm run build && ./deploy.sh | tail -5",
    "./deploy.sh && ./notify.sh",
    "bash ./deploy.sh",
    "sh deploy.sh",
    "./deploy.sh > out.log 2>&1",
    "./deploy.sh; echo $?",
    "time ./deploy.sh",
    "timeout 60 ./deploy.sh &",
    "(cd app && npm run build) && ./deploy.sh",
  ])("is recognised in %s", async (command) => {
    const { ran, call } = await handedOver([
      ["run_command", sh("./deploy.sh")],
      ["run_command", sh("./notify.sh")],
    ]);
    expect(await call("run_command", sh(command))).toMatch(HELD);
    expect(ran).toHaveLength(2);
  });

  it.each([
    "./deploy.sh --stage",
    "cd other && ./deploy.sh",
    "git add . && git commit -m two",
    "cat b.yaml | kubectl apply -f -",
    "cat b.yaml | kubectl apply -f - | tail -5",
    "kubectl apply -f b.yaml",
    "bash other/deploy.sh",
    "cat ./deploy.sh",
    "git commit -m './deploy.sh'",
  ])("is not confused with %s", async (command) => {
    const { ran, call } = await handedOver([
      ["run_command", sh("./deploy.sh")],
      ["run_command", sh("git add . && git commit -m one")],
      ["run_command", sh("cat a.yaml | kubectl apply -f -")],
    ]);
    expect(await call("run_command", sh(command))).toBe(`did ${command}`);
    expect(ran.at(-1)).toBe(command);
  });

  it("counts as made when the tool threw, and not when it was held back", async () => {
    const answers: Record<string, string> = {
      "./refused.sh": "The user said no to this. Do not try it again.",
      "./stopped.sh": "Not done: the reply was stopped.",
    };
    const { ran, functions, through } = toolbox((did) => {
      if (did === "./publish.sh") throw new Error("half done");
      return answers[did] ?? `did ${did}`;
    });
    const ledger = new ClusterTurnLedger();
    const call = through(ledger.guard(functions));
    ledger.answering("cluster");
    await expect(call("run_command", sh("./publish.sh"))).rejects.toThrow("half done");
    await call("run_command", sh("./refused.sh"));
    await call("run_command", sh("./stopped.sh"));
    ledger.answering("local");
    delete answers["./refused.sh"];
    delete answers["./stopped.sh"];

    const broken = await call("run_command", sh("./publish.sh"));
    expect(broken).toMatch(HELD);
    expect(broken).toContain("half done");
    expect(await call("run_command", sh("./refused.sh"))).toBe("did ./refused.sh");
    expect(await call("run_command", sh("./stopped.sh"))).toBe("did ./stopped.sh");
    expect(ran).toEqual(["./refused.sh", "./stopped.sh", "./refused.sh", "./stopped.sh"]);
  });

  it("is named when a line would do it again beside something new", async () => {
    const rules = askingRules(() => true);
    for (const line of ["./deploy.sh && ./notify.sh", "./notify.sh; ./deploy.sh"]) {
      const { ran, call } = await handedOver([["run_command", sh("./deploy.sh")]], rules);
      const held = await call("run_command", sh(line));
      expect(held).toMatch(HELD);
      expect(held).toMatch(/part of this \(\.\/deploy\.sh\)/);
      expect(held).toMatch(/still missing in a call of its own/);
      expect(rules.asked).toEqual([]);
      expect(await call("run_command", sh("./notify.sh"))).toBe("did ./notify.sh");
      expect(ran).toEqual(["./deploy.sh", "./notify.sh"]);
      // The whole line once more is a wish for a second run, and is asked about as one.
      expect(await call("run_command", sh(line))).toBe(`did ${line}`);
      expect(rules.asked.splice(0)).toEqual([expect.stringMatching(/already ran once/i)]);
    }
  });

  it("is the same through invoke_tool, whatever reason is given", async () => {
    const { functions, through, ran } = toolbox();
    const invoke = { [INVOKE_TOOL_NAME]: functions["mcp:web.press"] } as ChatSessionModelFunctions;
    const ledger = new ClusterTurnLedger();
    const call = through(ledger.guard({ ...functions, ...invoke }));
    const press = (key: string): Record<string, unknown> => ({
      name: "mcp:web.press",
      arguments: { key },
    });
    ledger.answering("cluster");
    await call(INVOKE_TOOL_NAME, press("Buy"));
    ledger.answering("local");
    expect(await call(INVOKE_TOOL_NAME, press("Buy"))).toMatch(HELD);
    expect(await call("mcp:web.press", { key: "Buy", reason: "again" })).toMatch(HELD);
    await call(INVOKE_TOOL_NAME, press("Cancel"));
    expect(ran).toHaveLength(2);
    expect(isReadOnlyClusterToolCall(TOOL_SEARCH_NAME, { query: "press" })).toBe(true);
  });

  it("is named to the next model with its result, together with every other one", async () => {
    const { ledger } = await handedOver([
      ["run_command", sh("./deploy.sh")],
      ["run_command", sh("ls")],
      ["write_file", { path: "a.txt", content: "x".repeat(5_000) }],
      ["run_command", sh("./notify.sh")],
    ]);
    const note = ledger.handOverNote() ?? "";
    expect(note).toMatch(/ALREADY executed .*Do NOT call them again/);
    for (const did of ["./deploy.sh", "a.txt", "./notify.sh"]) expect(note).toContain(`did ${did}`);
    expect(note).not.toContain("did ls");
    expect(note.length).toBeLessThan(2_000);
  });
});

/** How `run_command` answers, for the commands that do not work. */
const failing =
  (...failed: string[]) =>
  (did: string): string =>
    failed.includes(did)
      ? `Exit code 1 (failed).\nno ${did}`
      : `Exit code 0 (success).\ndid ${did}`;

describe("a command in a line that did not get to its end", () => {
  onSystem("linux");

  it.each([
    ["npm run build && ./deploy.sh", "./deploy.sh"],
    ["git add . && git commit -m x && git push", "git push"],
    ["set -e; ./build.sh; ./deploy.sh", "./deploy.sh"],
  ])("%j: %j is asked about, and is not said to have run", async (line, step) => {
    const rules = askingRules(() => true);
    const { ran, call } = await handedOver([["run_command", sh(line)]], rules, failing(line));
    expect(await call("run_command", sh(step))).toContain(`did ${step}`);
    expect(rules.asked).toHaveLength(1);
    expect(rules.asked[0]).toMatch(/may have done this already/);
    expect(rules.asked[0]).not.toMatch(/already ran/);
    expect(ran).toEqual([line, step]);
  });

  it.each([
    ["npm run build && ./deploy.sh", "./deploy.sh"],
    ["test -f .env && ./publish.sh", "./publish.sh"],
    ["./notify.sh; ./deploy.sh", "./notify.sh"],
  ])("%j: %j is held when the line worked", async (line, step) => {
    const rules = askingRules(() => true);
    const { ran, call } = await handedOver([["run_command", sh(line)]], rules, failing());
    expect(await call("run_command", sh(step))).toMatch(HELD);
    expect(ran).toEqual([line]);
  });

  it.each([
    ["./notify.sh && ./deploy.sh", "./notify.sh"],
    ["./build.sh; ./deploy.sh", "./deploy.sh"],
    ["./deploy.sh", "./deploy.sh"],
  ])("%j: %j is held though the line failed, as it was certainly run", async (line, step) => {
    const rules = askingRules(() => true);
    const { call } = await handedOver([["run_command", sh(line)]], rules, failing(line));
    expect(await call("run_command", sh(step))).toMatch(HELD);
    expect(rules.asked).toEqual([]);
  });

  it("is asked about when only the other side of an `||` may have run", async () => {
    const rules = askingRules(() => false);
    const line = "test -f .env || ./publish.sh";
    const { ran, call } = await handedOver([["run_command", sh(line)]], rules, failing());
    expect(await call("run_command", sh("./publish.sh"))).toMatch(MAY_BE_DONE);
    expect(rules.asked).toHaveLength(1);
    expect(ran).toEqual([line]);
  });

  it("is told apart from the command before it when the whole line is made again", async () => {
    const rules = askingRules(() => true);
    const line = "./publish.sh && ./deploy.sh";
    const { ran, call } = await handedOver([["run_command", sh(line)]], rules, failing(line));
    const held = await call("run_command", sh(line));
    expect(held).toMatch(/part of this \(\.\/publish\.sh\) was already executed/);
    expect(held).toMatch(/still missing in a call of its own/);
    expect(await call("run_command", sh("./deploy.sh"))).toContain("did ./deploy.sh");
    expect(rules.asked).toEqual([expect.stringMatching(/may have done this already/)]);
    expect(ran).toEqual([line, "./deploy.sh"]);
  });

  it("is not refused with another one of the same line", async () => {
    const answers = [false, true];
    const rules = askingRules(() => answers.shift() ?? false);
    const line = "npm run build && ./deploy.sh && ./notify.sh";
    const { ran, call } = await handedOver([["run_command", sh(line)]], rules, failing(line));
    expect(await call("run_command", sh("./deploy.sh"))).toMatch(/not approved/);
    expect(await call("run_command", sh("./notify.sh"))).toContain("did ./notify.sh");
    expect(await call("run_command", sh("bash deploy.sh"))).toMatch(/not approved/);
    expect(rules.asked).toHaveLength(2);
    expect(ran).toEqual([line, "./notify.sh"]);
  });

  it("is asked about when the program could not be started", async () => {
    const rules = askingRules(() => true);
    let isExecutable = false;
    const { call } = await handedOver([["run_command", sh("./deploy.sh")]], rules, (did) => {
      if (did.startsWith("chmod")) isExecutable = true;
      return isExecutable ? "Exit code 0 (success)." : "Exit code 126 (failed).";
    });
    await call("run_command", sh("chmod +x deploy.sh"));
    expect(rules.asked).toEqual([]);
    expect(await call("run_command", sh("./deploy.sh"))).toMatch(/success/);
    expect(rules.asked[0]).toMatch(/may have done this already/);
  });

  it.each([
    ["./gen.sh", "bash: line 1: ./gen.sh: No such file or directory"],
    ["FAST=1 ./gen.sh --all", "sh: 1: ./gen.sh: not found"],
    ["ls && gen", "/bin/bash: line 1: gen: command not found"],
    ["./gen.sh", "bash: line 1: ./gen.sh: Permission denied"],
    ["bash gen.sh", "bash: gen.sh: No such file or directory"],
  ])("has done nothing when there was no such program: %s", async (line, said) => {
    const code = said.endsWith("denied") ? 126 : 127;
    let isThere = false;
    const answer = (): string => (isThere ? "made" : `Exit code ${code} (failed).\n${said}\n`);
    const { call } = await handedOver([["run_command", sh(line)]], undefined, answer);
    isThere = true;
    expect(await call("run_command", sh(line))).toBe("made");
  });

  it.each([
    ["./deploy.sh", "./deploy.sh: line 3: jq: command not found"],
    ["./deploy.sh", "bash: line 1: jq: command not found"],
    ["./notify.sh; ./deploy.sh", "bash: line 1: ./deploy.sh: No such file or directory"],
  ])("may have done some of it when it was another one: %s, %s", async (line, said) => {
    const answer = (): string => `Exit code 127 (failed).\n${said}\n`;
    const { ran, call } = await handedOver([["run_command", sh(line)]], undefined, answer);
    expect(await call("run_command", sh(line))).toMatch(/earlier in this turn/);
    expect(ran).toHaveLength(1);
  });

  it("stays blocked where nobody can be asked, and is not said to have run", async () => {
    const line = "npm run build && ./deploy.sh";
    const { ran, call } = await handedOver([["run_command", sh(line)]], undefined, failing(line));
    const held = await call("run_command", sh("./deploy.sh"));
    expect(held).toMatch(MAY_BE_DONE);
    expect(held).not.toMatch(HELD);
    expect(held).toMatch(/it may not have been done/);
    expect(ran).toEqual([line]);
  });

  it("is marked so in what the next model is told, and a line that worked is not", async () => {
    const line = "npm run build && ./deploy.sh";
    for (const [answer, isMarked] of [
      [failing(line), true],
      [failing(), false],
    ] as const) {
      const { ledger } = await handedOver([["run_command", sh(line)]], undefined, answer);
      expect(ledger.handOverNote()?.includes("not all of it may have been run")).toBe(isMarked);
    }
  });
});

describe("a call that was stopped before it did anything", () => {
  it.each([
    'Loop guard halted "write_file": failed 3 consecutive times without recovery.',
    "That failed: blocked by CARE pre-execution safety verifier (x) before shell execution.",
    "That failed: capability grant expired or was exhausted.",
    "That failed: cancelled by vHarness interrupt barrier before execution.",
    "That failed: Tier-3 action denied by Verus vHarness TAP kernel (X): y",
    "Cancelled before running.",
    "[DRY-RUN] Simulated run_command",
  ])("does not count as done when it reads %j", async (answer) => {
    let isStopped = true;
    const { ledger, call } = await handedOver(
      [
        ["run_command", sh("./publish.sh")],
        ["run_command", sh("./deploy.sh")],
      ],
      undefined,
      (did) => (did === "./deploy.sh" && isStopped ? answer : `did ${did}`),
    );
    isStopped = false;
    expect(await call("run_command", sh("./deploy.sh"))).toBe("did ./deploy.sh");
    expect(await call("run_command", sh("./publish.sh"))).toMatch(HELD);
    // It has run now, which the next model has to know.
    ledger.answering("cluster");
    expect(await call("run_command", sh("./deploy.sh"))).toMatch(HELD);
  });

  it("does not count as done when the rules say so, however it reads", async () => {
    let isStopped = false;
    const rules = { ...askingRules(() => true), watchCall: () => () => isStopped };
    const { ran, functions, through } = toolbox();
    const ledger = new ClusterTurnLedger();
    const call = through(ledger.guard(functions, rules));
    ledger.answering("cluster");
    await call("run_command", sh("./publish.sh"));
    isStopped = true;
    await call("run_command", sh("./deploy.sh"));
    isStopped = false;
    ledger.answering("local");
    expect(await call("run_command", sh("./deploy.sh"))).toBe("did ./deploy.sh");
    expect(rules.asked).toEqual([]);
    // Something was done since, so it is asked about at once.
    expect(await call("run_command", sh("./publish.sh"))).toBe("did ./publish.sh");
    expect(rules.asked).toHaveLength(1);
    expect(ran).toHaveLength(4);
  });

  it("counts as done when it ran and failed", async () => {
    for (const answer of [
      "That failed: the disk is full",
      "Exit code 1 (failed).\nblocked by CARE",
    ]) {
      const { call } = await handedOver(
        [["run_command", sh("./deploy.sh")]],
        undefined,
        () => answer,
      );
      expect(await call("run_command", sh("./deploy.sh"))).toMatch(HELD);
    }
  });
});

describe("what runs again without a question", () => {
  it("a look, however often", async () => {
    const { ran, call } = await handedOver(
      [
        ["run_command", sh("git status")],
        ["read_file", { path: "a.txt" }],
        ["sound", { action: "get_volume" }],
        ["mcp:web.look", {}],
      ],
      askingRules(() => false),
    );
    await call("run_command", sh("git status"));
    await call("read_file", { path: "a.txt" });
    await call("sound", { action: "get_volume" });
    await call("mcp:web.look", {});
    expect(ran).toHaveLength(8);
  });

  it.each([
    ["write_file", { path: "a.ts", content: "fixed" }],
    ["run_command", sh("sed -i s/a/b/ a.ts")],
  ] as [string, Record<string, unknown>][])(
    "a test after %s changed something, and before",
    async (tool, args) => {
      const { ran, call } = await handedOver([["run_command", sh("npm test")]]);
      await call("run_command", sh("npm test", "again"));
      await call(tool, args);
      await call("run_command", sh("npm test"));
      expect(ran.filter((did) => did === "npm test")).toHaveLength(3);
    },
  );

  it.each([
    "npm run build",
    "npx eslint . --fix",
    "ruff check --fix .",
    "npm run lint -- --fix",
    "npx jest -u",
    "make clean",
    "npm install",
  ])("a test after %s, which writes files too", async (command) => {
    const { ran, call } = await handedOver([["run_command", sh("npm test")]]);
    await call("run_command", sh(command));
    expect(await call("run_command", sh("npm test"))).toBe("did npm test");
    expect(ran).toEqual(["npm test", command, "npm test"]);
  });

  it.each(["cat *.ts", "sed -n 1,5p a.ts", "docker ps", 'cat "$HOME/x"'])(
    "%s, which only looks, and leaves a deploy as it was",
    async (look) => {
      const { ran, call } = await handedOver([
        ["run_command", sh(look)],
        ["run_command", sh("./deploy.sh")],
      ]);
      expect(await call("run_command", sh(look))).toBe(`did ${look}`);
      expect(await call("run_command", sh("./deploy.sh"))).toMatch(HELD);
      expect(ran).toEqual([look, "./deploy.sh", look]);
    },
  );

  it.each(["node test.js", "python3 test_app.py", 'npm test; echo "exit $?"', "node app.js"])(
    "%s after a fix",
    async (test) => {
      const { ran, call } = await handedOver([["run_command", sh(test)]]);
      await call("write_file", { path: "a.ts", content: "fixed" });
      expect(await call("run_command", sh(test))).toBe(`did ${test}`);
      expect(ran).toEqual([test, "a.ts", test]);
    },
  );

  it("a test after a fix made before the drop", async () => {
    const { ran, call } = await handedOver([
      ["run_command", sh("npm test")],
      ["write_file", { path: "a.ts", content: "fixed" }],
    ]);
    expect(await call("run_command", sh("npm test"))).toBe("did npm test");
    expect(ran).toEqual(["npm test", "a.ts", "npm test"]);
  });

  it("not a deploy, whatever was changed since", async () => {
    const { ran, call } = await handedOver([["run_command", sh("./deploy.sh")]]);
    await call("write_file", { path: "a.ts", content: "fixed" });
    expect(await call("run_command", sh("./deploy.sh"))).toMatch(HELD);
    expect(ran).toEqual(["./deploy.sh", "a.ts"]);
  });

  it("everything while one model answers from start to end", async () => {
    for (const by of ["cluster", "local"] as const) {
      const { ran, functions, through } = toolbox();
      const ledger = new ClusterTurnLedger();
      const call = through(ledger.guard(functions));
      for (let step = 0; step < 3; step += 1) {
        // With a peer that is switched off, every step asks it first and is then answered here.
        ledger.answering(by);
        await call("mcp:web.press", { key: "PageDown" });
      }
      expect(ran).toEqual(["PageDown", "PageDown", "PageDown"]);
      expect(ledger.handOverNote()).toBeNull();
    }
  });

  it("the first run of a change when nothing had been changed before the drop", async () => {
    const { ledger, ran, call } = await handedOver([["run_command", sh("ls")]]);
    expect(ledger.handOverNote()).toBeNull();
    await call("run_command", sh("./deploy.sh"));
    expect(ran).toEqual(["ls", "./deploy.sh"]);
  });
});

describe("a second run", () => {
  it("is put to the user when it is asked for once more, and runs on a yes", async () => {
    const rules = askingRules(() => true);
    const { ran, call } = await handedOver([["run_command", sh("./deploy.sh")]], rules);
    expect(await call("run_command", sh("./deploy.sh"))).toMatch(/they are asked first/);
    expect(rules.asked).toEqual([]);
    expect(await call("run_command", sh("./deploy.sh"))).toBe("did ./deploy.sh");
    expect(rules.asked).toHaveLength(1);
    expect(rules.asked[0]).toMatch(/already ran once/i);
    // That yes was for one run.
    expect(await call("run_command", sh("./deploy.sh"))).toMatch(HELD);
    expect(ran).toHaveLength(2);
  });

  it("does not happen on a no", async () => {
    const { ran, call } = await handedOver(
      [["run_command", sh("./deploy.sh")]],
      askingRules(() => false),
    );
    await call("run_command", sh("./deploy.sh"));
    const refused = await call("run_command", sh("./deploy.sh"));
    expect(refused).toMatch(HELD);
    expect(refused).toMatch(/not approved/);
    expect(refused).toContain("did ./deploy.sh");
    expect(ran).toEqual(["./deploy.sh"]);
  });

  it("is asked for at once when the model answering now has changed something since", async () => {
    // An old result settles nothing then.
    const rules = askingRules(() => true);
    const { ran, call } = await handedOver([["run_command", sh("node pay.js")]], rules);
    await call("write_file", { path: "app.js", content: "fixed" });
    expect(await call("run_command", sh("node pay.js"))).toBe("did node pay.js");
    expect(rules.asked).toHaveLength(1);
    expect(ran).toEqual(["node pay.js", "app.js", "node pay.js"]);
  });

  it("says that the earlier result is old when things were done after it", async () => {
    const { call } = await handedOver(
      [
        ["run_command", sh("node pay.js")],
        ["run_command", sh("./notify.sh")],
      ],
      askingRules(() => false),
    );
    expect(await call("run_command", sh("node pay.js"))).toMatch(/from before other things/);
    const newest = await call("run_command", sh("./notify.sh"));
    expect(newest).toMatch(HELD);
    expect(newest).not.toMatch(/from before other things/);
  });

  it("is not asked for again after a no, however it is written", async () => {
    const rules = askingRules(() => false);
    const { ran, call } = await handedOver([["run_command", sh("./deploy.sh")]], rules);
    await call("run_command", sh("./deploy.sh"));
    for (const command of ["./deploy.sh", "bash deploy.sh", "./deploy.sh && ./notify.sh"]) {
      expect(await call("run_command", sh(command))).toMatch(/not approved/);
    }
    expect(rules.asked).toHaveLength(1);
    expect(await call("run_command", sh("./notify.sh"))).toBe("did ./notify.sh");
    expect(ran).toEqual(["./deploy.sh", "./notify.sh"]);
  });

  it("may be asked for again when the question was closed without an answer", async () => {
    const closed = "Not done, and not approved: Captain spoke over this question.";
    let answers = 0;
    const { ran, call } = await handedOver([["run_command", sh("./deploy.sh")]], {
      ...askingRules(() => true),
      askFirst: async (_reason, run) => (answers++ === 0 ? closed : await run()),
    });
    await call("run_command", sh("./deploy.sh"));
    expect(await call("run_command", sh("./deploy.sh"))).toBe(closed);
    expect(await call("run_command", sh("./deploy.sh"))).toBe("did ./deploy.sh");
    expect(ran).toHaveLength(2);
  });

  it("is asked about when only the folder it is started from is spelled out", async () => {
    const rules = askingRules(() => true);
    const { call } = await handedOver([["run_command", sh("./deploy.sh")]], rules);
    await call("run_command", sh("cd /srv/app && ./deploy.sh"));
    expect(rules.asked[0]).toMatch(/may have done this already/);
    // From where the line starts, these are others.
    await call("run_command", sh("cd app && ./deploy.sh"));
    await call("run_command", sh("cd other && ./deploy.sh"));
    expect(rules.asked).toHaveLength(1);
  });

  it("does not happen where nobody can be asked, however often it is tried", async () => {
    const { ran, call } = await handedOver([["run_command", sh("./deploy.sh")]]);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await call("run_command", sh("./deploy.sh"))).toMatch(/no way to ask/);
    }
    expect(ran).toEqual(["./deploy.sh"]);
  });
});

const type = (text: string): [string, Record<string, unknown>] => [
  "operate",
  { action: "type", window: "New contact", text },
];
const key = (keys: string): [string, Record<string, unknown>] => [
  "operate",
  { action: "key", window: "New contact", keys },
];

describe("what the model answering now does for the first time", () => {
  it.each([
    ["the keys and texts of a form", [type("Ann"), key("tab"), type("Lee"), key("tab")]],
    ["the same key several times", [key("page down"), key("page down"), key("enter")]],
    [
      "the next song, twice",
      [
        ["sound", { action: "next" }],
        ["sound", { action: "next" }],
      ],
    ],
    [
      "a script of its own, twice",
      [
        ["run_command", sh("./send.sh")],
        ["run_command", sh("./send.sh")],
      ],
    ],
  ] as [string, [string, Record<string, unknown>][]][])(
    "is not taken for a repeat: %s",
    async (_what, calls) => {
      const rules = askingRules(() => false);
      const { ran, call } = await handedOver([["run_command", sh("./deploy.sh")]], rules);
      for (const [tool, args] of [...calls, ...calls]) {
        expect(await call(tool, args)).not.toMatch(/Not run again/);
      }
      expect(ran).toHaveLength(1 + 2 * calls.length);
      expect(rules.asked).toEqual([]);
      // What the peer did is still its.
      expect(await call("run_command", sh("./deploy.sh"))).toMatch(HELD);
    },
  );

  it("stays its own when the peer is asked for the next step and gives nothing", async () => {
    const rules = askingRules(() => false);
    const { ledger, ran, call } = await handedOver([["run_command", sh("./deploy.sh")]], rules);
    for (let step = 0; step < 3; step += 1) {
      ledger.answering("local");
      await call(...key("enter"));
    }
    expect(ran).toEqual(["./deploy.sh", "enter", "enter", "enter"]);
    expect(rules.asked).toEqual([]);
  });
});

describe("a form that was being filled in when the peer dropped out", () => {
  const before = [type("Ann"), key("tab"), type("Lee")];

  it("is gone on with", async () => {
    const rules = askingRules(() => false);
    const { ran, call } = await handedOver(before, rules);
    for (const [tool, args] of [key("tab"), type("Oslo"), key("tab"), type("555")]) {
      expect(await call(tool, args)).toMatch(/^did /);
    }
    expect(ran.join(" ")).toBe("Ann tab Lee tab Oslo tab 555");
    expect(rules.asked).toEqual([]);
  });

  it("is not filled in twice when the model starts it from the top", async () => {
    const rules = askingRules(() => false);
    const { ran, call } = await handedOver(before, rules);
    for (const [tool, args] of before) expect(await call(tool, args)).toMatch(HELD);
    for (const [tool, args] of [key("tab"), type("Oslo"), key("tab"), type("555")]) {
      expect(await call(tool, args)).toMatch(/^did /);
    }
    expect(ran.join(" ")).toBe("Ann tab Lee tab Oslo tab 555");
    expect(rules.asked).toEqual([]);
  });

  it("is told to the next model key by key", async () => {
    const { ledger } = await handedOver([type("Ann"), key("tab"), type("Lee"), key("tab")]);
    expect(ledger.handOverNote()?.match(/\btab\b.*->/g)).toHaveLength(2);
  });

  it("has a key asked about that may send it a second time", async () => {
    const rules = askingRules(() => false);
    const { ran, call } = await handedOver(
      [type("Hi"), key("enter"), ["write_file", { path: "n.txt", content: "x" }]],
      rules,
    );
    await call(...type("Bye"));
    expect(await call(...key("enter"))).toMatch(/not approved/);
    expect(rules.asked).toHaveLength(1);
    expect(ran).toEqual(["Hi", "enter", "n.txt", "Bye"]);
  });
});

describe("a call that found nothing to do", () => {
  it.each([
    ["sound", { action: "play" }, "No player is open, so there is nothing to control."],
    ["windows", { action: "focus", window: "Spotify" }, 'No open window matches "Spotify".'],
    ["operate", { action: "press", name: "Save" }, "That window is gone."],
    ["operate", { action: "click", name: "Save" }, "Nothing was clicked: say which words."],
    [
      "run_command",
      sh("./deploy.sh"),
      "That failed: this command was not made, because no undo copy could be kept. Disk full.",
    ],
  ] as [string, Record<string, unknown>, string][])(
    "%s %j is made as if for the first time",
    async (tool, args, answer) => {
      let isBefore = true;
      const rules = askingRules(() => false);
      const { ledger, call } = await handedOver([[tool, args]], rules, () =>
        isBefore ? answer : "Done.",
      );
      isBefore = false;
      expect(ledger.handOverNote()).toBeNull();
      expect(await call(tool, args)).toBe("Done.");
      expect(rules.asked).toEqual([]);
    },
  );

  it.each([
    ["sound", { action: "next" }, "Done. Now Playing: Nothing Else Matters"],
    ["windows", { action: "close", window: "Spotify" }, 'Done: close "Spotify" (Spotify).'],
    ["operate", { action: "press", name: "Send" }, 'Done: press "Send". Nothing else changed.'],
    // Not Astra's own words, so nothing is read into them.
    ["mcp:web.press", { key: "Buy" }, "No errors. The order was placed."],
    ["run_command", sh("./deploy.sh"), "Exit code 1 (failed).\nNothing was left to upload."],
    ["run_command", sh("./deploy.sh"), "That failed: the connection was closed."],
  ] as [string, Record<string, unknown>, string][])(
    "is not one like %s %j, which answered %j",
    async (tool, args, answer) => {
      const { ran, call } = await handedOver([[tool, args]], undefined, () => answer);
      expect(await call(tool, args)).toMatch(HELD);
      expect(ran).toHaveLength(1);
    },
  );
});

describe("a command that may be only a look, a test or a build", () => {
  it.each([
    'curl -s "http://192.168.1.50/relay/0?turn=toggle"',
    'curl -s "http://localhost:3000/api/order?item=5"',
    "turbo run test deploy",
    "cmake --build . --target deploy",
    "npx turbo run build -- --push",
    "./test.sh --live",
    "npm run build:ship",
  ])("%s does not run twice by itself, and the next model is told of it", async (command) => {
    const { ledger, ran, call } = await handedOver([["run_command", sh(command)]]);
    expect(ledger.handOverNote()).toMatch(/ALREADY executed/);
    await call("write_file", { path: "a.ts", content: "fixed" });
    expect(await call("run_command", sh(command))).toMatch(HELD);
    expect(ran).toEqual([command, "a.ts"]);
  });

  it.each(["curl -s http://localhost:3000/health", "curl -s localhost:3000", "docker config ls"])(
    "%s is a look",
    async (command) => {
      const { ledger, ran, call } = await handedOver([["run_command", sh(command)]]);
      expect(ledger.handOverNote()).toBeNull();
      await call("run_command", sh(command));
      expect(ran).toEqual([command, command]);
    },
  );

  it.each([
    "sh ./gradlew assembleRelease",
    "./gradlew bundleRelease",
    "npm run build:release",
    "make dist",
    "dotnet publish -c Release",
    "python setup.py build",
    "turbo run lint test build",
    "./test-and-build.sh",
    "./test-and-commit.sh",
  ])("%s runs again before a fix and after it", async (command) => {
    const { ran, call } = await handedOver([["run_command", sh(command)]]);
    await call("run_command", sh(command));
    await call("write_file", { path: "a.ts", content: "fixed" });
    expect(await call("run_command", sh(command))).toBe(`did ${command}`);
    expect(ran).toEqual([command, command, "a.ts", command]);
  });

  it.each([
    ["run_command", sh("docker config rm site")],
    ["run_command", sh("docker compose restart web")],
    ["run_command", sh("echo one >> log.txt")],
    ["deck_log", { entry: "Deployed v1" }],
    ["missions", { stop: "m-99" }],
  ] as [string, Record<string, unknown>][])(
    "%s %j is given back right after the hand-over, without a question, and runs later on",
    async (tool, args) => {
      const rules = askingRules(() => false);
      const { ran, call } = await handedOver([[tool, args]], rules);
      for (let times = 0; times < 3; times += 1) expect(await call(tool, args)).toMatch(HELD);
      expect(ran).toHaveLength(1);
      await call("run_command", sh("ls"));
      expect(await call(tool, args)).toMatch(/^did /);
      expect(rules.asked).toEqual([]);
    },
  );

  it("is asked about each time, with how often it ran, when it ships what it builds", async () => {
    const rules = askingRules(() => true);
    const { ledger, ran, call } = await handedOver(
      [["run_command", sh("npm run build:ship")]],
      rules,
    );
    for (const content of ["one", "two", "three"]) {
      await call("write_file", { path: "a.ts", content });
      expect(await call("run_command", sh("npm run build:ship"))).toBe("did npm run build:ship");
    }
    expect(rules.asked).toEqual([
      expect.stringMatching(/already ran once/),
      expect.stringMatching(/already ran twice/),
      expect.stringMatching(/already ran 3 times/),
    ]);
    expect(ran.filter((did) => did === "npm run build:ship")).toHaveLength(4);
    ledger.answering("cluster");
    expect(await call("run_command", sh("npm run build:ship"))).toMatch(HELD);
  });
});

describe("a change that failed before the hand-over", () => {
  const fix: [string, Record<string, unknown>] = ["write_file", { path: "a.ts", content: "fixed" }];

  it("is asked about at once when something was done about it, and the question says so", async () => {
    const rules = askingRules(() => true);
    const answer = (): string => "Exit code 2 (failed).\nmissing name";
    const { ran, call } = await handedOver(
      [["run_command", sh("make release")], fix],
      rules,
      answer,
    );
    await call("run_command", sh("make release"));
    expect(rules.asked).toHaveLength(1);
    expect(rules.asked[0]).toMatch(/already ran once in this reply and failed/);
    expect(ran).toEqual(["make release", "a.ts", "make release"]);
  });

  it("is not said to have failed when it worked, and the fix may have been for it", async () => {
    const rules = askingRules(() => false);
    const { ran, call } = await handedOver(
      [["run_command", sh("make release")], fix],
      rules,
      () => "Exit code 0 (success).",
    );
    expect(await call("run_command", sh("make release"))).toMatch(/not approved/);
    expect(rules.asked).toEqual([
      "This already ran once in this reply. Since then this was done: write_file a.ts. " +
        "Say yes only if it should run once more.",
    ]);
    expect(ran).toEqual(["make release", "a.ts"]);
  });

  it.each(["Exit code 0 (success).", "Exit code 2 (failed)."])(
    "gives back its result first when nothing was done since: %s",
    async (answer) => {
      const rules = askingRules(() => true);
      const before: [string, Record<string, unknown>][] = [["run_command", sh("make release")]];
      const { ran, call } = await handedOver(before, rules, () => answer);
      expect(await call("run_command", sh("make release"))).toMatch(HELD);
      expect(rules.asked).toEqual([]);
      expect(ran).toHaveLength(before.length);
    },
  );
});

describe("a line the shell could not read", () => {
  const line = './notify.sh\n./deploy.sh "live';

  it.each([
    "bash: -c: line 2: unexpected EOF while looking for matching `\"'",
    "/bin/bash: -c: line 3: syntax error: unexpected end of file",
    "sh: 2: Syntax error: Unterminated quoted string",
    "deploy.bat was unexpected at this time.",
  ])("is not said to have run: %s", async (error) => {
    const rules = askingRules(() => true);
    const { ledger, call } = await handedOver([["run_command", sh(line)]], rules, (did) =>
      did === line ? `Exit code 2 (failed).\n${error}` : `did ${did}`,
    );
    expect(ledger.handOverNote()).toMatch(/not all of it may have been run/);
    expect(await call("run_command", sh("./notify.sh"))).toBe("did ./notify.sh");
    expect(rules.asked).toEqual([expect.stringMatching(/may have done this already/)]);
  });

  it("is told from a slip inside the script that ran", async () => {
    const { call } = await handedOver(
      [["run_command", sh("./deploy.sh")]],
      undefined,
      () => "Exit code 2 (failed).\nuploaded\n./deploy.sh: line 9: syntax error near `fi'",
    );
    expect(await call("run_command", sh("./deploy.sh"))).toMatch(HELD);
  });
});

describe("a check against what was done", () => {
  it("costs next to nothing, however long the lines are", async () => {
    const script = (last: string): string =>
      [...Array.from({ length: 3_000 }, (_, at) => `echo ${at} > f${at}; ./x${at}.sh`), last].join(
        "\n",
      );
    const { ledger } = await handedOver(
      Array.from({ length: 14 }, (_, at) => ["run_command", sh(script(`./y${at}.sh`))]),
    );
    const before = process.cpuUsage();
    for (let round = 0; round < 5; round += 1) {
      expect(await ledger.isHeldRepeat("run_command", sh(script("./y3.sh")))).toBe(true);
    }
    const { user, system } = process.cpuUsage(before);
    expect((user + system) / 5_000).toBeLessThan(150);
  });
});

describe("the same script by another path", () => {
  it.each([
    "$PWD/deploy.sh",
    "app/../deploy.sh",
    "eval ./deploy.sh",
    ". ./deploy.sh",
    "sh < deploy.sh",
  ])("%s is known to be it", async (command) => {
    const { ran, call } = await handedOver([["run_command", sh("./deploy.sh")]]);
    expect(await call("run_command", sh(command))).toMatch(HELD);
    expect(ran).toEqual(["./deploy.sh"]);
  });

  it.each(["/srv/shop/app/deploy.sh", "app/deploy.sh"])("%s may be it", async (command) => {
    const rules = askingRules(() => false);
    const { ran, call } = await handedOver([["run_command", sh("cd app && ./deploy.sh")]], rules);
    expect(await call("run_command", sh(command))).toMatch(MAY_BE_DONE);
    expect(rules.asked).toHaveLength(1);
    expect(ran).toHaveLength(1);
  });

  it.each(["other/deploy.sh", "../deploy.sh", "app/deploy.sh --stage", "app/deploy2.sh"])(
    "%s is another one",
    async (command) => {
      const rules = askingRules(() => false);
      const { call } = await handedOver([["run_command", sh("cd app && ./deploy.sh")]], rules);
      expect(await call("run_command", sh(command))).toBe(`did ${command}`);
      expect(rules.asked).toEqual([]);
    },
  );
});

describe("the same deed in other words", () => {
  onSystem("linux");

  it.each([
    ["./deploy.sh", "DEBUG=1 ./deploy.sh"],
    ["./deploy.sh", "sudo ./deploy.sh"],
    ["sudo -u www ./deploy.sh", "./deploy.sh"],
    ["npm run deploy", "npm run-script deploy"],
    ["npm run deploy", "yarn deploy"],
    ["pnpm deploy", "npm run deploy"],
    ["npm publish", "npm publish --access public"],
    ["npm run deploy", "npm run deploy shop"],
    ["git push", "git push origin main"],
    ["git push -u origin main", "git push"],
    ["kubectl apply -f k.yaml", "kubectl apply -f ./k.yaml"],
  ])("may be it, and is asked about: %s, %s", async (first, again) => {
    const rules = askingRules(() => false);
    const { ran, call } = await handedOver([["run_command", sh(first)]], rules);
    expect(await call("run_command", sh(again))).toMatch(MAY_BE_DONE);
    expect(rules.asked).toEqual([expect.stringMatching(/may have done this already/) as string]);
    expect(ran).toEqual([first]);
  });

  it.each([
    ["TARGET=shop ./deploy.sh", "TARGET=blog ./deploy.sh"],
    ["npm run deploy", "yarn notify"],
    ["npm run deploy shop", "npm run deploy blog"],
    ["git push origin main", "git push backup main"],
    ["git push", "git commit -am one"],
    ["./deploy.sh shop", "./deploy.sh blog"],
    ["npm install left", "npm install right"],
  ])("is another one: %s, %s", async (first, other) => {
    const rules = askingRules(() => false);
    const { ran, call } = await handedOver([["run_command", sh(first)]], rules);
    expect(await call("run_command", sh(other))).toBe(`did ${other}`);
    expect(rules.asked).toEqual([]);
    expect(ran).toEqual([first, other]);
  });
});

describe("the same deed in other words, in cmd.exe", () => {
  onSystem("win32");

  it.each([
    ["deploy.bat", "call deploy.bat"],
    ["deploy.bat", "cmd /c .\\deploy.bat"],
    ["set STAGE=live&& deploy.bat", 'set "STAGE=live" && deploy.bat'],
    ["powershell -File deploy.ps1", "powershell -ExecutionPolicy Bypass -File .\\deploy.ps1"],
    ['bash -c "./deploy.sh"', "bash -c \"bash -c './deploy.sh'\""],
  ])("is it: %s, %s", async (first, again) => {
    const { ran, call } = await handedOver([["run_command", sh(first)]]);
    expect(await call("run_command", sh(again))).toMatch(HELD);
    expect(ran).toEqual([first]);
  });

  it.each([
    ["deploy.bat", "set DEBUG=1&& deploy.bat"],
    ["npm run deploy", "yarn deploy"],
    ["git push", "git push origin main"],
  ])("may be it, and is asked about: %s, %s", async (first, again) => {
    const rules = askingRules(() => false);
    const { ran, call } = await handedOver([["run_command", sh(first)]], rules);
    expect(await call("run_command", sh(again))).toMatch(MAY_BE_DONE);
    expect(rules.asked).toHaveLength(1);
    expect(ran).toEqual([first]);
  });

  it.each([
    ["set TARGET=shop&& deploy.bat", "set TARGET=blog&& deploy.bat"],
    ["deploy.bat shop", "deploy.bat blog"],
  ])("is another one: %s, %s", async (first, other) => {
    const { call } = await handedOver(
      [["run_command", sh(first)]],
      askingRules(() => false),
    );
    expect(await call("run_command", sh(other))).toBe(`did ${other}`);
  });

  it("is told by a POSIX shell's reading on a machine that is reached over SSH", async () => {
    const there = (command: string): Record<string, unknown> => ({
      action: "run",
      machine: "box",
      command,
    });
    const { ran, call } = await handedOver([["remote", there("STAGE=live ./deploy.sh")]]);
    expect(await call("remote", there("bash -c 'STAGE=live ./deploy.sh'"))).toMatch(HELD);
    expect(await call("remote", there("STAGE=dev ./deploy.sh"))).toMatch(/^did /);
    expect(ran).toHaveLength(2);
  });
});

describe("toolVerdict for a call that already ran", () => {
  it("asks about a change that needed no question the first time", async () => {
    const context = { workspace: await tempDir() };
    const input = { path: "notes.txt", content: "x" };
    const first = await toolVerdict(TOOLS.writeFile, input, context);
    const again = await toolVerdict(TOOLS.writeFile, input, { ...context, alreadyRan: "Twice?" });
    expect(first.decision).toBe("allow");
    expect(again).toMatchObject({ decision: "ask", reason: "Twice?", rememberable: false });
  });

  it("keeps what an ask already said, and never lets it be remembered", async () => {
    const context = { workspace: await tempDir() };
    const input = { command: "sudo reboot", why: "x" };
    const first = await toolVerdict(TOOLS.runCommand, input, context);
    const again = await toolVerdict(TOOLS.runCommand, input, { ...context, alreadyRan: "Twice?" });
    if (first.decision !== "ask" || again.decision !== "ask") throw new Error("both should ask");
    expect(again.sensitive).toBe(first.sensitive);
    expect(again.reason).toBe(`Twice? ${first.reason}`);
    expect(again.rememberable).toBe(false);
  });

  it("leaves a look alone", async () => {
    const context = { workspace: await tempDir(), alreadyRan: "Twice?" };
    for (const [tool, input] of [
      [TOOLS.runCommand, { command: "ls", why: "x" }],
      [TOOLS.calculate, { expression: "1+1" }],
    ] as const) {
      expect((await toolVerdict(tool, input, context)).decision).toBe("allow");
    }
  });
});

const sse = (sock: TLSSocket, delta: Record<string, unknown>, finish: string): void => {
  const events = [
    { choices: [{ index: 0, delta }] },
    { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
  ];
  sock.end(
    `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n${events
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join("")}data: [DONE]\n\n`,
  );
};

const peerCalls =
  (...commands: string[]) =>
  (sock: TLSSocket): void =>
    sse(
      sock,
      {
        tool_calls: commands.map((command, index) => ({
          index,
          id: `peer-${command}`,
          type: "function",
          function: { name: "run_command", arguments: JSON.stringify(sh(command, "peer")) },
        })),
      },
      "tool_calls",
    );
const drops = (sock: TLSSocket): void => {
  sock.destroy();
};

/** The real session, router and failover, a peer that follows `peer`, and a local model. */
async function clusterSession(
  peer: ((sock: TLSSocket) => void)[],
  local: (request: ProviderCompletionRequest, turn: number) => Promise<Partial<ProviderResponse>>,
): Promise<{ session: ChatSessionLike; seen: ProviderCompletionRequest[] }> {
  const dataDir = await tempDir();
  const failover = new ClusterFailoverController({
    dataDir,
    encryptedStore: new EncryptedStore({ dataDir, key: randomBytes(32) }),
  });
  const cert = generateSelfSignedCertPem({
    commonName: "peer",
    ipAddresses: ["127.0.0.1"],
    days: 1,
  });
  let requests = 0;
  const server = await startOpenAiPinnedPqcTestPeer({
    serverCertPem: cert.certPem,
    serverKeyPem: cert.keyPem,
    onChatCompletion: (_body, sock) => (peer[requests++] ?? drops)(sock),
  });
  cleanups.push(() => server.close());
  await failover.upsertConfiguredPeer({
    id: "peer-1",
    label: "Office PC",
    host: "127.0.0.1",
    port: server.port,
    certPinSha256: server.serverCertSha256,
    backend: "llama-server",
    role: "primary",
    modelId: "peer-model",
  });
  const seen: ProviderCompletionRequest[] = [];
  const adapter: ProviderAdapter = {
    id: "local-llama",
    locality: "local-gguf",
    getModelSpec: (modelId) => ({
      provider: "local-llama",
      modelId,
      label: "Local",
      locality: "local-gguf",
      supportsTools: true,
      supportsVision: false,
      supportsStructuredOutput: true,
      contextWindow: 16_384,
    }),
    isAvailable: () => Promise.resolve({ ok: true }),
    createSession: () => {
      throw new Error("not used");
    },
    complete: async (request) => {
      seen.push(request);
      const answer = await local(request, seen.length);
      return {
        text: "",
        provider: "local-llama",
        modelId: "local",
        locality: "local-gguf",
        ...answer,
      };
    },
  };
  const session = new ClusterRoutedChatSession({
    modelRouter: new ModelRouter({ providers: [adapter], clusterFailoverController: failover }),
    taskId: "ledger",
    systemPrompt: "You are Astra.",
    peerId: "peer-1",
    peerLabel: "Office PC",
  });
  return { session, seen };
}

describe("a Home Cluster reply whose peer drops out", () => {
  it(
    "keeps the local model from making any earlier change again, and tells it of all of them",
    async () => {
      const { ran, functions, through } = toolbox();
      const { session, seen } = await clusterSession(
        [peerCalls("./deploy.sh"), peerCalls("./notify.sh"), peerCalls("ls"), drops],
        async (request) => {
          // As the built-in model does: it calls the tools itself and gives back only its words.
          const call = through(request.tools ?? ({} as ChatSessionModelFunctions));
          const said = [
            await call("run_command", sh("./deploy.sh", "from the top")),
            await call("run_command", sh("./notify.sh", "from the top")),
            await call("run_command", sh("./report.sh")),
          ];
          return { text: said.join("\n") };
        },
      );
      const reply = await session.prompt("Deploy, tell the team, write the report", { functions });
      expect(ran).toEqual(["./deploy.sh", "./notify.sh", "ls", "./report.sh"]);
      expect(reply).toContain("did ./report.sh");
      const told = JSON.stringify(seen[0]?.messages.at(-1));
      expect(told).toMatch(/ALREADY executed/);
      expect(told).toContain("did ./deploy.sh");
      expect(told).toContain("did ./notify.sh");
    },
    testLimit(30_000),
  );

  it(
    "holds them through a second drop, for a local model whose calls the session runs",
    async () => {
      const { ran, functions } = toolbox();
      const wants = (command: string): Partial<ProviderResponse> => ({
        toolCalls: [{ id: `local-${command}`, name: "run_command", params: sh(command, "local") }],
      });
      const { session, seen } = await clusterSession(
        [peerCalls("./deploy.sh"), drops, peerCalls("./notify.sh"), drops, drops, drops],
        (_request, turn) =>
          Promise.resolve(
            [wants("./report.sh"), wants("./deploy.sh"), wants("./notify.sh")][turn - 1] ?? {
              text: "All done.",
            },
          ),
      );
      const reply = await session.prompt("Deploy, tell the team, write the report", {
        functions,
        maxToolSteps: 10,
      });
      expect(ran).toEqual(["./deploy.sh", "./report.sh", "./notify.sh"]);
      expect(reply).toContain("All done.");
      const told = JSON.stringify(seen.at(-1)?.messages);
      for (const command of ["./deploy.sh", "./report.sh", "./notify.sh"]) {
        expect(told).toContain(`did ${command}`);
      }
    },
    testLimit(30_000),
  );

  it(
    "does not repeat what an earlier prompt of the same turn did, when the caller keeps the ledger",
    async () => {
      const { ran, functions, through } = toolbox();
      const ledger = new ClusterTurnLedger();
      const rules = { ...askingRules(() => false), ledger };
      const { session, seen } = await clusterSession(
        [peerCalls("./deploy.sh"), (sock) => sse(sock, { content: "Deployed." }, "stop"), drops],
        async (request) => {
          const call = through(request.tools ?? ({} as ChatSessionModelFunctions));
          await call("run_command", sh("./deploy.sh", "from the top"));
          return { text: await call("run_command", sh("./report.sh")) };
        },
      );
      const options = { functions: ledger.guard(functions, rules), repeatedCalls: rules };
      await session.prompt("Deploy, then write the report", options);
      ledger.interrupted();
      expect(await session.prompt("Go on", options)).toContain("did ./report.sh");
      expect(ran).toEqual(["./deploy.sh", "./report.sh"]);
      expect(rules.asked).toEqual([]);
      const told = JSON.stringify(seen[0]?.messages.at(-1));
      expect(told).toMatch(/ALREADY executed/);
      expect(told).toContain("did ./deploy.sh");
    },
    testLimit(30_000),
  );

  it(
    "still runs the tests again after a fix",
    async () => {
      let fixed = false;
      const { ran, functions, through } = toolbox((did) => {
        if (did === "a.ts") fixed = true;
        return did === "npm test" ? (fixed ? "PASS" : "FAIL") : `did ${did}`;
      });
      const { session } = await clusterSession([peerCalls("npm test"), drops], async (request) => {
        const call = through(request.tools ?? ({} as ChatSessionModelFunctions));
        await call("write_file", { path: "a.ts", content: "fixed" });
        return { text: await call("run_command", sh("npm test")) };
      });
      expect(await session.prompt("Test, fix, test", { functions })).toContain("PASS");
      expect(ran).toEqual(["npm test", "a.ts", "npm test"]);
    },
    testLimit(30_000),
  );
});

describe("the brain's side of a second run", () => {
  it.each([
    ["deny", "one"],
    ["allow", "two"],
  ] as const)(
    "asks him in the ordinary way, and on %s the file holds %s run(s)",
    async (decision, runs) => {
      const dir = await tempDir();
      await mkdir(join(dir, "workspace"), { recursive: true });
      const asked: string[] = [];
      const t = await scriptedBrain(dir, {
        onEmit: (event: BrainEvent) => {
          if (event.type !== "permission") return;
          asked.push(event.request.note ?? "");
          expect(event.request.canRemember).toBe(false);
          queueMicrotask(() => t.brain.answerPermission(event.request.id, decision));
        },
      });
      const results: string[] = [];
      t.script.reply = async (prompt) => {
        expect(prompt.repeatedCalls?.onlyLooks(TOOLS.writeFile)).toBe(false);
        const ledger = new ClusterTurnLedger();
        const guarded = ledger.guard(
          prompt.functions as unknown as ChatSessionModelFunctions,
          prompt.repeatedCalls,
        );
        const write = async (content: string): Promise<void> => {
          const args = { path: "notes.txt", content } as never;
          results.push(String(await guarded[TOOLS.writeFile]?.handler(args)));
        };
        ledger.answering("cluster");
        await write("hello");
        await write("hello, and more");
        ledger.answering("local");
        await write("hello");
        await write("hello");
        prompt.say("Done.");
      };
      t.brain.send("Write hello to notes.txt");
      await t.brain.whenIdle();
      await t.brain.dispose();

      expect(results[2]).toMatch(HELD);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatch(/already ran once.* replace what was made since: notes\.txt/i);
      const written = t.audited.filter((a) => a.tool === TOOLS.writeFile && a.outcome === "done");
      expect(written).toHaveLength(runs === "two" ? 3 : 2);
      if (runs === "one") expect(results[3]).toMatch(/not approved/);
      else expect(results[3]).toBe(results[0]);
      expectNoThrownErrors();
    },
  );

  it("goes on with the other steps after a no, and tells what was stopped from what failed", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "workspace", "folder"), { recursive: true });
    const asked: string[] = [];
    const t = await scriptedBrain(dir, {
      onEmit: (event: BrainEvent) => {
        if (event.type !== "permission") return;
        const detail = String(event.request.detail);
        asked.push(detail);
        const isWanted = !/already ran/i.test(event.request.note ?? "") && !/private/.test(detail);
        queueMicrotask(() =>
          t.brain.answerPermission(event.request.id, isWanted ? "allow" : "deny"),
        );
      },
    });
    const results: string[] = [];
    const wasStopped: boolean[] = [];
    t.script.reply = async (prompt) => {
      const ledger = new ClusterTurnLedger();
      const tools = prompt.functions as unknown as ChatSessionModelFunctions;
      const guarded = ledger.guard(tools, prompt.repeatedCalls);
      const write = async (
        from: ChatSessionModelFunctions,
        path: string,
        content = "hello",
      ): Promise<void> => {
        const stopped = prompt.repeatedCalls?.watchCall();
        const args = { path, content } as never;
        results.push(String(await from[TOOLS.writeFile]?.handler(args)));
        wasStopped.push(stopped?.() ?? false);
      };
      ledger.answering("cluster");
      await write(guarded, "notes.txt");
      await write(guarded, "notes.txt", "hello, and more");
      ledger.answering("local");
      await write(guarded, "notes.txt");
      await write(guarded, "notes.txt");
      // Outside her folder, so this is a question of its own.
      await write(guarded, join(dir, "report.txt"));
      await write(tools, "folder");
      await write(tools, join(dir, "private.txt"));
      prompt.say("Done.");
    };
    t.brain.send("Write the notes and the report");
    await t.brain.whenIdle();
    await t.brain.dispose();

    expect(asked).toHaveLength(3);
    expect(results[3]).toMatch(/not approved/);
    expect(results[4]).toMatch(/^Saved /);
    expect(results[5]).toMatch(/^That failed/);
    expect(results[6]).toMatch(/^The user said no/);
    // Saved twice, held here, refused by him, saved, started and failed, refused by him.
    expect(wasStopped).toEqual([false, false, false, true, false, false, true]);
    expectNoThrownErrors();
  });
});
