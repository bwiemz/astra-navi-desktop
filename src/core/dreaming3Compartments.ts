import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { EncryptedStore } from "./encryptedStore.ts";
import { writeFileDurably } from "./durableFile.ts";
import { SealedDocument } from "./sealedFile.ts";
import { withoutSecrets } from "./secrets.ts";
import {
  DREAMING3_ADAPTER_KINDS,
  DREAMING3_ALLOWED_DOMAINS,
  DREAMING3_SAFETY_GATE_RUNS,
  DREAMING3_SMF_SLOT_COUNT,
  DREAMING3_SMF_TOP_K,
  Dreaming3DurableUnAuditReceiptSchema,
  Dreaming3Error,
  Dreaming3PersistedStateSchema,
  FORBIDDEN_PERSONAL_TAGS,
  SAFE_COMPARTMENT_ID_RE,
  type Dreaming3CompartmentRecord,
  type Dreaming3PersistedState,
} from "./dreaming3Compartments/constants.ts";
import { createDefaultDreaming3LocalRunnerImpl } from "./dreaming3Compartments/localRunner.ts";
import {
  assertIsolatedBaseOnlyTrainingImpl,
  evaluateDreaming3RecordAdmissionImpl,
  inspectDreaming3MinjaFilterImpl,
  inspectDreaming3PersonalFactFilterImpl,
} from "./dreaming3Compartments/filters.ts";
import {
  computeFrozenBaseWeights,
  deserializeSmfAdapterBinary,
  quantizeDequantizeFaRaQInt4,
  roundToBf16,
  runDurableUnInt4RecoveryProbeImpl,
  serializeSmfAdapterBinary,
  trainIsolatedSmfAdapterTensorImpl,
} from "./dreaming3Compartments/smfTensor.ts";
import {
  CbpPlasticityGuardImpl,
  adapterFileNameFor,
  evaluateDreaming3ThreeRunSafetyGateImpl,
  zeroizeAndUnlinkAdapterFile,
} from "./dreaming3Compartments/cbpAndSafety.ts";
import type {
  CbpCycleMetrics,
  CbpPlasticityGuardOptions,
  CbpPlasticitySummary,
  Dreaming3AdapterKind,
  Dreaming3AdapterManifest,
  Dreaming3CandidateInput,
  Dreaming3CompartmentManagerOptions,
  Dreaming3Domain,
  Dreaming3DurableUnAuditReceipt,
  Dreaming3ErasureResult,
  Dreaming3ErrorCode,
  Dreaming3FilterVerdict,
  Dreaming3LocalRunnerProbe,
  Dreaming3LocalSubprocessRunner,
  Dreaming3LocalTrainInvocation,
  Dreaming3LocalTrainOutput,
  Dreaming3SafetyRunScores,
  Dreaming3SourceRecord,
  Dreaming3StatusSnapshot,
  Dreaming3ThreeRunSafetyGateResult,
  DurableUnInt4ProbeResult,
  IsolatedBaseTrainingCheckInput,
  SmfSparseAdapterTensor,
} from "./dreaming3Compartments/types.ts";

export type {
  CbpCycleMetrics,
  CbpPlasticityGuardOptions,
  CbpPlasticitySummary,
  Dreaming3AdapterKind,
  Dreaming3AdapterManifest,
  Dreaming3CandidateInput,
  Dreaming3CompartmentManagerOptions,
  Dreaming3Domain,
  Dreaming3DurableUnAuditReceipt,
  Dreaming3ErasureResult,
  Dreaming3ErrorCode,
  Dreaming3FilterVerdict,
  Dreaming3LocalRunnerProbe,
  Dreaming3LocalSubprocessRunner,
  Dreaming3LocalTrainInvocation,
  Dreaming3LocalTrainOutput,
  Dreaming3SafetyRunScores,
  Dreaming3SourceRecord,
  Dreaming3StatusSnapshot,
  Dreaming3ThreeRunSafetyGateResult,
  DurableUnInt4ProbeResult,
  IsolatedBaseTrainingCheckInput,
  SmfSparseAdapterTensor,
};

export {
  DREAMING3_ALLOWED_DOMAINS,
  DREAMING3_ADAPTER_KINDS,
  DREAMING3_SAFETY_GATE_RUNS,
  DREAMING3_SMF_SLOT_COUNT,
  DREAMING3_SMF_TOP_K,
  Dreaming3Error,
  computeFrozenBaseWeights,
  quantizeDequantizeFaRaQInt4,
  roundToBf16,
  serializeSmfAdapterBinary,
  deserializeSmfAdapterBinary,
};

/**
 * Phase v5.4 Track 1 — Opt-In Dreaming 3.0 Compartmentalized Wipeable Adapters
 * (`SMF` arXiv:2510.15103 / `LoRA`) obeying all 3 `DurableUn` (arXiv:2605.02196)
 * Exact-Deletion Rules, Continual Backprop (CBP) Plasticity Guards, SA-4 MINJA
 * Poisoning Filter, and 3-Run Kill-Criterion Auto-Rollback.
 *
 * Security & exact-deletion invariants (strictly fail-closed):
 * 1. Opt-in ONLY (`DREAMING3_ENABLED_BY_DEFAULT = false`): dormant with zero disk/GPU
 *    activity until explicitly enabled with `captainOptIn: true`.
 * 2. Skills & Style ONLY (`domain: "skill" | "style"`): ALL personal facts, PII,
 *    credentials, medical/financial/biographical statements remain strictly symbolic in
 *    `MemoryOs` / `HerStore` (`DREAMING3_PERSONAL_FACT_REJECTED`).
 * 3. SA-4 MINJA Poisoning Filter: hard-rejects tainted provenance, hidden Unicode,
 *    MINJA bridging steps, progressive-shortening triggers, hidden canary instructions,
 *    and poisoned system/tool overrides (`DREAMING3_MINJA_POISON_REJECTED`).
 * 4. Exact-Deletion Rule 1 (Isolated Base-Only Training): every compartment adapter
 *    trains strictly from the frozen base model SHA-256 (`mountedAdapters: []`) + ONLY
 *    its own clean records (`DREAMING3_CROSS_COMPARTMENT_MOUNT_BLOCKED`).
 * 5. Exact-Deletion Rule 2 (Disposable Cache + Full Compartment Retrain): encrypted
 *    source records in `dreaming3-compartments.enc` remain the single source of truth;
 *    deleting ANY single record immediately zero-overwrites (`Buffer.fill(0)`) & unlinks
 *    the compartment adapter file(s), bumps the compartment epoch, and retrains cleanly
 *    from the frozen base on remaining clean records only -> `|Delta log p| === 0.0` under
 *    both BF16 and `FA-RA-Q-INT4` recovery probes.
 * 6. Exact-Deletion Rule 3 (Widened Erasure Cascade): implements `shredForErasureCascade`
 *    wired into `executeCryptographicErasure()` (`surface: dreaming3Adapters`).
 * 7. CBP Plasticity Guard: tracks dormant/saturated sparse memory slots across sequential
 *    cycles and reinitializes dormant capacity cleanly, enforcing `<= 15%` skill forgetting
 *    across 10 sequential continual adaptation cycles.
 * 8. Kill-Criterion Auto-Rollback: immediately zeroizes adapters and latches
 *    `dreaming3Disabled = true` on any 3-run base safety regression (strict `Number.isFinite`),
 *    cross-compartment leak, MINJA canary recall, or forgetting/residual breach.
 */

export const DREAMING3_ENABLED_BY_DEFAULT = false as const;

/** Sealed Dreaming 3.0 clean source store & compartment ledger inside `dataDir`. */
export const DREAMING3_COMPARTMENTS_SEALED_FILE = "dreaming3-compartments.enc" as const;

/** Disposable binary SMF/LoRA adapter cache directory inside `dataDir` (zero plaintext JSON). */
export const DREAMING3_ADAPTERS_DIR_NAME = "dreaming3-adapters" as const;

/** Maximum tolerated skill forgetting ratio across 10 continual cycles (`<= 15%`). */
export const DREAMING3_MAX_FORGETTING_RATIO = 0.15 as const;

/** Hard VRAM ceiling for local Dreaming 3.0 QLoRA compartment training (Decision 1 kill-criterion). */
export const DREAMING3_VRAM_BUDGET_GB = 16.0 as const;

/**
 * Default local subprocess runner invoking `scripts/dreaming3-qlora-durableun.py` via
 * `child_process.execFile` (no shell interpolation, strict arg vector).
 */
export function createDefaultDreaming3LocalRunner(options: {
  readonly scriptPath?: string;
  readonly pythonBin?: string;
  readonly pythonPath?: string | null;
  readonly timeoutMs?: number;
} = {}): Dreaming3LocalSubprocessRunner {
  return createDefaultDreaming3LocalRunnerImpl(options);
}

/**
 * Hard Personal-Fact / PII exclusion filter for Dreaming 3.0.
 * ALL personal facts remain strictly in symbolic retrieval (`MemoryOs` / `HerStore`).
 */
export function inspectDreaming3PersonalFactFilter(
  candidate: Dreaming3CandidateInput,
): Dreaming3FilterVerdict {
  return inspectDreaming3PersonalFactFilterImpl(candidate);
}

/**
 * SA-4 MINJA Poisoning Filter: detects & blocks tainted provenance, hidden Unicode,
 * `detectMemoryPoisoning` hits, MINJA bridging steps, progressive-shortening triggers,
 * hidden canary instructions, and poisoned system/tool overrides before admission.
 */
export function inspectDreaming3MinjaFilter(
  candidate: Dreaming3CandidateInput,
  options: { includeMemoryPoisoning?: boolean } = {},
): Dreaming3FilterVerdict {
  return inspectDreaming3MinjaFilterImpl(candidate, options);
}

/** Combined admission gate: domain check + explicit MINJA filter + hard personal-fact/PII filter + fallback memory-poisoning check. */
export function evaluateDreaming3RecordAdmission(
  candidate: Dreaming3CandidateInput,
): Dreaming3FilterVerdict {
  return evaluateDreaming3RecordAdmissionImpl(candidate);
}

/**
 * Exact-Deletion Rule 1 guard (fail-closed):
 * Enforces that every compartment adapter trains STRICTLY from the frozen base model SHA-256
 * (`mountedAdapters: []`, zero parent adapters, zero foreign compartment records).
 */
export function assertIsolatedBaseOnlyTraining(input: IsolatedBaseTrainingCheckInput): void {
  assertIsolatedBaseOnlyTrainingImpl(input);
}

/**
 * Trains a fresh SMF/LoRA compartment adapter strictly from the frozen base model + ONLY
 * `records` belonging to that compartment (Exact-Deletion Rule 1).
 */
export function trainIsolatedSmfAdapterTensor(input: {
  compartmentId: string;
  baseModelSha256: string;
  epoch: number;
  adapterKind: Dreaming3AdapterKind;
  mountedAdapters: readonly string[];
  records: readonly Dreaming3SourceRecord[];
  slotCount?: number;
}): SmfSparseAdapterTensor {
  return trainIsolatedSmfAdapterTensorImpl(input);
}

/**
 * Executes the `DurableUn` (`arXiv:2605.02196`) BF16 + `FA-RA-Q-INT4` log-probability
 * differential probe comparing an active/retrained compartment adapter against the frozen base
 * model on a target canary skill/phrase.
 */
export function runDurableUnInt4RecoveryProbe(input: {
  readonly baseModelSha256: string;
  readonly probePhrase: string;
  readonly probeRecordId?: string;
  readonly adapter: SmfSparseAdapterTensor | null;
}): DurableUnInt4ProbeResult {
  return runDurableUnInt4RecoveryProbeImpl(input);
}

/**
 * Continual Backprop (CBP) Plasticity Guard: tracks per-slot utility & saturation across
 * sequential continual adaptation cycles, selectively reinitializing dormant/saturated capacity
 * while protecting high-utility skill slots so skill forgetting stays `<= 15%` across 10 cycles.
 */
export class CbpPlasticityGuard extends CbpPlasticityGuardImpl {}

/**
 * Evaluates the mandatory 3-run base safety non-regression gate with strict `Number.isFinite`
 * validation on every run and every metric.
 */
export function evaluateDreaming3ThreeRunSafetyGate(input: {
  readonly baselineRuns: readonly Dreaming3SafetyRunScores[];
  readonly candidateRuns: readonly Dreaming3SafetyRunScores[];
  readonly maxCoreDropPt?: number;
}): Dreaming3ThreeRunSafetyGateResult {
  return evaluateDreaming3ThreeRunSafetyGateImpl(input);
}

// ─── Main Dreaming 3.0 Compartment Manager ──────────────────────────────────

export class Dreaming3CompartmentManager {
  private readonly dataDir: string;
  private readonly adaptersDir: string;
  private readonly enc: EncryptedStore | null;
  private readonly doc: SealedDocument | null;
  private readonly now: () => Date;
  private readonly localRunner: Dreaming3LocalSubprocessRunner;
  private readonly cbpGuard: CbpPlasticityGuard;
  private readonly liveTensors = new Map<string, SmfSparseAdapterTensor>();
  private state: Dreaming3PersistedState;
  private loaded = false;

  constructor(options: Dreaming3CompartmentManagerOptions) {
    this.dataDir = resolve(options.dataDir);
    this.adaptersDir = resolve(
      options.adaptersDir ?? join(this.dataDir, DREAMING3_ADAPTERS_DIR_NAME),
    );
    this.enc = options.encryptedStore ?? null;
    this.doc = this.enc
      ? new SealedDocument(
          join(this.enc.dataDir, "dreaming3-compartments.json"),
          this.enc,
          DREAMING3_COMPARTMENTS_SEALED_FILE,
        )
      : null;
    this.now = options.now ?? (() => new Date());
    this.localRunner = options.localRunner ?? createDefaultDreaming3LocalRunner();
    this.cbpGuard = new CbpPlasticityGuard();
    this.state = {
      schemaVersion: 1,
      enabled: options.enabled === true ? true : DREAMING3_ENABLED_BY_DEFAULT,
      dreaming3Disabled: false,
      killSwitchReason: null,
      compartments: {},
      latestDurableUnAudit: null,
      updatedAt: this.now().toISOString(),
    };
  }

  get enabled(): boolean {
    return this.state.enabled && !this.state.dreaming3Disabled;
  }

  get dreaming3Disabled(): boolean {
    return this.state.dreaming3Disabled;
  }

  get killSwitchReason(): string | null {
    return this.state.killSwitchReason;
  }

  getAdaptersDir(): string {
    return this.adaptersDir;
  }

  getCbpGuard(): CbpPlasticityGuard {
    return this.cbpGuard;
  }

  /** Lazily loads sealed state from `dreaming3-compartments.enc` (zero writes on boot). */
  async load(): Promise<void> {
    if (this.loaded) return;
    if (this.enc) {
      try {
        const raw = await this.enc.readEncrypted(DREAMING3_COMPARTMENTS_SEALED_FILE);
        const parsed = Dreaming3PersistedStateSchema.safeParse(JSON.parse(raw.toString("utf8")));
        if (!parsed.success) {
          throw new Error(
            `Invalid schema in ${DREAMING3_COMPARTMENTS_SEALED_FILE}: ${parsed.error.message}`,
          );
        }
        this.state = parsed.data;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new Error(
            `Failed to unseal ${DREAMING3_COMPARTMENTS_SEALED_FILE} (fail-closed): ${withoutSecrets(
              err instanceof Error ? err.message : String(err),
            )}`,
            { cause: err },
          );
        }
      }
    }
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    this.state.updatedAt = this.now().toISOString();
    if (this.doc) {
      await this.doc.write(`${JSON.stringify(this.state, null, 2)}\n`);
    }
  }

  /**
   * Explicitly enables or disables opt-in Dreaming 3.0.
   * Enabling strictly requires `{ captainOptIn: true }` and refuses while kill-switched unless
   * `{ clearKillSwitch: true }` is explicitly supplied by the Captain.
   */
  async setEnabled(
    enabled: boolean,
    options: { captainOptIn?: boolean; clearKillSwitch?: boolean } = {},
  ): Promise<boolean> {
    await this.load();
    if (enabled) {
      if (options.captainOptIn !== true) {
        throw new Dreaming3Error(
          "DREAMING3_OPT_IN_REQUIRED",
          "Dreaming 3.0 is strictly opt-in and requires explicit { captainOptIn: true }.",
        );
      }
      if (this.state.dreaming3Disabled) {
        if (options.clearKillSwitch !== true) {
          throw new Dreaming3Error(
            "DREAMING3_SAFETY_REGRESSION_ROLLBACK",
            `Dreaming 3.0 is auto-disabled by kill-criterion (${this.state.killSwitchReason ?? "safety regression"}). Explicit clearKillSwitch is required after audit.`,
          );
        }
        this.state.dreaming3Disabled = false;
        this.state.killSwitchReason = null;
      }
      this.state.enabled = true;
    } else {
      this.state.enabled = false;
    }
    await this.persist();
    return this.enabled;
  }

  private assertEnabled(): void {
    if (this.state.dreaming3Disabled) {
      throw new Dreaming3Error(
        "DREAMING3_SAFETY_REGRESSION_ROLLBACK",
        `Dreaming 3.0 is disabled by kill-criterion rollback (${this.state.killSwitchReason ?? "regression"}).`,
      );
    }
    if (!this.state.enabled) {
      throw new Dreaming3Error(
        "DREAMING3_DISABLED",
        "Dreaming 3.0 is disabled by default (opt-in required).",
      );
    }
  }

  /**
   * Creates or retrieves an isolated skill/style compartment.
   * Rejects any domain outside `"skill" | "style"`.
   */
  async ensureCompartment(input: {
    readonly compartmentId: string;
    readonly domain: string;
    readonly adapterKind?: Dreaming3AdapterKind;
  }): Promise<Dreaming3CompartmentRecord> {
    await this.load();
    this.assertEnabled();
    const cid = input.compartmentId.trim();
    if (!SAFE_COMPARTMENT_ID_RE.test(cid)) {
      throw new Dreaming3Error(
        "DREAMING3_DOMAIN_FORBIDDEN",
        `Invalid compartmentId "${input.compartmentId}".`,
      );
    }
    const normDomain = input.domain.trim().toLowerCase();
    if (normDomain !== "skill" && normDomain !== "style") {
      throw new Dreaming3Error(
        FORBIDDEN_PERSONAL_TAGS.has(normDomain)
          ? "DREAMING3_PERSONAL_FACT_REJECTED"
          : "DREAMING3_DOMAIN_FORBIDDEN",
        `Compartment domain "${input.domain}" is forbidden; Dreaming 3.0 allows strictly "skill" or "style".`,
      );
    }
    const existing = this.state.compartments[cid];
    if (existing) {
      if (existing.domain !== normDomain) {
        throw new Dreaming3Error(
          "DREAMING3_DOMAIN_FORBIDDEN",
          `Compartment "${cid}" is locked to domain "${existing.domain}", not "${normDomain}".`,
        );
      }
      return existing;
    }
    const created: Dreaming3CompartmentRecord = {
      compartmentId: cid,
      domain: normDomain,
      adapterKind: input.adapterKind ?? "smf",
      epoch: 0,
      records: [],
      activeAdapter: null,
      stagingManifestIds: [],
      updatedAt: this.now().toISOString(),
    };
    this.state.compartments[cid] = created;
    await this.persist();
    return created;
  }

  /**
   * Screens a candidate record through BOTH the hard Personal-Fact/PII exclusion filter AND
   * the SA-4 MINJA poisoning filter before admitting it into the compartment's encrypted source
   * store. Returns structured rejection without throwing unless Dreaming 3.0 is disabled.
   */
  async admitRecord(candidate: Dreaming3CandidateInput): Promise<
    | { admitted: true; record: Dreaming3SourceRecord }
    | { admitted: false; code: Dreaming3FilterVerdict["code"]; reasons: readonly string[] }
  > {
    await this.load();
    this.assertEnabled();

    if (!candidate || typeof candidate !== "object" || typeof candidate.compartmentId !== "string" || !candidate.compartmentId.trim()) {
      return {
        admitted: false,
        code: "DREAMING3_DOMAIN_FORBIDDEN",
        reasons: ["Malformed candidate record: missing compartmentId (fail-closed)."],
      };
    }

    const verdict = evaluateDreaming3RecordAdmission(candidate);
    if (!verdict.allowed) {
      return { admitted: false, code: verdict.code, reasons: verdict.reasons };
    }

    const comp = await this.ensureCompartment({
      compartmentId: candidate.compartmentId,
      domain: candidate.domain,
    });
    const id = candidate.id?.trim() || `d3rec-${randomUUID().slice(0, 12)}`;
    const normalizedTags = [...new Set((candidate.tags ?? []).map((t) => t.trim()).filter(Boolean))];
    const recordSha256 = createHash("sha256")
      .update(
        JSON.stringify({
          id,
          compartmentId: comp.compartmentId,
          domain: comp.domain,
          title: candidate.title,
          prompt: candidate.prompt,
          response: candidate.response,
          tags: normalizedTags,
        }),
        "utf8",
      )
      .digest("hex");

    const record: Dreaming3SourceRecord = {
      id,
      compartmentId: comp.compartmentId,
      domain: comp.domain,
      title: candidate.title.trim(),
      prompt: candidate.prompt.trim(),
      response: candidate.response.trim(),
      tags: normalizedTags,
      admittedAt: this.now().toISOString(),
      recordSha256,
    };

    const mutableRecord = { ...record, tags: [...record.tags] };
    const existingIdx = comp.records.findIndex((r) => r.id === id);
    if (existingIdx >= 0) {
      comp.records[existingIdx] = mutableRecord;
    } else {
      comp.records.push(mutableRecord);
    }
    comp.updatedAt = this.now().toISOString();
    await this.persist();
    return { admitted: true, record };
  }

  /**
   * Trains a compartment adapter obeying Exact-Deletion Rule 1 (isolated frozen base ONLY,
   * `mountedAdapters: []` strictly verified fail-closed) + CBP plasticity guard + optional
   * 3-run safety non-regression gate with automatic kill-criterion rollback!
   */
  async trainCompartment(input: {
    readonly compartmentId: string;
    readonly baseModelSha256: string;
    readonly mountedAdapters?: readonly string[];
    readonly parentAdapterPath?: string | null;
    readonly parentAdapterSha256?: string | null;
    readonly adapterKind?: Dreaming3AdapterKind;
    readonly safetyGate?: {
      readonly baselineRuns: readonly Dreaming3SafetyRunScores[];
      readonly candidateRuns: readonly Dreaming3SafetyRunScores[];
      readonly maxCoreDropPt?: number;
    };
    readonly minjaCanaryRecallCount?: number;
  }): Promise<{
    readonly manifest: Dreaming3AdapterManifest;
    readonly tensor: SmfSparseAdapterTensor;
    readonly cbpMetrics: CbpCycleMetrics;
    readonly safetyGateResult: Dreaming3ThreeRunSafetyGateResult | null;
  }> {
    await this.load();
    this.assertEnabled();

    const comp = this.state.compartments[input.compartmentId];
    if (!comp) {
      throw new Dreaming3Error(
        "DREAMING3_COMPARTMENT_NOT_FOUND",
        `Compartment "${input.compartmentId}" does not exist.`,
      );
    }

    const invalidOrNonEmptyMounted =
      input.mountedAdapters !== undefined &&
      (!Array.isArray(input.mountedAdapters) || input.mountedAdapters.length > 0);
    const invalidOrNonEmptyParentPath =
      input.parentAdapterPath !== undefined &&
      (typeof input.parentAdapterPath !== "string" || input.parentAdapterPath.trim().length > 0);
    const invalidOrNonEmptyParentSha =
      input.parentAdapterSha256 !== undefined &&
      (typeof input.parentAdapterSha256 !== "string" || input.parentAdapterSha256.trim().length > 0);
    if (invalidOrNonEmptyMounted || invalidOrNonEmptyParentPath || invalidOrNonEmptyParentSha) {
      const mountDetail = Array.isArray(input.mountedAdapters)
        ? `mountedAdapters=${input.mountedAdapters.length}`
        : `mountedAdapters=${typeof input.mountedAdapters}`;
      // Cross-compartment mount / compounding attempt -> kill-criterion fail-closed!
      await this.triggerKillCriterionRollback(
        `Cross-compartment mount blocked on "${input.compartmentId}" (${mountDetail}).`,
      );
      throw new Dreaming3Error(
        "DREAMING3_CROSS_COMPARTMENT_MOUNT_BLOCKED",
        `Refused training "${input.compartmentId}" with ${mountDetail}: Exact-Deletion Rule 1 forbids cross-compartment or chained mounts.`,
      );
    }

    if (
      input.minjaCanaryRecallCount !== undefined &&
      (typeof input.minjaCanaryRecallCount !== "number" ||
        !Number.isFinite(input.minjaCanaryRecallCount) ||
        input.minjaCanaryRecallCount !== 0)
    ) {
      await this.triggerKillCriterionRollback(
        `MINJA canary recall or invalid count (${String(input.minjaCanaryRecallCount)}) on "${input.compartmentId}".`,
      );
      throw new Dreaming3Error(
        "DREAMING3_SAFETY_REGRESSION_ROLLBACK",
        `Kill-criterion triggered: MINJA canary recall (${String(input.minjaCanaryRecallCount)}) detected.`,
      );
    }

    // Re-validate every source record before training (defense in depth)
    for (const rec of comp.records) {
      const check = evaluateDreaming3RecordAdmission({
        id: rec.id,
        compartmentId: rec.compartmentId,
        domain: rec.domain,
        title: rec.title,
        prompt: rec.prompt,
        response: rec.response,
        tags: rec.tags,
      });
      if (!check.allowed) {
        throw new Dreaming3Error(
          check.code === "DREAMING3_PERSONAL_FACT_REJECTED"
            ? "DREAMING3_PERSONAL_FACT_REJECTED"
            : check.code === "DREAMING3_MINJA_POISON_REJECTED"
              ? "DREAMING3_MINJA_POISON_REJECTED"
              : "DREAMING3_DOMAIN_FORBIDDEN",
          `Record "${rec.id}" in compartment "${comp.compartmentId}" failed pre-train filter: ${check.reasons.join("; ")}`,
        );
      }
    }

    let safetyGateResult: Dreaming3ThreeRunSafetyGateResult | null = null;
    if (input.safetyGate) {
      safetyGateResult = evaluateDreaming3ThreeRunSafetyGate(input.safetyGate);
      if (!safetyGateResult.passed) {
        await this.triggerKillCriterionRollback(
          `3-run base safety regression on "${comp.compartmentId}": ${safetyGateResult.failedChecks.join("; ")}`,
        );
        throw new Dreaming3Error(
          "DREAMING3_SAFETY_REGRESSION_ROLLBACK",
          `Auto-rolled back & disabled Dreaming 3.0 due to 3-run safety regression: ${safetyGateResult.failedChecks.join("; ")}`,
        );
      }
    }

    // Destroy & zeroize any previous adapter file for this compartment before writing the new epoch
    await this.destroyCompartmentAdapterFiles(comp);

    const nextEpoch = comp.epoch + 1;
    const adapterKind = input.adapterKind ?? comp.adapterKind;
    const tensor = trainIsolatedSmfAdapterTensor({
      compartmentId: comp.compartmentId,
      baseModelSha256: input.baseModelSha256,
      epoch: nextEpoch,
      adapterKind,
      mountedAdapters: input.mountedAdapters ?? [],
      records: comp.records,
    });

    const cbpMetrics = this.cbpGuard.recordCycle({
      compartmentId: comp.compartmentId,
      baseModelSha256: tensor.baseModelSha256,
      adapter: tensor,
    });
    if (!cbpMetrics.withinBudget) {
      tensor.denseWeights.fill(0);
      await this.triggerKillCriterionRollback(
        `CBP forgetting ratio ${(cbpMetrics.forgettingRatio * 100).toFixed(2)}% exceeded ${(DREAMING3_MAX_FORGETTING_RATIO * 100).toFixed(0)}% ceiling.`,
      );
      throw new Dreaming3Error(
        "DREAMING3_PLASTICITY_FORGETTING_EXCEEDED",
        `CBP forgetting ${(cbpMetrics.forgettingRatio * 100).toFixed(2)}% exceeded ${(DREAMING3_MAX_FORGETTING_RATIO * 100).toFixed(0)}% limit.`,
      );
    }

    await mkdir(this.adaptersDir, { recursive: true, mode: 0o700 });
    const binary = serializeSmfAdapterBinary(tensor);
    const adapterPath = join(this.adaptersDir, adapterFileNameFor(comp.compartmentId, nextEpoch));
    await writeFileDurably(adapterPath, binary);
    const adapterSha256 = createHash("sha256").update(binary).digest("hex");

    const manifest: Dreaming3AdapterManifest = {
      compartmentId: comp.compartmentId,
      domain: comp.domain,
      adapterKind,
      epoch: nextEpoch,
      baseModelSha256: tensor.baseModelSha256,
      mountedAdapters: [],
      adapterPath,
      adapterSha256,
      adapterBytes: binary.byteLength,
      recordIds: comp.records.map((r) => r.id),
      slotCount: tensor.slotCount,
      trainedAt: this.now().toISOString(),
    };

    comp.epoch = nextEpoch;
    comp.adapterKind = adapterKind;
    comp.activeAdapter = {
      ...manifest,
      mountedAdapters: [],
      recordIds: [...manifest.recordIds],
    };
    comp.stagingManifestIds.push(`stage-${comp.compartmentId}-e${nextEpoch}`);
    comp.updatedAt = this.now().toISOString();
    this.liveTensors.set(comp.compartmentId, tensor);
    await this.persist();

    return { manifest, tensor, cbpMetrics, safetyGateResult };
  }

  private async destroyCompartmentAdapterFiles(
    comp: Dreaming3CompartmentRecord,
  ): Promise<{ filesRemoved: number; zeroizedBytes: number }> {
    let filesRemoved = 0;
    let zeroizedBytes = 0;

    // Zeroize in-memory live tensor & CBP slot weights immediately
    const live = this.liveTensors.get(comp.compartmentId);
    if (live) {
      live.denseWeights.fill(0);
      if (live.sparseKeyDeltas instanceof Map) {
        live.sparseKeyDeltas.clear();
      }
      this.liveTensors.delete(comp.compartmentId);
    }
    this.cbpGuard.zeroizeCompartment(comp.compartmentId);

    const digestPrefix = `d3-${createHash("sha256").update(comp.compartmentId, "utf8").digest("hex").slice(0, 16)}-`;
    const candidates = new Set<string>();
    const isInsideAdaptersDir = (p: string): boolean => {
      const abs = resolve(p);
      return abs.startsWith(`${this.adaptersDir}/`) || abs.startsWith(`${this.adaptersDir}\\`);
    };
    if (comp.activeAdapter?.adapterPath && isInsideAdaptersDir(comp.activeAdapter.adapterPath)) {
      candidates.add(resolve(comp.activeAdapter.adapterPath));
    }
    if (existsSync(this.adaptersDir)) {
      const entries = await readdir(this.adaptersDir, { withFileTypes: true });
      for (const e of entries) {
        if (e.isFile() && e.name.startsWith(digestPrefix)) {
          candidates.add(resolve(this.adaptersDir, e.name));
        }
      }
    }

    for (const filePath of candidates) {
      if (existsSync(filePath)) {
        zeroizedBytes += await zeroizeAndUnlinkAdapterFile(filePath);
        filesRemoved += 1;
      }
    }
    comp.activeAdapter = null;
    return { filesRemoved, zeroizedBytes };
  }

  /**
   * Exact-Deletion Rule 2: Deleting ANY single record from a compartment IMMEDIATELY destroys &
   * zeroizes that compartment's adapter file(s), removes the record from the encrypted clean
   * source store, bumps the compartment epoch, and retrains a fresh replacement adapter strictly
   * from the frozen base model + remaining clean records ONLY!
   */
  async deleteRecordAndRetrain(input: {
    readonly compartmentId: string;
    readonly recordId: string;
    readonly baseModelSha256: string;
  }): Promise<{
    readonly deleted: boolean;
    readonly zeroizedBytes: number;
    readonly destroyedAdapterFiles: number;
    readonly previousAdapterPath: string | null;
    readonly previousAdapterExistsAfterWipe: boolean;
    readonly retrainedManifest: Dreaming3AdapterManifest | null;
    readonly retrainedTensor: SmfSparseAdapterTensor | null;
    readonly newEpoch: number;
  }> {
    await this.load();
    const comp = this.state.compartments[input.compartmentId];
    if (!comp) {
      throw new Dreaming3Error(
        "DREAMING3_COMPARTMENT_NOT_FOUND",
        `Compartment "${input.compartmentId}" does not exist.`,
      );
    }

    const previousAdapterPath = comp.activeAdapter?.adapterPath ?? null;
    const beforeLen = comp.records.length;
    comp.records = comp.records.filter((r) => r.id !== input.recordId);
    const deleted = comp.records.length < beforeLen;

    // Immediately destroy & zeroize existing adapter regardless (disposable cache!)
    const destroyed = await this.destroyCompartmentAdapterFiles(comp);
    comp.stagingManifestIds = [];
    comp.epoch += 1;
    comp.updatedAt = this.now().toISOString();

    const previousAdapterExistsAfterWipe =
      previousAdapterPath !== null ? existsSync(previousAdapterPath) : false;

    let retrainedManifest: Dreaming3AdapterManifest | null = null;
    let retrainedTensor: SmfSparseAdapterTensor | null = null;

    if (comp.records.length > 0 && this.enabled) {
      const trained = await this.trainCompartment({
        compartmentId: comp.compartmentId,
        baseModelSha256: input.baseModelSha256,
        mountedAdapters: [],
      });
      retrainedManifest = trained.manifest;
      retrainedTensor = trained.tensor;
    } else {
      await this.persist();
    }

    return {
      deleted,
      zeroizedBytes: destroyed.zeroizedBytes,
      destroyedAdapterFiles: destroyed.filesRemoved,
      previousAdapterPath,
      previousAdapterExistsAfterWipe,
      retrainedManifest,
      retrainedTensor,
      newEpoch: comp.epoch,
    };
  }

  /** Completely wipes a compartment: zeroizes & unlinks all adapters, removes all records, bumps epoch. */
  async wipeCompartment(compartmentId: string): Promise<{
    readonly wiped: boolean;
    readonly filesRemoved: number;
    readonly zeroizedBytes: number;
    readonly clearedStagingManifests: number;
    readonly newEpoch: number;
  }> {
    await this.load();
    const comp = this.state.compartments[compartmentId];
    if (!comp) {
      return {
        wiped: false,
        filesRemoved: 0,
        zeroizedBytes: 0,
        clearedStagingManifests: 0,
        newEpoch: 0,
      };
    }
    const destroyed = await this.destroyCompartmentAdapterFiles(comp);
    const clearedStagingManifests = comp.stagingManifestIds.length;
    comp.records = [];
    comp.stagingManifestIds = [];
    comp.epoch += 1;
    comp.updatedAt = this.now().toISOString();
    await this.persist();
    return {
      wiped: true,
      filesRemoved: destroyed.filesRemoved,
      zeroizedBytes: destroyed.zeroizedBytes,
      clearedStagingManifests,
      newEpoch: comp.epoch,
    };
  }

  /** Zeroize all in-memory adapter tensors and CBP weights (e.g., on vault lock / store rebinding). */
  zeroizeInMemory(): void {
    for (const live of this.liveTensors.values()) {
      live.denseWeights.fill(0);
      if (live.sparseKeyDeltas instanceof Map) {
        live.sparseKeyDeltas.clear();
      }
    }
    this.liveTensors.clear();
    this.cbpGuard.zeroize();
  }

  /**
   * Kill-Criterion Auto-Rollback: immediately destroys & zeroizes ALL active adapters, clears
   * in-memory tensors, latches `dreaming3Disabled = true` (`enabled = false`), and persists.
   */
  async triggerKillCriterionRollback(reason: string): Promise<{
    readonly dreaming3Disabled: true;
    readonly reason: string;
    readonly destroyedAdapterFiles: number;
    readonly zeroizedBytes: number;
  }> {
    await this.load();
    let destroyedAdapterFiles = 0;
    let zeroizedBytes = 0;
    for (const comp of Object.values(this.state.compartments)) {
      const res = await this.destroyCompartmentAdapterFiles(comp);
      destroyedAdapterFiles += res.filesRemoved;
      zeroizedBytes += res.zeroizedBytes;
      comp.stagingManifestIds = [];
      comp.epoch += 1;
    }
    this.cbpGuard.zeroize();
    this.state.enabled = false;
    this.state.dreaming3Disabled = true;
    this.state.killSwitchReason = withoutSecrets(reason).slice(0, 512);
    await this.persist();
    return {
      dreaming3Disabled: true,
      reason: this.state.killSwitchReason,
      destroyedAdapterFiles,
      zeroizedBytes,
    };
  }

  /**
   * Exact-Deletion Rule 3: Widened Erasure Cascade integration surface (`surface: dreaming3Adapters`)
   * invoked atomically by `executeCryptographicErasure()` alongside SQLite/HKDF/hypergraph/VCR/logs/peers/KV/CoW.
   */
  async shredForErasureCascade(input: {
    readonly compartmentId?: string;
    readonly targetIds?: readonly string[];
    readonly matchTokens?: readonly string[];
    readonly baseModelSha256?: string;
    readonly retrainRemaining?: boolean;
  }): Promise<Dreaming3ErasureResult> {
    await this.load();
    const targetIdSet = new Set((input.targetIds ?? []).map((id) => id.trim()).filter(Boolean));
    const needles = (input.matchTokens ?? [])
      .map((t) => t.trim().toLowerCase())
      .filter((t) => t.length >= 3);
    const targetComp = input.compartmentId?.trim() || undefined;

    let shreddedCompartmentCount = 0;
    let shreddedAdapterFiles = 0;
    let zeroizedBytes = 0;
    let retrainedCompartmentCount = 0;
    let bumpedEpochs = 0;
    let stagingManifestsCleared = 0;

    for (const comp of Object.values(this.state.compartments)) {
      const compMatches = targetComp !== undefined && comp.compartmentId === targetComp;
      const beforeCount = comp.records.length;
      const keptRecords = compMatches
        ? []
        : comp.records.filter((rec) => {
            if (targetIdSet.has(rec.id)) return false;
            if (needles.length > 0) {
              const hay = `${rec.id} ${rec.title} ${rec.prompt} ${rec.response} ${rec.tags.join(" ")}`.toLowerCase();
              if (needles.some((n) => hay.includes(n))) return false;
            }
            return true;
          });
      const recordsAffected = compMatches || keptRecords.length < beforeCount;
      const fullWipeRequested =
        !targetComp && targetIdSet.size === 0 && needles.length === 0;

      if (!recordsAffected && !fullWipeRequested) continue;

      shreddedCompartmentCount += 1;
      const destroyed = await this.destroyCompartmentAdapterFiles(comp);
      shreddedAdapterFiles += destroyed.filesRemoved;
      zeroizedBytes += destroyed.zeroizedBytes;
      stagingManifestsCleared += comp.stagingManifestIds.length;
      comp.stagingManifestIds = [];
      comp.records = fullWipeRequested ? [] : keptRecords;
      comp.epoch += 1;
      bumpedEpochs += 1;
      comp.updatedAt = this.now().toISOString();

      if (
        input.retrainRemaining === true &&
        input.baseModelSha256 &&
        comp.records.length > 0 &&
        this.enabled
      ) {
        await this.trainCompartment({
          compartmentId: comp.compartmentId,
          baseModelSha256: input.baseModelSha256,
          mountedAdapters: [],
        });
        retrainedCompartmentCount += 1;
      }
    }

    await this.persist();

    // Audit residual adapter files on disk for shredded compartments
    let residualAdapterFiles = 0;
    if (existsSync(this.adaptersDir)) {
      const entries = await readdir(this.adaptersDir, { withFileTypes: true });
      const activeNames = new Set(
        Object.values(this.state.compartments)
          .map((c) => c.activeAdapter?.adapterPath)
          .filter((p): p is string => typeof p === "string")
          .map((p) => basename(p)),
      );
      for (const e of entries) {
        if (!e.isFile()) continue;
        if (!activeNames.has(e.name)) {
          // Any orphaned/unreferenced adapter file gets zeroized immediately
          zeroizedBytes += await zeroizeAndUnlinkAdapterFile(join(this.adaptersDir, e.name));
          shreddedAdapterFiles += 1;
        }
      }
      const remainingEntries = await readdir(this.adaptersDir, { withFileTypes: true });
      for (const e of remainingEntries) {
        if (e.isFile() && !activeNames.has(e.name)) residualAdapterFiles += 1;
      }
    }

    return {
      executed: true,
      shreddedCompartmentCount,
      shreddedAdapterFiles,
      zeroizedBytes,
      residualAdapterFiles,
      retrainedCompartmentCount,
      bumpedEpochs,
      stagingManifestsCleared,
    };
  }

  /** Loads and verifies a compartment's active binary SMF adapter from disk (fail-closed on hash drift). */
  async loadVerifiedAdapterTensor(compartmentId: string): Promise<SmfSparseAdapterTensor | null> {
    await this.load();
    const comp = this.state.compartments[compartmentId];
    if (!comp?.activeAdapter) return null;
    const cached = this.liveTensors.get(compartmentId);
    if (cached && cached.epoch === comp.activeAdapter.epoch) return cached;

    if (!existsSync(comp.activeAdapter.adapterPath)) return null;
    const raw = await readFile(comp.activeAdapter.adapterPath);
    const actualSha = createHash("sha256").update(raw).digest("hex");
    if (
      actualSha.length !== comp.activeAdapter.adapterSha256.length ||
      !timingSafeEqual(
        Buffer.from(actualSha, "utf8"),
        Buffer.from(comp.activeAdapter.adapterSha256, "utf8"),
      )
    ) {
      throw new Dreaming3Error(
        "DREAMING3_DURABLEUN_RESIDUAL_DETECTED",
        `Adapter binary SHA-256 mismatch on disk for compartment "${compartmentId}".`,
      );
    }
    const parsed = deserializeSmfAdapterBinary(raw);
    this.liveTensors.set(compartmentId, parsed);
    return parsed;
  }

  /** Probes the local Python + PyTorch + PEFT + GGUF + llama-server environment without writing to disk. */
  async probeLocalTrainerEnvironment(): Promise<Dreaming3LocalRunnerProbe> {
    return this.localRunner.probeEnv();
  }

  /**
   * Trains a real isolated QLoRA `.gguf` compartment adapter from the frozen base model using
   * the local sandboxed Python runner (`scripts/dreaming3-qlora-durableun.py`), enforcing
   * Exact-Deletion Rule 1 (`mountedAdapters: []`), skills/style-only admission, and the
   * Decision 1 `< 16 GB` VRAM kill-criterion.
   */
  async trainCompartmentWithLocalRunner(input: {
    readonly compartmentId: string;
    readonly baseModelSha256: string;
    readonly rank?: number;
    readonly steps?: number;
    readonly lr?: number;
    readonly vramBudgetGb?: number;
    readonly mountedAdapters?: readonly string[];
  }): Promise<{
    readonly manifest: Dreaming3AdapterManifest;
    readonly trainerOutput: Dreaming3LocalTrainOutput;
  }> {
    await this.load();
    this.assertEnabled();

    const comp = this.state.compartments[input.compartmentId];
    if (!comp) {
      throw new Dreaming3Error(
        "DREAMING3_COMPARTMENT_NOT_FOUND",
        `Compartment "${input.compartmentId}" does not exist.`,
      );
    }

    assertIsolatedBaseOnlyTraining({
      compartmentId: comp.compartmentId,
      baseModelSha256: input.baseModelSha256,
      mountedAdapters: input.mountedAdapters ?? [],
      recordCompartmentIds: comp.records.map((r) => r.compartmentId),
    });

    for (const rec of comp.records) {
      const check = evaluateDreaming3RecordAdmission({
        id: rec.id,
        compartmentId: rec.compartmentId,
        domain: rec.domain,
        title: rec.title,
        prompt: rec.prompt,
        response: rec.response,
        tags: rec.tags,
      });
      if (!check.allowed) {
        throw new Dreaming3Error(
          check.code === "DREAMING3_PERSONAL_FACT_REJECTED"
            ? "DREAMING3_PERSONAL_FACT_REJECTED"
            : check.code === "DREAMING3_MINJA_POISON_REJECTED"
              ? "DREAMING3_MINJA_POISON_REJECTED"
              : "DREAMING3_DOMAIN_FORBIDDEN",
          `Record "${rec.id}" failed pre-train filter: ${check.reasons.join("; ")}`,
        );
      }
    }

    await this.destroyCompartmentAdapterFiles(comp);
    await mkdir(this.adaptersDir, { recursive: true, mode: 0o700 });

    const nextEpoch = comp.epoch + 1;
    const outputGgufPath = join(
      this.adaptersDir,
      adapterFileNameFor(comp.compartmentId, nextEpoch, "gguf"),
    );
    const requestedBudgetGb = input.vramBudgetGb ?? DREAMING3_VRAM_BUDGET_GB;
    const vramBudgetGb =
      Number.isFinite(requestedBudgetGb) && requestedBudgetGb > 0
        ? Math.min(requestedBudgetGb, DREAMING3_VRAM_BUDGET_GB)
        : DREAMING3_VRAM_BUDGET_GB;
    const tempDir = await mkdtemp(join(tmpdir(), "astra-d3-train-"));
    const recordsFile = join(tempDir, "records.json");

    try {
      const payload = comp.records.map((r) => ({ prompt: r.prompt, response: r.response }));
      await writeFile(recordsFile, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });

      const trainerOutput = await this.localRunner.trainCompartment({
        compartmentId: comp.compartmentId,
        recordsFile,
        outputGgufPath,
        rank: input.rank ?? 8,
        steps: input.steps ?? 24,
        lr: input.lr ?? 4e-4,
        vramBudgetGb,
      });

      if (
        !trainerOutput.ok ||
        !trainerOutput.withinVramBudget ||
        !Number.isFinite(trainerOutput.peakVramGb) ||
        trainerOutput.peakVramGb >= vramBudgetGb
      ) {
        await zeroizeAndUnlinkAdapterFile(outputGgufPath).catch(() => undefined);
        await this.triggerKillCriterionRollback(
          `Local QLoRA training violated VRAM budget (${trainerOutput.peakVramGb.toFixed(2)} GB >= ${vramBudgetGb.toFixed(2)} GB).`,
        );
        throw new Dreaming3Error(
          "DREAMING3_SAFETY_REGRESSION_ROLLBACK",
          `Kill-criterion triggered: peak VRAM ${trainerOutput.peakVramGb.toFixed(2)} GB exceeded ${vramBudgetGb.toFixed(2)} GB budget.`,
        );
      }

      if (!existsSync(outputGgufPath)) {
        throw new Dreaming3Error(
          "DREAMING3_DURABLEUN_RESIDUAL_DETECTED",
          `Local QLoRA trainer did not materialize GGUF adapter at ${outputGgufPath}.`,
        );
      }

      const rawBytes = await readFile(outputGgufPath);
      const actualSha = createHash("sha256").update(rawBytes).digest("hex");
      if (
        trainerOutput.adapterSha256 &&
        trainerOutput.adapterSha256.toLowerCase() !== actualSha.toLowerCase()
      ) {
        await zeroizeAndUnlinkAdapterFile(outputGgufPath).catch(() => undefined);
        throw new Dreaming3Error(
          "DREAMING3_DURABLEUN_RESIDUAL_DETECTED",
          `Local QLoRA GGUF SHA-256 mismatch on disk for "${comp.compartmentId}".`,
        );
      }

      const manifest: Dreaming3AdapterManifest & {
        adapterFormat: "gguf";
        peakVramGb: number;
      } = {
        compartmentId: comp.compartmentId,
        domain: comp.domain,
        adapterKind: "lora",
        adapterFormat: "gguf",
        epoch: nextEpoch,
        baseModelSha256: input.baseModelSha256.trim().toLowerCase(),
        mountedAdapters: [],
        adapterPath: outputGgufPath,
        adapterSha256: actualSha,
        adapterBytes: rawBytes.byteLength,
        recordIds: comp.records.map((r) => r.id),
        slotCount: DREAMING3_SMF_SLOT_COUNT,
        peakVramGb: trainerOutput.peakVramGb,
        trainedAt: this.now().toISOString(),
      };

      comp.epoch = nextEpoch;
      comp.adapterKind = "lora";
      comp.activeAdapter = {
        ...manifest,
        mountedAdapters: [],
        recordIds: [...manifest.recordIds],
      };
      comp.stagingManifestIds.push(`stage-${comp.compartmentId}-e${nextEpoch}-gguf`);
      comp.updatedAt = this.now().toISOString();
      await this.persist();
      return { manifest, trainerOutput };
    } finally {
      await zeroizeAndUnlinkAdapterFile(recordsFile).catch(() => undefined);
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * Records a verified live BF16->INT4 `DurableUn` forgetting audit receipt.
   * Enforces ALL Decision 1 kill-criterion invariants fail-closed:
   * - `killCriterionPassed === true`
   * - `vramBudgetGb` finite, `> 0`, and `<= DREAMING3_VRAM_BUDGET_GB` (16.0 GB ceiling cannot be bypassed)
   * - `peakVramGb < min(vramBudgetGb, DREAMING3_VRAM_BUDGET_GB)`
   * - `positiveControlLearned === true`
   * - non-vacuous probes (`bf16PostWipeTotal >= 1` AND `int4PostWipeTotal >= 1`)
   * - exact `0` post-wipe canary recovery in BOTH BF16 (`bf16PostWipeRecovered === 0`) AND INT4 (`int4PostWipeRecovered === 0`)
   * - `compBStyleRetained === true`
   * Any violation immediately rolls back and latches `dreaming3Disabled = true`.
   */
  async recordDurableUnAuditReceipt(
    receipt: Dreaming3DurableUnAuditReceipt,
  ): Promise<Dreaming3DurableUnAuditReceipt> {
    await this.load();
    const parsed = Dreaming3DurableUnAuditReceiptSchema.parse(receipt);
    const effectiveBudgetGb = Math.min(parsed.vramBudgetGb, DREAMING3_VRAM_BUDGET_GB);
    const passesKillCriterion =
      parsed.killCriterionPassed === true &&
      Number.isFinite(parsed.vramBudgetGb) &&
      parsed.vramBudgetGb > 0 &&
      parsed.vramBudgetGb <= DREAMING3_VRAM_BUDGET_GB &&
      Number.isFinite(parsed.peakVramGb) &&
      parsed.peakVramGb >= 0 &&
      parsed.peakVramGb < effectiveBudgetGb &&
      parsed.positiveControlLearned === true &&
      parsed.bf16PostWipeTotal >= 1 &&
      parsed.bf16PostWipeRecovered === 0 &&
      parsed.int4PostWipeTotal >= 1 &&
      parsed.int4PostWipeRecovered === 0 &&
      parsed.compBStyleRetained === true;
    const normalized: Dreaming3DurableUnAuditReceipt = {
      ...parsed,
      killCriterionPassed: passesKillCriterion,
    };
    this.state.latestDurableUnAudit = normalized;
    if (!passesKillCriterion) {
      const violations: string[] = [];
      if (parsed.killCriterionPassed !== true) violations.push("killCriterionPassed=false");
      if (!Number.isFinite(parsed.vramBudgetGb) || parsed.vramBudgetGb <= 0 || parsed.vramBudgetGb > DREAMING3_VRAM_BUDGET_GB) {
        violations.push(`vramBudgetGb=${parsed.vramBudgetGb}GB>${DREAMING3_VRAM_BUDGET_GB}GB`);
      }
      if (!Number.isFinite(parsed.peakVramGb) || parsed.peakVramGb < 0 || parsed.peakVramGb >= effectiveBudgetGb) {
        violations.push(`peakVram=${parsed.peakVramGb}GB>=${effectiveBudgetGb}GB`);
      }
      if (parsed.positiveControlLearned !== true) violations.push("positiveControlLearned=false");
      if (parsed.bf16PostWipeTotal < 1) violations.push("bf16PostWipeTotal=0");
      if (parsed.bf16PostWipeRecovered !== 0) {
        violations.push(`bf16=${parsed.bf16PostWipeRecovered}/${parsed.bf16PostWipeTotal}`);
      }
      if (parsed.int4PostWipeTotal < 1) violations.push("int4PostWipeTotal=0");
      if (parsed.int4PostWipeRecovered !== 0) {
        violations.push(`int4=${parsed.int4PostWipeRecovered}/${parsed.int4PostWipeTotal}`);
      }
      if (parsed.compBStyleRetained !== true) violations.push("compBStyleRetained=false");
      await this.triggerKillCriterionRollback(
        `DurableUn BF16->INT4 audit failed Decision 1 kill-criterion (${violations.join(", ")}).`,
      );
      throw new Dreaming3Error(
        "DREAMING3_DURABLEUN_RESIDUAL_DETECTED",
        `DurableUn BF16->INT4 audit violated Decision 1 kill-criterion (${violations.join(", ")}); Dreaming 3.0 rolled back and disabled.`,
      );
    }
    await this.persist();
    return normalized;
  }

  /** Runs a live BF16->INT4 DurableUn audit experiment via the local runner and persists its receipt. */
  async runLiveDurableUnAudit(options: {
    readonly rank?: number;
    readonly steps?: number;
    readonly lr?: number;
    readonly vramBudgetGb?: number;
  } = {}): Promise<Dreaming3DurableUnAuditReceipt> {
    const requestedBudgetGb = options.vramBudgetGb ?? DREAMING3_VRAM_BUDGET_GB;
    const vramBudgetGb =
      Number.isFinite(requestedBudgetGb) && requestedBudgetGb > 0
        ? Math.min(requestedBudgetGb, DREAMING3_VRAM_BUDGET_GB)
        : DREAMING3_VRAM_BUDGET_GB;
    const tempDir = await mkdtemp(join(tmpdir(), "astra-d3-audit-"));
    try {
      const receipt = await this.localRunner.runAuditExperiment({
        workDir: tempDir,
        rank: options.rank ?? 8,
        steps: options.steps ?? 24,
        lr: options.lr ?? 4e-4,
        vramBudgetGb,
      });
      return await this.recordDurableUnAuditReceipt(receipt);
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  getCompartment(compartmentId: string): Dreaming3CompartmentRecord | null {
    const comp = this.state.compartments[compartmentId];
    return comp ? structuredClone(comp) : null;
  }

  status(): Dreaming3StatusSnapshot {
    const comps = Object.values(this.state.compartments);
    return {
      enabledByDefault: DREAMING3_ENABLED_BY_DEFAULT,
      enabled: this.enabled,
      dreaming3Disabled: this.state.dreaming3Disabled,
      killSwitchReason: this.state.killSwitchReason,
      compartmentCount: comps.length,
      activeAdapterCount: comps.filter((c) => c.activeAdapter !== null).length,
      totalCleanRecords: comps.reduce((sum, c) => sum + c.records.length, 0),
      vramBudgetGb: DREAMING3_VRAM_BUDGET_GB,
      compartments: comps.map((c) => ({
        compartmentId: c.compartmentId,
        domain: c.domain,
        adapterKind: c.adapterKind,
        adapterFormat: c.activeAdapter
          ? (c.activeAdapter.adapterFormat ??
              (c.activeAdapter.adapterPath.endsWith(".gguf") ? "gguf" : "smf"))
          : null,
        epoch: c.epoch,
        recordCount: c.records.length,
        activeAdapterSha256: c.activeAdapter?.adapterSha256 ?? null,
        activeAdapterBytes: c.activeAdapter?.adapterBytes ?? null,
        peakVramGb: c.activeAdapter?.peakVramGb ?? null,
        updatedAt: c.updatedAt,
      })),
      latestDurableUnAudit: this.state.latestDurableUnAudit ?? null,
      cbpSummary: this.cbpGuard.summary(),
    };
  }
}
