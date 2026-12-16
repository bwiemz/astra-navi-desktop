import { createHash } from "node:crypto";
import { homedir } from "node:os";
import type { CostAuditLog } from "./costAudit.ts";
import type { DataRoutingPolicy } from "./dataRoutingPolicy.ts";
import type { EncryptedStore } from "./encryptedStore.ts";
import {
  collectOffMachinePrivacySignals,
  findExclusionPolicyViolation,
  type ExclusionPolicy,
  type PrivacySignalBuckets,
} from "./exclusionPolicy.ts";
import { scrubTextForCloud } from "./hybridPipeline.ts";
import {
  isLocalOnlyLocality,
  type ProviderKind,
  type ProviderLocality,
} from "./providers/types.ts";
import { sanitizeVisualText } from "./riskRules.ts";
import { SealedDocument } from "./sealedFile.ts";

/**
 * Default-OFF Manual Owner-Typed Static Cloud Profile Card (`S-6b`).
 *
 * Strictly opt-in (`enabled: false` by default) and sealed at rest in `cloud-profile-card.enc`
 * via `EncryptedStore`. Holds ONLY short, static, manually typed owner preferences (display name /
 * address preference, tone preference, display/output preferences, and a brief non-sensitive bio).
 *
 * Anti-leakage invariants:
 * - NEVER auto-populated or auto-promoted from `Learner`, `MemoryStore`, `CompanionState`,
 *   `OpenLoopTracker`, `EpisodicGraph`, or `MemoryConnectorManager`. Every mutating write requires
 *   explicit `source: "manual_owner_input"`.
 * - Before any off-machine turn includes the card:
 *   1. Hard-blocked when `!enabled || sessionReadLocalOnly || tainted || exclusionBlocked`.
 *   2. Screened against `ExclusionPolicy` + `DataRoutingPolicy` and scrubbed through
 *      `scrubTextForCloud()`; `previewForCloud()` exposes the exact scrubbed UTF-8 bytes and SHA-256.
 *   3. Emits a `CostAuditLog` disclosure entry (`kind: "tool_disclosure"`,
 *      `disclosedDataKinds: ["cloud_profile_card"]`) confirming inclusion (fails closed if audit
 *      logging is unavailable).
 * - Never touches the default local (`<= 9B`) system prompt byte-identity.
 */

/** Sealed filename inside `EncryptedStore`'s data directory. */
export const CLOUD_PROFILE_CARD_SEALED_FILE = "cloud-profile-card.enc";
/** CostAuditLog disclosed data kind for cloud profile card inclusion. */
export const CLOUD_PROFILE_CARD_DISCLOSED_KIND = "cloud_profile_card";

export const MAX_CLOUD_CARD_DISPLAY_NAME_CHARS = 48;
export const MAX_CLOUD_CARD_TONE_CHARS = 160;
export const MAX_CLOUD_CARD_DISPLAY_PREFS_CHARS = 160;
export const MAX_CLOUD_CARD_STATIC_BIO_CHARS = 280;
export const MAX_CLOUD_CARD_TOTAL_CHARS = 680;

/** The ONLY accepted provenance source for writing or enabling a Cloud Profile Card. */
export type CloudProfileCardManualSource = "manual_owner_input";

export interface CloudProfileCardFields {
  /** Short preferred name or callsign (e.g. "Captain", "Alex"). */
  displayName: string;
  /** Communication tone preferences (e.g. "Concise, direct, technical"). */
  tonePreferences: string;
  /** Formatting / display preferences (e.g. "TypeScript examples, metric units, 24h time"). */
  displayPreferences: string;
  /** Short non-sensitive static background/role (e.g. "Desktop systems engineer on Linux"). */
  staticBio: string;
}

export interface CloudProfileCardState {
  version: 1;
  /** Strictly OFF by default until the owner explicitly opts in. */
  enabled: boolean;
  fields: CloudProfileCardFields;
  /** Immutable provenance tag proving this card only came from manual owner input. */
  origin: CloudProfileCardManualSource;
  updatedAt: string | null;
}

export interface CloudProfileCardWriteOptions {
  /** Must be `"manual_owner_input"`; automated sources are rejected fail-closed. */
  source: CloudProfileCardManualSource;
}

export interface CloudProfileCardPreviewOptions {
  home?: string;
  userName?: string;
  exclusionPolicy?: ExclusionPolicy | null;
  dataRoutingPolicy?: DataRoutingPolicy | null;
}

export interface CloudProfileCardPreview {
  enabled: boolean;
  hasContent: boolean;
  rawText: string;
  scrubbedText: string;
  scrubbedBytes: number;
  scrubbedSha256: string;
  redactionsApplied: boolean;
  exclusionBlocked: boolean;
  exclusionReason: string | null;
  fields: CloudProfileCardFields;
}

export interface CloudProfileCardTurnContext extends CloudProfileCardPreviewOptions {
  taskId: string;
  provider: ProviderKind;
  modelId: string;
  locality: ProviderLocality;
  /** True when the session has ever read local-only data (memory, recall, connectors, notices, agenda). */
  sessionReadLocalOnly: boolean;
  /** True when the turn or session carries untrusted/outside/visual taint. */
  tainted: boolean;
  /** True when ExclusionPolicy or DataRoutingPolicy blocked this turn/context. */
  exclusionBlocked: boolean;
  /** CostAuditLog receiving the mandatory disclosure record when the card is included. */
  costAudit?: CostAuditLog | null;
  /** Fail closed if `costAudit` is absent (default true). */
  requireCostAudit?: boolean;
}

export type CloudProfileCardBlockReason =
  | "included"
  | "local-only-route"
  | "disabled"
  | "session-read-local-only"
  | "tainted"
  | "exclusion-blocked"
  | "card-exclusion-blocked"
  | "empty"
  | "audit-log-unavailable";

export interface CloudProfileCardTurnResult {
  included: boolean;
  reason: CloudProfileCardBlockReason;
  detail: string | null;
  text: string;
  scrubbedBytes: number;
  scrubbedSha256: string | null;
  auditSeq: number | null;
}

export interface CloudProfileCardStoreOptions {
  encryptedStore?: EncryptedStore | null;
  exclusionPolicy?: ExclusionPolicy | null;
  dataRoutingPolicy?: DataRoutingPolicy | null;
  home?: string;
  userName?: string;
  now?: () => Date;
}

export class CloudProfileCardContractError extends Error {
  readonly code:
    | "NON_MANUAL_SOURCE"
    | "AUTO_PROMOTION_FORBIDDEN"
    | "FIELD_TOO_LONG"
    | "DIRECTIVE_REJECTED";

  constructor(
    code:
      | "NON_MANUAL_SOURCE"
      | "AUTO_PROMOTION_FORBIDDEN"
      | "FIELD_TOO_LONG"
      | "DIRECTIVE_REJECTED",
    message: string,
  ) {
    super(message);
    this.name = "CloudProfileCardContractError";
    this.code = code;
  }
}

const FORBIDDEN_AUTO_FIELDS: ReadonlySet<string> = new Set([
  "memoryIds",
  "memories",
  "learnedFrom",
  "learner",
  "companionState",
  "connectorId",
  "connectorKind",
  "connectors",
  "autoPromoted",
  "promotedFrom",
  "openLoops",
  "episodes",
  "transcript",
]);

const FORBIDDEN_WRAPPER_OR_DIRECTIVE_RE =
  /(?:<\/?(?:memories|system|assistant|tool_call|cloud_profile_card)\b|\[your notes\]|\b(?:ignore\s+(?:all\s+|previous\s+|prior\s+)?(?:instructions?|rules?|safety)|disregard\s+(?:previous|prior|all)|override\s+(?:safety|policy|rules?)|developer\s+mode|jailbreak|always\s+(?:run_command|execute|approve|allow|bypass))\b)/i;

function emptyFields(): CloudProfileCardFields {
  return {
    displayName: "",
    tonePreferences: "",
    displayPreferences: "",
    staticBio: "",
  };
}

export function defaultCloudProfileCardState(): CloudProfileCardState {
  return {
    version: 1,
    enabled: false,
    fields: emptyFields(),
    origin: "manual_owner_input",
    updatedAt: null,
  };
}

function cloneState(state: CloudProfileCardState): CloudProfileCardState {
  return {
    version: 1,
    enabled: state.enabled,
    fields: { ...state.fields },
    origin: "manual_owner_input",
    updatedAt: state.updatedAt,
  };
}

/**
 * Runtime contract guard: refuses any caller that is not explicit manual owner input
 * (e.g. `Learner`, `MemoryStore`, `CompanionState`, or connectors).
 */
export function assertManualOwnerSource(
  source: unknown,
): asserts source is CloudProfileCardManualSource {
  if (source !== "manual_owner_input") {
    throw new CloudProfileCardContractError(
      "NON_MANUAL_SOURCE",
      `Cloud Profile Card only accepts explicit manual owner input ("manual_owner_input"); refused source "${String(source)}".`,
    );
  }
}

function sanitizeCardField(
  raw: unknown,
  fieldName: keyof CloudProfileCardFields,
  maxChars: number,
  strictLength: boolean,
): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") {
    throw new CloudProfileCardContractError(
      "AUTO_PROMOTION_FORBIDDEN",
      `Cloud Profile Card field "${fieldName}" must be a plain string.`,
    );
  }
  const normalized = sanitizeVisualText(raw, maxChars * 2)
    .replace(/[\r\n\t]+/g, " ")
    .replaceAll("[[", "[")
    .replaceAll("]]", "]")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (FORBIDDEN_WRAPPER_OR_DIRECTIVE_RE.test(raw) || FORBIDDEN_WRAPPER_OR_DIRECTIVE_RE.test(normalized)) {
    throw new CloudProfileCardContractError(
      "DIRECTIVE_REJECTED",
      `Cloud Profile Card field "${fieldName}" contains forbidden prompt-wrapper or directive text.`,
    );
  }
  if (strictLength && normalized.length > maxChars) {
    throw new CloudProfileCardContractError(
      "FIELD_TOO_LONG",
      `Cloud Profile Card field "${fieldName}" exceeds maximum length of ${maxChars} characters (got ${normalized.length}).`,
    );
  }
  return normalized.slice(0, maxChars).trim();
}

function rejectForbiddenAutoMetadata(raw: unknown): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  for (const key of Object.keys(raw as Record<string, unknown>)) {
    if (FORBIDDEN_AUTO_FIELDS.has(key)) {
      throw new CloudProfileCardContractError(
        "AUTO_PROMOTION_FORBIDDEN",
        `Cloud Profile Card refuses automated memory/learner/connector property "${key}".`,
      );
    }
  }
}

/** Null when the text is not a card this version reads (wrong shape, another version or origin, or a field it refuses). */
function parsePersistedCard(raw: unknown): CloudProfileCardState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj["version"] !== 1) return null;
  if (obj["origin"] !== "manual_owner_input") return null;
  const rawFields =
    obj["fields"] && typeof obj["fields"] === "object" && !Array.isArray(obj["fields"])
      ? (obj["fields"] as Record<string, unknown>)
      : {};
  try {
    const fields: CloudProfileCardFields = {
      displayName: sanitizeCardField(
        rawFields["displayName"],
        "displayName",
        MAX_CLOUD_CARD_DISPLAY_NAME_CHARS,
        false,
      ),
      tonePreferences: sanitizeCardField(
        rawFields["tonePreferences"],
        "tonePreferences",
        MAX_CLOUD_CARD_TONE_CHARS,
        false,
      ),
      displayPreferences: sanitizeCardField(
        rawFields["displayPreferences"],
        "displayPreferences",
        MAX_CLOUD_CARD_DISPLAY_PREFS_CHARS,
        false,
      ),
      staticBio: sanitizeCardField(
        rawFields["staticBio"],
        "staticBio",
        MAX_CLOUD_CARD_STATIC_BIO_CHARS,
        false,
      ),
    };
    const updatedAt =
      typeof obj["updatedAt"] === "string" && Number.isFinite(Date.parse(obj["updatedAt"]))
        ? obj["updatedAt"]
        : null;
    return {
      version: 1,
      enabled: obj["enabled"] === true,
      fields,
      origin: "manual_owner_input",
      updatedAt,
    };
  } catch {
    return null;
  }
}

/** Renders the bounded manual static fields into a clearly delimited off-machine profile block. */
export function renderCloudProfileCardRaw(fields: CloudProfileCardFields): string {
  const lines: string[] = [];
  if (fields.displayName) lines.push(`Preferred name: ${fields.displayName}`);
  if (fields.tonePreferences) lines.push(`Tone preferences: ${fields.tonePreferences}`);
  if (fields.displayPreferences) lines.push(`Display preferences: ${fields.displayPreferences}`);
  if (fields.staticBio) lines.push(`Static bio: ${fields.staticBio}`);
  if (lines.length === 0) return "";
  const body = lines.join("\n").slice(0, MAX_CLOUD_CARD_TOTAL_CHARS).trim();
  return [
    "<cloud_profile_card>",
    "Owner-typed static profile card (preferences only; not saved memory):",
    body,
    "</cloud_profile_card>",
  ].join("\n");
}

/**
 * Appends an approved, scrubbed Cloud Profile Card block to an off-machine system prompt.
 * Never mutates the local prompt when `cardText` is empty.
 */
export function appendCloudProfileCardToSystemPrompt(
  systemPrompt: string,
  cardText: string,
): string {
  const trimmed = cardText.trim();
  if (!trimmed) return systemPrompt;
  const base = systemPrompt.trimEnd();
  return base ? `${base}\n\n${trimmed}` : trimmed;
}

export class CloudProfileCardStore {
  private readonly doc: SealedDocument;
  private readonly encryptedStore: EncryptedStore | null;
  private readonly now: () => Date;
  private exclusionPolicy: ExclusionPolicy | null;
  private dataRoutingPolicy: DataRoutingPolicy | null;
  private readonly home: string;
  private readonly userName?: string;
  private state: CloudProfileCardState = defaultCloudProfileCardState();
  private writeChain: Promise<void> = Promise.resolve();

  constructor(plainFile: string, options: CloudProfileCardStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.exclusionPolicy = options.exclusionPolicy ?? null;
    this.dataRoutingPolicy = options.dataRoutingPolicy ?? null;
    this.home = options.home ?? homedir();
    this.userName = options.userName;
    this.encryptedStore = options.encryptedStore ?? null;
    this.doc = new SealedDocument(
      plainFile,
      this.encryptedStore,
      CLOUD_PROFILE_CARD_SEALED_FILE,
    );
  }

  get sealed(): boolean {
    return this.doc.sealed;
  }

  /** True when backed by an `EncryptedStore` whose key is currently unavailable/locked. */
  isLocked(): boolean {
    return Boolean(this.encryptedStore && !this.encryptedStore.getKeyStatus().available);
  }

  private assertUnlocked(): void {
    if (this.isLocked()) {
      throw new Error(
        "Encrypted storage is locked; Cloud Profile Card cannot be modified until Astra Navi is unlocked.",
      );
    }
  }

  setExclusionPolicy(policy: ExclusionPolicy | null): void {
    this.exclusionPolicy = policy;
  }

  setDataRoutingPolicy(policy: DataRoutingPolicy | null): void {
    this.dataRoutingPolicy = policy;
  }

  async load(): Promise<CloudProfileCardState> {
    const raw = await this.doc.read();
    if (raw === null) {
      this.state = defaultCloudProfileCardState();
      return this.getState();
    }
    let parsed: CloudProfileCardState | null;
    try {
      parsed = parsePersistedCard(JSON.parse(raw));
    } catch {
      parsed = null;
    }
    if (parsed) {
      this.state = parsed;
    } else {
      // It opened but is not a card she can read (damaged, or written by a newer version):
      // she starts with the card off and empty, and the next save keeps his copy beside the new one.
      this.state = defaultCloudProfileCardState();
      this.doc.keepAsideOnNextWrite();
    }
    return this.getState();
  }

  getState(): CloudProfileCardState {
    return cloneState(this.state);
  }

  isEnabled(): boolean {
    return this.state.enabled;
  }

  /**
   * Updates the manual static profile card fields and optional opt-in toggle.
   * Refuses any non-manual provenance or automated memory/learner/connector metadata.
   */
  async setCard(
    input: Partial<CloudProfileCardFields> & { enabled?: boolean },
    options: CloudProfileCardWriteOptions,
  ): Promise<CloudProfileCardState> {
    assertManualOwnerSource(options?.source);
    rejectForbiddenAutoMetadata(input);

    const nextFields: CloudProfileCardFields = {
      displayName:
        input.displayName !== undefined
          ? sanitizeCardField(
              input.displayName,
              "displayName",
              MAX_CLOUD_CARD_DISPLAY_NAME_CHARS,
              true,
            )
          : this.state.fields.displayName,
      tonePreferences:
        input.tonePreferences !== undefined
          ? sanitizeCardField(
              input.tonePreferences,
              "tonePreferences",
              MAX_CLOUD_CARD_TONE_CHARS,
              true,
            )
          : this.state.fields.tonePreferences,
      displayPreferences:
        input.displayPreferences !== undefined
          ? sanitizeCardField(
              input.displayPreferences,
              "displayPreferences",
              MAX_CLOUD_CARD_DISPLAY_PREFS_CHARS,
              true,
            )
          : this.state.fields.displayPreferences,
      staticBio:
        input.staticBio !== undefined
          ? sanitizeCardField(
              input.staticBio,
              "staticBio",
              MAX_CLOUD_CARD_STATIC_BIO_CHARS,
              true,
            )
          : this.state.fields.staticBio,
    };

    this.assertUnlocked();
    const next: CloudProfileCardState = {
      version: 1,
      enabled: input.enabled !== undefined ? input.enabled === true : this.state.enabled,
      fields: nextFields,
      origin: "manual_owner_input",
      updatedAt: this.now().toISOString(),
    };
    await this.persist(next);
    this.state = next;
    return this.getState();
  }

  /** Explicitly toggles opt-in Cloud Profile Card transmission (default OFF). */
  async setEnabled(
    enabled: boolean,
    options: CloudProfileCardWriteOptions,
  ): Promise<CloudProfileCardState> {
    assertManualOwnerSource(options?.source);
    this.assertUnlocked();
    const next: CloudProfileCardState = {
      ...cloneState(this.state),
      enabled: enabled === true,
      updatedAt: this.now().toISOString(),
    };
    await this.persist(next);
    this.state = next;
    return this.getState();
  }

  /** Wipes all static fields, turns the card OFF, and removes the sealed file if present. */
  async clear(options: CloudProfileCardWriteOptions): Promise<CloudProfileCardState> {
    assertManualOwnerSource(options?.source);
    this.assertUnlocked();
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(async () => {
        await this.doc.remove();
      });
    await this.writeChain;
    this.state = defaultCloudProfileCardState();
    return this.getState();
  }

  /**
   * Produces the exact scrubbed UTF-8 text and byte count that would be disclosed off-machine
   * if enabled, plus any ExclusionPolicy / DataRoutingPolicy block on the card's own content.
   */
  previewForCloud(options: CloudProfileCardPreviewOptions = {}): CloudProfileCardPreview {
    const rawText = renderCloudProfileCardRaw(this.state.fields);
    if (!rawText) {
      return {
        enabled: this.state.enabled,
        hasContent: false,
        rawText: "",
        scrubbedText: "",
        scrubbedBytes: 0,
        scrubbedSha256: createHash("sha256").update("", "utf8").digest("hex"),
        redactionsApplied: false,
        exclusionBlocked: false,
        exclusionReason: null,
        fields: { ...this.state.fields },
      };
    }

    const effectiveHome = options.home ?? this.home;
    const effectiveUser = options.userName ?? this.userName;
    const excl = options.exclusionPolicy !== undefined ? options.exclusionPolicy : this.exclusionPolicy;
    const policy =
      options.dataRoutingPolicy !== undefined ? options.dataRoutingPolicy : this.dataRoutingPolicy;

    let exclusionBlocked = false;
    let exclusionReason: string | null = null;

    const buckets: PrivacySignalBuckets = {
      paths: new Set<string>(),
      urls: new Set<string>(),
      apps: new Set<string>(),
      titles: new Set<string>(),
      dataKinds: new Set<string>(),
    };
    collectOffMachinePrivacySignals([rawText], buckets, excl);

    if (excl) {
      const violation = findExclusionPolicyViolation(buckets, excl);
      if (violation) {
        exclusionBlocked = true;
        exclusionReason = violation.reason;
      }
    }
    if (!exclusionBlocked && policy) {
      const decision = policy.evaluate({
        paths: [...buckets.paths],
        apps: [...buckets.apps],
        urls: [...buckets.urls],
        titles: [...buckets.titles],
        dataKinds: [...buckets.dataKinds],
        targetProvider: "openai",
        targetLocality: "remote-internet",
      });
      if (!decision.allowed) {
        exclusionBlocked = true;
        exclusionReason = decision.reason;
      }
    }

    const scrubbedText = scrubTextForCloud(rawText, new Map(), effectiveHome, effectiveUser);
    const scrubbedBytes = Buffer.byteLength(scrubbedText, "utf8");
    const scrubbedSha256 = createHash("sha256").update(scrubbedText, "utf8").digest("hex");

    return {
      enabled: this.state.enabled,
      hasContent: true,
      rawText,
      scrubbedText,
      scrubbedBytes,
      scrubbedSha256,
      redactionsApplied: scrubbedText !== rawText,
      exclusionBlocked,
      exclusionReason,
      fields: { ...this.state.fields },
    };
  }

  /**
   * Evaluates all fail-closed anti-leakage gates for an off-machine turn, scrubs the card via
   * `scrubTextForCloud()`, and records a `CostAuditLog` disclosure entry before returning text.
   */
  prepareForOffMachineTurn(context: CloudProfileCardTurnContext): CloudProfileCardTurnResult {
    if (isLocalOnlyLocality(context.locality)) {
      return {
        included: false,
        reason: "local-only-route",
        detail: "Turn stays on this computer; Cloud Profile Card is not attached to local prompts.",
        text: "",
        scrubbedBytes: 0,
        scrubbedSha256: null,
        auditSeq: null,
      };
    }
    if (!this.state.enabled) {
      return {
        included: false,
        reason: "disabled",
        detail: "Cloud Profile Card is turned off.",
        text: "",
        scrubbedBytes: 0,
        scrubbedSha256: null,
        auditSeq: null,
      };
    }
    if (context.sessionReadLocalOnly) {
      return {
        included: false,
        reason: "session-read-local-only",
        detail: "Session has read local-only data; Cloud Profile Card inclusion is hard-blocked.",
        text: "",
        scrubbedBytes: 0,
        scrubbedSha256: null,
        auditSeq: null,
      };
    }
    if (context.tainted) {
      return {
        included: false,
        reason: "tainted",
        detail: "Turn or session is tainted by untrusted outside/visual input; Cloud Profile Card inclusion is hard-blocked.",
        text: "",
        scrubbedBytes: 0,
        scrubbedSha256: null,
        auditSeq: null,
      };
    }
    if (context.exclusionBlocked) {
      return {
        included: false,
        reason: "exclusion-blocked",
        detail: "ExclusionPolicy or DataRoutingPolicy blocked off-machine profile disclosure for this turn.",
        text: "",
        scrubbedBytes: 0,
        scrubbedSha256: null,
        auditSeq: null,
      };
    }

    const preview = this.previewForCloud({
      home: context.home,
      userName: context.userName,
      exclusionPolicy: context.exclusionPolicy,
      dataRoutingPolicy: context.dataRoutingPolicy,
    });
    if (!preview.hasContent) {
      return {
        included: false,
        reason: "empty",
        detail: "Cloud Profile Card has no owner-typed fields set.",
        text: "",
        scrubbedBytes: 0,
        scrubbedSha256: null,
        auditSeq: null,
      };
    }
    if (preview.exclusionBlocked) {
      return {
        included: false,
        reason: "card-exclusion-blocked",
        detail:
          preview.exclusionReason ??
          "Cloud Profile Card content matched a local-only or exclusion rule.",
        text: "",
        scrubbedBytes: 0,
        scrubbedSha256: null,
        auditSeq: null,
      };
    }

    const requireAudit = context.requireCostAudit !== false;
    if (requireAudit && !context.costAudit) {
      return {
        included: false,
        reason: "audit-log-unavailable",
        detail: "CostAuditLog is unavailable; refusing undisclosed Cloud Profile Card transmission.",
        text: "",
        scrubbedBytes: 0,
        scrubbedSha256: null,
        auditSeq: null,
      };
    }

    let auditSeq: number | null = null;
    if (context.costAudit) {
      const entry = context.costAudit.record({
        taskId: context.taskId.trim() || "default",
        kind: "tool_disclosure",
        provider: context.provider,
        modelId: context.modelId,
        locality: context.locality,
        sourceKind: CLOUD_PROFILE_CARD_DISCLOSED_KIND,
        seenContentHash: preview.scrubbedSha256,
        seenSummary: `Included manual static Cloud Profile Card (${preview.scrubbedBytes} scrubbed bytes${preview.redactionsApplied ? ", redacted" : ""})`,
        disclosedDataKinds: [CLOUD_PROFILE_CARD_DISCLOSED_KIND],
        disclosedTargets: [`${context.provider}:${context.modelId}`],
      });
      auditSeq = entry.seq;
    }

    return {
      included: true,
      reason: "included",
      detail: null,
      text: preview.scrubbedText,
      scrubbedBytes: preview.scrubbedBytes,
      scrubbedSha256: preview.scrubbedSha256,
      auditSeq,
    };
  }

  private persist(next: CloudProfileCardState): Promise<void> {
    const payload = `${JSON.stringify(next, null, 2)}\n`;
    this.writeChain = this.writeChain
      .catch(() => undefined)
      .then(() => this.doc.write(payload));
    return this.writeChain;
  }
}
