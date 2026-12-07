import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openSettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

describe("Settings page — Tactical Officer controls & durable Valve GSI .cfg export", () => {
  it("defaults off in Settings, generates/clears sealed Valve GSI tokens, previews and durably saves .cfg outside dataDir, and shows live combat/lull status", async () => {
    const page = await openSettingsPage({ daemon: true });
    try {
      // Defaults strictly off
      expect(page.input("tacticalOfficer-enabled").checked).toBe(false);
      expect(page.input("tactical-gsi-enabled").checked).toBe(false);
      expect(page.input("tactical-sim-enabled").checked).toBe(false);
      expect(page.buttonById("tactical-gsi-clear").disabled).toBe(true);
      expect(page.buttonById("tactical-gsi-save-cs2").disabled).toBe(true);
      expect(page.isShown("tactical-gsi-token-once")).toBe(false);

      // Refuses enabling Valve GSI without a token
      page.setChecked("tactical-gsi-enabled", true);
      await page.settle();
      expect(page.input("tactical-gsi-enabled").checked).toBe(false);
      expect(page.stamp().failed).toBe(true);

      // Generate Valve GSI token -> shown once in banner, sealed in config, never exposed in SettingsView
      page.click("tactical-gsi-gen");
      await page.settle();
      expect(page.isShown("tactical-gsi-token-once")).toBe(true);
      const token = page.text("tactical-gsi-token-value");
      expect(token.length).toBeGreaterThanOrEqual(32);
      expect(page.buttonById("tactical-gsi-clear").disabled).toBe(false);
      expect(page.buttonById("tactical-gsi-save-cs2").disabled).toBe(false);

      // Dismiss one-time token banner
      page.click("tactical-gsi-token-dismiss");
      await page.settle();
      expect(page.isShown("tactical-gsi-token-once")).toBe(false);

      // Preview CS2 .cfg uses placeholder token (never echoes sealed token)
      page.click("tactical-gsi-preview-cs2");
      await page.settle();
      expect(page.isShown("tactical-gsi-preview")).toBe(true);
      const previewText = page.text("tactical-gsi-preview");
      expect(previewText).toContain("http://127.0.0.1:47826/gsi");
      expect(previewText).toContain("<YOUR_GSI_TOKEN>");
      expect(previewText).not.toContain(token);

      // Refuses saving .cfg inside dataDir()
      page.electron.dialog.save.push({
        canceled: false,
        filePath: join(page.dataDir, "gamestate_integration_astranavi.cfg"),
      });
      page.click("tactical-gsi-save-cs2");
      await page.settle();
      expect(page.stamp().failed).toBe(true);

      // Durably saves .cfg with real sealed token outside dataDir()
      const exportPath = join(page.dataDir, "..", "gamestate_integration_astranavi.cfg");
      page.electron.dialog.save.push({ canceled: false, filePath: exportPath });
      page.click("tactical-gsi-save-cs2");
      await page.settle();
      expect(page.stamp().failed).toBe(false);
      const savedCfg = await readFile(exportPath, "utf8");
      expect(savedCfg).toContain(`"token"     "${token}"`);
      expect(savedCfg).toContain('"uri"         "http://127.0.0.1:47826/gsi"');

      // Enable master Tactical Officer switch + live status updates via daemon
      page.setChecked("tacticalOfficer-enabled", true);
      await page.settle();
      expect(page.input("tacticalOfficer-enabled").checked).toBe(true);
      expect(page.config.value.tacticalOfficer.enabled).toBe(true);
      expect(page.isShown("tacticalOfficer-combat")).toBe(true);

      // Ingest a live combat snapshot through the daemon and verify UI shows combat state
      const ingestRpc = page.daemon?.getRegisteredRpcHandler("tactical.ingestSnapshot");
      expect(ingestRpc).toBeDefined();
      if (!ingestRpc) throw new Error("Expected tactical.ingestSnapshot RPC handler.");
      await ingestRpc(
        {
          game: "rimworld",
          payload: {
            colonyName: "Outpost Alpha",
            colonists: 6,
            averageMoodPct: 30,
            foodDays: 1.5,
            powerNetW: -400,
            raidActive: true,
          },
        },
        { emitEvent: () => undefined, signal: new AbortController().signal },
      );
      await page.until(
        () => page.text("tacticalOfficer-combat").includes("In combat (rimworld"),
        "live combat status pushed to Settings page",
      );

      // Clear Valve GSI token disables Valve GSI cleanly
      page.click("tactical-gsi-clear");
      await page.settle();
      expect(page.config.value.tacticalOfficer.valveGsi.authToken).toBe("");
      expect(page.config.value.tacticalOfficer.valveGsi.enabled).toBe(false);
      expect(page.buttonById("tactical-gsi-clear").disabled).toBe(true);
    } finally {
      await page.close();
    }
  });
});
