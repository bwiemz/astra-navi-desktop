import { existsSync } from "node:fs";
import { join } from "node:path";
import { ipcMain } from "electron";
import {
  buildAutobiographicalMemoryView,
  capturePersonaVoiceSnapshot,
  renderAutobiographicalMarkdown,
  verifyPersonaVoiceSnapshot,
  type PersonaVoiceContinuitySnapshot,
} from "../../core/autobiographicalMemory.ts";
import type { ConfigStore } from "../../core/config.ts";
import { ConformalCalibrationStore } from "../../core/conformalCalibration.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { McpHub } from "../../core/mcpClient.ts";
import { McpLockfileStore, mcpLockfilePath } from "../../core/mcpLockfile.ts";
import type { MemoryStore } from "../../core/memory.ts";
import { exportMemoryBundle } from "../../core/memoryExport.ts";
import {
  SdftEpochManager,
  hashAdapterFile,
  type SignedNeuralEpochManifest,
} from "../../core/sdftEpochManager.ts";
import type { SkillEvolutionAdmissionController } from "../../core/skillEvolution.ts";
import type {
  AutobiographicalMemoryBridgeView,
  ConformalStatusBridgeView,
  InnerThoughtsStatusBridgeView,
  McpPinStatusBridgeView,
  PersonaSnapshotBridgeView,
  PersonaSnapshotVerifyBridgeView,
  SdftEpochSummaryView,
  SdftStatusBridgeView,
  SkillEvolutionStatusBridgeView,
  StageNeuralAnimationTelemetry,
} from "../../shared/settings.ts";
import type {
  SdftOvernightRunResult,
  SdftOvernightStatusSnapshot,
} from "../../daemon/handlers/evolutionSdftHandlers.ts";

export interface EvolutionSettingsIpcDeps {
  config: ConfigStore;
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  assertDataUnlocked: (actionLabel: string) => void;
  isDataLocked: () => boolean;
  sealedDataDir: () => string;
  encryptedStore?: () => EncryptedStore | null;
  memoryStore: () => MemoryStore | null;
  mcpHub?: () => McpHub | null;
  skillEvolutionController?: () => SkillEvolutionAdmissionController | null;
  sdftOvernightStatus?: () => Promise<SdftOvernightStatusSnapshot>;
  runSdftOvernight?: (forceCheck?: boolean) => Promise<SdftOvernightRunResult>;
  rollbackSdftEpoch?: (targetEpochId?: string) => Promise<{
    rolledBack: boolean;
    activeEpoch: SignedNeuralEpochManifest | null;
    reason?: string;
  }>;
  innerThoughtsStatus?: (limit?: number) => InnerThoughtsStatusBridgeView;
  getNeuralAnimationStatus?: () => StageNeuralAnimationTelemetry;
  attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
}

function mapEpochSummary(e: SignedNeuralEpochManifest): SdftEpochSummaryView {
  return {
    epochId: e.epochId,
    parentEpochId: e.parentEpochId,
    createdAtIso: e.createdAtIso,
    baseModelId: e.baseModelId,
    adapterPath: e.adapterPath,
    sampleCount: e.sampleCount,
    status: e.status,
    taintCleanVerified: e.taintCleanVerified,
    domainScorePct: e.canaryScores.domainScorePct,
    coreScorePct: e.canaryScores.coreScorePct,
  };
}

function mapSdftSnapshotToBridge(snap: SdftOvernightStatusSnapshot): SdftStatusBridgeView {
  return {
    enabled: snap.enabled,
    running: snap.running,
    minSamples: snap.minSamples,
    minIdleMinutes: snap.minIdleMinutes,
    maxGpuTempC: snap.maxGpuTempC,
    activeEpochId: snap.activeEpoch?.epochId ?? null,
    activeAdapterPath: snap.activeAdapterPath,
    activeAdapterVerified: snap.activeAdapterVerified,
    epochCount: snap.epochCount,
    epochs: snap.epochs.map(mapEpochSummary),
    lastCheck: snap.lastCheck
      ? {
          attempted: snap.lastCheck.attempted,
          ranTrainer: snap.lastCheck.ranTrainer,
          allowed: snap.lastCheck.gate.allowed,
          reason: snap.lastCheck.detail,
          failedChecks: [...snap.lastCheck.gate.failedChecks],
          cleanSampleCount: snap.lastCheck.cleanSampleCount,
          skippedTaintedCount: snap.lastCheck.skippedTaintedCount,
          checkedAt: snap.lastCheck.checkedAt,
        }
      : null,
  };
}

export function registerEvolutionSettingsIpc(deps: EvolutionSettingsIpcDeps): void {
  const { config, assertSettingsWindow, assertDataUnlocked } = deps;

  const readSdftStatusNow = async (): Promise<SdftStatusBridgeView> => {
    const client = deps.attachedClient?.() ?? null;
    if (client) {
      try {
        const snap = await client.call<SdftOvernightStatusSnapshot>("sdft.overnightStatus");
        if (snap && typeof snap === "object") return mapSdftSnapshotToBridge(snap);
      } catch {
        // Fall through to local/direct read.
      }
    }
    if (deps.sdftOvernightStatus) {
      return mapSdftSnapshotToBridge(await deps.sdftOvernightStatus());
    }
    const cfg = config.value.sdft;
    const enc = deps.encryptedStore?.() ?? null;
    if (deps.isDataLocked() || !enc) {
      return {
        enabled: cfg.enabled === true,
        running: false,
        minSamples: cfg.minSamples,
        minIdleMinutes: cfg.minIdleMinutes,
        maxGpuTempC: cfg.maxGpuTempC,
        activeEpochId: null,
        activeAdapterPath: null,
        activeAdapterVerified: false,
        epochCount: 0,
        epochs: [],
        lastCheck: null,
      };
    }
    const mgr = new SdftEpochManager({
      rootDir: join(deps.sealedDataDir(), "sdft-epochs"),
      encryptedStore: enc,
    });
    const [active, epochs] = await Promise.all([mgr.getActiveEpoch(), mgr.listEpochs()]);
    let activeAdapterVerified = false;
    if (active?.adapterPath && existsSync(active.adapterPath)) {
      const digest = await hashAdapterFile(active.adapterPath).catch(() => null);
      activeAdapterVerified = digest !== null && digest === active.adapterSha256;
    }
    return {
      enabled: cfg.enabled === true,
      running: false,
      minSamples: cfg.minSamples,
      minIdleMinutes: cfg.minIdleMinutes,
      maxGpuTempC: cfg.maxGpuTempC,
      activeEpochId: active?.epochId ?? null,
      activeAdapterPath: activeAdapterVerified && active ? active.adapterPath : null,
      activeAdapterVerified,
      epochCount: epochs.length,
      epochs: epochs.map(mapEpochSummary),
      lastCheck: null,
    };
  };

  const readSkillEvolutionStatusNow = async (): Promise<SkillEvolutionStatusBridgeView> => {
    const client = deps.attachedClient?.() ?? null;
    if (client) {
      try {
        const res = await client.call<{
          controller?: {
            autoSynthesisPaused: boolean;
            pauseReason: string | null;
            keyId: string | null;
            publicKeyFingerprintSha256: string | null;
            generationCount: number;
            activeSkills: number;
          } | null;
          status?: {
            autoSynthesisPaused: boolean;
            pauseReason: string | null;
            keyId: string | null;
            publicKeyFingerprintSha256: string | null;
            generationCount: number;
            activeSkills: number;
          } | null;
          generations?: {
            skillId: string;
            slug: string;
            generation: number;
            version: number;
            admittedAt: string;
            active: boolean;
          }[];
        }>("skill.evolution.status");
        const st = res?.controller ?? res?.status ?? null;
        if (st) {
          return {
            available: true,
            autoSynthesisPaused: st.autoSynthesisPaused,
            pauseReason: st.pauseReason,
            keyId: st.keyId,
            publicKeyFingerprintSha256: st.publicKeyFingerprintSha256,
            generationCount: st.generationCount,
            activeSkills: st.activeSkills,
            generations: Array.isArray(res?.generations)
              ? res.generations.map((g) => ({
                  skillId: g.skillId,
                  slug: g.slug,
                  generation: g.generation,
                  version: g.version,
                  admittedAt: g.admittedAt,
                  active: g.active,
                }))
              : [],
          };
        }
      } catch {
        // Fall through to local controller.
      }
    }
    const ctrl = deps.skillEvolutionController?.() ?? null;
    if (!ctrl) {
      return {
        available: false,
        autoSynthesisPaused: false,
        pauseReason: null,
        keyId: null,
        publicKeyFingerprintSha256: null,
        generationCount: 0,
        activeSkills: 0,
        generations: [],
      };
    }
    const st = ctrl.status();
    return {
      available: true,
      autoSynthesisPaused: st.autoSynthesisPaused,
      pauseReason: st.pauseReason,
      keyId: st.keyId,
      publicKeyFingerprintSha256: st.publicKeyFingerprintSha256,
      generationCount: st.generationCount,
      activeSkills: st.activeSkills,
      generations: ctrl.listGenerations().map((g) => ({
        skillId: g.skillId,
        slug: g.slug,
        generation: g.generation,
        version: g.version,
        admittedAt: g.admittedAt,
        active: g.active,
      })),
    };
  };

  ipcMain.handle("settings:sdft-status", async (event): Promise<SdftStatusBridgeView> => {
    assertSettingsWindow(event);
    return await readSdftStatusNow();
  });

  ipcMain.handle(
    "settings:sdft-run-now",
    async (
      event,
      raw?: unknown,
    ): Promise<{ ok: boolean; detail: string; status: SdftStatusBridgeView }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("run an overnight SDFT check");
      const forceCheck =
        typeof raw === "object" && raw !== null && (raw as Record<string, unknown>)["forceCheck"] === true;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        const res = await client.call<SdftOvernightRunResult>("sdft.runOvernight", { forceCheck });
        return {
          ok: res?.gate?.allowed === true,
          detail: res?.detail ?? "Checked overnight SDFT gates.",
          status: await readSdftStatusNow(),
        };
      }
      if (deps.runSdftOvernight) {
        const res = await deps.runSdftOvernight(forceCheck);
        return {
          ok: res.gate.allowed,
          detail: res.detail,
          status: await readSdftStatusNow(),
        };
      }
      return {
        ok: false,
        detail: "Overnight SDFT runner is only available while the local daemon is active.",
        status: await readSdftStatusNow(),
      };
    },
  );

  ipcMain.handle(
    "settings:sdft-rollback",
    async (
      event,
      raw?: unknown,
    ): Promise<{ ok: boolean; detail: string; status: SdftStatusBridgeView }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("roll back an SDFT epoch");
      const targetEpochId =
        typeof raw === "object" &&
        raw !== null &&
        typeof (raw as Record<string, unknown>)["targetEpochId"] === "string"
          ? ((raw as Record<string, unknown>)["targetEpochId"] as string).trim() || undefined
          : undefined;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        const res = await client.call<{
          ok?: boolean;
          rolledBack?: boolean;
          activeEpochId?: string | null;
          activeEpoch?: SignedNeuralEpochManifest | null;
          reason?: string;
        }>("sdft.rollback", targetEpochId ? { epochId: targetEpochId } : {});
        const ok = res?.ok === true || res?.rolledBack === true;
        return {
          ok,
          detail:
            res?.reason ??
            (ok
              ? `Rolled back active SDFT epoch to ${res?.activeEpochId ?? res?.activeEpoch?.epochId ?? "base model"}.`
              : "No earlier signed SDFT epoch to roll back to."),
          status: await readSdftStatusNow(),
        };
      }
      if (deps.rollbackSdftEpoch) {
        const res = await deps.rollbackSdftEpoch(targetEpochId);
        return {
          ok: res.rolledBack,
          detail:
            res.reason ??
            (res.rolledBack
              ? `Rolled back active SDFT epoch to ${res.activeEpoch?.epochId ?? "base model"}.`
              : "No earlier signed SDFT epoch to roll back to."),
          status: await readSdftStatusNow(),
        };
      }
      const enc = deps.encryptedStore?.() ?? null;
      if (!enc) {
        return {
          ok: false,
          detail: "Encrypted data store unavailable for SDFT rollback.",
          status: await readSdftStatusNow(),
        };
      }
      const mgr = new SdftEpochManager({
        rootDir: join(deps.sealedDataDir(), "sdft-epochs"),
        encryptedStore: enc,
      });
      const res = await mgr.rollback(targetEpochId);
      return {
        ok: res.ok,
        detail: res.reason,
        status: await readSdftStatusNow(),
      };
    },
  );

  ipcMain.handle("settings:conformal-status", async (event): Promise<ConformalStatusBridgeView> => {
    assertSettingsWindow(event);
    const cfg = config.value.strictVerifiedMode;
    if (deps.isDataLocked()) {
      return {
        enabled: cfg.enabled === true,
        conformalAlpha: cfg.conformalAlpha,
        enableHiddenStateProbe: cfg.enableHiddenStateProbe === true,
        calibrationPath: "",
        hiddenStateProbeUrl: cfg.hiddenStateProbeUrl.trim(),
        calibrationLoaded: false,
        profiles: [],
      };
    }
    const calPath = cfg.calibrationPath.trim();
    const store = new ConformalCalibrationStore({
      filePath: calPath && existsSync(calPath) ? calPath : null,
    });
    if (calPath && existsSync(calPath)) {
      await store.load();
    }
    const profiles = store.listProfiles();
    return {
      enabled: cfg.enabled === true,
      conformalAlpha: cfg.conformalAlpha,
      enableHiddenStateProbe: cfg.enableHiddenStateProbe === true,
      calibrationPath: calPath,
      hiddenStateProbeUrl: cfg.hiddenStateProbeUrl.trim(),
      calibrationLoaded: profiles.length > 0,
      profiles: profiles.map((p) => ({
        modelTier: p.modelTier,
        alpha: p.alpha,
        threshold: p.threshold,
        sampleCount: p.sampleCount,
        calibratedAt: p.calibratedAt,
      })),
    };
  });

  ipcMain.handle(
    "settings:skill-evolution-status",
    async (event): Promise<SkillEvolutionStatusBridgeView> => {
      assertSettingsWindow(event);
      return await readSkillEvolutionStatusNow();
    },
  );

  ipcMain.handle(
    "settings:skill-evolution-rollback",
    async (
      event,
      raw: unknown,
    ): Promise<{ ok: boolean; reason: string; status: SkillEvolutionStatusBridgeView }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("roll back an evolved skill");
      const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const skillId = typeof rec["skillId"] === "string" ? rec["skillId"].trim() : "";
      const targetGeneration =
        typeof rec["targetGeneration"] === "number" && Number.isInteger(rec["targetGeneration"])
          ? rec["targetGeneration"]
          : undefined;
      if (!skillId) {
        return {
          ok: false,
          reason: "skillId is required for rollback.",
          status: await readSkillEvolutionStatusNow(),
        };
      }
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        const res = await client.call<{ ok?: boolean; reason?: string }>("skill.evolution.rollback", {
          skillId,
          ...(targetGeneration !== undefined ? { targetGeneration } : {}),
        });
        return {
          ok: res?.ok === true,
          reason: res?.reason ?? "Completed skill rollback request.",
          status: await readSkillEvolutionStatusNow(),
        };
      }
      const ctrl = deps.skillEvolutionController?.() ?? null;
      if (!ctrl) {
        return {
          ok: false,
          reason: "Skill Evolution controller is unavailable.",
          status: await readSkillEvolutionStatusNow(),
        };
      }
      const outcome = await ctrl.rollback(skillId, targetGeneration);
      return {
        ok: outcome.ok,
        reason: outcome.reason,
        status: await readSkillEvolutionStatusNow(),
      };
    },
  );

  ipcMain.handle(
    "settings:skill-evolution-resume",
    async (event): Promise<{ ok: boolean; status: SkillEvolutionStatusBridgeView }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("resume skill auto-synthesis");
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        await client.call("skill.evolution.resume");
        return { ok: true, status: await readSkillEvolutionStatusNow() };
      }
      const ctrl = deps.skillEvolutionController?.() ?? null;
      if (!ctrl) return { ok: false, status: await readSkillEvolutionStatusNow() };
      ctrl.resumeAutoSynthesis();
      return { ok: true, status: await readSkillEvolutionStatusNow() };
    },
  );

  ipcMain.handle("settings:mcp-pin-status", async (event): Promise<McpPinStatusBridgeView> => {
    assertSettingsWindow(event);
    const hub = deps.mcpHub?.() ?? null;
    const pendingByServer = new Map<string, string>();
    if (hub) {
      for (const p of hub.pendingDriftReviews()) {
        pendingByServer.set(p.serverId, p.summary);
      }
    }
    const enc = deps.encryptedStore?.() ?? null;
    let servers: McpPinStatusBridgeView["servers"] = [];
    let pinnedToolCount = 0;
    if (!deps.isDataLocked()) {
      try {
        const lockStore = new McpLockfileStore({
          filePath: mcpLockfilePath(deps.sealedDataDir()),
          encryptedStore: enc,
        });
        const snap = await lockStore.load();
        servers = Object.entries(snap.servers).map(([serverId, entry]) => {
          const count = Object.keys(entry.tools ?? {}).length;
          pinnedToolCount += count;
          const driftSummary = pendingByServer.get(serverId) ?? null;
          return {
            serverId,
            toolCount: count,
            pinnedAt: entry.updatedAt ?? null,
            hasPendingDrift: driftSummary !== null,
            pendingDriftSummary: driftSummary,
          };
        });
      } catch {
        // Return empty read-only lockfile snapshot when unreadable/not yet created.
      }
    }
    for (const [serverId, summary] of pendingByServer.entries()) {
      if (!servers.some((s) => s.serverId === serverId)) {
        servers.push({
          serverId,
          toolCount: 0,
          pinnedAt: null,
          hasPendingDrift: true,
          pendingDriftSummary: summary,
        });
      }
    }
    return {
      lockfileMode: "tofu",
      pinnedServerCount: servers.filter((s) => s.toolCount > 0).length,
      pinnedToolCount,
      servers,
    };
  });

  const buildLocalPersonaSnapshot = (): PersonaVoiceContinuitySnapshot =>
    capturePersonaVoiceSnapshot({
      character: config.value.character,
      voice: {
        engine: config.value.voice.engine,
        voiceDesign: config.value.voice.design,
        speed: config.value.voice.speed,
      },
      language: config.value.language,
      pinned: true,
    });

  ipcMain.handle(
    "settings:autobiographical-view",
    async (event): Promise<AutobiographicalMemoryBridgeView> => {
      assertSettingsWindow(event);
      if (deps.isDataLocked()) {
        return {
          schema: "astra-autobiographical-memory-v1",
          generatedAt: new Date().toISOString(),
          counts: { episodic: 0, pattern: 0, semantic: 0, stateResponsive: 0 },
          personaSnapshotPresent: false,
          personaHashSha256: null,
          markdownPreview: "",
        };
      }
      const persona = buildLocalPersonaSnapshot();
      const memStore = deps.memoryStore();
      const view = buildAutobiographicalMemoryView({
        memories: memStore ? memStore.all() : [],
        personaVoiceSnapshot: persona,
      });
      return {
        schema: view.schema,
        generatedAt: view.generatedAt,
        counts: {
          episodic: view.counts.episodic,
          pattern: view.counts.pattern,
          semantic: view.counts.semantic,
          stateResponsive: view.counts.state_responsive,
        },
        personaSnapshotPresent: view.personaVoiceSnapshot !== null,
        personaHashSha256: view.personaVoiceSnapshot?.snapshotHash ?? null,
        markdownPreview: renderAutobiographicalMarkdown(view).slice(0, 4000),
      };
    },
  );

  ipcMain.handle(
    "settings:autobiographical-export",
    async (
      event,
      raw?: unknown,
    ): Promise<{
      ok: boolean;
      format: string;
      content: string;
      counts?: AutobiographicalMemoryBridgeView["counts"];
      error?: string;
    }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("export 4-layer autobiographical memory");
      const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const format = rec["format"] === "markdown" ? "markdown" : "jsonld";
      const memStore = deps.memoryStore();
      if (!memStore) {
        return { ok: false, format, content: "", error: "Memory store is unavailable." };
      }
      const persona = buildLocalPersonaSnapshot();
      const view = buildAutobiographicalMemoryView({
        memories: memStore.all(),
        personaVoiceSnapshot: persona,
      });
      const counts: AutobiographicalMemoryBridgeView["counts"] = {
        episodic: view.counts.episodic,
        pattern: view.counts.pattern,
        semantic: view.counts.semantic,
        stateResponsive: view.counts.state_responsive,
      };
      if (format === "markdown") {
        return { ok: true, format, content: renderAutobiographicalMarkdown(view), counts };
      }
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const bundle = await client.call<Record<string, unknown>>(
            "memory.autobiographical.export",
            { format: "jsonld" },
          );
          return { ok: true, format, content: JSON.stringify(bundle ?? {}, null, 2), counts };
        } catch {
          // Fall back to local memory bundle export.
        }
      }
      const bundle = await exportMemoryBundle({
        dataDir: deps.sealedDataDir(),
        format: "jsonld",
        memoryStore: memStore,
        encryptedStore: deps.encryptedStore?.() ?? undefined,
        includeAutobiographicalLayers: true,
        personaVoiceSnapshot: persona,
      });
      return { ok: true, format, content: JSON.stringify(bundle, null, 2), counts };
    },
  );

  ipcMain.handle(
    "settings:persona-snapshot-capture",
    async (event): Promise<PersonaSnapshotBridgeView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("capture a persona continuity snapshot");
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<{ snapshot?: PersonaVoiceContinuitySnapshot }>(
            "memory.personaSnapshot.capture",
          );
          if (res?.snapshot) {
            return {
              snapshot: res.snapshot as unknown as Record<string, unknown>,
              snapshotHashSha256: res.snapshot.snapshotHash,
              capturedAt: res.snapshot.capturedAt,
            };
          }
        } catch {
          // Fall back to local config snapshot.
        }
      }
      const snap = buildLocalPersonaSnapshot();
      return {
        snapshot: snap as unknown as Record<string, unknown>,
        snapshotHashSha256: snap.snapshotHash,
        capturedAt: snap.capturedAt,
      };
    },
  );

  ipcMain.handle(
    "settings:persona-snapshot-verify",
    async (event, raw: unknown): Promise<PersonaSnapshotVerifyBridgeView> => {
      assertSettingsWindow(event);
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return { ok: false, reason: "Invalid persona snapshot payload." };
      }
      const rec = raw as Record<string, unknown>;
      const candidate = rec["snapshot"] ?? rec;
      if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
        return { ok: false, reason: "Invalid persona snapshot object." };
      }
      const result = verifyPersonaVoiceSnapshot(candidate as PersonaVoiceContinuitySnapshot);
      return {
        ok: result.valid,
        reason:
          result.reason ??
          (result.valid
            ? "Persona & voice continuity snapshot SHA-256 verified."
            : "Persona snapshot hash mismatch."),
        snapshotHashSha256: result.actualHash || undefined,
      };
    },
  );

  ipcMain.handle(
    "settings:inner-thoughts-status",
    async (event, raw?: unknown): Promise<InnerThoughtsStatusBridgeView> => {
      assertSettingsWindow(event);
      if (deps.isDataLocked()) {
        return {
          available: false,
          thoughtCount: 0,
          pendingBreakpointCount: 0,
          recentThoughts: [],
        };
      }
      const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const limit =
        typeof rec["limit"] === "number" && Number.isFinite(rec["limit"])
          ? Math.max(1, Math.min(50, Math.trunc(rec["limit"])))
          : 15;
      const client = deps.attachedClient?.() ?? null;
      if (client) {
        try {
          const res = await client.call<{
            available?: boolean;
            thoughts?: {
              id: string;
              category: string;
              level: number;
              channel: string;
              status: string;
              rationale: string;
              createdAtMs: number;
            }[];
          }>("proactivity.innerThoughts.status", { limit });
          if (res && typeof res === "object") {
            const thoughts = Array.isArray(res.thoughts) ? res.thoughts : [];
            return {
              available: res.available !== false,
              thoughtCount: thoughts.length,
              pendingBreakpointCount: thoughts.filter((t) => t.status === "queued_breakpoint").length,
              recentThoughts: thoughts,
            };
          }
        } catch {
          // Fall through to local status getter.
        }
      }
      if (deps.innerThoughtsStatus) {
        return deps.innerThoughtsStatus(limit);
      }
      return {
        available: false,
        thoughtCount: 0,
        pendingBreakpointCount: 0,
        recentThoughts: [],
      };
    },
  );

  ipcMain.handle(
    "settings:neural-animation-status",
    async (event): Promise<StageNeuralAnimationTelemetry> => {
      assertSettingsWindow(event);
      if (deps.getNeuralAnimationStatus) {
        return deps.getNeuralAnimationStatus();
      }
      const st = config.value.stage;
      const enabled = st.neuralFaceGesture === true;
      return {
        enabled,
        gpuVramGb: 0,
        gpuFreeVramGb: null,
        gpuName: null,
        eligible: false,
        reason: enabled
          ? "Waiting for desktop 3D stage telemetry and GPU VRAM probe."
          : "Opt-in neural face & gesture adapters are off (0-VRAM heuristics active).",
        faceProvider: "heuristic-zero-vram",
        faceFramesProcessed: 0,
        gestureProvider: "heuristic-zero-vram",
        gestureFramesProcessed: 0,
        audio2faceEndpoint: st.audio2faceEndpoint ?? "",
        gestureLsmEndpoint: st.gestureLsmEndpoint ?? "",
        updatedAtMs: Date.now(),
      };
    },
  );
}
