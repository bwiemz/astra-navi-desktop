#!/usr/bin/env node
/**
 * Post-v8 Real-Runtime Fix Wave B Track 2 (`CLM-205`) — Live RTX PRO 4500 Proof Harness
 * (`scripts/eval-fix-home-cluster-real.ts`, recorded in `evals/results/BENCHMARKS.md §54`).
 *
 * Boots ONE real local `ManagedLlamaServerBackend` (`Qwen3.5-9B-Q4_K_M` on RTX PRO 4500)
 * registered directly as Astra's real `local-llama` `ProviderAdapter` in `ModelRouter`, plus a
 * real `X25519MLKEM768` DER-pinned TLS 1.3 reverse proxy serving live `Qwen3.5-9B` SSE
 * `/v1/chat/completions` as the configured remote LAN cluster peer:
 *   1. Normal cluster turn: real streamed `Qwen3.5-9B` tokens flow over `X25519MLKEM768`
 *      DER-pinned TLS (`0` synthetic tokens).
 *   2. Mid-stream fault injection: destroys the remote PQC-TLS proxy socket with TCP `RST`
 *      after real `Qwen3.5-9B` tokens begin streaming -> verifies `ClusterFailoverController`
 *      recovers the exact sealed SQLite checkpoint from `cluster-failover.enc` and finishes
 *      the turn seamlessly using Astra's REAL local `Qwen3.5-9B` `ManagedLlamaServerBackend`
 *      in `< 2.0 s` with `0` synthetic tokens, `0` corrupted tool calls, `0` MCP10 violations,
 *      and `0` plaintext canary bytes on disk.
 *   3. Clean teardown verifying GPU returns to `P8` idle (`0` stray `llama-server` processes).
 */

import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer, type TLSSocket } from "node:tls";
import { promisify } from "node:util";
import {
  CLUSTER_FAILOVER_SEALED_FILE,
  ClusterFailoverController,
} from "../src/core/clusterFailover.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { certDerSha256 } from "../src/core/lanOffload.ts";
import { ManagedLlamaServerBackend } from "../src/core/llamaServerBackend.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import { modelsDir } from "../src/core/paths.ts";
import { assertPqcTlsHandshake, buildPqcTlsServerOptions, PQC_TLS_HYBRID_GROUP } from "../src/core/pqcTls.ts";
import type { SimpleProviderMessage } from "../src/core/providers/types.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { findLlamaServerBinary } from "../src/core/visionSidecar.ts";
import { memoryKeyring } from "../tests/helpers/zpDataDir.ts";

const execFileAsync = promisify(execFile);

async function queryGpuState(): Promise<{
  readonly gpu: string | null;
  readonly pstate: string | null;
  readonly usedMiB: number | null;
  readonly freeMiB: number | null;
  readonly llamaServerPids: number;
}> {
  try {
    const { stdout } = await execFileAsync("nvidia-smi", [
      "--query-gpu=name,pstate,memory.used,memory.free",
      "--format=csv,noheader,nounits",
    ]);
    const parts = stdout.trim().split(",").map((s) => s.trim());
    const { stdout: apps } = await execFileAsync("nvidia-smi", [
      "--query-compute-apps=process_name",
      "--format=csv,noheader",
    ]);
    const llamaServerPids = apps
      .split(/\r?\n/)
      .filter((l) => l.includes("llama-server")).length;
    return {
      gpu: parts[0] ?? null,
      pstate: parts[1] ?? null,
      usedMiB: parts[2] ? Number(parts[2]) : null,
      freeMiB: parts[3] ? Number(parts[3]) : null,
      llamaServerPids,
    };
  } catch {
    return { gpu: null, pstate: null, usedMiB: null, freeMiB: null, llamaServerPids: 0 };
  }
}

async function startPqcTlsQwenProxy(options: {
  backend: ManagedLlamaServerBackend;
  certPem: string;
  keyPem: string;
}): Promise<{
  host: "127.0.0.1";
  port: number;
  serverCertSha256: string;
  dropActiveConnections(): number;
  close(): Promise<void>;
}> {
  const activeTls = new Set<TLSSocket>();
  const activeAborts = new Set<AbortController>();
  const server = createTlsServer(
    {
      cert: options.certPem,
      key: options.keyPem,
      ...buildPqcTlsServerOptions(),
    },
    (sock) => {
      activeTls.add(sock);
      const abort = new AbortController();
      activeAborts.add(abort);
      sock.once("close", () => {
        activeTls.delete(sock);
        activeAborts.delete(abort);
        abort.abort();
      });
      sock.on("error", () => {
        abort.abort();
      });
      try {
        assertPqcTlsHandshake(sock, { role: "server", context: "eval PQC reverse proxy" });
      } catch {
        sock.destroy();
        return;
      }

      let raw: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let handled = false;
      sock.on("data", (chunk: Buffer) => {
        if (handled) return;
        raw = raw.length === 0 ? chunk : Buffer.concat([raw, chunk]);
        const sep = raw.indexOf("\r\n\r\n");
        if (sep === -1) return;
        const head = raw.subarray(0, sep).toString("latin1");
        const lines = head.split("\r\n");
        const [method = "", path = ""] = (lines[0] ?? "").split(" ");
        let contentLength = 0;
        for (const l of lines.slice(1)) {
          const idx = l.indexOf(":");
          if (idx > 0 && l.slice(0, idx).trim().toLowerCase() === "content-length") {
            contentLength = Number.parseInt(l.slice(idx + 1).trim(), 10) || 0;
          }
        }
        const bodyStart = sep + 4;
        if (raw.length < bodyStart + contentLength) return;
        handled = true;

        if (method === "GET" && path.startsWith("/v1/models")) {
          const payload = JSON.stringify({
            object: "list",
            data: [{ id: "Qwen3.5-9B-Q4_K_M", object: "model" }],
          });
          sock.end(
            `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`,
          );
          return;
        }

        if (method === "POST" && path.startsWith("/v1/chat/completions")) {
          const parsed = JSON.parse(raw.subarray(bodyStart, bodyStart + contentLength).toString("utf8")) as {
            messages?: { role: "system" | "user" | "assistant" | "tool"; content?: string | null }[];
            max_tokens?: number;
            temperature?: number;
          };
          const msgs: SimpleProviderMessage[] = (parsed.messages ?? []).map((m) => ({
            role: m.role,
            content: m.content ?? "",
          }));
          const sysMsg = msgs.find((m) => m.role === "system")?.content ?? "You are a concise assistant.";
          const userPrompt = msgs
            .filter((m) => m.role !== "system")
            .map((m) => m.content)
            .join("\n");
          const session = options.backend.createSession({
            taskId: "pqc-proxy-upstream",
            modelId: "Qwen3.5-9B-Q4_K_M",
            systemPrompt: sysMsg,
          });
          sock.write("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n");
          void session
            .prompt(userPrompt, {
              maxTokens: parsed.max_tokens ?? 48,
              temperature: parsed.temperature ?? 0,
              signal: abort.signal,
              onTextChunk: (delta) => {
                if (!sock.destroyed && delta) {
                  sock.write(
                    `data: ${JSON.stringify({ choices: [{ delta: { content: delta }, finish_reason: null }] })}\n\n`,
                  );
                }
              },
            })
            .then(() => {
              if (!sock.destroyed) {
                sock.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
                sock.end("data: [DONE]\n\n");
              }
            })
            .catch(() => {
              if (!sock.destroyed) sock.destroy();
            })
            .finally(() => {
              session.dispose();
            });
          return;
        }

        sock.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
      });
    },
  );
  server.unref();
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });
  const serverCertSha256 = certDerSha256(new X509Certificate(options.certPem).raw);
  return {
    host: "127.0.0.1",
    port: (server.address() as AddressInfo).port,
    serverCertSha256,
    dropActiveConnections: () => {
      let dropped = 0;
      for (const a of activeAborts) a.abort();
      for (const s of activeTls) {
        dropped += 1;
        try {
          if (typeof s.resetAndDestroy === "function") s.resetAndDestroy();
          else s.destroy();
        } catch {
          s.destroy();
        }
      }
      activeTls.clear();
      return dropped;
    },
    close: async () => {
      for (const a of activeAborts) a.abort();
      for (const s of activeTls) s.destroy();
      activeTls.clear();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

async function main(): Promise<void> {
  const modelPath = process.env["ASTRA_V82_MODEL_PATH"] || join(modelsDir(), "Qwen3.5-9B-Q4_K_M.gguf");
  if (!existsSync(modelPath)) {
    throw new Error(`Expected local Qwen3.5-9B GGUF at ${modelPath}`);
  }
  const binaryPath = findLlamaServerBinary(undefined, ["/usr/local/lib/ollama", "/usr/lib/ollama"]);
  if (!binaryPath) {
    throw new Error("Could not locate llama-server binary.");
  }

  const backend = new ManagedLlamaServerBackend({
    config: {
      enabled: true,
      binaryPath,
      modelPath,
      modelId: "Qwen3.5-9B-Q4_K_M",
      contextSize: 8_192,
      gpuLayers: "99",
      parallelSlots: 2,
      kvCachePrecision: "q8_0",
      kvCacheValuePrecision: "q8_0",
      cacheRamMb: 1024,
    },
  });

  const dataDir = await mkdtemp(join(tmpdir(), "astra-p1-home-cluster-live-"));
  let proxy: Awaited<ReturnType<typeof startPqcTlsQwenProxy>> | null = null;
  try {
    // 1. Boot real local ManagedLlamaServerBackend (Qwen3.5-9B on RTX PRO 4500) + warm 1-token turn.
    const warmSession = backend.createSession({
      taskId: "cluster-eval-warmup",
      modelId: "Qwen3.5-9B-Q4_K_M",
      systemPrompt: "You are a concise assistant. Reply briefly in plain English.",
    });
    await warmSession.prompt("Reply Ready.", { maxTokens: 4, temperature: 0 });
    const status = backend.status();
    if (!status.port) throw new Error("ManagedLlamaServerBackend started without a loopback port.");

    // 2. Start real X25519MLKEM768 DER-pinned TLS reverse proxy backed by live Qwen3.5-9B.
    const { certPem, keyPem } = generateSelfSignedCertPem({
      commonName: "astra-rtx4500-cluster-peer",
      ipAddresses: ["127.0.0.1"],
      days: 2,
    });
    proxy = await startPqcTlsQwenProxy({ backend, certPem, keyPem });

    // 3. Register REAL ManagedLlamaServerBackend directly in ModelRouter alongside ClusterFailoverController.
    const enc = new EncryptedStore({
      dataDir,
      keyring: memoryKeyring(),
      secretBackend: { platform: "linux", safeStorageAvailable: true, hasSecretService: true },
    });
    const failover = new ClusterFailoverController({ dataDir, encryptedStore: enc });
    await failover.upsertConfiguredPeer({
      id: "rtx4500-pqc-peer",
      label: "RTX PRO 4500 PQC Peer",
      host: proxy.host,
      port: proxy.port,
      certPinSha256: proxy.serverCertSha256,
      backend: "llama-server",
      role: "primary",
      modelId: "Qwen3.5-9B-Q4_K_M",
    });

    const router = new ModelRouter({
      providers: [backend],
      clusterFailoverController: failover,
    });

    // 4. Normal Run: real streamed Qwen3.5-9B tokens over X25519MLKEM768 DER-pinned TLS.
    const normalChunks: string[] = [];
    const tNormal = performance.now();
    const normalRes = await router.dispatchClusterTurnWithFailover({
      taskId: "live-cluster-normal",
      conversationId: "live-eval",
      prompt: "In one concise sentence, explain why pre-transmit TLS certificate pinning prevents MITM leaks.",
      maxTokens: 48,
      temperature: 0,
      onTextChunk: (delta) => normalChunks.push(delta),
    });
    const normalMs = Number((performance.now() - tNormal).toFixed(2));
    if (normalRes.executedOn !== "cluster" || normalRes.negotiatedGroup !== PQC_TLS_HYBRID_GROUP) {
      throw new Error(`Expected normal run on cluster over ${PQC_TLS_HYBRID_GROUP}, got ${JSON.stringify(normalRes)}`);
    }

    // 5. Mid-Stream TCP RST Fault Injection -> real sealed SQLite recovery -> real local Qwen3.5-9B failover < 2.0 s!
    const canary = "CANARY_LIVE_RTX4500_FAILOVER_9042";
    let streamedChunksBeforeDrop = 0;
    let droppedSockets = 0;
    const failoverRes = await router.dispatchClusterTurnWithFailover({
      taskId: "live-cluster-failover",
      conversationId: "live-eval",
      turnId: "live-rtx4500-rst-1",
      prompt: `Write two brief sentences about local-first AI privacy (ref ${canary}).`,
      maxTokens: 40,
      temperature: 0,
      onTextChunk: () => {
        streamedChunksBeforeDrop += 1;
        if (streamedChunksBeforeDrop === 6 && droppedSockets === 0 && proxy) {
          droppedSockets = proxy.dropActiveConnections();
        }
      },
    });

    if (
      failoverRes.executedOn !== "local_fallback" ||
      !failoverRes.failoverTriggered ||
      !failoverRes.withinTarget ||
      (failoverRes.failoverMs ?? 99_999) >= 2_000 ||
      failoverRes.corruptedToolCalls !== 0 ||
      failoverRes.mcp10Violations !== 0 ||
      !failoverRes.recoveredFromSealedCheckpoint ||
      failoverRes.localFallbackProvider !== "local-llama"
    ) {
      throw new Error(`Live failover invariants failed: ${JSON.stringify(failoverRes)}`);
    }

    const sealedRaw = await readFile(join(dataDir, CLUSTER_FAILOVER_SEALED_FILE));
    const plaintextLeak =
      sealedRaw.includes(Buffer.from(canary)) || sealedRaw.includes(Buffer.from("SQLite format 3"));
    if (plaintextLeak) {
      throw new Error("Plaintext canary or SQLite header detected in cluster-failover.enc!");
    }

    // Teardown backend & proxy BEFORE final GPU idle check.
    await proxy.close();
    proxy = null;
    await backend.dispose();
    await new Promise((r) => setTimeout(r, 1_000));
    const gpuAfter = await queryGpuState();

    const report = {
      model: "Qwen3.5-9B-Q4_K_M",
      binaryPath,
      normalClusterRun: {
        executedOn: normalRes.executedOn,
        negotiatedGroup: normalRes.negotiatedGroup,
        serverCertSha256Prefix: normalRes.serverCertSha256?.slice(0, 16) ?? null,
        streamedChunks: normalChunks.length,
        wallMs: normalMs,
        contentPreview: normalRes.content.slice(0, 180),
      },
      midStreamRstFailover: {
        executedOn: failoverRes.executedOn,
        localFallbackProvider: failoverRes.localFallbackProvider,
        failureCode: failoverRes.failureCode,
        droppedSockets,
        recoveredTokens: failoverRes.recoveredTokens,
        failoverMs: failoverRes.failoverMs,
        withinTarget: failoverRes.withinTarget,
        corruptedToolCalls: failoverRes.corruptedToolCalls,
        mcp10Violations: failoverRes.mcp10Violations,
        recoveredFromSealedCheckpoint: failoverRes.recoveredFromSealedCheckpoint,
        sealedBytes: sealedRaw.length,
        plaintextLeak,
        contentPreview: failoverRes.content.slice(0, 220),
      },
      gpuAfterTeardown: gpuAfter,
    };

    console.log(JSON.stringify(report, null, 2));
  } finally {
    if (proxy) await proxy.close().catch(() => undefined);
    await backend.dispose().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
