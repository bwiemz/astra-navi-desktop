/**
 * Every place where words of his or hers are kept, in one list: what "Erase everything about
 * ..." and "Forget our conversations" empty, what the preview counts and what the receipt
 * reports. A sealed file is given by its name without ".enc" (a pattern, matched whole), a table
 * by its name in her.db, a readable file by its place in her folder. A new one goes on one of the
 * three lists below; tests/wordPlaces.test.ts fails until it does.
 */
interface Kept {
  readonly files?: readonly string[];
  readonly tables?: readonly string[];
  /** Database files of their own. */
  readonly databases?: readonly string[];
  /** Readable files in her folder in his Documents, or a folder of them there. */
  readonly readable?: readonly string[];
}

export interface WordPlace extends Kept {
  /** What it is, as he would say it: "2 in <name>". */
  readonly name: string;
  /** Filled by talking with her, so "Forget our conversations" empties it whole. */
  readonly fromTalk?: boolean;
}

/** Emptied by the erase through a report of its own (`ErasureCascadeReceipt.surfaces`). */
export const REPORTED_PLACES = {
  conversation: {
    name: "the conversation and past exchanges",
    fromTalk: true,
    files: ["conversations?", "forget-later"],
    tables: ["turns", "turn_words"],
  },
  /** What of these is talk word for word goes with the talk (`wordForWord` below). */
  moments: {
    name: "the moments she kept",
    tables: ["episodes", "episode_contexts", "episode_words", "episode_feedback"],
  },
  journal: { name: "the talk her notes are written from", fromTalk: true, files: ["journal"] },
  companionState: {
    name: "her sense of how things stand between you",
    fromTalk: true,
    files: ["companion-state"],
  },
  memory: {
    name: "what she remembers",
    files: ["memory", "memory-os"],
    tables: [
      "memory_facts",
      "memory_edges",
      "memory_words",
      "memory_trigrams",
      "memory_vectors",
      "memory_os_notes",
      "entity_edges",
      "synonymy_edges",
    ],
  },
  projects: {
    name: "what she knows of your projects",
    files: ["project-knowledge-graph", "lessons", "project-lora-adapters"],
  },
  learned: {
    name: "what she learned overnight",
    files: ["dreaming3-compartments", "fast-weight-shadow", "causal-ground"],
  },
  rooms: {
    name: "what she saw in your rooms",
    files: ["spatial-object-memory", "room-digital-twin"],
  },
  interruptions: { name: "the record of when she spoke up", files: ["interruption-log"] },
} as const satisfies Record<string, WordPlace>;

/** Emptied by the erase place by place, each by the store that keeps it (`WordsKept`). */
export const WORD_PLACES = {
  unfinishedMatters: { name: "unfinished matters", fromTalk: true, files: ["open-loops"] },
  heldForLater: { name: "what she held for later", fromTalk: true, files: ["held-for-later"] },
  justNow: {
    name: "what she had in mind and showed just now, here and on your other devices",
    fromTalk: true,
  },
  /** Said to her or by her, in `moments` and `memory`, whose other words stay without it. */
  wordForWord: {
    name: "the lines of your talks beside her notes and moments",
    fromTalk: true,
  },
  repliesRecord: {
    name: "the record of her replies",
    fromTalk: true,
    files: [String.raw`traces(?:-0\d{9})?`],
  },
  trainingExamples: {
    name: "the examples set aside for training",
    fromTalk: true,
    files: [String.raw`training-(?:pairs|sft)(?:-0\d{9})?`],
  },
  failover: {
    name: "the turns kept for your other computers",
    fromTalk: true,
    files: ["cluster-failover"],
  },
  jobs: {
    name: "background jobs (one that waits or runs is stopped)",
    fromTalk: true,
    files: ["durable-execution"],
  },
  /** In the same file as `jobs`: what runs without her. */
  queuedWork: { name: "workflow runs and her workers' jobs (one that waits or runs is stopped)" },
  research: { name: "the research you asked for (one under way is stopped)", fromTalk: true },
  /** What he had her write down as a milestone stays with the notes when the talk goes. */
  deckLog: { name: "the Deck Log", readable: ["deck-log.md"] },
  nightNotes: { name: "her notes on what she did overnight", tables: ["dreaming_journal"] },
  reminders: { name: "reminders", files: ["reminders"] },
  timers: { name: "timers", files: ["voice-timers"] },
  agenda: { name: "the agenda", files: ["agenda"] },
  routines: { name: "routines", files: ["routines"] },
  rituals: { name: "rituals and the scrapbook", files: ["daily-rituals"] },
  stories: { name: "saved stories", files: ["stories"] },
  orders: { name: "standing orders", tables: ["standing_orders"] },
  missions: {
    name: "missions and what their steps printed",
    files: ["missions", String.raw`missions\.json\.bad`, String.raw`mission-artifact\..+`],
  },
  missionInbox: { name: "the mission inbox", files: ["mission-inbox"] },
  otherDevices: {
    name: "what your phone and other computers passed on",
    fromTalk: true,
    tables: ["sync_meta"],
  },
  outbox: { name: "what waits to be sent", files: ["offline-outbox"] },
  notices: { name: "the notifications she read" },
  play: { name: "play sessions", tables: ["play_sessions", "play_open"] },
  screen: {
    name: "what she saw on your screen",
    files: ["visual-episodic-thumbs"],
    tables: ["screen_timeline"],
    databases: [String.raw`visual-episodic\.db`],
  },
  olderCopies: {
    name: "older copies of all this, deleted or written again without it",
    files: [String.raw`pre-migration\..+`],
  },
} as const satisfies Record<string, WordPlace>;

export type WordPlaceId = keyof typeof WORD_PLACES;
export const WORD_PLACE_IDS = Object.keys(WORD_PLACES) as WordPlaceId[];

/**
 * Left alone on purpose, and named to him when one of them mentions what was erased: `why` ends
 * "<name>: ...".
 */
export const KEPT_PLACES = {
  settings: {
    name: "your settings",
    why: "you change these yourself",
    files: ["config", "config-rejected"],
  },
  rules: {
    name: "the rules you gave her",
    why: "she keeps to them until you take them back",
    files: ["exclusions", "proactive-rules", "cloud-profile-card"],
    tables: ["owner_rules"],
  },
  watched: {
    name: "the projects and builds she keeps an eye on",
    why: "end them where they are listed",
    files: ["commitments", "project-watch-ledger"],
  },
  // Emptied, she would no longer know a program that a worker set up from one of his.
  workerCopies: {
    name: "her notes on the copies of your projects that background workers have",
    why: "they keep programs that a worker set up from running; each goes when you merge or discard its copy",
    files: ["worker-copies"],
  },
  skills: {
    name: "the skills and workflows you taught her",
    why: "a step taken out would break them; delete the whole one instead",
    files: [
      "compiled-skills",
      "workflow-[0-9a-f]{16}",
      "skill-provenance",
      "skill-dgm-archive",
      "skill-evolution-ledger",
    ],
    databases: [String.raw`procedural-skills\.db`],
  },
  reports: {
    name: "the research reports she saved for you",
    why: 'they are files of yours in the folder "reports"; delete them there',
    readable: ["reports"],
  },
  devices: {
    name: "your paired devices, plugins and accounts",
    why: "remove them where you added them",
    files: [
      "listener-clients",
      "station-devices",
      "station-account",
      "a2a-(?:peers|fleet)",
      "fleet-[0-9a-f]{16}",
      "matter-fabric(?:-kv)?",
      String.raw`mcp-tools\.lock`,
      String.raw`wasm-plugin-kv\.[0-9a-f]{32}`,
      "wasm-capability-lockfile",
      "household-member-vaults",
      "concierge-sdjwt-vault",
    ],
  },
  connected: {
    name: "what she read from your connected mail, calendars and folders",
    why: "it is still there and would be read again; disconnect them to remove it",
    tables: ["connector_items", "connector_words", "connector_items_set_aside"],
  },
  actions: {
    name: "the record of what she did and what you allowed",
    why: "kept so that you can always check it, and undo it",
    files: [
      String.raw`repairs(?:-0\d{9})?`,
      "durable-htn-missions",
      "mission-lease",
      "hardware-presence-auth",
      "vharness-audit",
      "sel4-edge-supervisor",
      "robotics-safety",
      "whitebox-probes",
    ],
    tables: ["actions", "action_snapshots", "cost_audit"],
  },
  crashes: {
    name: "the crash reports",
    why: "names and paths are taken out before they are kept",
    files: ["crash-health"],
  },
} as const satisfies Record<string, WordPlace & { why: string }>;

export type KeptPlaceId = keyof typeof KEPT_PLACES;
export const KEPT_PLACE_IDS = Object.keys(KEPT_PLACES) as KeptPlaceId[];

/** Holds no words of anyone's, with what it holds instead. */
export const PLACES_WITHOUT_WORDS: readonly (Kept & { readonly holds: string })[] = [
  {
    holds: "keys and certificates",
    files: [
      "config-secrets",
      "(?:content|snapshot|model)-key",
      "(?:workflows|sdft|skill-evolution)-signing-key",
      "community-publisher-keys",
      "(?:a2a|sync)-identity",
      "station-tls",
      "portal-tokens",
    ],
  },
  {
    holds: "version floors, counters and what an update has done so far",
    files: [
      "(?:update|wasm-registry)-floor",
      "updater-state",
      "search-count",
      "a2a-nonces",
      "content-key-upgrade",
      "snapshot-upgrade",
      "sealed-since",
    ],
    tables: ["brought_over", "sqlite_sequence", "episode_thresholds"],
  },
  { holds: "digests of what was erased, never the words", files: ["erasure-receipts"] },
  {
    holds: "numbers a model or a timer left, which no word can be read or looked up in",
    files: ["sdft-epochs", "rwkv-state-snapshots", "usage-health-pacing"],
  },
  {
    holds: "digests, versions and times, so that what was forgotten stays forgotten",
    files: ["forget-in-copies"],
    tables: ["sync_tombstones", "sync_applied", "sync_peer_copies", "dreaming_tombstones"],
  },
];

/** The place a sealed file (its name without ".enc") or a table of her.db is part of. */
export function placeOf<Id extends string>(
  places: Readonly<Record<Id, WordPlace>>,
  kind: keyof Kept,
  name: string,
): Id | null {
  for (const [id, place] of Object.entries<WordPlace>(places)) {
    if (listed(place, kind, name)) return id as Id;
  }
  return null;
}

export function listed(place: Kept, kind: keyof Kept, name: string): boolean {
  return (place[kind] ?? []).some((pattern) => new RegExp(`^(?:${pattern})$`).test(name));
}
