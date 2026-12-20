/**
 * Type-only IPC contract for Phase v6.2 Track 2 mounted Settings surfaces:
 *   1. Smart Home (Matter 1.4 + Experimental 1.5.1 Cameras WebRTC RAM-only signaling)
 *   2. Plugins -> Verification Badges (Quint + Verus + Z3 + Ed25519 attestations)
 *   3. Dreaming 3.0 Compartments (DurableUn skills/style ONLY + BF16->INT4 audit badge)
 *
 * Strictly type-only (zero runtime exports -> 0 `out/preload/chunks/`).
 */
import type {
  Dreaming3CandidateInput,
  Dreaming3DurableUnAuditReceipt,
  Dreaming3LocalRunnerProbe,
  Dreaming3StatusSnapshot,
} from "../core/dreaming3Compartments.ts";
import type {
  CommissionedMatter14Device,
  Matter14AuditEntry,
  Matter14CommandName,
  Matter14InvokeResult,
  Matter14ReadResult,
  Matter15WebRtcSignalEnvelope,
  Matter15WebRtcSignalRequest,
  MatterCapabilityScope,
  MatterControllerStatusSnapshot,
} from "../core/matter14Local.ts";
import type { FormalVerificationStatusSummary } from "../core/proofCarryingWasi.ts";

// ─── 1. Smart Home (Matter 1.4 + Experimental 1.5.1 Cameras) ─────────────────

export interface SmartHomeMatterCommissionRequest {
  readonly pairingCode: string;
  readonly name?: string;
  readonly nodeId?: string;
  readonly host?: string;
  readonly port?: number;
  readonly roomId?: string;
  readonly clusters?: readonly (number | string)[];
  readonly capabilityScopes?: readonly MatterCapabilityScope[];
}

export interface SmartHomeMatterReadRequest {
  readonly nodeId: string;
  readonly cluster: number | string;
}

export interface SmartHomeMatterInvokeRequest {
  readonly nodeId: string;
  readonly cluster: number | string;
  readonly command: Matter14CommandName;
  readonly args?: Record<string, unknown>;
  readonly captainConfirmed?: boolean;
}

export interface SmartHomeMatterActionResult<T = unknown> {
  readonly ok: boolean;
  readonly result?: T;
  readonly status?: MatterControllerStatusSnapshot;
  readonly auditLog?: readonly Matter14AuditEntry[];
  readonly error?: string;
}

export interface SmartHomeMatterBridge {
  status(): Promise<{
    readonly status: MatterControllerStatusSnapshot;
    readonly auditLog: readonly Matter14AuditEntry[];
  }>;
  commissionWithCode(
    req: SmartHomeMatterCommissionRequest,
  ): Promise<SmartHomeMatterActionResult<CommissionedMatter14Device>>;
  readCluster(
    req: SmartHomeMatterReadRequest,
  ): Promise<SmartHomeMatterActionResult<Matter14ReadResult>>;
  invokeCommand(
    req: SmartHomeMatterInvokeRequest,
  ): Promise<SmartHomeMatterActionResult<Matter14InvokeResult>>;
  removeDevice(nodeId: string): Promise<SmartHomeMatterActionResult<{ readonly removed: boolean }>>;
  setExperimentalCameras(input: {
    readonly enabled: boolean;
    readonly captainOptIn?: boolean;
  }): Promise<SmartHomeMatterActionResult<{ readonly experimentalMatterCameras: boolean }>>;
  signalExperimentalCameraWebRtc(
    req: Matter15WebRtcSignalRequest & { readonly captainConfirmed?: boolean },
  ): Promise<SmartHomeMatterActionResult<Matter15WebRtcSignalEnvelope>>;
}

// ─── 2. Dreaming 3.0 (DurableUn Skills/Style Compartments) ───────────────────

export interface Dreaming3ToggleRequest {
  readonly enabled: boolean;
  readonly captainOptIn?: boolean;
  readonly clearKillSwitch?: boolean;
}

export interface Dreaming3RetrainRequest {
  readonly compartmentId: string;
  readonly baseModelSha256?: string;
  readonly useLocalGguf?: boolean;
  readonly rank?: number;
  readonly steps?: number;
}

export interface Dreaming3WipeRequest {
  readonly compartmentId: string;
  readonly withErasureCascade?: boolean;
  readonly reason?: string;
}

export interface Dreaming3WipeResultView {
  readonly ok: boolean;
  readonly wiped: boolean;
  readonly filesRemoved: number;
  readonly zeroizedBytes: number;
  readonly clearedStagingManifests: number;
  readonly newEpoch: number;
  readonly erasureReceiptId: string | null;
  readonly erasureReceiptHash: string | null;
  readonly status: Dreaming3StatusSnapshot;
  readonly error?: string;
}

export interface Dreaming3CompartmentsBridge {
  status(): Promise<Dreaming3StatusSnapshot>;
  probeEnv(): Promise<Dreaming3LocalRunnerProbe>;
  setEnabled(req: Dreaming3ToggleRequest): Promise<{
    readonly ok: boolean;
    readonly enabled: boolean;
    readonly status: Dreaming3StatusSnapshot;
    readonly error?: string;
  }>;
  admitRecord(candidate: Dreaming3CandidateInput): Promise<{
    readonly ok: boolean;
    readonly admitted: boolean;
    readonly code?: string;
    readonly reasons?: readonly string[];
    readonly status: Dreaming3StatusSnapshot;
    readonly error?: string;
  }>;
  retrainCompartment(req: Dreaming3RetrainRequest): Promise<{
    readonly ok: boolean;
    readonly epoch?: number;
    readonly adapterSha256?: string;
    readonly status: Dreaming3StatusSnapshot;
    readonly error?: string;
  }>;
  wipeCompartment(req: Dreaming3WipeRequest): Promise<Dreaming3WipeResultView>;
  recordAuditReceipt(receipt: Dreaming3DurableUnAuditReceipt): Promise<{
    readonly ok: boolean;
    readonly receipt?: Dreaming3DurableUnAuditReceipt;
    readonly status: Dreaming3StatusSnapshot;
    readonly error?: string;
  }>;
}

// ─── 3. Plugins -> Formal Verification Badges (Quint + Verus + Z3 + Ed25519) ─

export interface PluginsFormalVerificationBridge {
  status(): Promise<FormalVerificationStatusSummary>;
}
