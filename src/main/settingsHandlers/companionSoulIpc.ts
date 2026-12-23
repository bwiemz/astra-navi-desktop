import { join } from "node:path";
import { dialog, ipcMain, type BrowserWindow } from "electron";
import type { AttentionArbiter } from "../../core/attention.ts";
import {
  characterFromImportedCard,
  defaultCharacterConfig,
} from "../../core/characterLayer.ts";
import { daysAboard } from "../../core/clock.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { DailyRitualsManager } from "../../core/dailyRituals.ts";
import { runDoctor, type DoctorReport } from "../../core/doctorFix.ts";
import type { EncryptedStore } from "../../core/encryptedStore.ts";
import type { EpisodicGraph } from "../../core/episodic.ts";
import { buildMemoryManagerSnapshot, type MemoryManagerSnapshot } from "../../core/learned.ts";
import type { LessonsStore } from "../../core/lessons.ts";
import {
  MEMORY_KINDS,
  parseReviewDecision,
  type MemoryKind,
  type MemoryStore,
} from "../../core/memory.ts";
import type { ModelRouter } from "../../core/modelRouter.ts";
import type { OpenLoopTracker } from "../../core/openLoops.ts";
import { dataDir, memoryFile, workspaceDir } from "../../core/paths.ts";
import { importPersonaCardFile } from "../../core/personaCard.ts";
import type { PracticeRuns } from "../../core/practiceRun.ts";
import type { Recall } from "../../core/recall.ts";
import type { ResourceGovernor } from "../../core/resourceGovernor.ts";
import type { ShownTrace } from "../../core/trace.ts";
import type { HearingTimeline } from "../hearingTimeline.ts";
import type { StoriesAccess } from "../storiesIpc.ts";
import { installCommunityAnpack } from "../../core/workshopPack.ts";
import type {
  PassiveEpisodeTimelineItem,
  TurnXrayDiagnosticsSnapshot,
} from "../../shared/phase3SettingsIpc.ts";
import type {
  CommunityAnpackInstallView,
  DailyRitualsSettingsPatch,
  DailyRitualsStatusView,
  SettingsView,
} from "../../shared/settings.ts";

export interface CompanionSoulIpcDeps {
  config: ConfigStore;
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  assertDataUnlocked: (actionLabel: string) => void;
  getSettingsWindow: () => BrowserWindow | null;
  settingsView: () => SettingsView;
  memoryStore: () => MemoryStore | null;
  recall?: () => Recall | null;
  loadCharacterBundle?: (bundlePath: string) => Promise<{ name: string }>;
  onCharacterChanged?: () => void;
  onCharacterReset?: () => Promise<void>;
  onMemoryChanged?: () => void;
  episodicGraph?: () => EpisodicGraph | null;
  dailyRituals?: () => DailyRitualsManager | null;
  /** His saved stories in process (C1): "Forget today" and clear-all reach them too. */
  stories?: StoriesAccess;
  openLoops?: () => OpenLoopTracker | null;
  /** Embedded only: the forgets drop his practice attempts here (attached, the daemon does). */
  lessons?: () => LessonsStore | null;
  /** Embedded only: the daemon's own practice runs, so a practice still open writes nothing. */
  practice?: () => PracticeRuns | null;
  isDataLocked?: () => boolean;
  resourceGovernor?: () => ResourceGovernor | null;
  attentionArbiter?: () => AttentionArbiter | null;
  modelRouter?: () => ModelRouter | null;
  traces?: () => ShownTrace[];
  latestTtfaMs?: () => number | null;
  hearing?: () => Pick<HearingTimeline, "latest" | "recent" | "latestTypedAt"> | null;
  latestAecErleDb?: () => number | null;
  attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
  encryptedStore?: () => EncryptedStore | null;
  dataDir?: () => string;
  workspaceDir?: () => string;
}

export function registerCompanionSoulIpc(deps: CompanionSoulIpcDeps): void {
  const { config, assertSettingsWindow, assertDataUnlocked, settingsView } = deps;

  const ownerWindow = (): BrowserWindow | undefined => {
    const win = deps.getSettingsWindow();
    return win && !win.isDestroyed() ? win : undefined;
  };

  ipcMain.handle(
    "settings:import-persona-card",
    async (
      event,
    ): Promise<
      | { ok: true; canceled: false; view: SettingsView; name: string }
      | { ok: false; canceled: boolean; error?: string }
    > => {
      assertSettingsWindow(event);
      const owner = ownerWindow();
      const openOptions: Electron.OpenDialogOptions = {
        title: "Import Persona Card (.json or .png)",
        properties: ["openFile"],
        filters: [{ name: "Persona Card (.json, .png)", extensions: ["json", "png"] }],
      };
      const picked = owner
        ? await dialog.showOpenDialog(owner, openOptions)
        : await dialog.showOpenDialog(openOptions);
      const filePath = picked.filePaths[0];
      if (picked.canceled || !filePath) return { ok: false, canceled: true };
      try {
        const card = await importPersonaCardFile(filePath);
        const next = characterFromImportedCard(card, config.value.character.userAddress);
        await config.update({ character: next });
        deps.onCharacterChanged?.();
        return { ok: true, canceled: false, view: settingsView(), name: card.displayName };
      } catch (error) {
        return {
          ok: false,
          canceled: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    "settings:load-character-bundle",
    async (
      event,
    ): Promise<
      | { ok: true; canceled: false; view: SettingsView; name: string }
      | { ok: false; canceled: boolean; error?: string }
    > => {
      assertSettingsWindow(event);
      if (!deps.loadCharacterBundle) {
        return { ok: false, canceled: false, error: "Character bundle loader is not available." };
      }
      const owner = ownerWindow();
      const openOptions: Electron.OpenDialogOptions = {
        title: "Load Character Bundle (.bundle)",
        properties: ["openFile"],
        filters: [{ name: "Astra Character Bundle (.bundle)", extensions: ["bundle"] }],
      };
      const picked = owner
        ? await dialog.showOpenDialog(owner, openOptions)
        : await dialog.showOpenDialog(openOptions);
      const filePath = picked.filePaths[0];
      if (picked.canceled || !filePath) return { ok: false, canceled: true };
      try {
        const loaded = await deps.loadCharacterBundle(filePath);
        return { ok: true, canceled: false, view: settingsView(), name: loaded.name };
      } catch (error) {
        return {
          ok: false,
          canceled: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle("settings:reset-character", async (event): Promise<SettingsView> => {
    assertSettingsWindow(event);
    const hadBundle = Boolean(config.value.characterBundle);
    await config.update({
      character: defaultCharacterConfig(),
      characterBundle: null,
    });
    if (hadBundle) await deps.onCharacterReset?.();
    deps.onCharacterChanged?.();
    return settingsView();
  });

  const memorySnapshotNow = (): MemoryManagerSnapshot => {
    const store = deps.memoryStore();
    const setAside = (store?.setAsideNotes() ?? []).flatMap((memory) => {
      const keptUntil = store?.setAsideUntil(memory) ?? null;
      return keptUntil ? [{ memory, keptUntil }] : [];
    });
    return buildMemoryManagerSnapshot(store?.all() ?? [], memoryFile(), setAside);
  };

  const purgeSetAside = async (): Promise<void> => {
    const purged = (await deps.memoryStore()?.purgeExpiredSetAside()) ?? [];
    if (purged.length > 0) {
      deps.recall?.()?.drop(purged);
      deps.onMemoryChanged?.();
    }
  };

  const validKind = (value: unknown): value is MemoryKind =>
    typeof value === "string" && (MEMORY_KINDS as readonly string[]).includes(value);

  ipcMain.handle("settings:memory-list", async (event): Promise<MemoryManagerSnapshot> => {
    assertSettingsWindow(event);
    await purgeSetAside().catch(() => undefined);
    return memorySnapshotNow();
  });

  ipcMain.handle(
    "settings:memory-add",
    async (
      event,
      raw: unknown,
    ): Promise<
      { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const store = deps.memoryStore();
      if (!store) return { ok: false, error: "Memory store is not initialized." };
      const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const kind = validKind(rec["kind"]) ? rec["kind"] : "fact";
      const text = typeof rec["text"] === "string" ? rec["text"].trim() : "";
      const pinned = rec["pinned"] === true;
      if (!text) return { ok: false, error: "Type a note before adding it." };
      try {
        await store.save({
          kind,
          text,
          pinned,
          source: "user-edited",
          reason: "Added directly by you in Settings → Memory.",
        });
        deps.onMemoryChanged?.();
        return { ok: true, snapshot: memorySnapshotNow(), view: settingsView() };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle(
    "settings:memory-update",
    async (
      event,
      raw: unknown,
    ): Promise<
      { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const store = deps.memoryStore();
      if (!store) return { ok: false, error: "Memory store is not initialized." };
      const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const id = typeof rec["id"] === "string" ? rec["id"].trim() : "";
      const text = typeof rec["text"] === "string" ? rec["text"].trim() : "";
      const kind = validKind(rec["kind"]) ? rec["kind"] : undefined;
      const points = Array.isArray(rec["points"])
        ? rec["points"].filter((item): item is string => typeof item === "string")
        : undefined;
      if (!id || !text) return { ok: false, error: "Memory ID and corrected text are required." };
      try {
        const updated = await store.update(id, text, { kind, points });
        if (!updated) return { ok: false, error: `No memory found with ID "${id}".` };
        deps.onMemoryChanged?.();
        return { ok: true, snapshot: memorySnapshotNow(), view: settingsView() };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle(
    "settings:memory-pin",
    async (
      event,
      raw: unknown,
    ): Promise<
      { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const store = deps.memoryStore();
      if (!store) return { ok: false, error: "Memory store is not initialized." };
      const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const id = typeof rec["id"] === "string" ? rec["id"].trim() : "";
      const pinned = rec["pinned"] === true;
      if (!id) return { ok: false, error: "Memory ID is required." };
      const updated = await store.pin(id, pinned);
      if (!updated) return { ok: false, error: `No memory found with ID "${id}".` };
      deps.onMemoryChanged?.();
      return { ok: true, snapshot: memorySnapshotNow(), view: settingsView() };
    },
  );

  ipcMain.handle(
    "settings:memory-forget",
    async (
      event,
      id: unknown,
    ): Promise<
      { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const store = deps.memoryStore();
      if (!store) return { ok: false, error: "Memory store is not initialized." };
      if (typeof id !== "string" || !id.trim()) {
        return { ok: false, error: "Memory ID is required." };
      }
      const removed = await store.forget(id.trim());
      if (!removed) return { ok: false, error: `No memory found with ID "${id}".` };
      deps.onMemoryChanged?.();
      return { ok: true, snapshot: memorySnapshotNow(), view: settingsView() };
    },
  );

  ipcMain.handle(
    "settings:memory-resolve-review",
    async (
      event,
      raw: unknown,
    ): Promise<
      { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const store = deps.memoryStore();
      if (!store) return { ok: false, error: "Memory store is not initialized." };
      const rec = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
      const id = typeof rec["id"] === "string" ? rec["id"].trim() : "";
      if (!id) return { ok: false, error: "Memory ID is required." };
      const decision = parseReviewDecision(rec);
      if (typeof decision === "string") return { ok: false, error: decision };
      const existing = store.get(id);
      if (!existing || store.getExclusionPolicy()?.isMemoryExcluded(existing)) {
        return { ok: false, error: `"${id}" is not waiting for review.` };
      }
      try {
        const { resolved, setAside } = await store.resolveReview(id, decision);
        if (!resolved) return { ok: false, error: `"${id}" is not waiting for review.` };
        if (setAside.length > 0) deps.recall?.()?.drop(setAside);
        deps.onMemoryChanged?.();
        return { ok: true, snapshot: memorySnapshotNow(), view: settingsView() };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  ipcMain.handle(
    "settings:memory-restore-set-aside",
    async (
      event,
      id: unknown,
    ): Promise<
      { ok: true; snapshot: MemoryManagerSnapshot; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      const store = deps.memoryStore();
      if (!store) return { ok: false, error: "Memory store is not initialized." };
      if (typeof id !== "string" || !id.trim()) {
        return { ok: false, error: "Memory ID is required." };
      }
      const clean = id.trim();
      try {
        await purgeSetAside();
        const listed = store.setAsideNotes().some((memory) => memory.id === clean);
        const { restored } = listed ? await store.restoreSetAside(clean) : { restored: false };
        if (!restored) {
          return { ok: false, error: `"${clean}" is not set aside any more.` };
        }
        deps.onMemoryChanged?.();
        return { ok: true, snapshot: memorySnapshotNow(), view: settingsView() };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  );

  const buildDailyRitualsView = (): DailyRitualsStatusView => {
    const dr = deps.dailyRituals?.() ?? null;
    const cfg = config.value.dailyRituals;
    return {
      config: dr?.getConfig() ?? {
        morningHelloEnabled: cfg.morningHelloEnabled,
        eodWrapUpEnabled: cfg.eodWrapUpEnabled,
        milestoneCallbacksEnabled: cfg.milestoneCallbacksEnabled,
        gameLullBanterEnabled: cfg.gameLullBanterEnabled,
        morningWindow: { startHour: cfg.morningStartHour, endHour: cfg.morningEndHour },
        eodWindow: { startHour: cfg.eodStartHour, endHour: cfg.eodEndHour },
        gameBanterCooldownMs: 15 * 60_000,
        maxBanterPerSession: 3,
      },
      scrapbook: dr?.listScrapbook() ?? [],
      daysTogether:
        dr?.daysTogether() ??
        daysAboard(config.value.firstMetAt ?? new Date().toISOString(), new Date()),
      openLoopsCount: deps.openLoops?.()?.listActive().length ?? 0,
    };
  };

  const resolveDailyRitualsView = async (): Promise<DailyRitualsStatusView> => {
    const dr = deps.dailyRituals?.() ?? null;
    if (dr) return buildDailyRitualsView();
    const remote = deps.attachedClient?.() ?? null;
    if (remote) {
      const res = await remote
        .call<Partial<DailyRitualsStatusView> & { openLoops?: readonly unknown[] }>(
          "dailyRituals.status",
          {},
        )
        .catch(() => null);
      if (res && res.config) {
        return {
          config: res.config,
          scrapbook: Array.isArray(res.scrapbook) ? res.scrapbook : [],
          daysTogether:
            typeof res.daysTogether === "number"
              ? res.daysTogether
              : daysAboard(config.value.firstMetAt ?? new Date().toISOString(), new Date()),
          openLoopsCount:
            typeof res.openLoopsCount === "number"
              ? res.openLoopsCount
              : Array.isArray(res.openLoops)
                ? res.openLoops.length
                : 0,
        };
      }
    }
    return buildDailyRitualsView();
  };

  ipcMain.handle(
    "settings:daily-rituals-status",
    async (event): Promise<DailyRitualsStatusView> => {
      assertSettingsWindow(event);
      return resolveDailyRitualsView();
    },
  );

  ipcMain.handle(
    "settings:daily-rituals-configure",
    async (event, rawPatch?: unknown): Promise<DailyRitualsStatusView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("updating daily rituals");
      const patchRec =
        rawPatch && typeof rawPatch === "object" && !Array.isArray(rawPatch)
          ? (rawPatch as Record<string, unknown>)
          : {};
      const patch = patchRec as DailyRitualsSettingsPatch;
      const rawMorningWindow =
        patchRec["morningWindow"] &&
        typeof patchRec["morningWindow"] === "object" &&
        !Array.isArray(patchRec["morningWindow"])
          ? (patchRec["morningWindow"] as Record<string, unknown>)
          : null;
      const rawEodWindow =
        patchRec["eodWindow"] &&
        typeof patchRec["eodWindow"] === "object" &&
        !Array.isArray(patchRec["eodWindow"])
          ? (patchRec["eodWindow"] as Record<string, unknown>)
          : null;
      const cur = config.value.dailyRituals;
      const clampHour = (val: unknown, fallback: number): number =>
        typeof val === "number" && Number.isInteger(val) && val >= 0 && val <= 23 ? val : fallback;
      const next = {
        morningHelloEnabled:
          typeof patch.morningHelloEnabled === "boolean"
            ? patch.morningHelloEnabled
            : cur.morningHelloEnabled,
        eodWrapUpEnabled:
          typeof patch.eodWrapUpEnabled === "boolean"
            ? patch.eodWrapUpEnabled
            : cur.eodWrapUpEnabled,
        milestoneCallbacksEnabled:
          typeof patch.milestoneCallbacksEnabled === "boolean"
            ? patch.milestoneCallbacksEnabled
            : cur.milestoneCallbacksEnabled,
        gameLullBanterEnabled:
          typeof patch.gameLullBanterEnabled === "boolean"
            ? patch.gameLullBanterEnabled
            : cur.gameLullBanterEnabled,
        morningStartHour: clampHour(
          patch.morningStartHour ?? rawMorningWindow?.["startHour"],
          cur.morningStartHour,
        ),
        morningEndHour: clampHour(
          patch.morningEndHour ?? rawMorningWindow?.["endHour"],
          cur.morningEndHour,
        ),
        eodStartHour: clampHour(
          patch.eodStartHour ?? rawEodWindow?.["startHour"],
          cur.eodStartHour,
        ),
        eodEndHour: clampHour(patch.eodEndHour ?? rawEodWindow?.["endHour"], cur.eodEndHour),
      };
      await config.update({ dailyRituals: next });
      const dr = deps.dailyRituals?.() ?? null;
      if (dr) {
        dr.configure({
          morningHelloEnabled: next.morningHelloEnabled,
          eodWrapUpEnabled: next.eodWrapUpEnabled,
          milestoneCallbacksEnabled: next.milestoneCallbacksEnabled,
          gameLullBanterEnabled: next.gameLullBanterEnabled,
          morningWindow: { startHour: next.morningStartHour, endHour: next.morningEndHour },
          eodWindow: { startHour: next.eodStartHour, endHour: next.eodEndHour },
        });
        return buildDailyRitualsView();
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        await remote.call("dailyRituals.configure", {
          morningHelloEnabled: next.morningHelloEnabled,
          eodWrapUpEnabled: next.eodWrapUpEnabled,
          milestoneCallbacksEnabled: next.milestoneCallbacksEnabled,
          gameLullBanterEnabled: next.gameLullBanterEnabled,
          morningStartHour: next.morningStartHour,
          morningEndHour: next.morningEndHour,
          eodStartHour: next.eodStartHour,
          eodEndHour: next.eodEndHour,
          morningWindow: { startHour: next.morningStartHour, endHour: next.morningEndHour },
          eodWindow: { startHour: next.eodStartHour, endHour: next.eodEndHour },
        });
        return resolveDailyRitualsView();
      }
      return buildDailyRitualsView();
    },
  );

  ipcMain.handle(
    "settings:scrapbook-delete",
    async (event, raw?: unknown): Promise<{ deleted: boolean; view: DailyRitualsStatusView }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("deleting scrapbook entries");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const id = typeof rec["id"] === "string" ? rec["id"].trim() : "";
      const dr = deps.dailyRituals?.() ?? null;
      if (dr) {
        const deleted = id ? await dr.deleteScrapbookEntry(id) : false;
        return { deleted, view: buildDailyRitualsView() };
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        const res = await remote.call<{ deleted?: boolean }>("dailyRituals.deleteScrapbookEntry", {
          id,
        });
        return { deleted: res?.deleted === true, view: await resolveDailyRitualsView() };
      }
      throw new Error("Daily rituals scrapbook is unavailable while Astra is still starting.");
    },
  );

  ipcMain.handle(
    "settings:scrapbook-clear",
    async (event): Promise<DailyRitualsStatusView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("clearing the scrapbook");
      const dr = deps.dailyRituals?.() ?? null;
      if (dr) {
        // First, as the daemon does, so a scrapbook that fails to clear never keeps the stories.
        await deps.stories?.calls.clear().catch(() => undefined);
        await dr.clearScrapbook();
        return buildDailyRitualsView();
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        await remote.call("dailyRituals.clearScrapbook", {});
        return resolveDailyRitualsView();
      }
      throw new Error("Daily rituals scrapbook is unavailable while Astra is still starting.");
    },
  );

  ipcMain.handle(
    "settings:episodic-forget-today",
    async (event, raw?: unknown): Promise<{ deleted: number; sinceIso: string }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("forgetting today's episodes");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const includeRituals = rec["includeRituals"] === true;
      // Lessons are not rituals: today's practice attempts go first, whatever `includeRituals`
      // says and before any step that can throw (D-9). Attached, the daemon's call does it.
      const now = new Date();
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      deps.practice?.()?.forgetOpenRunSince(midnight);
      await deps.lessons?.()?.forgetLessonAttemptsSince(midnight).catch(() => undefined);
      const graph = deps.episodicGraph?.() ?? null;
      if (graph) {
        const res = graph.forgetToday();
        if (includeRituals && res.sinceIso) {
          const sinceMs = Date.parse(res.sinceIso);
          if (Number.isFinite(sinceMs)) {
            await deps.openLoops?.()?.forgetSince(sinceMs).catch(() => undefined);
            await deps.dailyRituals?.()?.forgetScrapbookSince(sinceMs).catch(() => undefined);
            await deps.stories?.calls.forgetSince(sinceMs).catch(() => undefined);
          }
        }
        return { deleted: res.deletedCount, sinceIso: res.sinceIso };
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        const res = await remote.call<{ deletedCount?: number; sinceIso?: string }>(
          "episodic.forgetToday",
          { includeRituals },
        );
        return {
          deleted: typeof res?.deletedCount === "number" ? res.deletedCount : 0,
          sinceIso: typeof res?.sinceIso === "string" ? res.sinceIso : new Date().toISOString(),
        };
      }
      throw new Error("Episodic memory is unavailable while Astra is still starting.");
    },
  );

  ipcMain.handle(
    "settings:episodic-forget-last-hour",
    async (event, raw?: unknown): Promise<{ deleted: number; sinceIso: string }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("forgetting recent episodes");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const includeRituals = rec["includeRituals"] === true;
      // As in Forget today: the last hour's practice attempts go first, whatever else does.
      const hourAgo = Date.now() - 60 * 60_000;
      deps.practice?.()?.forgetOpenRunSince(hourAgo);
      await deps.lessons?.()?.forgetLessonAttemptsSince(hourAgo).catch(() => undefined);
      const graph = deps.episodicGraph?.() ?? null;
      if (graph) {
        const res = graph.forgetLastHour();
        if (includeRituals && res.sinceIso) {
          const sinceMs = Date.parse(res.sinceIso);
          if (Number.isFinite(sinceMs)) {
            await deps.openLoops?.()?.forgetSince(sinceMs).catch(() => undefined);
            await deps.dailyRituals?.()?.forgetScrapbookSince(sinceMs).catch(() => undefined);
            await deps.stories?.calls.forgetSince(sinceMs).catch(() => undefined);
          }
        }
        return { deleted: res.deletedCount, sinceIso: res.sinceIso };
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        const res = await remote.call<{ deletedCount?: number; sinceIso?: string }>(
          "episodic.forgetLastHour",
          { includeRituals },
        );
        return {
          deleted: typeof res?.deletedCount === "number" ? res.deletedCount : 0,
          sinceIso: typeof res?.sinceIso === "string" ? res.sinceIso : new Date().toISOString(),
        };
      }
      throw new Error("Episodic memory is unavailable while Astra is still starting.");
    },
  );

  ipcMain.handle(
    "settings:install-anpack",
    async (event, raw?: unknown): Promise<CommunityAnpackInstallView> => {
      assertSettingsWindow(event);
      assertDataUnlocked("importing community packs");
      const rec = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      let sourceDir = typeof rec["sourceDir"] === "string" ? rec["sourceDir"].trim() : "";
      const sourceKind: "catalog" | "community" =
        rec["sourceKind"] === "catalog" ? "catalog" : "community";
      if (!sourceDir) {
        const openOpts: Electron.OpenDialogOptions = {
          title: "Select unpacked .anpack community folder",
          properties: ["openDirectory"],
        };
        const owner = ownerWindow();
        const picked = owner
          ? await dialog.showOpenDialog(owner, openOpts)
          : await dialog.showOpenDialog(openOpts);
        if (picked.canceled || !picked.filePaths[0]) {
          return {
            ok: false,
            canceled: true,
            packName: null,
            kind: null,
            installedDir: null,
            untrusted: true,
            autoApplyAllowed: false,
            enabledByDefault: false,
            violations: [],
          };
        }
        sourceDir = picked.filePaths[0];
      }
      const installRootDir = join(
        deps.workspaceDir?.() ?? workspaceDir(),
        ".agents",
        "workshop-packs",
      );
      const installed = await installCommunityAnpack({
        sourceDir,
        installRootDir,
        sourceKind,
      });
      return {
        ok: installed.ok,
        packName: installed.manifest?.name ?? null,
        kind: installed.manifest?.kind ?? null,
        installedDir: installed.installedDir,
        untrusted: installed.untrusted,
        autoApplyAllowed: installed.autoApplyAllowed,
        enabledByDefault: installed.enabledByDefault,
        violations: [...installed.violations],
      };
    },
  );

  ipcMain.handle("settings:doctor-status", async (event): Promise<DoctorReport> => {
    assertSettingsWindow(event);
    return runDoctor({
      fix: false,
      dataDir: deps.dataDir?.() ?? dataDir(),
      encryptedStore: deps.encryptedStore?.() ?? null,
    });
  });

  ipcMain.handle("settings:doctor-fix", async (event): Promise<DoctorReport> => {
    assertSettingsWindow(event);
    assertDataUnlocked("running Astra Doctor repairs");
    return runDoctor({
      fix: true,
      dataDir: deps.dataDir?.() ?? dataDir(),
      encryptedStore: deps.encryptedStore?.() ?? null,
    });
  });

  ipcMain.handle(
    "settings:episodic-list",
    async (event, raw?: unknown): Promise<PassiveEpisodeTimelineItem[]> => {
      assertSettingsWindow(event);
      if (deps.isDataLocked?.()) return [];
      const rec =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>)
          : {};
      const rawLimit = typeof rec["limit"] === "number" ? rec["limit"] : 50;
      const limit = Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(200, Math.trunc(rawLimit)))
        : 50;
      const graph = deps.episodicGraph?.() ?? null;
      if (graph) {
        return graph.listRecent(limit).map((ep) => ({
          id: ep.id,
          at: ep.at,
          kind: ep.kind,
          activeApp: ep.activeApp,
          contextBucket: ep.contextBucket,
          summary: ep.summary,
        }));
      }
      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        const res = await remote
          .call<PassiveEpisodeTimelineItem[]>("episodic.listRecent", { limit })
          .catch(() => []);
        return Array.isArray(res) ? res : [];
      }
      return [];
    },
  );

  ipcMain.handle(
    "settings:turn-xray-diagnostics",
    async (event): Promise<TurnXrayDiagnosticsSnapshot> => {
      assertSettingsWindow(event);
      const govSnap = deps.resourceGovernor?.()?.getSnapshot() ?? null;
      const arbiter = deps.attentionArbiter?.() ?? null;
      const router = deps.modelRouter?.() ?? null;
      const cascadeCfg = router?.getCascadeConfig() ?? null;
      const cascadeTarget = router?.getEscalationTarget() ?? null;
      const traces = deps.traces?.() ?? [];
      const hearing = deps.hearing?.() ?? null;
      // Newest first, at most 10; the timeline hands them back oldest first.
      const recentHearing = (hearing?.recent(10) ?? []).slice().reverse();
      // The latest turn is the newer of the newest typed turn and the newest spoken record (a
      // fast voice command writes no trace). A typed turn is seen two ways: the newest user trace
      // (`traces` is newest first; empty when attached), and the time main noted a typed
      // thinking event, which works in both modes.
      const latestSpoken = hearing?.latest();
      const userTrace = traces.find((t) => t.kind === "user");
      const typedTrace = userTrace?.spoken === false ? userTrace : undefined;
      const traceTypedAt = typedTrace === undefined ? Number.NaN : Date.parse(typedTrace.at);
      const typedAt = Math.max(
        Number.isNaN(traceTypedAt) ? Number.NEGATIVE_INFINITY : traceTypedAt,
        hearing?.latestTypedAt() ?? Number.NEGATIVE_INFINITY,
      );
      const latestTyped =
        Number.isFinite(typedAt) &&
        (latestSpoken === undefined || typedAt > latestSpoken.startedAt);
      // A typed turn has no audio: never show the last spoken number for it.
      const ttfaMs: number | null = latestTyped ? null : (deps.latestTtfaMs?.() ?? null);
      const firstTextMs =
        latestTyped && typedTrace !== undefined && typeof typedTrace.ms.firstWord === "number"
          ? Math.round(typedTrace.ms.firstWord)
          : null;
      // A budget stop shows only while its turn is still the latest turn: a newer typed turn, or a
      // newer spoken record (a fast voice command writes no trace), hides it.
      const stoppedTurn = userTrace?.budget;
      const stoppedIsLatest =
        userTrace !== undefined &&
        (latestTyped
          ? typedTrace === userTrace
          : userTrace.spoken === true &&
            (latestSpoken === undefined || Date.parse(userTrace.at) >= latestSpoken.startedAt));
      const budgetStop =
        stoppedTurn !== undefined && stoppedIsLatest
          ? {
              kind: stoppedTurn.kind,
              limitMs: stoppedTurn.limitMs,
              usedMs: stoppedTurn.usedMs,
              notStarted: stoppedTurn.notStarted,
            }
          : null;
      const toMb = (bytes: number | null | undefined): number | null =>
        typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0
          ? Math.round(bytes / (1024 * 1024))
          : null;
      const cascadeRoute =
        cascadeCfg?.enabled && cascadeTarget
          ? `cascade -> ${cascadeTarget.provider}:${cascadeTarget.modelId}`
          : cascadeCfg?.enabled
            ? "cascade (standby)"
            : "local";
      return {
        ttfaMs,
        heardFrom: latestTyped ? undefined : latestSpoken?.heardFrom,
        latestTyped,
        ...(deps.attachedClient?.() ? { firstResultUnmeasured: true as const } : {}),
        recentHearing,
        firstTextMs,
        budgetStop,
        vramUsedMb: toMb(govSnap?.usedVramBytes ?? govSnap?.allocatedVramBytes),
        vramTotalMb: govSnap && govSnap.totalVramBytes > 0 ? toMb(govSnap.totalVramBytes) : null,
        cpuRamUsedMb: toMb(govSnap?.currentRssBytes),
        cpuRamCapMb: govSnap && govSnap.cpuRamCapBytes > 0 ? toMb(govSnap.cpuRamCapBytes) : null,
        onnxPoolLoaded: govSnap ? govSnap.onnxSessions.length : null,
        onnxPoolCapacity: govSnap ? Math.max(govSnap.onnxSessions.length, 4) : null,
        activeTier: config.value.customBrain.activeCustomBrainId || config.value.brain,
        cascadeRoute,
        aecErleDb: deps.latestAecErleDb?.() ?? null,
        attentionState: arbiter?.currentState() ?? null,
        queuedDigestCount: arbiter?.queuedCount ?? 0,
        takenAt: new Date().toISOString(),
      };
    },
  );
}
