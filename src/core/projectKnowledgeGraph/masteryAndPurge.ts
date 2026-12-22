import {
  advanceSkillMastery,
  createSkillMasteryRecord,
  resetSkillMastery,
  setManualSkillMastery,
  type MasteryLevel,
  type SkillMasteryRecord,
} from "../lessonFading.ts";
import { compileErasureTokenMatcher } from "../memory/policy.ts";
import { cleanText } from "./helpers.ts";
import {
  assertSafeProjectId,
  ensureProjectMetaEntry,
  SkillMasteryRecordSchema,
} from "./schemas.ts";
import type {
  ProjectFactNode,
  ProjectGraphPurgeResult,
  ProjectKnowledgeGraphState,
  ProjectMeta,
  ResolutionEpisode,
} from "./types.ts";

export function applyUpsertSkillMastery(
  state: ProjectKnowledgeGraphState,
  input: {
    skillId: string;
    skillName: string;
    projectId?: string;
    level?: MasteryLevel;
    showFullSolutionOptIn?: boolean;
  },
  nowMs: number,
): SkillMasteryRecord {
  const skillId = cleanText(input.skillId, 128);
  const skillName = cleanText(input.skillName, 180) || skillId;
  const projectId = input.projectId ? cleanText(input.projectId, 128) : undefined;
  if (!skillId) throw new Error("skillId is required.");
  if (projectId) ensureProjectMetaEntry(state, projectId, nowMs);

  const idx = state.masteryRecords.findIndex(
    (m) => m.skillId === skillId && (m.projectId ?? "") === (projectId ?? ""),
  );
  const existing = idx >= 0 ? state.masteryRecords[idx] : undefined;
  let record: SkillMasteryRecord;
  if (existing) {
    record = {
      ...existing,
      skillName,
      ...(input.level ? { level: input.level, manualOverride: input.level } : {}),
      ...(input.showFullSolutionOptIn !== undefined
        ? { showFullSolutionOptIn: input.showFullSolutionOptIn }
        : {}),
      updatedAt: nowMs,
    };
    state.masteryRecords[idx] = SkillMasteryRecordSchema.parse(record);
  } else {
    record = createSkillMasteryRecord({
      skillId,
      skillName,
      projectId,
      level: input.level ?? "L0",
      showFullSolutionOptIn: input.showFullSolutionOptIn ?? false,
      nowMs,
    });
    state.masteryRecords.push(SkillMasteryRecordSchema.parse(record));
  }
  return { ...record };
}

export function applyRecordSkillSessionOutcome(
  state: ProjectKnowledgeGraphState,
  input: {
    skillId: string;
    skillName?: string;
    projectId?: string;
    succeeded: boolean;
    helpEscalated?: boolean;
    shownFullSolution?: boolean;
    errorCount?: number;
  },
  nowMs: number,
): SkillMasteryRecord {
  const skillId = cleanText(input.skillId, 128);
  const projectId = input.projectId ? cleanText(input.projectId, 128) : undefined;
  if (projectId) ensureProjectMetaEntry(state, projectId, nowMs);

  const idx = state.masteryRecords.findIndex(
    (m) => m.skillId === skillId && (m.projectId ?? "") === (projectId ?? ""),
  );
  const existing = idx >= 0 ? state.masteryRecords[idx] : undefined;
  const base =
    existing ??
    createSkillMasteryRecord({
      skillId,
      skillName: input.skillName ?? skillId,
      projectId,
      nowMs,
    });
  const updated = advanceSkillMastery(base, {
    succeeded: input.succeeded,
    helpEscalated: input.helpEscalated,
    shownFullSolution: input.shownFullSolution,
    errorCount: input.errorCount,
    nowMs,
  });
  if (idx >= 0) state.masteryRecords[idx] = SkillMasteryRecordSchema.parse(updated);
  else state.masteryRecords.push(SkillMasteryRecordSchema.parse(updated));
  return { ...updated };
}

export function applySetSkillMasteryLevel(
  state: ProjectKnowledgeGraphState,
  skillId: string,
  level: MasteryLevel,
  nowMs: number,
  projectId?: string,
): SkillMasteryRecord | null {
  const idx = state.masteryRecords.findIndex(
    (m) => m.skillId === skillId && (!projectId || m.projectId === projectId),
  );
  const existing = idx >= 0 ? state.masteryRecords[idx] : undefined;
  if (!existing) return null;
  const updated = setManualSkillMastery(existing, level, nowMs);
  state.masteryRecords[idx] = SkillMasteryRecordSchema.parse(updated);
  return { ...updated };
}

export function applyResetSkillMasteryState(
  state: ProjectKnowledgeGraphState,
  skillId: string,
  nowMs: number,
  projectId?: string,
): SkillMasteryRecord | null {
  const idx = state.masteryRecords.findIndex(
    (m) => m.skillId === skillId && (!projectId || m.projectId === projectId),
  );
  const existing = idx >= 0 ? state.masteryRecords[idx] : undefined;
  if (!existing) return null;
  const updated = resetSkillMastery(existing, nowMs);
  state.masteryRecords[idx] = SkillMasteryRecordSchema.parse(updated);
  return { ...updated };
}

export function applySetShowFullSolutionOptIn(
  state: ProjectKnowledgeGraphState,
  skillId: string,
  enabled: boolean,
  nowMs: number,
  projectId?: string,
): SkillMasteryRecord | null {
  const idx = state.masteryRecords.findIndex(
    (m) => m.skillId === skillId && (!projectId || m.projectId === projectId),
  );
  const existing = idx >= 0 ? state.masteryRecords[idx] : undefined;
  if (!existing) return null;
  const updated: SkillMasteryRecord = {
    ...existing,
    showFullSolutionOptIn: enabled === true,
    updatedAt: nowMs,
  };
  state.masteryRecords[idx] = SkillMasteryRecordSchema.parse(updated);
  return { ...updated };
}

export function applyPurgeProject(
  state: ProjectKnowledgeGraphState,
  projectId: string,
  options?: { matchTokens?: readonly string[] },
): ProjectGraphPurgeResult {
  const rawTrimmed = projectId.trim();
  const cleanPid = rawTrimmed ? assertSafeProjectId(rawTrimmed) : "";
  const tokenMatcher = compileErasureTokenMatcher(options?.matchTokens);
  const matchesTokens = (text: string): boolean => tokenMatcher.matches(text);

  const purgedNodeIds: string[] = [];

  const keptFacts: ProjectFactNode[] = [];
  let purgedFactNodes = 0;
  for (const f of state.facts) {
    if ((cleanPid && f.projectId === cleanPid) || matchesTokens(JSON.stringify(f))) {
      purgedFactNodes += 1;
      purgedNodeIds.push(f.id);
    } else {
      keptFacts.push(f);
    }
  }
  state.facts = keptFacts;

  let purgedAstSymbols = 0;
  let purgedAstEdges = 0;
  const nextAstGraphs: ProjectKnowledgeGraphState["astGraphs"] = {};
  for (const [pid, ast] of Object.entries(state.astGraphs)) {
    if ((cleanPid && pid === cleanPid) || matchesTokens(JSON.stringify(ast))) {
      purgedAstSymbols += ast.symbols.length;
      purgedAstEdges += ast.edges.length;
      purgedNodeIds.push(`ast:${pid}`);
    } else {
      nextAstGraphs[pid] = ast;
    }
  }
  state.astGraphs = nextAstGraphs;

  const keptEpisodes: ResolutionEpisode[] = [];
  let purgedResolutionEpisodes = 0;
  for (const ep of state.resolutionEpisodes) {
    if ((cleanPid && ep.projectId === cleanPid) || matchesTokens(JSON.stringify(ep))) {
      purgedResolutionEpisodes += 1;
      purgedNodeIds.push(ep.id);
    } else {
      keptEpisodes.push(ep);
    }
  }
  state.resolutionEpisodes = keptEpisodes;

  const keptMastery: SkillMasteryRecord[] = [];
  let purgedMasteryRecords = 0;
  for (const m of state.masteryRecords) {
    if ((cleanPid && m.projectId === cleanPid) || matchesTokens(JSON.stringify(m))) {
      purgedMasteryRecords += 1;
      purgedNodeIds.push(`mastery:${m.skillId}`);
    } else {
      keptMastery.push(m);
    }
  }
  state.masteryRecords = keptMastery;

  const nextProjects: Record<string, ProjectMeta> = {};
  for (const [pid, meta] of Object.entries(state.projects)) {
    if ((cleanPid && pid === cleanPid) || matchesTokens(JSON.stringify(meta))) {
      purgedNodeIds.push(`project:${pid}`);
    } else {
      nextProjects[pid] = meta;
    }
  }
  state.projects = nextProjects;

  const remainingAst =
    cleanPid && Object.hasOwn(state.astGraphs, cleanPid)
      ? state.astGraphs[cleanPid]
      : undefined;
  const pidResiduals = cleanPid
    ? state.facts.filter((f) => f.projectId === cleanPid).length +
      (remainingAst ? remainingAst.symbols.length + remainingAst.edges.length : 0) +
      state.resolutionEpisodes.filter((ep) => ep.projectId === cleanPid).length +
      state.masteryRecords.filter((m) => m.projectId === cleanPid).length +
      (Object.hasOwn(state.projects, cleanPid) ? 1 : 0)
    : 0;
  const tokenResiduals =
    tokenMatcher.tokens.length > 0
      ? state.facts.filter((f) => matchesTokens(JSON.stringify(f))).length +
        Object.values(state.astGraphs).filter((a) => matchesTokens(JSON.stringify(a))).length +
        state.resolutionEpisodes.filter((ep) => matchesTokens(JSON.stringify(ep))).length +
        state.masteryRecords.filter((m) => matchesTokens(JSON.stringify(m))).length +
        Object.values(state.projects).filter((p) => matchesTokens(JSON.stringify(p))).length
      : 0;
  const residualRows = pidResiduals + tokenResiduals;

  return {
    projectId: cleanPid,
    purgedFactNodes,
    purgedAstSymbols,
    purgedAstEdges,
    purgedResolutionEpisodes,
    purgedMasteryRecords,
    purgedNodeIds,
    residualRows,
  };
}
