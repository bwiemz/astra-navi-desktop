import { randomUUID } from "node:crypto";
import type { EpisodeRecord } from "../episodic.ts";
import { describeScaffoldingForLevel, type MasteryLevel } from "../lessonFading.ts";
import type { StoryDraft } from "../storiesStore.ts";
import type { Mark } from "../theseTwo/types.ts";
import type { UnrealRedBuildDiagnosis } from "../unrealBuildWatch.ts";
import type { WorkflowSpec } from "../workflowRecorder.ts";
import { cleanText, formatRelativePastTime, normalizeKey, tokenizeSearch } from "./helpers.ts";
import { ensureProjectMetaEntry, ResolutionEpisodeSchema } from "./schemas.ts";
import type {
  MarkAnchorRef,
  MatchRecurringFailureInput,
  ProjectKnowledgeGraphState,
  RecordResolutionEpisodeInput,
  RecurringFailureResolutionOffer,
  ResolutionEpisode,
} from "./types.ts";

export function applyRecordResolutionEpisode(
  state: ProjectKnowledgeGraphState,
  input: RecordResolutionEpisodeInput,
  nowMs: number,
): ResolutionEpisode {
  const projectId = cleanText(input.projectId, 128);
  const errorSignature = cleanText(input.errorSignature, 500);
  const summary = cleanText(input.summary, 1000);
  const fixSummary = cleanText(input.fixSummary, 1000);
  if (!projectId || !errorSignature || !fixSummary) {
    throw new Error("Resolution episode requires projectId, errorSignature, and fixSummary.");
  }

  const nowIso = new Date(nowMs).toISOString();
  const id = input.id?.trim() || `resep-${randomUUID().slice(0, 12)}`;
  const projectName = cleanText(input.projectName ?? projectId, 160) || projectId;
  ensureProjectMetaEntry(state, projectId, nowMs, {
    name: projectName,
    ...(input.branch ? { defaultBranch: input.branch } : {}),
  });

  const normSig = normalizeKey(errorSignature);
  const normCode = input.errorCode ? normalizeKey(input.errorCode) : null;
  const normBranch = input.branch ? normalizeKey(input.branch) : null;

  // Bi-temporal supersession of outdated fix for the exact same (project, branch, errorCode/sig)
  for (const existing of state.resolutionEpisodes) {
    if (existing.projectId !== projectId || existing.supersededBy !== null) continue;
    const sameCode =
      normCode !== null &&
      existing.errorCode !== null &&
      normalizeKey(existing.errorCode) === normCode;
    const sameSig = normalizeKey(existing.errorSignature) === normSig;
    const sameBranch = (existing.branch ? normalizeKey(existing.branch) : null) === normBranch;
    if (
      (sameCode || sameSig) &&
      sameBranch &&
      normalizeKey(existing.fixSummary) !== normalizeKey(fixSummary)
    ) {
      existing.validTo = input.validFrom ?? nowIso;
      existing.supersededBy = id;
    }
  }

  const episode = ResolutionEpisodeSchema.parse({
    id,
    partition: "owner_projects",
    projectId,
    projectName,
    branch: input.branch ? cleanText(input.branch, 160) : null,
    targetName: input.targetName ? cleanText(input.targetName, 120) : null,
    errorCode: input.errorCode ? cleanText(input.errorCode, 64) : null,
    errorSignature,
    summary: summary || errorSignature,
    fixSummary,
    fixSteps: (input.fixSteps ?? []).map((s) => cleanText(s, 400)).filter(Boolean),
    workflowId: input.workflowId ? cleanText(input.workflowId, 128) : null,
    storyId: input.storyId ? cleanText(input.storyId, 128) : null,
    episodeIds: [...(input.episodeIds ?? [])].slice(0, 32),
    markAnchors: (input.markAnchors ?? []).slice(0, 16),
    occurredAt: input.occurredAt ?? nowIso,
    resolvedAt: input.resolvedAt ?? nowIso,
    validFrom: input.validFrom ?? nowIso,
    validTo: null,
    ingestedAt: nowIso,
    supersededBy: null,
    source: input.source ?? "build_watch",
    verifiedFix: input.verifiedFix ?? true,
    recurrenceCount: 0,
  });

  state.resolutionEpisodes.push(episode);
  return episode;
}

export function buildStoryOfferEpisodeInput(
  projectId: string,
  draft: StoryDraft,
  resolution: { fixSummary: string; fixSteps?: readonly string[]; workflowId?: string; storyId?: string },
): RecordResolutionEpisodeInput {
  const firstItem = draft.items[0];
  return {
    projectId,
    projectName: draft.evidence.project || projectId,
    branch: draft.evidence.branch || null,
    targetName: draft.evidence.target || null,
    errorCode: firstItem?.code ?? null,
    errorSignature: draft.match.signatures[0] ?? firstItem?.text ?? draft.goal,
    summary: draft.goal || firstItem?.text || "Resolved build failure",
    fixSummary: resolution.fixSummary,
    fixSteps: resolution.fixSteps ?? [resolution.fixSummary],
    workflowId: resolution.workflowId ?? null,
    storyId: resolution.storyId ?? null,
    occurredAt: draft.steps[0]?.at ?? draft.evidence.passedAt,
    resolvedAt: draft.evidence.passedAt,
    validFrom: draft.evidence.passedAt,
    source: "story_offer",
    verifiedFix: true,
  };
}

export function buildUnrealBuildWatchEpisodeInput(
  projectId: string,
  diagnosis: UnrealRedBuildDiagnosis,
  resolution: {
    fixSummary: string;
    fixSteps?: readonly string[];
    workflowId?: string;
    occurredAt?: string;
    resolvedAt?: string;
  },
): RecordResolutionEpisodeInput {
  const firstErr = diagnosis.firstError;
  return {
    projectId,
    projectName: diagnosis.project?.projectName ?? projectId,
    branch: diagnosis.branch ?? diagnosis.currentHeadBranch ?? null,
    targetName: diagnosis.targetName ?? null,
    errorCode: firstErr?.code ?? null,
    errorSignature: firstErr?.rawLine ?? firstErr?.message ?? diagnosis.summary,
    summary: diagnosis.summary,
    fixSummary: resolution.fixSummary,
    fixSteps: resolution.fixSteps ?? [resolution.fixSummary],
    workflowId: resolution.workflowId ?? null,
    occurredAt: resolution.occurredAt,
    resolvedAt: resolution.resolvedAt,
    validFrom: resolution.resolvedAt,
    source: "build_watch",
    verifiedFix: true,
  };
}

export function buildTheseTwoMarksEpisodeInput(
  projectId: string,
  marks: readonly Mark[],
  resolution: {
    projectName?: string;
    errorCode?: string | null;
    summary: string;
    fixSummary: string;
    fixSteps?: readonly string[];
    workflowId?: string | null;
    branch?: string | null;
  },
): RecordResolutionEpisodeInput {
  const anchors: MarkAnchorRef[] = [];
  let detectedBranch = resolution.branch ?? null;
  for (const mark of marks) {
    if (!mark.anchor) continue;
    if (mark.anchor.kind === "file") {
      if (!detectedBranch && mark.anchor.branch) detectedBranch = mark.anchor.branch;
      anchors.push({
        label: mark.label,
        kind: "file",
        path: cleanText(mark.anchor.shownPath || mark.anchor.path, 320),
        line: Math.max(1, mark.anchor.startLine),
        branch: mark.anchor.branch,
      });
    } else {
      anchors.push({
        label: mark.label,
        kind: "log",
        path: cleanText(mark.anchor.shownName || mark.anchor.path, 320),
        line: Math.max(1, mark.anchor.line),
        branch: detectedBranch,
      });
    }
  }
  const sigSource =
    marks.map((m) => m.text.trim()).filter(Boolean).join(" | ") || resolution.summary;
  return {
    projectId,
    projectName: resolution.projectName ?? projectId,
    branch: detectedBranch,
    errorCode: resolution.errorCode ?? null,
    errorSignature: sigSource.slice(0, 500),
    summary: resolution.summary,
    fixSummary: resolution.fixSummary,
    fixSteps: resolution.fixSteps ?? [resolution.fixSummary],
    workflowId: resolution.workflowId ?? null,
    markAnchors: anchors,
    source: "these_two",
    verifiedFix: true,
  };
}

export function buildEpisodicEpisodeInput(
  projectId: string,
  episode: Pick<EpisodeRecord, "id" | "at" | "summary" | "activeApp" | "context">,
  resolution: {
    projectName?: string;
    errorCode?: string | null;
    fixSummary: string;
    fixSteps?: readonly string[];
    branch?: string | null;
    workflowId?: string | null;
  },
): RecordResolutionEpisodeInput {
  return {
    projectId,
    projectName: resolution.projectName ?? projectId,
    branch: resolution.branch ?? null,
    errorCode: resolution.errorCode ?? null,
    errorSignature: episode.summary,
    summary: episode.summary,
    fixSummary: resolution.fixSummary,
    fixSteps: resolution.fixSteps ?? [resolution.fixSummary],
    workflowId: resolution.workflowId ?? null,
    episodeIds: [episode.id],
    occurredAt: episode.at,
    source: "episodic",
    verifiedFix: true,
  };
}

export function buildWorkflowSpecEpisodeInput(
  projectId: string,
  spec: WorkflowSpec,
  context: {
    projectName?: string;
    errorCode?: string | null;
    errorSignature: string;
    branch?: string | null;
    fixSummary?: string;
  },
): RecordResolutionEpisodeInput {
  const fixSteps = spec.steps.map(
    (s, idx) => `${idx + 1}. ${s.command ?? s.tool ?? s.action ?? s.id}`,
  );
  return {
    projectId,
    projectName: context.projectName ?? projectId,
    branch: context.branch ?? null,
    errorCode: context.errorCode ?? null,
    errorSignature: context.errorSignature,
    summary: spec.description || spec.name,
    fixSummary: context.fixSummary ?? spec.name,
    fixSteps,
    workflowId: spec.id,
    occurredAt: spec.createdAt,
    resolvedAt: spec.updatedAt,
    source: "workflow_recorder",
    verifiedFix: spec.status === "active",
  };
}

export function filterResolutionEpisodes(
  state: ProjectKnowledgeGraphState,
  options?: { projectId?: string; includeSuperseded?: boolean; limit?: number },
): ResolutionEpisode[] {
  const limit = Math.max(1, Math.min(500, Math.trunc(options?.limit ?? 100)));
  return state.resolutionEpisodes
    .filter((e) => {
      if (options?.projectId && e.projectId !== options.projectId) return false;
      if (!options?.includeSuperseded && e.supersededBy !== null) return false;
      return true;
    })
    .sort((a, b) => b.resolvedAt.localeCompare(a.resolvedAt))
    .slice(0, limit)
    .map((e) => structuredClone(e));
}

export function matchRecurringFailureInState(
  state: ProjectKnowledgeGraphState,
  input: MatchRecurringFailureInput,
  defaultNowMs: number,
): { offer: RecurringFailureResolutionOffer; mutated: boolean } {
  const nowMs = input.nowMs ?? defaultNowMs;
  const codeNeedle = input.errorCode?.trim().toUpperCase() ?? "";
  const textTokens = tokenizeSearch(input.errorText ?? "");
  const branchNeedle = input.branch?.trim().toLowerCase() ?? "";

  let best: { episode: ResolutionEpisode; score: number } | null = null;
  for (const ep of state.resolutionEpisodes) {
    if (ep.projectId !== input.projectId) continue;
    if (ep.supersededBy !== null || !ep.verifiedFix) continue;

    let score = 0;
    if (codeNeedle && ep.errorCode && ep.errorCode.toUpperCase() === codeNeedle) {
      score += 50;
    }
    if (codeNeedle && ep.errorSignature.toUpperCase().includes(codeNeedle)) {
      score += 20;
    }
    if (branchNeedle && ep.branch && ep.branch.toLowerCase() === branchNeedle) {
      score += 25;
    }
    if (
      input.targetName &&
      ep.targetName &&
      ep.targetName.toLowerCase() === input.targetName.toLowerCase()
    ) {
      score += 10;
    }
    if (textTokens.length > 0) {
      const hay = `${ep.errorCode ?? ""} ${ep.errorSignature} ${ep.summary}`.toLowerCase();
      for (const tok of textTokens) {
        if (hay.includes(tok)) score += 6;
      }
    }
    if (score >= 20 && (!best || score > best.score)) {
      best = { episode: ep, score };
    }
  }

  if (!best) {
    return {
      offer: { matched: false, episode: null, provenancePrompt: null, choices: null },
      mutated: false,
    };
  }

  let mutated = false;
  if (input.recordRecurrence !== false) {
    best.episode.recurrenceCount += 1;
    mutated = true;
  }

  const ep = structuredClone(best.episode);
  const when = formatRelativePastTime(ep.resolvedAt, nowMs);
  const errLabel = ep.errorCode || ep.errorSignature.slice(0, 48);
  const branchPhrase = ep.branch ? ` on branch ${ep.branch}` : " on this branch";
  const steps = ep.fixSteps.length > 0 ? ep.fixSteps : [ep.fixSummary];
  const stepCount = steps.length;
  const skillKey = `fix:${ep.projectId}:${(ep.errorCode ?? "build").toLowerCase()}`;
  const existingMastery = state.masteryRecords.find(
    (m) => m.skillId === skillKey && (!m.projectId || m.projectId === ep.projectId),
  );
  const masteryLevel: MasteryLevel = existingMastery?.level ?? "L0";
  const scaffolding = describeScaffoldingForLevel(masteryLevel);

  const provenancePrompt =
    `${when} we hit ${errLabel}${branchPhrase} and fixed it by ${ep.fixSummary} — ` +
    `want the ${stepCount}-step hint or a dry-run replay?`;

  return {
    mutated,
    offer: {
      matched: true,
      episode: ep,
      provenancePrompt,
      choices: {
        guidedPractice: {
          kind: "guided_practice",
          stepCount,
          steps,
          masteryLevel,
          scaffolding,
        },
        dryRunReplay: {
          kind: "workflow_replay",
          workflowId: ep.workflowId,
          zeroLlm: true,
          available: ep.workflowId !== null,
        },
      },
    },
  };
}
