import { describe, expect, it, vi } from "vitest";
import { openSettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

describe("Phase v6.2 Layer 4 — Settings Compute & Sentinel Panel Integration", () => {
  it("renders 0 MiB VRAM Sentinel, live Kill Switch, Blackwell Q4_K_M fail-safe, and BYO license consent gating", async () => {
    const page = await openSettingsPage();
    try {
      expect(page.electron.unanswered).toEqual([]);
      expect(page.refusedRequests).toEqual([]);

      // 1. Verify Sentinel 0 MiB VRAM badge & supported backends rendered
      expect(page.byId("cs-sentinel-vram-badge").textContent).toContain("0 MiB VRAM");
      expect(page.byId("cs-sentinel-backend-badge").textContent).toContain("CPU");
      expect(page.byId("cs-sentinel-backends-list").textContent).toContain("ONNX Runtime GenAI");
      expect(page.byId("cs-sentinel-backends-list").textContent).toContain("OpenVINO GenAI");
      expect(page.byId("cs-sentinel-backends-list").textContent).toContain("LiteRT-LM");
      expect(page.byId("cs-sentinel-backends-list").textContent).toContain("TQ1_0");

      // 2. Toggle Sentinel Kill Switch live
      page.click("cs-sentinel-kill-switch");
      await page.settle();
      expect(page.input("cs-sentinel-kill-switch").checked).toBe(true);
      expect(page.byId("cs-sentinel-backend-badge").textContent).toContain("HALTED");
      expect(page.byId("cs-sentinel-vram-badge").textContent).toContain("0 MiB VRAM");

      // Resume Sentinel
      page.click("cs-sentinel-kill-switch");
      await page.settle();
      expect(page.input("cs-sentinel-kill-switch").checked).toBe(false);
      expect(page.byId("cs-sentinel-backend-badge").textContent).not.toContain("HALTED");

      // 3. Request NVFP4 without verified Blackwell sm_120a promotion -> holds Q4_K_M fail-safe!
      page.choose("cs-quant-profile", "NVFP4");
      await page.settle();
      expect(page.byId("cs-quant-badge").textContent).toContain("Effective: Q4_K_M");

      // 4. Attempt Audio2Face-3D BYO WITHOUT NVIDIA Open Model License consent -> blocked fail-closed!
      page.choose("cs-audio-tier", "audio2face_3d_byo");
      page.click("cs-audio-apply-btn");
      await page.settle();
      expect(page.byId("cs-audio-active-badge").textContent).toContain("Tier 1:");
      expect(page.byId("cs-audio-status").textContent).toContain("NVIDIA Open Model License");

      // 5. Accept NVIDIA Open Model License consent and apply with loopback endpoint -> succeeds!
      page.click("cs-audio-consent-nvidia");
      await page.settle();
      expect(page.input("cs-audio-consent-nvidia").checked).toBe(true);

      page.choose("cs-audio-tier", "audio2face_3d_byo");
      page.fill("cs-audio-endpoint", "http://127.0.0.1:8123");
      page.click("cs-audio-apply-btn");
      await page.settle();
      expect(page.byId("cs-audio-active-badge").textContent).toContain("Audio2Face-3D");

      // 6. Revoking NVIDIA Open Model License consent automatically reverts to Tier 1 default!
      page.click("cs-audio-consent-nvidia");
      await page.settle();
      expect(page.byId("cs-audio-active-badge").textContent).toContain("Tier 1:");

      // 7. Public internet URL for BYO LAN vLLM-Omni is blocked fail-closed!
      page.choose("cs-audio-tier", "vllm_omni_lan");
      page.fill("cs-audio-endpoint", "https://example.com/v1");
      page.click("cs-audio-apply-btn");
      await page.settle();
      expect(page.byId("cs-audio-active-badge").textContent).toContain("Tier 1:");

      expect(page.byId("cs-audio-catalog-list").textContent).toContain(
        "Local simulated block-diffusion retired",
      );
    } finally {
      await page.close();
    }
  });
});
