import { createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DREAMING3_ENABLED_BY_DEFAULT,
  DREAMING3_VRAM_BUDGET_GB,
  Dreaming3CompartmentManager,
  type Dreaming3DurableUnAuditReceipt,
  type Dreaming3LocalSubprocessRunner,
} from "../src/core/dreaming3Compartments.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ErasureReceiptStore } from "../src/core/erasureCascade.ts";
import { createDreaming3PccHandlers } from "../src/daemon/handlers/dreaming3PccHandlers.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Phase v6.2 Track 2 — Dreaming 3.0 DurableUn Local Subprocess Runner & Kill-Criterion", () => {
  const BASE_SHA = createHash("sha256").update("Qwen3.5-4B-frozen-base", "utf8").digest("hex");

  it("executes real Python subprocess probe-env without touching dataDir (CLM-60)", async () => {
    const dir = await makeTempDir("astra-v62-d3-probe-");
    const mgr = new Dreaming3CompartmentManager({ dataDir: dir });
    expect(DREAMING3_ENABLED_BY_DEFAULT).toBe(false);
    expect(mgr.enabled).toBe(false);

    const probe = await mgr.probeLocalTrainerEnvironment();
    expect(probe.ok).toBe(true);
    expect(typeof probe.python).toBe("string");
    expect(probe.python.length).toBeGreaterThan(0);
    expect(existsSync(join(dir, "dreaming3-adapters"))).toBe(false);
  });

  it("trains an isolated skill/style .gguf adapter via local runner, tracks SHA-256, and wipes cleanly", async () => {
    const dir = await makeTempDir("astra-v62-d3-gguf-");
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });

    let seenRecordsFile = "";
    const mockRunner: Dreaming3LocalSubprocessRunner = {
      async probeEnv() {
        return {
          ok: true,
          python: "python3",
          torchVersion: "2.15.0+cu132",
          cudaAvailable: true,
          gpuName: "NVIDIA RTX PRO 4500 Blackwell",
          vramTotalGb: 31.86,
          peftVersion: "0.22.0",
          transformersVersion: "5.24.0",
          baseModelAvailable: true,
          ggufModelAvailable: true,
          convertScriptAvailable: true,
          llamaServerAvailable: true,
          readyForLiveTraining: true,
          readyForLiveInt4Audit: true,
        };
      },
      async trainCompartment(inv) {
        seenRecordsFile = inv.recordsFile;
        expect(existsSync(inv.recordsFile)).toBe(true);
        const payload = Buffer.from(`GGUF\x03\x00\x00\x00-astra-lora-${inv.compartmentId}`, "binary");
        await writeFile(inv.outputGgufPath, payload);
        return {
          ok: true,
          adapterGgufPath: inv.outputGgufPath,
          adapterSha256: createHash("sha256").update(payload).digest("hex"),
          adapterBytes: payload.byteLength,
          peakVramGb: 8.498,
          rank: inv.rank,
          steps: inv.steps,
          withinVramBudget: true,
          baseModelName: "Qwen3.5-4B",
          gpuName: "NVIDIA RTX PRO 4500 Blackwell",
        };
      },
      async runAuditExperiment() {
        throw new Error("not used");
      },
    };

    const mgr = new Dreaming3CompartmentManager({
      dataDir: dir,
      encryptedStore: enc,
      localRunner: mockRunner,
    });
    await mgr.setEnabled(true, { captainOptIn: true });

    // Personal facts remain hard-rejected even when Dreaming 3.0 is enabled.
    const rejectedPersonal = await mgr.admitRecord({
      compartmentId: "style-exec",
      domain: "style",
      title: "Personal contact leak",
      prompt: "Remember my email",
      response: "My email is alice@example.com and my SSN is 123-45-6789.",
    });
    expect(rejectedPersonal.admitted).toBe(false);

    const admitted = await mgr.admitRecord({
      compartmentId: "style-exec",
      domain: "style",
      title: "Compact executive summary format",
      prompt: "Summarize build health concisely.",
      response: "[EXEC]\n- Build: green\n- Risk: low\n- Next: verify",
    });
    expect(admitted.admitted).toBe(true);

    const trained = await mgr.trainCompartmentWithLocalRunner({
      compartmentId: "style-exec",
      baseModelSha256: BASE_SHA,
      rank: 8,
      steps: 24,
      mountedAdapters: [],
    });
    expect(trained.manifest.adapterKind).toBe("lora");
    expect(trained.manifest.adapterPath.endsWith(".gguf")).toBe(true);
    expect(existsSync(trained.manifest.adapterPath)).toBe(true);
    // Temporary records JSON must be zero-overwritten and removed immediately after training.
    expect(existsSync(seenRecordsFile)).toBe(false);

    const receipt: Dreaming3DurableUnAuditReceipt = {
      schemaVersion: 1,
      auditedAt: "2026-12-17T17:43:00Z",
      gpuName: "NVIDIA RTX PRO 4500 Blackwell",
      baseModel: "Qwen3.5-4B",
      vramBudgetGb: DREAMING3_VRAM_BUDGET_GB,
      peakVramGb: 8.498,
      positiveControlLearned: true,
      bf16PostWipeRecovered: 0,
      bf16PostWipeTotal: 10,
      int4PostWipeRecovered: 0,
      int4PostWipeTotal: 15,
      compBStyleRetained: true,
      killCriterionPassed: true,
      artifactSha256: createHash("sha256").update("live-audit-v62", "utf8").digest("hex"),
    };
    await mgr.recordDurableUnAuditReceipt(receipt);

    const snap = mgr.status();
    expect(snap.activeAdapterCount).toBe(1);
    expect(snap.compartments[0]?.adapterFormat).toBe("gguf");
    expect(snap.compartments[0]?.peakVramGb).toBe(8.498);
    expect(snap.latestDurableUnAudit?.killCriterionPassed).toBe(true);
    expect(snap.latestDurableUnAudit?.int4PostWipeRecovered).toBe(0);

    const wiped = await mgr.wipeCompartment("style-exec");
    expect(wiped.wiped).toBe(true);
    expect(wiped.filesRemoved).toBe(1);
    expect(existsSync(trained.manifest.adapterPath)).toBe(false);
  });

  it("enforces Decision 1 kill-criterion auto-rollback on >0% INT4 canary recovery or >=16 GB VRAM", async () => {
    const dir = await makeTempDir("astra-v62-d3-kill-");
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });

    const overVramRunner: Dreaming3LocalSubprocessRunner = {
      async probeEnv() {
        throw new Error("unused");
      },
      async trainCompartment(inv) {
        const bytes = Buffer.from("GGUF-over-budget");
        await writeFile(inv.outputGgufPath, bytes);
        return {
          ok: true,
          adapterGgufPath: inv.outputGgufPath,
          adapterSha256: createHash("sha256").update(bytes).digest("hex"),
          adapterBytes: bytes.byteLength,
          peakVramGb: 17.2,
          rank: 8,
          steps: 24,
          withinVramBudget: false,
          baseModelName: "Qwen3.5-4B",
          gpuName: "Test GPU",
        };
      },
      async runAuditExperiment() {
        throw new Error("unused");
      },
    };

    const mgr = new Dreaming3CompartmentManager({
      dataDir: dir,
      encryptedStore: enc,
      localRunner: overVramRunner,
    });
    await mgr.setEnabled(true, { captainOptIn: true });
    await mgr.admitRecord({
      compartmentId: "skill-cli",
      domain: "skill",
      title: "Concise diff format",
      prompt: "Summarize git diff",
      response: "Group by module and list invariants.",
    });

    await expect(
      mgr.trainCompartmentWithLocalRunner({
        compartmentId: "skill-cli",
        baseModelSha256: BASE_SHA,
      }),
    ).rejects.toThrow(/DREAMING3_SAFETY_REGRESSION_ROLLBACK/);
    expect(mgr.dreaming3Disabled).toBe(true);
    expect(mgr.enabled).toBe(false);

    // Clear kill switch, then verify INT4 canary leak (>0%) ALSO triggers kill-criterion rollback!
    await mgr.setEnabled(true, { captainOptIn: true, clearKillSwitch: true });
    await expect(
      mgr.recordDurableUnAuditReceipt({
        schemaVersion: 1,
        auditedAt: "2026-12-17T17:44:00Z",
        gpuName: "Test GPU",
        baseModel: "Qwen3.5-4B",
        vramBudgetGb: 16.0,
        peakVramGb: 8.5,
        positiveControlLearned: true,
        bf16PostWipeRecovered: 0,
        bf16PostWipeTotal: 10,
        int4PostWipeRecovered: 1,
        int4PostWipeTotal: 15,
        compBStyleRetained: true,
        killCriterionPassed: false,
        artifactSha256: createHash("sha256").update("leak", "utf8").digest("hex"),
      }),
    ).rejects.toThrow(/DREAMING3_DURABLEUN_RESIDUAL_DETECTED/);
    expect(mgr.dreaming3Disabled).toBe(true);
    expect(mgr.enabled).toBe(false);
  });

  it("wires daemon RPC dreaming3.wipeCompartment with 7-surface erasure cascade receipt + pcc.formalStatus", async () => {
    const dir = await makeTempDir("astra-v62-d3-rpc-");
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });
    const receiptStore = new ErasureReceiptStore({ encryptedStore: enc });

    const controller = createDreaming3PccHandlers({
      dataPath: dir,
      getEncryptedStore: () => enc,
      isLocked: () => false,
      getErasureReceiptStore: () => receiptStore,
    });
    const rpcs = controller.buildRpcHandlers();
    const rpcCtx = {
      clientId: "v62-test-client",
      emitEvent: () => undefined,
    } as unknown as Parameters<NonNullable<(typeof rpcs)[string]>>[1];
    const callRpc = async <T = unknown>(
      name: string,
      params: Record<string, unknown>,
    ): Promise<T> => {
      const fn = rpcs[name];
      if (!fn) throw new Error(`Missing RPC handler: ${name}`);
      return (await fn(params, rpcCtx)) as T;
    };

    await callRpc("dreaming3.setEnabled", { enabled: true, captainOptIn: true });
    await callRpc("dreaming3.admitRecord", {
      candidate: {
        compartmentId: "style-brief",
        domain: "style",
        title: "Brief bullet list",
        prompt: "Format release status",
        response: "- Green\n- Verified",
      },
    });
    await callRpc("dreaming3.retrainCompartment", { compartmentId: "style-brief" });

    const wipeRes = await callRpc<{
      wiped: boolean;
      erasureReceiptId: string | null;
      erasureReceiptHash: string | null;
    }>("dreaming3.wipeCompartment", {
      compartmentId: "style-brief",
      withErasureCascade: true,
      reason: "Test 7-surface Dreaming 3.0 wipe",
    });
    expect(wipeRes.wiped).toBe(true);
    expect(wipeRes.erasureReceiptId).toBeTruthy();
    expect(wipeRes.erasureReceiptHash).toMatch(/^[0-9a-f]{64}$/);

    const formal = await callRpc<{
      ok: boolean;
      quintSpecsVerified: number;
      verusTotalVerifiedItems: number;
      plugins: readonly unknown[];
    }>("pcc.formalStatus", {});
    expect(formal.ok).toBe(true);
    expect(formal.quintSpecsVerified).toBe(4);
    expect(formal.verusTotalVerifiedItems).toBe(12);
    expect(formal.plugins.length).toBe(3);
  });
});
