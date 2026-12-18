import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { ipcMain } from "electron";
import type { ConfigStore } from "../core/config.ts";
import type { EncryptedStore } from "../core/encryptedStore.ts";
import { verifyErasureCascadeReceipt } from "../core/erasureCascade.ts";
import {
  MemoryStore,
  inferProvenanceClass,
  isHeldForReview,
} from "../core/memory.ts";
import {
  DEFAULT_VISUAL_RETENTION_DAYS,
  MAX_VISUAL_THUMBNAIL_RING_BYTES,
  ScreenTimelineConnector,
  VISUAL_EPISODIC_COMPARTMENT_ID,
} from "../core/memoryConnectors/screenTimeline.ts";
import { MemoryDreamer } from "../core/memoryDreamer.ts";
import {
  deriveProvenanceEnvelope,
  type ProvenanceEnvelopeClass,
} from "../core/memoryProvenance.ts";
import { dataDir as defaultDataDir } from "../core/paths.ts";
import { ProceduralSkillStore } from "../core/proceduralSkillStore.ts";
import type { StaleConflictDecision } from "../core/sleepTimeDreaming.ts";
import { HerStore } from "../core/store.ts";
import type { AttachedDaemonClient } from "../daemon/attachedClient.ts";
import type { MemoryV7Controller } from "../daemon/handlers/memoryV7Handlers.ts";
import {
  MEMORY_V7_IPC_CHANNELS,
  type MemoryV7ConflictResolveResult,
  type MemoryV7ErasureReceiptView,
  type MemoryV7ProvenanceNoteView,
  type MemoryV7ProvenanceSummaryView,
  type MemoryV7SkillActionResult,
  type MemoryV7SnapshotView,
  type MemoryV7VisualConfigureInput,
  type MemoryV7VisualConfigureResult,
  type MemoryV7VisualErasureActionResult,
} from "../shared/v71MemoryIpc.ts";

/**
 * Main-process IPC handlers for Phase v7.1 Track 2 Settings *Memory, Skills & Visual History*
 * (`src/main/memoryV7Ipc.ts`).
 *
 * Security invariants:
 * - Every `ipcMain.handle` strictly enforces `assertSettingsWindow(event)`.
 * - Every mutating handler strictly enforces `assertDataUnlocked(actionLabel)` fail-closed.
 * - Safe-basename / realpath guard on `dataDir` refuses symlinks or traversal.
 * - Lock-cycle RAM zeroization: tracks `boundEnc !== currentEnc` and immediately closes & clears
 *   standalone `ProceduralSkillStore` and `ScreenTimelineConnector` caches on lock or key rotation.
 */

export { MEMORY_V7_IPC_CHANNELS };

export interface MemoryV7IpcDeps {
  readonly config: ConfigStore;
  readonly fromSettingsWindow: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => boolean;
  readonly assertDataUnlocked: (actionLabel: string) => void;
  readonly isLocked?: () => boolean;
  readonly getEncryptedStore?: () => EncryptedStore | null;
  readonly getMemoryV7Controller?: () => MemoryV7Controller | null;
  readonly getAttachedClient?: () => AttachedDaemonClient | null;
  readonly getDataDir?: () => string;
}

function asRecord(raw: unknown): Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function assertSafeDataDir(rawDir: string): string {
  const trimmed = rawDir.trim();
  if (!trimmed || trimmed.includes("\0") || !isAbsolute(trimmed)) {
    throw new Error("Invalid dataDir for Memory v7 IPC.");
  }
  const normalized = resolve(trimmed);
  const base = basename(normalized);
  if (!base || base === "." || base === "..") {
    throw new Error("Unsafe dataDir basename for Memory v7 IPC.");
  }
  if (existsSync(normalized)) {
    const st = lstatSync(normalized);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error("Refused symlink or non-directory dataDir for Memory v7 IPC.");
    }
    return realpathSync(normalized);
  }
  return normalized;
}

export function registerMemoryV7Ipc(deps: MemoryV7IpcDeps): void {
  let fallbackSkills: ProceduralSkillStore | null = null;
  let fallbackTimeline: ScreenTimelineConnector | null = null;
  let fallbackHerStore: HerStore | null = null;
  let fallbackMemory: MemoryStore | null = null;
  let fallbackDreamer: MemoryDreamer | null = null;
  let boundEnc: EncryptedStore | null = null;
  let boundDataDir: string | null = null;
  let lastStandaloneReceipt: MemoryV7ErasureReceiptView | null = null;

  const emptyProvenanceSummary = (): MemoryV7ProvenanceSummaryView => ({
    totalActive: 0,
    countsByBadgeClass: {
      owner_told: 0,
      household_member: 0,
      tool_verified: 0,
      quoted_third_party: 0,
      external_untrusted: 0,
      astra_inferred: 0,
    },
    notes: [],
    staleConflicts: [],
    precomputedBriefAvailable: false,
    sqliteIndexedNotes: 0,
  });

  const assertSettingsWindow = (event: Electron.IpcMainInvokeEvent): void => {
    if (!deps.fromSettingsWindow(event)) {
      throw new Error("Not allowed from here.");
    }
  };

  const releaseFallbackCaches = (): void => {
    if (fallbackSkills) {
      fallbackSkills.close();
      fallbackSkills = null;
    }
    if (fallbackTimeline) {
      fallbackTimeline.clearCache();
      fallbackTimeline = null;
    }
    if (fallbackDreamer) {
      fallbackDreamer.clearVolatileState();
      fallbackDreamer = null;
    }
    fallbackMemory = null;
    if (fallbackHerStore) {
      fallbackHerStore.close();
      fallbackHerStore = null;
    }
    boundEnc = null;
    boundDataDir = null;
    lastStandaloneReceipt = null;
  };

  const resolveStandaloneStores = async (): Promise<{
    skills: ProceduralSkillStore;
    timeline: ScreenTimelineConnector;
    memory: MemoryStore;
    dreamer: MemoryDreamer;
    herStore: HerStore;
  }> => {
    if (deps.isLocked?.() === true) {
      releaseFallbackCaches();
      throw new Error("Encrypted storage is locked; unlock before accessing Memory v7.");
    }
    const currentEnc = deps.getEncryptedStore?.() ?? null;
    if (!currentEnc) {
      releaseFallbackCaches();
      throw new Error("Encrypted storage is locked; unlock before accessing Memory v7.");
    }
    const safeDir = assertSafeDataDir(deps.getDataDir?.() || defaultDataDir());
    if (
      !fallbackSkills ||
      !fallbackTimeline ||
      !fallbackHerStore ||
      !fallbackMemory ||
      !fallbackDreamer ||
      boundEnc !== currentEnc ||
      boundDataDir !== safeDir
    ) {
      releaseFallbackCaches();
      fallbackSkills = new ProceduralSkillStore({
        dataDir: safeDir,
        encryptedStore: currentEnc,
      });
      const vCfg = deps.config.value.visualEpisodic;
      fallbackTimeline = new ScreenTimelineConnector({
        dataDir: safeDir,
        encryptedStore: currentEnc,
        enabled: vCfg.enabled === true,
        visualThumbnailsEnabled: vCfg.enabled === true && vCfg.visualThumbnailsEnabled === true,
        visualRetentionDays: vCfg.visualRetentionDays,
        maxThumbnailRingBytes: vCfg.maxThumbnailRingMiB * 1024 * 1024,
      });
      fallbackHerStore = new HerStore(join(safeDir, "her.db"), { encryptedStore: currentEnc });
      fallbackMemory = new MemoryStore(join(safeDir, "memory.json"), fallbackHerStore, {
        encryptedStore: currentEnc,
      });
      await fallbackMemory.load();
      fallbackDreamer = new MemoryDreamer({ memory: fallbackMemory, db: fallbackHerStore });
      boundEnc = currentEnc;
      boundDataDir = safeDir;
    }
    return {
      skills: fallbackSkills,
      timeline: fallbackTimeline,
      memory: fallbackMemory,
      dreamer: fallbackDreamer,
      herStore: fallbackHerStore,
    };
  };

  const buildFallbackProvenance = (
    memory: MemoryStore,
    dreamer: MemoryDreamer,
    herStore: HerStore,
  ): MemoryV7ProvenanceSummaryView => {
    const exclusion = memory.getExclusionPolicy();
    const counts: Record<ProvenanceEnvelopeClass, number> = {
      owner_told: 0,
      household_member: 0,
      tool_verified: 0,
      quoted_third_party: 0,
      external_untrusted: 0,
      astra_inferred: 0,
    };
    const active = memory
      .allHistory()
      .filter(
        (m) =>
          (m.validUntil ?? null) === null &&
          m.quarantined !== true &&
          !isHeldForReview(m) &&
          exclusion?.isMemoryExcluded(m) !== true,
      )
      .sort((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt));
    const notes: MemoryV7ProvenanceNoteView[] = [];
    for (const note of active) {
      const env = deriveProvenanceEnvelope(note);
      counts[env.badgeClass] += 1;
      if (notes.length < 60) {
        notes.push({
          id: note.id,
          kind: note.kind,
          text: note.text,
          badgeClass: env.badgeClass,
          badge: env.badge,
          writeAuthority: env.writeAuthority,
          provenanceClass: inferProvenanceClass(note),
          updatedAt: note.updatedAt,
          supersededById: note.supersededById ?? null,
        });
      }
    }
    let sqliteIndexedNotes = 0;
    if (herStore.isOpen && herStore.hasTable("memory_os_notes")) {
      const row = herStore.one<{ c: number }>("SELECT COUNT(*) AS c FROM memory_os_notes");
      sqliteIndexedNotes = Number(row?.c ?? 0);
    }
    return {
      totalActive: active.length,
      countsByBadgeClass: counts,
      notes,
      staleConflicts: dreamer.listStaleConflicts(),
      precomputedBriefAvailable: Boolean(dreamer.getPrecomputedTier1Brief()),
      sqliteIndexedNotes,
    };
  };

  const buildFallbackSnapshot = async (): Promise<MemoryV7SnapshotView> => {
    const vCfg = deps.config.value.visualEpisodic;
    if (deps.isLocked?.() === true || !(deps.getEncryptedStore?.() ?? null)) {
      releaseFallbackCaches();
      return {
        locked: true,
        skills: [],
        visual: {
          enabled: vCfg.enabled === true,
          active: false,
          visualThumbnailsEnabled: vCfg.visualThumbnailsEnabled === true,
          visualRetentionDays: vCfg.visualRetentionDays ?? DEFAULT_VISUAL_RETENTION_DAYS,
          maxThumbnailRingBytes:
            (vCfg.maxThumbnailRingMiB ?? 256) * 1024 * 1024 || MAX_VISUAL_THUMBNAIL_RING_BYTES,
          thumbnailCount: 0,
          thumbnailBytesUsed: 0,
          persistedEpisodeCount: 0,
          ramEntryCount: 0,
          compartmentId: VISUAL_EPISODIC_COMPARTMENT_ID,
          compartmentEpoch: 1,
          recentApps: [],
        },
        lastReceipt: null,
        provenance: emptyProvenanceSummary(),
      };
    }
    const { skills, timeline, memory, dreamer, herStore } = await resolveStandaloneStores();
    const list = skills.list().map((s) => ({
      id: s.id,
      name: s.name,
      slug: s.slug,
      description: s.description,
      semanticTrigger: s.semanticTrigger,
      state: s.state,
      componentSha256: s.componentSha256,
      skillDigest: s.skillDigest,
      successCount: s.successCount,
      failCount: s.failCount,
      verifiedRuns: s.verifiedRuns,
      stepCount: s.wasiIr.steps.length,
      requiredCapabilities: [...s.requiredCapabilities],
      driftReason: s.driftReason,
      ratifiedAt: s.ratifiedAt,
      updatedAt: s.updatedAt,
    }));
    return {
      locked: false,
      skills: list,
      visual: await timeline.getVisualStatus(),
      lastReceipt: lastStandaloneReceipt,
      provenance: buildFallbackProvenance(memory, dreamer, herStore),
    };
  };

  ipcMain.handle(MEMORY_V7_IPC_CHANNELS.snapshot, async (event): Promise<MemoryV7SnapshotView> => {
    assertSettingsWindow(event);
    const ctrl = deps.getMemoryV7Controller?.() ?? null;
    if (ctrl) return ctrl.getSnapshot();
    const attached = deps.getAttachedClient?.() ?? null;
    if (attached) return attached.call<MemoryV7SnapshotView>("memoryV7.snapshot", {});
    return buildFallbackSnapshot();
  });

  ipcMain.handle(
    MEMORY_V7_IPC_CHANNELS.ratifySkill,
    async (event, rawInput: unknown): Promise<MemoryV7SkillActionResult> => {
      assertSettingsWindow(event);
      deps.assertDataUnlocked("ratifying a procedural skill");
      const input = asRecord(rawInput);
      const id = typeof input["id"] === "string" ? input["id"].trim() : "";
      const expectedComponentSha256 =
        typeof input["expectedComponentSha256"] === "string"
          ? input["expectedComponentSha256"].trim()
          : undefined;
      const ctrl = deps.getMemoryV7Controller?.() ?? null;
      if (ctrl) {
        return ctrl.ratifySkill({
          id,
          ...(expectedComponentSha256 ? { expectedComponentSha256 } : {}),
        });
      }
      const attached = deps.getAttachedClient?.() ?? null;
      if (attached) {
        return attached.call<MemoryV7SkillActionResult>("memoryV7.skill.ratify", {
          id,
          ...(expectedComponentSha256 ? { expectedComponentSha256 } : {}),
        });
      }
      try {
        const { skills } = await resolveStandaloneStores();
        const updated = skills.ratify(id, {
          ownerConfirmed: true,
          ...(expectedComponentSha256 ? { expectedComponentSha256 } : {}),
        });
        return {
          ok: true,
          skill: {
            id: updated.id,
            name: updated.name,
            slug: updated.slug,
            description: updated.description,
            semanticTrigger: updated.semanticTrigger,
            state: updated.state,
            componentSha256: updated.componentSha256,
            skillDigest: updated.skillDigest,
            successCount: updated.successCount,
            failCount: updated.failCount,
            verifiedRuns: updated.verifiedRuns,
            stepCount: updated.wasiIr.steps.length,
            requiredCapabilities: [...updated.requiredCapabilities],
            driftReason: updated.driftReason,
            ratifiedAt: updated.ratifiedAt,
            updatedAt: updated.updatedAt,
          },
          snapshot: await buildFallbackSnapshot(),
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    MEMORY_V7_IPC_CHANNELS.revokeSkill,
    async (event, rawInput: unknown): Promise<MemoryV7SkillActionResult> => {
      assertSettingsWindow(event);
      deps.assertDataUnlocked("revoking a procedural skill");
      const input = asRecord(rawInput);
      const id = typeof input["id"] === "string" ? input["id"].trim() : "";
      const reason = typeof input["reason"] === "string" ? input["reason"].trim() : undefined;
      const ctrl = deps.getMemoryV7Controller?.() ?? null;
      if (ctrl) return ctrl.revokeSkill({ id, ...(reason ? { reason } : {}) });
      const attached = deps.getAttachedClient?.() ?? null;
      if (attached) {
        return attached.call<MemoryV7SkillActionResult>("memoryV7.skill.revoke", {
          id,
          ...(reason ? { reason } : {}),
        });
      }
      try {
        const { skills } = await resolveStandaloneStores();
        const updated = skills.revoke(id, reason);
        return {
          ok: true,
          skill: {
            id: updated.id,
            name: updated.name,
            slug: updated.slug,
            description: updated.description,
            semanticTrigger: updated.semanticTrigger,
            state: updated.state,
            componentSha256: updated.componentSha256,
            skillDigest: updated.skillDigest,
            successCount: updated.successCount,
            failCount: updated.failCount,
            verifiedRuns: updated.verifiedRuns,
            stepCount: updated.wasiIr.steps.length,
            requiredCapabilities: [...updated.requiredCapabilities],
            driftReason: updated.driftReason,
            ratifiedAt: updated.ratifiedAt,
            updatedAt: updated.updatedAt,
          },
          snapshot: await buildFallbackSnapshot(),
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    MEMORY_V7_IPC_CHANNELS.recalibrateSkill,
    async (event, rawInput: unknown): Promise<MemoryV7SkillActionResult> => {
      assertSettingsWindow(event);
      deps.assertDataUnlocked("recalibrating a procedural skill");
      const input = asRecord(rawInput);
      const id = typeof input["id"] === "string" ? input["id"].trim() : "";
      const reason = typeof input["reason"] === "string" ? input["reason"].trim() : undefined;
      const ctrl = deps.getMemoryV7Controller?.() ?? null;
      if (ctrl) return ctrl.recalibrateSkill({ id, ...(reason ? { reason } : {}) });
      const attached = deps.getAttachedClient?.() ?? null;
      if (attached) {
        return attached.call<MemoryV7SkillActionResult>("memoryV7.skill.recalibrate", {
          id,
          ...(reason ? { reason } : {}),
        });
      }
      try {
        const { skills } = await resolveStandaloneStores();
        const updated = skills.recalibrate(id, { reason });
        return {
          ok: true,
          skill: {
            id: updated.id,
            name: updated.name,
            slug: updated.slug,
            description: updated.description,
            semanticTrigger: updated.semanticTrigger,
            state: updated.state,
            componentSha256: updated.componentSha256,
            skillDigest: updated.skillDigest,
            successCount: updated.successCount,
            failCount: updated.failCount,
            verifiedRuns: updated.verifiedRuns,
            stepCount: updated.wasiIr.steps.length,
            requiredCapabilities: [...updated.requiredCapabilities],
            driftReason: updated.driftReason,
            ratifiedAt: updated.ratifiedAt,
            updatedAt: updated.updatedAt,
          },
          snapshot: await buildFallbackSnapshot(),
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    MEMORY_V7_IPC_CHANNELS.configureVisual,
    async (event, rawInput: unknown): Promise<MemoryV7VisualConfigureResult> => {
      assertSettingsWindow(event);
      deps.assertDataUnlocked("configuring visual episodic memory");
      const rec = asRecord(rawInput);
      const patch: MemoryV7VisualConfigureInput = {
        ...(typeof rec["enabled"] === "boolean" ? { enabled: rec["enabled"] } : {}),
        ...(typeof rec["visualThumbnailsEnabled"] === "boolean"
          ? { visualThumbnailsEnabled: rec["visualThumbnailsEnabled"] }
          : {}),
        ...(typeof rec["visualRetentionDays"] === "number"
          ? { visualRetentionDays: rec["visualRetentionDays"] }
          : {}),
      };
      const ctrl = deps.getMemoryV7Controller?.() ?? null;
      if (ctrl) return ctrl.configureVisual(patch);
      const attached = deps.getAttachedClient?.() ?? null;
      if (attached) {
        return attached.call<MemoryV7VisualConfigureResult>(
          "memoryV7.visual.configure",
          patch as Record<string, unknown>,
        );
      }
      try {
        const prev = deps.config.value.visualEpisodic;
        const nextEnabled = patch.enabled !== undefined ? patch.enabled : prev.enabled;
        const nextThumbs =
          patch.visualThumbnailsEnabled !== undefined
            ? patch.visualThumbnailsEnabled && nextEnabled
            : prev.visualThumbnailsEnabled && nextEnabled;
        const nextDays =
          typeof patch.visualRetentionDays === "number" && Number.isFinite(patch.visualRetentionDays)
            ? Math.max(7, Math.min(30, Math.round(patch.visualRetentionDays)))
            : prev.visualRetentionDays;
        await deps.config.update({
          visualEpisodic: {
            ...prev,
            enabled: nextEnabled,
            visualThumbnailsEnabled: nextThumbs,
            visualRetentionDays: nextDays,
          },
        });
        const { timeline } = await resolveStandaloneStores();
        timeline.configureVisualEpisodic({
          enabled: nextEnabled,
          visualThumbnailsEnabled: nextThumbs,
          visualRetentionDays: nextDays,
        });
        const snapshot = await buildFallbackSnapshot();
        return { ok: true, visual: snapshot.visual, snapshot };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    MEMORY_V7_IPC_CHANNELS.forgetVisualRecent,
    async (event, rawInput: unknown): Promise<MemoryV7VisualErasureActionResult> => {
      assertSettingsWindow(event);
      deps.assertDataUnlocked("forgetting recent visual episodic history");
      const rec = asRecord(rawInput);
      const minutes =
        typeof rec["minutes"] === "number" && Number.isFinite(rec["minutes"]) ? rec["minutes"] : 15;
      const ctrl = deps.getMemoryV7Controller?.() ?? null;
      if (ctrl) return ctrl.forgetVisualRecent(minutes);
      const attached = deps.getAttachedClient?.() ?? null;
      if (attached) {
        return attached.call<MemoryV7VisualErasureActionResult>("memoryV7.visual.forgetRecent", {
          minutes,
        });
      }
      try {
        const { timeline } = await resolveStandaloneStores();
        const res = await timeline.forgetLastMinutes(minutes);
        const receiptView: MemoryV7ErasureReceiptView = {
          receipt: res.receipt,
          verified: verifyErasureCascadeReceipt(res.receipt),
          scope: res.scope,
          purgedRows: res.purgedRows,
          purgedVectors: res.purgedVectors,
          purgedThumbnails: res.purgedThumbnails,
          hkdfKeyShredded: res.hkdfKeyShredded,
          residualRows: res.residualRows,
        };
        lastStandaloneReceipt = receiptView;
        return { ok: true, result: receiptView, snapshot: await buildFallbackSnapshot() };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    MEMORY_V7_IPC_CHANNELS.forgetVisualApp,
    async (event, rawInput: unknown): Promise<MemoryV7VisualErasureActionResult> => {
      assertSettingsWindow(event);
      deps.assertDataUnlocked("forgetting app visual episodic history");
      const rec = asRecord(rawInput);
      const app = typeof rec["app"] === "string" ? rec["app"].trim() : "";
      const ctrl = deps.getMemoryV7Controller?.() ?? null;
      if (ctrl) return ctrl.forgetVisualApp(app);
      const attached = deps.getAttachedClient?.() ?? null;
      if (attached) {
        return attached.call<MemoryV7VisualErasureActionResult>("memoryV7.visual.forgetApp", { app });
      }
      try {
        const { timeline } = await resolveStandaloneStores();
        const res = await timeline.forgetApp(app);
        const receiptView: MemoryV7ErasureReceiptView = {
          receipt: res.receipt,
          verified: verifyErasureCascadeReceipt(res.receipt),
          scope: res.scope,
          purgedRows: res.purgedRows,
          purgedVectors: res.purgedVectors,
          purgedThumbnails: res.purgedThumbnails,
          hkdfKeyShredded: res.hkdfKeyShredded,
          residualRows: res.residualRows,
        };
        lastStandaloneReceipt = receiptView;
        return { ok: true, result: receiptView, snapshot: await buildFallbackSnapshot() };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    MEMORY_V7_IPC_CHANNELS.shredVisual,
    async (event): Promise<MemoryV7VisualErasureActionResult> => {
      assertSettingsWindow(event);
      deps.assertDataUnlocked("shredding visual episodic memory");
      const ctrl = deps.getMemoryV7Controller?.() ?? null;
      if (ctrl) return ctrl.shredVisual();
      const attached = deps.getAttachedClient?.() ?? null;
      if (attached) {
        return attached.call<MemoryV7VisualErasureActionResult>("memoryV7.visual.shred", {});
      }
      try {
        const { timeline } = await resolveStandaloneStores();
        const res = await timeline.shredAll();
        const receiptView: MemoryV7ErasureReceiptView = {
          receipt: res.receipt,
          verified: verifyErasureCascadeReceipt(res.receipt),
          scope: res.scope,
          purgedRows: res.purgedRows,
          purgedVectors: res.purgedVectors,
          purgedThumbnails: res.purgedThumbnails,
          hkdfKeyShredded: res.hkdfKeyShredded,
          residualRows: res.residualRows,
        };
        lastStandaloneReceipt = receiptView;
        return { ok: true, result: receiptView, snapshot: await buildFallbackSnapshot() };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );

  ipcMain.handle(
    MEMORY_V7_IPC_CHANNELS.resolveConflict,
    async (event, rawInput: unknown): Promise<MemoryV7ConflictResolveResult> => {
      assertSettingsWindow(event);
      deps.assertDataUnlocked("resolving a STALE owner conflict");
      const rec = asRecord(rawInput);
      const ownerNoteId = typeof rec["ownerNoteId"] === "string" ? rec["ownerNoteId"].trim() : "";
      const challengerNoteId =
        typeof rec["challengerNoteId"] === "string" ? rec["challengerNoteId"].trim() : "";
      const rawDecision = rec["decision"];
      if (rawDecision !== "accept" && rawDecision !== "keep_owner" && rawDecision !== "dismiss") {
        return { ok: false, error: `Invalid conflict decision "${String(rawDecision)}".` };
      }
      const decision: StaleConflictDecision = rawDecision;
      const ctrl = deps.getMemoryV7Controller?.() ?? null;
      if (ctrl) {
        return ctrl.resolveConflict({ ownerNoteId, challengerNoteId, decision });
      }
      const attached = deps.getAttachedClient?.() ?? null;
      if (attached) {
        return attached.call<MemoryV7ConflictResolveResult>("memoryV7.conflict.resolve", {
          ownerNoteId,
          challengerNoteId,
          decision,
        });
      }
      try {
        const { dreamer } = await resolveStandaloneStores();
        const res = await dreamer.resolveStaleConflict(ownerNoteId, challengerNoteId, decision);
        return {
          ok: true,
          resolved: res.resolved,
          decision: res.decision,
          setAsideIds: res.setAsideIds,
          snapshot: await buildFallbackSnapshot(),
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
}
