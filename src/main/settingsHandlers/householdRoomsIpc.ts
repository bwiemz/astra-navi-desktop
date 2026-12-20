import { ipcMain } from "electron";
import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  CAMPP_MODEL_ID,
  HouseholdIsolationManager,
  type RoomPrivacyRule,
  type RoomSpeakerAttribution,
} from "../../core/household.ts";
import {
  HouseholdMemoryVault,
  memberPartitionName,
  validateHouseholdMemberId,
} from "../../core/householdMemoryVault.ts";
import { dataDir } from "../../core/paths.ts";
import { WyomingMultiRoomRouter } from "../../core/wyomingMultiRoom.ts";
import {
  HOUSEHOLD_ROOMS_IPC_CHANNELS,
  type HouseholdEnrollMemberRequest,
  type HouseholdMemberSummaryView,
  type HouseholdRoomsActionResult,
  type HouseholdRoomsStatusView,
  type HouseholdTestSpeakerRequest,
  type HouseholdUpsertRoomRequest,
  type HouseholdWipePartitionRequest,
} from "../../shared/v63HouseholdRoomsIpc.ts";

/**
 * Main-process Settings IPC handlers for Phase v6.3 Track 1 (*Household & Rooms* panel).
 *
 * Security & Cold-Boot Invariants (`CLM-60`, `p3ArchitectureBoundaries`):
 * - Every `ipcMain.handle` enforces `assertSettingsWindow(event)`.
 * - Every mutating handler enforces `assertDataUnlocked(...)`.
 * - Strictly lazy initialization: ZERO cold-boot disk writes, sockets, or network calls.
 * - Voice speaker ID (`CAM++` / calibrated Fbank CPU) is strictly AAL0 convenience routing
 *   (`authTier: "voice_hint_only"`) and NEVER unlocks `owner_vault` or destructive tools.
 */

export interface HouseholdRoomsIpcDeps {
  readonly config: Pick<ConfigStore, "value">;
  readonly assertSettingsWindow: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => void;
  readonly assertDataUnlocked: (actionLabel: string) => void;
  readonly getDataDir?: () => string;
  readonly getEncryptedStore?: () => EncryptedStore | null;
  readonly attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Synthesizes a deterministic voiced 16 kHz mono calibration clip for a given fundamental pitch. */
export function synthesizeCalibrationVoiceClip(
  pitchHz: number,
  durationSec = 0.5,
  sampleRate = 16_000,
): Float32Array {
  const f0 = Math.max(85, Math.min(720, Number.isFinite(pitchHz) ? pitchHz : 180));
  const len = Math.max(1600, Math.round(sampleRate * durationSec));
  const out = new Float32Array(len);
  const f2 = f0 * 2.15;
  const f3 = f0 * 3.4;
  for (let i = 0; i < len; i += 1) {
    const t = i / sampleRate;
    const env = 0.7 + 0.3 * Math.sin(2 * Math.PI * 3.2 * t);
    out[i] =
      env *
      (0.32 * Math.sin(2 * Math.PI * f0 * t) +
        0.18 * Math.sin(2 * Math.PI * f2 * t) +
        0.09 * Math.sin(2 * Math.PI * f3 * t));
  }
  return out;
}

/** Deterministic distinct pitch band derived from member ID when live mic audio is not passed. */
function defaultPitchForMemberId(userId: string): number {
  let hash = 0;
  for (let i = 0; i < userId.length; i += 1) {
    hash = (hash * 31 + userId.charCodeAt(i)) >>> 0;
  }
  const bands = [125, 195, 285, 390, 510, 630];
  return bands[hash % bands.length] ?? 220;
}

function coercePcmArray(raw: unknown): Float32Array | null {
  if (!Array.isArray(raw) || raw.length < 256 || raw.length > 160_000) return null;
  const out = new Float32Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    const n = Number(raw[i]);
    out[i] = Number.isFinite(n) ? Math.max(-1, Math.min(1, n)) : 0;
  }
  return out;
}

export function registerHouseholdRoomsIpc(deps: HouseholdRoomsIpcDeps): void {
  const { assertSettingsWindow, assertDataUnlocked } = deps;

  let fallbackManager: HouseholdIsolationManager | null = null;
  let fallbackVault: HouseholdMemoryVault | null = null;
  let fallbackVaultEnc: EncryptedStore | null = null;
  let fallbackRouter: WyomingMultiRoomRouter | null = null;
  let syncedVault = false;
  let lastConfidenceTest: RoomSpeakerAttribution | null = null;
  const memberCalibrationPitches = new Map<string, number>();

  const ensureLocalRuntime = async (): Promise<{
    manager: HouseholdIsolationManager;
    vault: HouseholdMemoryVault;
    router: WyomingMultiRoomRouter;
  }> => {
    const enc = deps.getEncryptedStore?.() ?? null;
    if (!fallbackManager) {
      fallbackManager = new HouseholdIsolationManager({
        enabled: deps.config.value.tier10?.householdIsolation === true,
      });
    }
    if (!fallbackRouter) {
      fallbackRouter = new WyomingMultiRoomRouter();
    }
    if (!fallbackVault || fallbackVaultEnc !== enc) {
      fallbackVault?.zeroizeInMemory();
      if (fallbackManager) {
        const staleMgr = fallbackManager;
        fallbackManager = null;
        void staleMgr.dispose().catch(() => undefined);
      }
      lastConfidenceTest = null;
      memberCalibrationPitches.clear();
      fallbackManager = new HouseholdIsolationManager({
        enabled: deps.config.value.tier10?.householdIsolation === true,
      });
      fallbackVaultEnc = enc;
      syncedVault = false;
      fallbackVault = new HouseholdMemoryVault({
        dataDir: deps.getDataDir?.() || dataDir(),
        encryptedStore: enc,
        isolationManager: fallbackManager,
      });
    }
    if (!syncedVault) {
      const summary = await fallbackVault.getStateSummary();
      fallbackManager.enabled =
        summary.householdEnabled || deps.config.value.tier10?.householdIsolation === true;
      fallbackManager.guestMode = summary.guestMode;
      fallbackManager.diarization.recordCcBy40Consent(summary.diarizationCcBy40Consent);
      if (summary.diarizationEnabled && summary.diarizationCcBy40Consent) {
        fallbackManager.diarization.setEnabled(true);
      }
      for (const m of summary.members) {
        fallbackManager.registerProfile({
          userId: m.userId,
          displayName: m.displayName,
          role: m.role,
          deviceIds: [...m.deviceIds],
          calendarIds: [...m.calendarIds],
          memoryNamespace: memberPartitionName(m.userId),
          ...(m.camppEmbedding ? { camppEmbedding: [...m.camppEmbedding] } : {}),
        });
      }
      for (const rule of summary.roomRules) {
        fallbackManager.setRoomPrivacyRule(rule);
        if (rule.satelliteId) {
          fallbackRouter.registerSatellite({
            satelliteId: rule.satelliteId,
            roomId: rule.roomId,
            hardwareMuteState: "unmuted",
            connected: true,
          });
        }
      }
      syncedVault = true;
    }
    return { manager: fallbackManager, vault: fallbackVault, router: fallbackRouter };
  };

  const buildLocalStatus = async (): Promise<HouseholdRoomsStatusView> => {
    const { manager, vault, router } = await ensureLocalRuntime();
    const summary = await vault.getStateSummary();
    const members: HouseholdMemberSummaryView[] = summary.members.map((m) => {
      const liveProfile = manager.getProfile(m.userId);
      const embLen = liveProfile?.camppEmbedding?.length ?? m.camppEmbedding?.length ?? 0;
      return {
        userId: m.userId,
        displayName: m.displayName,
        role: m.role,
        partition: memberPartitionName(m.userId),
        voiceEnrolled: embLen > 0,
        embeddingDim: embLen,
        deviceCount: m.deviceIds.length,
        enrolledAt: m.enrolledAt,
      };
    });
    const wyomingSnap = router.snapshot();
    return {
      householdEnabled: manager.enabled,
      guestMode: manager.guestMode,
      camppProvider: "cpu",
      camppOnnxModelPresent: manager.hasCamppOnnxModelOnDisk(),
      camppModelId: CAMPP_MODEL_ID,
      voiceAuthInvariantNotice:
        "Voiceprints (CAM++ CPU) are strictly AAL0 routing hints only — they NEVER unlock Owner Vault, private work memory, or destructive tools.",
      members,
      roomRules: manager.listRoomPrivacyRules(),
      wyomingSatellites: wyomingSnap.satellites,
      activeRoomId: wyomingSnap.activeRoomId,
      diarization: manager.diarization.status(),
      wipeReceipts: summary.wipeReceipts,
      lastConfidenceTest,
    };
  };

  const fetchStatus = async (): Promise<HouseholdRoomsStatusView> => {
    const client = deps.attachedClient?.() ?? null;
    if (client) {
      try {
        return await client.call<HouseholdRoomsStatusView>("household.status");
      } catch {
        // Fall back seamlessly to local runtime when daemon is unavailable or older.
      }
    }
    return buildLocalStatus();
  };

  // 1. Read-only status (`CLM-60`: zero disk writes, zero network calls).
  ipcMain.handle(
    HOUSEHOLD_ROOMS_IPC_CHANNELS.status,
    async (event): Promise<HouseholdRoomsStatusView> => {
      assertSettingsWindow(event);
      return fetchStatus();
    },
  );

  // 2. Toggle Household multi-user isolation.
  ipcMain.handle(
    HOUSEHOLD_ROOMS_IPC_CHANNELS.setEnabled,
    async (event, rawReq: unknown): Promise<HouseholdRoomsActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating Household Isolation mode");
      const req = asRecord(rawReq);
      const enabled = typeof rawReq === "boolean" ? rawReq : req["enabled"] === true;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          return await client.call<HouseholdRoomsActionResult>("household.setEnabled", { enabled });
        } catch {
          // Local fallback
        }
      }
      const { manager, vault } = await ensureLocalRuntime();
      manager.enabled = enabled;
      await vault.updateSettings({ householdEnabled: enabled });
      return { ok: true, status: await buildLocalStatus() };
    },
  );

  // 3. Instant Guest Mode toggle (forces all room/voice turns fail-closed to ephemeral guest).
  ipcMain.handle(
    HOUSEHOLD_ROOMS_IPC_CHANNELS.setGuestMode,
    async (event, rawReq: unknown): Promise<HouseholdRoomsActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("toggling instant Guest Mode");
      const req = asRecord(rawReq);
      const enabled = typeof rawReq === "boolean" ? rawReq : req["enabled"] === true;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          return await client.call<HouseholdRoomsActionResult>("household.setGuestMode", { enabled });
        } catch {
          // Local fallback
        }
      }
      const { manager, vault } = await ensureLocalRuntime();
      manager.guestMode = enabled;
      await vault.updateSettings({ guestMode: enabled });
      return { ok: true, status: await buildLocalStatus() };
    },
  );

  // 4. Enroll household member + isolated HKDF partition + CPU CAM++/Fbank voice embedding.
  ipcMain.handle(
    HOUSEHOLD_ROOMS_IPC_CHANNELS.enrollMember,
    async (event, rawReq: unknown): Promise<HouseholdRoomsActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("enrolling a household member");
      const req = asRecord(rawReq) as Partial<HouseholdEnrollMemberRequest>;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          return await client.call<HouseholdRoomsActionResult>(
            "household.enrollMember",
            req as Record<string, unknown>,
          );
        } catch {
          // Local fallback
        }
      }
      try {
        const safeId = validateHouseholdMemberId(String(req.userId ?? ""));
        const displayName = String(req.displayName ?? "").trim();
        if (!displayName) {
          throw new Error("Member display name is required.");
        }
        const role: "owner" | "member" = req.role === "owner" ? "owner" : "member";
        const { manager, vault } = await ensureLocalRuntime();
        manager.registerProfile({
          userId: safeId,
          displayName,
          role,
          deviceIds: [],
          calendarIds: [],
          memoryNamespace: memberPartitionName(safeId),
        });
        const pitch =
          typeof req.calibrationPitchHz === "number" && Number.isFinite(req.calibrationPitchHz)
            ? req.calibrationPitchHz
            : defaultPitchForMemberId(safeId);
        memberCalibrationPitches.set(safeId, pitch);
        const clip = coercePcmArray(req.samplePcm) ?? synthesizeCalibrationVoiceClip(pitch);
        const enrollRes = await manager.enrollCamppVoice(safeId, [clip], 16_000);
        const updatedProfile = manager.getProfile(safeId);
        await vault.upsertMemberMeta({
          userId: safeId,
          displayName,
          role,
          ...(updatedProfile?.camppEmbedding
            ? { camppEmbedding: updatedProfile.camppEmbedding }
            : {}),
        });
        if (!enrollRes.ok) {
          return {
            ok: false,
            error: "Could not extract CPU speaker embedding from provided audio clip.",
            status: await buildLocalStatus(),
          };
        }
        return { ok: true, status: await buildLocalStatus() };
      } catch (err) {
        return {
          ok: false,
          error: errorText(err),
          status: await buildLocalStatus(),
        };
      }
    },
  );

  // 5. Remove enrolled household member.
  ipcMain.handle(
    HOUSEHOLD_ROOMS_IPC_CHANNELS.removeMember,
    async (event, rawReq: unknown): Promise<HouseholdRoomsActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("removing a household member");
      const req = asRecord(rawReq);
      const userId = typeof rawReq === "string" ? rawReq : String(req["userId"] ?? "");
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          return await client.call<HouseholdRoomsActionResult>("household.removeMember", { userId });
        } catch {
          // Local fallback
        }
      }
      try {
        const safeId = validateHouseholdMemberId(userId);
        const { manager, vault } = await ensureLocalRuntime();
        manager.removeProfile(safeId);
        memberCalibrationPitches.delete(safeId);
        const removed = await vault.removeMemberMeta(safeId);
        return {
          ok: removed,
          ...(removed ? {} : { error: `Member "${safeId}" was not found.` }),
          status: await buildLocalStatus(),
        };
      } catch (err) {
        return { ok: false, error: errorText(err), status: await buildLocalStatus() };
      }
    },
  );

  // 6. Live CPU speaker confidence test indicator (read-only evaluation; zero disk writes).
  ipcMain.handle(
    HOUSEHOLD_ROOMS_IPC_CHANNELS.testSpeakerConfidence,
    async (event, rawReq: unknown): Promise<HouseholdRoomsActionResult> => {
      assertSettingsWindow(event);
      const req = asRecord(rawReq) as Partial<HouseholdTestSpeakerRequest>;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          return await client.call<HouseholdRoomsActionResult>(
            "household.testSpeaker",
            req as Record<string, unknown>,
          );
        } catch {
          // Local fallback
        }
      }
      const { manager } = await ensureLocalRuntime();
      const roomId = typeof req.roomId === "string" && req.roomId.trim() ? req.roomId.trim() : "desktop-local";
      let clip = coercePcmArray(req.samplePcm);
      if (!clip) {
        if (typeof req.calibrationPitchHz === "number" && Number.isFinite(req.calibrationPitchHz)) {
          clip = synthesizeCalibrationVoiceClip(req.calibrationPitchHz);
        } else if (req.probeTarget && req.probeTarget !== "unknown") {
          const safeTarget = req.probeTarget.trim().toLowerCase();
          const pitch = memberCalibrationPitches.get(safeTarget) ?? defaultPitchForMemberId(safeTarget);
          clip = synthesizeCalibrationVoiceClip(pitch);
        } else {
          // Unknown visitor voice pitch outside enrolled bands.
          clip = synthesizeCalibrationVoiceClip(715);
        }
      }
      const res = await manager.attributeRoomAudio(roomId, clip, 16_000);
      lastConfidenceTest = res.attribution;
      return {
        ok: true,
        attribution: res.attribution,
        status: await buildLocalStatus(),
      };
    },
  );

  // 7. Configure Wyoming room satellite & room privacy rule.
  ipcMain.handle(
    HOUSEHOLD_ROOMS_IPC_CHANNELS.upsertRoom,
    async (event, rawReq: unknown): Promise<HouseholdRoomsActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("configuring a Wyoming room privacy rule");
      const req = asRecord(rawReq) as Partial<HouseholdUpsertRoomRequest>;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          return await client.call<HouseholdRoomsActionResult>(
            "household.upsertRoom",
            req as Record<string, unknown>,
          );
        } catch {
          // Local fallback
        }
      }
      try {
        const { manager, vault, router } = await ensureLocalRuntime();
        const rule: RoomPrivacyRule = {
          roomId: String(req.roomId ?? "").trim(),
          ...(typeof req.label === "string" && req.label.trim() ? { label: req.label.trim() } : {}),
          guestModeOnly: req.guestModeOnly === true,
          allowMemberMemories: req.allowMemberMemories !== false && req.guestModeOnly !== true,
          ...(typeof req.satelliteId === "string" && req.satelliteId.trim()
            ? { satelliteId: req.satelliteId.trim() }
            : {}),
        };
        const saved = await vault.upsertRoomRule(rule);
        manager.setRoomPrivacyRule(saved);
        if (saved.satelliteId) {
          router.registerSatellite({
            satelliteId: saved.satelliteId,
            roomId: saved.roomId,
            hardwareMuteState: "unmuted",
            connected: true,
          });
        }
        return { ok: true, status: await buildLocalStatus() };
      } catch (err) {
        return { ok: false, error: errorText(err), status: await buildLocalStatus() };
      }
    },
  );

  // 8. Remove Wyoming room privacy rule.
  ipcMain.handle(
    HOUSEHOLD_ROOMS_IPC_CHANNELS.removeRoom,
    async (event, rawReq: unknown): Promise<HouseholdRoomsActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("removing a Wyoming room privacy rule");
      const req = asRecord(rawReq);
      const roomId = typeof rawReq === "string" ? rawReq : String(req["roomId"] ?? "");
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          return await client.call<HouseholdRoomsActionResult>("household.removeRoom", { roomId });
        } catch {
          // Local fallback
        }
      }
      const { manager, vault } = await ensureLocalRuntime();
      manager.removeRoomPrivacyRule(roomId);
      const removed = await vault.removeRoomRule(roomId);
      return {
        ok: removed,
        ...(removed ? {} : { error: `Room "${roomId}" was not found.` }),
        status: await buildLocalStatus(),
      };
    },
  );

  // 9. Inspect partition metadata (never exposes raw secret bytes).
  ipcMain.handle(
    HOUSEHOLD_ROOMS_IPC_CHANNELS.inspectPartition,
    async (event, rawReq: unknown): Promise<HouseholdRoomsActionResult> => {
      assertSettingsWindow(event);
      const req = asRecord(rawReq);
      const partition =
        typeof rawReq === "string" ? rawReq : String(req["partition"] ?? "");
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          return await client.call<HouseholdRoomsActionResult>("household.inspectPartition", {
            partition,
          });
        } catch {
          // Local fallback
        }
      }
      try {
        const { vault } = await ensureLocalRuntime();
        const inspection = await vault.inspectPartition(partition);
        return { ok: true, inspection, status: await buildLocalStatus() };
      } catch (err) {
        return { ok: false, error: errorText(err), status: await buildLocalStatus() };
      }
    },
  );

  // 10. Instant 1-click member partition cryptographic wipe with SHA-256 receipt.
  ipcMain.handle(
    HOUSEHOLD_ROOMS_IPC_CHANNELS.wipePartition,
    async (event, rawReq: unknown): Promise<HouseholdRoomsActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("wiping a household member memory partition");
      const req = asRecord(rawReq) as Partial<HouseholdWipePartitionRequest>;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          return await client.call<HouseholdRoomsActionResult>(
            "household.wipePartition",
            req as Record<string, unknown>,
          );
        } catch {
          // Local fallback
        }
      }
      try {
        const { vault } = await ensureLocalRuntime();
        const receipt = await vault.wipeMemberPartition(
          String(req.userId ?? ""),
          typeof req.reason === "string" && req.reason.trim()
            ? req.reason.trim()
            : "Owner 1-click household member partition wipe",
        );
        return { ok: true, wipeReceipt: receipt, status: await buildLocalStatus() };
      } catch (err) {
        return { ok: false, error: errorText(err), status: await buildLocalStatus() };
      }
    },
  );

  // 11. Opt-in `CC-BY-4.0` diarization consent toggle (`pyannote/speaker-diarization-community-1`).
  ipcMain.handle(
    HOUSEHOLD_ROOMS_IPC_CHANNELS.setDiarizationConsent,
    async (event, rawReq: unknown): Promise<HouseholdRoomsActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating CC-BY-4.0 diarization license consent");
      const req = asRecord(rawReq);
      const accepted = typeof rawReq === "boolean" ? rawReq : req["accepted"] === true;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          return await client.call<HouseholdRoomsActionResult>("household.setDiarizationConsent", {
            accepted,
          });
        } catch {
          // Local fallback
        }
      }
      const { manager, vault } = await ensureLocalRuntime();
      const status = manager.diarization.recordCcBy40Consent(accepted);
      await vault.updateSettings({
        diarizationCcBy40Consent: status.ccBy40ConsentAccepted,
        diarizationEnabled: status.enabled,
      });
      return { ok: true, status: await buildLocalStatus() };
    },
  );

  // 12. Enable/disable opt-in `pyannote` multi-speaker diarization (hard-blocked without CC-BY-4.0 consent).
  ipcMain.handle(
    HOUSEHOLD_ROOMS_IPC_CHANNELS.setDiarizationEnabled,
    async (event, rawReq: unknown): Promise<HouseholdRoomsActionResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("toggling opt-in pyannote multi-speaker diarization");
      const req = asRecord(rawReq);
      const enabled = typeof rawReq === "boolean" ? rawReq : req["enabled"] === true;
      const licenseOverride =
        typeof req["licenseOverride"] === "string" ? req["licenseOverride"] : undefined;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          return await client.call<HouseholdRoomsActionResult>("household.setDiarizationEnabled", {
            enabled,
            ...(licenseOverride ? { licenseOverride } : {}),
          });
        } catch {
          // Local fallback
        }
      }
      const { manager, vault } = await ensureLocalRuntime();
      const res = manager.diarization.setEnabled(enabled, licenseOverride);
      await vault.updateSettings({
        diarizationCcBy40Consent: res.status.ccBy40ConsentAccepted,
        diarizationEnabled: res.status.enabled,
      });
      return {
        ok: res.ok,
        ...(res.ok ? {} : { error: res.reason }),
        status: await buildLocalStatus(),
      };
    },
  );
}
