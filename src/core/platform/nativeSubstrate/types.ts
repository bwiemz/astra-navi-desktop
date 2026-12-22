import type { ChildProcess, StdioOptions } from "node:child_process";

export type NativeFrameTypeCode =
  | 0x01
  | 0x02
  | 0x03
  | 0x04
  | 0x05
  | 0x06
  | 0x07
  | 0x08
  | 0x09
  | 0x0a
  | 0x0b
  | 0x7f;

export type ShmemLeaseStateCode = 0 | 1 | 2 | 3 | 4 | 5;
export type ShmemTakeoverTierCode = 0 | 1 | 2 | 3 | 4 | 5;
export type ActionCommandOpcodeCode = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export type ActionCommandStatusCode = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

export interface NativeFrame {
  version?: number;
  type: NativeFrameTypeCode;
  flags?: number;
  payload: Buffer;
}

export interface DecodedNativeFrame {
  version: number;
  type: NativeFrameTypeCode;
  flags: number;
  payload: Buffer;
}

export interface BinaryAudioPcmChunk {
  sampleRateHz: number;
  channels: number;
  bitsPerSample: number;
  format: "pcm16le" | "f32le";
  streamFlags: number;
  pcm: Buffer;
}

export interface BinaryPathValidationOptions {
  platform?: NodeJS.Platform;
  checkDisk?: boolean;
  rejectSymlinks?: boolean;
  allowedRoots?: readonly string[];
}

export type BinaryPathValidationResult =
  | { ok: true; resolvedPath: string }
  | { ok: false; reason: string };

export type NativeSignatureVerifier = (
  binaryPath: string,
) => Promise<{ ok: boolean; signer?: string; reason?: string }>;

export interface NativeBinaryVerificationOptions extends BinaryPathValidationOptions {
  /** Optional pinned lowercase/uppercase 64-hex SHA-256 digest; fail-closed on mismatch. */
  expectedSha256?: string;
  /** Optional OS code-signature verification hook; fail-closed on false or error. */
  verifySignature?: NativeSignatureVerifier;
}

export type NativeBinaryVerificationResult =
  | { ok: true; resolvedPath: string; sha256?: string; signer?: string }
  | { ok: false; reason: string };

/** Opt-in configuration accepted by platform adapters to enable `NativeSubstrateSupervisor`. */
export interface NativeSubstrateAdapterConfig {
  enabled?: boolean;
  binaryPath?: string | null;
  expectedSha256?: string;
  verifySignature?: NativeSignatureVerifier;
  maxRestarts?: number;
  requestTimeoutMs?: number;
}

// ---------- Structured RPC Result Contracts ----------

export interface NativeHelloResult {
  ok: boolean;
  authenticated: boolean;
  backend: string;
  platform: string;
  version: string;
  protocolVersion: number;
  nonceEcho?: string;
  capabilities: string[];
}

export interface NativeCapabilitiesResult {
  platform: string;
  backend: string;
  version: string;
  protocolVersion: number;
  framing: string;
  binaryAudioPcm: boolean;
  cursorAndWindow: boolean;
  mediaState: boolean;
  [key: string]: unknown;
}

export interface NativeCursorAndWindowResult {
  cursor: {
    x: number;
    y: number;
    available: boolean;
  };
  window: {
    id?: string;
    app: string;
    title: string;
    pid?: number;
  } | null;
  focusedElement?: {
    role: string;
    name?: string;
    redacted?: boolean;
  } | null;
  titleRedacted: boolean;
  source: string;
}

export interface NativeMicActiveClient {
  pid?: number;
  app: string;
  streamName?: string;
}

export interface NativeMediaPlayerInfo {
  player: string;
  status: string;
  title?: string;
}

export interface NativeMediaStateResult {
  mediaPlaying: boolean;
  players: NativeMediaPlayerInfo[];
  micActive: boolean;
  micActiveClients: NativeMicActiveClient[];
  source: string;
}

export interface NativeSubstrateEvent {
  event: string;
  data: Record<string, unknown>;
}

export type NativeSubstrateState =
  | "idle"
  | "starting"
  | "ready"
  | "backoff"
  | "degraded"
  | "disposed";

export interface NativeSubstrateDiagnostics {
  platform: "linux" | "win32" | "darwin";
  state: NativeSubstrateState;
  binaryPath: string | null;
  verifiedSha256: string | null;
  activePid: number | null;
  restartCount: number;
  maxRestarts: number;
  backoffMs: number;
  degradedReason: string | null;
  capabilities: string[];
}

export type NativeSpawnProcessFn = (
  command: string,
  args: readonly string[],
  options: {
    stdio: StdioOptions;
    env: NodeJS.ProcessEnv;
    windowsHide?: boolean;
  },
) => ChildProcess;

export interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface PendingPong {
  expected: string;
  sentAt: number;
  resolve: (value: { ok: boolean; latencyMs: number }) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface PendingPcm {
  resolve: (chunk: BinaryAudioPcmChunk) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export interface ShmemControlPlaneSnapshot {
  readonly magic: string;
  readonly version: number;
  readonly controlEpoch: bigint;
  readonly safetyFlags: number;
  readonly leaseState: ShmemLeaseStateCode;
  readonly leaseTargetPid: number;
  readonly activeCaptureFps: number;
  readonly lastTakeoverNs: bigint;
  readonly ringHead: number;
  readonly ringTail: number;
  readonly takeoverTier: ShmemTakeoverTierCode;
  readonly capabilityBits: number;
  readonly lastRoiHash: bigint;
}

export interface ActionCommandInput {
  readonly epoch?: bigint;
  readonly expectedRoiHash?: bigint;
  readonly opcode: ActionCommandOpcodeCode;
  readonly flags?: number;
  /** Normalized `[0.0, 1.0]` X coordinate (default `0`). */
  readonly xNorm?: number;
  /** Normalized `[0.0, 1.0]` Y coordinate (default `0`). */
  readonly yNorm?: number;
  /** Pointer button (`1=left, 2=right, 3=middle`) or OS keycode. */
  readonly buttonOrKeycode?: number;
  /** Clicks (`0..3`), scroll notches (`-20..20`), or repeat/hold duration (`0..5000`). */
  readonly aux?: number;
  /** Target window PID (`0` = any leased PID). */
  readonly targetPid?: number;
  readonly enqueuedNs?: bigint;
}

export interface DecodedActionCommand {
  readonly slotIndex: number;
  readonly seq: number;
  readonly epoch: bigint;
  readonly expectedRoiHash: bigint;
  readonly enqueuedNs: bigint;
  readonly opcode: ActionCommandOpcodeCode;
  readonly flags: number;
  readonly xNorm: number;
  readonly yNorm: number;
  readonly xNormFp: number;
  readonly yNormFp: number;
  readonly buttonOrKeycode: number;
  readonly aux: number;
  readonly targetPid: number;
  readonly status: ActionCommandStatusCode;
  readonly completedNs: bigint;
}

export interface ActionEnqueueResult {
  readonly ok: boolean;
  readonly slotIndex?: number;
  readonly seq?: number;
  readonly epoch?: bigint;
  readonly reason?: string;
}

export interface ActionCommitReceipt {
  readonly committed: boolean;
  readonly status: ActionCommandStatusCode;
  readonly slotIndex: number;
  readonly seq: number;
  readonly cmdEpoch: bigint;
  readonly liveEpoch: bigint;
  readonly safetyFlags: number;
  readonly latencyNs: bigint;
  readonly reason?: string;
}

export interface ActionPreCommitHooks {
  /** Synchronous pre-commit modal guard (UAC/password/banking/CJK dialog check). */
  readonly checkModal?: () => { blocked: boolean; reason?: string };
  /** Optional live ROI hash override (defaults to `controlPlane.lastRoiHash()`). */
  readonly liveRoiHash?: () => bigint;
  /** Optional high-resolution monotonic clock in nanoseconds. */
  readonly nowNs?: () => bigint;
}

export interface ZeroCopyDamageRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ZeroCopyCaptureDamageMeta {
  readonly frameSeq: number;
  readonly capturedNs: bigint;
  readonly width: number;
  readonly height: number;
  readonly roiHash: bigint;
  readonly transport: "dxgi_nt_handle" | "pipewire_dmabuf" | "pipewire_memfd" | "iosurface_xpc";
  readonly dirtyRects: readonly ZeroCopyDamageRect[];
  readonly moveRectCount: number;
  readonly fastSkip: boolean;
}
