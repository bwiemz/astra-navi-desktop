import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SettingsBridge } from "../src/shared/settings.ts";
import { openSettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

describe("Phase 1 Settings IPC locked-data and unavailable-handle fail-closed guards (#92 P1)", () => {
  it("refuses all Phase 1 mutating IPC handlers when encrypted data is locked and never writes workshop-packs", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-p1-locked-settings-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const workspaceDir = join(root, "workspace");
    const samplePackDir = join(root, "sample-pack");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(samplePackDir, { recursive: true });
    await writeFile(
      join(samplePackDir, "manifest.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "locked-test-pack",
        name: "Locked Test Pack",
        version: "1.0.0",
        kind: "persona",
        author: "Tester",
        license: "MIT",
        dataOnly: true,
        entryFile: "persona.json",
      }),
      "utf8",
    );
    await writeFile(join(samplePackDir, "persona.json"), JSON.stringify({ name: "Locked" }), "utf8");

    const page = await openSettingsPage({
      deps: () => ({
        workspaceDir: () => workspaceDir,
        encryptionLockState: () => ({
          locked: true,
          reason: "passphrase-required",
          message: "Her encrypted data is locked for test.",
          existingCiphertextFiles: ["daily-rituals.enc"],
          dataDir: root,
        }),
      }),
    });
    cleanups.push(() => page.close());

    const bridge = (page.window as unknown as { aichanSettings: SettingsBridge }).aichanSettings;
    expect(bridge).toBeDefined();

    await expect(bridge.configureDailyRituals?.({ morningHelloEnabled: true })).rejects.toThrow(
      /locked/i,
    );
    await expect(bridge.deleteScrapbookEntry?.("entry-1")).rejects.toThrow(/locked/i);
    await expect(bridge.clearScrapbook?.()).rejects.toThrow(/locked/i);
    await expect(bridge.forgetEpisodicToday?.(true)).rejects.toThrow(/locked/i);
    await expect(bridge.forgetEpisodicLastHour?.(true)).rejects.toThrow(/locked/i);
    await expect(
      bridge.installCommunityAnpack?.({ sourceDir: samplePackDir, sourceKind: "community" }),
    ).rejects.toThrow(/locked/i);

    expect(existsSync(join(workspaceDir, ".agents", "workshop-packs"))).toBe(false);
  });

  it("throws explicit unavailable errors instead of silently returning { deleted: 0 } when handles are not ready", async () => {
    const page = await openSettingsPage();
    cleanups.push(() => page.close());

    const bridge = (page.window as unknown as { aichanSettings: SettingsBridge }).aichanSettings;
    expect(bridge).toBeDefined();

    await expect(bridge.deleteScrapbookEntry?.("entry-1")).rejects.toThrow(/unavailable/i);
    await expect(bridge.clearScrapbook?.()).rejects.toThrow(/unavailable/i);
    await expect(bridge.forgetEpisodicToday?.(false)).rejects.toThrow(/unavailable/i);
    await expect(bridge.forgetEpisodicLastHour?.(false)).rejects.toThrow(/unavailable/i);
  });
});
