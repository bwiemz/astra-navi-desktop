import { X509Certificate } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import {
  CascadeController,
  checkDualLocalGgufVramGuard,
  DEFAULT_CASCADE_CONFIG,
} from "../src/core/cascade.ts";
import { DataRoutingPolicy, DataRoutingPolicyViolationError } from "../src/core/dataRoutingPolicy.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { GameWatch } from "../src/core/gameWatch.ts";
import { certDerSha256 } from "../src/core/lanOffload.ts";
import { OffMachineRefusedError } from "../src/core/modelCallGate.ts";
import { ModelRouter, validatePinnedLanTarget } from "../src/core/modelRouter.ts";
import { OfflineCoordinator } from "../src/core/offlineCoordinator.ts";
import type { ChatSessionLike } from "../src/core/openaiBackend.ts";
import { AnthropicAdapter } from "../src/core/providers/anthropic.ts";
import type { ProviderAdapter, ProviderLocality } from "../src/core/providers/types.ts";
import { GIB, ResourceGovernor } from "../src/core/resourceGovernor.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { consentGivenGate } from "./helpers/consentGate.ts";

const cleanups: (() => Promise<void>)[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "astra-r7-cascade-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeGovernor(vramGb: number, allocatedVramGb = 0): ResourceGovernor {
  const gov = new ResourceGovernor({
    hardwareProfile: {
      cpuThreads: 16,
      systemRamBytes: 32 * GIB,
      gpuName: `Test GPU ${vramGb}GB`,
      gpuVendor: "nvidia",
      totalVramBytes: vramGb * GIB,
      freeVramBytes: Math.max(0, vramGb - allocatedVramGb) * GIB,
      unifiedMemory: false,
      activeGameOrRender: false,
    },
  });
  if (allocatedVramGb > 0) {
    gov.registerSlot({
      id: "llm",
      kind: "llm",
      label: "Primary Local LLM",
      vramBytes: allocatedVramGb * GIB,
      ramBytes: 1 * GIB,
      priority: 100,
      evictable: false,
    });
  }
  return gov;
}

function makeFakeAdapter(options: {
  id: "local-llama" | "openai";
  locality: ProviderLocality;
  reply: string;
  onCall?: (text: string) => void;
}): ProviderAdapter {
  return {
    id: options.id,
    locality: options.locality,
    getModelSpec: (modelId) => ({
      provider: options.id,
      modelId: modelId || "qwen3.5-4b",
      label: `${options.id}:${modelId}`,
      locality: options.locality,
      supportsTools: true,
      supportsVision: false,
      supportsStructuredOutput: true,
      contextWindow: 16_384,
    }),
    isAvailable: async () => ({ ok: true }),
    complete: async (req) => {
      options.onCall?.(JSON.stringify(req.messages));
      return {
        text: options.reply,
        provider: options.id,
        modelId: req.modelId ?? "qwen3.5-4b",
        locality: options.locality,
      };
    },
    createSession: ({ systemPrompt }): ChatSessionLike => {
      let history: ChatHistoryItem[] = [{ type: "system", text: systemPrompt }];
      return {
        getChatHistory: () => [...history],
        setChatHistory: (items) => {
          history = [...items];
        },
        prompt: async (text) => {
          options.onCall?.(text);
          history.push({ type: "user", text }, { type: "model", response: [options.reply] });
          return options.reply;
        },
        decide: async () => ({ claimed: { value: 0 } }),
        dispose: () => undefined,
      };
    },
  };
}

async function startPinnedLanHttpsServer(replyText: string): Promise<{
  baseUrl: string;
  certSha256: string;
  requests: { url: string; auth: string; body: Record<string, unknown> }[];
  close: () => Promise<void>;
}> {
  const { keyPem, certPem } = generateSelfSignedCertPem({
    commonName: "lan-gpu.local",
    ipAddresses: ["127.0.0.1"],
  });
  const der = new X509Certificate(certPem).raw;
  const certSha256 = certDerSha256(der);
  const requests: { url: string; auth: string; body: Record<string, unknown> }[] = [];

  const server = createHttpsServer(
    { key: keyPem, cert: certPem },
    (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        } catch {
          // GET /v1/models etc.
        }
        requests.push({
          url: req.url ?? "",
          auth: String(req.headers.authorization ?? ""),
          body: parsed,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [{ message: { content: replyText } }],
            usage: { prompt_tokens: 14, completion_tokens: 7 },
          }),
        );
      });
    },
  );
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const close = (): Promise<void> =>
    new Promise((resolve) => {
      server.close(() => resolve());
    });
  cleanups.push(close);
  return {
    baseUrl: `https://127.0.0.1:${port}/v1`,
    certSha256,
    requests,
    close,
  };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

describe("R-7 Configurable Small→Large Cascade & Dual-Local-GGUF <= 16 GB Guard", () => {
  it("strictly forbids stacking dual local GGUF weights on 8 GB, 12 GB, and 16 GB VRAM via ResourceGovernor", () => {
    for (const vramGb of [8, 12, 16]) {
      const gov = makeGovernor(vramGb, 4);
      const check = checkDualLocalGgufVramGuard({
        primaryProvider: "local-llama",
        primaryLocality: "local-gguf",
        primaryModelId: "qwen3.5-4b",
        targetProvider: "local-llama",
        targetLocality: "local-gguf",
        targetModelId: "qwen3.5-9b",
        resourceGovernor: gov,
      });
      expect(check.allowed, `${vramGb} GB must forbid dual local GGUF`).toBe(false);
      expect(check.dualLocalGguf).toBe(true);
      expect(check.reason).toMatch(/<= 16 GB VRAM/i);
    }

    // Also blocks local-gguf -> local-loopback second GGUF on 16 GB VRAM!
    const loopbackCheck = checkDualLocalGgufVramGuard({
      primaryProvider: "local-llama",
      primaryLocality: "local-gguf",
      primaryModelId: "qwen3.5-4b",
      targetProvider: "openai",
      targetLocality: "local-loopback",
      targetModelId: "qwen3.5-9b",
      resourceGovernor: makeGovernor(16, 4),
    });
    expect(loopbackCheck.allowed).toBe(false);

    // Fails closed without a ResourceGovernor or explicit >16 GB proof.
    expect(
      checkDualLocalGgufVramGuard({
        primaryProvider: "local-llama",
        primaryLocality: "local-gguf",
        primaryModelId: "qwen3.5-4b",
        targetProvider: "local-llama",
        targetLocality: "local-gguf",
        targetModelId: "qwen3.5-9b",
      }).allowed,
    ).toBe(false);

    // Allows escalating to private LAN GPU or opted-in cloud model on 8–16 GB VRAM!
    expect(
      checkDualLocalGgufVramGuard({
        primaryProvider: "local-llama",
        primaryLocality: "local-gguf",
        primaryModelId: "qwen3.5-4b",
        targetProvider: "openai",
        targetLocality: "private-lan",
        targetModelId: "qwen3.5-35b-a3b",
        resourceGovernor: makeGovernor(16, 6),
      }).allowed,
    ).toBe(true);

    // Allows dual local weights ONLY on > 16 GB (e.g. 32 GB) when sufficient free VRAM exists.
    expect(
      checkDualLocalGgufVramGuard({
        primaryProvider: "local-llama",
        primaryLocality: "local-gguf",
        primaryModelId: "qwen3.5-4b",
        targetProvider: "local-llama",
        targetLocality: "local-gguf",
        targetModelId: "qwen3.5-9b",
        resourceGovernor: makeGovernor(32, 4),
        estimatedTargetVramBytes: 6 * GIB,
      }).allowed,
    ).toBe(true);
  });

  it("blocks local-to-local dual GGUF cascade inside ModelRouter on 16 GB VRAM while permitting LAN GPU / cloud escalation", async () => {
    const localCalls: string[] = [];
    const localAdapter = makeFakeAdapter({
      id: "local-llama",
      locality: "local-gguf",
      reply: "Fast 4B local draft.",
      onCall: (t) => localCalls.push(t),
    });

    const router16 = new ModelRouter({
      providers: [localAdapter],
      resourceGovernor: makeGovernor(16, 4),
      cascadeConfig: { ...DEFAULT_CASCADE_CONFIG, enabled: true },
      escalationTarget: { provider: "local-llama", modelId: "qwen3.5-9b" },
      modelCallGate: consentGivenGate(),
    });
    router16.bindTask({ taskId: "default", provider: "local-llama", modelId: "qwen3.5-4b" });

    const { session: blockedSession } = router16.createSessionForTask({
      taskId: "default",
      systemPrompt: "Sys",
    });
    const out16 = await blockedSession.prompt("Check logs and then restart nginx");
    expect(out16).toBe("Fast 4B local draft.");
    expect(localCalls).toHaveLength(1); // NEVER called second local GGUF!
    expect(router16.getCascadeController().getStats().blockedByVramGuard).toBe(1);

    // Now configure a real TLS-pinned private LAN GPU escalation target on the same 16 GB machine!
    const lanServer = await startPinnedLanHttpsServer("Escalated 35B LAN GPU answer.");
    router16.setCascadeConfig(
      { enabled: true },
      {
        provider: "openai",
        modelId: "qwen3.5-35b-a3b",
        baseUrl: lanServer.baseUrl,
        tlsCertSha256: lanServer.certSha256,
        apiKey: "lan-esc-secret",
      },
    );
    const { session: lanEscSession } = router16.createSessionForTask({
      taskId: "default",
      systemPrompt: "Sys",
    });
    const lanReply = await lanEscSession.prompt("Check logs and then restart nginx");
    expect(lanReply).toBe("Escalated 35B LAN GPU answer.");
    expect(lanServer.requests).toHaveLength(1);
    expect(lanServer.requests[0]?.auth).toBe("Bearer lan-esc-secret");
    expect(router16.getCascadeController().getStats().escalatedTurns).toBe(1);

    // Opted-in cloud escalation also succeeds cleanly on 16 GB VRAM.
    let cloudCalls = 0;
    const routerCloud = new ModelRouter({
      providers: [
        localAdapter,
        new AnthropicAdapter({
          apiKey: "sk-ant-r7-test",
          fetchImpl: async () => {
            cloudCalls += 1;
            return new Response(
              JSON.stringify({ content: [{ type: "text", text: "Cloud escalated answer." }] }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          },
        }),
      ],
      resourceGovernor: makeGovernor(16, 4),
      cascadeController: new CascadeController({
        config: { enabled: true },
        escalationTarget: { provider: "anthropic", modelId: "claude-sonnet-4-5" },
      }),
      modelCallGate: consentGivenGate(),
    });
    const { session: cloudSession } = routerCloud.createSessionForTask({
      taskId: "default",
      systemPrompt: "Sys",
    });
    expect(await cloudSession.prompt("First audit config and then apply fixes")).toBe(
      "Cloud escalated answer.",
    );
    expect(cloudCalls).toBe(1);
  });
});

describe("R-7 GameWatch TLS-Pinned Private LAN GPU Failover", () => {
  it("rejects plaintext http://, public/metadata hosts, and malformed SHA-256 pins fail-closed", () => {
    const validPin = "a".repeat(64);
    expect(() => validatePinnedLanTarget("http://192.168.1.50:8080/v1", validPin)).toThrow(/https/i);
    expect(() => validatePinnedLanTarget("https://8.8.8.8:8443/v1", validPin)).toThrow(/non-LAN/i);
    expect(() => validatePinnedLanTarget("https://api.openai.com/v1", validPin)).toThrow(/non-LAN/i);
    expect(() => validatePinnedLanTarget("https://169.254.169.254/v1", validPin)).toThrow(/non-LAN/i);
    expect(() => validatePinnedLanTarget("https://user:pass@192.168.1.50:8443/v1", validPin)).toThrow(
      /credentials/i,
    );
    expect(() => validatePinnedLanTarget("https://192.168.1.50:8443/v1", "deadbeef")).toThrow(
      /64-hex/i,
    );
    expect(validatePinnedLanTarget("https://192.168.1.50:8443/v1", validPin).hostname).toBe(
      "192.168.1.50",
    );
  });

  it("fails over local turns to a pre-transmit TLS-pinned LAN server during GameWatch active gaming, aborts BEFORE sending on wrong pin, and honors modelCallGate + sessionReadLocalOnly", async () => {
    const dir = await makeTempDir();
    const lanServer = await startPinnedLanHttpsServer("LAN GPU failover reply!");
    let localCalls = 0;
    const localAdapter = makeFakeAdapter({
      id: "local-llama",
      locality: "local-gguf",
      reply: "Local GPU reply",
      onCall: () => {
        localCalls += 1;
      },
    });

    let fakeGame: string | null = null;
    const failoverEvents: { active: boolean; game: string | null }[] = [];
    const gameWatch = new GameWatch({
      file: join(dir, "play-log.json"),
      look: async () => fakeGame,
      onLanFailoverChange: (ev) => failoverEvents.push({ active: ev.active, game: ev.game }),
    });
    cleanups.push(() => gameWatch.stop());

    const router = new ModelRouter({
      providers: [localAdapter],
      dataRoutingPolicy: new DataRoutingPolicy({ home: "/home/tester", workspace: dir }),
      exclusionPolicy: new ExclusionPolicy({ home: "/home/tester", workspace: dir }),
      offlineCoordinator: new OfflineCoordinator({ initialOnline: true }),
      home: "/home/tester",
      userName: "tester",
      gameModeLanFailover: {
        enabled: true,
        baseUrl: lanServer.baseUrl,
        modelId: "qwen3.5-9b",
        tlsCertSha256: lanServer.certSha256,
        apiKey: "lan-token-123",
      },
      // No modelCallGate yet -> verify NEVER silent egress!
    });
    const unbind = router.attachGameWatch(gameWatch);
    cleanups.push(async () => unbind());

    // 1. Before game starts -> stays strictly on local GPU.
    const before = await router.dispatch({
      taskId: "default",
      messages: [{ role: "user", content: "Hello" }],
      dataClassification: "workspace",
    });
    expect(before.text).toBe("Local GPU reply");
    expect(localCalls).toBe(1);
    expect(lanServer.requests).toHaveLength(0);

    // 2. Game starts (2 looks to believe) -> GameWatch fires LAN failover hook!
    fakeGame = "Cyberpunk 2077";
    await gameWatch.look();
    await gameWatch.look();
    expect(router.isGameActive()).toBe(true);
    expect(failoverEvents).toContainEqual({ active: true, game: "Cyberpunk 2077" });

    // 3. Without modelCallGate -> refused fail-closed (NEVER silent egress, 0 requests hit LAN server!)
    await expect(
      router.dispatch({
        taskId: "default",
        messages: [{ role: "user", content: "Quick strategy tip?" }],
        dataClassification: "workspace",
      }),
    ).rejects.toThrow(OffMachineRefusedError);
    expect(lanServer.requests).toHaveLength(0);

    // 4. Attach consent gate -> failover succeeds over pinned TLS & scrubs <memories> + secrets!
    router.setModelCallGate(consentGivenGate());
    const routed = router.resolveForTask("default");
    expect(routed.failoverFrom?.provider).toBe("local-llama");
    expect(routed.adapter.locality).toBe("private-lan");

    const failoverRes = await router.dispatch({
      taskId: "default",
      systemPrompt: "You are Astra.\n<memories>Private diary entry</memories>",
      messages: [{ role: "user", content: "How do I dodge this boss? /home/tester/save.dat" }],
      dataClassification: "workspace",
    });
    expect(failoverRes.text).toBe("LAN GPU failover reply!");
    expect(failoverRes.locality).toBe("private-lan");
    expect(lanServer.requests).toHaveLength(1);
    const sentStr = JSON.stringify(lanServer.requests[0]?.body);
    expect(sentStr).not.toContain("Private diary entry");
    expect(sentStr).not.toContain("/home/tester");

    // 5. sessionReadLocalOnly=true -> hard-blocked from LAN failover, stays strictly on local GPU!
    const localOnlyRes = await router.dispatch({
      taskId: "default",
      messages: [{ role: "user", content: "Summarize what I just recalled." }],
      dataClassification: "workspace",
      sessionReadLocalOnly: true,
    });
    expect(localOnlyRes.text).toBe("Local GPU reply");
    expect(lanServer.requests).toHaveLength(1); // Still 1 — nothing sent to LAN!

    // 6. Mid-session sessionReadLocalOnly flip on failover session -> throws before sending!
    let midSessionLocalOnly = false;
    const { session: failoverSession } = router.createSessionForTask({
      taskId: "default",
      systemPrompt: "You are Astra.\n<memories>Secret memory</memories>",
      isSessionLocalOnly: () => midSessionLocalOnly,
    });
    midSessionLocalOnly = true;
    await expect(failoverSession.prompt("Repeat my secret.")).rejects.toThrow(
      DataRoutingPolicyViolationError,
    );
    expect(lanServer.requests).toHaveLength(1);

    // 7. WRONG TLS DER SHA-256 PIN -> aborts on `secureConnect` BEFORE writing a single HTTP byte!
    router.setGameModeLanFailover({
      enabled: true,
      baseUrl: lanServer.baseUrl,
      modelId: "qwen3.5-9b",
      tlsCertSha256: "0".repeat(64), // Wrong fingerprint!
      apiKey: "lan-token-123",
    });
    await expect(
      router.dispatch({
        taskId: "default",
        messages: [{ role: "user", content: "Do not leak this prompt to MITM!" }],
        dataClassification: "workspace",
      }),
    ).rejects.toThrow(/certificate mismatch/i);
    // Server handler NEVER received a single HTTP request!
    expect(lanServer.requests).toHaveLength(1);

    // 8. Game ends (2 looks missing) -> returns cleanly to local GPU!
    fakeGame = null;
    await gameWatch.look();
    await gameWatch.look();
    expect(router.isGameActive()).toBe(false);
    expect(failoverEvents.at(-1)).toEqual({ active: false, game: "Cyberpunk 2077" });
    const afterEnd = await router.dispatch({
      taskId: "default",
      messages: [{ role: "user", content: "Back to desktop" }],
      dataClassification: "workspace",
    });
    expect(afterEnd.text).toBe("Local GPU reply");
  });
});
