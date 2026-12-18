import type { ConfigStore } from "../../core/config.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import {
  verifyErasureCascadeReceipt,
  type ErasureReceiptStore,
} from "../../core/erasureCascade.ts";
import {
  DEFAULT_VISUAL_RETENTION_DAYS,
  MAX_VISUAL_THUMBNAIL_RING_BYTES,
  VISUAL_EPISODIC_COMPARTMENT_ID,
  type ScreenTimelineConnector,
} from "../../core/memoryConnectors/screenTimeline.ts";
import type { MemoryOsStore } from "../../core/memoryOs.ts";
import {
  ProceduralSkillStore,
  type ProceduralSkillEntry,
} from "../../core/proceduralSkillStore.ts";
import type { CompiledSkillStore } from "../../core/skillCompiler.ts";
import type {
  MemoryV7ErasureReceiptView,
  MemoryV7ProceduralSkillView,
  MemoryV7SkillActionResult,
  MemoryV7SnapshotView,
  MemoryV7VisualConfigureInput,
  MemoryV7VisualConfigureResult,
  MemoryV7VisualErasureActionResult,
  MemoryV7VisualStatusView,
} from "../../shared/v71MemoryIpc.ts";
import type { DaemonRpcHandler } from "../ipcServer.ts";

/**
 * Pure daemon controller & RPC handlers for Phase v7.1 Track 2:
 * - Zero-Forgetting Memp Procedural Skill Store (`procedural-skills.db`, encrypted SQLite)
 * - Opt-In Privacy-Safe Visual Episodic Memory (`screenTimeline.ts` v2, Default OFF)
 *
 * Security invariants:
 * - ZERO `"electron"` imports (safe in headless `AstraDaemon`).
 * - Lock-cycle RAM zeroization: whenever `isLocked()` or `boundEnc !== currentEnc`,
 *   immediately clears & closes `ProceduralSkillStore` and `ScreenTimelineConnector` caches.
 * - Strictly lazy (`CLM-60`): zero cold-boot SQLite or `.enc` writes.
 */

export interface MemoryV7HandlersDeps {
  readonly config: ConfigStore;
  readonly dataPath: string;
  readonly getEncryptedStore: () => EncryptedStore | null;
  readonly isLocked: () => boolean;
  readonly getCompiledSkills: () => CompiledSkillStore | null;
  readonly getScreenTimeline: () => ScreenTimelineConnector | null;
  readonly getMemoryOs?: () => MemoryOsStore | null;
  readonly getErasureReceiptStore?: () => ErasureReceiptStore | null;
}

export interface MemoryV7Controller {
  getProceduralSkillStoreIfUnlocked(): ProceduralSkillStore | null;
  getSnapshot(): Promise<MemoryV7SnapshotView>;
  ratifySkill(input: { id: string; expectedComponentSha256?: string }): Promise<MemoryV7SkillActionResult>;
  revokeSkill(input: { id: string; reason?: string }): Promise<MemoryV7SkillActionResult>;
  recalibrateSkill(input: { id: string; reason?: string }): Promise<MemoryV7SkillActionResult>;
  configureVisual(input: MemoryV7VisualConfigureInput): Promise<MemoryV7VisualConfigureResult>;
  forgetVisualRecent(minutes?: number): Promise<MemoryV7VisualErasureActionResult>;
  forgetVisualApp(app: string): Promise<MemoryV7VisualErasureActionResult>;
  shredVisual(): Promise<MemoryV7VisualErasureActionResult>;
  releaseLockedCaches(): void;
  buildRpcHandlers(): Record<string, DaemonRpcHandler>;
}

function asRecord(val: unknown): Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : {};
}

function toSkillView(entry: ProceduralSkillEntry): MemoryV7ProceduralSkillView {
  return {
    id: entry.id,
    name: entry.name,
    slug: entry.slug,
    description: entry.description,
    semanticTrigger: entry.semanticTrigger,
    state: entry.state,
    componentSha256: entry.componentSha256,
    skillDigest: entry.skillDigest,
    successCount: entry.successCount,
    failCount: entry.failCount,
    verifiedRuns: entry.verifiedRuns,
    stepCount: entry.wasiIr.steps.length,
    requiredCapabilities: [...entry.requiredCapabilities],
    driftReason: entry.driftReason,
    ratifiedAt: entry.ratifiedAt,
    updatedAt: entry.updatedAt,
  };
}

export function createMemoryV7Handlers(deps: MemoryV7HandlersDeps): MemoryV7Controller {
  let skillStore: ProceduralSkillStore | null = null;
  let boundEnc: EncryptedStore | null = null;
  let lastReceipt: MemoryV7ErasureReceiptView | null = null;

  const releaseLockedCaches = (): void => {
    if (skillStore) {
      skillStore.close();
      skillStore = null;
    }
    deps.getScreenTimeline()?.clearCache();
    boundEnc = null;
    lastReceipt = null;
  };

  const getProceduralSkillStoreIfUnlocked = (): ProceduralSkillStore | null => {
    if (deps.isLocked()) {
      releaseLockedCaches();
      return null;
    }
    const currentEnc = deps.getEncryptedStore();
    if (!currentEnc) {
      releaseLockedCaches();
      return null;
    }
    if (!skillStore || boundEnc !== currentEnc) {
      releaseLockedCaches();
      skillStore = new ProceduralSkillStore({
        dataDir: deps.dataPath,
        encryptedStore: currentEnc,
      });
      boundEnc = currentEnc;
    }
    return skillStore;
  };

  const requireUnlockedSkillStore = (actionLabel: string): ProceduralSkillStore => {
    const store = getProceduralSkillStoreIfUnlocked();
    if (!store) {
      throw new Error(`Encrypted storage is locked; unlock before ${actionLabel}.`);
    }
    return store;
  };

  const defaultVisualView = (): MemoryV7VisualStatusView => {
    const cfg = deps.config.value.visualEpisodic;
    return {
      enabled: cfg?.enabled === true,
      active: false,
      visualThumbnailsEnabled: cfg?.visualThumbnailsEnabled === true,
      visualRetentionDays: cfg?.visualRetentionDays ?? DEFAULT_VISUAL_RETENTION_DAYS,
      maxThumbnailRingBytes:
        (cfg?.maxThumbnailRingMiB ?? 256) * 1024 * 1024 || MAX_VISUAL_THUMBNAIL_RING_BYTES,
      thumbnailCount: 0,
      thumbnailBytesUsed: 0,
      persistedEpisodeCount: 0,
      ramEntryCount: 0,
      compartmentId: VISUAL_EPISODIC_COMPARTMENT_ID,
      compartmentEpoch: 1,
      recentApps: [],
    };
  };

  const listMergedSkills = (store: ProceduralSkillStore): MemoryV7ProceduralSkillView[] => {
    const map = new Map<string, MemoryV7ProceduralSkillView>();
    for (const entry of store.list()) {
      map.set(entry.id, toSkillView(entry));
    }
    const compiled = deps.getCompiledSkills();
    if (compiled) {
      for (const c of compiled.list()) {
        if (!map.has(c.id)) {
          map.set(c.id, {
            id: c.id,
            name: c.name,
            slug: c.slug,
            description: c.description,
            semanticTrigger: c.semanticTrigger ?? c.sayings[0] ?? c.name,
            state: c.status,
            componentSha256: c.wasiComponentSha256 ?? "0".repeat(64),
            skillDigest: c.dryRunValidation?.skillDigest ?? "0".repeat(64),
            successCount: c.successCount ?? c.verifiedRuns,
            failCount: c.failCount ?? 0,
            verifiedRuns: c.verifiedRuns,
            stepCount: c.steps.length,
            requiredCapabilities: [...c.requiredCapabilities],
            driftReason: c.driftReason,
            ratifiedAt: c.ratifiedAt,
            updatedAt: c.updatedAt,
          });
        }
      }
    }
    return [...map.values()];
  };

  const getSnapshot = async (): Promise<MemoryV7SnapshotView> => {
    const store = getProceduralSkillStoreIfUnlocked();
    if (!store) {
      return {
        locked: true,
        skills: [],
        visual: defaultVisualView(),
        lastReceipt: null,
      };
    }
    const timeline = deps.getScreenTimeline();
    const visual: MemoryV7VisualStatusView = timeline
      ? await timeline.getVisualStatus()
      : defaultVisualView();
    return {
      locked: false,
      skills: listMergedSkills(store),
      visual,
      lastReceipt,
    };
  };

  const ratifySkill = async (input: {
    id: string;
    expectedComponentSha256?: string;
  }): Promise<MemoryV7SkillActionResult> => {
    const store = requireUnlockedSkillStore("ratifying a procedural skill");
    const id = input.id.trim();
    if (!id) return { ok: false, error: "Skill ID is required." };
    try {
      let updated: MemoryV7ProceduralSkillView;
      const inProc = store.get(id);
      if (inProc) {
        const res = store.ratify(id, {
          ownerConfirmed: true,
          ...(input.expectedComponentSha256
            ? { expectedComponentSha256: input.expectedComponentSha256 }
            : {}),
        });
        const memOs = deps.getMemoryOs?.();
        if (memOs) {
          await store.syncToMemoryOsTier4(memOs).catch(() => undefined);
        }
        updated = toSkillView(res);
      } else {
        const compiled = deps.getCompiledSkills();
        const found = compiled?.get(id);
        if (!compiled || !found) return { ok: false, error: `Unknown procedural skill "${id}".` };
        const ratified = await compiled.ratify(id, { ownerConfirmed: true });
        const synced = store.upsertFromCompiledSkill(ratified);
        updated = toSkillView(synced);
      }
      return { ok: true, skill: updated, snapshot: await getSnapshot() };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const revokeSkill = async (input: {
    id: string;
    reason?: string;
  }): Promise<MemoryV7SkillActionResult> => {
    const store = requireUnlockedSkillStore("revoking a procedural skill");
    const id = input.id.trim();
    if (!id) return { ok: false, error: "Skill ID is required." };
    try {
      let updated: MemoryV7ProceduralSkillView;
      if (store.get(id)) {
        updated = toSkillView(store.revoke(id, input.reason));
      } else {
        const compiled = deps.getCompiledSkills();
        if (!compiled || !compiled.get(id)) {
          return { ok: false, error: `Unknown procedural skill "${id}".` };
        }
        const revoked = await compiled.revoke(id);
        updated = toSkillView(store.upsertFromCompiledSkill(revoked));
      }
      return { ok: true, skill: updated, snapshot: await getSnapshot() };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const recalibrateSkill = async (input: {
    id: string;
    reason?: string;
  }): Promise<MemoryV7SkillActionResult> => {
    const store = requireUnlockedSkillStore("recalibrating a procedural skill");
    const id = input.id.trim();
    if (!id) return { ok: false, error: "Skill ID is required." };
    try {
      if (!store.get(id)) {
        const compiled = deps.getCompiledSkills()?.get(id);
        if (!compiled) return { ok: false, error: `Unknown procedural skill "${id}".` };
        store.upsertFromCompiledSkill(compiled);
      }
      const res = store.recalibrate(id, {
        reason: input.reason ?? "Owner requested recalibration.",
      });
      return { ok: true, skill: toSkillView(res), snapshot: await getSnapshot() };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const configureVisual = async (
    input: MemoryV7VisualConfigureInput,
  ): Promise<MemoryV7VisualConfigureResult> => {
    requireUnlockedSkillStore("configuring visual episodic memory");
    try {
      const prev = deps.config.value.visualEpisodic;
      const nextEnabled = input.enabled !== undefined ? input.enabled === true : prev.enabled;
      const nextThumbs =
        input.visualThumbnailsEnabled !== undefined
          ? input.visualThumbnailsEnabled === true && nextEnabled
          : prev.visualThumbnailsEnabled && nextEnabled;
      const nextDays =
        typeof input.visualRetentionDays === "number" && Number.isFinite(input.visualRetentionDays)
          ? Math.max(7, Math.min(30, Math.round(input.visualRetentionDays)))
          : prev.visualRetentionDays;

      await deps.config.update({
        visualEpisodic: {
          ...prev,
          enabled: nextEnabled,
          visualThumbnailsEnabled: nextThumbs,
          visualRetentionDays: nextDays,
        },
      });

      const timeline = deps.getScreenTimeline();
      if (timeline) {
        timeline.configureVisualEpisodic({
          enabled: nextEnabled,
          visualThumbnailsEnabled: nextThumbs,
          visualRetentionDays: nextDays,
        });
        if (nextEnabled && !timeline.isActive) {
          await timeline.start();
        } else if (!nextEnabled && timeline.isActive) {
          await timeline.stop();
        }
      }

      const snapshot = await getSnapshot();
      return { ok: true, visual: snapshot.visual, snapshot };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const forgetVisualRecent = async (minutes = 15): Promise<MemoryV7VisualErasureActionResult> => {
    requireUnlockedSkillStore("forgetting recent visual episodic history");
    const timeline = deps.getScreenTimeline();
    if (!timeline) {
      return { ok: false, error: "Visual episodic memory subsystem is unavailable." };
    }
    try {
      const res = await timeline.forgetLastMinutes(minutes, {
        memoryOs: deps.getMemoryOs?.() ?? null,
        receiptStore: deps.getErasureReceiptStore?.() ?? null,
      });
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
      lastReceipt = receiptView;
      return { ok: true, result: receiptView, snapshot: await getSnapshot() };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const forgetVisualApp = async (app: string): Promise<MemoryV7VisualErasureActionResult> => {
    requireUnlockedSkillStore("forgetting app visual episodic history");
    const timeline = deps.getScreenTimeline();
    if (!timeline) {
      return { ok: false, error: "Visual episodic memory subsystem is unavailable." };
    }
    try {
      const res = await timeline.forgetApp(app, {
        memoryOs: deps.getMemoryOs?.() ?? null,
        receiptStore: deps.getErasureReceiptStore?.() ?? null,
      });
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
      lastReceipt = receiptView;
      return { ok: true, result: receiptView, snapshot: await getSnapshot() };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const shredVisual = async (): Promise<MemoryV7VisualErasureActionResult> => {
    requireUnlockedSkillStore("shredding visual episodic memory");
    const timeline = deps.getScreenTimeline();
    if (!timeline) {
      return { ok: false, error: "Visual episodic memory subsystem is unavailable." };
    }
    try {
      const res = await timeline.shredAll({
        memoryOs: deps.getMemoryOs?.() ?? null,
        receiptStore: deps.getErasureReceiptStore?.() ?? null,
      });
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
      lastReceipt = receiptView;
      return { ok: true, result: receiptView, snapshot: await getSnapshot() };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const buildRpcHandlers = (): Record<string, DaemonRpcHandler> => ({
    "memoryV7.snapshot": async () => getSnapshot(),
    "memoryV7.skill.ratify": async (params) => {
      const rec = asRecord(params);
      return ratifySkill({
        id: typeof rec["id"] === "string" ? rec["id"] : "",
        ...(typeof rec["expectedComponentSha256"] === "string"
          ? { expectedComponentSha256: rec["expectedComponentSha256"] }
          : {}),
      });
    },
    "memoryV7.skill.revoke": async (params) => {
      const rec = asRecord(params);
      return revokeSkill({
        id: typeof rec["id"] === "string" ? rec["id"] : "",
        ...(typeof rec["reason"] === "string" ? { reason: rec["reason"] } : {}),
      });
    },
    "memoryV7.skill.recalibrate": async (params) => {
      const rec = asRecord(params);
      return recalibrateSkill({
        id: typeof rec["id"] === "string" ? rec["id"] : "",
        ...(typeof rec["reason"] === "string" ? { reason: rec["reason"] } : {}),
      });
    },
    "memoryV7.visual.configure": async (params) => {
      const rec = asRecord(params);
      return configureVisual({
        ...(typeof rec["enabled"] === "boolean" ? { enabled: rec["enabled"] } : {}),
        ...(typeof rec["visualThumbnailsEnabled"] === "boolean"
          ? { visualThumbnailsEnabled: rec["visualThumbnailsEnabled"] }
          : {}),
        ...(typeof rec["visualRetentionDays"] === "number"
          ? { visualRetentionDays: rec["visualRetentionDays"] }
          : {}),
      });
    },
    "memoryV7.visual.forgetRecent": async (params) => {
      const rec = asRecord(params);
      const mins = typeof rec["minutes"] === "number" ? rec["minutes"] : 15;
      return forgetVisualRecent(mins);
    },
    "memoryV7.visual.forgetApp": async (params) => {
      const rec = asRecord(params);
      return forgetVisualApp(typeof rec["app"] === "string" ? rec["app"] : "");
    },
    "memoryV7.visual.shred": async () => shredVisual(),
  });

  return {
    getProceduralSkillStoreIfUnlocked,
    getSnapshot,
    ratifySkill,
    revokeSkill,
    recalibrateSkill,
    configureVisual,
    forgetVisualRecent,
    forgetVisualApp,
    shredVisual,
    releaseLockedCaches,
    buildRpcHandlers,
  };
}
