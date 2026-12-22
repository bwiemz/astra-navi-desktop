import {
  ACTION_COORD_FP_SCALE,
  ACTION_RING_OFFSET,
  ACTION_RING_SLOTS,
  ACTION_SLOT_BYTES,
  ActionCommandFlags,
  ActionCommandStatus,
  ALL_SHMEM_SAFETY_FLAGS,
  assertValidCoordNorm,
  CP_U32_RING_HEAD,
  CP_U32_RING_TAIL,
  defaultNowNs,
  ShmemLeaseState,
  ShmemSafetyFlags,
  VALID_ACTION_OPCODES,
} from "./shmemConstants.ts";
import type {
  ActionCommandInput,
  ActionCommitReceipt,
  ActionCommandStatusCode,
  ActionEnqueueResult,
  ActionPreCommitHooks,
  DecodedActionCommand,
  ShmemLeaseStateCode,
} from "./types.ts";

export interface RingControlPlaneOps {
  controlEpoch(): bigint;
  safetyFlags(): number;
  leaseState(): ShmemLeaseStateCode;
  leaseTargetPid(): number;
  lastRoiHash(): bigint;
  triggerModalGuardPause(nowNs?: bigint): { epoch: bigint };
  isOsShmBacked(): boolean;
  syncFromOsFile(): boolean;
  syncToOsFile(): void;
  writeRingSlotToOsFile(slotIndex: number, slotBytes: Uint8Array): void;
}

export interface ActionRingOpsContext {
  buffer: SharedArrayBuffer;
  view: DataView;
  u32: Uint32Array;
  u64: BigUint64Array;
  controlPlane: RingControlPlaneOps;
  takeNextSeq(): number;
  readSlot(slotIndex: number): DecodedActionCommand;
}

export function enqueueActionCommandImpl(
  ctx: ActionRingOpsContext,
  cmd: ActionCommandInput,
): ActionEnqueueResult {
    if (!VALID_ACTION_OPCODES.has(cmd.opcode)) {
      return { ok: false, reason: `Unsupported action opcode: ${String(cmd.opcode)}.` };
    }
    const flags = cmd.flags ?? ActionCommandFlags.NONE;
    if (!Number.isInteger(flags) || flags < 0 || flags > 0xffff) {
      return { ok: false, reason: `Invalid action flags: ${String(flags)}.` };
    }
    let xFp: number;
    let yFp: number;
    try {
      xFp = assertValidCoordNorm(cmd.xNorm ?? 0, "xNorm");
      yFp = assertValidCoordNorm(cmd.yNorm ?? 0, "yNorm");
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
    const buttonOrKeycode = cmd.buttonOrKeycode ?? 0;
    if (
      !Number.isFinite(buttonOrKeycode) ||
      !Number.isInteger(buttonOrKeycode) ||
      buttonOrKeycode < 0 ||
      buttonOrKeycode > 0xffff_ffff
    ) {
      return { ok: false, reason: "Invalid buttonOrKeycode." };
    }
    const aux = cmd.aux ?? 0;
    if (!Number.isFinite(aux) || !Number.isInteger(aux) || aux < -10_000 || aux > 10_000) {
      return { ok: false, reason: "Invalid aux parameter (out of bounds or non-finite)." };
    }
    const targetPid = cmd.targetPid ?? 0;
    if (!Number.isInteger(targetPid) || targetPid < 0 || targetPid > 0xffff_ffff) {
      return { ok: false, reason: "Invalid targetPid." };
    }
    const expectedRoiHash = cmd.expectedRoiHash ?? 0n;
    if (expectedRoiHash < 0n || expectedRoiHash > 0xffff_ffff_ffff_ffffn) {
      return { ok: false, reason: "Invalid expectedRoiHash." };
    }

    const epoch = cmd.epoch ?? ctx.controlPlane.controlEpoch();
    if (typeof epoch !== "bigint" || epoch < 0n || epoch > 0xffff_ffff_ffff_ffffn) {
      return { ok: false, reason: "Invalid epoch (must be unsigned 64-bit bigint)." };
    }
    const enqueuedNs = cmd.enqueuedNs ?? defaultNowNs();
    if (typeof enqueuedNs !== "bigint" || enqueuedNs < 0n || enqueuedNs > 0xffff_ffff_ffff_ffffn) {
      return { ok: false, reason: "Invalid enqueuedNs (must be unsigned 64-bit bigint)." };
    }

    if (ctx.controlPlane.isOsShmBacked()) {
      ctx.controlPlane.syncFromOsFile();
    }
    const head = Atomics.load(ctx.u32, CP_U32_RING_HEAD) >>> 0;
    const tail = Atomics.load(ctx.u32, CP_U32_RING_TAIL) >>> 0;
    const used = (head - tail) >>> 0;
    if (used >= ACTION_RING_SLOTS) {
      return { ok: false, reason: "ActionCommandRing is full (64 slots occupied)." };
    }

    const slotIndex = head & (ACTION_RING_SLOTS - 1);
    const slotByteOffset = ACTION_RING_OFFSET + slotIndex * ACTION_SLOT_BYTES;
    const slotU32Offset = slotByteOffset >>> 2;
    const slotU64Offset = slotByteOffset >>> 3;
    const seq = ctx.takeNextSeq();

    Atomics.store(ctx.u64, slotU64Offset + 0, epoch);
    Atomics.store(ctx.u64, slotU64Offset + 1, expectedRoiHash);
    Atomics.store(ctx.u64, slotU64Offset + 2, enqueuedNs);
    ctx.view.setUint32(slotByteOffset + 24, seq >>> 0, true);
    ctx.view.setUint16(slotByteOffset + 28, cmd.opcode, true);
    ctx.view.setUint16(slotByteOffset + 30, flags, true);
    ctx.view.setInt32(slotByteOffset + 32, xFp, true);
    ctx.view.setInt32(slotByteOffset + 36, yFp, true);
    ctx.view.setUint32(slotByteOffset + 40, buttonOrKeycode >>> 0, true);
    ctx.view.setInt32(slotByteOffset + 44, aux, true);
    ctx.view.setUint32(slotByteOffset + 48, targetPid >>> 0, true);
    Atomics.store(ctx.u64, slotU64Offset + 7, 0n);
    Atomics.store(ctx.u32, slotU32Offset + 13, ActionCommandStatus.QUEUED);

    // Publish slot by advancing ring_head with release semantics.
    Atomics.store(ctx.u32, CP_U32_RING_HEAD, (head + 1) >>> 0);
    if (ctx.controlPlane.isOsShmBacked()) {
      ctx.controlPlane.writeRingSlotToOsFile(
        slotIndex,
        new Uint8Array(ctx.buffer, slotByteOffset, ACTION_SLOT_BYTES),
      );
      ctx.controlPlane.syncToOsFile();
    }
    return { ok: true, slotIndex, seq, epoch };
}

export function consumeAndCommitActionImpl(
  ctx: ActionRingOpsContext,
  executor: (cmd: DecodedActionCommand) => void,
  hooks: ActionPreCommitHooks = {},
): ActionCommitReceipt | null {
    if (ctx.controlPlane.isOsShmBacked()) {
      ctx.controlPlane.syncFromOsFile();
    }
    const tail = Atomics.load(ctx.u32, CP_U32_RING_TAIL) >>> 0;
    const head = Atomics.load(ctx.u32, CP_U32_RING_HEAD) >>> 0;
    if (tail === head) return null;

    const nowNsFn = hooks.nowNs ?? defaultNowNs;
    const slotIndex = tail & (ACTION_RING_SLOTS - 1);
    const slotByteOffset = ACTION_RING_OFFSET + slotIndex * ACTION_SLOT_BYTES;
    const slotU32Offset = slotByteOffset >>> 2;
    const slotU64Offset = slotByteOffset >>> 3;
    const decoded = ctx.readSlot(slotIndex);

    const finalize = (
      status: ActionCommandStatusCode,
      committed: boolean,
      reason?: string,
    ): ActionCommitReceipt => {
      const doneNs = nowNsFn();
      Atomics.store(ctx.u64, slotU64Offset + 7, doneNs);
      Atomics.store(ctx.u32, slotU32Offset + 13, status);
      Atomics.store(ctx.u32, CP_U32_RING_TAIL, (tail + 1) >>> 0);
      if (ctx.controlPlane.isOsShmBacked()) {
        ctx.controlPlane.writeRingSlotToOsFile(
          slotIndex,
          new Uint8Array(ctx.buffer, slotByteOffset, ACTION_SLOT_BYTES),
        );
        ctx.controlPlane.syncToOsFile();
      }
      const latencyNs = doneNs >= decoded.enqueuedNs ? doneNs - decoded.enqueuedNs : 0n;
      return {
        committed,
        status,
        slotIndex,
        seq: decoded.seq,
        cmdEpoch: decoded.epoch,
        liveEpoch: ctx.controlPlane.controlEpoch(),
        safetyFlags: ctx.controlPlane.safetyFlags(),
        latencyNs,
        ...(reason ? { reason } : {}),
      };
    };

    // 1. Validate decoded wire bounds & opcode fail-closed.
    if (
      !VALID_ACTION_OPCODES.has(decoded.opcode) ||
      decoded.xNormFp < 0 ||
      decoded.xNormFp > ACTION_COORD_FP_SCALE ||
      decoded.yNormFp < 0 ||
      decoded.yNormFp > ACTION_COORD_FP_SCALE
    ) {
      return finalize(ActionCommandStatus.ABORTED_BOUNDS, false, "Corrupted or out-of-bounds action slot.");
    }

    // 2. Anti-cheat hard lockout check (never bypassed).
    const flags = ctx.controlPlane.safetyFlags();
    const lease = ctx.controlPlane.leaseState();
    if (
      (flags & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !== 0 ||
      lease === ShmemLeaseState.LOCKED_ANTICHEAT
    ) {
      return finalize(
        ActionCommandStatus.ABORTED_ANTICHEAT,
        false,
        "Blocked by SHM ANTICHEAT_HID_LOCKED.",
      );
    }

    // 3. Physical user takeover abort check.
    if (
      (flags & ShmemSafetyFlags.TAKEOVER_ABORT) !== 0 ||
      lease === ShmemLeaseState.REVOKED_TAKEOVER
    ) {
      return finalize(
        ActionCommandStatus.ABORTED_SAFETY,
        false,
        "Aborted pre-syscall due to physical user TAKEOVER_ABORT.",
      );
    }

    // 4. Existing or live sensitive modal guard check (UAC/password/banking/CJK).
    if ((flags & ShmemSafetyFlags.MODAL_GUARD_PAUSE) !== 0) {
      return finalize(
        ActionCommandStatus.ABORTED_MODAL,
        false,
        "Aborted pre-syscall due to SHM MODAL_GUARD_PAUSE.",
      );
    }
    if (hooks.checkModal) {
      const modalRes = hooks.checkModal();
      if (modalRes.blocked) {
        ctx.controlPlane.triggerModalGuardPause(nowNsFn());
        return finalize(
          ActionCommandStatus.ABORTED_MODAL,
          false,
          modalRes.reason || "Aborted pre-syscall due to unexpected sensitive modal.",
        );
      }
    }

    // 5. Mode-aware voice pause check.
    const allowGameReflex =
      (decoded.flags & ActionCommandFlags.ALLOW_GAME_REFLEX) !== 0 &&
      lease === ShmemLeaseState.ACTIVE_GAME_REFLEX;
    if ((flags & ShmemSafetyFlags.VOICE_PAUSE) !== 0 && !allowGameReflex) {
      return finalize(
        ActionCommandStatus.ABORTED_SAFETY,
        false,
        "Paused pre-syscall due to VOICE_PAUSE.",
      );
    }

    // 6. Strict monotonic control_epoch fence.
    const liveEpoch = ctx.controlPlane.controlEpoch();
    if (decoded.epoch !== liveEpoch) {
      return finalize(
        ActionCommandStatus.ABORTED_EPOCH,
        false,
        `Epoch mismatch (cmd=${decoded.epoch.toString()} !== live=${liveEpoch.toString()}).`,
      );
    }

    // 7. Pre-commit ROI hash check (defeats desktop TOCTOU / modal swap).
    const requiresRoi =
      (decoded.flags & ActionCommandFlags.REQUIRE_ROI_MATCH) !== 0 ||
      decoded.expectedRoiHash !== 0n;
    if (requiresRoi) {
      const liveHash = hooks.liveRoiHash ? hooks.liveRoiHash() : ctx.controlPlane.lastRoiHash();
      if (decoded.expectedRoiHash === 0n || liveHash === 0n || decoded.expectedRoiHash !== liveHash) {
        return finalize(
          ActionCommandStatus.ABORTED_ROI_MISMATCH,
          false,
          "Pre-commit ROI hash mismatch (screen changed before HID syscall).",
        );
      }
    }

    // 8. Target PID lease boundary check.
    const leasedPid = ctx.controlPlane.leaseTargetPid();
    if (leasedPid > 0 && decoded.targetPid > 0 && leasedPid !== decoded.targetPid) {
      return finalize(
        ActionCommandStatus.ABORTED_BOUNDS,
        false,
        `Target PID ${decoded.targetPid} outside leased PID ${leasedPid}.`,
      );
    }

    // 9. Final atomic pre-syscall fence immediately before invoking OS HID dispatch.
    const finalBlockingMask = allowGameReflex
      ? ShmemSafetyFlags.TAKEOVER_ABORT |
        ShmemSafetyFlags.ANTICHEAT_HID_LOCKED |
        ShmemSafetyFlags.MODAL_GUARD_PAUSE
      : ALL_SHMEM_SAFETY_FLAGS;
    const recheckEpoch = ctx.controlPlane.controlEpoch();
    const recheckFlags = ctx.controlPlane.safetyFlags();
    if (recheckEpoch !== decoded.epoch || (recheckFlags & finalBlockingMask) !== 0) {
      const status =
        (recheckFlags & ShmemSafetyFlags.ANTICHEAT_HID_LOCKED) !== 0
          ? ActionCommandStatus.ABORTED_ANTICHEAT
          : (recheckFlags & ShmemSafetyFlags.MODAL_GUARD_PAUSE) !== 0
            ? ActionCommandStatus.ABORTED_MODAL
            : recheckEpoch !== decoded.epoch
              ? ActionCommandStatus.ABORTED_EPOCH
              : ActionCommandStatus.ABORTED_SAFETY;
      return finalize(status, false, "Final atomic pre-syscall fence aborted command.");
    }

    // All safety, epoch, ROI, modal, and anti-cheat fences passed: dispatch OS HID syscall.
    // Advance ring_tail even if executor throws so a failed HID dispatch is NEVER replayed.
    try {
      executor(decoded);
    } catch (err) {
      finalize(
        ActionCommandStatus.ABORTED_SAFETY,
        false,
        err instanceof Error ? err.message : String(err),
      );
      throw err;
    }
    return finalize(ActionCommandStatus.COMMITTED, true);
}
