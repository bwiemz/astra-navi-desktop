import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TLSSocket } from "node:tls";
import { afterEach, describe, expect, it } from "vitest";
import { isCheckCommand } from "../src/core/checkCommands.ts";
import { ClusterRoutedChatSession } from "../src/core/clusterChatSession.ts";
import { ClusterFailoverController } from "../src/core/clusterFailover.ts";
import { ClusterTurnLedger } from "../src/core/clusterTurnLedger.ts";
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
    ["run_command", "write_file", "read_file", "sound", "mcp:web.look", "mcp:web.press"].map(
      (name) => [
        name,
        {
          description: name,
          params: { type: "object", properties: {}, additionalProperties: true },
          handler: async (input: Record<string, unknown>) => {
            const did = String(input["command"] ?? input["path"] ?? input["key"] ?? name);
            const result = answer(did);
            ran.push(did);
            return result;
          },
        },
      ],
    ),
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
  };
}

const HELD = /already executed earlier in this turn/i;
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
  ledger.answering("local", { peerDropped: true });
  return { ledger, ran, call };
}

describe("isCheckCommand", () => {
  it.each([
    "npm test",
    "npm t",
    "npm run test:unit -- --watch=false",
    "CI=1 npm test 2>&1 | tail -20",
    "cd app && pnpm lint && pnpm build",
    "npx vitest run tests/a.test.ts",
    "npx tsc --noEmit",
    'python3 -m pytest -k "a or b"',
    "go test ./...",
    "cargo clippy",
    "cmake --build build",
    "make",
    "make -j8 test",
    "./gradlew build",
    "./scripts/test.sh",
    "bash build.sh",
  ])("counts %s as a test, a check or a build", (command) => {
    expect(isCheckCommand(command)).toBe(true);
  });

  it.each([
    "./deploy.sh",
    "npm run deploy",
    "npm run build:deploy",
    "npm run test:email",
    "npm publish",
    "npm install",
    "npm test && npm publish",
    "npm test; ./deploy.sh",
    "npm test\n./deploy.sh",
    "npm test > /etc/motd",
    "make install",
    "make all deploy",
    "cmake --build build --target install",
    "cargo publish",
    "go run ./cmd/send",
    "python3 -m http.server",
    "bash deploy.sh",
    "git commit -m test",
    "echo test",
    "ls",
    "cd app",
    "test -f a.txt",
    "",
  ])("does not count %j", (command) => {
    expect(isCheckCommand(command)).toBe(false);
  });
});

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
    ledger.answering("local", { peerDropped: true });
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
      if (did === "./broken.sh") throw new Error("half done");
      return answers[did] ?? `did ${did}`;
    });
    const ledger = new ClusterTurnLedger();
    const call = through(ledger.guard(functions));
    ledger.answering("cluster");
    await expect(call("run_command", sh("./broken.sh"))).rejects.toThrow("half done");
    await call("run_command", sh("./refused.sh"));
    await call("run_command", sh("./stopped.sh"));
    ledger.answering("local", { peerDropped: true });
    delete answers["./refused.sh"];
    delete answers["./stopped.sh"];

    const broken = await call("run_command", sh("./broken.sh"));
    expect(broken).toMatch(HELD);
    expect(broken).toContain("half done");
    expect(await call("run_command", sh("./refused.sh"))).toBe("did ./refused.sh");
    expect(await call("run_command", sh("./stopped.sh"))).toBe("did ./stopped.sh");
    expect(ran).toEqual(["./refused.sh", "./stopped.sh", "./refused.sh", "./stopped.sh"]);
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
    "a test after %s changed something, but not before",
    async (tool, args) => {
      const { ran, call } = await handedOver([["run_command", sh("npm test")]]);
      expect(await call("run_command", sh("npm test", "again"))).toMatch(HELD);
      await call(tool, args);
      expect(await call("run_command", sh("npm test"))).toBe("did npm test");
      // The files are the same as at that last run.
      expect(await call("run_command", sh("npm test"))).toMatch(HELD);
      expect(ran.filter((did) => did === "npm test")).toHaveLength(2);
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
        ledger.answering(by, { peerDropped: by === "local" });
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

  it("does not happen where nobody can be asked, however often it is tried", async () => {
    const { ran, call } = await handedOver([["run_command", sh("./deploy.sh")]]);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await call("run_command", sh("./deploy.sh"))).toMatch(/no way to ask/);
    }
    expect(ran).toEqual(["./deploy.sh"]);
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
        const write = async (): Promise<void> => {
          const result: unknown = await guarded[TOOLS.writeFile]?.handler({
            path: "notes.txt",
            content: "hello",
          } as never);
          results.push(String(result));
        };
        ledger.answering("cluster");
        await write();
        ledger.answering("local", { peerDropped: true });
        await write();
        await write();
        prompt.say("Done.");
      };
      t.brain.send("Write hello to notes.txt");
      await t.brain.whenIdle();
      await t.brain.dispose();

      expect(results[1]).toMatch(HELD);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatch(/already ran once/i);
      const written = t.audited.filter((a) => a.tool === TOOLS.writeFile && a.outcome === "done");
      expect(written).toHaveLength(runs === "two" ? 2 : 1);
      if (runs === "one") expect(results[2]).toMatch(/not approved/);
      else expect(results[2]).toBe(results[0]);
      expectNoThrownErrors();
    },
  );
});
