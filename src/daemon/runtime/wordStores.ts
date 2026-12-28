import { join } from "node:path";
import { deckLogWords } from "../../core/deckLog.ts";
import { olderCopies, type KeptReadable, type WordStores } from "../../core/erasurePlaces.ts";
import { forgetTextsCheckedForRefs } from "../../core/exclusionPolicy/refExtraction.ts";
import { deckLogFile } from "../../core/paths.ts";
import { reportsHolding } from "../../core/research.ts";
import { talkWordForWord } from "../../core/talkWordForWord.ts";
import { missionsPassedOn, talkPassedOn } from "../../core/sync/wordsPassedOn.ts";
import { rowsOfWords } from "../../core/wordsInRows.ts";
import { allWords, type WordsKept } from "../../core/wordsKept.ts";
import type { DaemonRuntimeHost } from "./types.ts";

function together(...stores: readonly (WordsKept | null | undefined)[]): WordsKept {
  return allWords(...stores.filter((words) => words != null));
}

/** What is there only to be found faster again, or of no use once it is said: it goes whole. */
const atHand = (letGo: () => unknown): WordsKept => ({
  find: () => Promise.resolve([]),
  drop: async () => {
    await letGo();
    return { dropped: 0 };
  },
});

/** With what she wrote at night goes the summary for the morning she made from it. */
function writtenAtNight(self: DaemonRuntimeHost, words: WordsKept): WordsKept {
  return {
    find: (erased) => words.find(erased),
    drop: (erased) => {
      self.memoryDreamer?.clearVolatileState();
      return words.drop(erased);
    },
  };
}

/** The readable files she left in his folder that stay his. */
export function daemonReadableFiles(self: DaemonRuntimeHost): KeptReadable {
  return { reports: (erased) => reportsHolding(join(self.getWorkspaceDir(), "reports"), erased) };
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
      atHand(() => {
        forgetTextsCheckedForRefs();
        self.embedder?.clearQueryCache();
        self.voiceAudio.forgetSpoken();
        self.fastFollowUps?.clear();
      }),
      self.brain?.getEvidenceStancePolicy().words,
      self.semanticCache?.words,
      self.handoffContinuity?.words,
      self.reach?.words,
      self.characterState.words,
      self.initiative?.words,
      self.proactiveTuning?.words,
      self.tacticalOfficer?.words,
      self.guidedCoach?.words,
      self.theseTwo.words,
      self.v5Handlers.roomProtocols.getElicitationController().words,
    ),
    wordForWord: writtenAtNight(
      self,
      talkWordForWord({ store: () => self.store, memory: () => self.memoryStore }),
    ),
    repliesRecord: together(self.traces.words, self.awayTraces.words, self.traceFile.words),
    trainingExamples: self.trainingSink.words,
    jobs: self.agentQueue?.talkWords ?? null,
    queuedWork: together(
      self.agentQueue?.workWords,
      self.agentQueue?.getDurableStore()?.runWords,
    ),
    research: self.research?.words ?? null,
    deckLog: deckLogWords(deckLogFile(self.getWorkspaceDir())),
    failover: self.v5Handlers.homeCluster.getFailoverController().words,
    nightNotes: writtenAtNight(
      self,
      rowsOfWords(() => self.store, { table: "dreaming_journal", key: "id" }),
    ),
    reminders: self.reminders?.words ?? null,
    timers: self.fastVoiceTimers?.words ?? null,
    agenda: self.agenda?.words ?? null,
    routines: self.routines?.words ?? null,
    rituals: self.dailyRituals?.words ?? null,
    stories: together(self.stories?.store.words, self.stories?.offers.words),
    orders: self.orders?.words ?? null,
    missions: self.board?.words ?? null,
    missionInbox: together(self.missionInbox?.words, missionsPassedOn(otherDevices)),
    otherDevices: together(
      talkPassedOn(otherDevices),
      // Of a note or moment that is gone here, the exchange itself makes a deletion to send.
      atHand(() => otherDevices.bridge()?.pushLocalChanges()),
    ),
    outbox: self.offlineCoordinator?.words ?? null,
    notices: together(self.noticeWatch?.words, self.companionSenses?.words),
    play: self.gameWatch?.words ?? null,
    screen: together(
      self.screenTimeline?.words,
      self.sight?.words,
      self.sharedAttention?.words,
      self.v5Handlers.visionVpi.getEngine().words,
      rowsOfWords(() => self.store, { table: "screen_timeline", key: "id" }),
    ),
    olderCopies: olderCopies(self.dataPath, () => self.encryptedStore),
  };
}
