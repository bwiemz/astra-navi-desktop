import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { sep } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { supportBundlesDir } from "../src/core/paths.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * CLM-47: the Settings page's senses switches and its support-bundle button, driven the way
 * a person uses them: the real `settings.html` and its real scripts, the real preload, and the
 * real IPC handlers of `createSettingsController` (`tests/helpers/rendererHarness.ts`).
 */

let opened: SettingsPage | null = null;

afterEach(async () => {
  const closing = opened;
  opened = null;
  await closing?.close();
});

describe("CLM-47: senses switches and the support bundle button on the real Settings page", () => {
  it("shows the screen, notification, PC-audio, look and wake-word switches off on a new install, and saves a switch through the bridge", async () => {
    const page = await openSettingsPage({ install: "new" });
    opened = page;
    const { config } = page;

    // A new install: every sense that reads the screen, sound or notifications is off.
    for (const id of [
      "watch",
      "readNotices",
      "hearPc",
      "liveSubtitles",
      "liveSubtitles-includeMicInCalls",
      "webcamPresence",
      "hologramMode",
      "windowPerching",
      "lookWithoutAsking",
      "alwaysListening",
      "workInPrograms",
    ]) {
      expect(page.input(id).checked, `#${id} on a new install`).toBe(false);
    }
    expect(config.value.sight.watch).toBe(false);
    expect(config.value.notices.read).toBe(false);
    expect(config.value.hearing.pcAudio).toBe(false);
    expect(config.value.liveSubtitles.enabled).toBe(false);
    expect(config.value.liveSubtitles.includeMicInCalls).toBe(false);
    expect(config.value.webcamPresence).toBe(false);
    expect(config.value.hologramMode).toBe(false);
    expect(config.value.windowPerching).toBe(false);
    expect(config.value.sight.withoutAsking).toBe(false);
    expect(config.value.voice.alwaysListening).toBe(false);

    // What each switch tells the user about where its data stays.
    const why = (id: string): string =>
      page.byId(id).closest("label")?.querySelector(".why")?.textContent?.replace(/\s+/g, " ") ??
      "";
    expect(why("lookWithoutAsking")).toContain("The picture never leaves this PC.");
    expect(why("hearPc")).toContain("It is never saved.");
    expect(why("readNotices")).toContain("kept in memory only and never saved");
    expect(why("alwaysListening")).toContain("checked for her name on this PC and dropped");
    expect(why("wiz-always-listening")).toContain(
      "It is checked on this computer. Her speech models are downloaded only when you allow them below.",
    );
    page.click("wiz-skip");
    await page.settle();

    // Turning one on goes through the preload and the real save handler into config.json.
    page.setChecked("watch", true);
    await page.settle();
    expect(config.value.sight.watch).toBe(true);
    expect(page.stamp()).toMatchObject({ text: "Saved", failed: false });
    expect(page.input("watch").checked).toBe(true);
    expect((await page.savedConfig())["sight"]).toMatchObject({ watch: true });

    page.setChecked("watch", false);
    await page.settle();
    expect(config.value.sight.watch).toBe(false);
    expect((await page.savedConfig())["sight"]).toMatchObject({ watch: false });
    expect(page.strayErrors).toEqual([]);
  }, testLimit(40_000));

  it("exports a redacted support bundle when the Settings button is pressed, through the bridge and the real IPC handler", async () => {
    const apiKey = "sk-live-clm47-support-0123456789";
    const sshHost = "nas-clm47.homelab.example";
    const note = "The spare key is under the blue flowerpot by the shed.";
    // What the controller reports as recent errors; the support bundle reads it on export.
    const recentErrors = [`OpenAI said 401 for key ${apiKey}`, `ssh keeper@${sshHost} timed out`];
    const page = await openSettingsPage({ deps: () => ({ recentErrors: () => recentErrors }) });
    opened = page;
    const { config, dataDir } = page;
    await config.update({
      providers: {
        ...config.value.providers,
        openai: { enabled: false, baseUrl: "https://api.openai.com/v1", model: "gpt-4.1", apiKey },
      },
      fleet: {
        machines: [
          {
            id: "a1b2c3d4",
            name: "nas-clm47",
            host: sshHost,
            port: 22,
            user: "keeper",
            lookWithoutAsking: false,
          },
        ],
      },
    });
    if (!page.memory) throw new Error("the page has no notes store");
    await page.memory.save({ kind: "fact", text: note, source: "explicit", reason: "test" });

    const button = page.buttonById("export-support-bundle");
    expect(page.text(button)).toBe("Save a report…");
    // What it holds, and what it leaves out, is said before it is pressed.
    expect(page.text("support-bundle-status")).toBe(
      "Holds the hardware, the self-check and the last errors, with keys, addresses and folder names taken out. Your talks and her notes are not collected.",
    );

    page.click(button);
    expect(button.disabled).toBe(true);
    expect(page.text("support-bundle-status")).toBe("Collecting the report.");
    await page.until(
      () => page.text("support-bundle-status").startsWith("Saved"),
      "the bundle to be saved",
      30_000,
    );
    expect(button.disabled).toBe(false);

    // The whole path after the counts: a Windows one has a ":" after its drive, and a folder
    // name with a space in it is still part of it.
    const status = page.text("support-bundle-status");
    const shownPath = /: (.+\.json)$/.exec(status)?.[1] ?? "";
    // Readable on purpose: in her exports folder, not among the data folder's sealed files.
    expect(shownPath.startsWith(`${dataDir}${sep}`)).toBe(false);
    expect(shownPath.startsWith(`${supportBundlesDir()}${sep}`)).toBe(true);
    expect(existsSync(shownPath)).toBe(true);
    const bundle = await readFile(shownPath, "utf8");
    // It carries the redacted errors, not what they named.
    expect(bundle).toContain("401");
    expect(bundle).not.toContain(apiKey);
    expect(bundle).not.toContain(sshHost);
    expect(bundle).not.toContain("blue flowerpot");
    expect(status).toMatch(/^Saved, with [1-9]\d* private bits taken out: /);
  }, testLimit(60_000));
});
