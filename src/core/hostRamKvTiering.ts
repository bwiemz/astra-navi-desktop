import { createHash } from "node:crypto";
import {
  negotiateKvCachePlan,
  type KvAndSpeculativeCapabilities,
  type KvCacheNegotiationPlan,
  type NegotiatedKvCacheType,
} from "./kvCompression.ts";
import { withoutSecrets } from "./secrets.ts";

/**
 * Phase v5.3 Track 2: `LMCache` / DSA / PLE Host-RAM KV Cache Tiering (`src/core/hostRamKvTiering.ts`).
 *
 * Extends Astra's KV-cache compression layer (`src/core/kvCompression.ts`) with a two-tier
 * VRAM + Host-RAM prefix cache manager (`HostRamKvTierManager`) supporting:
 * 1. Explicit VRAM-tier budgets (`8 GB`, `12 GB`, `16 GB`, `32 GB`) aligned with `LMCache`,
 *    DSA (DeepSeek Sparse Attention), and PLE (Per-Layer Embeddings) host-RAM spillover.
 * 2. Hard VRAM & Host-RAM cap enforcement (`maxVramKvMiB`, `maxHostRamMiB`) with deterministic
 *    priority + LRU demotion (`vram_hot -> host_ram_warm`) and eviction.
 * 3. **Strict Compartment Isolation & Cryptographic Zeroization:**
 *    - Every KV page key is cryptographically bound to `(modelId, quantFormat, compartmentId, policyEpoch, prefixHash)`.
 *    - Stale-epoch writes (`policyEpoch < currentEpoch`) are rejected fail-closed so erased KV pages
 *      can NEVER be resurrected.
 *    - Compartment erasure (`evictCompartment`) OR policy epoch bump (`bumpPolicyEpoch`) IMMEDIATELY
 *      zeroizes (`Uint8Array.fill(0)`) and evicts every VRAM and Host-RAM KV page for that compartment
 *      with verified `0` residual non-zero bytes and `0` residual compartment pages!
 *
 * Zero background timers, zero disk I/O, zero plaintext persistence.
 */

export const SUPPORTED_VRAM_TIERS_GB = [8, 12, 16, 32] as const;
export type VramTierGb = (typeof SUPPORTED_VRAM_TIERS_GB)[number];

export type HostRamOffloadStrategy =
  | "ple_aggressive"
  | "lmcache_balanced"
  | "dsa_hot_vram";

export interface VramTierKvBudget {
  readonly vramTierGb: VramTierGb;
  readonly maxVramKvMiB: number;
  readonly defaultMaxHostRamMiB: number;
  readonly preferredKeyType: NegotiatedKvCacheType;
  readonly preferredValueType: NegotiatedKvCacheType;
  readonly strategy: HostRamOffloadStrategy;
  readonly notes: string;
}

export const VRAM_TIER_KV_BUDGETS: Readonly<Record<VramTierGb, VramTierKvBudget>> = {
  8: {
    vramTierGb: 8,
    maxVramKvMiB: 1024,
    defaultMaxHostRamMiB: 4096,
    preferredKeyType: "q8_0",
    preferredValueType: "q4_0",
    strategy: "ple_aggressive",
    notes: "8 GB VRAM tier: aggressive PLE/LMCache host-RAM KV spillover with asymmetric q8_0/q4_0.",
  },
  12: {
    vramTierGb: 12,
    maxVramKvMiB: 2048,
    defaultMaxHostRamMiB: 6144,
    preferredKeyType: "q8_0",
    preferredValueType: "q4_0",
    strategy: "lmcache_balanced",
    notes: "12 GB VRAM tier: balanced LMCache warm host-RAM prefix tier with asymmetric q8_0/q4_0.",
  },
  16: {
    vramTierGb: 16,
    maxVramKvMiB: 3072,
    defaultMaxHostRamMiB: 8192,
    preferredKeyType: "q8_0",
    preferredValueType: "q4_0",
    strategy: "lmcache_balanced",
    notes: "16 GB VRAM tier: 3 GiB hot VRAM KV + 8 GiB warm LMCache host-RAM prefix tier.",
  },
  32: {
    vramTierGb: 32,
    maxVramKvMiB: 8192,
    defaultMaxHostRamMiB: 16384,
    preferredKeyType: "q8_0",
    preferredValueType: "q8_0",
    strategy: "dsa_hot_vram",
    notes: "32 GB VRAM tier: DSA-optimized large hot VRAM pool + 16 GiB warm host-RAM prefix tier.",
  },
};

export type KvPagePriority = "pinned_system" | "high" | "normal" | "low";

const PRIORITY_RANK: Readonly<Record<KvPagePriority, number>> = {
  low: 0,
  normal: 1,
  high: 2,
  pinned_system: 3,
};

export type KvPageResidence = "vram_hot" | "host_ram_warm";

export interface HostRamKvKey {
  readonly modelId: string;
  readonly quantFormat: string;
  readonly compartmentId: string;
  readonly policyEpoch: number;
  readonly prefixHash: string;
}

export interface HostRamKvPageMetadata {
  readonly canonicalKey: string;
  readonly key: HostRamKvKey;
  readonly byteLength: number;
  readonly tokenCount: number;
  readonly priority: KvPagePriority;
  readonly residence: KvPageResidence;
  readonly createdAtMs: number;
  readonly lastAccessSeq: number;
}

export interface HostRamKvPutResult {
  readonly stored: boolean;
  readonly canonicalKey: string;
  readonly residence?: KvPageResidence;
  readonly demotedToHostRam: number;
  readonly evictedCount: number;
  readonly zeroizedBytes: number;
  readonly reason?: string;
}

export interface HostRamKvLookupResult {
  readonly hit: boolean;
  readonly residence?: KvPageResidence;
  readonly promotedToVram?: boolean;
  readonly data?: Uint8Array;
  readonly metadata?: HostRamKvPageMetadata;
  readonly missReason?: string;
}

export interface HostRamKvCompartmentEvictionReceipt {
  readonly compartmentId: string;
  readonly evictedPages: number;
  readonly zeroizedBytes: number;
  readonly residualNonZeroBytes: number;
  readonly previousPolicyEpoch: number;
  readonly newPolicyEpoch: number;
  readonly reason: string;
}

export interface HostRamKvTierStats {
  readonly vramTierGb: VramTierGb;
  readonly strategy: HostRamOffloadStrategy;
  readonly maxVramKvBytes: number;
  readonly maxHostRamBytes: number;
  readonly vramUsedBytes: number;
  readonly hostRamUsedBytes: number;
  readonly vramPageCount: number;
  readonly hostRamPageCount: number;
  readonly totalPageCount: number;
  readonly vramHits: number;
  readonly hostRamHits: number;
  readonly misses: number;
  readonly demotionsToHostRam: number;
  readonly lruEvictions: number;
  readonly compartmentZeroizations: number;
  readonly totalZeroizedBytes: number;
}

interface StoredKvPage {
  readonly canonicalKey: string;
  readonly key: HostRamKvKey;
  readonly data: Uint8Array;
  readonly tokenCount: number;
  readonly priority: KvPagePriority;
  residence: KvPageResidence;
  readonly createdAtMs: number;
  lastAccessSeq: number;
}

const MIB = 1024 * 1024;

/** Maps detected GPU VRAM (GB) to the matching supported VRAM tier (`8 | 12 | 16 | 32`). */
export function selectVramTierGb(detectedVramGb: number): VramTierGb {
  if (!Number.isFinite(detectedVramGb) || detectedVramGb <= 10) return 8;
  if (detectedVramGb <= 14) return 12;
  if (detectedVramGb <= 24) return 16;
  return 32;
}

/**
 * Resolves the combined `kvCompression.ts` + Host-RAM KV Tiering budget plan for a GPU VRAM tier.
 */
export function resolveVramTierBudget(input: {
  vramGb: number;
  contextSize?: number;
  flashAttention?: boolean;
  maxHostRamMiB?: number;
  maxVramKvMiB?: number;
  capabilities?: Partial<KvAndSpeculativeCapabilities> | null;
  preferTurboQuant?: boolean;
}): {
  readonly tier: VramTierKvBudget;
  readonly maxVramKvMiB: number;
  readonly maxHostRamMiB: number;
  readonly kvPlan: KvCacheNegotiationPlan;
} {
  const tierKey = selectVramTierGb(input.vramGb);
  const tier = VRAM_TIER_KV_BUDGETS[tierKey];
  const maxVramKvMiB =
    input.maxVramKvMiB !== undefined && Number.isFinite(input.maxVramKvMiB) && input.maxVramKvMiB > 0
      ? Math.max(1, Math.trunc(input.maxVramKvMiB))
      : tier.maxVramKvMiB;
  const maxHostRamMiB =
    input.maxHostRamMiB !== undefined && Number.isFinite(input.maxHostRamMiB) && input.maxHostRamMiB > 0
      ? Math.max(1, Math.trunc(input.maxHostRamMiB))
      : tier.defaultMaxHostRamMiB;

  const kvPlan = negotiateKvCachePlan({
    contextSize: input.contextSize ?? 32_768,
    flashAttention: input.flashAttention ?? true,
    capabilities: input.capabilities ?? null,
    preferTurboQuant: input.preferTurboQuant === true,
    asymmetricKv: tier.preferredKeyType !== tier.preferredValueType,
    requestedKeyType: tier.preferredKeyType,
    requestedValueType: tier.preferredValueType,
  });

  return { tier, maxVramKvMiB, maxHostRamMiB, kvPlan };
}

/**
 * Computes a collision-resistant SHA-256 canonical cache key strictly binding
 * `(modelId, quantFormat, compartmentId, policyEpoch, prefixHash)`.
 */
export function buildHostRamKvCanonicalKey(key: HostRamKvKey): string {
  const modelId = key.modelId.trim();
  const quantFormat = key.quantFormat.trim().toLowerCase();
  const compartmentId = key.compartmentId.trim();
  const prefixHash = key.prefixHash.trim().toLowerCase();
  if (
    !modelId ||
    !quantFormat ||
    !compartmentId ||
    !prefixHash ||
    typeof key.policyEpoch !== "number" ||
    !Number.isInteger(key.policyEpoch) ||
    key.policyEpoch < 1
  ) {
    throw new Error(
      "HostRamKvKey requires non-empty modelId, quantFormat, compartmentId, prefixHash, and integer policyEpoch >= 1.",
    );
  }
  const policyEpoch = key.policyEpoch;
  return createHash("sha256")
    .update(
      JSON.stringify(["astra-kv-v53", modelId, quantFormat, compartmentId, policyEpoch, prefixHash]),
      "utf8",
    )
    .digest("hex");
}

function zeroizeBufferInPlace(buf: Uint8Array): { zeroizedBytes: number; residualNonZeroBytes: number } {
  const len = buf.byteLength;
  buf.fill(0);
  let residual = 0;
  for (let i = 0; i < len; i += 1) {
    if (buf[i] !== 0) residual += 1;
  }
  return { zeroizedBytes: len, residualNonZeroBytes: residual };
}

export interface HostRamKvTierManagerOptions {
  /** Target VRAM tier (`8`, `12`, `16`, or `32` GB). Defaults to `16`. */
  readonly vramTierGb?: VramTierGb;
  /** Optional explicit VRAM KV pool cap in MiB (or bytes via `maxVramKvBytes` for fine-grained tests). */
  readonly maxVramKvMiB?: number;
  readonly maxVramKvBytes?: number;
  /** Hard Host-RAM KV cache cap in MiB (or bytes via `maxHostRamBytes` for fine-grained tests). */
  readonly maxHostRamMiB?: number;
  readonly maxHostRamBytes?: number;
  readonly now?: () => number;
}

/**
 * `LMCache` / DSA / PLE two-tier VRAM + Host-RAM KV Prefix Cache Manager with strict
 * `(modelId, quantFormat, compartmentId, policyEpoch)` isolation and instant zeroization.
 */
export class HostRamKvTierManager {
  readonly vramTierGb: VramTierGb;
  readonly strategy: HostRamOffloadStrategy;
  readonly maxVramKvBytes: number;
  readonly maxHostRamBytes: number;

  private readonly now: () => number;
  private readonly pages = new Map<string, StoredKvPage>();
  private readonly compartmentEpochs = new Map<string, number>();
  private globalMinEpoch = 1;

  private vramUsedBytes = 0;
  private hostRamUsedBytes = 0;
  private accessCounter = 0;

  private vramHits = 0;
  private hostRamHits = 0;
  private misses = 0;
  private demotionsToHostRam = 0;
  private lruEvictions = 0;
  private compartmentZeroizations = 0;
  private totalZeroizedBytes = 0;

  constructor(options: HostRamKvTierManagerOptions = {}) {
    const tierKey = selectVramTierGb(options.vramTierGb ?? 16);
    const preset = VRAM_TIER_KV_BUDGETS[tierKey];
    this.vramTierGb = tierKey;
    this.strategy = preset.strategy;
    const resolvedVramMiB =
      typeof options.maxVramKvMiB === "number" &&
      Number.isFinite(options.maxVramKvMiB) &&
      options.maxVramKvMiB > 0
        ? Math.max(1, Math.trunc(options.maxVramKvMiB))
        : preset.maxVramKvMiB;
    const resolvedHostRamMiB =
      typeof options.maxHostRamMiB === "number" &&
      Number.isFinite(options.maxHostRamMiB) &&
      options.maxHostRamMiB > 0
        ? Math.max(1, Math.trunc(options.maxHostRamMiB))
        : preset.defaultMaxHostRamMiB;

    this.maxVramKvBytes =
      typeof options.maxVramKvBytes === "number" &&
      Number.isFinite(options.maxVramKvBytes) &&
      options.maxVramKvBytes > 0
        ? Math.trunc(options.maxVramKvBytes)
        : resolvedVramMiB * MIB;
    this.maxHostRamBytes =
      typeof options.maxHostRamBytes === "number" &&
      Number.isFinite(options.maxHostRamBytes) &&
      options.maxHostRamBytes > 0
        ? Math.trunc(options.maxHostRamBytes)
        : resolvedHostRamMiB * MIB;
    this.now = options.now ?? (() => Date.now());
  }

  /** Returns the current active policy epoch for `compartmentId` (starts at `1`, monotonically bumped on erasure/evictAll). */
  getCompartmentEpoch(compartmentId: string): number {
    const clean = compartmentId.trim();
    return Math.max(this.globalMinEpoch, this.compartmentEpochs.get(clean) ?? 1);
  }

  /** Lists active page metadata (never exposes raw tensor bytes). */
  listPagesForCompartment(compartmentId: string): HostRamKvPageMetadata[] {
    const clean = compartmentId.trim();
    const out: HostRamKvPageMetadata[] = [];
    for (const page of this.pages.values()) {
      if (page.key.compartmentId === clean) {
        out.push(this.toMetadata(page));
      }
    }
    return out;
  }

  private toMetadata(page: StoredKvPage): HostRamKvPageMetadata {
    return {
      canonicalKey: page.canonicalKey,
      key: { ...page.key },
      byteLength: page.data.byteLength,
      tokenCount: page.tokenCount,
      priority: page.priority,
      residence: page.residence,
      createdAtMs: page.createdAtMs,
      lastAccessSeq: page.lastAccessSeq,
    };
  }

  private pickEvictionCandidate(
    residence: KvPageResidence,
    excludeKey?: string,
  ): StoredKvPage | null {
    let victim: StoredKvPage | null = null;
    for (const page of this.pages.values()) {
      if (page.residence !== residence) continue;
      if (excludeKey && page.canonicalKey === excludeKey) continue;
      if (!victim) {
        victim = page;
        continue;
      }
      const pRank = PRIORITY_RANK[page.priority];
      const vRank = PRIORITY_RANK[victim.priority];
      if (pRank < vRank || (pRank === vRank && page.lastAccessSeq < victim.lastAccessSeq)) {
        victim = page;
      }
    }
    return victim;
  }

  private removeAndZeroizePage(page: StoredKvPage): { zeroizedBytes: number; residualNonZeroBytes: number } {
    this.pages.delete(page.canonicalKey);
    if (page.residence === "vram_hot") {
      this.vramUsedBytes = Math.max(0, this.vramUsedBytes - page.data.byteLength);
    } else {
      this.hostRamUsedBytes = Math.max(0, this.hostRamUsedBytes - page.data.byteLength);
    }
    const z = zeroizeBufferInPlace(page.data);
    this.totalZeroizedBytes += z.zeroizedBytes;
    return z;
  }

  private enforceHostRamCap(
    requiredFreeBytes: number,
    excludeKey?: string,
  ): { evictedCount: number; zeroizedBytes: number } {
    let evictedCount = 0;
    let zeroizedBytes = 0;
    while (this.hostRamUsedBytes + requiredFreeBytes > this.maxHostRamBytes) {
      const victim = this.pickEvictionCandidate("host_ram_warm", excludeKey);
      if (!victim) break;
      const z = this.removeAndZeroizePage(victim);
      evictedCount += 1;
      zeroizedBytes += z.zeroizedBytes;
      this.lruEvictions += 1;
    }
    return { evictedCount, zeroizedBytes };
  }

  private demoteVramPagesToFit(
    requiredFreeVramBytes: number,
    excludeKey?: string,
  ): { demotedToHostRam: number; evictedCount: number; zeroizedBytes: number } {
    let demotedToHostRam = 0;
    let evictedCount = 0;
    let zeroizedBytes = 0;
    while (this.vramUsedBytes + requiredFreeVramBytes > this.maxVramKvBytes) {
      const victim = this.pickEvictionCandidate("vram_hot", excludeKey);
      if (!victim) break;
      const len = victim.data.byteLength;
      if (len <= this.maxHostRamBytes) {
        const freed = this.enforceHostRamCap(len, victim.canonicalKey);
        evictedCount += freed.evictedCount;
        zeroizedBytes += freed.zeroizedBytes;
        this.vramUsedBytes = Math.max(0, this.vramUsedBytes - len);
        victim.residence = "host_ram_warm";
        this.hostRamUsedBytes += len;
        demotedToHostRam += 1;
        this.demotionsToHostRam += 1;
      } else {
        const z = this.removeAndZeroizePage(victim);
        evictedCount += 1;
        zeroizedBytes += z.zeroizedBytes;
        this.lruEvictions += 1;
      }
    }
    return { demotedToHostRam, evictedCount, zeroizedBytes };
  }

  /**
   * Stores a KV prefix page strictly keyed by `(modelId, quantFormat, compartmentId, policyEpoch, prefixHash)`.
   * Rejects stale epochs fail-closed, copies input bytes so callers cannot mutate cached tensors,
   * and enforces both `maxVramKvBytes` and `maxHostRamBytes` via priority + LRU demotion/eviction.
   */
  put(input: {
    key: HostRamKvKey;
    data: Uint8Array;
    tokenCount: number;
    priority?: KvPagePriority;
    preferredTier?: KvPageResidence;
  }): HostRamKvPutResult {
    const canonicalKey = buildHostRamKvCanonicalKey(input.key);
    const compartmentId = input.key.compartmentId.trim();
    const currentEpoch = this.getCompartmentEpoch(compartmentId);
    const requestedEpoch = Math.trunc(input.key.policyEpoch);

    if (requestedEpoch < currentEpoch) {
      return {
        stored: false,
        canonicalKey,
        demotedToHostRam: 0,
        evictedCount: 0,
        zeroizedBytes: 0,
        reason: `stale_policy_epoch: compartment "${compartmentId}" is at epoch ${currentEpoch}, refused stale epoch ${requestedEpoch}.`,
      };
    }
    if (requestedEpoch > currentEpoch) {
      // Advancing epoch automatically purges older-epoch pages for this compartment first!
      this.bumpPolicyEpoch(compartmentId, requestedEpoch, "put_epoch_advance");
    }

    const byteLength = input.data.byteLength;
    if (byteLength === 0) {
      return {
        stored: false,
        canonicalKey,
        demotedToHostRam: 0,
        evictedCount: 0,
        zeroizedBytes: 0,
        reason: "empty_kv_page",
      };
    }

    const targetTier: KvPageResidence =
      input.preferredTier ??
      (byteLength <= this.maxVramKvBytes ? "vram_hot" : "host_ram_warm");

    if (targetTier === "host_ram_warm" && byteLength > this.maxHostRamBytes) {
      return {
        stored: false,
        canonicalKey,
        demotedToHostRam: 0,
        evictedCount: 0,
        zeroizedBytes: 0,
        reason: `page_exceeds_host_ram_cap: ${byteLength} bytes > maxHostRamBytes ${this.maxHostRamBytes}.`,
      };
    }
    if (targetTier === "vram_hot" && byteLength > this.maxVramKvBytes && byteLength > this.maxHostRamBytes) {
      return {
        stored: false,
        canonicalKey,
        demotedToHostRam: 0,
        evictedCount: 0,
        zeroizedBytes: 0,
        reason: `page_exceeds_tier_caps: ${byteLength} bytes exceeds both VRAM (${this.maxVramKvBytes}) and Host-RAM (${this.maxHostRamBytes}) caps.`,
      };
    }

    let demotedToHostRam = 0;
    let evictedCount = 0;
    let zeroizedBytes = 0;

    // Replace any existing identical canonicalKey cleanly (zeroizing old buffer).
    const existing = this.pages.get(canonicalKey);
    if (existing) {
      const z = this.removeAndZeroizePage(existing);
      zeroizedBytes += z.zeroizedBytes;
    }

    const finalTier: KvPageResidence =
      targetTier === "vram_hot" && byteLength <= this.maxVramKvBytes
        ? "vram_hot"
        : "host_ram_warm";

    if (finalTier === "vram_hot") {
      const demoted = this.demoteVramPagesToFit(byteLength);
      demotedToHostRam += demoted.demotedToHostRam;
      evictedCount += demoted.evictedCount;
      zeroizedBytes += demoted.zeroizedBytes;
    } else {
      const freed = this.enforceHostRamCap(byteLength);
      evictedCount += freed.evictedCount;
      zeroizedBytes += freed.zeroizedBytes;
    }

    const copied = new Uint8Array(byteLength);
    copied.set(input.data);
    this.accessCounter += 1;

    const storedPage: StoredKvPage = {
      canonicalKey,
      key: {
        modelId: input.key.modelId.trim(),
        quantFormat: input.key.quantFormat.trim().toLowerCase(),
        compartmentId,
        policyEpoch: requestedEpoch,
        prefixHash: input.key.prefixHash.trim().toLowerCase(),
      },
      data: copied,
      tokenCount: Math.max(0, Math.trunc(input.tokenCount)),
      priority: input.priority ?? "normal",
      residence: finalTier,
      createdAtMs: this.now(),
      lastAccessSeq: this.accessCounter,
    };

    this.pages.set(canonicalKey, storedPage);
    if (finalTier === "vram_hot") {
      this.vramUsedBytes += byteLength;
    } else {
      this.hostRamUsedBytes += byteLength;
    }

    return {
      stored: true,
      canonicalKey,
      residence: finalTier,
      demotedToHostRam,
      evictedCount,
      zeroizedBytes,
    };
  }

  /**
   * Looks up a KV prefix page strictly matching `(modelId, quantFormat, compartmentId, policyEpoch, prefixHash)`.
   * Guarantees zero cross-compartment, cross-model, cross-quant, or stale-epoch leakage.
   */
  get(
    key: HostRamKvKey,
    options: { promoteToVram?: boolean } = {},
  ): HostRamKvLookupResult {
    let canonicalKey: string;
    try {
      canonicalKey = buildHostRamKvCanonicalKey(key);
    } catch (err) {
      this.misses += 1;
      return { hit: false, missReason: err instanceof Error ? err.message : String(err) };
    }

    const compartmentId = key.compartmentId.trim();
    const currentEpoch = this.getCompartmentEpoch(compartmentId);
    if (Math.trunc(key.policyEpoch) < currentEpoch) {
      this.misses += 1;
      return {
        hit: false,
        missReason: `stale_policy_epoch: requested ${key.policyEpoch} < active ${currentEpoch}`,
      };
    }

    const page = this.pages.get(canonicalKey);
    if (!page) {
      this.misses += 1;
      return { hit: false, missReason: "not_found" };
    }

    // Defense-in-depth exact tuple check preventing any hash/compartment/prefix bleed.
    if (
      page.key.compartmentId !== compartmentId ||
      page.key.modelId !== key.modelId.trim() ||
      page.key.quantFormat !== key.quantFormat.trim().toLowerCase() ||
      page.key.prefixHash !== key.prefixHash.trim().toLowerCase() ||
      page.key.policyEpoch !== Math.trunc(key.policyEpoch) ||
      page.key.policyEpoch < currentEpoch
    ) {
      this.misses += 1;
      return { hit: false, missReason: "compartment_or_epoch_mismatch" };
    }

    this.accessCounter += 1;
    page.lastAccessSeq = this.accessCounter;

    let promotedToVram = false;
    if (page.residence === "vram_hot") {
      this.vramHits += 1;
    } else {
      this.hostRamHits += 1;
      if (options.promoteToVram === true && page.data.byteLength <= this.maxVramKvBytes) {
        this.demoteVramPagesToFit(page.data.byteLength, page.canonicalKey);
        this.hostRamUsedBytes = Math.max(0, this.hostRamUsedBytes - page.data.byteLength);
        page.residence = "vram_hot";
        this.vramUsedBytes += page.data.byteLength;
        promotedToVram = true;
      }
    }

    // Return a defensive copy so caller mutation never corrupts cached pages.
    const outCopy = new Uint8Array(page.data.byteLength);
    outCopy.set(page.data);

    return {
      hit: true,
      residence: page.residence,
      promotedToVram,
      data: outCopy,
      metadata: this.toMetadata(page),
    };
  }

  /**
   * Immediately zeroizes (`fill(0)`) and evicts ALL VRAM + Host-RAM KV pages belonging to
   * `compartmentId`, and bumps its `policyEpoch` by 1 so stale pages cannot resurrect.
   */
  evictCompartment(
    compartmentId: string,
    reason = "compartment_erasure",
  ): HostRamKvCompartmentEvictionReceipt {
    const clean = compartmentId.trim();
    const previousPolicyEpoch = this.getCompartmentEpoch(clean);
    const newPolicyEpoch = previousPolicyEpoch + 1;
    this.compartmentEpochs.set(clean, newPolicyEpoch);

    let evictedPages = 0;
    let zeroizedBytes = 0;
    let residualNonZeroBytes = 0;

    for (const page of [...this.pages.values()]) {
      if (page.key.compartmentId !== clean) continue;
      const z = this.removeAndZeroizePage(page);
      evictedPages += 1;
      zeroizedBytes += z.zeroizedBytes;
      residualNonZeroBytes += z.residualNonZeroBytes;
    }

    this.compartmentZeroizations += 1;
    return {
      compartmentId: clean,
      evictedPages,
      zeroizedBytes,
      residualNonZeroBytes,
      previousPolicyEpoch,
      newPolicyEpoch,
      reason: withoutSecrets(reason).slice(0, 160),
    };
  }

  /**
   * Atomically advances `compartmentId`'s `policyEpoch` and immediately zeroizes + evicts
   * every KV page belonging to `compartmentId` with `policyEpoch < newPolicyEpoch`.
   */
  bumpPolicyEpoch(
    compartmentId: string,
    nextEpoch?: number,
    reason = "policy_epoch_bump",
  ): HostRamKvCompartmentEvictionReceipt {
    const clean = compartmentId.trim();
    const previousPolicyEpoch = this.getCompartmentEpoch(clean);
    const newPolicyEpoch =
      nextEpoch !== undefined && Number.isInteger(nextEpoch) && nextEpoch > previousPolicyEpoch
        ? nextEpoch
        : previousPolicyEpoch + 1;
    this.compartmentEpochs.set(clean, newPolicyEpoch);

    let evictedPages = 0;
    let zeroizedBytes = 0;
    let residualNonZeroBytes = 0;

    for (const page of [...this.pages.values()]) {
      if (page.key.compartmentId !== clean) continue;
      if (page.key.policyEpoch < newPolicyEpoch) {
        const z = this.removeAndZeroizePage(page);
        evictedPages += 1;
        zeroizedBytes += z.zeroizedBytes;
        residualNonZeroBytes += z.residualNonZeroBytes;
      }
    }

    this.compartmentZeroizations += 1;
    return {
      compartmentId: clean,
      evictedPages,
      zeroizedBytes,
      residualNonZeroBytes,
      previousPolicyEpoch,
      newPolicyEpoch,
      reason: withoutSecrets(reason).slice(0, 160),
    };
  }

  /**
   * Zeroizes and evicts EVERY KV page across both VRAM and Host-RAM tiers AND bumps all
   * tracked compartment epochs plus the global minimum epoch floor so pre-erasure pages
   * cannot resurrect under stale epochs.
   */
  evictAll(reason = "evict_all"): {
    readonly evictedPages: number;
    readonly zeroizedBytes: number;
    readonly residualNonZeroBytes: number;
    readonly newGlobalMinEpoch: number;
    readonly reason: string;
  } {
    let evictedPages = 0;
    let zeroizedBytes = 0;
    let residualNonZeroBytes = 0;

    let maxSeenEpoch = this.globalMinEpoch;
    for (const epoch of this.compartmentEpochs.values()) {
      if (epoch > maxSeenEpoch) maxSeenEpoch = epoch;
    }

    const touchedCompartments = new Set<string>(this.compartmentEpochs.keys());
    for (const page of [...this.pages.values()]) {
      touchedCompartments.add(page.key.compartmentId);
      if (page.key.policyEpoch > maxSeenEpoch) maxSeenEpoch = page.key.policyEpoch;
      const z = this.removeAndZeroizePage(page);
      evictedPages += 1;
      zeroizedBytes += z.zeroizedBytes;
      residualNonZeroBytes += z.residualNonZeroBytes;
    }

    const nextGlobalEpoch = maxSeenEpoch + 1;
    this.globalMinEpoch = nextGlobalEpoch;
    for (const comp of touchedCompartments) {
      const prev = this.compartmentEpochs.get(comp) ?? 1;
      this.compartmentEpochs.set(comp, Math.max(prev + 1, nextGlobalEpoch));
    }

    this.vramUsedBytes = 0;
    this.hostRamUsedBytes = 0;
    return {
      evictedPages,
      zeroizedBytes,
      residualNonZeroBytes,
      newGlobalMinEpoch: nextGlobalEpoch,
      reason: withoutSecrets(reason).slice(0, 160),
    };
  }

  stats(): HostRamKvTierStats {
    let vramPageCount = 0;
    let hostRamPageCount = 0;
    for (const p of this.pages.values()) {
      if (p.residence === "vram_hot") vramPageCount += 1;
      else hostRamPageCount += 1;
    }
    return {
      vramTierGb: this.vramTierGb,
      strategy: this.strategy,
      maxVramKvBytes: this.maxVramKvBytes,
      maxHostRamBytes: this.maxHostRamBytes,
      vramUsedBytes: this.vramUsedBytes,
      hostRamUsedBytes: this.hostRamUsedBytes,
      vramPageCount,
      hostRamPageCount,
      totalPageCount: this.pages.size,
      vramHits: this.vramHits,
      hostRamHits: this.hostRamHits,
      misses: this.misses,
      demotionsToHostRam: this.demotionsToHostRam,
      lruEvictions: this.lruEvictions,
      compartmentZeroizations: this.compartmentZeroizations,
      totalZeroizedBytes: this.totalZeroizedBytes,
    };
  }
}
