import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assessHardwareFit } from "../src/core/hardwareFit.ts";
import {
  assertStrictLoopback127Url,
  buildExplicitLocalServerBindPatch,
  discoverLocalInferenceServers,
  MAX_LOCAL_DISCOVERY_TIMEOUT_MS,
  type LocalServerProbeTarget,
} from "../src/core/localServerDiscovery.ts";
import {
  resolveSafeArtifactPath,
  TwoStageOnboardingManager,
  type OnboardingModelArtifact,
} from "../src/core/twoStageOnboarding.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];
const openServers: Server[] = [];

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop();
    if (srv) {
      await new Promise<void>((done) => srv.close(() => done()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix = "astra-v61-onboard-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function listenLoopbackHttp(
  handler: RequestListener,
): Promise<{ port: number; server: Server }> {
  const server = createServer(handler);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  openServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Could not bind loopback server");
  return { port: addr.port, server };
}

describe("Phase v6.1 Track 2: Loopback Auto-Discovery, Hardware-Fit Badge & Two-Stage <90s Warmup", () => {
  it("discovers Ollama, LM Studio, and llama-server strictly on 127.0.0.1 (<15s), rejects non-loopback hosts, and requires explicit click to bind", async () => {
    // 1. Real ephemeral loopback HTTP servers on 127.0.0.1
    const ollamaSrv = await listenLoopbackHttp((req, res) => {
      expect(req.method).toBe("GET");
      if (req.url === "/api/tags") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            models: [{ name: "qwen3.5:9b" }, { name: "gemma4:12b" }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const lmStudioSrv = await listenLoopbackHttp((req, res) => {
      expect(req.method).toBe("GET");
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "lmstudio-community/Qwen3.5-4B-GGUF" }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const llamaSrv = await listenLoopbackHttp((req, res) => {
      expect(req.method).toBe("GET");
      if (req.url === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (req.url === "/v1/models") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: [{ id: "Qwen3.8-27B-UD-Q4_K_M.gguf" }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const targets: LocalServerProbeTarget[] = [
      {
        id: "ollama",
        label: "Ollama (local)",
        host: "127.0.0.1",
        port: ollamaSrv.port,
        baseUrl: `http://127.0.0.1:${ollamaSrv.port}/v1`,
        modelsPath: "/api/tags",
      },
      {
        id: "lm-studio",
        label: "LM Studio (local)",
        host: "127.0.0.1",
        port: lmStudioSrv.port,
        baseUrl: `http://127.0.0.1:${lmStudioSrv.port}/v1`,
        modelsPath: "/v1/models",
      },
      {
        id: "llama-server",
        label: "llama-server (local)",
        host: "127.0.0.1",
        port: llamaSrv.port,
        baseUrl: `http://127.0.0.1:${llamaSrv.port}/v1`,
        modelsPath: "/v1/models",
        healthPath: "/health",
      },
    ];

    const started = Date.now();
    const res = await discoverLocalInferenceServers({ targets, timeoutMs: 1_200 });
    const wallMs = Date.now() - started;

    expect(wallMs).toBeLessThan(15_000);
    expect(res.loopbackOnly).toBe(true);
    expect(res.autoBound).toBe(false);
    expect(res.timeoutMs).toBeLessThanOrEqual(MAX_LOCAL_DISCOVERY_TIMEOUT_MS);
    expect(res.reachableCount).toBe(3);

    const byId = new Map(res.servers.map((s) => [s.id, s]));
    expect(byId.get("ollama")?.models).toEqual(["qwen3.5:9b", "gemma4:12b"]);
    expect(byId.get("ollama")?.recommendedModel).toBe("qwen3.5:9b");
    expect(byId.get("ollama")?.requiresExplicitBind).toBe(true);
    expect(byId.get("lm-studio")?.models).toEqual(["lmstudio-community/Qwen3.5-4B-GGUF"]);
    expect(byId.get("llama-server")?.healthStatus).toBe("ok");
    expect(byId.get("llama-server")?.models).toEqual(["Qwen3.8-27B-UD-Q4_K_M.gguf"]);

    // 2. Reject ALL non-127.0.0.1 hosts fail-closed
    for (const badUrl of [
      "http://192.168.1.50:11434/v1",
      "http://10.0.0.5:1234/v1",
      "http://example.com:8080/v1",
      "http://localhost:11434/v1",
      "http://0.0.0.0:11434/v1",
      "http://[::1]:11434/v1",
      "https://127.0.0.1:11434/v1",
      "http://user:pass@127.0.0.1:11434/v1",
    ]) {
      expect(() => assertStrictLoopback127Url(badUrl), badUrl).toThrow();
    }
    await expect(
      discoverLocalInferenceServers({
        targets: [
          {
            id: "ollama",
            label: "LAN Ollama",
            host: "192.168.1.50" as "127.0.0.1",
            port: 11434,
            baseUrl: "http://192.168.1.50:11434/v1",
            modelsPath: "/api/tags",
          },
        ],
      }),
    ).rejects.toThrow(/127\.0\.0\.1/);

    // 3. Explicit user click gate for binding
    expect(() =>
      buildExplicitLocalServerBindPatch({
        serverKind: "ollama",
        baseUrl: `http://127.0.0.1:${ollamaSrv.port}/v1`,
        model: "qwen3.5:9b",
        explicitUserClick: false,
      }),
    ).toThrow(/explicit user click/i);

    const bindPatch = buildExplicitLocalServerBindPatch({
      serverKind: "ollama",
      baseUrl: `http://127.0.0.1:${ollamaSrv.port}/v1`,
      model: "qwen3.5:9b",
      explicitUserClick: true,
    });
    expect(bindPatch.inference).toEqual({
      provider: "openai-compatible",
      preset: "ollama",
      baseUrl: `http://127.0.0.1:${ollamaSrv.port}/v1`,
      model: "qwen3.5:9b",
    });
  }, testLimit(30_000));

  it("runs Two-Stage Instant-Warmup against a real HTTP Range server with .part resume, Xet headers, SHA-256 verification, turn-boundary hot-swap, and tampered rejection", async () => {
    const modelsDir = await makeTempDir("astra-v61-two-stage-");

    const stage1Bytes = Buffer.alloc(64 * 1024, 0x31);
    const stage2Bytes = Buffer.alloc(192 * 1024, 0x32);
    // Distinguish first half vs second half of Stage 2 so Range resumption proves exact byte splicing!
    stage2Bytes.fill(0x5a, 64 * 1024);

    const tamperedBytes = Buffer.from(stage2Bytes);
    tamperedBytes[tamperedBytes.length - 1] = 0xee;

    const observedHeaders: Array<{ url: string; range?: string; xet?: string }> = [];
    const makeDeferred = (): { promise: Promise<void>; resolve: () => void } => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    const { promise: waitStage2Started, resolve: notifyStage2Started } = makeDeferred();
    const { promise: waitReleaseStage2, resolve: releaseStage2Body } = makeDeferred();

    const rangeServer = await listenLoopbackHttp((req, res) => {
      const urlPath = req.url ?? "/";
      observedHeaders.push({
        url: urlPath,
        range: req.headers["range"],
        xet: typeof req.headers["x-xet-chunk-cache"] === "string"
          ? req.headers["x-xet-chunk-cache"]
          : undefined,
      });

      const serveRange = (payload: Buffer, xetHash: string): void => {
        const rangeHeader = req.headers["range"];
        if (typeof rangeHeader === "string") {
          const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader.trim());
          if (m?.[1]) {
            const start = Number(m[1]);
            const end = m[2] ? Math.min(payload.length - 1, Number(m[2])) : payload.length - 1;
            if (start >= payload.length || start > end) {
              res.writeHead(416, { "Content-Range": `bytes */${payload.length}` });
              res.end();
              return;
            }
            const slice = payload.subarray(start, end + 1);
            res.writeHead(206, {
              "Content-Type": "application/octet-stream",
              "Content-Length": String(slice.length),
              "Content-Range": `bytes ${start}-${end}/${payload.length}`,
              "Accept-Ranges": "bytes",
              "X-Xet-Hash": xetHash,
              "X-Xet-Chunk-Cache": "HIT",
            });
            res.end(slice);
            return;
          }
        }
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(payload.length),
          "Accept-Ranges": "bytes",
          "X-Xet-Hash": xetHash,
          "X-Xet-Chunk-Cache": "MISS",
        });
        res.end(payload);
      };

      if (urlPath === "/stage1.gguf") {
        serveRange(stage1Bytes, "xet-hash-stage1");
        return;
      }
      if (urlPath === "/stage2.gguf") {
        notifyStage2Started();
        void waitReleaseStage2.then(() => serveRange(stage2Bytes, "xet-hash-stage2-cas"));
        return;
      }
      if (urlPath === "/stage2-tampered.gguf") {
        serveRange(tamperedBytes, "xet-hash-tampered");
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const origin = `http://127.0.0.1:${rangeServer.port}`;
    const stage1Artifact: OnboardingModelArtifact = {
      id: "qwen3.5-0.8b-vl",
      label: "Instant Warmup (Qwen3.5 0.8B)",
      fileName: "Qwen3.5-0.8B-Q4_K_M.gguf",
      url: `${origin}/stage1.gguf`,
      sizeBytes: stage1Bytes.byteLength,
      sha256: sha256Hex(stage1Bytes),
    };
    const stage2Artifact: OnboardingModelArtifact = {
      id: "standard",
      label: "Standard (Qwen3.5 9B)",
      fileName: "Qwen3.5-9B-Q4_K_M.gguf",
      url: `${origin}/stage2.gguf`,
      sizeBytes: stage2Bytes.byteLength,
      sha256: sha256Hex(stage2Bytes),
    };

    // Pre-seed partial Stage 2 `.part` file (first 64 KiB) to verify HTTP Range resumption!
    const stage2PartPath = join(modelsDir, `${stage2Artifact.fileName}.part`);
    await writeFile(stage2PartPath, stage2Bytes.subarray(0, 64 * 1024));

    const activations: Array<{ stage: number | string; id: string; isHotSwap: boolean; waitedForTurnId: string | null }> = [];
    const manager = new TwoStageOnboardingManager({
      modelsDir,
      allowedOrigins: [origin],
      enableXetCasHeaders: true,
      onActivateModel: (model, ctx) => {
        activations.push({
          stage: model.stage,
          id: model.id,
          isHotSwap: ctx.isHotSwap,
          waitedForTurnId: ctx.waitedForTurnId,
        });
      },
    });

    const pipelinePromise = manager.start({ stage1Artifact, stage2Artifact });

    // Wait until Stage 1 is live & Stage 2 Range request has started
    await waitStage2Started;
    const midSnap = manager.getSnapshot();
    expect(midSnap.stage1?.phase).toBe("ready");
    expect(midSnap.activeModel?.stage).toBe(1);
    expect(midSnap.hotSwapState).toBe("stage1-active");

    // Start an active conversation turn BEFORE Stage 2 finishes!
    manager.beginTurn("turn-active-1");
    expect(manager.getSnapshot().activeTurnId).toBe("turn-active-1");

    // Release Stage 2 download so it finishes while `turn-active-1` is still in flight
    releaseStage2Body();
    const afterStage2Snap = await pipelinePromise;

    // Must NOT drop or interrupt `turn-active-1` — hot-swap MUST queue for turn boundary!
    expect(afterStage2Snap.state).toBe("queued-hotswap");
    expect(afterStage2Snap.hotSwapState).toBe("queued-for-turn-boundary");
    expect(afterStage2Snap.activeModel?.stage).toBe(1);
    expect(afterStage2Snap.stage2?.phase).toBe("ready");
    expect(afterStage2Snap.stage2?.resumedFromBytes).toBe(64 * 1024);
    expect(afterStage2Snap.stage2?.xetCas?.requestedChunkCache).toBe(true);
    expect(afterStage2Snap.stage2?.xetCas?.xetHash).toBe("xet-hash-stage2-cas");
    expect(afterStage2Snap.stage2?.xetCas?.chunkCacheStatus).toBe("HIT");

    // Confirm real HTTP Range & Xet headers were transmitted to the server
    const stage2Req = observedHeaders.find((h) => h.url === "/stage2.gguf");
    expect(stage2Req?.range).toBe(`bytes=${64 * 1024}-`);
    expect(stage2Req?.xet).toBe("enabled");

    // Now finish the active turn -> clean turn-boundary hot-swap executes immediately!
    const swapRecord = await manager.endTurn("turn-active-1");
    expect(swapRecord).not.toBeNull();
    expect(swapRecord?.fromModelId).toBe("qwen3.5-0.8b-vl");
    expect(swapRecord?.toModelId).toBe("standard");
    expect(swapRecord?.waitedForTurnId).toBe("turn-active-1");
    expect(swapRecord?.preservedConversationTurns).toBe(1);

    const finalSnap = manager.getSnapshot();
    expect(finalSnap.state).toBe("complete");
    expect(finalSnap.hotSwapState).toBe("swapped");
    expect(finalSnap.activeModel?.stage).toBe(2);
    expect(finalSnap.conversationTurnCount).toBe(1);
    expect(activations).toEqual([
      { stage: 1, id: "qwen3.5-0.8b-vl", isHotSwap: false, waitedForTurnId: null },
      { stage: 2, id: "standard", isHotSwap: true, waitedForTurnId: "turn-active-1" },
    ]);

    // Verify full reassembled file bytes on disk match exact SHA-256
    const diskStage2 = await readFile(join(modelsDir, stage2Artifact.fileName));
    expect(diskStage2.equals(stage2Bytes)).toBe(true);
    expect(existsSync(stage2PartPath)).toBe(false);

    // Tampered Stage 2 bytes MUST fail closed via pinnedDigest.ts and remove corrupt .part!
    const tamperedDir = await makeTempDir("astra-v61-tampered-");
    const tamperedMgr = new TwoStageOnboardingManager({
      modelsDir: tamperedDir,
      allowedOrigins: [origin],
    });
    const tamperedSnap = await tamperedMgr.start({
      stage1Artifact,
      stage2Artifact: {
        ...stage2Artifact,
        url: `${origin}/stage2-tampered.gguf`,
      },
    });
    expect(tamperedSnap.state).toBe("error");
    expect(tamperedSnap.stage2?.phase).toBe("error");
    expect(tamperedSnap.error).toMatch(/SHA-256|does not match/i);
    expect(existsSync(join(tamperedDir, stage2Artifact.fileName))).toBe(false);
    expect(existsSync(join(tamperedDir, `${stage2Artifact.fileName}.part`))).toBe(false);
  }, testLimit(30_000));

  it("computes clear Visual Hardware-Fit Badge tiers and <90s Stage 1 ETA at 100 Mbps", () => {
    const GIB = 1024 ** 3;

    const fitsVram = assessHardwareFit({
      totalVramBytes: 16 * GIB,
      freeVramBytes: 15 * GIB,
      systemRamBytes: 32 * GIB,
      gpuName: "RTX 5070 Ti 16GB",
      modelTier: "standard",
    });
    expect(fitsVram.tier).toBe("fits-vram");
    expect(fitsVram.badgeLabel).toBe("Fits 100% in VRAM");
    expect(fitsVram.estimatedGpuLayerPercent).toBe(100);
    expect(fitsVram.estimatedStage1SecondsAt100Mbps).toBeLessThan(90);

    const partialOffload = assessHardwareFit({
      totalVramBytes: 6 * GIB,
      freeVramBytes: 5 * GIB,
      systemRamBytes: 24 * GIB,
      gpuName: "RTX 3060 Laptop 6GB",
      modelTier: "standard",
    });
    expect(partialOffload.tier).toBe("partial-ram-offload");
    expect(partialOffload.badgeLabel).toBe("Partial RAM offload");
    expect(partialOffload.estimatedGpuLayerPercent).toBeGreaterThan(0);
    expect(partialOffload.estimatedGpuLayerPercent).toBeLessThan(100);

    const useLocalServer = assessHardwareFit({
      totalVramBytes: 0,
      freeVramBytes: 0,
      systemRamBytes: 8 * GIB,
      gpuName: null,
      modelTier: "standard",
    });
    expect(useLocalServer.tier).toBe("use-local-server");
    expect(useLocalServer.badgeLabel).toBe("Use local server");
    expect(useLocalServer.estimatedGpuLayerPercent).toBe(0);
  });

  it("rejects path traversal and unsafe artifact.fileName values before creating directories or writing outside modelsDir", async () => {
    const parentDir = await makeTempDir("astra-v61-traversal-");
    const modelsDir = join(parentDir, "models");
    const payload = Buffer.from("SAFE_TEST_BYTES", "utf8");
    const validSha = sha256Hex(payload);

    const srv = await listenLoopbackHttp((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/octet-stream" });
      res.end(payload);
    });
    const origin = `http://127.0.0.1:${srv.port}`;

    const badNames = [
      "../escaped.gguf",
      "..\\escaped.gguf",
      "/etc/passwd",
      "sub/nested.gguf",
      "bad\0name.gguf",
      "..",
      ".",
      "",
      "C:evil.gguf",
      " leading-space.gguf",
    ];
    for (const bad of badNames) {
      expect(() => resolveSafeArtifactPath(modelsDir, bad), bad).toThrow(/unsafe|non-string/i);
    }

    const manager = new TwoStageOnboardingManager({
      modelsDir,
      allowedOrigins: [origin],
    });
    const safeArtifact: OnboardingModelArtifact = {
      id: "safe",
      label: "Safe",
      fileName: "safe.gguf",
      url: `${origin}/model.gguf`,
      sizeBytes: payload.length,
      sha256: validSha,
    };

    expect(() =>
      manager.start({
        stage1Artifact: { ...safeArtifact, fileName: "../escaped-stage1.gguf" },
        stage2Artifact: safeArtifact,
      }),
    ).toThrow(/unsafe/i);

    expect(() =>
      manager.start({
        stage1Artifact: safeArtifact,
        stage2Artifact: { ...safeArtifact, fileName: "../escaped-stage2.gguf" },
      }),
    ).toThrow(/unsafe/i);

    expect(existsSync(join(parentDir, "escaped-stage1.gguf"))).toBe(false);
    expect(existsSync(join(parentDir, "escaped-stage2.gguf"))).toBe(false);
    expect(existsSync(modelsDir)).toBe(false);
  });
});
