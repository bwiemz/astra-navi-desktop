/**
 * C1 shared stories: the settings page's calls on his saved stories, to list, correct, turn
 * callbacks on or off, and delete. Each goes in process or to the attached daemon by the route
 * desktop main's window calls take (`mainStoriesCalls`), with the same checks on what crosses.
 */
import { ipcMain } from "electron";
import type { StoryView } from "../../shared/settings.ts";
import { isStoryId, mainStoriesCalls, storyTextOf, type StoriesRouteDeps } from "../storiesIpc.ts";

export type { StoriesAccess } from "../storiesIpc.ts";

export interface StoriesSettingsIpcDeps extends StoriesRouteDeps {
  assertSettingsWindow: (event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent) => void;
  assertDataUnlocked: (actionLabel: string) => void;
}

export function registerStoriesSettingsIpc(deps: StoriesSettingsIpcDeps): void {
  const { assertSettingsWindow, assertDataUnlocked } = deps;
  const stories = mainStoriesCalls(deps);

  ipcMain.handle(
    "settings:stories-list",
    async (event): Promise<{ stories: StoryView[]; readable: boolean }> => {
      assertSettingsWindow(event);
      return stories.list();
    },
  );

  ipcMain.handle(
    "settings:story-edit",
    async (event, id: unknown, his: unknown): Promise<{ ok: boolean }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("editing a story");
      const text = storyTextOf(his);
      if (!isStoryId(id) || !text) return { ok: false };
      return stories.update(id, text);
    },
  );

  ipcMain.handle(
    "settings:story-callbacks",
    async (event, id: unknown, on: unknown): Promise<{ ok: boolean }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("changing a story's callbacks");
      // The shared calls take `off` as given, so only a real boolean crosses (R43).
      if (!isStoryId(id) || typeof on !== "boolean") return { ok: false };
      return stories.callbacks(id, !on);
    },
  );

  ipcMain.handle(
    "settings:story-delete",
    async (event, id: unknown): Promise<{ deleted: boolean }> => {
      assertSettingsWindow(event);
      assertDataUnlocked("deleting a story");
      return isStoryId(id) ? stories.delete(id) : { deleted: false };
    },
  );
}
