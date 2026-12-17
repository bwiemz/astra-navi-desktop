import type { HTMLButtonElement } from "happy-dom";
import { describe, expect, it, vi } from "vitest";
import { openSettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

describe("Phase v6.3 Track 1 — Settings Household & Rooms Panel Integration", () => {
  it("enrolls members, runs live speaker confidence test, configures rooms, inspects/wipes partitions, toggles Guest Mode, and gates CC-BY-4.0 diarization", async () => {
    const page = await openSettingsPage();
    try {
      expect(page.electron.unanswered).toEqual([]);
      expect(page.refusedRequests).toEqual([]);

      // 1. Verify initial Household & Rooms badges and AAL0 security notice
      expect(page.byId("hh-campp-badge").textContent).toContain("voice_hint_only (AAL0)");
      expect(page.byId("hh-status-line").textContent).toContain("NEVER unlock Owner Vault");
      expect(page.input("hh-diarization-enabled").checked).toBe(false);
      expect(page.input("hh-diarization-consent").checked).toBe(false);

      // 2. Enable Household Isolation & enroll member "alice"
      page.click("hh-isolation-toggle");
      await page.settle();
      expect(page.input("hh-isolation-toggle").checked).toBe(true);

      page.fill("hh-member-id", "alice");
      page.fill("hh-member-name", "Alice");
      page.choose("hh-member-role", "member");
      page.click("hh-enroll-member-btn");
      await page.settle();

      expect(page.byId("hh-members-list").textContent).toContain("Alice (alice)");
      expect(page.byId("hh-members-list").textContent).toContain("member:alice");

      // 3. Run live CPU speaker confidence test for Alice and for Unknown Visitor
      page.fill("hh-test-room-id", "living_room");
      page.choose("hh-test-probe-target", "alice");
      page.click("hh-test-speaker-btn");
      await page.settle();
      expect(page.byId("hh-confidence-indicator").textContent).toContain("Alice");
      expect(page.byId("hh-confidence-indicator").textContent).toContain("authTier=voice_hint_only");

      page.choose("hh-test-probe-target", "unknown");
      page.click("hh-test-speaker-btn");
      await page.settle();
      expect(page.byId("hh-confidence-indicator").textContent).toContain("guest");

      // 4. Configure Wyoming room satellite & privacy rule
      page.fill("hh-room-id", "living_room");
      page.fill("hh-room-label", "Living Room");
      page.fill("hh-room-satellite-id", "voice-pe-living");
      page.click("hh-save-room-btn");
      await page.settle();
      expect(page.byId("hh-rooms-list").textContent).toContain("Living Room (living_room)");
      expect(page.byId("hh-rooms-list").textContent).toContain("voice-pe-living");

      // 5. Inspect partition metadata & 1-click wipe member:alice partition with SHA-256 receipt
      page.fill("hh-inspect-partition-input", "member:alice");
      page.click("hh-inspect-partition-btn");
      await page.settle();
      expect(page.byId("hh-inspect-output").textContent).toContain("member:alice");
      expect(page.byId("hh-inspect-output").textContent).toContain("HKDF epoch 1");

      const wipeBtn = page.query<HTMLButtonElement>(
        '#hh-members-list button[data-action="wipe"][data-member-id="alice"]',
      );
      page.click(wipeBtn);
      await page.settle();
      expect(page.byId("hh-wipe-receipts-list").textContent).toContain("member:alice wiped");
      expect(page.byId("hh-wipe-receipts-list").textContent).toContain("HKDF shredded");

      // 6. Toggle Instant Guest Mode -> speaker probe MUST fall back to guest!
      page.click("hh-guest-mode-toggle");
      await page.settle();
      expect(page.input("hh-guest-mode-toggle").checked).toBe(true);
      expect(page.byId("hh-mode-badge").textContent).toContain("Instant Guest Mode ACTIVE");

      page.choose("hh-test-probe-target", "alice");
      page.click("hh-test-speaker-btn");
      await page.settle();
      expect(page.byId("hh-confidence-indicator").textContent).toContain("guest");

      page.click("hh-guest-mode-toggle");
      await page.settle();
      expect(page.input("hh-guest-mode-toggle").checked).toBe(false);

      // 7. Opt-in CC-BY-4.0 diarization consent gating
      page.click("hh-diarization-enabled");
      await page.settle();
      // Blocked fail-closed without CC-BY-4.0 consent!
      expect(page.input("hh-diarization-enabled").checked).toBe(false);
      expect(page.byId("hh-diarization-status").textContent).toContain("CC-BY-4.0");

      page.click("hh-diarization-consent");
      await page.settle();
      expect(page.input("hh-diarization-consent").checked).toBe(true);

      page.click("hh-diarization-enabled");
      await page.settle();
      expect(page.input("hh-diarization-enabled").checked).toBe(true);
      expect(page.byId("hh-diarization-status").textContent).toContain("Enabled");

      // Revoking consent automatically disables diarization!
      page.click("hh-diarization-consent");
      await page.settle();
      expect(page.input("hh-diarization-enabled").checked).toBe(false);
    } finally {
      await page.close();
    }
  });
});
