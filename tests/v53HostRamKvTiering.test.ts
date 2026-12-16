import { describe, expect, it } from "vitest";
import { executeCryptographicErasure } from "../src/core/erasureCascade.ts";
import {
  buildHostRamKvCanonicalKey,
  HostRamKvTierManager,
  resolveVramTierBudget,
  selectVramTierGb,
  SUPPORTED_VRAM_TIERS_GB,
  VRAM_TIER_KV_BUDGETS,
} from "../src/core/hostRamKvTiering.ts";
import { ManagedLlamaServerBackend } from "../src/core/llamaServerBackend.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";

describe("Phase v5.3 Track 2: LMCache / DSA / PLE Host-RAM KV Cache Tiering", () => {
  it("resolves exact VRAM-tier budgets across 8 GB / 12 GB / 16 GB / 32 GB tiers with kvCompression negotiation", () => {
    expect(SUPPORTED_VRAM_TIERS_GB).toEqual([8, 12, 16, 32]);
    expect(selectVramTierGb(8)).toBe(8);
    expect(selectVramTierGb(12)).toBe(12);
    expect(selectVramTierGb(16)).toBe(16);
    expect(selectVramTierGb(32)).toBe(32);

    const plan8 = resolveVramTierBudget({ vramGb: 8, contextSize: 65_536 });
    expect(plan8.tier.strategy).toBe("ple_aggressive");
    expect(plan8.maxVramKvMiB).toBe(VRAM_TIER_KV_BUDGETS[8].maxVramKvMiB);
    expect(plan8.kvPlan.keyType).toBe("q8_0");
    expect(plan8.kvPlan.valueType).toBe("q4_0");

    const plan32 = resolveVramTierBudget({
      vramGb: 32,
      contextSize: 131_072,
      preferTurboQuant: true,
      capabilities: {
        supportsCacheTypeK: true,
        supportsCacheTypeV: true,
        supportsFlashAttn: true,
        supportsTurboQuant3: true,
      },
    });
    expect(plan32.tier.strategy).toBe("dsa_hot_vram");
    expect(plan32.kvPlan.turboQuantActive).toBe(true);
    expect(plan32.kvPlan.keyType).toBe("tq3_0");
  });

  it("enforces hard VRAM & Host-RAM caps via priority + LRU demotion and eviction", () => {
    const mgr = new HostRamKvTierManager({
      vramTierGb: 16,
      maxVramKvBytes: 2048,
      maxHostRamBytes: 4096,
    });

    // Oversized single page rejected cleanly without corrupting state
    const huge = mgr.put({
      key: { modelId: "qwen3.5-9b", quantFormat: "q8_0", compartmentId: "work", policyEpoch: 1, prefixHash: "huge" },
      data: new Uint8Array(10_000).fill(7),
      tokenCount: 4096,
    });
    expect(huge.stored).toBe(false);
    expect(huge.reason).toContain("exceeds");

    // Store pinned_system + normal + low pages overflowing VRAM -> Host-RAM -> LRU eviction
    mgr.put({
      key: { modelId: "qwen3.5-9b", quantFormat: "q8_0", compartmentId: "work", policyEpoch: 1, prefixHash: "sys" },
      data: new Uint8Array(1024).fill(0x11),
      tokenCount: 256,
      priority: "pinned_system",
    });
    for (let i = 0; i < 6; i += 1) {
      mgr.put({
        key: { modelId: "qwen3.5-9b", quantFormat: "q8_0", compartmentId: "work", policyEpoch: 1, prefixHash: `p${i}` },
        data: new Uint8Array(1024).fill(0x20 + i),
        tokenCount: 256,
        priority: i === 0 ? "low" : "normal",
      });
    }

    const stats = mgr.stats();
    expect(stats.vramUsedBytes).toBeLessThanOrEqual(stats.maxVramKvBytes);
    expect(stats.hostRamUsedBytes).toBeLessThanOrEqual(stats.maxHostRamBytes);
    expect(stats.demotionsToHostRam).toBeGreaterThan(0);
    expect(stats.lruEvictions).toBeGreaterThan(0);
    // High-priority pinned_system page survives over low/normal pages!
    const sysHit = mgr.get({
      modelId: "qwen3.5-9b",
      quantFormat: "q8_0",
      compartmentId: "work",
      policyEpoch: 1,
      prefixHash: "sys",
    });
    expect(sysHit.hit).toBe(true);
    expect(sysHit.data?.[0]).toBe(0x11);
  });

  it("enforces strict (modelId, quantFormat, compartmentId, policyEpoch) isolation and zeroizes compartment pages on erasure & epoch bump", async () => {
    const k1 = buildHostRamKvCanonicalKey({
      modelId: "qwen3.5-9b",
      quantFormat: "q8_0",
      compartmentId: "medical",
      policyEpoch: 1,
      prefixHash: "same-prefix",
    });
    const k2 = buildHostRamKvCanonicalKey({
      modelId: "qwen3.5-9b",
      quantFormat: "q8_0",
      compartmentId: "work",
      policyEpoch: 1,
      prefixHash: "same-prefix",
    });
    const k3 = buildHostRamKvCanonicalKey({
      modelId: "qwen3.5-9b",
      quantFormat: "q4_0",
      compartmentId: "medical",
      policyEpoch: 1,
      prefixHash: "same-prefix",
    });
    expect(new Set([k1, k2, k3]).size).toBe(3);
    expect(() =>
      buildHostRamKvCanonicalKey({
        modelId: "qwen3.5-9b",
        quantFormat: "q8_0",
        compartmentId: "medical",
        policyEpoch: 1.5,
        prefixHash: "bad-epoch",
      }),
    ).toThrow(/policyEpoch/i);

    const mgr = new HostRamKvTierManager({
      vramTierGb: 12,
      maxVramKvBytes: 2048,
      maxHostRamBytes: 8192,
    });

    mgr.put({
      key: { modelId: "qwen3.5-9b", quantFormat: "q8_0", compartmentId: "medical", policyEpoch: 1, prefixHash: "m1" },
      data: new Uint8Array(1536).fill(0xaa),
      tokenCount: 400,
    });
    mgr.put({
      key: { modelId: "qwen3.5-9b", quantFormat: "q8_0", compartmentId: "medical", policyEpoch: 1, prefixHash: "m2" },
      data: new Uint8Array(1536).fill(0xbb),
      tokenCount: 400,
    });
    mgr.put({
      key: { modelId: "qwen3.5-9b", quantFormat: "q8_0", compartmentId: "work", policyEpoch: 1, prefixHash: "w1" },
      data: new Uint8Array(1024).fill(0xcc),
      tokenCount: 300,
    });

    // Zero cross-compartment bleed
    expect(
      mgr.get({ modelId: "qwen3.5-9b", quantFormat: "q8_0", compartmentId: "work", policyEpoch: 1, prefixHash: "m1" }).hit,
    ).toBe(false);

    // Wire directly into `executeCryptographicErasure` for "medical"
    const erasure = await executeCryptographicErasure({
      compartmentId: "medical",
      reason: "test-shred-medical",
      surfaces: {
        hostRamKvTier: mgr,
        probeCowFilesystem: () => ({
          status: "none_detected",
          filesystemType: "ext4",
          mountPoint: "/",
          isCowFilesystem: false,
          detectedSnapshots: [],
          invalidationCommands: [],
          advisory: "ok",
        }),
      },
    });
    expect(erasure.receipt.surfaces.hostRamKvTier?.executed).toBe(true);
    expect(erasure.receipt.surfaces.hostRamKvTier?.evictedPages).toBe(2);
    expect(erasure.receipt.surfaces.hostRamKvTier?.zeroizedBytes).toBe(3072);
    expect(erasure.receipt.surfaces.hostRamKvTier?.residualNonZeroBytes).toBe(0);
    expect(mgr.listPagesForCompartment("medical")).toHaveLength(0);
    // "work" compartment untouched!
    expect(mgr.listPagesForCompartment("work")).toHaveLength(1);

    // Stale epoch 1 write for "medical" is hard-rejected after erasure bumped epoch to 2
    const staleWrite = mgr.put({
      key: { modelId: "qwen3.5-9b", quantFormat: "q8_0", compartmentId: "medical", policyEpoch: 1, prefixHash: "m3" },
      data: new Uint8Array(512).fill(0xdd),
      tokenCount: 128,
    });
    expect(staleWrite.stored).toBe(false);
    expect(staleWrite.reason).toContain("stale_policy_epoch");

    // Epoch bump on "work" immediately zeroizes & evicts all "work" pages
    const bump = mgr.bumpPolicyEpoch("work");
    expect(bump.evictedPages).toBe(1);
    expect(bump.residualNonZeroBytes).toBe(0);
    expect(mgr.listPagesForCompartment("work")).toHaveLength(0);
  });

  it("wires HostRamKvTierManager cleanly into ManagedLlamaServerBackend and ModelRouter", async () => {
    const kvMgr = new HostRamKvTierManager({ vramTierGb: 16, maxVramKvBytes: 4096, maxHostRamBytes: 8192 });
    const backend = new ManagedLlamaServerBackend({
      config: { enabled: false, modelPath: "" },
      hostRamKvTierManager: kvMgr,
    });
    const router = new ModelRouter({ hostRamKvTierManager: kvMgr });

    kvMgr.put({
      key: { modelId: "qwen3.5-9b", quantFormat: "q8_0", compartmentId: "finance", policyEpoch: 1, prefixHash: "f1" },
      data: new Uint8Array(1024).fill(0xee),
      tokenCount: 256,
    });
    expect(backend.hostRamKvTierStats().totalPageCount).toBe(1);
    expect(backend.resolveHostRamKvTierBudget(16).tier.vramTierGb).toBe(16);

    const receipt = router.evictCompartmentKvCache("finance", "owner-request");
    expect(receipt?.evictedPages).toBe(1);
    expect(receipt?.residualNonZeroBytes).toBe(0);
    expect(backend.hostRamKvTierStats().totalPageCount).toBe(0);

    // Stopping backend zeroizes any remaining cached pages
    kvMgr.put({
      key: { modelId: "qwen3.5-9b", quantFormat: "q8_0", compartmentId: "general", policyEpoch: 1, prefixHash: "g1" },
      data: new Uint8Array(1024).fill(0xff),
      tokenCount: 256,
    });
    await backend.stop();
    expect(backend.hostRamKvTierStats().totalPageCount).toBe(0);
  });

  it("blocks NaN/Infinity caps, invalid vramTierGb crashes, cross-compartment delimiter collisions, and evictAll stale-epoch resurrection", async () => {
    // 1. NaN / Infinity caps must fall back to finite preset caps, NEVER NaN / unbounded!
    const nanMgr = new HostRamKvTierManager({
      vramTierGb: 24 as unknown as 16, // non-standard tier normalizes cleanly without crash
      maxVramKvMiB: Number.NaN,
      maxHostRamMiB: Number.POSITIVE_INFINITY,
    });
    expect(nanMgr.vramTierGb).toBe(16);
    expect(Number.isFinite(nanMgr.maxVramKvBytes)).toBe(true);
    expect(Number.isFinite(nanMgr.maxHostRamBytes)).toBe(true);
    expect(nanMgr.maxVramKvBytes).toBe(VRAM_TIER_KV_BUDGETS[16].maxVramKvMiB * 1024 * 1024);
    expect(nanMgr.maxHostRamBytes).toBe(VRAM_TIER_KV_BUDGETS[16].defaultMaxHostRamMiB * 1024 * 1024);

    // 2. Ambiguous delimiter collision across DIFFERENT compartments must NEVER produce same key!
    const colA = {
      modelId: "a",
      quantFormat: "b|comp=secret",
      compartmentId: "x",
      policyEpoch: 1,
      prefixHash: "p1",
    };
    const colB = {
      modelId: "a",
      quantFormat: "b",
      compartmentId: "secret|comp=x",
      policyEpoch: 1,
      prefixHash: "p1",
    };
    expect(buildHostRamKvCanonicalKey(colA)).not.toBe(buildHostRamKvCanonicalKey(colB));

    const colMgr = new HostRamKvTierManager({ maxVramKvBytes: 8192, maxHostRamBytes: 16384 });
    expect(colMgr.put({ key: colA, data: new Uint8Array(512).fill(0x11), tokenCount: 64 }).stored).toBe(true);
    expect(colMgr.put({ key: colB, data: new Uint8Array(512).fill(0x22), tokenCount: 64 }).stored).toBe(true);
    expect(colMgr.stats().totalPageCount).toBe(2);
    expect(colMgr.get(colA).hit).toBe(true);
    expect(colMgr.get(colA).data?.[0]).toBe(0x11);
    expect(colMgr.get(colB).hit).toBe(true);
    expect(colMgr.get(colB).data?.[0]).toBe(0x22);

    // 3. Full erasure (`evictAll` via `executeCryptographicErasure` without `compartmentId`) bumps epoch so stale epoch-1 pages cannot resurrect!
    const fullErase = await executeCryptographicErasure({
      targetIds: ["all-kv"],
      reason: "full-erasure-no-compartment",
      surfaces: {
        hostRamKvTier: colMgr,
        probeCowFilesystem: () => ({
          status: "none_detected",
          filesystemType: "ext4",
          mountPoint: "/",
          isCowFilesystem: false,
          detectedSnapshots: [],
          invalidationCommands: [],
          advisory: "ok",
        }),
      },
    });
    expect(fullErase.receipt.surfaces.hostRamKvTier?.evictedPages).toBe(2);
    expect(fullErase.receipt.surfaces.hostRamKvTier?.bumpedEpoch).toBeGreaterThanOrEqual(2);
    expect(colMgr.getCompartmentEpoch("x")).toBeGreaterThanOrEqual(2);
    expect(colMgr.getCompartmentEpoch("work")).toBeGreaterThanOrEqual(2);
    const resurrect = colMgr.put({
      key: { modelId: "m", quantFormat: "q8_0", compartmentId: "work", policyEpoch: 1, prefixHash: "stale" },
      data: new Uint8Array(256).fill(0x99),
      tokenCount: 32,
    });
    expect(resurrect.stored).toBe(false);
    expect(resurrect.reason).toContain("stale_policy_epoch");
  });
});
