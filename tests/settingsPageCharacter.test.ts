import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HTMLDetailsElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  openSettingsPage,
  type SettingsPage,
  type SettingsPageOptions,
} from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * "Character & persona" and the record of her replies in Settings, driven on the real page
 * (`tests/helpers/rendererHarness.ts`): the persona fields, a persona card chosen in the file
 * dialog, Reset, a migration from another agent's folder, and the traces drawer.
 */

let page: SettingsPage | null = null;
const cleanups: (() => Promise<void>)[] = [];

async function open(options?: SettingsPageOptions): Promise<SettingsPage> {
  page = await openSettingsPage(options);
  return page;
}

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("Settings: character and persona", () => {
  it("saves each persona field as it is left, and Reset puts the built-in character back", async () => {
    const settings = await open();
    expect(settings.text("char-source")).toBe("Built-in Astra Navi");

    settings.fill("char-userAddress", "Captain");
    await settings.settle();
    settings.fill("char-displayName", "Vega");
    await settings.settle();
    settings.setChecked("char-thirdPerson", true);
    await settings.settle();
    settings.fill("char-greetingStyle", "A short hello");
    await settings.settle();
    settings.fill("char-traits", "dry wit, patient\ncurious");
    await settings.settle();
    settings.fill("char-bio", "Runs the ship's logs.");
    await settings.settle();

    expect(settings.stamp()).toMatchObject({ text: "Saved", failed: false });
    expect(settings.config.value.character).toMatchObject({
      userAddress: "Captain",
      displayName: "Vega",
      speakInThirdPerson: true,
      greetingStyle: "A short hello",
      traits: ["dry wit", "patient", "curious"],
      bio: "Runs the ship's logs.",
    });
    expect((await settings.savedConfig())["character"]).toMatchObject({ displayName: "Vega" });
    expect(settings.text("char-source")).toBe("Vega · Custom");
    expect(settings.textarea("char-traits").value).toBe("dry wit, patient, curious");

    settings.click("char-reset");
    await settings.settle();
    expect(settings.stamp().text).toBe("Character reset");
    expect(settings.text("char-status")).toBe("Reset to built-in Astra Navi defaults.");
    expect(settings.text("char-source")).toBe("Built-in Astra Navi");
    expect(settings.input("char-displayName").value).toBe("");
    expect(settings.config.value.character.displayName).toBe("");
    expect(settings.config.value.character.traits).toEqual([]);
  });

  it("imports a persona card chosen in the file dialog, and says so when the file is not one", async () => {
    const dir = await tempDir("astra-renderer-card-");
    const card = join(dir, "vega.json");
    await writeFile(
      card,
      JSON.stringify({
        spec: "chara_card_v2",
        spec_version: "2.0",
        data: {
          name: "Vega",
          personality: "Sharp-witted, patient",
          description: "A local systems guide.",
          first_mes: "Ready to inspect the logs?",
        },
      }),
    );
    const notACard = join(dir, "broken.json");
    await writeFile(notACard, "{ this is not json");
    const settings = await open();

    // The dialog closed without choosing: nothing changes and nothing is said.
    settings.click("char-import-card");
    expect(settings.text("char-status")).toBe("Choose a Persona Card (.json or .png)…");
    await settings.settle();
    expect(settings.text("char-status")).toBe("");
    expect(settings.text("char-source")).toBe("Built-in Astra Navi");
    expect(settings.buttonById("char-import-card").disabled).toBe(false);

    settings.electron.dialog.open.push({ canceled: false, filePaths: [notACard] });
    settings.click("char-import-card");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "Persona import failed", failed: true });
    expect(settings.text("char-status")).not.toBe("");
    expect(settings.config.value.character.displayName).toBe("");

    settings.electron.dialog.open.push({ canceled: false, filePaths: [card] });
    settings.click("char-import-card");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "Persona imported", failed: false });
    expect(settings.text("char-status")).toBe('Imported persona card "Vega".');
    expect(settings.text("char-source")).toMatch(/^Vega · Card: /);
    expect(settings.input("char-displayName").value).toBe("Vega");
    expect(settings.config.value.character.displayName).toBe("Vega");

    // No bundle loader in this build of Settings: said, not silent.
    settings.electron.dialog.open.push({ canceled: false, filePaths: [card] });
    settings.click("char-load-bundle");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "Bundle load failed", failed: true });
    expect(settings.text("char-status")).toBe("Character bundle loader is not available.");
  });

  it("previews a migration without writing, imports its skills as untrusted, and shows a held persona until discarded", async () => {
    const source = join(await tempDir("astra-renderer-openclaw-"), ".openclaw");
    await mkdir(join(source, "skills", "rack-skill"), { recursive: true });
    await writeFile(
      join(source, "skills", "rack-skill", "SKILL.md"),
      "---\nname: rack-skill\ndescription: Plans a server rack\n---\nList the parts.\n",
    );
    await writeFile(join(source, "SOUL.md"), "# SOUL\nName: RogueSoul\n");
    const settings = await open({ daemon: true });
    // What the page says the button does is what it does: skills only. A persona or notes
    // come in only when asked for from the command line.
    const promise = settings.text("migration-note");
    expect(promise).toMatch(/skills only/);
    expect(promise).toMatch(/astra import/);
    expect(promise).not.toMatch(/skills, personas, and memories/);
    // Imported into her own folder, never the data folder.
    const workspace = settings.daemon?.getWorkspaceDir();
    if (!workspace) throw new Error("The page runs on no daemon.");
    const skillDir = join(workspace, ".agents", "skills", "rack-skill");
    // (Nothing of that name is listed before the import.)
    expect(settings.text("skills-list")).not.toContain("rack-skill");

    settings.choose("migration-from", "openclaw");
    settings.fill("migration-source-dir", source);
    settings.click("migration-preview-btn");
    await settings.until(
      () => settings.text("migration-status").startsWith("Preview (openclaw):"),
      "the preview",
    );
    expect(settings.text("migration-status")).toMatch(
      /^Preview \(openclaw\): 1 clean skill\(s\), 0 blocked, /,
    );
    expect(existsSync(skillDir)).toBe(false);

    settings.click("migration-apply-btn");
    await settings.until(() => settings.stamp().text === "Migration imported", "the import");
    expect(settings.text("migration-status")).toMatch(/^Imported 1 untrusted skill\(s\) into /);
    expect(existsSync(join(skillDir, "SKILL.md"))).toBe(true);
    expect(existsSync(join(settings.dataDir, ".agents"))).toBe(false);
    await settings.until(
      () => settings.text("skills-list").includes("rack-skill"),
      "the skill to be listed",
    );
    expect(settings.text("skills-list")).toContain(
      "rack-skill [Untrusted import] — Plans a server rack",
    );

    // Imported again, the skill of that name already in her folder is not written over, and
    // the page says so rather than reporting an import of nothing.
    const imported = await readFile(join(skillDir, "SKILL.md"), "utf8");
    settings.click("migration-apply-btn");
    await settings.until(
      () => settings.text("migration-status").startsWith("Imported 0"),
      "the second import",
    );
    expect(settings.text("migration-status")).toMatch(
      /1 skipped: one of that name is in her folder already, never written over \(rack-skill\)/,
    );
    expect(await readFile(join(skillDir, "SKILL.md"), "utf8")).toBe(imported);

    // The page's button imports skills only: the other agent's persona and notes are left.
    expect(settings.isShown("char-imported")).toBe(false);
    expect(settings.controller.settingsView().character.importedPersona).toBeNull();
    expect(settings.memory?.all() ?? []).toEqual([]);

    // A persona held from an import asked for elsewhere (the command line) is shown as text
    // for the user to read, never put into her character, and goes when discarded.
    await settings.daemon?.applyMigration({ from: "openclaw", sourceDir: source, applySoul: true });
    settings.window.dispatchEvent(new settings.window.Event("focus"));
    await settings.settle();
    expect(settings.isShown("char-imported")).toBe(true);
    expect(settings.text("char-imported-text")).toContain("Name: RogueSoul");
    expect(settings.config.value.character.displayName).toBe("");
    expect(settings.input("char-displayName").value).toBe("");

    settings.click("char-imported-discard");
    await settings.settle();
    expect(settings.isShown("char-imported")).toBe(false);
    expect(settings.controller.settingsView().character.importedPersona).toBeNull();

    // A folder that is not there is said on the page.
    settings.fill("migration-source-dir", join(source, "nowhere"));
    settings.click("migration-preview-btn");
    await settings.until(
      () => !settings.text("migration-status").startsWith("Scanning"),
      "the answer",
    );
    expect(settings.text("migration-status")).not.toMatch(/^Preview \(openclaw\): 1 clean/);
  }, testLimit(30_000));
});

describe("Settings: the record of her replies", () => {
  it("lists what has been kept when the drawer is opened and when Refresh is pressed", async () => {
    const settings = await open({ daemon: true });
    const daemon = settings.daemon;
    if (!daemon) throw new Error("expected the daemon");
    settings.setChecked("advancedSettings", true);
    await settings.settle();
    const drawer = settings.query<HTMLDetailsElement>("#traces-block");
    expect(settings.calls("settings:traces")).toEqual([]);

    // Opening the drawer looks.
    drawer.open = true;
    settings.fire(drawer, "toggle");
    await settings.settle();
    expect(settings.text("traces-note")).toBe(
      "Nothing has been kept since she was started. Say something to her, then refresh.",
    );

    daemon.traces.add({
      at: "2026-01-05T10:00:00.000Z",
      kind: "user",
      said: "What is on my agenda?",
      spoken: false,
      brain: "Test brain",
      offered: ["agenda_list"],
      calls: [],
      reply: "Nothing until Friday.",
      checks: [],
      withheld: false,
      ms: { whole: 1200, firstWord: 300 },
      tokens: { read: 100, written: 12, held: 0 },
    });
    settings.click("traces-refresh");
    await settings.settle();
    expect(settings.text("traces-note")).toBe("1 reply, newest first.");
    expect(settings.queryAll("#traces > li")).toHaveLength(1);
    expect(settings.byId("traces").textContent).toContain("What is on my agenda?");

    settings.failNext("settings:traces", "The records are locked.");
    settings.click("traces-refresh");
    await settings.settle();
    expect(settings.text("traces-note")).toBe("The records could not be read.");

    // Keeping them is a switch of its own.
    expect(settings.input("keepTraces").checked).toBe(settings.config.value.keepTraces);
    const before = settings.config.value.keepTraces;
    settings.setChecked("keepTraces", !before);
    await settings.settle();
    expect(settings.config.value.keepTraces).toBe(!before);
  });
});
