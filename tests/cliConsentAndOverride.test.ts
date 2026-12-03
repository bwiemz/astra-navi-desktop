import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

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

  it("tracks per-target consent in interactive CLI REPL across mid-session route switches and /new", async () => {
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
      const waitTick = () => new Promise((r) => setTimeout(r, 40));

      const cliPromise = runCli(["chat"], {
        stdout: out.stream,
        stderr: err.stream,
        stdin,
        createClient: () => new DaemonIpcClient({ socketPath: sockPath, tokenFile }),
      });

      // Turn 1: prompts for OpenAI -> user answers y
      await waitTick();
      stdin.write("hello openai 1\n");
      await waitTick();
      expect(openAiCalls).toBe(0);
      stdin.write("y\n");
      await waitTick();
      expect(openAiCalls).toBe(1);

      // Turn 2: same OpenAI target -> no extra prompt
      stdin.write("hello openai 2\n");
      await waitTick();
      expect(openAiCalls).toBe(2);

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
      await waitTick();
      expect(anthropicCalls).toBe(0);
      stdin.write("y\n");
      await waitTick();
      expect(anthropicCalls).toBe(1);

      // /new clears consentedTargets -> Turn 4 prompts again -> user answers n -> aborts
      stdin.write("/new\n");
      await waitTick();
      stdin.write("hello anthropic after new\n");
      await waitTick();
      expect(anthropicCalls).toBe(1);
      stdin.write("n\n");
      stdin.end();

      const code = await cliPromise;
      expect(code).toBe(1);
      expect(anthropicCalls).toBe(1);
      expect(err.text()).toContain("Off-machine inference aborted: consent not granted.");
    } finally {
      await daemon.stop();
    }
  });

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
});
