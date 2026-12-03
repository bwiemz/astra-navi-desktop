import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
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
      expect(daemon.getEngine()!.getModelRouter()!.getDirectBinding("default")).toBeUndefined();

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
      expect(daemon.getEngine()!.getModelRouter()!.getDirectBinding("default")).toBeUndefined();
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

      const beforeBinding = daemon.getEngine()!.getModelRouter()!.getDirectBinding("default");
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
      const afterBinding = daemon.getEngine()!.getModelRouter()!.getDirectBinding("default");
      expect(afterBinding?.provider).toBe("openai");
      expect(afterBinding?.modelId).toBe("gpt-4.1");
    } finally {
      await daemon.stop();
    }
  });
});
