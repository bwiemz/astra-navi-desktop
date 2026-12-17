import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { probeDreamingWindow } from "../../core/dreamingProbe.ts";
import {
  IMPORTED_SKILL_NOTE,
  isSkillFolderName,
  skillsPresent,
  type ImportedSkillEntry,
} from "../../core/importedSkillRecord.ts";
import type { DreamingReport, DreamingWindowState } from "../../core/memoryDreamer.ts";
import {
  holdImportedPersona,
  runAgentMigration,
  type MigrationImportReport,
  type MigrationSourceKind,
} from "../../core/migrationImport.ts";
import { isCodeFixWorking } from "../../core/selfRepair/codeFix/busy.ts";
import { defaultSkillSearchRoots, type SkillIndexEntry } from "../../core/skillMdLoader.ts";
import type {
  DreamingStatusSnapshot,
  SyncConnectorsHandlerDeps,
} from "./syncConnectorsHandlers.ts";

export interface MemoryDreamingMigrationController {
  isDreamingEnabled(): boolean;
  getDreamingStatus(): DreamingStatusSnapshot;
  setDreamingEnabled(enabled: boolean): Promise<DreamingStatusSnapshot>;
  runDreamingNow(): Promise<DreamingReport>;
  listSkills(): Promise<SkillIndexEntry[]>;
  previewMigration(opts: {
    from: MigrationSourceKind;
    sourceDir?: string;
  }): Promise<MigrationImportReport>;
  recordImportedSkills(skills: readonly ImportedSkillEntry[]): Promise<void>;
  disownImportedSkill(folder: string): Promise<number>;
  applyMigration(opts: {
    from: MigrationSourceKind;
    sourceDir?: string;
    applySoul?: boolean;
    applyMemories?: boolean;
    applyMcpServers?: boolean;
  }): Promise<
    MigrationImportReport & {
      appliedSoul: false;
      soulHeldForReview: boolean;
      appliedMemories: number;
      appliedMcpServers: number;
    }
  >;
}

export function createMemoryDreamingMigrationController(
  deps: SyncConnectorsHandlerDeps,
): MemoryDreamingMigrationController {
  let dreamingRunning = false;
  let lastDreamingCheckedAt: string | null = null;
  let lastDreamingWindow: DreamingWindowState | null = null;

  function isDreamingEnabled(): boolean {
    return deps.config.value.tier10.nightlyHygiene === true;
  }

  function getDreamingStatus(): DreamingStatusSnapshot {
    return {
      enabled: isDreamingEnabled(),
      localOnly: true,
      running: dreamingRunning,
      lastCheckedAt: lastDreamingCheckedAt,
      lastReport: deps.getMemoryDreamer()?.latestReport ?? null,
      lastWindow: lastDreamingWindow,
    };
  }

  async function setDreamingEnabled(enabled: boolean): Promise<DreamingStatusSnapshot> {
    await deps.config.update({
      tier10: {
        ...deps.config.value.tier10,
        nightlyHygiene: enabled,
      },
    });
    deps.syncDreamingTimer();
    return getDreamingStatus();
  }

  async function runDreamingNow(): Promise<DreamingReport> {
    const memoryDreamer = deps.getMemoryDreamer();
    if (!memoryDreamer) {
      return {
        ran: false,
        localOnly: true,
        reason: "MemoryDreamer is not initialized.",
        episodeId: null,
        mergedGroups: [],
        supersededIds: [],
        invalidatedIds: [],
        skippedOutsideTaintedIds: [],
        quarantinedIds: [],
        conflictsForOwner: [],
        reviewQueued: [],
        edgesConsolidated: 0,
        vacuumed: false,
      };
    }
    if (dreamingRunning) {
      return {
        ran: false,
        localOnly: true,
        reason: "Deferred: an idle dreaming pass is already running.",
        episodeId: null,
        mergedGroups: [],
        supersededIds: [],
        invalidatedIds: [],
        skippedOutsideTaintedIds: [],
        quarantinedIds: [],
        conflictsForOwner: [],
        reviewQueued: [],
        edgesConsolidated: 0,
        vacuumed: false,
      };
    }
    // Dreaming never starts while she is fixing her own code (they share the away slot).
    if (isCodeFixWorking(deps.dataPath)) {
      return {
        ran: false,
        localOnly: true,
        reason: "Deferred: she is fixing her own code.",
        episodeId: null,
        mergedGroups: [],
        supersededIds: [],
        invalidatedIds: [],
        skippedOutsideTaintedIds: [],
        quarantinedIds: [],
        conflictsForOwner: [],
        reviewQueued: [],
        edgesConsolidated: 0,
        vacuumed: false,
      };
    }
    dreamingRunning = true;
    try {
      const enabled = isDreamingEnabled();
      lastDreamingCheckedAt = new Date().toISOString();
      if (!enabled) {
        const disabledWindow: DreamingWindowState = {
          enabled: false,
          localOnly: true,
          inferenceLocalityLeavesMachine: false,
          userAway: false,
          gameActive: (deps.getGameWatch()?.current()?.game ?? null) !== null,
        };
        lastDreamingWindow = disabledWindow;
        return await memoryDreamer.dream(disabledWindow);
      }
      const stopSignal = deps.getStopSignal();
      const probed = await probeDreamingWindow({
        enabled,
        yieldToGames: deps.config.value.yieldToGames,
        gameActive: (deps.getGameWatch()?.current()?.game ?? null) !== null,
        conversationActive: deps.getBrain()?.isTurnActive() ?? false,
        lastTurnEndedAtMs: deps.getLastTurnEndedAtMs(),
        platformAdapter: deps.getPlatformAdapter(),
        engineFreeVramBytesFn: () => deps.getEngine()?.freeVramBytes() ?? Promise.resolve(null),
        signal: stopSignal,
      });
      const customProbe = deps.dreamingProbe ? await deps.dreamingProbe() : {};
      if (stopSignal.aborted) {
        return {
          ran: false,
          localOnly: true,
          reason: "Deferred: she is stopping.",
          episodeId: null,
          mergedGroups: [],
          supersededIds: [],
          invalidatedIds: [],
          skippedOutsideTaintedIds: [],
          quarantinedIds: [],
          conflictsForOwner: [],
          reviewQueued: [],
          edgesConsolidated: 0,
          vacuumed: false,
        };
      }
      const authoritativeProbe = {
        ...probed,
        ...customProbe,
      };
      const windowState: DreamingWindowState = {
        ...authoritativeProbe,
        enabled,
        localOnly: customProbe.localOnly ?? true,
        inferenceLocalityLeavesMachine: customProbe.inferenceLocalityLeavesMachine ?? false,
        gameActive: authoritativeProbe.gameActive,
        vramYielded: authoritativeProbe.vramYielded,
        vramFreeBytes: authoritativeProbe.vramFreeBytes,
        vramTotalBytes: authoritativeProbe.vramTotalBytes,
        minFreeVramRatio: authoritativeProbe.minFreeVramRatio,
        gpuBusyPercent: authoritativeProbe.gpuBusyPercent,
        maxGpuBusyPercent: authoritativeProbe.maxGpuBusyPercent,
        gpuTempC: authoritativeProbe.gpuTempC,
        cpuThrottled: authoritativeProbe.cpuThrottled,
        onAcPower: authoritativeProbe.onAcPower,
        conversationActive: authoritativeProbe.conversationActive,
        idleSignal: customProbe.userAway !== undefined ? customProbe.idleSignal : probed.idleSignal,
      };
      lastDreamingWindow = windowState;
      return await memoryDreamer.dream(windowState);
    } finally {
      dreamingRunning = false;
    }
  }

  async function listSkills(): Promise<SkillIndexEntry[]> {
    const skillLoader = deps.getSkillLoader();
    if (!skillLoader) return [];
    return skillLoader.discoverIndex();
  }

  async function previewMigration(opts: {
    from: MigrationSourceKind;
    sourceDir?: string;
  }): Promise<MigrationImportReport> {
    return runAgentMigration({
      from: opts.from,
      ...(opts.sourceDir ? { sourceDir: opts.sourceDir } : {}),
      targetDir: deps.getWorkspaceDir(),
      dataDir: deps.dataPath,
      dryRun: true,
    });
  }

  async function recordImportedSkills(skills: readonly ImportedSkillEntry[]): Promise<void> {
    const record = deps.getImportedSkillRecord();
    if (!record) {
      throw new Error(
        "Her data is not unlocked yet, so the skills could not be recorded and nothing was imported.",
      );
    }
    await record.add(skills);
  }

  async function disownImportedSkill(folder: string): Promise<number> {
    const record = deps.getImportedSkillRecord();
    if (!record) throw new Error("Her data is not unlocked yet, so nothing was changed.");
    if (!isSkillFolderName(folder)) {
      throw new Error(`"${folder}" is not the name of a skill's folder. Nothing was changed.`);
    }
    const roots = defaultSkillSearchRoots({ workspaceDir: deps.getWorkspaceDir() });
    for (const root of roots) {
      const note = join(root, folder, IMPORTED_SKILL_NOTE);
      if ((await lstat(note).catch(() => null)) !== null) {
        throw new Error(
          `An import note is beside this skill (${note}): remove the note first if you are sure the skill is yours. Nothing was changed.`,
        );
      }
    }
    const present = (await skillsPresent(roots)).filter((skill) => skill.folder === folder);
    if (present.length === 0) {
      throw new Error(
        `None of her skills folders has a skill named "${folder}". Nothing was changed.`,
      );
    }
    const digests = present.flatMap(({ sha256 }) => (sha256 === null ? [] : [sha256]));
    return record.disown(folder, digests);
  }

  async function applyMigration(opts: {
    from: MigrationSourceKind;
    sourceDir?: string;
    applySoul?: boolean;
    applyMemories?: boolean;
    applyMcpServers?: boolean;
  }): Promise<
    MigrationImportReport & {
      appliedSoul: false;
      soulHeldForReview: boolean;
      appliedMemories: number;
      appliedMcpServers: number;
    }
  > {
    const record = deps.getImportedSkillRecord();
    if (!record) throw new Error("Her data is not unlocked yet: nothing is imported until it is.");
    const report = await runAgentMigration({
      from: opts.from,
      ...(opts.sourceDir ? { sourceDir: opts.sourceDir } : {}),
      targetDir: deps.getWorkspaceDir(),
      dataDir: deps.dataPath,
      dryRun: false,
      beforeWrite: (skills) => record.add(skills),
    });
    await deps.getSkillLoader()?.discoverIndex();

    let soulHeldForReview = false;
    if (opts.applySoul && report.soul) {
      await deps.config.update({ importedPersona: holdImportedPersona(report.soul, opts.from) });
      soulHeldForReview = true;
    }

    let appliedMemories = 0;
    const memoryStore = deps.getMemoryStore();
    if (opts.applyMemories && report.importedMemories.length > 0 && memoryStore) {
      for (const item of report.importedMemories) {
        await memoryStore.save({
          kind: item.kind,
          text: item.text,
          tags: [...item.tags],
          source: "imported",
          provenanceClass: "imported",
          trust: "untrusted",
          tainted: true,
          classification: "local-only",
          reason: `Imported via user-initiated ${opts.from} migration (untrusted local-only).`,
        });
        appliedMemories += 1;
      }
      deps.getBrain()?.markInstructionsDirty();
    }

    let appliedMcpServers = 0;
    if (opts.applyMcpServers && report.importedMcpServers.length > 0) {
      const existing = new Set(deps.config.value.mcp.servers.map((s) => s.id));
      const additions = report.importedMcpServers
        .filter((s) => !existing.has(s.id))
        .map((s) => ({
          ...s,
          enabled: false,
          readOnlyAutoAllow: false,
        }));
      if (additions.length > 0) {
        await deps.config.update({
          mcp: {
            ...deps.config.value.mcp,
            servers: [...deps.config.value.mcp.servers, ...additions].slice(0, 16),
          },
        });
        appliedMcpServers = additions.length;
      }
    }

    return {
      ...report,
      appliedSoul: false,
      soulHeldForReview,
      appliedMemories,
      appliedMcpServers,
    };
  }

  return {
    isDreamingEnabled,
    getDreamingStatus,
    setDreamingEnabled,
    runDreamingNow,
    listSkills,
    previewMigration,
    recordImportedSkills,
    disownImportedSkill,
    applyMigration,
  };
}
