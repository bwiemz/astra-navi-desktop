import type { ArchivedTurn } from "../archive.ts";
import type { Dreaming3CompartmentManager } from "../dreaming3Compartments.ts";
import {
  buildMemoryTextFingerprint,
  type DreamingJournal,
  type DreamingJournalEntry,
} from "../dreamingJournal.ts";
import type { ExclusionPolicy } from "../exclusionPolicy.ts";
import {
  evaluateCandidateForEvomal,
  type ImmutableEvaluatorGate,
} from "../immutableEvaluatorIsolation.ts";
import {
  inferProvenanceClass,
  isActiveMemory,
  normalizeEntity,
  normalizeField,
  type MemoryStore,
  type SaveInput,
} from "../memory.ts";
import type { MemoryOsStore } from "../memoryOs.ts";
import {
  runLettaSleepTimeDistillation,
  type SleepTimeDistillerFn,
} from "../sleepTimeDreaming.ts";
import { normalizeKey } from "./helpers.ts";
import type {
  DreamingWindowState,
  DreamPromotedTriple,
  DreamSleepTimeLesson,
  ExtractedOwnerTriple,
} from "./types.ts";

/**
 * Dreaming 2.0 triple backfill (Phase 1b), Letta Sleep-Time multilingual distillation (Phase 1c),
 * and post-pass procedural skill promotion.
 */

export async function runTripleBackfillPhase(ctx: {
  memory: MemoryStore;
  cleanOwnerTurns: readonly ArchivedTurn[];
  exclusion: ExclusionPolicy | null | undefined;
  journal: DreamingJournal | null;
  episodeId: number | null;
  nowIso: string;
  extractTriples: (turn: ArchivedTurn, exclusion?: ExclusionPolicy | null) => ExtractedOwnerTriple[];
  promotedMemoryIds: Set<string>;
  journalEntryIds: string[];
  promotedTriples: DreamPromotedTriple[];
  shouldHalt: () => boolean;
  yieldAndCheckHalt: () => Promise<boolean>;
}): Promise<boolean> {
  const {
    memory,
    cleanOwnerTurns,
    exclusion,
    journal,
    episodeId,
    nowIso,
    extractTriples,
    promotedMemoryIds,
    journalEntryIds,
    promotedTriples,
    shouldHalt,
    yieldAndCheckHalt,
  } = ctx;

  for (let tIdx = 0; tIdx < cleanOwnerTurns.length; tIdx += 1) {
    if (shouldHalt()) return true;
    if (tIdx > 0 && tIdx % 16 === 0 && (await yieldAndCheckHalt())) {
      return true;
    }
    const turn = cleanOwnerTurns[tIdx];
    if (!turn) continue;
    const triples = extractTriples(turn, exclusion);
    for (const triple of triples) {
      if (
        journal?.isTombstoned(triple.fingerprint) ||
        journal?.isTombstoned(buildMemoryTextFingerprint(triple.text))
      ) {
        continue;
      }
      const existingActive = memory.all().filter((m) => isActiveMemory(m));
      const sameTripleExists = existingActive.some(
        (m) =>
          normalizeEntity(m.subject ?? "") === triple.subject &&
          normalizeField(m.field ?? "") === triple.field &&
          normalizeKey(m.value ?? "") === normalizeKey(triple.value),
      );
      if (sameTripleExists) continue;
      const sameTextExists = existingActive.some(
        (m) => normalizeKey(m.text) === normalizeKey(triple.text),
      );
      if (sameTextExists) continue;
      // What he told her is not overwritten by her reading of a turn: a differing value goes to
      // his review list as a held note, with the same reason and tags as any other backfill.
      const holder = memory.protectedSlotHolder(triple.subject, triple.field);
      const conflictsWithOwner =
        holder !== undefined &&
        holder.value !== undefined &&
        normalizeKey(holder.value) !== normalizeKey(triple.value);

      const tripleInput: SaveInput = {
        kind: triple.kind,
        text: triple.text,
        subject: triple.subject,
        field: triple.field,
        value: triple.value,
        source: "learned",
        provenanceClass: "agent_inferred",
        tags: ["learned", "dreaming-triple"],
        reason: `Backfilled by Dreaming 2.0 from clean owner turn (${triple.sourceTurnAt.slice(0, 10)}, confidence ${Math.round(triple.confidence * 100)}%)`,
        validFrom: triple.sourceTurnAt || nowIso,
        behind: () => [triple.sourceTurnAt || nowIso],
        ingestedAt: nowIso,
        autonomous: true,
        enforcePoisonCheck: true,
      };
      if (holder && conflictsWithOwner) {
        try {
          // Held, so not promoted: no journal entry or promoted-triple record for it.
          const held = await memory.holdConflictingGuess(tripleInput, holder.id);
          // Offered once: whatever he decides, this triple is not put before him again.
          // Only the keyed fingerprint is kept, never the note's words.
          journal?.addTombstone(triple.fingerprint, {
            memoryId: held.id,
            reason: "held-for-review",
            at: nowIso,
          });
        } catch {
          // Policy / exclusion / poison contract rejected the guess: fail closed silently.
        }
        continue;
      }

      try {
        const saved = await memory.save(tripleInput);
        promotedMemoryIds.add(saved.memory.id);
        let jEntry: DreamingJournalEntry | null = null;
        if (journal) {
          jEntry = journal.record({
            at: nowIso,
            kind: "triple_backfill",
            summary: `Backfilled (${triple.subject}, ${triple.field}, ${triple.value})`,
            memoryId: saved.memory.id,
            episodeId,
            sourceTurnAt: triple.sourceTurnAt,
            subject: triple.subject,
            field: triple.field,
            value: triple.value,
            confidence: triple.confidence,
            fingerprint: triple.fingerprint,
            forgettable: true,
            restorable: false,
          });
          journalEntryIds.push(jEntry.id);
        }
        promotedTriples.push({
          journalId: jEntry?.id ?? `ep-${episodeId ?? 0}-${saved.memory.id}`,
          memoryId: saved.memory.id,
          episodeId,
          subject: triple.subject,
          field: triple.field,
          confidence: triple.confidence,
          sourceTurnAt: triple.sourceTurnAt,
        });
      } catch {
        // Policy / exclusion / poison contract rejected promotion: fail closed silently.
      }
    }
  }
  return false;
}

export async function runSleepTimeDistillationPhase(ctx: {
  memory: MemoryStore;
  cleanOwnerTurns: readonly ArchivedTurn[];
  exclusion: ExclusionPolicy | null | undefined;
  journal: DreamingJournal | null;
  episodeId: number | null;
  nowIso: string;
  window: DreamingWindowState;
  sleepTimeDistiller: SleepTimeDistillerFn | undefined;
  promotedMemoryIds: Set<string>;
  journalEntryIds: string[];
  promotedTriples: DreamPromotedTriple[];
  sleepTimeLessons: DreamSleepTimeLesson[];
  shouldHalt: () => boolean;
}): Promise<{ halted: boolean; multilingualTriplesCount: number }> {
  const {
    memory,
    cleanOwnerTurns,
    exclusion,
    journal,
    episodeId,
    nowIso,
    window,
    sleepTimeDistiller,
    promotedMemoryIds,
    journalEntryIds,
    promotedTriples,
    sleepTimeLessons,
    shouldHalt,
  } = ctx;

  let multilingualTriplesCount = 0;
  if (cleanOwnerTurns.length === 0) {
    return { halted: false, multilingualTriplesCount };
  }

  const sleepBatch = await runLettaSleepTimeDistillation({
    turns: cleanOwnerTurns,
    exclusionPolicy: exclusion,
    sleepTimeDistiller,
    localOnlyVerified:
      window.localOnly !== false && window.inferenceLocalityLeavesMachine !== true,
    shouldHalt,
  });
  if (sleepBatch.halted || shouldHalt()) {
    return { halted: true, multilingualTriplesCount };
  }

  for (const mt of sleepBatch.triples) {
    if (shouldHalt()) return { halted: true, multilingualTriplesCount };
    if (mt.language !== "en") multilingualTriplesCount += 1;
    if (
      journal?.isTombstoned(mt.fingerprint) ||
      journal?.isTombstoned(buildMemoryTextFingerprint(mt.text))
    ) {
      continue;
    }
    const existingActive = memory.all().filter((m) => isActiveMemory(m));
    const dup = existingActive.some(
      (m) =>
        (normalizeEntity(m.subject ?? "") === mt.subject &&
          normalizeField(m.field ?? "") === mt.field &&
          normalizeKey(m.value ?? "") === normalizeKey(mt.value)) ||
        normalizeKey(m.text) === normalizeKey(mt.text),
    );
    if (dup) continue;
    const conflictingOwner = existingActive.some(
      (m) =>
        inferProvenanceClass(m) === "owner_direct" &&
        normalizeEntity(m.subject ?? "") === mt.subject &&
        normalizeField(m.field ?? "") === mt.field &&
        m.value !== undefined &&
        normalizeKey(m.value) !== normalizeKey(mt.value),
    );
    if (conflictingOwner) continue;
    try {
      const saved = await memory.save({
        kind: mt.kind,
        text: mt.text,
        subject: mt.subject,
        field: mt.field,
        value: mt.value,
        source: "learned",
        provenanceClass: "agent_inferred",
        sourceExcerpt: mt.sourcePassage,
        tags: ["learned", "dreaming-triple", "sleep-time", `lang:${mt.language}`],
        reason: `Distilled by Letta Sleep-Time Compute (${mt.language}, sha=${mt.sourcePassageSha256.slice(0, 10)})`,
        validFrom: mt.sourceTurnAt || nowIso,
        behind: () => [mt.sourceTurnAt || nowIso],
        ingestedAt: nowIso,
        autonomous: true,
        enforcePoisonCheck: true,
      });
      promotedMemoryIds.add(saved.memory.id);
      let jEntry: DreamingJournalEntry | null = null;
      if (journal) {
        jEntry = journal.record({
          at: nowIso,
          kind: "triple_backfill",
          summary: `Sleep-Time (${mt.language}) (${mt.subject}, ${mt.field}, ${mt.value})`,
          memoryId: saved.memory.id,
          episodeId,
          sourceTurnAt: mt.sourceTurnAt,
          subject: mt.subject,
          field: mt.field,
          value: mt.value,
          confidence: mt.confidence,
          fingerprint: mt.fingerprint,
          forgettable: true,
          restorable: false,
        });
        journalEntryIds.push(jEntry.id);
      }
      promotedTriples.push({
        journalId: jEntry?.id ?? `ep-${episodeId ?? 0}-${saved.memory.id}`,
        memoryId: saved.memory.id,
        episodeId,
        subject: mt.subject,
        field: mt.field,
        confidence: mt.confidence,
        sourceTurnAt: mt.sourceTurnAt,
      });
    } catch {
      // Policy / exclusion / poison rejected: fail closed.
    }
  }

  for (const lesson of sleepBatch.lessons) {
    if (shouldHalt()) return { halted: true, multilingualTriplesCount };
    if (
      journal?.isTombstoned(lesson.fingerprint) ||
      journal?.isTombstoned(buildMemoryTextFingerprint(lesson.text))
    ) {
      continue;
    }
    const existingActive = memory.all().filter((m) => isActiveMemory(m));
    if (existingActive.some((m) => normalizeKey(m.text) === normalizeKey(lesson.text))) {
      continue;
    }
    try {
      const saved = await memory.save({
        kind: "fact",
        text: lesson.text,
        points: [`Problem: ${lesson.problemSummary}`, `Resolution: ${lesson.resolutionSteps}`],
        subject: lesson.topic,
        field: "procedural_lesson",
        value: lesson.resolutionSteps.slice(0, 120),
        source: "learned",
        provenanceClass: "agent_inferred",
        sourceExcerpt: lesson.sourcePassage,
        tags: lesson.tags,
        reason: `Letta Sleep-Time procedural lesson (${lesson.language}, sha=${lesson.sourcePassageSha256.slice(0, 10)})`,
        validFrom: lesson.sourceTurnAt || nowIso,
        behind: () => [lesson.sourceTurnAt || nowIso],
        ingestedAt: nowIso,
        autonomous: true,
        enforcePoisonCheck: true,
      });
      promotedMemoryIds.add(saved.memory.id);
      let jEntry: DreamingJournalEntry | null = null;
      if (journal) {
        jEntry = journal.record({
          at: nowIso,
          kind: "triple_backfill",
          summary: `Sleep-Time procedural lesson [${lesson.topic}] (${lesson.language})`,
          memoryId: saved.memory.id,
          episodeId,
          sourceTurnAt: lesson.sourceTurnAt,
          subject: lesson.topic,
          field: "procedural_lesson",
          value: lesson.resolutionSteps.slice(0, 120),
          confidence: lesson.confidence,
          fingerprint: lesson.fingerprint,
          forgettable: true,
          restorable: false,
        });
        journalEntryIds.push(jEntry.id);
      }
      sleepTimeLessons.push({
        journalId: jEntry?.id ?? `ep-${episodeId ?? 0}-${saved.memory.id}`,
        memoryId: saved.memory.id,
        lessonId: lesson.id,
        topic: lesson.topic,
        language: lesson.language,
        confidence: lesson.confidence,
        sourceTurnAt: lesson.sourceTurnAt,
        sourcePassageSha256: lesson.sourcePassageSha256,
      });
    } catch {
      // Policy / exclusion / poison rejected: fail closed.
    }
  }

  return { halted: false, multilingualTriplesCount };
}

export async function promoteSleepTimeSkillsPhase(ctx: {
  sleepTimeLessons: readonly DreamSleepTimeLesson[];
  memoryOs: MemoryOsStore | undefined;
  dreaming3: Dreaming3CompartmentManager | null | undefined;
  immutableEvaluatorGate: ImmutableEvaluatorGate | null | undefined;
  shouldHalt: () => boolean;
}): Promise<boolean> {
  const { sleepTimeLessons, memoryOs, dreaming3, immutableEvaluatorGate, shouldHalt } = ctx;
  if (sleepTimeLessons.length === 0 || (!memoryOs && !dreaming3)) {
    return false;
  }
  for (const lesson of sleepTimeLessons) {
    if (shouldHalt()) return true;
    const evomalCheck = evaluateCandidateForEvomal({
      candidateId: `dream-skill-${lesson.lessonId}`,
      rawTextPayloads: [lesson.topic],
    });
    if (evomalCheck.blocked) continue;
    if (immutableEvaluatorGate) {
      const gateRes = await immutableEvaluatorGate.verifyBeforePromotion({
        candidateId: `dream-skill-${lesson.lessonId}`,
        rawTextPayloads: [lesson.topic],
      });
      if (!gateRes.allowed) continue;
    }
    if (memoryOs) {
      await memoryOs.recordProceduralSkill({
        id: `dream-skill-${lesson.lessonId}`,
        name: lesson.topic,
        description: `Verified sleep-time procedural lesson (${lesson.language})`,
        triggerPattern: lesson.topic,
        steps: [lesson.topic],
        verified: true,
        tags: ["dreaming", lesson.language],
        provenanceParents: [lesson.memoryId, lesson.journalId],
      });
    }
    if (dreaming3?.enabled) {
      await dreaming3.admitRecord({
        id: `dream-skill-${lesson.lessonId}`,
        compartmentId: "skills:procedural",
        domain: "skill",
        title: lesson.topic,
        prompt: `Apply verified procedural workflow for ${lesson.topic}`,
        response: lesson.topic,
        tags: ["dreaming", "skill", lesson.language],
        provenanceClass: "owner_direct",
      });
    }
  }
  return false;
}
