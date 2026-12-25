import { olderCopies, type WordStores } from "../../core/erasurePlaces.ts";
import { missionsPassedOn, talkPassedOn } from "../../core/sync/wordsPassedOn.ts";
import { rowsOfWords } from "../../core/wordsInRows.ts";
import { allWords, type WordsKept } from "../../core/wordsKept.ts";
import type { DaemonRuntimeHost } from "./types.ts";

function together(...stores: readonly (WordsKept | null | undefined)[]): WordsKept {
  return allWords(...stores.filter((words) => words != null));
}

/** Her notes of the night, and the summary for the morning she wrote from them. */
function nightNotes(self: DaemonRuntimeHost): WordsKept {
  const rows = rowsOfWords(() => self.store, { table: "dreaming_journal", key: "id" });
  return {
    find: (erased) => rows.find(erased),
    drop: (erased) => {
      self.memoryDreamer?.clearVolatileState();
      return rows.drop(erased);
    },
  };
}

/** The store of each place of `WORD_PLACES`, as they are now. */
export function daemonWordStores(self: DaemonRuntimeHost): WordStores {
  const otherDevices = {
    store: () => self.store,
    bridge: () => self.syncConnectors.getSyncBridge(),
    engine: () => self.syncConnectors.getSyncEngine(),
  };
  return {
    unfinishedMatters: self.openLoops?.words ?? null,
    heldForLater: self.heldForLater?.words ?? null,
    justNow: together(
      self.brain?.getEvidenceStancePolicy().words,
      self.semanticCache?.words,
      self.handoffContinuity?.words,
      self.reach?.words,
      self.characterState.words,
      self.initiative?.words,
      self.proactiveTuning?.words,
      self.tacticalOfficer?.words,
      self.v5Handlers.roomProtocols.getElicitationController().words,
    ),
    repliesRecord: together(self.traces.words, self.awayTraces.words, self.traceFile.words),
    trainingExamples: self.trainingSink.words,
    failover: self.v5Handlers.homeCluster.getFailoverController().words,
    nightNotes: nightNotes(self),
    reminders: self.reminders?.words ?? null,
    timers: self.fastVoiceTimers?.words ?? null,
    agenda: self.agenda?.words ?? null,
    routines: self.routines?.words ?? null,
    rituals: self.dailyRituals?.words ?? null,
    stories: self.stories?.store.words ?? null,
    orders: self.orders?.words ?? null,
    missions: self.board?.words ?? null,
    missionInbox: together(self.missionInbox?.words, missionsPassedOn(otherDevices)),
    otherDevices: talkPassedOn(otherDevices),
    outbox: self.offlineCoordinator?.words ?? null,
    notices: together(self.noticeWatch?.words, self.companionSenses?.words),
    play: self.gameWatch?.words ?? null,
    screen: together(
      self.screenTimeline?.words,
      self.sight?.words,
      rowsOfWords(() => self.store, { table: "screen_timeline", key: "id" }),
    ),
    olderCopies: olderCopies(self.dataPath, () => self.encryptedStore),
  };
}
