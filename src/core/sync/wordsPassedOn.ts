import type { PeerStateSyncEngine, SyncRecord } from "../peerSync.ts";
import type { HerStore } from "../store.ts";
import {
  allWords,
  listOfWords,
  type Erased,
  type KeptWords,
  type WordsKept,
} from "../wordsKept.ts";
import type { MemorySyncBridge } from "./memorySyncBridge.ts";
import { readSyncMeta, writeSyncMeta } from "./memorySyncBridge/storage.ts";
import {
  isRecord,
  OFFLINE_TURNS_META_KEY,
  REPLICATED_COMPANION_STATE_META_KEY,
  REPLICATED_MISSION_INBOX_META_KEY,
  REPLICATED_OPEN_LOOPS_META_KEY,
} from "./memorySyncBridge/validation.ts";

/**
 * The words his other devices passed on, in the `sync_meta` table of her.db: what he and his phone
 * said while this PC was away, and where his other computers stand. They are there whether or not
 * the sync runs just now; while it does, its copies in memory follow.
 */

type Entry = Record<string, unknown>;

/** The fields with words of each list, beside the app's own values. */
const TALK = {
  [OFFLINE_TURNS_META_KEY]: ["said", "reply", "deviceName"],
  [REPLICATED_COMPANION_STATE_META_KEY]: ["recentTopic"],
  [REPLICATED_OPEN_LOOPS_META_KEY]: ["topic"],
} as const;
const MISSIONS = {
  [REPLICATED_MISSION_INBOX_META_KEY]: ["title", "summary", "progress"],
} as const;

/** The same, of what is on its way to or from another computer. */
const FIELDS_ON_THE_WAY: Readonly<Record<string, readonly string[]>> = {
  companion_state: TALK[REPLICATED_COMPANION_STATE_META_KEY],
  open_loop: TALK[REPLICATED_OPEN_LOOPS_META_KEY],
  mission_inbox: MISSIONS[REPLICATED_MISSION_INBOX_META_KEY],
};

const wordsAt = (entry: unknown, fields: readonly string[]): KeptWords =>
  isRecord(entry)
    ? fields.map((field) => (typeof entry[field] === "string" ? entry[field] : null))
    : [];

function savedList(
  store: () => HerStore | null,
  bridge: () => MemorySyncBridge | null,
  name: string,
  fields: readonly string[],
): WordsKept {
  const envOf = (db: HerStore) => {
    const encryptedStore = db.getEncryptedStore();
    return { store: db, ...(encryptedStore ? { encryptedStore } : {}) };
  };
  const read = (): Entry[] => {
    const db = store();
    if (!db?.isOpen || !db.hasTable("sync_meta")) return [];
    try {
      const saved: unknown = JSON.parse(readSyncMeta(envOf(db), name) ?? "[]");
      return Array.isArray(saved) ? saved.filter(isRecord) : [];
    } catch (error) {
      if (error instanceof SyntaxError) return []; // as the sync itself reads it
      throw error;
    }
  };
  let entries: Entry[] = [];
  const list = listOfWords<Entry>({
    all: () => (entries = read()),
    words: (entry) => wordsAt(entry, fields),
    at: (entry) => {
      const at = entry["at"] ?? entry["updatedAt"];
      return typeof at === "string" ? at : null;
    },
    remove: (gone) => {
      const db = store();
      if (!db) return;
      writeSyncMeta(envOf(db), name, JSON.stringify(entries.filter((entry) => !gone.has(entry))));
      bridge()?.readContinuityReplicasAgain();
    },
  });
  // None of it is part of a message he gave her here, however alike the words are.
  const elsewhere = ({ since }: Erased): boolean => since !== undefined;
  return {
    find: async (erased) => (elsewhere(erased) ? [] : list.find(erased)),
    drop: async (erased) => (elsewhere(erased) ? { dropped: 0 } : list.drop(erased)),
  };
}

/** The records in memory that are sent, or came, with the next exchange. */
function onTheWay(
  engine: () => PeerStateSyncEngine | null,
  namespaces: readonly string[],
): WordsKept {
  return listOfWords<SyncRecord>({
    all: () =>
      engine()
        ?.allRecords(false)
        .filter((it) => namespaces.includes(it.namespace)) ?? [],
    words: ({ namespace, value }) => wordsAt(value, FIELDS_ON_THE_WAY[namespace] ?? []),
    at: ({ updatedAtMs }) => updatedAtMs,
    remove: (gone) => engine()?.letGoOf(gone),
  });
}

interface Devices {
  readonly store: () => HerStore | null;
  readonly bridge: () => MemorySyncBridge | null;
  readonly engine: () => PeerStateSyncEngine | null;
}

/** What talking with her on his other devices left here. */
export const talkPassedOn = ({ store, bridge, engine }: Devices): WordsKept =>
  allWords(
    ...Object.entries(TALK).map(([name, fields]) => savedList(store, bridge, name, fields)),
    onTheWay(engine, ["companion_state", "open_loop"]),
  );

/** The missions of his other computers, as they are shown here. */
export const missionsPassedOn = ({ store, bridge, engine }: Devices): WordsKept =>
  allWords(
    ...Object.entries(MISSIONS).map(([name, fields]) => savedList(store, bridge, name, fields)),
    onTheWay(engine, ["mission_inbox"]),
  );
