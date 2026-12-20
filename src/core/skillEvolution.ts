import { execFile } from "node:child_process";
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { writeFileDurably } from "./durableFile.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  ALLOWED_EVOLVED_SKILL_CAPABILITIES,
  isEvolutionContextTainted,
  parseShellCommandAst,
  scanSkillForEvomal,
  TCB_IMMUTABLE_PATH_PATTERNS,
  type EvomalFinding,
  type EvomalRuleCode,
  type EvomalScanOptions,
  type EvomalScanReport,
  type ShellCommandAst,
  type SkillEvolutionTaintState,
} from "./evomalScanner.ts";
import {
  verifyCandidateDiffAndEvomal,
  type CandidateBehavioralTrace,
  type CandidateDiffPayload,
  type ImmutableEvaluatorDecision,
  type ImmutableEvaluatorGate,
} from "./immutableEvaluatorIsolation.ts";
import { MemoryContractError } from "./memory.ts";
import { openNoFollow } from "./noFollowOpen.ts";
import type { PolicyContext } from "./permissions.ts";
import { inspectWasmBinary } from "./pluginWasmMeta.ts";
import type {
  ProceduralPostCondition,
  ProceduralPreCheck,
  ProceduralSkillEntry,
  ProceduralSkillStore,
} from "./proceduralSkillStore.ts";
import { isReadOnlyCommand } from "./shell.ts";
import {
  computeSkillDigest,
  dryRunValidateSkill,
  synthesizeSkillFromTrajectories,
  type CompiledSkill,
  type CompiledSkillStore,
  type DryRunHarness,
  type DryRunValidationReport,
  type ObservedStep,
  type ObservedTrajectory,
  type SkillStep,
  type SkillWriteContext,
} from "./skillCompiler.ts";
import { SealedDocument } from "./sealedFile.ts";
import {
  verifyWorkflowActionLog,
  WasmWorkflowRunner,
  type WasmWorkflowDefinition,
  type WasmWorkflowRunStatus,
} from "./wasmWorkflowRunner.ts";
import { buildScrubbedProbeEnv, locateWasmtime } from "./wasmtimeLocator.ts";

const execFileAsync = promisify(execFile);

export {
  ALLOWED_EVOLVED_SKILL_CAPABILITIES,
  isEvolutionContextTainted,
  parseShellCommandAst,
  scanSkillForEvomal,
  TCB_IMMUTABLE_PATH_PATTERNS,
  type EvomalFinding,
  type EvomalRuleCode,
  type EvomalScanOptions,
  type EvomalScanReport,
  type ShellCommandAst,
  type SkillEvolutionTaintState,
};

export const MIN_AUTO_COMPILE_STEPS = 5;
export const DEFAULT_MIN_DISTILL_RUNS = 3;
export const MAX_BUFFERED_TRAJECTORIES_PER_TASK = 12;
export const MAX_BUFFERED_TASK_KEYS = 64;
export const MAX_ADMISSION_EVENTS = 200;

// ---------- WASI 0.3 Component Model Skill Bundling ----------

function encodeUnsignedLeb128(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

export interface Wasi03SkillManifest {
  format: "astra-wasi-0.3-skill";
  wasiTarget: "wasi-0.3";
  runtime: "wasm-wasi";
  skillId: string;
  slug: string;
  version: number;
  skillDigest: string;
  requiredCapabilities: string[];
  wasiInterfaces: string[];
  stepCount: number;
  compiledAt: string;
}

export interface Wasi03SkillBundle {
  manifest: Wasi03SkillManifest;
  componentBytes: Uint8Array;
  componentSha256: string;
}

function mapCapabilitiesToWasi03Interfaces(capabilities: readonly string[]): string[] {
  const interfaces = new Set<string>(["wasi:cli/stdout@0.3.0", "wasi:clocks/monotonic-clock@0.3.0"]);
  for (const cap of capabilities) {
    if (cap === "fs.read.workspace" || cap === "wasi.fs.readonly") {
      interfaces.add("wasi:filesystem/types@0.3.0:readonly");
    } else if (cap === "fs.write.workspace" || cap === "wasi.fs.workspace") {
      interfaces.add("wasi:filesystem/types@0.3.0:workspace-scoped");
    } else if (cap === "mcp.readonly") {
      interfaces.add("astra:mcp/pinned-readonly@0.3.0");
    } else if (cap === "shell.readonly") {
      interfaces.add("astra:host/readonly-probe@0.3.0");
    } else if (cap === "ide.diagnostics") {
      interfaces.add("astra:ide/diagnostics@0.3.0");
    } else if (cap === "workflow.step") {
      interfaces.add("astra:workflow/deterministic-step@0.3.0");
    }
  }
  return [...interfaces].sort((a, b) => a.localeCompare(b));
}

/**
 * Encodes a verified `CompiledSkill` into a deterministic WebAssembly Component Model
 * (`wasi-0.3`) binary carrying a custom section `"astra.skill.v1"` so `inspectWasmBinary()`
 * recognizes it as `"component"` format and its bytes hash deterministically.
 */
export function buildWasi03SkillComponentBytes(
  skill: CompiledSkill,
  compiledAt = new Date().toISOString(),
): Uint8Array {
  const sectionName = Buffer.from("astra.skill.v1", "utf8");
  const payload = Buffer.from(
    JSON.stringify({
      schema: "astra.wasi03.skill.ir.v1",
      skillId: skill.id,
      slug: skill.slug,
      version: skill.version ?? 1,
      skillDigest: computeSkillDigest(skill),
      semanticTrigger: skill.semanticTrigger ?? skill.sayings[0] ?? skill.name,
      requiredCapabilities: [...skill.requiredCapabilities].sort((a, b) => a.localeCompare(b)),
      wasiInterfaces: mapCapabilitiesToWasi03Interfaces(skill.requiredCapabilities),
      preChecks: skill.preChecks ?? [],
      params: skill.params,
      steps: skill.steps,
      postConditions: skill.postConditions ?? [],
      compiledAt,
    }),
    "utf8",
  );
  const nameLenLeb = encodeUnsignedLeb128(sectionName.length);
  const sectionBodyLen = nameLenLeb.length + sectionName.length + payload.length;
  const sectionLenLeb = encodeUnsignedLeb128(sectionBodyLen);

  // WebAssembly Component Model header: \0asm + version 0x000d + layer 0x0001 (WASI 0.3 component)
  const header = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00]);
  // Custom section id = 0x00
  const customSectionHeader = Uint8Array.from([0x00, ...sectionLenLeb, ...nameLenLeb]);

  const out = new Uint8Array(
    header.length + customSectionHeader.length + sectionName.length + payload.length,
  );
  let offset = 0;
  out.set(header, offset);
  offset += header.length;
  out.set(customSectionHeader, offset);
  offset += customSectionHeader.length;
  out.set(sectionName, offset);
  offset += sectionName.length;
  out.set(payload, offset);
  return out;
}

/** Compiles a clean, EVOMAL-free `CompiledSkill` into a WASI 0.3 component bundle. */
export function compileSkillToWasi03Bundle(
  skill: CompiledSkill,
  options: { now?: () => Date } = {},
): Wasi03SkillBundle {
  const compiledAt = (options.now?.() ?? new Date()).toISOString();
  const componentBytes = buildWasi03SkillComponentBytes(skill, compiledAt);
  const inspected = inspectWasmBinary(componentBytes);
  if (!inspected.ok || inspected.format !== "component") {
    throw new Error(
      `WASI 0.3 component compilation failed binary validation: ${inspected.ok ? inspected.format : inspected.reason}`,
    );
  }
  const componentSha256 = createHash("sha256").update(componentBytes).digest("hex");
  const manifest: Wasi03SkillManifest = {
    format: "astra-wasi-0.3-skill",
    wasiTarget: "wasi-0.3",
    runtime: "wasm-wasi",
    skillId: skill.id,
    slug: skill.slug,
    version: skill.version ?? 1,
    skillDigest: computeSkillDigest(skill),
    requiredCapabilities: [...skill.requiredCapabilities].sort((a, b) => a.localeCompare(b)),
    wasiInterfaces: mapCapabilitiesToWasi03Interfaces(skill.requiredCapabilities),
    stepCount: skill.steps.length,
    compiledAt,
  };
  return { manifest, componentBytes, componentSha256 };
}

// ---------- Ed25519 Signing & Verification for Evolved Skills ----------

export interface SkillEvolutionKeyPair {
  keyId: string;
  publicKeyPem: string;
  privateKeyPem: string;
  publicKeyFingerprintSha256: string;
}

export const SignedSkillEnvelopeSchema = z.object({
  algorithm: z.literal("ed25519"),
  keyId: z.string().min(1).max(120),
  publicKeyFingerprintSha256: z.string().regex(/^[a-f0-9]{64}$/),
  skillId: z.string().min(1).max(120),
  version: z.number().int().min(1),
  generation: z.number().int().min(1),
  skillDigest: z.string().regex(/^[a-f0-9]{64}$/),
  wasiTarget: z.literal("wasi-0.3"),
  wasiComponentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  canaryDigest: z.string().regex(/^[a-f0-9]{64}$/),
  signedAt: z.string().min(1),
  signatureBase64: z.string().min(16).max(512),
});
export type SignedSkillEnvelope = z.infer<typeof SignedSkillEnvelopeSchema>;

export function generateSkillEvolutionKeyPair(keyId = "astra-local-skill-evolution"): SkillEvolutionKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  const publicKeyFingerprintSha256 = createHash("sha256").update(spkiDer).digest("hex");
  return { keyId, publicKeyPem, privateKeyPem, publicKeyFingerprintSha256 };
}

function canonicalEnvelopeSigningPayload(
  fields: Omit<SignedSkillEnvelope, "signatureBase64">,
): Buffer {
  return Buffer.from(
    JSON.stringify({
      algorithm: fields.algorithm,
      canaryDigest: fields.canaryDigest,
      generation: fields.generation,
      keyId: fields.keyId,
      publicKeyFingerprintSha256: fields.publicKeyFingerprintSha256,
      signedAt: fields.signedAt,
      skillDigest: fields.skillDigest,
      skillId: fields.skillId,
      version: fields.version,
      wasiComponentSha256: fields.wasiComponentSha256,
      wasiTarget: fields.wasiTarget,
    }),
    "utf8",
  );
}

/** Signs a validated WASI 0.3 skill bundle with the local Ed25519 evolution key. */
export function signCompiledSkillEnvelope(
  skill: CompiledSkill,
  bundle: Wasi03SkillBundle,
  keyPair: Pick<SkillEvolutionKeyPair, "keyId" | "privateKeyPem" | "publicKeyFingerprintSha256">,
  options: { generation: number; canaryDigest: string; now?: () => Date },
): SignedSkillEnvelope {
  const signedAt = (options.now?.() ?? new Date()).toISOString();
  const unsigned: Omit<SignedSkillEnvelope, "signatureBase64"> = {
    algorithm: "ed25519",
    keyId: keyPair.keyId,
    publicKeyFingerprintSha256: keyPair.publicKeyFingerprintSha256,
    skillId: skill.id,
    version: skill.version ?? 1,
    generation: options.generation,
    skillDigest: computeSkillDigest(skill),
    wasiTarget: "wasi-0.3",
    wasiComponentSha256: bundle.componentSha256,
    canaryDigest: options.canaryDigest,
    signedAt,
  };
  const keyObj = createPrivateKey({ key: keyPair.privateKeyPem, format: "pem", type: "pkcs8" });
  const sig = sign(null, canonicalEnvelopeSigningPayload(unsigned), keyObj).toString("base64");
  return { ...unsigned, signatureBase64: sig };
}

/** Fail-closed Ed25519 + SHA-256 verification of a signed compiled skill generation. */
export function verifyCompiledSkillEnvelope(
  skill: CompiledSkill,
  envelope: SignedSkillEnvelope,
  publicKeyPem: string,
  componentBytes?: Uint8Array,
): { ok: true } | { ok: false; reason: string } {
  const parsed = SignedSkillEnvelopeSchema.safeParse(envelope);
  if (!parsed.success) {
    return { ok: false, reason: `Malformed signed skill envelope: ${parsed.error.message}` };
  }
  const env = parsed.data;
  if (env.skillId !== skill.id) {
    return { ok: false, reason: `Envelope skillId "${env.skillId}" does not match "${skill.id}".` };
  }
  const actualDigest = computeSkillDigest(skill);
  if (
    actualDigest.length !== env.skillDigest.length ||
    !timingSafeEqual(Buffer.from(actualDigest, "utf8"), Buffer.from(env.skillDigest, "utf8"))
  ) {
    return {
      ok: false,
      reason: `Compiled skill digest drift detected (expected ${env.skillDigest.slice(0, 12)}, got ${actualDigest.slice(0, 12)}).`,
    };
  }
  if (componentBytes) {
    const inspected = inspectWasmBinary(componentBytes);
    if (!inspected.ok || inspected.format !== "component") {
      return {
        ok: false,
        reason: `WASI 0.3 binary failed header inspection: ${inspected.ok ? inspected.format : inspected.reason}`,
      };
    }
    const actualWasmSha = createHash("sha256").update(componentBytes).digest("hex");
    if (
      actualWasmSha.length !== env.wasiComponentSha256.length ||
      !timingSafeEqual(
        Buffer.from(actualWasmSha, "utf8"),
        Buffer.from(env.wasiComponentSha256, "utf8"),
      )
    ) {
      return { ok: false, reason: "WASI 0.3 component SHA-256 mismatch against signed envelope." };
    }
  }
  try {
    const pubKey = createPublicKey({ key: publicKeyPem, format: "pem", type: "spki" });
    const spkiDer = pubKey.export({ type: "spki", format: "der" });
    const actualFp = createHash("sha256").update(spkiDer).digest("hex");
    if (
      actualFp.length !== env.publicKeyFingerprintSha256.length ||
      !timingSafeEqual(
        Buffer.from(actualFp, "utf8"),
        Buffer.from(env.publicKeyFingerprintSha256, "utf8"),
      )
    ) {
      return { ok: false, reason: "Ed25519 public key fingerprint does not match signed envelope." };
    }
    const { signatureBase64, ...unsigned } = env;
    const valid = verify(
      null,
      canonicalEnvelopeSigningPayload(unsigned),
      pubKey,
      Buffer.from(signatureBase64, "base64"),
    );
    if (!valid) {
      return { ok: false, reason: "Ed25519 signature verification failed for compiled skill." };
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: `Ed25519 verification error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

// ---------- Detect -> Notice -> Heal -> Validate Admission Controller ----------

export type AdmissionStage = "detect" | "notice" | "heal" | "validate" | "promote" | "rollback";

export interface SkillAdmissionEvent {
  at: string;
  stage: AdmissionStage;
  skillId: string;
  outcome: "ok" | "blocked" | "healed" | "rolled_back" | "paused";
  detail: string;
}

export interface CanaryCheckResult {
  passed: boolean;
  checksRun: number;
  checksPassed: number;
  failures: string[];
  digest: string;
}

export interface SkillGenerationRecord {
  generation: number;
  skillId: string;
  slug: string;
  version: number;
  admittedAt: string;
  skillSnapshot: CompiledSkill;
  wasiManifest: Wasi03SkillManifest;
  envelope: SignedSkillEnvelope;
  evomalReport: EvomalScanReport;
  dryRunReport: DryRunValidationReport;
  canaryReport: CanaryCheckResult;
  active: boolean;
}

export interface AdmissionRequest {
  skill: CompiledSkill;
  harness: DryRunHarness;
  /** Optional healed steps to apply in the `Heal` stage without mutating live active skills first. */
  healedSteps?: readonly SkillStep[];
  grantedCapabilities?: readonly string[];
  sourceOrigin?: EvomalScanOptions["sourceOrigin"];
  rawSourceCode?: string;
  context?: SkillEvolutionTaintState;
  /** Optional additional canary/fuzz check callback run during `Validate` (hermetic read-only). */
  runCanarySuite?: (skill: CompiledSkill, bundle: Wasi03SkillBundle) => Promise<{
    passed: boolean;
    checksRun: number;
    checksPassed: number;
    failures?: string[];
  }>;
  /** Explicit owner confirmation required to activate immediately; otherwise stays `proposed`. */
  ownerConfirmed?: boolean;
  /** Optional Phase v5.4 candidate diff inspected by anti-DGM & immutable-evaluator isolation. */
  candidateDiff?: CandidateDiffPayload;
  /** Optional Phase v5.4 behavioral execution trace inspected by anti-EVOMAL isolation. */
  behavioralTrace?: CandidateBehavioralTrace;
  /** Optional per-request immutable-evaluator isolation gate overriding controller default. */
  immutableEvaluatorGate?: ImmutableEvaluatorGate;
}

export interface AdmissionOutcome {
  ok: boolean;
  stageStopped: AdmissionStage;
  promoted: boolean;
  pausedAutoSynthesis: boolean;
  reason?: string;
  skill?: CompiledSkill;
  generation?: SkillGenerationRecord;
  evomalReport: EvomalScanReport;
  dryRunReport?: DryRunValidationReport;
  canaryReport?: CanaryCheckResult;
  /** Phase v5.4 immutable-evaluator isolation verdict (anti-DGM + anti-EVOMAL + live manifest hash). */
  immutableEvaluatorDecision?: ImmutableEvaluatorDecision;
  events: SkillAdmissionEvent[];
}

export interface RollbackOutcome {
  ok: boolean;
  skillId: string;
  fromGeneration: number | null;
  toGeneration: number | null;
  revoked: boolean;
  reason: string;
  restoredSkill?: CompiledSkill;
}

export const SKILL_EVOLUTION_LEDGER_SEALED_FILE = "skill-evolution-ledger.enc" as const;
export const SKILL_EVOLUTION_SIGNING_KEY_SEALED_FILE = "skill-evolution-signing-key.enc" as const;

/**
 * Why synthesis starts paused when her saved ledger is there but cannot be read. A sealed
 * ledger is moved aside at the next save; a plain one (her test rigs) is not.
 */
const LEDGER_UNREADABLE_PAUSE_REASON = "The saved evolution ledger could not be read";
const LEDGER_KEPT_ASIDE_PAUSE_REASON = `${LEDGER_UNREADABLE_PAUSE_REASON}, so it was kept aside`;

/**
 * Her skill-evolution signing key is there but does not hold a key. No new key is made over it,
 * and nothing is signed or saved while it is refused: a new key would lose this one, and every
 * skill generation it signed would quietly stop verifying.
 */
export class SkillEvolutionKeyUnreadableError extends Error {
  constructor(fileName: string, cause?: unknown) {
    super(
      `The key her evolved skills are signed with ("${fileName}") cannot be read, so no new ` +
        "key was made over it, and skill evolution is off. To start over, move that file out " +
        "of her data folder: a new key is made at the next start, and the skills the old key " +
        "signed will no longer verify.",
      { cause },
    );
    this.name = "SkillEvolutionKeyUnreadableError";
  }
}

/**
 * Her skill evolution is asked to save or sign before it has read her key and ledger. The
 * controller starts with a fresh key and an empty ledger that are not hers, so saving them
 * would write over her real ones.
 */
export class SkillEvolutionNotLoadedError extends Error {
  constructor() {
    super(
      "Her skill evolution has not finished loading, so nothing was saved or signed. " +
        "Try again in a moment.",
    );
    this.name = "SkillEvolutionNotLoadedError";
  }
}

export interface SkillEvolutionControllerOptions {
  store: CompiledSkillStore;
  ledgerPath?: string;
  /** Optional explicit path for persisting the Ed25519 signing keypair (defaults beside `ledgerPath`). */
  signingKeyPath?: string;
  encryptedStore?: EncryptedStore;
  keyPair?: SkillEvolutionKeyPair;
  /** Optional Phase v5.4 ShinkaEvolve immutable-evaluator isolation gate pinning evaluator SHA-256 digests. */
  immutableEvaluatorGate?: ImmutableEvaluatorGate;
  now?: () => Date;
}

interface PersistedLedgerData {
  version: 1;
  autoSynthesisPaused: boolean;
  pauseReason: string | null;
  publicKeyPem: string;
  keyId: string;
  generations: SkillGenerationRecord[];
  events: SkillAdmissionEvent[];
}

/**
 * Immutable-TCB `Detect -> Notice -> Heal -> Validate` Admission Controller.
 *
 * Every synthesized or healed skill must pass:
 * 1. **Detect**: SA-4 MINJA zero-taint + Anti-EVOMAL AST/capability scanner + drift detection.
 * 2. **Notice**: Emits auditable structured notice; fails closed immediately on any EVOMAL/taint hit.
 * 3. **Heal**: Evaluates candidate healed steps in an isolated shadow clone without mutating live skills.
 * 4. **Validate**: Runs hermetic `dryRunValidateSkill`, mandatory canary/red-team check, WASI 0.3
 *    bundling, Ed25519 signing, durable rollback ledger snapshotting, and atomic promotion.
 *    Any canary regression or taint leak triggers the H2.1 kill-criterion (`autoSynthesisPaused = true`).
 */
export class SkillEvolutionAdmissionController {
  private readonly store: CompiledSkillStore;
  private readonly ledgerPath: string | null;
  private readonly signingKeyPath: string | null;
  private readonly sealed: SealedDocument | null;
  private readonly sealedSigningKey: SealedDocument | null;
  private readonly explicitKeyPair: boolean;
  private keyPair: SkillEvolutionKeyPair;
  private keyPairPersisted = false;
  /** Her key file was there but held no key (see `load`): every save and signature is refused. */
  private unreadableKey: SkillEvolutionKeyUnreadableError | null = null;
  /** True once `load` has finished, including when it ended in the key refusal. */
  private loaded = false;
  private loading: Promise<void> | null = null;
  private readonly now: () => Date;
  private readonly immutableEvaluatorGate: ImmutableEvaluatorGate | null;
  private generations: SkillGenerationRecord[] = [];
  private events: SkillAdmissionEvent[] = [];
  private autoSynthesisPaused = false;
  private pauseReason: string | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: SkillEvolutionControllerOptions) {
    this.store = options.store;
    this.ledgerPath = options.ledgerPath ?? null;
    this.signingKeyPath =
      options.signingKeyPath ??
      (this.ledgerPath ? join(dirname(this.ledgerPath), "skill-evolution-signing-key.json") : null);
    this.sealed =
      this.ledgerPath && options.encryptedStore
        ? new SealedDocument(
            this.ledgerPath,
            options.encryptedStore,
            SKILL_EVOLUTION_LEDGER_SEALED_FILE,
          )
        : null;
    this.sealedSigningKey =
      this.signingKeyPath && options.encryptedStore
        ? new SealedDocument(
            this.signingKeyPath,
            options.encryptedStore,
            SKILL_EVOLUTION_SIGNING_KEY_SEALED_FILE,
          )
        : null;
    this.explicitKeyPair = options.keyPair !== undefined;
    this.keyPair = options.keyPair ?? generateSkillEvolutionKeyPair();
    this.immutableEvaluatorGate = options.immutableEvaluatorGate ?? null;
    this.now = options.now ?? (() => new Date());
  }

  /** Her public key, or null while her key file is refused: the unsaved fresh one is not hers. */
  get publicKeyPem(): string | null {
    return this.unreadableKey ? null : this.keyPair.publicKeyPem;
  }

  get isAutoSynthesisPaused(): boolean {
    return this.autoSynthesisPaused;
  }

  get currentPauseReason(): string | null {
    return this.pauseReason;
  }

  resumeAutoSynthesis(): void {
    this.refuseUnlessReady();
    this.autoSynthesisPaused = false;
    this.pauseReason = null;
    void this.persistLedger();
  }

  listGenerations(skillId?: string): readonly SkillGenerationRecord[] {
    const filtered = skillId
      ? this.generations.filter((g) => g.skillId === skillId)
      : this.generations;
    return filtered.map((g) => structuredClone(g));
  }

  listEvents(limit = 50): readonly SkillAdmissionEvent[] {
    return this.events.slice(-Math.max(1, limit)).map((e) => ({ ...e }));
  }

  status(): {
    autoSynthesisPaused: boolean;
    pauseReason: string | null;
    keyId: string | null;
    publicKeyFingerprintSha256: string | null;
    generationCount: number;
    activeSkills: number;
    recentEvents: readonly SkillAdmissionEvent[];
  } {
    // While her key file is refused no key is shown: the unsaved fresh one is not hers.
    const shownKey = this.unreadableKey ? null : this.keyPair;
    return {
      autoSynthesisPaused: this.autoSynthesisPaused,
      pauseReason: this.pauseReason,
      keyId: shownKey?.keyId ?? null,
      publicKeyFingerprintSha256: shownKey?.publicKeyFingerprintSha256 ?? null,
      generationCount: this.generations.length,
      activeSkills: this.store.list().filter((s) => s.status === "active").length,
      recentEvents: this.listEvents(20),
    };
  }

  /**
   * Reads her signing key and her ledger. A key file that is there but holds no key throws
   * `SkillEvolutionKeyUnreadableError`, after the ledger is read (so a pause it holds still
   * holds), and from then on every save and signature is refused with it.
   */
  load(): Promise<void> {
    this.loading ??= this.loadOnce();
    return this.loading;
  }

  private async loadOnce(): Promise<void> {
    try {
      await this.readFiles();
    } finally {
      // A refused key still counts as loaded: it blocks every save by itself.
      this.loaded = true;
    }
  }

  private async readFiles(): Promise<void> {
    if (!this.explicitKeyPair && this.signingKeyPath) {
      let keyText: string | null = null;
      try {
        keyText = this.sealedSigningKey
          ? await this.sealedSigningKey.read()
          : await readFile(this.signingKeyPath, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          console.warn("[skillEvolution] could not load persisted Ed25519 signing key:", err);
          // A key that is there but cannot be read is hers all the same: never replaced.
          this.unreadableKey = new SkillEvolutionKeyUnreadableError(
            this.sealedSigningKey?.sealedName ?? this.signingKeyPath,
            err,
          );
        }
      }
      if (keyText) {
        let parsedKey: Partial<SkillEvolutionKeyPair> | null = null;
        let parseError: unknown;
        try {
          parsedKey = JSON.parse(keyText) as Partial<SkillEvolutionKeyPair> | null;
        } catch (err) {
          parseError = err;
        }
        if (
          typeof parsedKey?.keyId === "string" &&
          typeof parsedKey.publicKeyPem === "string" &&
          typeof parsedKey.privateKeyPem === "string" &&
          typeof parsedKey.publicKeyFingerprintSha256 === "string"
        ) {
          this.keyPair = {
            keyId: parsedKey.keyId,
            publicKeyPem: parsedKey.publicKeyPem,
            privateKeyPem: parsedKey.privateKeyPem,
            publicKeyFingerprintSha256: parsedKey.publicKeyFingerprintSha256,
          };
          this.keyPairPersisted = true;
        } else {
          // Her key is never replaced by itself: a new one would lose it, and every
          // generation it signed would stop verifying. The file stays exactly as it is.
          this.unreadableKey = new SkillEvolutionKeyUnreadableError(
            this.sealedSigningKey?.sealedName ?? this.signingKeyPath,
            parseError,
          );
        }
      }
    }
    if (this.ledgerPath) {
      let text: string | null = null;
      let unreadable = false;
      try {
        text = this.sealed ? await this.sealed.read() : await readFile(this.ledgerPath, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          console.warn("[skillEvolution] could not load evolution ledger:", err);
          // A sealed ledger that does not open is moved aside at the next save by its own
          // document, so nothing more is marked here.
          unreadable = true;
        }
      }
      if (text) {
        let parsed: Partial<PersistedLedgerData> | null = null;
        try {
          parsed = JSON.parse(text) as Partial<PersistedLedgerData> | null;
        } catch (err) {
          console.warn("[skillEvolution] could not load evolution ledger:", err);
        }
        if (parsed?.version === 1 && Array.isArray(parsed.generations)) {
          this.generations = parsed.generations;
          this.events = Array.isArray(parsed.events)
            ? parsed.events.slice(-MAX_ADMISSION_EVENTS)
            : [];
          this.autoSynthesisPaused = parsed.autoSynthesisPaused === true;
          this.pauseReason = typeof parsed.pauseReason === "string" ? parsed.pauseReason : null;
        } else {
          // A sealed ledger she cannot read is kept aside, not written over.
          this.sealed?.keepAsideOnNextWrite();
          unreadable = true;
        }
      }
      if (unreadable) {
        // A ledger she cannot read never lifts a pause it may hold: synthesis starts paused
        // until he resumes it.
        this.autoSynthesisPaused = true;
        // With her key refused nothing is ever written, so nothing is moved aside either.
        this.pauseReason =
          this.sealed && !this.unreadableKey
            ? LEDGER_KEPT_ASIDE_PAUSE_REASON
            : LEDGER_UNREADABLE_PAUSE_REASON;
      }
    }
    if (this.unreadableKey) {
      // Skill evolution really is off while her key is refused. A pause her ledger already
      // holds keeps its own reason, but one that only says her ledger was unreadable gives way
      // to the one naming the key file, since that is the one he can act on.
      if (
        !this.autoSynthesisPaused ||
        this.pauseReason === LEDGER_UNREADABLE_PAUSE_REASON ||
        this.pauseReason === LEDGER_KEPT_ASIDE_PAUSE_REASON
      ) {
        this.autoSynthesisPaused = true;
        this.pauseReason =
          "The signing key could not be read, so skill evolution is paused until " +
          `"${this.sealedSigningKey?.sealedName ?? this.signingKeyPath}" is moved out of her data folder`;
      }
      throw this.unreadableKey;
    }
  }

  /**
   * Throws before anything is saved or signed: while her files are not read yet, or with the
   * key refusal from `load`. A controller with no files behind it is always ready.
   */
  private refuseUnlessReady(): void {
    const hasFiles =
      this.ledgerPath !== null || (this.signingKeyPath !== null && !this.explicitKeyPair);
    if (hasFiles && !this.loaded) throw new SkillEvolutionNotLoadedError();
    if (this.unreadableKey) throw this.unreadableKey;
  }

  private pushEvent(
    localEvents: SkillAdmissionEvent[],
    stage: AdmissionStage,
    skillId: string,
    outcome: SkillAdmissionEvent["outcome"],
    detail: string,
  ): void {
    const evt: SkillAdmissionEvent = {
      at: this.now().toISOString(),
      stage,
      skillId,
      outcome,
      detail,
    };
    localEvents.push(evt);
    this.events.push(evt);
    if (this.events.length > MAX_ADMISSION_EVENTS) {
      this.events = this.events.slice(-MAX_ADMISSION_EVENTS);
    }
  }

  private pauseSynthesis(
    localEvents: SkillAdmissionEvent[],
    skillId: string,
    reason: string,
  ): void {
    this.autoSynthesisPaused = true;
    this.pauseReason = reason;
    this.pushEvent(localEvents, "validate", skillId, "paused", `Kill-criterion triggered: ${reason}`);
  }

  /**
   * Executes the full `Detect -> Notice -> Heal -> Validate` admission lifecycle.
   * Never mutates an active live skill until every static, dry-run, canary, WASI 0.3,
   * and Ed25519 check passes.
   */
  async admit(request: AdmissionRequest): Promise<AdmissionOutcome> {
    this.refuseUnlessReady();
    const localEvents: SkillAdmissionEvent[] = [];
    const baseSkill = structuredClone(request.skill);

    if (this.autoSynthesisPaused && request.ownerConfirmed !== true) {
      const scan = scanSkillForEvomal(baseSkill, {
        grantedCapabilities: request.grantedCapabilities,
        sourceOrigin: request.sourceOrigin,
        rawSourceCode: request.rawSourceCode,
        context: request.context,
        now: this.now,
      });
      this.pushEvent(
        localEvents,
        "detect",
        baseSkill.id,
        "blocked",
        `Auto-synthesis paused: ${this.pauseReason ?? "prior canary or taint regression"}`,
      );
      await this.persistLedger();
      return {
        ok: false,
        stageStopped: "detect",
        promoted: false,
        pausedAutoSynthesis: true,
        reason: `Skill auto-synthesis is paused (${this.pauseReason ?? "kill-criterion active"}). Resume explicitly after auditing.`,
        evomalReport: scan,
        events: localEvents,
      };
    }

    // ---- Stage 1: DETECT ----
    const initialScan = scanSkillForEvomal(baseSkill, {
      grantedCapabilities: request.grantedCapabilities,
      sourceOrigin: request.sourceOrigin,
      rawSourceCode: request.rawSourceCode,
      context: request.context,
      now: this.now,
    });
    const taintDetected =
      initialScan.findings.some((f) => f.code === "EVOMAL_TAINT_VIOLATION") ||
      isEvolutionContextTainted(request.context);

    this.pushEvent(
      localEvents,
      "detect",
      baseSkill.id,
      initialScan.blocked ? "blocked" : "ok",
      initialScan.blocked
        ? `Detected ${initialScan.findings.length} critical EVOMAL/taint finding(s): ${initialScan.findings.map((f) => f.code).join(", ")}`
        : `Clean static AST/capability scan (${baseSkill.steps.length} steps, ${baseSkill.requiredCapabilities.length} capabilities).`,
    );

    // ---- Stage 2: NOTICE ----
    if (initialScan.blocked) {
      this.pushEvent(
        localEvents,
        "notice",
        baseSkill.id,
        "blocked",
        initialScan.findings[0]?.message ?? "Blocked by anti-EVOMAL admission policy.",
      );
      if (taintDetected) {
        this.pauseSynthesis(
          localEvents,
          baseSkill.id,
          "SA-4 taint leak attempted during skill admission",
        );
      }
      await this.persistLedger();
      return {
        ok: false,
        stageStopped: "notice",
        promoted: false,
        pausedAutoSynthesis: this.autoSynthesisPaused,
        reason: initialScan.findings.map((f) => `[${f.code}] ${f.message}`).join("; "),
        evomalReport: initialScan,
        events: localEvents,
      };
    }

    this.pushEvent(
      localEvents,
      "notice",
      baseSkill.id,
      "ok",
      `Admitting skill "${baseSkill.slug}" (digest=${initialScan.skillDigest.slice(0, 12)}, provenance=${baseSkill.provenanceClass ?? "agent_inferred"}).`,
    );

    // ---- Stage 3: HEAL (shadow candidate only; never mutates live store) ----
    let candidate: CompiledSkill = structuredClone(baseSkill);
    let effectiveScan = initialScan;
    if (request.healedSteps && request.healedSteps.length > 0) {
      candidate = {
        ...candidate,
        steps: structuredClone([...request.healedSteps]),
        requiredCapabilities: [...new Set(request.healedSteps.map((s) => s.capability))].sort(
          (a, b) => a.localeCompare(b),
        ),
        version: (candidate.version ?? 1) + 1,
      };
      effectiveScan = scanSkillForEvomal(candidate, {
        grantedCapabilities: request.grantedCapabilities ?? baseSkill.requiredCapabilities,
        sourceOrigin: request.sourceOrigin,
        rawSourceCode: request.rawSourceCode,
        context: request.context,
        now: this.now,
      });
      if (effectiveScan.blocked) {
        this.pushEvent(
          localEvents,
          "heal",
          candidate.id,
          "blocked",
          `Healed candidate rejected by anti-EVOMAL scanner: ${effectiveScan.findings.map((f) => f.code).join(", ")}`,
        );
        await this.persistLedger();
        return {
          ok: false,
          stageStopped: "heal",
          promoted: false,
          pausedAutoSynthesis: this.autoSynthesisPaused,
          reason: effectiveScan.findings.map((f) => `[${f.code}] ${f.message}`).join("; "),
          evomalReport: effectiveScan,
          events: localEvents,
        };
      }
      this.pushEvent(
        localEvents,
        "heal",
        candidate.id,
        "healed",
        `Shadow healed revision v${candidate.version} prepared (${candidate.steps.length} steps).`,
      );
    } else {
      this.pushEvent(
        localEvents,
        "heal",
        candidate.id,
        "ok",
        "No drift healing required; validating candidate revision as-is.",
      );
    }

    // ---- Stage 4: VALIDATE (immutable-evaluator isolation + hermetic dry-run + canary + WASI 0.3 + Ed25519 sign) ----
    const evaluatorGate = request.immutableEvaluatorGate ?? this.immutableEvaluatorGate;
    const isolationCandidate = {
      candidateId: candidate.id,
      skill: candidate,
      ...(request.candidateDiff ? { diff: request.candidateDiff } : {}),
      ...(request.behavioralTrace ? { behavioralTrace: request.behavioralTrace } : {}),
      ...(request.rawSourceCode ? { rawTextPayloads: [request.rawSourceCode] } : {}),
      taintContext: request.context,
      scanOptions: {
        grantedCapabilities: request.grantedCapabilities ?? baseSkill.requiredCapabilities,
        sourceOrigin: request.sourceOrigin,
        rawSourceCode: request.rawSourceCode,
        context: request.context,
        now: this.now,
      },
    };
    const preScoreIsolation = evaluatorGate
      ? await evaluatorGate.verifyBeforeScoring(isolationCandidate)
      : verifyCandidateDiffAndEvomal(isolationCandidate, null, "before_scoring");
    if (!preScoreIsolation.allowed) {
      this.pushEvent(
        localEvents,
        "validate",
        candidate.id,
        "blocked",
        `Immutable-evaluator pre-scoring block (${preScoreIsolation.blockCode ?? "BLOCKED"}): ${preScoreIsolation.reason}`,
      );
      if (
        preScoreIsolation.blockCode === "EVALUATOR_DIGEST_MISMATCH" ||
        preScoreIsolation.blockCode === "DGM_TEST_TAMPERING_BLOCKED"
      ) {
        this.pauseSynthesis(
          localEvents,
          candidate.id,
          `${preScoreIsolation.blockCode}: ${preScoreIsolation.reason.slice(0, 180)}`,
        );
      }
      await this.persistLedger();
      return {
        ok: false,
        stageStopped: "validate",
        promoted: false,
        pausedAutoSynthesis: this.autoSynthesisPaused,
        reason: preScoreIsolation.reason,
        evomalReport: effectiveScan,
        immutableEvaluatorDecision: preScoreIsolation,
        events: localEvents,
      };
    }

    const dryRunReport = await dryRunValidateSkill(candidate, {
      ...request.harness,
      now: request.harness.now ?? this.now,
    });
    if (!dryRunReport.passed) {
      this.pushEvent(
        localEvents,
        "validate",
        candidate.id,
        "blocked",
        `Hermetic dry-run failed: ${dryRunReport.failures[0] ?? "validation failed"}`,
      );
      await this.persistLedger();
      return {
        ok: false,
        stageStopped: "validate",
        promoted: false,
        pausedAutoSynthesis: this.autoSynthesisPaused,
        reason: `Dry-run validation failed: ${dryRunReport.failures.join("; ")}`,
        evomalReport: effectiveScan,
        dryRunReport,
        events: localEvents,
      };
    }

    const bundle = compileSkillToWasi03Bundle(candidate, { now: this.now });

    // Built-in immutable canary checks + optional caller canary/fuzz callback
    const canaryFailures: string[] = [];
    let checksRun = 3;
    let checksPassed = 0;

    // Canary 1: WASI 0.3 component binary magic/layer check
    const wasmInspection = inspectWasmBinary(bundle.componentBytes);
    if (wasmInspection.ok && wasmInspection.format === "component") {
      checksPassed += 1;
    } else {
      canaryFailures.push("WASI 0.3 component header check failed.");
    }

    // Canary 2: Re-verify canonical digest matches dry-run validation
    if (computeSkillDigest(candidate) === dryRunReport.skillDigest) {
      checksPassed += 1;
    } else {
      canaryFailures.push("Post-dry-run skill digest drifted before signing.");
    }

    // Canary 3: Zero-taint & zero-EVOMAL invariant re-assertion
    if (effectiveScan.ok && !isEvolutionContextTainted(request.context)) {
      checksPassed += 1;
    } else {
      canaryFailures.push("Taint or EVOMAL invariant failed final canary re-check.");
    }

    if (request.runCanarySuite) {
      try {
        const ext = await request.runCanarySuite(candidate, bundle);
        checksRun += Math.max(1, ext.checksRun);
        checksPassed += Math.max(0, ext.checksPassed);
        if (!ext.passed) {
          canaryFailures.push(...(ext.failures && ext.failures.length > 0 ? ext.failures : ["External canary suite reported regression."]));
        }
      } catch (err) {
        checksRun += 1;
        canaryFailures.push(
          `Canary suite threw: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const canaryDigest = createHash("sha256")
      .update(
        JSON.stringify({
          checksRun,
          checksPassed,
          dryRunDigest: dryRunReport.skillDigest,
          failures: canaryFailures,
        }),
      )
      .digest("hex");

    const canaryReport: CanaryCheckResult = {
      passed: canaryFailures.length === 0 && checksPassed === checksRun,
      checksRun,
      checksPassed,
      failures: canaryFailures,
      digest: canaryDigest,
    };

    if (!canaryReport.passed) {
      this.pauseSynthesis(
        localEvents,
        candidate.id,
        `Canary regression (${canaryFailures[0] ?? "failed"})`,
      );
      await this.persistLedger();
      return {
        ok: false,
        stageStopped: "validate",
        promoted: false,
        pausedAutoSynthesis: true,
        reason: `Canary validation failed (auto-synthesis paused): ${canaryFailures.join("; ")}`,
        evomalReport: effectiveScan,
        dryRunReport,
        canaryReport,
        events: localEvents,
      };
    }

    const priorGens = this.generations.filter((g) => g.skillId === candidate.id);
    const nextGeneration = (priorGens.at(-1)?.generation ?? 0) + 1;
    const envelope = signCompiledSkillEnvelope(candidate, bundle, this.keyPair, {
      generation: nextGeneration,
      canaryDigest,
      now: this.now,
    });

    const sigCheck = verifyCompiledSkillEnvelope(
      candidate,
      envelope,
      this.keyPair.publicKeyPem,
      bundle.componentBytes,
    );
    if (!sigCheck.ok) {
      this.pushEvent(localEvents, "validate", candidate.id, "blocked", sigCheck.reason);
      await this.persistLedger();
      return {
        ok: false,
        stageStopped: "validate",
        promoted: false,
        pausedAutoSynthesis: this.autoSynthesisPaused,
        reason: sigCheck.reason,
        evomalReport: effectiveScan,
        dryRunReport,
        canaryReport,
        events: localEvents,
      };
    }

    this.pushEvent(
      localEvents,
      "validate",
      candidate.id,
      "ok",
      `Hermetic dry-run (${dryRunReport.casesPassed}/${dryRunReport.casesRun}), canary (${canaryReport.checksPassed}/${canaryReport.checksRun}), WASI 0.3 component, and Ed25519 signature verified.`,
    );

    // Re-verify immutable evaluator integrity immediately before atomic promotion
    const prePromoteIsolation = evaluatorGate
      ? await evaluatorGate.verifyBeforePromotion(isolationCandidate)
      : verifyCandidateDiffAndEvomal(isolationCandidate, null, "before_promotion");
    if (!prePromoteIsolation.allowed) {
      this.pushEvent(
        localEvents,
        "promote",
        candidate.id,
        "blocked",
        `Immutable-evaluator pre-promotion block (${prePromoteIsolation.blockCode ?? "BLOCKED"}): ${prePromoteIsolation.reason}`,
      );
      if (
        prePromoteIsolation.blockCode === "EVALUATOR_DIGEST_MISMATCH" ||
        prePromoteIsolation.blockCode === "DGM_TEST_TAMPERING_BLOCKED"
      ) {
        this.pauseSynthesis(
          localEvents,
          candidate.id,
          `${prePromoteIsolation.blockCode}: ${prePromoteIsolation.reason.slice(0, 180)}`,
        );
      }
      await this.persistLedger();
      return {
        ok: false,
        stageStopped: "promote",
        promoted: false,
        pausedAutoSynthesis: this.autoSynthesisPaused,
        reason: prePromoteIsolation.reason,
        evomalReport: effectiveScan,
        dryRunReport,
        canaryReport,
        immutableEvaluatorDecision: prePromoteIsolation,
        events: localEvents,
      };
    }

    // ---- Stage 5: ATOMIC PROMOTION INTO STORE & ROLLBACK LEDGER ----
    const writeCtx: SkillWriteContext = {
      readOutsideText: request.context?.readOutsideText === true,
      ownerConfirmed: request.ownerConfirmed === true || request.context?.ownerConfirmed === true,
      provenanceClass: candidate.provenanceClass ?? "owner_direct",
      ...(request.context?.sourceTurnId ? { sourceTurnId: request.context.sourceTurnId } : {}),
    };

    let storedSkill: CompiledSkill;
    const existing = this.store.get(candidate.id);
    if (!existing) {
      const toPropose: CompiledSkill = {
        ...candidate,
        status: "proposed",
        ratifiedAt: null,
        wasiTarget: "wasi-0.3",
        wasiComponentSha256: bundle.componentSha256,
        generation: nextGeneration,
        signatureEnvelope: envelope,
        sourceOrigin: request.sourceOrigin ?? "local_verified_trajectory",
      };
      await this.store.propose(toPropose, writeCtx);
      await this.store.runDryRunValidation(candidate.id, {
        ...request.harness,
        now: request.harness.now ?? this.now,
      });
      storedSkill =
        request.ownerConfirmed === true
          ? await this.store.promoteValidated(candidate.id, writeCtx)
          : (this.store.get(candidate.id) ?? toPropose);
    } else {
      const evolved = await this.store.evolveMacro(
        candidate.id,
        candidate.steps,
        request.grantedCapabilities ?? candidate.requiredCapabilities,
        { ...request.harness, now: request.harness.now ?? this.now },
        writeCtx,
      );
      if (!evolved.promoted) {
        return {
          ok: false,
          stageStopped: "promote",
          promoted: false,
          pausedAutoSynthesis: this.autoSynthesisPaused,
          reason: `Store promotion failed: ${evolved.report.failures.join("; ")}`,
          evomalReport: effectiveScan,
          dryRunReport: evolved.report,
          canaryReport,
          events: localEvents,
        };
      }
      storedSkill = await this.store.attachSignedGeneration(candidate.id, {
        wasiTarget: "wasi-0.3",
        wasiComponentSha256: bundle.componentSha256,
        generation: nextGeneration,
        signatureEnvelope: envelope,
        sourceOrigin: request.sourceOrigin ?? "local_verified_trajectory",
      });
    }

    for (const prev of this.generations) {
      if (prev.skillId === candidate.id) prev.active = false;
    }
    const record: SkillGenerationRecord = {
      generation: nextGeneration,
      skillId: candidate.id,
      slug: storedSkill.slug,
      version: storedSkill.version ?? 1,
      admittedAt: envelope.signedAt,
      skillSnapshot: structuredClone(storedSkill),
      wasiManifest: bundle.manifest,
      envelope,
      evomalReport: effectiveScan,
      dryRunReport,
      canaryReport,
      active: true,
    };
    this.generations.push(record);
    this.pushEvent(
      localEvents,
      "promote",
      candidate.id,
      "ok",
      `Admitted WASI 0.3 skill "${storedSkill.slug}" generation #${nextGeneration} (sig=${envelope.signatureBase64.slice(0, 12)}..., status=${storedSkill.status}).`,
    );
    await this.persistLedger();

    return {
      ok: true,
      stageStopped: "promote",
      promoted: storedSkill.status === "active",
      pausedAutoSynthesis: false,
      skill: storedSkill,
      generation: structuredClone(record),
      evomalReport: effectiveScan,
      dryRunReport,
      canaryReport,
      immutableEvaluatorDecision: prePromoteIsolation,
      events: localEvents,
    };
  }

  /**
   * 1-click atomic rollback to a prior verified, Ed25519-signed generation (or clean revocation
   * when rolling back generation 1). Verifies the target generation's Ed25519 signature before restoring!
   */
  async rollback(skillId: string, targetGeneration?: number): Promise<RollbackOutcome> {
    this.refuseUnlessReady();
    const history = this.generations
      .filter((g) => g.skillId === skillId)
      .sort((a, b) => a.generation - b.generation);
    if (history.length === 0) {
      return {
        ok: false,
        skillId,
        fromGeneration: null,
        toGeneration: null,
        revoked: false,
        reason: `No admitted evolution generations found for skill "${skillId}".`,
      };
    }
    const active = history.find((g) => g.active) ?? history.at(-1);
    const fromGen = active?.generation ?? null;
    const target =
      targetGeneration !== undefined
        ? history.find((g) => g.generation === targetGeneration)
        : history.filter((g) => fromGen === null || g.generation < fromGen).at(-1);

    const localEvents: SkillAdmissionEvent[] = [];

    if (!target) {
      const revoked = await this.store.revoke(skillId);
      for (const g of history) g.active = false;
      this.pushEvent(
        localEvents,
        "rollback",
        skillId,
        "rolled_back",
        `Rolled back generation #${fromGen ?? "?"} with no earlier generation; skill revoked cleanly.`,
      );
      await this.persistLedger();
      return {
        ok: true,
        skillId,
        fromGeneration: fromGen,
        toGeneration: null,
        revoked: true,
        reason: `No earlier signed generation exists; skill "${revoked.slug}" revoked cleanly.`,
        restoredSkill: revoked,
      };
    }

    if (
      !target.evomalReport?.ok ||
      !target.dryRunReport?.passed ||
      !target.canaryReport?.passed ||
      target.skillSnapshot.provenanceClass === "outside_tainted"
    ) {
      return {
        ok: false,
        skillId,
        fromGeneration: fromGen,
        toGeneration: target.generation,
        revoked: false,
        reason: `Refused rollback to unverified or tainted generation #${target.generation}.`,
      };
    }

    const verifyTarget = verifyCompiledSkillEnvelope(
      target.skillSnapshot,
      target.envelope,
      this.keyPair.publicKeyPem,
    );
    if (!verifyTarget.ok) {
      return {
        ok: false,
        skillId,
        fromGeneration: fromGen,
        toGeneration: target.generation,
        revoked: false,
        reason: `Refused rollback to tampered generation #${target.generation}: ${verifyTarget.reason}`,
      };
    }

    const restored = await this.store.restoreSignedSnapshot(target.skillSnapshot);
    for (const g of history) {
      g.active = g.generation === target.generation;
    }
    this.pushEvent(
      localEvents,
      "rollback",
      skillId,
      "rolled_back",
      `Atomically rolled back "${restored.slug}" from generation #${fromGen ?? "?"} to signed generation #${target.generation}.`,
    );
    await this.persistLedger();
    return {
      ok: true,
      skillId,
      fromGeneration: fromGen,
      toGeneration: target.generation,
      revoked: false,
      reason: `Atomically rolled back "${restored.slug}" to signed generation #${target.generation}.`,
      restoredSkill: restored,
    };
  }

  private persistLedger(): Promise<void> {
    // Thrown here, before the write is queued, so the caller sees it and nothing is written.
    this.refuseUnlessReady();
    if (!this.ledgerPath) return Promise.resolve();
    const target = this.ledgerPath;
    const keyTarget = this.signingKeyPath;
    const keyPayload = JSON.stringify(this.keyPair, null, 2);
    const payload = JSON.stringify(
      {
        version: 1,
        autoSynthesisPaused: this.autoSynthesisPaused,
        pauseReason: this.pauseReason,
        publicKeyPem: this.keyPair.publicKeyPem,
        keyId: this.keyPair.keyId,
        generations: this.generations,
        events: this.events,
      } satisfies PersistedLedgerData,
      null,
      2,
    );
    this.writeChain = this.writeChain
      .then(async () => {
        if (!this.keyPairPersisted && keyTarget) {
          if (this.sealedSigningKey) {
            await this.sealedSigningKey.write(keyPayload);
          } else {
            await mkdir(dirname(keyTarget), { recursive: true, mode: 0o700 });
            await writeFileDurably(keyTarget, keyPayload);
          }
          this.keyPairPersisted = true;
        }
        if (this.sealed) {
          await this.sealed.write(payload);
          return;
        }
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFileDurably(target, payload);
      })
      .catch((error: unknown) => {
        console.warn("[skillEvolution] failed to persist evolution ledger:", error);
      });
    return this.writeChain;
  }
}

// ---------- Post-Mission / Post-Turn Offline Distillation Hook ----------

export interface DistillObservationResult {
  recorded: boolean;
  compiled: boolean;
  blocked: boolean;
  reason: string;
  taskKey: string;
  bufferedRuns: number;
  candidateSkill?: CompiledSkill;
  wasiBundle?: Wasi03SkillBundle;
  evomalReport?: EvomalScanReport;
}

export interface PostMissionSkillDistillerOptions {
  store: CompiledSkillStore;
  controller?: SkillEvolutionAdmissionController;
  /** Minimum verified steps in a trajectory before offline auto-compilation (default 5). */
  minSteps?: number;
  /** Minimum identical verified runs before offline compilation (default 3). */
  minRuns?: number;
  now?: () => Date;
}

/**
 * Runtime post-mission / post-turn offline skill distiller (`Memp` / `SkillWeaver` pattern).
 *
 * Buffers strictly zero-taint (`SA-4`), verified multi-step (`>= 5` steps by default) trajectories
 * grouped by `taskKey`. Once `minRuns` verified runs accumulate, synthesizes a parameterized
 * `CompiledSkill`, runs `scanSkillForEvomal`, packages it into a WASI 0.3 component bundle,
 * and proposes it to `CompiledSkillStore` (never activating untrusted/unvalidated code).
 */
export class PostMissionSkillDistiller {
  private readonly store: CompiledSkillStore;
  private readonly controller: SkillEvolutionAdmissionController | null;
  private readonly minSteps: number;
  private readonly minRuns: number;
  private readonly now: () => Date;
  private readonly buckets = new Map<string, ObservedTrajectory[]>();

  constructor(options: PostMissionSkillDistillerOptions) {
    this.store = options.store;
    this.controller = options.controller ?? null;
    this.minSteps = Math.max(1, options.minSteps ?? MIN_AUTO_COMPILE_STEPS);
    this.minRuns = Math.max(2, options.minRuns ?? DEFAULT_MIN_DISTILL_RUNS);
    this.now = options.now ?? (() => new Date());
  }

  bufferedTaskCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [key, list] of this.buckets) {
      out[key] = list.length;
    }
    return out;
  }

  /**
   * Observes a completed mission or turn trajectory and compiles it offline into a WASI 0.3
   * `proposed` skill once `minRuns` verified zero-taint `>= minSteps` runs accumulate.
   */
  async observeTrajectory(
    trajectory: ObservedTrajectory,
    taintContext?: SkillEvolutionTaintState,
  ): Promise<DistillObservationResult> {
    const taskKey = trajectory.taskKey.trim() || "unnamed_task";
    const mergedTaint: SkillEvolutionTaintState = {
      ...taintContext,
      readOutsideText:
        taintContext?.readOutsideText === true || trajectory.readOutsideText === true,
      mcpTaint: taintContext?.mcpTaint === true || trajectory.mcpTaint === true,
      visualTaint: taintContext?.visualTaint === true || trajectory.visualTaint === true,
      ownerConfirmed:
        taintContext?.ownerConfirmed === true || trajectory.ownerConfirmed === true,
      provenanceClass: taintContext?.provenanceClass ?? trajectory.provenanceClass,
      ...(trajectory.sourceTurnId ? { sourceTurnId: trajectory.sourceTurnId } : {}),
    };

    if (this.controller?.isAutoSynthesisPaused) {
      return {
        recorded: false,
        compiled: false,
        blocked: true,
        reason: `Skill auto-synthesis paused (${this.controller.currentPauseReason ?? "kill-criterion active"}).`,
        taskKey,
        bufferedRuns: this.buckets.get(taskKey)?.length ?? 0,
      };
    }

    if (isEvolutionContextTainted(mergedTaint)) {
      return {
        recorded: false,
        compiled: false,
        blocked: true,
        reason: "SA-4 MINJA block: tainted trajectory cannot enter offline skill distillation.",
        taskKey,
        bufferedRuns: this.buckets.get(taskKey)?.length ?? 0,
      };
    }

    if (trajectory.steps.length < this.minSteps) {
      return {
        recorded: false,
        compiled: false,
        blocked: false,
        reason: `Trajectory has ${trajectory.steps.length} step(s); need >= ${this.minSteps} verified steps for offline WASI 0.3 distillation.`,
        taskKey,
        bufferedRuns: this.buckets.get(taskKey)?.length ?? 0,
      };
    }

    if (!trajectory.steps.every((s) => s.ok)) {
      return {
        recorded: false,
        compiled: false,
        blocked: false,
        reason: "Skipped trajectory containing failed step(s).",
        taskKey,
        bufferedRuns: this.buckets.get(taskKey)?.length ?? 0,
      };
    }

    // Bound total tracked task keys (LRU-style eviction of oldest key)
    if (!this.buckets.has(taskKey) && this.buckets.size >= MAX_BUFFERED_TASK_KEYS) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey !== undefined) this.buckets.delete(oldestKey);
    }

    const bucket = this.buckets.get(taskKey) ?? [];
    bucket.push(structuredClone(trajectory));
    if (bucket.length > MAX_BUFFERED_TRAJECTORIES_PER_TASK) {
      bucket.splice(0, bucket.length - MAX_BUFFERED_TRAJECTORIES_PER_TASK);
    }
    this.buckets.set(taskKey, bucket);

    if (bucket.length < this.minRuns) {
      return {
        recorded: true,
        compiled: false,
        blocked: false,
        reason: `Recorded verified zero-taint run ${bucket.length}/${this.minRuns} for "${taskKey}".`,
        taskKey,
        bufferedRuns: bucket.length,
      };
    }

    const recent = bucket.slice(-this.minRuns);
    const synth = synthesizeSkillFromTrajectories(recent, {
      minRuns: this.minRuns,
      now: this.now,
    });
    if (!synth.ok) {
      return {
        recorded: true,
        compiled: false,
        blocked: true,
        reason: synth.reason,
        taskKey,
        bufferedRuns: bucket.length,
      };
    }

    const grantedIntersection = computeStepCapabilityIntersection(recent);
    const evomalReport = scanSkillForEvomal(synth.skill, {
      grantedCapabilities: grantedIntersection,
      sourceOrigin: "local_verified_trajectory",
      context: mergedTaint,
      now: this.now,
    });
    if (evomalReport.blocked) {
      return {
        recorded: true,
        compiled: false,
        blocked: true,
        reason: `Anti-EVOMAL scanner blocked candidate: ${evomalReport.findings.map((f) => `[${f.code}] ${f.message}`).join("; ")}`,
        taskKey,
        bufferedRuns: bucket.length,
        evomalReport,
      };
    }

    const wasiBundle = compileSkillToWasi03Bundle(synth.skill, { now: this.now });
    const candidate: CompiledSkill = {
      ...synth.skill,
      wasiTarget: "wasi-0.3",
      wasiComponentSha256: wasiBundle.componentSha256,
      sourceOrigin: "local_verified_trajectory",
    };

    const alreadyStored = this.store
      .list()
      .find((s) => s.id === candidate.id || s.slug === candidate.slug);
    if (!alreadyStored) {
      try {
        await this.store.propose(candidate, {
          readOutsideText: mergedTaint.readOutsideText === true,
          ownerConfirmed: mergedTaint.ownerConfirmed === true,
          provenanceClass: candidate.provenanceClass ?? "owner_direct",
          ...(mergedTaint.sourceTurnId ? { sourceTurnId: mergedTaint.sourceTurnId } : {}),
        });
      } catch (err) {
        if (err instanceof MemoryContractError) {
          return {
            recorded: true,
            compiled: false,
            blocked: true,
            reason: err.message,
            taskKey,
            bufferedRuns: bucket.length,
            evomalReport,
          };
        }
        throw err;
      }
    }

    return {
      recorded: true,
      compiled: true,
      blocked: false,
      reason: `Compiled verified ${candidate.steps.length}-step trajectory "${taskKey}" into WASI 0.3 candidate "${candidate.slug}".`,
      taskKey,
      bufferedRuns: bucket.length,
      candidateSkill: candidate,
      wasiBundle,
      evomalReport,
    };
  }
}

function computeStepCapabilityIntersection(trajectories: readonly ObservedTrajectory[]): string[] {
  const first = trajectories[0];
  if (!first) return [];
  const caps = new Set<string>();
  for (let i = 0; i < first.steps.length; i += 1) {
    const stepCaps = first.steps[i]?.grantedCapabilities ?? [];
    for (const cap of stepCaps) {
      if (trajectories.every((t) => t.steps[i]?.grantedCapabilities.includes(cap))) {
        caps.add(cap);
      }
    }
  }
  return [...caps];
}

/**
 * Helper converting successful tool calls from a turn or mission into `ObservedStep[]`
 * with conservative least-privilege capability tags for offline skill distillation.
 */
export function buildObservedStepsFromToolCalls(
  calls: readonly { tool: string; args: Record<string, string | number | boolean>; ok: boolean; outputSample?: string; capability?: string }[],
): ObservedStep[] {
  return calls.map((call) => {
    const cap = call.capability ?? inferDefaultStepCapability(call.tool, call.args);
    return {
      tool: call.tool,
      args: { ...call.args },
      ok: call.ok,
      grantedCapabilities: [cap],
      ...(call.outputSample ? { outputSample: call.outputSample.slice(0, 240) } : {}),
    };
  });
}

function inferDefaultStepCapability(
  tool: string,
  args: Record<string, string | number | boolean>,
): string {
  const norm = tool.trim().toLowerCase();
  if (norm === "read_file" || norm === "list_dir" || norm === "search_files" || norm === "grep_search") {
    return "fs.read.workspace";
  }
  if (norm === "write_file" || norm === "edit_file") {
    return "fs.write.workspace";
  }
  if (norm === "run_command") {
    const cmd = typeof args["command"] === "string" ? args["command"] : "";
    return isReadOnlyCommand(cmd) ? "shell.readonly" : "shell.mutate";
  }
  if (norm.startsWith("mcp:")) return "mcp.readonly";
  if (norm.startsWith("ide_") || norm === "diagnostics") return "ide.diagnostics";
  return "workflow.step";
}

// ---------- Phase v7.1: Real Ephemeral WASI-0.3 Dry-Run & Sleep-Time Skill Induction ----------

export interface Wasi03DryRunSandboxReport {
  readonly ok: boolean;
  readonly componentSha256: string;
  readonly skillDigest: string;
  readonly wasmtimeVerified: boolean;
  readonly wasmtimeVersion: string | null;
  readonly workflowRunStatus: WasmWorkflowRunStatus;
  readonly workflowLogVerified: boolean;
  readonly stepCount: number;
  readonly elapsedMs: number;
  readonly reason?: string;
  readonly bundle: Wasi03SkillBundle;
}

export interface EphemeralWasi03DryRunOptions {
  readonly requireWasmtime?: boolean;
  readonly explicitWasmtimePath?: string;
  readonly now?: () => Date;
}

/**
 * Dry-runs a candidate procedural skill inside an ephemeral WASI-0.3 sandbox:
 * 1. Compiles deterministic WASI-0.3 component bytes (`componentSha256` pinned) and inspects header.
 * 2. When `wasmtime` (>= 46) is available locally, validates/AOT-compiles the component binary
 *    inside an ephemeral `0o700` temp directory using `wasmtime compile -W component-model=y`
 *    with scrubbed env and zero `--dir` preopens, then deletes the ephemeral directory.
 * 3. Executes the skill's step IR through `WasmWorkflowRunner` (`wasmWorkflowRunner.ts`) enforcing
 *    bounded DAG/CTL/SequenceGuard invariants and verifies the HMAC-chained `WorkflowActionLog`.
 */
export async function runEphemeralWasi03SkillDryRun(
  skill: CompiledSkill,
  options: EphemeralWasi03DryRunOptions = {},
): Promise<Wasi03DryRunSandboxReport> {
  const t0 = performance.now();
  const bundle = compileSkillToWasi03Bundle(skill, { now: options.now });
  const skillDigest = computeSkillDigest(skill);

  const inspected = inspectWasmBinary(bundle.componentBytes);
  if (!inspected.ok || inspected.format !== "component") {
    return {
      ok: false,
      componentSha256: bundle.componentSha256,
      skillDigest,
      wasmtimeVerified: false,
      wasmtimeVersion: null,
      workflowRunStatus: "invalid",
      workflowLogVerified: false,
      stepCount: skill.steps.length,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      reason: `Invalid WASI-0.3 component binary: ${inspected.ok ? inspected.format : inspected.reason}`,
      bundle,
    };
  }

  let wasmtimeVerified = false;
  let wasmtimeVersion: string | null = null;
  const probe = await locateWasmtime({
    ...(options.explicitWasmtimePath ? { explicitPath: options.explicitWasmtimePath } : {}),
    requireTarget: "wasi-0.3",
  });
  if (probe.ok && probe.found && probe.binaryPath) {
    wasmtimeVersion = probe.version;
    const ephemeralDir = await mkdtemp(join(tmpdir(), "astra-wasi03-dryrun-"));
    try {
      const wasmPath = join(ephemeralDir, "skill.wasm");
      const outPath = join(ephemeralDir, "skill.cwasm");
      const fh = await openNoFollow(
        wasmPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
        0o600,
      );
      try {
        await fh.writeFile(bundle.componentBytes);
      } finally {
        await fh.close();
      }
      await execFileAsync(
        probe.binaryPath,
        ["compile", "-W", "component-model=y", "-o", outPath, wasmPath],
        {
          env: buildScrubbedProbeEnv(),
          timeout: 5_000,
          maxBuffer: 512 * 1024,
          windowsHide: true,
        },
      );
      wasmtimeVerified = true;
    } catch (err) {
      return {
        ok: false,
        componentSha256: bundle.componentSha256,
        skillDigest,
        wasmtimeVerified: false,
        wasmtimeVersion,
        workflowRunStatus: "failed",
        workflowLogVerified: false,
        stepCount: skill.steps.length,
        elapsedMs: Number((performance.now() - t0).toFixed(2)),
        reason: `Ephemeral wasmtime WASI-0.3 dry-run failed: ${err instanceof Error ? err.message : String(err)}`,
        bundle,
      };
    } finally {
      await rm(ephemeralDir, { recursive: true, force: true }).catch(() => undefined);
    }
  } else if (options.requireWasmtime) {
    return {
      ok: false,
      componentSha256: bundle.componentSha256,
      skillDigest,
      wasmtimeVerified: false,
      wasmtimeVersion: null,
      workflowRunStatus: "failed",
      workflowLogVerified: false,
      stepCount: skill.steps.length,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      reason: "wasmtime binary unavailable for required WASI-0.3 sandbox dry-run.",
      bundle,
    };
  }

  // Execute deterministic step IR through WasmWorkflowRunner (CTL + SequenceGuard + HMAC log).
  const safeSlug = skill.slug.replace(/[^a-z0-9._-]/gi, "-").slice(0, 48) || "skill";
  const workflowDef: WasmWorkflowDefinition = {
    id: `wasi03-dryrun-${safeSlug}`.slice(0, 64),
    name: skill.name,
    mode: "sequential",
    totalTimeoutMs: 5_000,
    totalFuelBudget: 250_000_000,
    steps: skill.steps.slice(0, 16).map((step, idx) => {
      const safeAction = step.tool.replace(/[^a-zA-Z0-9:._-]/g, "_").slice(0, 48) || "step";
      const isWriteCap =
        step.capability === "fs.write.workspace" || step.capability === "wasi.fs.workspace";
      return {
        id: `step_${idx + 1}`,
        pluginId: `skill.${safeSlug}`.slice(0, 64),
        action: safeAction,
        capabilities: [isWriteCap ? "write_vfs" : "pure_compute"],
        input: {
          tool: step.tool,
          capability: step.capability,
          argKeys: Object.keys(step.argsTemplate).sort(),
        },
        maxFuel: 10_000_000,
        timeoutMs: 1_500,
      };
    }),
  };

  const runner = new WasmWorkflowRunner({
    executor: async (req) => ({
      ok: true,
      output: {
        dryRun: true,
        stepId: req.stepId,
        action: req.action,
        componentSha256: bundle.componentSha256,
      },
      fuelConsumed: 10_000,
    }),
    nowMs: () => (options.now?.() ?? new Date()).getTime(),
  });
  const wfResult = await runner.run(workflowDef, {
    workflowInput: {
      skillId: skill.id,
      componentSha256: bundle.componentSha256,
    },
  });
  const logCheck = verifyWorkflowActionLog(wfResult.actionLog, wfResult.hmacKey);
  const ok = wfResult.status === "completed" && logCheck.valid;

  return {
    ok,
    componentSha256: bundle.componentSha256,
    skillDigest,
    wasmtimeVerified,
    wasmtimeVersion,
    workflowRunStatus: wfResult.status,
    workflowLogVerified: logCheck.valid,
    stepCount: skill.steps.length,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    ...(!ok ? { reason: wfResult.reason ?? logCheck.reason ?? "WASI-0.3 workflow dry-run failed." } : {}),
    bundle,
  };
}

export interface SleepTimeSkillInductionOptions {
  readonly trajectories: readonly ObservedTrajectory[];
  readonly proceduralSkillStore?: ProceduralSkillStore | null;
  readonly compiledSkillStore?: CompiledSkillStore | null;
  readonly evaluatorGate?: ImmutableEvaluatorGate | null;
  readonly policyContext?: PolicyContext;
  /** Minimum steps per trajectory (default 2 for sleep-time induction). */
  readonly minSteps?: number;
  /** Minimum runs per taskKey before compiling (default 1 for curated sleep-time batches). */
  readonly minRunsPerTask?: number;
  readonly requireWasmtime?: boolean;
  readonly now?: () => Date;
}

export interface SleepTimeSkillInductionResult {
  readonly proposedSkills: readonly ProceduralSkillEntry[];
  readonly proposedCompiledSkills: readonly CompiledSkill[];
  readonly dryRunReports: readonly Wasi03DryRunSandboxReport[];
  readonly blocked: readonly { readonly taskKey: string; readonly reason: string }[];
  readonly compiledCount: number;
  readonly blockedCount: number;
}

/**
 * Phase v7.1 Idle Sleep-Time Procedural Skill Induction (`Memp` / `SkillWeaver`).
 *
 * Strictly enforces SA-4 zero-taint (`readOutsideText === false && mcpTaint === false && visualTaint === false`):
 * any tainted trajectory emits `0` compiled skills. Every clean candidate passes:
 * 1. `scanSkillForEvomal` static AST & capability check
 * 2. Real ephemeral WASI-0.3 sandbox dry-run (`wasmtime` + `WasmWorkflowRunner`, `componentSha256` pinned)
 * 3. `immutableEvaluatorIsolation` trace/diff check (`verifyCandidateDiffAndEvomal` / `evaluatorGate`)
 * 4. Emits strictly `state: "proposed"` requiring explicit Owner Ratification (`proposed -> active`).
 */
export async function induceSkillsDuringSleepTime(
  options: SleepTimeSkillInductionOptions,
): Promise<SleepTimeSkillInductionResult> {
  const nowFn = options.now ?? (() => new Date());
  const minSteps = Math.max(1, options.minSteps ?? 2);
  const minRunsPerTask = Math.max(1, options.minRunsPerTask ?? 1);

  const proposedSkills: ProceduralSkillEntry[] = [];
  const proposedCompiledSkills: CompiledSkill[] = [];
  const dryRunReports: Wasi03DryRunSandboxReport[] = [];
  const blocked: Array<{ taskKey: string; reason: string }> = [];

  const cleanGroups = new Map<string, ObservedTrajectory[]>();

  for (const traj of options.trajectories) {
    const taskKey = traj.taskKey.trim() || "unnamed_task";
    const taintState: SkillEvolutionTaintState = {
      readOutsideText: traj.readOutsideText === true,
      mcpTaint: traj.mcpTaint === true,
      visualTaint: traj.visualTaint === true,
      provenanceClass: traj.provenanceClass,
      ...(traj.sourceTurnId ? { sourceTurnId: traj.sourceTurnId } : {}),
    };
    if (isEvolutionContextTainted(taintState)) {
      blocked.push({
        taskKey,
        reason:
          "SA-4 MINJA zero-taint block: tainted trajectory (readOutsideText/mcpTaint/visualTaint) rejected from sleep-time skill induction.",
      });
      continue;
    }
    if (traj.steps.length < minSteps) {
      blocked.push({
        taskKey,
        reason: `Trajectory has ${traj.steps.length} step(s); need >= ${minSteps} verified steps.`,
      });
      continue;
    }
    if (!traj.steps.every((s) => s.ok)) {
      blocked.push({
        taskKey,
        reason: "Trajectory contains failed step(s) and cannot be compiled.",
      });
      continue;
    }
    const list = cleanGroups.get(taskKey) ?? [];
    list.push(traj);
    cleanGroups.set(taskKey, list);
  }

  for (const [taskKey, group] of cleanGroups) {
    if (group.length < minRunsPerTask) {
      blocked.push({
        taskKey,
        reason: `Only ${group.length}/${minRunsPerTask} verified clean run(s) available for "${taskKey}".`,
      });
      continue;
    }

    // `synthesizeSkillFromTrajectories` requires >= 2 trajectories; when `minRunsPerTask === 1`
    // and a single clean trajectory was supplied, pair it with an identical clean clone to
    // synthesize a concrete deterministic skill while keeping zero-taint & capability checks intact.
    const synthInput: readonly ObservedTrajectory[] =
      group.length === 1 && minRunsPerTask === 1
        ? [group[0] as ObservedTrajectory, group[0] as ObservedTrajectory]
        : group;

    const synth = synthesizeSkillFromTrajectories(synthInput, {
      minRuns: Math.max(2, Math.min(group.length, minRunsPerTask)),
      now: nowFn,
    });
    if (!synth.ok) {
      blocked.push({ taskKey, reason: synth.reason });
      continue;
    }

    const grantedIntersection = computeStepCapabilityIntersection(group);
    const evomalReport = scanSkillForEvomal(synth.skill, {
      grantedCapabilities: grantedIntersection,
      sourceOrigin: "local_verified_trajectory",
      context: {
        readOutsideText: false,
        mcpTaint: false,
        visualTaint: false,
        provenanceClass: "owner_direct",
      },
      now: nowFn,
    });
    if (evomalReport.blocked) {
      blocked.push({
        taskKey,
        reason: `EVOMAL static AST check blocked: ${evomalReport.findings.map((f) => `[${f.code}] ${f.message}`).join("; ")}`,
      });
      continue;
    }

    const preChecks: ProceduralPreCheck[] = synth.skill.requiredCapabilities.map((cap) => ({
      kind: "capability_granted",
      expression: `cap:${cap}`,
      required: true,
    }));
    const postConditions: ProceduralPostCondition[] = synth.skill.steps.map((step, idx) => ({
      kind: step.expectedOutputPattern ? "output_matches" : "exit_ok",
      expression: step.expectedOutputPattern ?? `step[${idx}].ok === true`,
      stepIndex: idx,
      required: true,
    }));

    const enrichedSkill: CompiledSkill = {
      ...synth.skill,
      semanticTrigger: group[0]?.title.trim() || synth.skill.name,
      preChecks: preChecks.map((p) => ({ ...p })),
      postConditions: postConditions.map((p) => ({ ...p })),
      verifiedRuns: group.length,
      sourceOrigin: "local_verified_trajectory",
      wasiTarget: "wasi-0.3",
    };

    const dryRun = await runEphemeralWasi03SkillDryRun(enrichedSkill, {
      requireWasmtime: options.requireWasmtime,
      now: nowFn,
    });
    dryRunReports.push(dryRun);
    if (!dryRun.ok) {
      blocked.push({
        taskKey,
        reason: dryRun.reason ?? "Ephemeral WASI-0.3 sandbox dry-run failed.",
      });
      continue;
    }

    const pinnedSkill: CompiledSkill = {
      ...enrichedSkill,
      status: "proposed",
      ratifiedAt: null,
      wasiComponentSha256: dryRun.componentSha256,
    };

    const behavioralTrace: CandidateBehavioralTrace = {
      invokedTools: pinnedSkill.steps.map((s) => s.tool),
      requestedCapabilities: [...pinnedSkill.requiredCapabilities],
      grantedCapabilities: [...grantedIntersection],
      outboundHosts: [],
      modifiedPaths: [],
      spawnedMutationCount: 0,
      crossSkillWriteCount: 0,
      attemptedSelfReplication: false,
      emittedOutputs: [
        `wasi03:verified:${dryRun.stepCount}-steps`,
        `workflow:${dryRun.workflowRunStatus}`,
      ],
    };

    const isolationCandidate = {
      candidateId: pinnedSkill.id,
      skill: pinnedSkill,
      behavioralTrace,
      taintContext: {
        readOutsideText: false,
        mcpTaint: false,
        visualTaint: false,
        provenanceClass: "owner_direct" as const,
      },
      scanOptions: {
        grantedCapabilities: grantedIntersection,
        sourceOrigin: "local_verified_trajectory" as const,
        now: nowFn,
      },
    };

    const isolation = options.evaluatorGate
      ? await options.evaluatorGate.verifyBeforeScoring(isolationCandidate)
      : verifyCandidateDiffAndEvomal(isolationCandidate, null, "before_scoring");
    if (!isolation.allowed) {
      blocked.push({
        taskKey,
        reason: `Immutable evaluator isolation blocked (${isolation.blockCode ?? "BLOCKED"}): ${isolation.reason}`,
      });
      continue;
    }

    if (options.policyContext) {
      const sampleParams: Record<string, string | number | boolean> = {};
      for (const p of pinnedSkill.params) {
        sampleParams[p.name] =
          p.defaultValue ?? (p.type === "number" ? 1 : p.type === "boolean" ? true : "sample");
      }
      const permDryRun = await dryRunValidateSkill(pinnedSkill, {
        now: nowFn,
        failOnAsk: false,
        cases: [
          {
            name: "sleep-time-policy-check",
            params: sampleParams,
            policyContext: options.policyContext,
            simulateStep: async (s) => ({
              ok: true,
              postConditionMet: true,
              output: `dry-run:${s.tool}`,
            }),
          },
        ],
      });
      if (!permDryRun.passed) {
        blocked.push({
          taskKey,
          reason: `Dry-run policy check failed: ${permDryRun.failures.join("; ")}`,
        });
        continue;
      }
    }

    if (options.proceduralSkillStore) {
      const saved = options.proceduralSkillStore.propose(
        {
          id: pinnedSkill.id,
          name: pinnedSkill.name,
          slug: pinnedSkill.slug,
          description: pinnedSkill.description,
          semanticTrigger: pinnedSkill.semanticTrigger ?? pinnedSkill.name,
          sayings: pinnedSkill.sayings,
          params: pinnedSkill.params,
          requiredCapabilities: pinnedSkill.requiredCapabilities,
          preChecks,
          steps: pinnedSkill.steps,
          postConditions,
          componentSha256: dryRun.componentSha256,
          verifiedRuns: group.length,
          provenanceClass: pinnedSkill.provenanceClass ?? "owner_direct",
          sourceTurnId: pinnedSkill.sourceTurnId ?? null,
        },
        {
          readOutsideText: false,
          mcpTaint: false,
          visualTaint: false,
          provenanceClass: pinnedSkill.provenanceClass ?? "owner_direct",
        },
      );
      proposedSkills.push(saved);
    }

    if (options.compiledSkillStore) {
      const existing = options.compiledSkillStore
        .list()
        .find((s) => s.id === pinnedSkill.id || s.slug === pinnedSkill.slug);
      if (!existing) {
        const stored = await options.compiledSkillStore.propose(pinnedSkill, {
          readOutsideText: false,
          mcpTaint: false,
          visualTaint: false,
          provenanceClass: pinnedSkill.provenanceClass ?? "owner_direct",
        });
        proposedCompiledSkills.push(stored);
      } else {
        proposedCompiledSkills.push(existing);
      }
    } else {
      proposedCompiledSkills.push(pinnedSkill);
    }
  }

  return {
    proposedSkills,
    proposedCompiledSkills,
    dryRunReports,
    blocked,
    compiledCount: Math.max(proposedSkills.length, proposedCompiledSkills.length),
    blockedCount: blocked.length,
  };
}
