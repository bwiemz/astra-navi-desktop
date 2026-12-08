import { ipcMain } from "electron";
import { z } from "zod";
import {
  DREAMING_JOURNAL_KINDS,
  type DreamingJournal,
  type DreamingJournalKind,
} from "../../core/dreamingJournal.ts";
import type { MemoryStore } from "../../core/memory.ts";
import type { MemoryDreamer } from "../../core/memoryDreamer.ts";
import type { OpenLoopTracker } from "../../core/openLoops.ts";
import type { Recall } from "../../core/recall.ts";
import type { DreamingJournalEntryView, SettingsView } from "../../shared/settings.ts";

/**
 * Dreaming 2.0 Journal IPC handlers (`SA-4`).
 *
 * Strictly guarded by `assertSettingsWindow` AND `assertDataUnlocked` so untrusted
 * renderers or locked vaults can never inspect, forget, or restore Dreaming Journal entries.
 */

export const DREAMING_JOURNAL_IPC_CHANNELS = {
  list: "settings:dreaming-journal-list",
  forget: "settings:dreaming-journal-forget",
  restore: "settings:dreaming-journal-restore",
} as const;

export const DREAMING_JOURNAL_RPC_METHODS = {
  list: "dreaming.journal.list",
  forget: "dreaming.journal.forget",
  restore: "dreaming.journal.restore",
} as const;

const ListJournalSchema = z
  .object({
    limit: z.number().int().min(1).max(200).optional(),
    kind: z.enum(DREAMING_JOURNAL_KINDS).optional(),
  })
  .optional();

const EntryActionSchema = z.object({
  entryId: z.string().trim().min(1).max(80),
});

export interface DreamingIpcDeps {
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  assertDataUnlocked: (actionLabel: string) => void;
  settingsView: () => SettingsView;
  memoryDreamer?: () => MemoryDreamer | null;
  dreamingJournal?: () => DreamingJournal | null;
  memoryStore: () => MemoryStore | null;
  openLoops?: () => OpenLoopTracker | null;
  recall?: () => Recall | null;
  onMemoryChanged?: () => void;
  attachedClient?: () => {
    call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  } | null;
}

function resolveJournal(deps: DreamingIpcDeps): DreamingJournal | null {
  return deps.dreamingJournal?.() ?? deps.memoryDreamer?.()?.getJournal() ?? null;
}

function toJournalView(
  entry: ReturnType<DreamingJournal["list"]>[number],
  memory: MemoryStore | null,
): DreamingJournalEntryView {
  const exclusion = memory?.getExclusionPolicy();
  const mem = entry.memoryId ? memory?.get(entry.memoryId) : undefined;
  const excluded = mem !== undefined && exclusion?.isMemoryExcluded(mem) === true;
  if (excluded) {
    return {
      ...entry,
      summary: "Excluded memory",
      value: null,
      liveMemoryText: null,
    };
  }
  return {
    ...entry,
    liveMemoryText: mem?.text ?? null,
  };
}

export function registerDreamingIpc(deps: DreamingIpcDeps): void {
  const { assertSettingsWindow, assertDataUnlocked, settingsView } = deps;

  ipcMain.handle(
    DREAMING_JOURNAL_IPC_CHANNELS.list,
    async (event, raw?: unknown): Promise<DreamingJournalEntryView[]> => {
      assertSettingsWindow(event);
      assertDataUnlocked("listing Dreaming Journal entries");
      const parsed = ListJournalSchema.safeParse(raw);
      const limit = parsed.success ? (parsed.data?.limit ?? 100) : 100;
      const kind: DreamingJournalKind | undefined = parsed.success ? parsed.data?.kind : undefined;

      const journal = resolveJournal(deps);
      if (journal) {
        const memory = deps.memoryStore();
        return journal
          .list({ limit, ...(kind ? { kind } : {}) })
          .map((entry) => toJournalView(entry, memory));
      }

      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        return remote.call<DreamingJournalEntryView[]>(DREAMING_JOURNAL_RPC_METHODS.list, {
          limit,
          ...(kind ? { kind } : {}),
        });
      }
      return [];
    },
  );

  ipcMain.handle(
    DREAMING_JOURNAL_IPC_CHANNELS.forget,
    async (
      event,
      raw: unknown,
    ): Promise<
      { ok: true; entry: DreamingJournalEntryView; tombstoned: boolean; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      assertDataUnlocked("forgetting a Dreaming Journal entry");
      const parsed = EntryActionSchema.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: "Invalid Dreaming Journal entry ID." };
      }

      const journal = resolveJournal(deps);
      const memory = deps.memoryStore();
      if (journal && memory) {
        const res = await journal.forgetEntry(parsed.data.entryId, {
          memory,
          recall: deps.recall?.() ?? undefined,
        });
        if (!res.ok || !res.entry) {
          return { ok: false, error: res.error ?? "Could not forget Dreaming Journal entry." };
        }
        deps.onMemoryChanged?.();
        return {
          ok: true,
          entry: toJournalView(res.entry, memory),
          tombstoned: res.tombstoned,
          view: settingsView(),
        };
      }

      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        const res = await remote.call<{
          ok: boolean;
          entry?: DreamingJournalEntryView;
          tombstoned?: boolean;
          error?: string;
        }>(DREAMING_JOURNAL_RPC_METHODS.forget, { entryId: parsed.data.entryId });
        if (!res.ok || !res.entry) {
          return { ok: false, error: res.error ?? "Could not forget Dreaming Journal entry." };
        }
        const sanitizedEntry = memory
          ? toJournalView(res.entry, memory)
          : {
              ...res.entry,
              liveMemoryText: res.entry.liveMemoryText ?? null,
            };
        return {
          ok: true,
          entry: sanitizedEntry,
          tombstoned: res.tombstoned === true,
          view: settingsView(),
        };
      }

      return { ok: false, error: "Dreaming Journal is not initialized." };
    },
  );

  ipcMain.handle(
    DREAMING_JOURNAL_IPC_CHANNELS.restore,
    async (
      event,
      raw: unknown,
    ): Promise<
      { ok: true; entry: DreamingJournalEntryView; view: SettingsView } | { ok: false; error: string }
    > => {
      assertSettingsWindow(event);
      assertDataUnlocked("restoring a Dreaming Journal entry");
      const parsed = EntryActionSchema.safeParse(raw);
      if (!parsed.success) {
        return { ok: false, error: "Invalid Dreaming Journal entry ID." };
      }

      const journal = resolveJournal(deps);
      const memory = deps.memoryStore();
      if (journal && memory) {
        const res = await journal.restoreEntry(parsed.data.entryId, {
          memory,
          openLoops: deps.openLoops?.() ?? null,
          recall: deps.recall?.() ?? undefined,
        });
        if (!res.ok || !res.entry) {
          return { ok: false, error: res.error ?? "Could not restore Dreaming Journal entry." };
        }
        deps.onMemoryChanged?.();
        return {
          ok: true,
          entry: toJournalView(res.entry, memory),
          view: settingsView(),
        };
      }

      const remote = deps.attachedClient?.() ?? null;
      if (remote) {
        const res = await remote.call<{
          ok: boolean;
          entry?: DreamingJournalEntryView;
          error?: string;
        }>(DREAMING_JOURNAL_RPC_METHODS.restore, { entryId: parsed.data.entryId });
        if (!res.ok || !res.entry) {
          return { ok: false, error: res.error ?? "Could not restore Dreaming Journal entry." };
        }
        const sanitizedEntry = memory
          ? toJournalView(res.entry, memory)
          : {
              ...res.entry,
              liveMemoryText: res.entry.liveMemoryText ?? null,
            };
        return {
          ok: true,
          entry: sanitizedEntry,
          view: settingsView(),
        };
      }

      return { ok: false, error: "Dreaming Journal is not initialized." };
    },
  );
}
