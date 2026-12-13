import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { DaemonIpcClient, DaemonNotRunningError } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];
let prevDataDir: string | undefined;

async function makeTempDir(prefix = "astra-cli-consent-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function captureStream(): { stream: { write(s: string): void }; text(): string } {
  const chunks: string[] = [];
  return {
    stream: {
      write: (s: string) => {
        chunks.push(s);
      },
    },
    text: () => chunks.join(""),
  };
}

/** What the chat shows when it waits for the next message, and for a consent answer. */
const CHAT_PROMPT = "you> ";
const CONSENT_PROMPT = "[y/N] ";

function timesShown(text: string, part: string): number {
  return text.split(part).length - 1;
}

/**
 * Waits until the CLI has shown `part` for the `n`th time. It shows a prompt only once it is
 * waiting for a line, so a line written after this is read as the answer to that prompt. When it
 * never does, what the CLI wrote to `errors` (its stderr) says why.
 */
async function waitUntilShown(
  output: { text(): string },
  part: string,
  n: number,
  errors?: { text(): string },
): Promise<void> {
  await vi.waitFor(
    () =>
      expect(
        timesShown(output.text(), part),
        `"${part}" shown; the CLI's errors: ${JSON.stringify(errors?.text() ?? "")}`,
      ).toBeGreaterThanOrEqual(n),
    { timeout: 10_000, interval: 5 },
  );
}

function sseReply(text: string): Response {
  const body = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`;
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

beforeEach(() => {
  prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
});

afterEach(async () => {
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("CLI Off-Machine Consent & Single-Turn --model Override (F03.1 & F03.4)", () => {
  it("fails closed in non-TTY CLI without --consent-remote, sends when --consent-remote is given, and restores default routing binding after single-turn --model", async () => {
    const dir = await makeTempDir();
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const sockPath = join(dir, "cli.sock");
    const tokenFile = join(dir, "cli.token");

    let fetchCalls = 0;
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      socketPath: sockPath,
      tokenFile,
      skipBackgroundTimers: true,
      fetchImpl: async (_input, init) => {
        const rawBody = typeof init?.body === "string" ? init.body : "";
        if (rawBody.includes('"stream":false')) {
          return new Response(
            JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        fetchCalls += 1;
        return sseReply("[[neutral]] Single-turn cloud reply.");
      },
    });
    await daemon.start();

    try {
      await daemon.getConfigStore().update({
        providers: {
          ...daemon.getConfigStore().value.providers,
          openai: {
            enabled: true,
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4.1",
            apiKey: "sk-cli-test-1234567890",
          },
        },
      });
      daemon.syncRoutingAndOfflineFromConfig();

      const createClient = () => new DaemonIpcClient({ socketPath: sockPath, tokenFile });
      const nonTtyStdin = (): NodeJS.ReadableStream =>
        Object.assign(Readable.from([]), { isTTY: false });

      // 1. Unconsented non-TTY --model openai:gpt-4.1 fails closed with 0 fetches
      const outDenied = captureStream();
      const errDenied = captureStream();
      const codeDenied = await runCli(["chat", "--model", "openai:gpt-4.1", "Hello cloud"], {
        stdout: outDenied.stream,
        stderr: errDenied.stream,
        stdin: nonTtyStdin(),
        createClient,
      });
      expect(codeDenied).toBe(1);
      expect(fetchCalls).toBe(0);
      expect(daemon.getConfigStore().value.routing.bindings["default"]).toBeUndefined();
      expect(daemon.getEngine()?.getModelRouter()?.getDirectBinding("default")).toBeUndefined();

      // 2. Consented --consent-remote --model=openai:gpt-4.1 succeeds for that single turn and restores "default"
      const outAllowed = captureStream();
      const errAllowed = captureStream();
      const codeAllowed = await runCli(
        ["chat", "--consent-remote", "--model=openai:gpt-4.1", "Hello consented cloud"],
        {
          stdout: outAllowed.stream,
          stderr: errAllowed.stream,
          stdin: nonTtyStdin(),
          createClient,
        },
      );
      expect(codeAllowed).toBe(0);
      expect(fetchCalls).toBe(1);
      expect(outAllowed.text()).toContain("Single-turn cloud reply.");
      expect(daemon.getConfigStore().value.routing.bindings["default"]).toBeUndefined();
      expect(daemon.getEngine()?.getModelRouter()?.getDirectBinding("default")).toBeUndefined();
      expect(daemon.getEffectiveInferenceLocality().provider).toBe("local");

      // 3. Preserves pre-existing task bindings after single-turn modelOverride AND rejects disabled cloud override
      await daemon.getConfigStore().update({
        routing: {
          ...daemon.getConfigStore().value.routing,
          bindings: {
            default: { provider: "openai", modelId: "gpt-4.1" },
          },
        },
      });
      daemon.syncRoutingAndOfflineFromConfig();

      const beforeBinding = daemon.getEngine()?.getModelRouter()?.getDirectBinding("default");
      expect(beforeBinding?.provider).toBe("openai");
      expect(beforeBinding?.modelId).toBe("gpt-4.1");

      // Disabled anthropic override fails closed and restores previous openai binding
      const outBad = captureStream();
      const errBad = captureStream();
      const codeBad = await runCli(
        ["run", "--yes-remote", "--model", "anthropic:claude-sonnet-4-5", "Try disabled"],
        {
          stdout: outBad.stream,
          stderr: errBad.stream,
          stdin: nonTtyStdin(),
          createClient,
        },
      );
      expect(codeBad).toBe(1);
      expect(fetchCalls).toBe(1);
      const afterBinding = daemon.getEngine()?.getModelRouter()?.getDirectBinding("default");
      expect(afterBinding?.provider).toBe("openai");
      expect(afterBinding?.modelId).toBe("gpt-4.1");
    } finally {
      await daemon.stop();
    }
  });

  it(
    "tracks per-target consent in interactive CLI REPL across mid-session route switches and /new",
    { timeout: testLimit(30_000) },
    async () => {
      const dir = await makeTempDir();
      process.env["ASTRA_NAVI_DATA_DIR"] = dir;
      const sockPath = join(dir, "cli-repl.sock");
      const tokenFile = join(dir, "cli-repl.token");

      let openAiCalls = 0;
      let anthropicCalls = 0;
      const daemon = new AstraDaemon({
        dataDirOverride: dir,
        socketPath: sockPath,
        tokenFile,
        skipBackgroundTimers: true,
        fetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : input.toString();
          const rawBody = typeof init?.body === "string" ? init.body : "";
          if (url.includes("anthropic.com")) {
            if (rawBody.includes('"max_tokens":256')) {
              return new Response(
                JSON.stringify({
                  content: [{ type: "text", text: '{"claimed":0.0}' }],
                  usage: { input_tokens: 1, output_tokens: 1 },
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              );
            }
            anthropicCalls += 1;
            return new Response(
              JSON.stringify({
                content: [{ type: "text", text: "[[neutral]] Anthropic reply." }],
                usage: { input_tokens: 10, output_tokens: 5 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (rawBody.includes('"stream":false')) {
            return new Response(
              JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          openAiCalls += 1;
          return sseReply("[[neutral]] OpenAI reply.");
        },
      });
      await daemon.start();

      try {
        await daemon.getConfigStore().update({
          providers: {
            ...daemon.getConfigStore().value.providers,
            openai: {
              enabled: true,
              baseUrl: "https://api.openai.com/v1",
              model: "gpt-4.1",
              apiKey: "sk-repl-openai-1234567890",
            },
            anthropic: {
              enabled: true,
              baseUrl: "https://api.anthropic.com",
              model: "claude-sonnet-4-5",
              apiKey: "sk-ant-repl-1234567890",
            },
          },
          routing: {
            ...daemon.getConfigStore().value.routing,
            bindings: {
              default: { provider: "openai", modelId: "gpt-4.1" },
            },
          },
        });
        daemon.syncRoutingAndOfflineFromConfig();

        const stdin = Object.assign(new PassThrough(), { isTTY: true });
        const out = captureStream();
        const err = captureStream();
        // Each step waits for the prompt that shows the CLI is ready for it, rather than for a
        // fixed time: a fixed 40 ms was too short on a busy machine, and a line that arrived
        // before the CLI was reading was lost (see "keeps lines typed ahead" below).
        const consentPrompts = (): number => timesShown(out.text(), CONSENT_PROMPT);

        const cliPromise = runCli(["chat"], {
          stdout: out.stream,
          stderr: err.stream,
          stdin,
          createClient: () => new DaemonIpcClient({ socketPath: sockPath, tokenFile }),
        });

        // Turn 1: prompts for OpenAI -> user answers y
        await waitUntilShown(out, CHAT_PROMPT, 1, err);
        stdin.write("hello openai 1\n");
        await waitUntilShown(out, CONSENT_PROMPT, 1, err);
        expect(openAiCalls).toBe(0);
        stdin.write("y\n");
        await waitUntilShown(out, CHAT_PROMPT, 2, err);
        expect(openAiCalls).toBe(1);

        // Turn 2: same OpenAI target -> no extra prompt
        stdin.write("hello openai 2\n");
        await waitUntilShown(out, CHAT_PROMPT, 3, err);
        expect(openAiCalls).toBe(2);
        expect(consentPrompts()).toBe(1);

        // Switch daemon route mid-REPL to Anthropic
        await daemon.getConfigStore().update({
          routing: {
            ...daemon.getConfigStore().value.routing,
            bindings: {
              default: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
            },
          },
        });
        daemon.syncRoutingAndOfflineFromConfig();

        // Turn 3: new Anthropic target MUST prompt again (not bypassed by prior OpenAI consent)
        stdin.write("hello anthropic 1\n");
        await waitUntilShown(out, CONSENT_PROMPT, 2, err);
        expect(anthropicCalls).toBe(0);
        stdin.write("y\n");
        await waitUntilShown(out, CHAT_PROMPT, 4, err);
        expect(anthropicCalls).toBe(1);

        // /new clears consentedTargets -> Turn 4 prompts again -> user answers n -> aborts
        stdin.write("/new\n");
        await waitUntilShown(out, CHAT_PROMPT, 5, err);
        stdin.write("hello anthropic after new\n");
        await waitUntilShown(out, CONSENT_PROMPT, 3, err);
        expect(anthropicCalls).toBe(1);
        stdin.write("n\n");
        stdin.end();

        const code = await cliPromise;
        expect(code).toBe(1);
        expect(anthropicCalls).toBe(1);
        expect(openAiCalls).toBe(2);
        expect(consentPrompts()).toBe(3);
        expect(err.text()).toContain("Off-machine inference aborted: consent not granted.");
      } finally {
        await daemon.stop();
      }
    },
  );

  it(
    "does not send to a model the task was rebound to while the CLI consent question waited",
    { timeout: testLimit(30_000) },
    async () => {
      const dir = await makeTempDir();
      process.env["ASTRA_NAVI_DATA_DIR"] = dir;
      const sockPath = join(dir, "cli-rebind.sock");
      const tokenFile = join(dir, "cli-rebind.token");

      const sentTo: string[] = [];
      const daemon = new AstraDaemon({
        dataDirOverride: dir,
        socketPath: sockPath,
        tokenFile,
        skipBackgroundTimers: true,
        fetchImpl: async (input, init) => {
          const url = typeof input === "string" ? input : input.toString();
          const rawBody = typeof init?.body === "string" ? init.body : "";
          if (url.includes("anthropic.com")) {
            sentTo.push("anthropic");
            return new Response(
              JSON.stringify({
                content: [{ type: "text", text: "[[neutral]] Anthropic reply." }],
                usage: { input_tokens: 10, output_tokens: 5 },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (rawBody.includes('"stream":false')) {
            return new Response(
              JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          sentTo.push("openai");
          return sseReply("[[neutral]] OpenAI reply.");
        },
      });
      await daemon.start();

      try {
        const store = daemon.getConfigStore();
        await store.update({
          providers: {
            ...store.value.providers,
            openai: {
              enabled: true,
              baseUrl: "https://api.openai.com/v1",
              model: "gpt-4.1",
              apiKey: "sk-rebind-openai-1234567890",
            },
            anthropic: {
              enabled: true,
              baseUrl: "https://api.anthropic.com",
              model: "claude-sonnet-4-5",
              apiKey: "sk-ant-rebind-1234567890",
            },
          },
          routing: {
            ...store.value.routing,
            bindings: { default: { provider: "openai", modelId: "gpt-4.1" } },
          },
        });
        daemon.syncRoutingAndOfflineFromConfig();
        const bindTask = daemon.getRegisteredRpcHandler("model.bindTask");
        if (!bindTask) throw new Error("no model.bindTask handler");

        const stdin = Object.assign(new PassThrough(), { isTTY: true });
        const out = captureStream();
        const err = captureStream();
        const cliPromise = runCli(["chat"], {
          stdout: out.stream,
          stderr: err.stream,
          stdin,
          createClient: () => new DaemonIpcClient({ socketPath: sockPath, tokenFile }),
        });

        await waitUntilShown(out, CHAT_PROMPT, 1, err);
        stdin.write("plan my week\n");
        await waitUntilShown(out, CONSENT_PROMPT, 1, err);
        expect(out.text()).toContain("for openai (api.openai.com)");
        // While the question about OpenAI waits, the task is bound to Anthropic.
        await bindTask(
          { taskId: "default", provider: "anthropic", modelId: "claude-sonnet-4-5" },
          { emitEvent: () => undefined, principal: "test" },
        );
        stdin.write("y\n");
        stdin.end();

        expect(await cliPromise).toBe(1);
        expect(sentTo).toEqual([]);
        expect(err.text()).toMatch(/consent required for anthropic/i);
        const blocked =
          daemon.getBrain()?.getSafetyServices().costAudit?.query({ kind: "model_call_blocked" }) ??
          [];
        expect(blocked.map((entry) => entry.provider)).toEqual(["anthropic"]);
      } finally {
        await daemon.stop();
      }
    },
  );

  it(
    "keeps lines typed ahead in the interactive CLI, and takes a consent answer only once the question is shown",
    { timeout: testLimit(30_000) },
    async () => {
      const dir = await makeTempDir();
      process.env["ASTRA_NAVI_DATA_DIR"] = dir;
      const sockPath = join(dir, "cli-ahead.sock");
      const tokenFile = join(dir, "cli-ahead.token");

      const sent: string[] = [];
      const daemon = new AstraDaemon({
        dataDirOverride: dir,
        socketPath: sockPath,
        tokenFile,
        skipBackgroundTimers: true,
        fetchImpl: async (_input, init) => {
          const rawBody = typeof init?.body === "string" ? init.body : "";
          if (rawBody.includes('"stream":false')) {
            return new Response(
              JSON.stringify({ choices: [{ message: { content: '{"claimed":0.0}' } }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          sent.push(rawBody);
          return sseReply("[[neutral]] OpenAI reply.");
        },
      });
      await daemon.start();

      try {
        await daemon.getConfigStore().update({
          providers: {
            ...daemon.getConfigStore().value.providers,
            openai: {
              enabled: true,
              baseUrl: "https://api.openai.com/v1",
              model: "gpt-4.1",
              apiKey: "sk-ahead-openai-1234567890",
            },
          },
          routing: {
            ...daemon.getConfigStore().value.routing,
            bindings: {
              default: { provider: "openai", modelId: "gpt-4.1" },
            },
          },
        });
        daemon.syncRoutingAndOfflineFromConfig();

        const stdin = Object.assign(new PassThrough(), { isTTY: true });
        const out = captureStream();
        const err = captureStream();
        const cliPromise = runCli(["chat"], {
          stdout: out.stream,
          stderr: err.stream,
          stdin,
          createClient: () => new DaemonIpcClient({ socketPath: sockPath, tokenFile }),
        });

        await waitUntilShown(out, CHAT_PROMPT, 1, err);
        // Two lines in one go, before any question about consent was shown: the "y" arrives while
        // the first message is still being sent. It is the next message, not an answer.
        stdin.write("first message\ny\n");
        await waitUntilShown(out, CONSENT_PROMPT, 1, err);
        // The CLI is now waiting for an answer typed after the question; nothing has been sent.
        expect(sent).toHaveLength(0);

        stdin.write("yes\n");
        // The first message goes out; then the "y" typed ahead is read as the next message
        // (before the fix it was dropped), sent under the consent just given, without asking again.
        await waitUntilShown(out, CHAT_PROMPT, 3, err);
        expect(sent).toHaveLength(2);
        expect(sent[0]).toContain("first message");
        expect(timesShown(out.text(), CONSENT_PROMPT)).toBe(1);

        stdin.end();
        expect(await cliPromise).toBe(0);
        expect(err.text()).toBe("");
      } finally {
        await daemon.stop();
      }
    },
  );

  it("propagates live daemon RPC errors (e.g. consent required) without silently falling back to a standalone AstraDaemon", async () => {
    const daemonDir = await makeTempDir("astra-cli-daemon-");
    const localCliDir = await makeTempDir("astra-cli-local-");
    process.env["ASTRA_NAVI_DATA_DIR"] = localCliDir;
    const sockPath = join(daemonDir, "daemon.sock");
    const tokenFile = join(daemonDir, "daemon.token");

    let remoteFetches = 0;
    const daemon = new AstraDaemon({
      dataDirOverride: daemonDir,
      socketPath: sockPath,
      tokenFile,
      skipBackgroundTimers: true,
      fetchImpl: async () => {
        remoteFetches += 1;
        return sseReply("[[neutral]] Should not be called without consent.");
      },
    });
    await daemon.start();

    try {
      await daemon.getConfigStore().update({
        providers: {
          ...daemon.getConfigStore().value.providers,
          openai: {
            enabled: true,
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4.1",
            apiKey: "sk-cli-rpc-prop-1234567890",
          },
        },
        routing: {
          ...daemon.getConfigStore().value.routing,
          bindings: {
            default: { provider: "openai", modelId: "gpt-4.1" },
          },
        },
      });
      daemon.syncRoutingAndOfflineFromConfig();

      let standaloneCreated = 0;
      const out = captureStream();
      const err = captureStream();
      const nonTtyStdin = Object.assign(Readable.from([]), { isTTY: false });

      const code = await runCli(["chat", "hello"], {
        stdout: out.stream,
        stderr: err.stream,
        stdin: nonTtyStdin,
        createClient: () => new DaemonIpcClient({ socketPath: sockPath, tokenFile }),
        createDaemon: () => {
          standaloneCreated += 1;
          return new AstraDaemon({
            dataDirOverride: localCliDir,
            startIpcServer: false,
            skipBackgroundTimers: true,
          });
        },
      });

      expect(code).toBe(1);
      expect(standaloneCreated).toBe(0);
      expect(remoteFetches).toBe(0);
      expect(err.text()).toContain("Off-machine inference consent required");
    } finally {
      await daemon.stop();
    }
  });

  it("respects deps.stdin.isTTY === false even when process.stdin.isTTY is true", async () => {
    const dir = await makeTempDir("astra-cli-nontty-");
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const sockPath = join(dir, "nontty.sock");
    const tokenFile = join(dir, "nontty.token");

    let remoteFetches = 0;
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      socketPath: sockPath,
      tokenFile,
      skipBackgroundTimers: true,
      fetchImpl: async () => {
        remoteFetches += 1;
        return sseReply("[[neutral]] Should not be sent.");
      },
    });
    await daemon.start();

    const prevDescriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", {
      value: true,
      configurable: true,
    });
    try {
      await daemon.getConfigStore().update({
        providers: {
          ...daemon.getConfigStore().value.providers,
          openai: {
            enabled: true,
            baseUrl: "https://api.openai.com/v1",
            model: "gpt-4.1",
            apiKey: "sk-cli-nontty-1234567890",
          },
        },
        routing: {
          ...daemon.getConfigStore().value.routing,
          bindings: {
            default: { provider: "openai", modelId: "gpt-4.1" },
          },
        },
      });
      daemon.syncRoutingAndOfflineFromConfig();

      const out = captureStream();
      const err = captureStream();
      const nonTtyStdin = Object.assign(Readable.from([]), { isTTY: false });

      const code = await runCli(["chat", "hello"], {
        stdout: out.stream,
        stderr: err.stream,
        stdin: nonTtyStdin,
        createClient: () => new DaemonIpcClient({ socketPath: sockPath, tokenFile }),
      });

      expect(code).toBe(1);
      expect(remoteFetches).toBe(0);
      expect(err.text()).toContain("Off-machine inference consent required");
    } finally {
      if (prevDescriptor) {
        Object.defineProperty(process.stdin, "isTTY", prevDescriptor);
      } else {
        delete (process.stdin as { isTTY?: boolean }).isTTY;
      }
      await daemon.stop();
    }
  });

  it("stops, rather than run a second of her on the same data, when her running daemon cannot be reached", async () => {
    const dir = await makeTempDir();
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const sockPath = join(dir, "cli-unreached.sock");
    const tokenFile = join(dir, "cli-unreached.token");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      socketPath: sockPath,
      tokenFile,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    try {
      // As on Windows when the check of who serves her pipe (a PowerShell) runs out of time: the
      // daemon is there, with her records open, and this command cannot reach it.
      const unreachable = (): DaemonIpcClient => {
        const client = new DaemonIpcClient({ socketPath: sockPath, tokenFile });
        client.connect = () =>
          Promise.reject(new Error("stand-in: the pipe was not checked in time"));
        return client;
      };
      let standalone = 0;
      const out = captureStream();
      const err = captureStream();
      const code = await runCli(["chat", "hello"], {
        stdout: out.stream,
        stderr: err.stream,
        stdin: Object.assign(Readable.from([]), { isTTY: false }),
        createClient: unreachable,
        createDaemon: () => {
          standalone += 1;
          return new AstraDaemon({
            dataDirOverride: dir,
            startIpcServer: false,
            skipBackgroundTimers: true,
          });
        },
        dataDir: dir,
      });
      expect(code).toBe(1);
      expect(standalone).toBe(0);
      expect(err.text()).toContain("Could not tell whether Astra Navi is running");
      expect(err.text()).toContain("stand-in: the pipe was not checked in time");
      expect(err.text()).toContain("Nothing was done");
    } finally {
      await daemon.stop();
    }
  });

  it("stops when no daemon answers but another of her programs has her records open", async () => {
    const dir = await makeTempDir();
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    // Her own copy in another program, with her records open and no daemon socket: what the
    // app or another astra command running her on its own looks like from here.
    const other = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await other.start();
    try {
      const nobodyThere = (): DaemonIpcClient => {
        const client = new DaemonIpcClient({
          socketPath: join(dir, "nobody.sock"),
          tokenFile: join(dir, "nobody.token"),
        });
        client.connect = () => Promise.reject(new DaemonNotRunningError(join(dir, "nobody.sock")));
        return client;
      };
      let standalone = 0;
      const out = captureStream();
      const err = captureStream();
      const code = await runCli(["chat", "hello"], {
        stdout: out.stream,
        stderr: err.stream,
        stdin: Object.assign(Readable.from([]), { isTTY: false }),
        createClient: nobodyThere,
        createDaemon: () => {
          standalone += 1;
          return new AstraDaemon({
            dataDirOverride: dir,
            startIpcServer: false,
            skipBackgroundTimers: true,
          });
        },
        dataDir: dir,
      });
      expect(code).toBe(1);
      expect(standalone).toBe(0);
      expect(err.text()).toContain("Her records are open in another of her programs");
      expect(err.text()).toContain("Nothing was done.");
    } finally {
      await other.stop();
    }
  });

  it("still runs on its own when no daemon of hers is running", async () => {
    const dir = await makeTempDir();
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    let standalone = 0;
    const out = captureStream();
    const err = captureStream();
    const code = await runCli(["chat", "--dry-run", "hello"], {
      stdout: out.stream,
      stderr: err.stream,
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      createClient: () =>
        new DaemonIpcClient({
          socketPath: join(dir, "no-daemon.sock"),
          tokenFile: join(dir, "no-daemon.token"),
        }),
      createDaemon: () => {
        standalone += 1;
        return new AstraDaemon({
          dataDirOverride: dir,
          startIpcServer: false,
          skipBackgroundTimers: true,
        });
      },
      dataDir: dir,
    });
    expect(err.text()).not.toContain("Nothing was done");
    expect(standalone).toBe(1);
    expect(code).toBe(0);
  });
});
