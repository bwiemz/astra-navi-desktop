import { ipcMain } from "electron";
import { SETTINGS_LOCKED_NOTHING_SAVED, type ConfigStore } from "../../core/config.ts";
import type { VocabularyEntry } from "../../core/vocabulary.ts";
import type { VocabularyCandidate } from "../../core/vocabularyGuards.ts";
import { addVocabularyEntry, forgetVocabularyEntry } from "../../core/vocabularyBook.ts";
import { herFullName } from "../../shared/interruptionPhrases.ts";
import type { SettingsView } from "../../shared/settings.ts";

/**
 * The words she knows: add, forget, and hear ("Listen"). Embedded, the desktop's own store takes
 * the change; attached, the daemon's calls do, and the desktop's config is never written here.
 */

export interface VocabularyIpcDeps {
  config: ConfigStore;
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  isDataLocked: () => boolean;
  settingsView: () => SettingsView;
  attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
  sayWord?: (
    shown: string,
    voiceText: string,
    heardAs: readonly string[],
  ) => Promise<string | null>;
}

const NOT_UNDERSTOOD = "That word could not be understood.";

function parseCandidate(raw: unknown): VocabularyCandidate {
  if (typeof raw !== "object" || raw === null) throw new Error(NOT_UNDERSTOOD);
  const { term, heardAs, sayAs } = raw as Record<string, unknown>;
  if (typeof term !== "string") throw new Error(NOT_UNDERSTOOD);
  if (
    !Array.isArray(heardAs) ||
    !heardAs.every((form): form is string => typeof form === "string")
  ) {
    throw new Error(NOT_UNDERSTOOD);
  }
  if (sayAs !== undefined && typeof sayAs !== "string") throw new Error(NOT_UNDERSTOOD);
  return { term, heardAs, ...(sayAs !== undefined ? { sayAs } : {}) };
}

export function registerVocabularyIpc(deps: VocabularyIpcDeps): void {
  const { config, assertSettingsWindow, isDataLocked, settingsView } = deps;

  /** The settings view, with the list as it now stands (the attached copy may not have caught up). */
  const viewWith = (vocabulary: VocabularyEntry[]): SettingsView => ({
    ...settingsView(),
    vocabulary,
  });

  ipcMain.handle("settings:vocabulary-add", async (event, raw: unknown): Promise<SettingsView> => {
    assertSettingsWindow(event);
    if (isDataLocked()) throw new Error(SETTINGS_LOCKED_NOTHING_SAVED);
    const candidate = parseCandidate(raw);
    const remote = deps.attachedClient?.();
    if (remote) {
      const entry = await remote.call<VocabularyEntry>("vocabulary.add", {
        term: candidate.term,
        heardAs: candidate.heardAs,
        ...(candidate.sayAs !== undefined ? { sayAs: candidate.sayAs } : {}),
      });
      const others = config.value.voice.vocabulary.filter((known) => known.id !== entry.id);
      return viewWith([...others, entry]);
    }
    const { character, voice } = config.value;
    // Her name as the voice gates read it ("Astra Navi" when none is set), and as her wake gate
    // is given it.
    await addVocabularyEntry(config, candidate, {
      herName: herFullName(character),
      otherNames: voice.otherNames,
      wakeName: character.displayName,
    });
    return settingsView();
  });

  ipcMain.handle(
    "settings:vocabulary-forget",
    async (event, id: unknown): Promise<SettingsView> => {
      assertSettingsWindow(event);
      if (isDataLocked()) throw new Error(SETTINGS_LOCKED_NOTHING_SAVED);
      if (typeof id !== "string") throw new Error(NOT_UNDERSTOOD);
      const remote = deps.attachedClient?.();
      if (remote) {
        await remote.call("vocabulary.forget", { id });
        return viewWith(config.value.voice.vocabulary.filter((known) => known.id !== id));
      }
      await forgetVocabularyEntry(config, id);
      return settingsView();
    },
  );

  ipcMain.handle("settings:say-word", async (event, id: unknown): Promise<string | null> => {
    assertSettingsWindow(event);
    // Like add and forget: while her data is locked, nothing of it is read or said.
    if (isDataLocked()) throw new Error(SETTINGS_LOCKED_NOTHING_SAVED);
    if (typeof id !== "string") return null;
    const entry = config.value.voice.vocabulary.find((known) => known.id === id);
    if (!entry) return null;
    return (await deps.sayWord?.(entry.term, entry.sayAs ?? entry.term, entry.heardAs)) ?? null;
  });
}
