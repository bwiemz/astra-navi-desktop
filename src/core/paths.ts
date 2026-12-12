import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Resolves the root directory holding unpacked bundled resources (`assets/`, `hands/`,
 * `voice-server/`, `browser-bridge/`). In packaged Electron builds (`asar: true`),
 * `app.getAppPath()` points inside `app.asar`, while `extraResources` live under
 * `process.resourcesPath`.
 */
export function resolveBundledRoot(
  fallbackRoot: string,
  resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
): string {
  if (
    resourcesPath &&
    (existsSync(join(resourcesPath, "hands")) || existsSync(join(resourcesPath, "assets")))
  ) {
    return resourcesPath;
  }
  return fallbackRoot;
}

function firstNonEmptyTrimmedEnv(...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = process.env[key];
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

/**
 * Where the app keeps everything it writes. Kept outside the project folder so the
 * repository never contains user data or the character model.
 * Uses `astra-navi` for new installs while falling back to an existing `ai-chan`
 * folder so prior models, config, and databases keep working seamlessly.
 */
export function dataDir(): string {
  const override = firstNonEmptyTrimmedEnv("ASTRA_NAVI_DATA_DIR", "AI_CHAN_DATA_DIR");
  if (override) return override;
  const xdg = firstNonEmptyTrimmedEnv("XDG_DATA_HOME");
  const base = xdg ?? join(homedir(), ".local", "share");
  const primary = join(base, "astra-navi");
  const legacy = join(base, "ai-chan");
  if (!existsSync(primary) && existsSync(legacy)) return legacy;
  return primary;
}

export function memoryFile(rootDir = dataDir()): string {
  return join(rootDir, "memory.json");
}

export function configFile(rootDir = dataDir()): string {
  return join(rootDir, "config.json");
}

/** The conversation so far, so it can be picked up again after a restart. */
export function historyFile(rootDir = dataDir()): string {
  return join(rootDir, "conversation.json");
}

/** Turns of conversation she has not yet written up into long-term notes. */
export function journalFile(rootDir = dataDir()): string {
  return join(rootDir, "journal.json");
}

/** Every exchange the two of them have had, one per line. */
export function archiveFile(rootDir = dataDir()): string {
  return join(rootDir, "conversations.jsonl");
}

/** The record of every tool call she makes. */
export function actionsFile(rootDir = dataDir()): string {
  return join(rootDir, "actions.jsonl");
}

/** Her records in one local SQLite database. */
export function storeFile(rootDir = dataDir()): string {
  return join(rootDir, "her.db");
}

/** The record of each reply, one to a line, when the user has asked for it to be kept. */
export function tracesFile(rootDir = dataDir()): string {
  return join(rootDir, "traces.jsonl");
}

/** Auto-exported preference pairs from claims/eval corrections, for training the small brain. */
export function trainingPairsFile(rootDir = dataDir()): string {
  return join(rootDir, "training-pairs.jsonl");
}

/** Distilled SFT examples in ChatML+spans format compatible with `train/lora.py`. */
export function distilledSftFile(rootDir = dataDir()): string {
  return join(rootDir, "training-sft.jsonl");
}

/**
 * Where the readable pages and bundles she writes when the user asks for them go: a folder
 * of its own in her folder in the user's Documents. They are readable on purpose, so they
 * are never written under the data folder, where everything is sealed.
 */
export function exportsDir(wsDir = workspaceDir()): string {
  return join(wsDir, "exports");
}

/**
 * Where the skills she follows are kept (the `agentskills.io` layout): `.agents/skills` in
 * her folder in the user's Documents, the user's own and those he imported from another
 * assistant alike. They are readable on purpose (her skill loader reads them from disk), so
 * they are never kept under the data folder, where everything is sealed.
 */
export function skillsDir(wsDir = workspaceDir()): string {
  return join(wsDir, ".agents", "skills");
}

/**
 * The folders her own tools ask about before touching: her data folder; the exports
 * written for the user (what she has learned, support bundles), which she has no need to
 * read back and which must not find their way into a reply sent off this machine; and the
 * skills she follows, in her folder and in the home folder, so that she cannot rewrite the
 * instructions she follows without asking.
 */
export function herPrivateDirs(
  rootDir = dataDir(),
  wsDir = workspaceDir(),
  home = homedir(),
): string[] {
  return [rootDir, exportsDir(wsDir), skillsDir(wsDir), join(home, ".agents", "skills")];
}

/** A readable copy of that record, written when the user asks to see it. */
export function actionsPageFile(dir = exportsDir()): string {
  return join(dir, "what-she-has-done.md");
}

/** When each kind of task was asked for, from which habits are noticed. */
export function routinesFile(rootDir = dataDir()): string {
  return join(rootDir, "routines.json");
}

/** A readable list of everything she has learned, written when the user asks to see it. */
export function learnedFile(dir = exportsDir()): string {
  return join(dir, "what-she-has-learned.md");
}

/** Her check of her own systems as a readable page, written when the user asks to see it. */
export function selfCheckPageFile(dir = exportsDir()): string {
  return join(dir, "self-check.md");
}

/** The reports on her replies that the user saves ("Report AI Output"). */
export function aiReportsDir(dir = exportsDir()): string {
  return join(dir, "ai-reports");
}

/** The redacted support bundles the user exports. */
export function supportBundlesDir(dir = exportsDir()): string {
  return join(dir, "support-bundles");
}

/** Replay bundles the user puts there to inspect in Mission Control. */
export function replaysDir(dir = exportsDir()): string {
  return join(dir, "replays");
}

/** Her station for other devices: its certificate and the list of paired devices. */
export function stationDir(rootDir = dataDir()): string {
  return join(rootDir, "station");
}

/** Her keys for the user's other machines, and what she knows of each one's identity. */
export function fleetDir(rootDir = dataDir()): string {
  return join(rootDir, "fleet");
}

/** How many searches she has sent this month to the user's own search engine. */
export function searchCountFile(rootDir = dataDir()): string {
  return join(rootDir, "search-count.json");
}

export function remindersFile(rootDir = dataDir()): string {
  return join(rootDir, "reminders.json");
}

/** Her own agenda entries: what the user asked her to put down. */
export function agendaFile(rootDir = dataDir()): string {
  return join(rootDir, "agenda.json");
}

/** Her standing orders: the checks she runs again and again until something happens. */
export function ordersFile(rootDir = dataDir()): string {
  return join(rootDir, "standing-orders.json");
}

/** Which games were played and when, as far as she saw. */
export function playLogFile(rootDir = dataDir()): string {
  return join(rootDir, "play-log.json");
}

/** The Deck Log lives in her own folder, where the user can read it. */
/** Missions of several steps that outlast a conversation and a restart. */
export function missionsFile(rootDir = dataDir()): string {
  return join(rootDir, "missions.json");
}

/** Unified Mission Inbox state shared across desktop, CLI, voice, and Pocket Astra. */
export function missionInboxFile(rootDir = dataDir()): string {
  return join(rootDir, "mission-inbox.json");
}

/** Active local fast-voice timers persisted durably across restarts. */
export function voiceTimersFile(rootDir = dataDir()): string {
  return join(rootDir, "voice-timers.json");
}

/** The builds she promised to watch, kept across restarts. */
export function commitmentsFile(rootDir = dataDir()): string {
  return join(rootDir, "commitments.json");
}

export function deckLogFile(wsDir = workspaceDir()): string {
  return join(wsDir, "deck-log.md");
}

/** Downloaded AI models (language, speech). Large; safe to delete, they download again. */
export function modelsDir(rootDir?: string): string {
  const effectiveRoot = rootDir?.trim() || dataDir();
  return (
    firstNonEmptyTrimmedEnv("ASTRA_NAVI_MODELS_DIR", "AI_CHAN_MODELS_DIR") ??
    join(effectiveRoot, "models")
  );
}

/** The Python environment of the full voice, made by `npm run setup -- voice`. */
export function voiceEnvPython(
  platform: NodeJS.Platform = process.platform,
  rootDir = dataDir(),
): string {
  const effectiveRoot = rootDir.trim() || dataDir();
  return (
    firstNonEmptyTrimmedEnv("ASTRA_NAVI_VOICE_PYTHON", "AI_CHAN_VOICE_PYTHON") ??
    (platform === "win32"
      ? join(effectiveRoot, "voice-env", "Scripts", "python.exe")
      : join(effectiveRoot, "voice-env", "bin", "python"))
  );
}

/** This install's random secret for the character-model bundle. */
export function modelKeyFile(rootDir = dataDir()): string {
  return join(rootDir, "model.key");
}

export function modelBundleFile(rootDir = dataDir()): string {
  const primary = join(rootDir, "model.astranavi");
  const legacy = join(rootDir, "model.aichan");
  if (!existsSync(primary) && existsSync(legacy)) return legacy;
  return primary;
}

/** Default folder for documents and other files the assistant creates. */
export function workspaceDir(): string {
  const override = firstNonEmptyTrimmedEnv(
    "ASTRA_NAVI_WORKSPACE",
    "AI_CHAN_WORKSPACE",
    "ASTRA_NAVI_WORKSPACE_DIR",
    "AI_CHAN_WORKSPACE_DIR",
  );
  if (override) return override;
  const primary = join(homedir(), "Documents", "Astra-Navi");
  const legacy = join(homedir(), "Documents", "AI-chan");
  if (!existsSync(primary) && existsSync(legacy)) return legacy;
  return primary;
}
