import { existsSync, readFileSync } from "node:fs";
import { env as hfEnv } from "@huggingface/transformers";
import type { HTMLElement, HTMLTextAreaElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runMemoryDreaming } from "../src/core/memoryDreamer.ts";
import {
  openSettingsPage,
  submitButton,
  type SettingsPage,
  type SettingsPageOptions,
} from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * "Her memory" in Settings, driven on the real page (`tests/helpers/rendererHarness.ts`): the
 * note manager, the page of notes written out for the user, forgetting past conversations,
 * and the yes that lets the recall model be downloaded. Each test presses the page's own
 * control and checks what the user is shown and what is in the stores afterwards.
 */

let page: SettingsPage | null = null;
const realAllowRemoteModels = hfEnv.allowRemoteModels;

async function open(options?: SettingsPageOptions): Promise<SettingsPage> {
  page = await openSettingsPage(options);
  return page;
}

afterEach(async () => {
  hfEnv.allowRemoteModels = realAllowRemoteModels;
  const closing = page;
  page = null;
  await closing?.close();
});

/** The row of the note list that shows this text. */
function noteRow(settings: SettingsPage, text: string): HTMLElement {
  const rows = settings
    .queryAll<HTMLElement>("#memory-list > li")
    .filter((row) => (row.textContent ?? "").includes(text));
  if (rows.length !== 1) throw new Error(`${rows.length} rows of the note list show "${text}".`);
  return rows[0] as HTMLElement;
}

/** The row of the set-aside list that shows this text. */
function setAsideRow(settings: SettingsPage, text: string): HTMLElement {
  const rows = settings
    .queryAll<HTMLElement>("#memory-set-aside > li")
    .filter((row) => (row.textContent ?? "").includes(text));
  if (rows.length !== 1) throw new Error(`${rows.length} set-aside rows show "${text}".`);
  return rows[0] as HTMLElement;
}

function shownNotes(settings: SettingsPage): string[] {
  return settings
    .queryAll<HTMLElement>("#memory-list > li > div:not(.mcp-head)")
    .map((body) => settings.text(body));
}

async function addNote(settings: SettingsPage, text: string, kind = "fact"): Promise<void> {
  settings.choose("memory-add-kind", kind);
  settings.fill("memory-add-text", text);
  settings.click(submitButton(settings.byId("memory-add-form")));
  await settings.settle();
}

/** What the page draws when the window comes back to the front: it loads everything again. */
async function comeBackToTheWindow(settings: SettingsPage): Promise<void> {
  settings.window.dispatchEvent(new settings.window.Event("focus"));
  await settings.settle();
}

describe("Settings: her notes, from the page", () => {
  it("adds a note from the form, pins it, says why it is kept, corrects it and forgets it", async () => {
    const settings = await open();
    const memory = settings.memory;
    if (!memory) throw new Error("expected the notes store");
    expect(settings.text("memory-list")).toContain("Nothing remembered yet.");
    expect(settings.text("notes")).toBe("0 notes so far.");

    settings.setChecked("memory-add-pin", false);
    await addNote(settings, "The boiler is serviced every March", "fact");
    expect(settings.stamp()).toMatchObject({ text: "Memory saved", failed: false });
    expect(shownNotes(settings)).toEqual(["The boiler is serviced every March"]);
    expect(settings.input("memory-add-text").value).toBe("");
    expect(settings.text("notes")).toBe("1 note so far.");
    const saved = memory.all();
    expect(saved.map((note) => [note.kind, note.text, note.source])).toEqual([
      ["fact", "The boiler is serviced every March", "user-edited"],
    ]);
    const id = saved[0]?.id ?? "";

    // Pin: the badge, the count beside the file's path, and the store.
    settings.click(settings.button("Pin", noteRow(settings, "boiler")));
    await settings.settle();
    expect(settings.stamp().text).toBe("Pinned to prompt");
    expect(settings.text(noteRow(settings, "boiler"))).toContain("Pinned");
    expect(settings.text("memory-ownership-path")).toContain("1 pinned");
    expect(memory.get(id)?.pinned).toBe(true);
    settings.click(settings.button("Unpin", noteRow(settings, "boiler")));
    await settings.settle();
    expect(memory.get(id)?.pinned).not.toBe(true);

    // Why: shown on the page only, and hidden again.
    settings.click(settings.button("Why?", noteRow(settings, "boiler")));
    expect(settings.text(noteRow(settings, "boiler"))).toContain(
      "Why she remembers this: Added directly by you in Settings",
    );
    settings.click(settings.button("Hide why", noteRow(settings, "boiler")));
    expect(settings.text(noteRow(settings, "boiler"))).not.toContain("Why she remembers this");

    // Correct: an emptied box is refused on the page; a new text replaces the note.
    settings.click(settings.button("Correct", noteRow(settings, "boiler")));
    const box = settings.query<HTMLTextAreaElement>("#memory-list textarea");
    expect(box.value).toBe("The boiler is serviced every March");
    settings.fill(box, "   ");
    settings.click(settings.button("Save correction", "memory-list"));
    await settings.settle();
    expect(settings.text("memory-status")).toBe("Memory text cannot be empty.");
    expect(settings.calls("settings:memory-update")).toEqual([]);
    settings.fill(box, "The boiler is serviced every April");
    settings.click(settings.button("Save correction", "memory-list"));
    await settings.settle();
    expect(settings.stamp().text).toBe("Memory updated");
    expect(shownNotes(settings)).toEqual(["The boiler is serviced every April"]);
    expect(memory.get(id)?.text).toBe("The boiler is serviced every April");

    // Forget: gone from the page and from the store.
    settings.click(settings.button("Forget", noteRow(settings, "boiler")));
    await settings.settle();
    expect(settings.stamp().text).toBe("Memory forgotten");
    expect(settings.text("memory-list")).toContain("Nothing remembered yet.");
    expect(settings.text("notes")).toBe("0 notes so far.");
    expect(memory.all()).toEqual([]);
  });

  it("refuses an empty note on the page, and shows only the notes the search box and the kind list ask for", async () => {
    const settings = await open();
    settings.click(submitButton(settings.byId("memory-add-form")));
    await settings.settle();
    expect(settings.text("memory-status")).toBe("Type a note before saving.");
    expect(settings.calls("settings:memory-add")).toEqual([]);

    await addNote(settings, "The spare key is under the blue pot", "fact");
    await addNote(settings, "Prefers metric units", "preference");
    settings.setChecked("memory-add-pin", true);
    await addNote(settings, "Renovating the attic this year", "project");
    expect(settings.input("memory-add-pin").checked).toBe(false);
    expect(shownNotes(settings)).toHaveLength(3);

    settings.fill("memory-search", "blue pot");
    expect(shownNotes(settings)).toEqual(["The spare key is under the blue pot"]);
    settings.fill("memory-search", "");
    settings.choose("memory-filter-kind", "preference");
    expect(shownNotes(settings)).toEqual(["Prefers metric units"]);
    settings.choose("memory-filter-kind", "pinned");
    expect(shownNotes(settings)).toEqual(["Renovating the attic this year"]);
    settings.choose("memory-filter-kind", "skill");
    expect(settings.text("memory-list")).toBe("No memories match this filter.");
    settings.choose("memory-filter-kind", "all");
    expect(shownNotes(settings)).toHaveLength(3);
  });

  it("settles two notes that disagree from the buttons on the note", async () => {
    const settings = await open();
    const memory = settings.memory;
    if (!memory) throw new Error("expected the notes store");
    await addNote(settings, "Allergic to penicillin");
    await addNote(settings, "Not allergic to penicillin");
    await addNote(settings, "The cat is called Miso");
    await addNote(settings, "The cat is called Mochi");
    const idOf = (text: string): string => memory.all().find((n) => n.text === text)?.id ?? "";
    await memory.flagForReview(
      [idOf("Allergic to penicillin"), idOf("Not allergic to penicillin")],
      "opposite_polarity",
    );
    await memory.flagForReview(
      [idOf("The cat is called Miso"), idOf("The cat is called Mochi")],
      "slot_disagreement",
    );
    await comeBackToTheWindow(settings);

    settings.choose("memory-filter-kind", "review");
    expect(shownNotes(settings)).toHaveLength(4);
    expect(settings.text(noteRow(settings, "Not allergic"))).toContain("Needs your review");

    // A choice that could not be saved is said, and the button can be pressed again.
    settings.failNext("settings:memory-resolve-review", "The notes file is locked.");
    const keep = settings.button("Keep this one", noteRow(settings, "Not allergic"));
    settings.click(keep);
    await settings.settle();
    expect(settings.text("memory-status")).toBe("The notes file is locked.");
    expect(keep.disabled).toBe(false);
    expect(shownNotes(settings)).toHaveLength(4);

    // Keep this one: the note it disagrees with is set aside, and neither is asked about again.
    settings.click(settings.button("Keep this one", noteRow(settings, "Not allergic")));
    await settings.settle();
    expect(settings.stamp().text).toBe("Kept this note");
    expect(shownNotes(settings).sort()).toEqual([
      "The cat is called Miso",
      "The cat is called Mochi",
    ]);
    expect(memory.all().map((note) => note.text)).not.toContain("Allergic to penicillin");
    expect(memory.get(idOf("Not allergic to penicillin"))?.reviewNeeded).toBeUndefined();

    // Keep both: both stay, and the mark goes.
    settings.click(settings.button("Keep both", noteRow(settings, "Miso")));
    await settings.settle();
    expect(settings.stamp().text).toBe("Kept both notes");
    expect(settings.text("memory-list")).toBe("No memories match this filter.");
    settings.choose("memory-filter-kind", "all");
    expect(shownNotes(settings)).toEqual(
      expect.arrayContaining(["The cat is called Miso", "The cat is called Mochi"]),
    );
    expect(memory.get(idOf("The cat is called Miso"))?.reviewNeeded).toBeUndefined();
  });

  it("lists a note dreaming set aside, with how long it is kept, and brings it back with Restore", async () => {
    const settings = await open();
    const memory = settings.memory;
    if (!memory) throw new Error("expected the notes store");
    const older = await memory.save({
      kind: "fact",
      text: "Owner's editor is Kate",
      source: "explicit",
      subject: "owner",
      field: "editor",
      value: "Kate",
      validFrom: "2026-09-01T00:00:00.000Z",
    });
    const newer = await memory.save({
      kind: "fact",
      text: "The owner edits code in Kate",
      source: "explicit",
      subject: "owner",
      field: "editor",
      value: "Kate",
      validFrom: "2026-10-01T00:00:00.000Z",
    });
    const before = structuredClone(memory.get(older.memory.id));
    // A real dreaming pass: the same (subject, field, value) twice merges the older away.
    const report = await runMemoryDreaming({
      memory,
      window: {
        enabled: true,
        localOnly: true,
        userAway: true,
        gameActive: false,
        onAcPower: true,
        idleMinutes: 30,
      },
    });
    expect(report.mergedGroups.map((g) => g.invalidatedDuplicateIds)).toEqual([[older.memory.id]]);
    await comeBackToTheWindow(settings);

    // Set aside: not among her notes, but listed with how long it is kept and a Restore button.
    expect(shownNotes(settings)).toEqual(["The owner edits code in Kate"]);
    const setAsideNote = memory.get(older.memory.id);
    if (!setAsideNote) throw new Error("the set-aside note is gone");
    const keptUntil = memory.setAsideUntil(setAsideNote)?.slice(0, 10) ?? "";
    expect(keptUntil).not.toBe("");
    const row = setAsideRow(settings, "Owner's editor is Kate");
    expect(settings.text(row)).toContain(`Set aside by dreaming — kept until ${keptUntil}`);

    // A restore that could not be saved is said, and the button can be pressed again.
    settings.failNext("settings:memory-restore-set-aside", "The notes file is locked.");
    const restore = settings.button("Restore", row);
    settings.click(restore);
    await settings.settle();
    expect(settings.text("memory-status")).toBe("The notes file is locked.");
    expect(restore.disabled).toBe(false);

    settings.click(settings.button("Restore", setAsideRow(settings, "Owner's editor is Kate")));
    await settings.settle();
    expect(settings.stamp().text).toBe("Note restored");
    expect(shownNotes(settings).sort()).toEqual([
      "Owner's editor is Kate",
      "The owner edits code in Kate",
    ]);
    expect(settings.queryAll("#memory-set-aside > li")).toHaveLength(0);
    expect(settings.isShown("memory-set-aside-block")).toBe(false);
    // Back exactly as it was, with both now standing.
    expect(memory.get(older.memory.id)).toEqual({ ...before, reviewDismissed: [newer.memory.id] });
  });

  it("still shows her notes when forgetting expired set-aside notes cannot be written", async () => {
    const settings = await open();
    const memory = settings.memory;
    if (!memory) throw new Error("expected the notes store");
    await addNote(settings, "The spare key is in the blue tin");
    const purge = vi
      .spyOn(memory, "purgeExpiredSetAside")
      .mockRejectedValue(new Error("The notes file is locked."));
    try {
      await comeBackToTheWindow(settings);
      expect(purge).toHaveBeenCalled();
      expect(shownNotes(settings)).toEqual(["The spare key is in the blue tin"]);
      expect(settings.text("memory-status")).toBe("");
    } finally {
      purge.mockRestore();
    }
  });

  it("says what went wrong when a note cannot be forgotten or pinned, and leaves the button usable", async () => {
    const settings = await open();
    const memory = settings.memory;
    if (!memory) throw new Error("expected the notes store");
    await addNote(settings, "The router password is on the fridge");

    for (const [label, channel] of [
      ["Forget", "settings:memory-forget"],
      ["Pin", "settings:memory-pin"],
    ] as const) {
      settings.failNext(channel, "The notes file is locked.");
      const button = settings.button(label, noteRow(settings, "router"));
      settings.click(button);
      await settings.settle();
      expect(settings.text("memory-status"), label).toBe("The notes file is locked.");
      expect(memory.all(), label).toHaveLength(1);
      // The same button, still on the page, can be pressed again.
      expect(button.disabled, `${label} after a failure`).toBe(false);
    }

    // A note already gone (forgotten from the tray's page, say): told, not left greyed out.
    const stale = settings.button("Forget", noteRow(settings, "router"));
    await memory.forget(memory.all()[0]?.id ?? "");
    settings.click(stale);
    await settings.settle();
    expect(settings.text("memory-status")).toMatch(/^No memory found with ID/);
    expect(settings.stamp()).toMatchObject({ text: "Could not forget note", failed: true });
    expect(stale.disabled).toBe(false);
  });

  it("writes her notes out as a Markdown page from Export Markdown and opens it", async () => {
    const settings = await open();
    await addNote(settings, "The allotment gate code is 2580");
    settings.click(settings.button("Export Markdown", "sec-memory"));
    await settings.until(() => settings.electron.shell.opened.length > 0, "the page to be opened");

    expect(settings.calls("settings:open").map((call) => call.args)).toEqual([["learned"]]);
    const [file] = settings.electron.shell.opened;
    // A page for the user to read is written to her exports folder, never the data folder.
    const { exportsDir } = await import("../src/core/paths.ts");
    expect(file?.startsWith(exportsDir())).toBe(true);
    expect(file?.startsWith(settings.dataDir)).toBe(false);
    expect(file).toMatch(/\.md$/);
    expect(readFileSync(file ?? "", "utf8")).toContain("The allotment gate code is 2580");
  });
});

describe("Settings: past conversations and the recall model, on a running daemon", () => {
  it("forgets past conversations only when the question is answered Forget them", async () => {
    const settings = await open({ daemon: true });
    const archive = settings.daemon?.getArchive();
    if (!archive) throw new Error("expected the conversation archive");
    expect(settings.buttonById("forget").disabled).toBe(true);
    await archive.add({
      at: "2026-01-05T10:00:00.000Z",
      said: "hi",
      reply: "hello",
      outside: false,
    });
    await archive.add({
      at: "2026-01-05T10:01:00.000Z",
      said: "bye",
      reply: "later",
      outside: false,
    });
    await comeBackToTheWindow(settings);
    expect(settings.text("exchanges")).toBe("2 exchanges kept, on this computer only.");

    // A call that fails is said, not dropped.
    settings.failNext("settings:forget-conversations", "The archive is locked.");
    settings.click("forget");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "The archive is locked.", failed: true });
    expect(archive.count).toBe(2);

    // The question, left unanswered (closed), forgets nothing.
    settings.click("forget");
    await settings.settle();
    expect(settings.electron.dialog.calls.at(-1)).toMatchObject({
      kind: "message",
      options: { message: "Forget all 2 past exchanges?", buttons: ["Forget them", "Cancel"] },
    });
    expect(archive.count).toBe(2);
    expect(settings.text("exchanges")).toBe("2 exchanges kept, on this computer only.");

    settings.electron.dialog.message.push({ response: 0 });
    settings.click("forget");
    await settings.settle();
    expect(archive.count).toBe(0);
    expect(settings.text("exchanges")).toBe("0 exchanges kept, on this computer only.");
    expect(settings.buttonById("forget").disabled).toBe(true);
  });

  it("stops keeping conversations from the switch", async () => {
    const settings = await open({ daemon: true });
    expect(settings.input("keepConversations").checked).toBe(true);
    settings.setChecked("keepConversations", false);
    await settings.settle();
    expect(settings.stamp().text).toBe("Saved");
    expect(settings.config.value.keepConversations).toBe(false);
    expect((await settings.savedConfig())["keepConversations"]).toBe(false);
  });

  it("fetches nothing for the recall model until its button is pressed, then asks for it", async () => {
    // As in a real install, the model library may fetch (tests/setup.ts forbids it), so a
    // fetch started without the user's yes would show among the refused requests.
    hfEnv.allowRemoteModels = true;
    const settings = await open({ daemon: true });
    const memory = settings.memory;
    if (!memory) throw new Error("expected the notes store");
    await memory.save({ kind: "fact", text: "The garage door keypad code is 4417." });
    await comeBackToTheWindow(settings);

    const fromHub = (): string[] =>
      settings.refusedRequests.filter((url) => /huggingface\.co|hf\.co/.test(url));
    expect(settings.text("recall-model-status")).toBe(
      "Not downloaded · notes are found by their words only. Nothing is fetched until you allow it.",
    );
    expect(settings.isShown("recall-model-download")).toBe(true);
    expect(settings.config.value.helperModels.recall).toBe(false);
    expect(fromHub()).toEqual([]);

    settings.click("recall-model-download");
    await settings.settle();
    expect(settings.stamp().text).toBe("Downloading the recall model");
    expect(settings.config.value.helperModels.recall).toBe(true);
    expect((await settings.savedConfig())["helperModels"]).toMatchObject({ recall: true });
    await settings.until(() => fromHub().length > 0, "the download to be asked for", 20_000);
    expect(fromHub()[0]).toContain("Xenova/multilingual-e5-small");

    // The harness refused it (nothing leaves this computer in a test); the page says so and
    // offers the button again.
    await settings.until(
      async () => {
        await comeBackToTheWindow(settings);
        return settings.text("recall-model-status").startsWith("Could not load it (");
      },
      "the failed download to be said",
      20_000,
    );
    expect(settings.isShown("recall-model-download")).toBe(true);
    expect(existsSync(settings.dataDir)).toBe(true);
  }, 60_000);
});
