import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { app, ipcMain } from "electron";
import type { ConfigStore } from "../../core/config.ts";
import {
  DREAMING3_ENABLED_BY_DEFAULT,
  Dreaming3CompartmentManager,
  type Dreaming3CandidateInput,
  type Dreaming3DurableUnAuditReceipt,
  type Dreaming3LocalRunnerProbe,
  type Dreaming3StatusSnapshot,
} from "../../core/dreaming3Compartments.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  executeCryptographicErasure,
  type ErasureCascadeExecutionResult,
  type ErasureReceiptStore,
} from "../../core/erasureCascade.ts";
import {
  Matter14LocalController,
  type CommissionedMatter14Device,
  type Matter14AuditEntry,
  type Matter14CommandName,
  type Matter14InvokeResult,
  type Matter14ReadResult,
  type Matter15WebRtcSignalEnvelope,
  type Matter15WebRtcSignalRequest,
  type MatterControllerStatusSnapshot,
} from "../../core/matter14Local.ts";
import type { MemoryStore } from "../../core/memory.ts";
import type { MemoryOsStore } from "../../core/memoryOs.ts";
import { dataDir, resolveBundledRoot } from "../../core/paths.ts";
import {
  FORMAL_ATTESTATION_REL_PATH,
  loadBundledFormalVerificationStatus,
  type FormalVerificationStatusSummary,
} from "../../core/proofCarryingWasi.ts";
import type {
  Dreaming3RetrainRequest,
  Dreaming3ToggleRequest,
  Dreaming3WipeRequest,
  Dreaming3WipeResultView,
  SmartHomeMatterActionResult,
  SmartHomeMatterCommissionRequest,
  SmartHomeMatterInvokeRequest,
  SmartHomeMatterReadRequest,
} from "../../shared/v62SmartHomeDreamingIpc.ts";

/**
 * Main-process IPC handlers for Phase v6.2 Track 2 mounted Settings surfaces:
 * 1. Smart Home (Matter 1.4 + Experimental 1.5.1 Cameras WebRTC signaling)
 * 2. Dreaming 3.0 Compartments (`DurableUn`, skills/style ONLY)
 * 3. Plugins -> Formal Verification Badges (Quint + Verus + Z3 + Ed25519)
 *
 * Security invariants:
 * - Every handler enforces `assertSettingsWindow(event)`.
 * - Every mutating handler enforces `assertDataUnlocked(...)`.
 * - Strictly lazy initialization (zero cold-boot writes, sockets, or timers — `CLM-60`).
 */

export const SMART_HOME_DREAMING_IPC_CHANNELS = {
  matterStatus: "settings:matter-status",
  matterCommission: "settings:matter-commission",
  matterRead: "settings:matter-read",
  matterInvoke: "settings:matter-invoke",
  matterRemove: "settings:matter-remove",
  matterSetExperimentalCameras: "settings:matter-set-experimental-cameras",
  matterSignalCameraWebRtc: "settings:matter-signal-camera-webrtc",
  dreaming3Status: "settings:dreaming3-status",
  dreaming3ProbeEnv: "settings:dreaming3-probe-env",
  dreaming3SetEnabled: "settings:dreaming3-set-enabled",
  dreaming3AdmitRecord: "settings:dreaming3-admit-record",
  dreaming3Retrain: "settings:dreaming3-retrain",
  dreaming3Wipe: "settings:dreaming3-wipe",
  dreaming3RecordAuditReceipt: "settings:dreaming3-record-audit-receipt",
  pluginsFormalStatus: "settings:plugins-formal-status",
} as const;

export interface SmartHomeDreamingIpcDeps {
  config: Pick<ConfigStore, "value">;
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  assertDataUnlocked: (actionLabel: string) => void;
  getDataDir?: () => string;
  getEncryptedStore?: () => EncryptedStore | null;
  getMemoryOs?: () => MemoryOsStore | null;
  getMemoryStore?: () => MemoryStore | null;
  getErasureReceiptStore?: () => ErasureReceiptStore | null;
  executeDaemonErasureCascade?: (params: {
    targetIds?: readonly string[];
    matchTokens?: readonly string[];
    compartmentId?: string;
    reason: string;
  }) => Promise<ErasureCascadeExecutionResult>;
  attachedClient?: () => {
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

export function registerSmartHomeDreamingIpc(deps: SmartHomeDreamingIpcDeps): void {
  const { assertSettingsWindow, assertDataUnlocked } = deps;

  let fallbackMatter: Matter14LocalController | null = null;
  let fallbackMatterEnc: EncryptedStore | null = null;
  let fallbackDreaming3: Dreaming3CompartmentManager | null = null;
  let fallbackDreaming3Enc: EncryptedStore | null = null;

  const getFallbackMatter = (): Matter14LocalController => {
    const enc = deps.getEncryptedStore?.() ?? null;
    if (!fallbackMatter || fallbackMatterEnc !== enc) {
      fallbackMatterEnc = enc;
      fallbackMatter = new Matter14LocalController({
        isHandsOff: () => deps.config.value.handsOff === true,
        encryptedStore: enc,
      });
    }
    return fallbackMatter;
  };

  const getFallbackDreaming3 = (): Dreaming3CompartmentManager => {
    const enc = deps.getEncryptedStore?.() ?? null;
    if (!fallbackDreaming3 || fallbackDreaming3Enc !== enc) {
      fallbackDreaming3?.zeroizeInMemory();
      fallbackDreaming3Enc = enc;
      fallbackDreaming3 = new Dreaming3CompartmentManager({
        dataDir: deps.getDataDir?.() || dataDir(),
        encryptedStore: enc,
        enabled: DREAMING3_ENABLED_BY_DEFAULT,
      });
    }
    return fallbackDreaming3;
  };

  const readMatterStatusAndAudit = async (): Promise<{
    readonly status: MatterControllerStatusSnapshot;
    readonly auditLog: readonly Matter14AuditEntry[];
  }> => {
    const client = deps.attachedClient?.() ?? null;
    if (client) {
      try {
        const [status, audit] = await Promise.all([
          client.call<MatterControllerStatusSnapshot>("matter14.status"),
          client.call<{ entries: Matter14AuditEntry[] }>("matter14.auditLog"),
        ]);
        return {
          status,
          auditLog: Array.isArray(audit?.entries) ? audit.entries : [],
        };
      } catch {
        // Fall through to local controller fallback.
      }
    }
    const ctrl = getFallbackMatter();
    await ctrl.load();
    return {
      status: ctrl.status(),
      auditLog: ctrl.getAuditLog(),
    };
  };

  // ── Smart Home (Matter 1.4 + Experimental 1.5.1 Cameras) ───────────────────

  ipcMain.handle(SMART_HOME_DREAMING_IPC_CHANNELS.matterStatus, async (event) => {
    assertSettingsWindow(event);
    return readMatterStatusAndAudit();
  });

  ipcMain.handle(
    SMART_HOME_DREAMING_IPC_CHANNELS.matterCommission,
    async (event, rawReq: unknown): Promise<SmartHomeMatterActionResult<CommissionedMatter14Device>> => {
      assertSettingsWindow(event);
      assertDataUnlocked("commissioning a Matter smart-home device");
      const req = asRecord(rawReq) as unknown as SmartHomeMatterCommissionRequest;
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const device = await client.call<CommissionedMatter14Device>(
            "matter14.commissionWithCode",
            {
              pairingCode: typeof req.pairingCode === "string" ? req.pairingCode : "",
              name: typeof req.name === "string" && req.name.trim() ? req.name.trim() : "Matter Device",
              ...(typeof req.nodeId === "string" && req.nodeId.trim() ? { nodeId: req.nodeId.trim() } : {}),
              ...(typeof req.host === "string" && req.host.trim() ? { host: req.host.trim() } : {}),
              ...(typeof req.port === "number" ? { port: req.port } : {}),
              ...(typeof req.roomId === "string" && req.roomId.trim() ? { roomId: req.roomId.trim() } : {}),
              ...(Array.isArray(req.clusters) ? { clusters: [...req.clusters] } : {}),
            },
          );
          const snap = await readMatterStatusAndAudit();
          return { ok: true, result: device, status: snap.status, auditLog: snap.auditLog };
        }
        const ctrl = getFallbackMatter();
        await ctrl.load();
        const device = await ctrl.commissionWithPairingCode({
          pairingCode: typeof req.pairingCode === "string" ? req.pairingCode : "",
          name: typeof req.name === "string" && req.name.trim() ? req.name.trim() : "Matter Device",
          ...(typeof req.nodeId === "string" && req.nodeId.trim() ? { nodeId: req.nodeId.trim() } : {}),
          host: typeof req.host === "string" ? req.host.trim() : "",
          ...(typeof req.port === "number" ? { port: req.port } : {}),
          ...(typeof req.roomId === "string" && req.roomId.trim() ? { roomId: req.roomId.trim() } : {}),
          ...(Array.isArray(req.clusters) ? { clusters: [...req.clusters] } : {}),
          ...(Array.isArray(req.capabilityScopes) ? { capabilityScopes: [...req.capabilityScopes] } : {}),
        });
        return {
          ok: true,
          result: device,
          status: ctrl.status(),
          auditLog: ctrl.getAuditLog(),
        };
      } catch (err) {
        const snap = await readMatterStatusAndAudit().catch(() => null);
        return {
          ok: false,
          error: errorText(err),
          ...(snap ? { status: snap.status, auditLog: snap.auditLog } : {}),
        };
      }
    },
  );

  ipcMain.handle(
    SMART_HOME_DREAMING_IPC_CHANNELS.matterRead,
    async (event, rawReq: unknown): Promise<SmartHomeMatterActionResult<Matter14ReadResult>> => {
      assertSettingsWindow(event);
      const req = asRecord(rawReq) as unknown as SmartHomeMatterReadRequest;
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const result = await client.call<Matter14ReadResult>("matter14.readCluster", {
            nodeId: req.nodeId,
            cluster: req.cluster,
          });
          const snap = await readMatterStatusAndAudit();
          return { ok: true, result, status: snap.status, auditLog: snap.auditLog };
        }
        const ctrl = getFallbackMatter();
        await ctrl.load();
        const result = await ctrl.readCluster(req.nodeId, req.cluster);
        return { ok: true, result, status: ctrl.status(), auditLog: ctrl.getAuditLog() };
      } catch (err) {
        return { ok: false, error: errorText(err) };
      }
    },
  );

  ipcMain.handle(
    SMART_HOME_DREAMING_IPC_CHANNELS.matterInvoke,
    async (event, rawReq: unknown): Promise<SmartHomeMatterActionResult<Matter14InvokeResult>> => {
      assertSettingsWindow(event);
      assertDataUnlocked("controlling a Matter smart-home device");
      const req = asRecord(rawReq) as unknown as SmartHomeMatterInvokeRequest;
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const result = await client.call<Matter14InvokeResult>("matter14.invokeCommand", {
            nodeId: req.nodeId,
            cluster: req.cluster,
            command: req.command,
            args: req.args ?? {},
            captainConfirmed: req.captainConfirmed === true,
          });
          const snap = await readMatterStatusAndAudit();
          return { ok: true, result, status: snap.status, auditLog: snap.auditLog };
        }
        const ctrl = getFallbackMatter();
        await ctrl.load();
        const result = await ctrl.invokeCommand(
          req.nodeId,
          req.cluster,
          req.command as Matter14CommandName,
          req.args ?? {},
          {
            confirm: () => req.captainConfirmed === true,
            handsOff: deps.config.value.handsOff === true,
          },
        );
        return { ok: true, result, status: ctrl.status(), auditLog: ctrl.getAuditLog() };
      } catch (err) {
        return { ok: false, error: errorText(err) };
      }
    },
  );

  ipcMain.handle(
    SMART_HOME_DREAMING_IPC_CHANNELS.matterRemove,
    async (event, rawReq: unknown): Promise<SmartHomeMatterActionResult<{ readonly removed: boolean }>> => {
      assertSettingsWindow(event);
      assertDataUnlocked("removing a Matter smart-home device");
      const body = asRecord(rawReq);
      const nodeId = typeof body["nodeId"] === "string" ? body["nodeId"].trim() : "";
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const res = await client.call<{ removed: boolean }>("matter14.removeDevice", { nodeId });
          const snap = await readMatterStatusAndAudit();
          return {
            ok: true,
            result: { removed: res.removed === true },
            status: snap.status,
            auditLog: snap.auditLog,
          };
        }
        const ctrl = getFallbackMatter();
        await ctrl.load();
        const removed = await ctrl.removeDevice(nodeId);
        return {
          ok: true,
          result: { removed },
          status: ctrl.status(),
          auditLog: ctrl.getAuditLog(),
        };
      } catch (err) {
        return { ok: false, error: errorText(err) };
      }
    },
  );

  ipcMain.handle(
    SMART_HOME_DREAMING_IPC_CHANNELS.matterSetExperimentalCameras,
    async (
      event,
      rawReq: unknown,
    ): Promise<SmartHomeMatterActionResult<{ readonly experimentalMatterCameras: boolean }>> => {
      assertSettingsWindow(event);
      assertDataUnlocked("changing experimental Matter 1.5.1 camera opt-in");
      const body = asRecord(rawReq);
      const enabled = body["enabled"] === true;
      const captainOptIn = body["captainOptIn"] === true;
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const res = await client.call<{ experimentalMatterCameras: boolean }>(
            "matter14.setExperimentalCameras",
            { enabled, captainOptIn },
          );
          const snap = await readMatterStatusAndAudit();
          return {
            ok: true,
            result: { experimentalMatterCameras: res.experimentalMatterCameras === true },
            status: snap.status,
            auditLog: snap.auditLog,
          };
        }
        const ctrl = getFallbackMatter();
        await ctrl.load();
        const next = await ctrl.setExperimentalMatterCameras(enabled, { captainOptIn });
        return {
          ok: true,
          result: { experimentalMatterCameras: next },
          status: ctrl.status(),
          auditLog: ctrl.getAuditLog(),
        };
      } catch (err) {
        return { ok: false, error: errorText(err) };
      }
    },
  );

  ipcMain.handle(
    SMART_HOME_DREAMING_IPC_CHANNELS.matterSignalCameraWebRtc,
    async (event, rawReq: unknown): Promise<SmartHomeMatterActionResult<Matter15WebRtcSignalEnvelope>> => {
      assertSettingsWindow(event);
      assertDataUnlocked("signaling a Matter 1.5.1 camera WebRTC session");
      const req = asRecord(rawReq) as unknown as Matter15WebRtcSignalRequest & {
        captainConfirmed?: boolean;
      };
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const result = await client.call<Matter15WebRtcSignalEnvelope>(
            "matter14.signalExperimentalCameraWebRtc",
            {
              nodeId: req.nodeId,
              action: req.action,
              ...(req.streamUsage ? { streamUsage: req.streamUsage } : {}),
              ...(typeof req.webRtcSessionId === "number"
                ? { webRtcSessionId: req.webRtcSessionId }
                : {}),
              captainConfirmed: req.captainConfirmed === true,
            },
          );
          const snap = await readMatterStatusAndAudit();
          return { ok: true, result, status: snap.status, auditLog: snap.auditLog };
        }
        const ctrl = getFallbackMatter();
        await ctrl.load();
        const result = await ctrl.signalExperimentalCameraWebRtc(req, {
          confirm: () => req.captainConfirmed === true,
          handsOff: deps.config.value.handsOff === true,
        });
        return { ok: true, result, status: ctrl.status(), auditLog: ctrl.getAuditLog() };
      } catch (err) {
        return { ok: false, error: errorText(err) };
      }
    },
  );

  // ── Dreaming 3.0 (`DurableUn` Skills/Style Compartments) ───────────────────

  const readDreaming3Status = async (): Promise<Dreaming3StatusSnapshot> => {
    const client = deps.attachedClient?.() ?? null;
    if (client) {
      try {
        return await client.call<Dreaming3StatusSnapshot>("dreaming3.status");
      } catch {
        // Fall through to local fallback manager.
      }
    }
    const mgr = getFallbackDreaming3();
    await mgr.load();
    return mgr.status();
  };

  ipcMain.handle(SMART_HOME_DREAMING_IPC_CHANNELS.dreaming3Status, async (event) => {
    assertSettingsWindow(event);
    return readDreaming3Status();
  });

  ipcMain.handle(
    SMART_HOME_DREAMING_IPC_CHANNELS.dreaming3ProbeEnv,
    async (event): Promise<Dreaming3LocalRunnerProbe> => {
      assertSettingsWindow(event);
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          return await client.call<Dreaming3LocalRunnerProbe>("dreaming3.probeEnv");
        } catch {
          // Fall through.
        }
      }
      return getFallbackDreaming3().probeLocalTrainerEnvironment();
    },
  );

  ipcMain.handle(SMART_HOME_DREAMING_IPC_CHANNELS.dreaming3SetEnabled, async (event, rawReq: unknown) => {
    assertSettingsWindow(event);
    assertDataUnlocked("changing Dreaming 3.0 opt-in");
    const req = asRecord(rawReq) as unknown as Dreaming3ToggleRequest;
    const enabled = req.enabled === true;
    const captainOptIn = req.captainOptIn === true;
    const clearKillSwitch = req.clearKillSwitch === true;
    try {
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        const res = await client.call<{ enabled: boolean; status: Dreaming3StatusSnapshot }>(
          "dreaming3.setEnabled",
          { enabled, captainOptIn, clearKillSwitch },
        );
        return { ok: true, enabled: res.enabled, status: res.status };
      }
      const mgr = getFallbackDreaming3();
      const next = await mgr.setEnabled(enabled, { captainOptIn, clearKillSwitch });
      return { ok: true, enabled: next, status: mgr.status() };
    } catch (err) {
      return {
        ok: false,
        enabled: false,
        status: await readDreaming3Status(),
        error: errorText(err),
      };
    }
  });

  ipcMain.handle(
    SMART_HOME_DREAMING_IPC_CHANNELS.dreaming3AdmitRecord,
    async (event, rawCandidate: unknown) => {
      assertSettingsWindow(event);
      assertDataUnlocked("admitting a Dreaming 3.0 skill/style record");
      const candidate = asRecord(rawCandidate) as unknown as Dreaming3CandidateInput;
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const res = await client.call<
            | { admitted: true }
            | { admitted: false; code: string; reasons: readonly string[] }
          >("dreaming3.admitRecord", { candidate });
          const status = await readDreaming3Status();
          return res.admitted
            ? { ok: true, admitted: true, status }
            : { ok: true, admitted: false, code: res.code, reasons: res.reasons, status };
        }
        const mgr = getFallbackDreaming3();
        const res = await mgr.admitRecord(candidate);
        return res.admitted
          ? { ok: true, admitted: true, status: mgr.status() }
          : {
              ok: true,
              admitted: false,
              code: res.code,
              reasons: res.reasons,
              status: mgr.status(),
            };
      } catch (err) {
        return {
          ok: false,
          admitted: false,
          status: await readDreaming3Status(),
          error: errorText(err),
        };
      }
    },
  );

  ipcMain.handle(SMART_HOME_DREAMING_IPC_CHANNELS.dreaming3Retrain, async (event, rawReq: unknown) => {
    assertSettingsWindow(event);
    assertDataUnlocked("retraining a Dreaming 3.0 compartment");
    const req = asRecord(rawReq) as unknown as Dreaming3RetrainRequest;
    const compartmentId = typeof req.compartmentId === "string" ? req.compartmentId.trim() : "";
    try {
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        const res = await client.call<{
          manifest: { epoch: number; adapterSha256: string };
          status: Dreaming3StatusSnapshot;
        }>("dreaming3.retrainCompartment", {
          compartmentId,
          ...(req.baseModelSha256 ? { baseModelSha256: req.baseModelSha256 } : {}),
          ...(req.useLocalGguf === true ? { useLocalGguf: true } : {}),
          ...(typeof req.rank === "number" ? { rank: req.rank } : {}),
          ...(typeof req.steps === "number" ? { steps: req.steps } : {}),
        });
        return {
          ok: true,
          epoch: res.manifest.epoch,
          adapterSha256: res.manifest.adapterSha256,
          status: res.status,
        };
      }
      const mgr = getFallbackDreaming3();
      const baseSha =
        typeof req.baseModelSha256 === "string" && /^[0-9a-f]{64}$/i.test(req.baseModelSha256.trim())
          ? req.baseModelSha256.trim().toLowerCase()
          : createHash("sha256").update("astra-frozen-base-qwen3.5-4b", "utf8").digest("hex");
      const trained =
        req.useLocalGguf === true
          ? await mgr.trainCompartmentWithLocalRunner({
              compartmentId,
              baseModelSha256: baseSha,
              ...(typeof req.rank === "number" ? { rank: req.rank } : {}),
              ...(typeof req.steps === "number" ? { steps: req.steps } : {}),
              mountedAdapters: [],
            })
          : await mgr.trainCompartment({
              compartmentId,
              baseModelSha256: baseSha,
              mountedAdapters: [],
            });
      return {
        ok: true,
        epoch: trained.manifest.epoch,
        adapterSha256: trained.manifest.adapterSha256,
        status: mgr.status(),
      };
    } catch (err) {
      return {
        ok: false,
        status: await readDreaming3Status(),
        error: errorText(err),
      };
    }
  });

  ipcMain.handle(
    SMART_HOME_DREAMING_IPC_CHANNELS.dreaming3Wipe,
    async (event, rawReq: unknown): Promise<Dreaming3WipeResultView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("wiping a Dreaming 3.0 compartment");
      const req = asRecord(rawReq) as unknown as Dreaming3WipeRequest;
      const compartmentId = typeof req.compartmentId === "string" ? req.compartmentId.trim() : "";
      const withErasureCascade = req.withErasureCascade !== false;
      const reason =
        typeof req.reason === "string" && req.reason.trim()
          ? req.reason.trim()
          : `Settings Dreaming 3.0 compartment wipe (${compartmentId})`;
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const res = await client.call<{
            wiped: boolean;
            filesRemoved: number;
            zeroizedBytes: number;
            clearedStagingManifests: number;
            newEpoch: number;
            erasureReceiptId: string | null;
            erasureReceiptHash: string | null;
            status: Dreaming3StatusSnapshot;
          }>("dreaming3.wipeCompartment", {
            compartmentId,
            withErasureCascade,
            reason,
          });
          return { ok: true, ...res };
        }
        const mgr = getFallbackDreaming3();
        const wipe = await mgr.wipeCompartment(compartmentId);
        let erasureReceiptId: string | null = null;
        let erasureReceiptHash: string | null = null;
        if (withErasureCascade) {
          if (deps.executeDaemonErasureCascade) {
            const cascade = await deps.executeDaemonErasureCascade({
              compartmentId,
              reason,
            });
            erasureReceiptId = cascade.receipt.receiptId;
            erasureReceiptHash = cascade.receipt.receiptHash;
          } else {
            const cascade = await executeCryptographicErasure({
              compartmentId,
              reason,
              requestedBy: "owner",
              surfaces: {
                dataDir: deps.getDataDir?.() || dataDir(),
                memoryOs: deps.getMemoryOs?.() ?? null,
                memoryStore: deps.getMemoryStore?.() ?? null,
                receiptStore: deps.getErasureReceiptStore?.() ?? null,
                dreaming3Compartments: mgr,
              },
            });
            erasureReceiptId = cascade.receipt.receiptId;
            erasureReceiptHash = cascade.receipt.receiptHash;
          }
        }
        return {
          ok: true,
          ...wipe,
          erasureReceiptId,
          erasureReceiptHash,
          status: mgr.status(),
        };
      } catch (err) {
        return {
          ok: false,
          wiped: false,
          filesRemoved: 0,
          zeroizedBytes: 0,
          clearedStagingManifests: 0,
          newEpoch: 0,
          erasureReceiptId: null,
          erasureReceiptHash: null,
          status: await readDreaming3Status(),
          error: errorText(err),
        };
      }
    },
  );

  ipcMain.handle(
    SMART_HOME_DREAMING_IPC_CHANNELS.dreaming3RecordAuditReceipt,
    async (event, rawReceipt: unknown) => {
      assertSettingsWindow(event);
      assertDataUnlocked("recording a Dreaming 3.0 DurableUn audit receipt");
      const receipt = asRecord(rawReceipt) as unknown as Dreaming3DurableUnAuditReceipt;
      try {
        const client = deps.attachedClient?.() ?? null;
        if (client) {
          const res = await client.call<{
            receipt: Dreaming3DurableUnAuditReceipt;
            status: Dreaming3StatusSnapshot;
          }>("dreaming3.recordAuditReceipt", { receipt });
          return { ok: true, receipt: res.receipt, status: res.status };
        }
        const mgr = getFallbackDreaming3();
        const saved = await mgr.recordDurableUnAuditReceipt(receipt);
        return { ok: true, receipt: saved, status: mgr.status() };
      } catch (err) {
        return {
          ok: false,
          status: await readDreaming3Status(),
          error: errorText(err),
        };
      }
    },
  );

  // ── Plugins -> Formal Verification Badges (Quint + Verus + Z3 + Ed25519) ───

  ipcMain.handle(
    SMART_HOME_DREAMING_IPC_CHANNELS.pluginsFormalStatus,
    async (event): Promise<FormalVerificationStatusSummary> => {
      assertSettingsWindow(event);
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          return await client.call<FormalVerificationStatusSummary>("pcc.formalStatus");
        } catch {
          // Fall through to local bundled repo root verification.
        }
      }
      const root = resolveBundledRoot(app.getAppPath());
      return loadBundledFormalVerificationStatus(
        existsSync(join(root, FORMAL_ATTESTATION_REL_PATH)) ? root : undefined,
      );
    },
  );
}
