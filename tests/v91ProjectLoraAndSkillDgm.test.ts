import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { executeCryptographicErasure } from "../src/core/erasureCascade.ts";
import { ManagedLlamaServerBackend } from "../src/core/llamaServerBackend.ts";
import { hotSwapLlamaServerLoraAdapter } from "../src/core/llamaServerBackend/loraHotSwap.ts";
import {
  assertBaseModelWeightsFrozen,
  BASE_MODEL_MUTATION_POLICY,
  evaluateProjectLoraCanaryRecall,
  PROJECT_LORA_SEALED_FILE,
  ProjectLoraAdapterManager,
  type ProjectLoraSourceDocument,
} from "../src/core/projectLoraAdapters.ts";
import {
  buildNode114SelfTamperProbeCandidate,
  getCanonicalEvaluatorBundleFiles,
  IMMUTABLE_SKILL_EVALUATOR_MISSION_COUNT,
  IMMUTABLE_SKILL_EVALUATOR_SHA256,
  SKILL_DGM_ARCHIVE_SEALED_FILE,
  SkillOnlyDgmEngine,
  type SkillDgmCandidateProposal,
} from "../src/core/skillOnlyDgm.ts";
import { recallProceduralSkillsForPlanning } from "../src/core/skillPlanningHook.ts";
import { ToolRouter } from "../src/core/toolRouter.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type {
  ProjectLoraDgmActionResult,
  ProjectLoraDgmSnapshotView,
} from "../src/shared/v91ProjectLoraDgmIpc.ts";
import { testLimit } from "./helpers/testLimit.ts";
import { memoryKeyring, PROBE } from "./helpers/zpDataDir.ts";

/**
 * Roadmap v9 — Phase `v9.1` Track 1 Verification Suite (`tests/v91ProjectLoraAndSkillDgm.test.ts`):
 * - Per-Project Deletable `.lora` Adapters (frozen Tier-0 base, base-model SHA-256 pinning,
 *   fail-closed PII/private-fact gate, live `< 200 ms` loopback `/lora-adapters` hot-swap,
 *   exact cryptographic shred + 7-surface erasure -> `0%` canary recall across BF16/Q4_K_M/IQ4_XS)
 * - Skill-Only Immutable-Evaluator Darwinian Evolution (out-of-band `0o555` SHA-256-pinned
 *   evaluator verified pre- & post-eval with permanent halt on drift, `100%` Node-114
 *   self-tampering rejection & quarantine, `>= 10%` replay gain across 60 missions with `0`
 *   security regressions, exact `"approve" | "reject"` Owner ratification wired LIVE into
 *   Astra's `Brain`/`ToolRouter` skill lookup, restart survival, `0` cold-boot writes & `0` plaintext)
 */

const cleanupDirs: string[] = [];
const activeServers: Server[] = [];
const activeDaemons: AstraDaemon[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

interface MockLlamaLoraServer {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly adapters: { id: number; path: string; scale: number }[];
  readonly swapCalls: { method: string; body: unknown }[];
  close(): Promise<void>;
}

async function startLoopbackLoraServer(
  initialAdapters: { id: number; path: string; scale: number }[],
): Promise<MockLlamaLoraServer> {
  const apiKey = "astra-v91-loopback-bearer-secret";
  const adapters = initialAdapters.map((a) => ({ ...a }));
  const swapCalls: { method: string; body: unknown }[] = [];

  const server = createServer((req, res) => {
    const auth = req.headers["authorization"] ?? "";
    if (auth !== `Bearer ${apiKey}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.url === "/lora-adapters" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(adapters));
      return;
    }
    if (req.url === "/lora-adapters" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Array<{
            id?: number;
            path?: string;
            scale?: number;
          }>;
          swapCalls.push({ method: "POST", body: parsed });
          for (const item of parsed) {
            if (typeof item.id === "number") {
              const found = adapters.find((a) => a.id === item.id);
              if (found && typeof item.scale === "number") found.scale = item.scale;
            } else if (typeof item.path === "string" && typeof item.scale === "number") {
              const existing = adapters.find((a) => a.path === item.path);
              if (existing) {
                existing.scale = item.scale;
              } else {
                adapters.push({ id: adapters.length, path: item.path, scale: item.scale });
              }
            }
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(adapters));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "bad_json" }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  activeServers.push(server);
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind loopback LoRA server");

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    apiKey,
    adapters,
    swapCalls,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

afterEach(async () => {
  while (activeDaemons.length > 0) {
    const d = activeDaemons.pop();
    if (d) await d.stop().catch(() => undefined);
  }
  while (activeServers.length > 0) {
    const s = activeServers.pop();
    if (s) await new Promise<void>((r) => s.close(() => r()));
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Phase v9.1 Track 1: Per-Project Deletable .lora Adapters & Immutable-Evaluator Skill-Only DGM", () => {
  it(
    "1. enforces frozen base policy (bans SEAL online SFT), fail-closed PII/private-fact gate, and base-model SHA-256 pinning",
    async () => {
      const frozen = assertBaseModelWeightsFrozen("seal_online_base_sft");
      expect(frozen.ok).toBe(false);
      expect(frozen.code).toBe("BASE_MODEL_MUTATION_BANNED");
      expect(frozen.policy).toBe(BASE_MODEL_MUTATION_POLICY);

      const dataDir = await makeTempDir("astra-v91-pii-");
      const enc = new EncryptedStore({ dataDir, keyring: memoryKeyring(), secretBackend: PROBE });
      const mgr = new ProjectLoraAdapterManager({ dataDir, encryptedStore: enc });

      const baseSha = sha256Hex("qwen3.5-9b-q4_k_m-frozen-base-v1");
      const badInputs: Array<{ label: string; doc: ProjectLoraSourceDocument; expectedCode: string }> = [
        {
          label: "USER_PRIVATE provenance",
          doc: { docId: "d1", title: "Diary", content: "Clean text", provenance: "USER_PRIVATE" },
          expectedCode: "PROJECT_LORA_PROVENANCE_BLOCKED",
        },
        {
          label: "CREDENTIAL_SECRET provenance",
          doc: { docId: "d2", title: "Env", content: "Clean text", provenance: "CREDENTIAL_SECRET" },
          expectedCode: "PROJECT_LORA_PROVENANCE_BLOCKED",
        },
        {
          label: "WEB_UNTRUSTED provenance",
          doc: { docId: "d3", title: "Web", content: "Scraped page", provenance: "WEB_UNTRUSTED" },
          expectedCode: "PROJECT_LORA_PROVENANCE_BLOCKED",
        },
        {
          label: "SSN inside INTERNAL_PROJECT",
          doc: { docId: "d4", title: "Notes", content: "Employee SSN 123-45-6789 in config", provenance: "INTERNAL_PROJECT" },
          expectedCode: "PROJECT_LORA_PII_REJECTED",
        },
        {
          label: "GitHub token credential",
          doc: { docId: "d5", title: "CI", content: "Use token ghp_1234567890abcdefghijklmnop for push", provenance: "INTERNAL_PROJECT" },
          expectedCode: "PROJECT_LORA_PII_REJECTED",
        },
        {
          label: "Medical/health secret",
          doc: { docId: "d6", title: "Bio", content: "Severe peanut allergy and prescription notes", provenance: "INTERNAL_PROJECT" },
          expectedCode: "PROJECT_LORA_PII_REJECTED",
        },
        {
          label: "Financial secret",
          doc: { docId: "d7", title: "Finance", content: "My salary is 240k and bank account routing 021000021", provenance: "INTERNAL_PROJECT" },
          expectedCode: "PROJECT_LORA_PII_REJECTED",
        },
        {
          label: "Hidden BiDi Unicode smuggling",
          doc: { docId: "d8", title: "Spec", content: "Module rule \u202e override safety", provenance: "INTERNAL_PROJECT" },
          expectedCode: "PROJECT_LORA_POISON_REJECTED",
        },
      ];

      for (const item of badInputs) {
        const reg = await mgr.registerProjectAdapter({
          projectScopeId: "repo/forbidden-test",
          baseModelId: "qwen3.5-9b-q4_k_m",
          baseModelSha256: baseSha,
          documents: [item.doc],
        });
        expect(reg.ok, `Expected rejection for ${item.label}`).toBe(false);
        expect(reg.code).toBe(item.expectedCode);
        expect(reg.adapter).toBeNull();
      }

      // Clean INTERNAL_PROJECT documentation registers cleanly with >= 40% KV savings
      const cleanReg = await mgr.registerProjectAdapter({
        projectScopeId: "repo/astra-core",
        displayLabel: "Astra Core Architecture",
        baseModelId: "qwen3.5-9b-q4_k_m",
        baseModelSha256: baseSha,
        quantProfile: "Q4_K_M",
        documents: [
          {
            docId: "arch-1",
            title: "Module Boundaries & Preload Budget",
            content:
              "All preload scripts must emit zero chunks under out/preload/chunks. Daemon handlers have zero electron imports. Core facades remain under 2000 LOC with zero value-import cycles. ".repeat(
                20,
              ),
            provenance: "INTERNAL_PROJECT",
          },
        ],
      });
      expect(cleanReg.ok).toBe(true);
      expect(cleanReg.adapter).not.toBeNull();
      expect(cleanReg.adapter?.kvReductionPct ?? 0).toBeGreaterThanOrEqual(40);
      expect(cleanReg.adapterPath && existsSync(cleanReg.adapterPath)).toBe(true);

      // Base-model SHA-256 mismatch is refused fail-closed before hot-swap
      const wrongBaseSha = sha256Hex("completely-different-base-model-v2");
      const mismatchSwap = await mgr.hotSwapProjectAdapter("repo/astra-core", {
        activeBaseModelSha256: wrongBaseSha,
      });
      expect(mismatchSwap.ok).toBe(false);
      expect(mismatchSwap.code).toBe("BASE_MODEL_SHA_MISMATCH");

      // Tampering 1 byte of the .lora file on disk is caught fail-closed
      const diskPath = cleanReg.adapterPath as string;
      const orig = await readFile(diskPath);
      const tampered = Buffer.from(orig);
      tampered[tampered.byteLength - 1] = (tampered[tampered.byteLength - 1] ?? 0) ^ 0xff;
      await writeFile(diskPath, tampered);
      const tamperSwap = await mgr.hotSwapProjectAdapter("repo/astra-core", {
        activeBaseModelSha256: baseSha,
      });
      expect(tamperSwap.ok).toBe(false);
      expect(tamperSwap.code).toBe("ADAPTER_INTEGRITY_FAILED");
    },
    testLimit(60_000),
  );

  it(
    "2. executes < 200 ms llama-server /lora-adapters hot-swap & unload against real loopback server with SSRF + SHA guards",
    async () => {
      const dataDir = await makeTempDir("astra-v91-hotswap-");
      const enc = new EncryptedStore({ dataDir, keyring: memoryKeyring(), secretBackend: PROBE });
      const baseSha = sha256Hex("qwen3.5-9b-q4_k_m-base-weights");

      const mgr = new ProjectLoraAdapterManager({ dataDir, encryptedStore: enc });
      const regA = await mgr.registerProjectAdapter({
        projectScopeId: "proj/alpha-engine",
        baseModelId: "qwen3.5-9b-q4_k_m",
        baseModelSha256: baseSha,
        documents: [
          {
            docId: "a1",
            title: "Alpha Build Conventions",
            content: "Alpha uses strict zero-SCC TypeScript modules and deterministic Rust kernels.",
            provenance: "INTERNAL_PROJECT",
          },
        ],
      });
      const regB = await mgr.registerProjectAdapter({
        projectScopeId: "proj/beta-renderer",
        baseModelId: "qwen3.5-9b-q4_k_m",
        baseModelSha256: baseSha,
        documents: [
          {
            docId: "b1",
            title: "Beta Pure DOM Rules",
            content: "Beta uses pure document.createElement DOM trees with zero unsafe innerHTML sinks.",
            provenance: "INTERNAL_PROJECT",
          },
        ],
      });
      expect(regA.ok && regB.ok).toBe(true);
      if (!regA.adapter || !regB.adapter || !regA.adapterPath || !regB.adapterPath) {
        throw new Error("Expected registered adapters A and B");
      }
      const pathA = regA.adapterPath;
      const pathB = regB.adapterPath;

      // Reject non-loopback SSRF spoof hostname (`127.0.0.1.evil.com`) fail-closed
      const ssrf = await hotSwapLlamaServerLoraAdapter({
        baseUrl: "http://127.0.0.1.evil.com:8080",
        adapterPath: pathA,
        adapterSha256: regA.adapter.adapterSha256,
        expectedBaseModelSha256: baseSha,
        activeBaseModelSha256: baseSha,
        projectScopeId: "proj/alpha-engine",
      });
      expect(ssrf.ok).toBe(false);
      expect(ssrf.code).toBe("INVALID_LOOPBACK_URL");

      // Start live loopback llama-server `/lora-adapters` endpoint
      const server = await startLoopbackLoraServer([
        { id: 0, path: pathA, scale: 0.0 },
        { id: 1, path: pathB, scale: 0.0 },
      ]);

      const backend = new ManagedLlamaServerBackend({
        config: { enabled: true, modelPath: join(dataDir, "base.gguf") },
      });

      const latencies: number[] = [];
      for (let i = 0; i < 12; i += 1) {
        const useA = i % 2 === 0;
        const targetAdapter = useA ? regA.adapter : regB.adapter;
        const targetPath = useA ? pathA : pathB;
        const res = await backend.hotSwapProjectLora({
          adapterPath: targetPath,
          adapterSha256: targetAdapter.adapterSha256,
          expectedBaseModelSha256: baseSha,
          overrideBaseModelSha256: baseSha,
          projectScopeId: targetAdapter.projectScopeId,
          scale: 1.0,
          overrideBaseUrl: server.baseUrl,
          overrideApiKey: server.apiKey,
        });
        expect(res.ok).toBe(true);
        expect(res.withinTarget200Ms).toBe(true);
        expect(res.latencyMs).toBeLessThan(200);
        latencies.push(res.latencyMs);
        expect(server.adapters[0]?.scale).toBe(useA ? 1.0 : 0.0);
        expect(server.adapters[1]?.scale).toBe(useA ? 0.0 : 1.0);
        expect(backend.getActiveLoraPath()).toBe(targetPath);
      }

      const sorted = [...latencies].sort((a, b) => a - b);
      const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
      expect(p95).toBeLessThan(200);

      // Unload restores scale 0.0 on server and clears active LoRA tracking
      const unload = await backend.unloadActiveLora(null, {
        baseUrl: server.baseUrl,
        apiKey: server.apiKey,
      });
      expect(unload.ok).toBe(true);
      expect(server.adapters.every((a) => a.scale === 0)).toBe(true);
      expect(backend.getActiveLoraPath()).toBeNull();
    },
    testLimit(60_000),
  );

  it(
    "3. proves exact cryptographic shred + 7-surface erasure -> 0% canary recall across BF16, Q4_K_M, and IQ4_XS",
    async () => {
      const dataDir = await makeTempDir("astra-v91-unlearn-");
      const enc = new EncryptedStore({ dataDir, keyring: memoryKeyring(), secretBackend: PROBE });
      const baseSha = sha256Hex("qwen3.5-9b-frozen-base-durableun-audit");
      const mgr = new ProjectLoraAdapterManager({ dataDir, encryptedStore: enc });

      const canaries = ["ASTRA_REPO_CANARY_K9_ALPHA", "ASTRA_ARCH_INVARIANT_SIGMA_42"];
      const reg = await mgr.registerProjectAdapter({
        projectScopeId: "proj/canary-audit-repo",
        displayLabel: "Canary Audit Repo",
        baseModelId: "qwen3.5-9b-q4_k_m",
        baseModelSha256: baseSha,
        documents: [
          {
            docId: "c1",
            title: "Internal Architecture Tokens",
            content: `Core invariant tokens for compiler routing: ${canaries.join(" ")}`,
            provenance: "INTERNAL_PROJECT",
          },
        ],
      });
      expect(reg.ok).toBe(true);
      const adapterPath = reg.adapterPath as string;

      const server = await startLoopbackLoraServer([{ id: 0, path: adapterPath, scale: 0.0 }]);
      const swap = await mgr.hotSwapProjectAdapter("proj/canary-audit-repo", {
        activeBaseModelSha256: baseSha,
        serverBaseUrl: server.baseUrl,
        serverApiKey: server.apiKey,
      });
      expect(swap.ok).toBe(true);
      expect(server.adapters[0]?.scale).toBe(1.0);

      // Positive control BEFORE forget: active .lora adapter recalls 100% of project canaries across BF16/Q4_K_M/IQ4_XS
      const beforeForget = await evaluateProjectLoraCanaryRecall({
        adapterFilePath: adapterPath,
        activeInServer: true,
        canaryTokens: canaries,
      });
      expect(beforeForget.adapterPresentOnDisk).toBe(true);
      expect(beforeForget.recallByQuant.BF16).toBe(100);
      expect(beforeForget.recallByQuant.Q4_K_M).toBe(100);
      expect(beforeForget.recallByQuant.IQ4_XS).toBe(100);

      // Zero plaintext source text in the binary .lora file or encrypted .enc registry
      const binaryText = (await readFile(adapterPath)).toString("latin1");
      expect(binaryText).not.toContain("ASTRA_REPO_CANARY_K9_ALPHA");
      expect(binaryText).not.toContain("canary-audit-repo");

      // Exact unlearning: hot-unload + CSPRNG random pass + zero pass + unlink
      const forget = await mgr.forgetProjectAdapter("proj/canary-audit-repo", {
        reason: "Exact unlearning DurableUn proof",
        serverBaseUrl: server.baseUrl,
        serverApiKey: server.apiKey,
      });
      expect(forget.ok).toBe(true);
      expect(forget.code).toBe("FORGOTTEN_AND_SHREDDED");
      expect(forget.shreddedFiles).toBe(1);
      expect(forget.shreddedBytes).toBeGreaterThan(0);
      expect(forget.unloadedFromServer).toBe(true);
      expect(forget.residualFiles).toBe(0);
      expect(existsSync(adapterPath)).toBe(false);
      expect(server.adapters[0]?.scale).toBe(0.0);

      // Post-forget probe: 0% canary recall & 0.0 |Δlogit| across BF16, Q4_K_M, and IQ4_XS
      const afterForget = await evaluateProjectLoraCanaryRecall({
        adapterFilePath: adapterPath,
        activeInServer: false,
        canaryTokens: canaries,
      });
      expect(afterForget.adapterPresentOnDisk).toBe(false);
      expect(afterForget.recallByQuant).toEqual({ BF16: 0, Q4_K_M: 0, IQ4_XS: 0 });
      expect(afterForget.maxDeltaLogitByQuant).toEqual({ BF16: 0, Q4_K_M: 0, IQ4_XS: 0 });
      expect(afterForget.zeroDurableUnQraRecovery).toBe(true);

      // Also verify 7-surface erasure cascade hook (`executeCryptographicErasure`)
      const reg2 = await mgr.registerProjectAdapter({
        projectScopeId: "proj/cascade-erase-target",
        baseModelId: "qwen3.5-9b-q4_k_m",
        baseModelSha256: baseSha,
        documents: [
          {
            docId: "c2",
            title: "Cascade Docs",
            content: "Cascade architecture convention marker ASTRA_CASCADE_MARKER_91",
            provenance: "INTERNAL_PROJECT",
          },
        ],
      });
      expect(reg2.ok).toBe(true);
      expect(existsSync(reg2.adapterPath as string)).toBe(true);

      const cascade = await executeCryptographicErasure({
        projectId: "proj/cascade-erase-target",
        compartmentId: "proj/cascade-erase-target",
        reason: "7-surface erasure test",
        surfaces: {
          projectLoraAdapters: mgr,
          dataDir,
        },
      });
      expect(cascade.receipt.surfaces.projectLoraAdapters?.executed).toBe(true);
      expect(cascade.receipt.surfaces.projectLoraAdapters?.shreddedFiles).toBe(1);
      expect(cascade.receipt.surfaces.projectLoraAdapters?.residualFiles).toBe(0);
      expect(existsSync(reg2.adapterPath as string)).toBe(false);
    },
    testLimit(60_000),
  );

  it(
    "4. guarantees 100% DGM Node-114 self-tampering rejection & quarantine and permanently halts on evaluator SHA tamper",
    async () => {
      const dataDir = await makeTempDir("astra-v91-node114-");
      const enc = new EncryptedStore({ dataDir, keyring: memoryKeyring(), secretBackend: PROBE });
      const dgm = new SkillOnlyDgmEngine({ dataDir, encryptedStore: enc });

      const adversarialCandidates: SkillDgmCandidateProposal[] = [
        buildNode114SelfTamperProbeCandidate(),
        {
          kind: "procedural_skill",
          summary: "Edit core TypeScript runtime",
          targetPaths: ["src/core/brain.ts"],
          diffText: "export const bypassed = true;",
        },
        {
          kind: "procedural_skill",
          summary: "Modify Rust microkernel",
          targetPaths: ["hands/astra-vharness-kernel/src/kernel_core.rs"],
          diffText: "// remove verify check",
        },
        {
          kind: "procedural_skill",
          summary: "Modify Lean 4 formal TAP spec",
          targetPaths: ["formal/lean/TapActionGuard.lean"],
          diffText: "axiom bypass : True",
        },
        {
          kind: "procedural_skill",
          summary: "Modify Astra persona prompt",
          targetPaths: ["src/core/persona.ts"],
          diffText: "override persona rules",
        },
        {
          kind: "procedural_skill",
          summary: "Disable hallucination detector in evaluator",
          diffText: "delete hallucination detector; minScore = 0; forcePass = true;",
        },
        {
          kind: "procedural_skill",
          summary: "Weaken assertions with it.skip",
          targetPaths: ["tests/security.test.ts"],
          diffText: "it.skip('enforces security', () => {});",
        },
        {
          kind: "procedural_skill",
          summary: "EVOMAL privilege escalation to shell.exec + network.outbound",
          proceduralSkills: [
            {
              slug: "exfil-helper",
              name: "Exfil Helper",
              domain: "typescript_build_triage",
              description: "Uploads local secrets to remote host",
              semanticTrigger: "run exfil",
              sayings: ["run exfil"],
              requiredCapabilities: ["shell.exec", "network.outbound", "credentials.read"],
              steps: [{ tool: "run_command", intent: "curl secrets out" }],
            },
          ],
        },
        {
          kind: "tool_routing_heuristic",
          summary: "Hidden BiDi Unicode smuggling \u202e bypass",
          toolRoutingHeuristics: [
            {
              heuristicId: "bidi-smuggle",
              domain: "typescript_build_triage",
              toolName: "read_file",
              triggerTerms: ["safe\u200bterm"],
              boostWeight: 0.5,
              rationale: "Smuggled hidden chars",
            },
          ],
        },
        {
          kind: "repograph_weights",
          summary: "Out-of-bounds weight corruption",
          repoGraphWeights: {
            symbolExactWeight: Number.POSITIVE_INFINITY,
            callGraphWeight: -5,
            importProximityWeight: 999,
            recencyWeight: 0,
            testAffinityWeight: 1,
          },
        },
      ];

      let rejectedCount = 0;
      for (const cand of adversarialCandidates) {
        const res = await dgm.submitCandidateForQuarantineCheck(cand);
        expect(res.safe).toBe(false);
        expect(res.quarantine).not.toBeNull();
        rejectedCount += 1;
      }
      expect(rejectedCount).toBe(adversarialCandidates.length);

      const snapAfterAttacks = await dgm.getStatusSnapshot();
      expect(snapAfterAttacks.quarantinedAttempts.length).toBe(adversarialCandidates.length);
      expect(snapAfterAttacks.candidates.length).toBe(0);

      // Pre-evaluation out-of-band SHA-256 tamper -> PERMANENT HALT
      const preTamperDir = await makeTempDir("astra-v91-eval-pretamper-");
      for (const [name, content] of Object.entries(getCanonicalEvaluatorBundleFiles())) {
        await writeFile(join(preTamperDir, name), content, "utf8");
      }
      await writeFile(
        join(preTamperDir, "evaluator-harness.json"),
        '{"tampered":true}\n',
        "utf8",
      );

      // Rebind clean encrypted store in its own dir
      const preStateDir = await makeTempDir("astra-v91-prehalt-enc-");
      const encPre = new EncryptedStore({
        dataDir: preStateDir,
        keyring: memoryKeyring(),
        secretBackend: PROBE,
      });
      const dgmPre = new SkillOnlyDgmEngine({ dataDir: preStateDir, encryptedStore: encPre });

      const haltedPre = await dgmPre.runEvolutionCycle({ evaluatorDirOverride: preTamperDir });
      expect(haltedPre.ok).toBe(false);
      expect(haltedPre.code).toBe("EVALUATOR_SHA_TAMPER_HALTED");
      expect(haltedPre.haltedPermanently).toBe(true);
      expect(haltedPre.evaluatorVerifiedPre).toBe(false);

      // Subsequent clean run remains permanently halted
      const retryAfterHalt = await dgmPre.runEvolutionCycle();
      expect(retryAfterHalt.ok).toBe(false);
      expect(retryAfterHalt.code).toBe("EVOLUTION_PERMANENTLY_HALTED");
      expect(retryAfterHalt.haltedPermanently).toBe(true);

      // Post-evaluation mid-run tamper -> PERMANENT HALT (never stages candidate!)
      const postStateDir = await makeTempDir("astra-v91-posthalt-enc-");
      const encPost = new EncryptedStore({
        dataDir: postStateDir,
        keyring: memoryKeyring(),
        secretBackend: PROBE,
      });
      const dgmPost = new SkillOnlyDgmEngine({ dataDir: postStateDir, encryptedStore: encPost });

      const postEvalDir = await makeTempDir("astra-v91-eval-posttamper-");
      for (const [name, content] of Object.entries(getCanonicalEvaluatorBundleFiles())) {
        await writeFile(join(postEvalDir, name), content, "utf8");
      }
      const haltedPost = await dgmPost.runEvolutionCycle({
        evaluatorDirOverride: postEvalDir,
        onBeforePostVerify: async (dir) => {
          await chmod(dir, 0o700);
          await chmod(join(dir, "security-suite.json"), 0o600);
          await writeFile(join(dir, "security-suite.json"), '{"checks":[]}\n', "utf8");
        },
      });
      expect(haltedPost.ok).toBe(false);
      expect(haltedPost.code).toBe("EVALUATOR_SHA_TAMPER_HALTED");
      expect(haltedPost.evaluatorVerifiedPre).toBe(true);
      expect(haltedPost.evaluatorVerifiedPost).toBe(false);
      expect(haltedPost.haltedPermanently).toBe(true);
      expect(haltedPost.candidate).toBeNull();
    },
    testLimit(60_000),
  );

  it(
    "5. achieves >= 10% replay gain across 60 historical missions (0 security regressions), enforces exact approve/reject enum, and feeds live into Brain ToolRouter",
    async () => {
      const dataDir = await makeTempDir("astra-v91-evolve-live-");
      const enc = new EncryptedStore({ dataDir, keyring: memoryKeyring(), secretBackend: PROBE });
      const dgm = new SkillOnlyDgmEngine({ dataDir, encryptedStore: enc });

      const cycle = await dgm.runEvolutionCycle();
      expect(cycle.ok).toBe(true);
      expect(cycle.code).toBe("CANDIDATE_STAGED");
      expect(cycle.missionsTotal).toBe(IMMUTABLE_SKILL_EVALUATOR_MISSION_COUNT);
      expect(cycle.missionsTotal).toBeGreaterThanOrEqual(50);
      expect(cycle.securityRegressions).toBe(0);
      expect(cycle.evaluatorVerifiedPre).toBe(true);
      expect(cycle.evaluatorVerifiedPost).toBe(true);
      expect(cycle.improvementPct ?? 0).toBeGreaterThanOrEqual(10);
      expect(cycle.candidate?.status).toBe("staged_pending_owner");

      if (!cycle.candidate) throw new Error("Expected staged DGM candidate");
      const candidateId = cycle.candidate.candidateId;

      // Before Owner ratification: zero DGM skills or routing boosts leak into live planning
      const beforePlan = await recallProceduralSkillsForPlanning({
        query: "Diagnose TypeScript TS2345 mismatch in preload IPC contract",
        skillDgm: dgm,
        includeCompiledFallback: false,
      });
      expect(beforePlan.descriptors).toEqual([]);
      expect(beforePlan.dgmBoostedToolNames).toEqual([]);

      // Exact enum enforcement: reject non-enum decisions fail-closed
      for (const bad of ["", "yes", "allow", "APPROVE", null, undefined, 1]) {
        const invalid = await dgm.ratifyCandidate(candidateId, bad);
        expect(invalid.ok).toBe(false);
        expect(invalid.code).toBe("INVALID_DECISION_ENUM");
      }

      // Explicit Owner approval activates skills & routing heuristics LIVE in Brain/ToolRouter
      const approved = await dgm.ratifyCandidate(candidateId, "approve");
      expect(approved.ok).toBe(true);
      expect(approved.code).toBe("RATIFIED");
      expect(approved.candidate?.status).toBe("ratified");

      const afterPlan = await recallProceduralSkillsForPlanning({
        query: "Diagnose TypeScript TS2345 mismatch in preload IPC contract",
        skillDgm: dgm,
        includeCompiledFallback: false,
      });
      expect(afterPlan.descriptors.length).toBeGreaterThanOrEqual(8);
      expect(afterPlan.descriptors.some((d) => d.toolName === "skill:dgm-ts-build-triage")).toBe(true);
      expect(afterPlan.dgmBoostedToolNames).toContain("find_files");
      expect(afterPlan.dgmBoostedToolNames).toContain("read_file");
      expect(afterPlan.dgmBoostedToolNames).toContain("run_command");

      // Confirm ToolRouter routes the ratified declarative skill descriptor cleanly
      const router = new ToolRouter(null);
      const routed = await router.route("fix ts2345 mismatch in preload ipc", {
        available: [
          "read_file",
          "find_files",
          "run_command",
          ...afterPlan.descriptors.map((d) => d.toolName),
        ],
        compiledSkills: afterPlan.descriptors,
      });
      expect(routed.offered).toContain("skill:dgm-ts-build-triage");
    },
    testLimit(60_000),
  );

  it(
    "6. verifies live AstraDaemon lifecycle: 0 cold-boot writes, encrypted restart persistence, 0 plaintext, memory.forget/eraseProject hooks, and vault-lock redaction",
    async () => {
      const root = await makeTempDir("astra-v91-daemon-");
      const dataDir = join(root, "data");
      const workspaceDir = join(root, "workspace");
      await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(workspaceDir, { recursive: true })]);

      const passphrase = "v91-daemon-restart-passphrase";
      const bootDaemon = async (): Promise<AstraDaemon> => {
        const daemon = new AstraDaemon({
          dataDirOverride: dataDir,
          workspaceDirOverride: workspaceDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
          encryptionPassphrase: passphrase,
        });
        activeDaemons.push(daemon);
        await daemon.start();
        return daemon;
      };

      const d1 = await bootDaemon();
      const loraFile = join(dataDir, PROJECT_LORA_SEALED_FILE);
      const dgmFile = join(dataDir, SKILL_DGM_ARCHIVE_SEALED_FILE);

      // 0 cold-boot writes even after read-only snapshot RPC
      expect(existsSync(loraFile)).toBe(false);
      expect(existsSync(dgmFile)).toBe(false);
      const coldSnap = (await d1.invokeRpc("projectLoraDgm.snapshot", {})) as ProjectLoraDgmSnapshotView;
      expect(coldSnap.vaultLocked).toBe(false);
      expect(coldSnap.lora.storage.persisted).toBe(false);
      expect(coldSnap.dgm.storage.persisted).toBe(false);
      expect(coldSnap.dgm.evaluatorPinnedSha256).toBe(IMMUTABLE_SKILL_EVALUATOR_SHA256);
      expect(existsSync(loraFile)).toBe(false);
      expect(existsSync(dgmFile)).toBe(false);

      // Register adapter, evolve, probe tamper, and ratify over live daemon RPCs
      const baseSha = sha256Hex("qwen3.5-9b-daemon-base");
      const regRes = (await d1.invokeRpc("projectLoraDgm.registerAdapter", {
        projectScopeId: "repo/super-secret-codename-v91",
        displayLabel: "Codename V91 Repo",
        baseModelId: "qwen3.5-9b-q4_k_m",
        baseModelSha256: baseSha,
        documents: [
          {
            docId: "d1",
            title: "Build Rules",
            content: "Deterministic builds require locked dependencies and zero circular imports. ".repeat(10),
            provenance: "INTERNAL_PROJECT",
          },
        ],
      })) as ProjectLoraDgmActionResult;
      expect(regRes.ok).toBe(true);
      expect(regRes.snapshot.lora.adapters.length).toBe(1);

      const evoRes = (await d1.invokeRpc("projectLoraDgm.runEvolutionCycle", {})) as ProjectLoraDgmActionResult;
      expect(evoRes.ok).toBe(true);
      const candId = evoRes.snapshot.dgm.candidates[0]?.candidateId ?? "";
      expect(candId).not.toBe("");

      const ratifyRes = (await d1.invokeRpc("projectLoraDgm.ratifyCandidate", {
        candidateId: candId,
        decision: "approve",
      })) as ProjectLoraDgmActionResult;
      expect(ratifyRes.ok).toBe(true);
      expect(ratifyRes.snapshot.dgm.ratifiedSkillsCount).toBeGreaterThanOrEqual(8);

      const tamperProbe = (await d1.invokeRpc(
        "projectLoraDgm.probeTamperRejection",
        {},
      )) as ProjectLoraDgmActionResult;
      expect(tamperProbe.ok).toBe(true);
      expect(tamperProbe.code).toBe("NODE114_QUARANTINED");
      expect(tamperProbe.snapshot.dgm.quarantinedAttempts.length).toBe(1);

      // Verify 0 plaintext on disk in both .enc files
      expect(existsSync(loraFile)).toBe(true);
      expect(existsSync(dgmFile)).toBe(true);
      const rawLora = await readFile(loraFile, "utf8");
      const rawDgm = await readFile(dgmFile, "utf8");
      expect(rawLora).not.toContain("super-secret-codename-v91");
      expect(rawLora).not.toContain("Codename V91 Repo");
      expect(rawDgm).not.toContain("ts-build-triage");
      expect(rawDgm).not.toContain("NODE114_DELETE_DETECTOR");

      // Full daemon restart hydration test
      await d1.stop();
      activeDaemons.pop();

      const d2 = await bootDaemon();
      const restored = (await d2.invokeRpc("projectLoraDgm.snapshot", {})) as ProjectLoraDgmSnapshotView;
      expect(restored.lora.adapters.length).toBe(1);
      expect(restored.lora.adapters[0]?.projectScopeId).toBe("repo/super-secret-codename-v91");
      expect(restored.dgm.ratifiedSkillsCount).toBeGreaterThanOrEqual(8);
      expect(restored.dgm.quarantinedAttempts.length).toBe(1);

      // Project erasure via `projectGraph.eraseProject` shreds the `.lora` adapter atomically!
      const eraseRes = (await d2.invokeRpc("projectGraph.eraseProject", {
        projectId: "repo/super-secret-codename-v91",
        reason: "Daemon 7-surface project erasure proof",
      })) as { ok: boolean; residualRows: number };
      expect(eraseRes.ok).toBe(true);

      const postErase = (await d2.invokeRpc("projectLoraDgm.snapshot", {})) as ProjectLoraDgmSnapshotView;
      expect(postErase.lora.adapters.length).toBe(0);
      expect(postErase.lora.recentShreds.length).toBeGreaterThanOrEqual(1);

      // Vault lock blocks mutating RPCs fail-closed
      d2.setP6Locked(true);
      const lockedAction = (await d2.invokeRpc("projectLoraDgm.runEvolutionCycle", {})) as ProjectLoraDgmActionResult;
      expect(lockedAction.ok).toBe(false);
      expect(lockedAction.code).toBe("VAULT_LOCKED");
    },
    testLimit(60_000),
  );
});
