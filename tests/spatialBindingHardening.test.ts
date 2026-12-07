import { describe, expect, it, vi } from "vitest";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import {
  isPasswordOrSecureElement,
  SpatialContextBinder,
} from "../src/core/spatialBinding.ts";

describe("O-3a: SpatialContextBinder injectable/IPC cursor provider & ExclusionPolicy/AXSecureTextField blocking", () => {
  it("supports injectable live cursorProvider and IPC-pushed updateCursorPosition with TTL expiry and clearCursorPosition", async () => {
    let nowMs = 10_000;
    const binder = new SpatialContextBinder({
      platform: "darwin",
      now: () => nowMs,
      maxAgeMs: 5_000,
      getWindowAt: async (x, y) => ({
        id: "w-code",
        app: "Code",
        title: `editor@${x},${y}`,
      }),
      getElementAtPoint: async () => ({
        role: "button",
        name: "Run",
      }),
    });

    // 1. IPC-pushed coordinates work without zero-arg (0,0) degradation
    binder.updateCursorPosition({ x: 840.4, y: 420.6 });
    const ipcCtx = await binder.capture({ utterance: "explain this" });
    expect(ipcCtx.degraded).toBe(false);
    expect(ipcCtx.coordinates).toEqual({ x: 840, y: 421 });
    expect(ipcCtx.window?.title).toBe("editor@840,421");

    // 2. Expired pushed cursor coordinates are ignored instead of re-using stale coordinates
    nowMs += 6_000;
    const expiredCtx = await binder.capture({ utterance: "explain this" });
    expect(expiredCtx.degraded).toBe(true);
    expect(expiredCtx.coordinates).toEqual({ x: 0, y: 0 });

    // 3. Live cursorProvider via setCursorProvider() overrides pushed cache
    binder.updateCursorPosition({ x: 111, y: 222 });
    binder.setCursorProvider({
      getCursorPosition: () => ({ x: 1200, y: 640 }),
    });
    const liveCtx = await binder.capture({ utterance: "what is this?" });
    expect(liveCtx.degraded).toBe(false);
    expect(liveCtx.coordinates).toEqual({ x: 1200, y: 640 });

    // 4. clearCursorPosition() zeroes cached coordinates cleanly
    binder.setCursorProvider(null);
    binder.clearCursorPosition();
    const clearedCtx = await binder.capture();
    expect(clearedCtx.degraded).toBe(true);
  });

  it("enforces ExclusionPolicy, private/incognito windows, and banking titles BEFORE probing a11y or OCR fallback", async () => {
    const policy = new ExclusionPolicy({
      apps: ["SecretCorpApp"],
      rules: [{ id: "block-hr", apps: ["HRPortal"], paths: [], urls: [] }],
    });
    const elementProbe = vi.fn(async () => ({ role: "text", name: "Should Never Probe", value: "LEAK" }));
    const ocrFallback = vi.fn(async () => ({ role: "text", name: "OCR Should Never Run", value: "LEAK" }));

    const excludedWindows = [
      { id: "w1", app: "KeePassXC", title: "WorkVault.kdbx" },
      { id: "w2", app: "firefox", title: "Sign In — Private Browsing" },
      { id: "w3", app: "chrome", title: "Chase Online Banking — Checking" },
      { id: "w4", app: "SecretCorpApp", title: "Q4 Financials" },
      { id: "w5", app: "HRPortal", title: "Payroll" },
    ];

    for (const win of excludedWindows) {
      elementProbe.mockClear();
      ocrFallback.mockClear();
      const binder = new SpatialContextBinder({
        exclusionPolicy: policy,
        getWindowAt: async () => win,
        getElementAtPoint: elementProbe,
        ocrFallback,
      });

      const ctx = await binder.bindAt(300, 200);
      expect(ctx.excluded, `${win.app}:${win.title}`).toBe(true);
      expect(ctx.blockedReason, `${win.app}:${win.title}`).toBe("excluded_window");
      expect(ctx.window, `${win.app}:${win.title}`).toBeNull();
      expect(ctx.element, `${win.app}:${win.title}`).toBeNull();
      expect(ctx.promptContext, `${win.app}:${win.title}`).toBe("");
      expect(elementProbe, `${win.app}:${win.title}`).not.toHaveBeenCalled();
      expect(ocrFallback, `${win.app}:${win.title}`).not.toHaveBeenCalled();
    }
  });

  it("blocks password and macOS AXSecureTextField controls BEFORE returning element context or invoking OCR fallback", async () => {
    expect(isPasswordOrSecureElement({ role: "AXSecureTextField" })).toBe(true);
    expect(isPasswordOrSecureElement({ role: "AXTextField", subrole: "AXSecureTextField" })).toBe(true);
    expect(isPasswordOrSecureElement({ role: "password_text" })).toBe(true);
    expect(isPasswordOrSecureElement({ role: "text", password: true })).toBe(true);
    expect(isPasswordOrSecureElement({ role: "button" })).toBe(false);

    const ocrFallback = vi.fn(async () => ({
      role: "text",
      name: "OCR Fallback",
      value: "SHOULD-NOT-RUN",
    }));

    const secureElements = [
      { role: "AXSecureTextField", name: "Password", value: "s3cr3t-1" },
      { role: "AXTextField", subrole: "AXSecureTextField", name: "Passphrase", value: "s3cr3t-2" },
      { role: "password_text", name: "PIN", value: "s3cr3t-3" },
      { role: "text", password: true, name: "Token", value: "s3cr3t-4" },
    ];

    for (const el of secureElements) {
      ocrFallback.mockClear();
      const binder = new SpatialContextBinder({
        getWindowAt: async () => ({ id: "w-browser", app: "firefox", title: "Account Settings" }),
        getElementAtPoint: async () => el,
        ocrFallback,
      });
      const ctx = await binder.bindAt(400, 300);
      expect(ctx.excluded).toBe(true);
      expect(ctx.blockedReason).toBe("password_field");
      expect(ctx.element).toBeNull();
      expect(ctx.promptContext).toBe("");
      expect(JSON.stringify(ctx)).not.toContain("s3cr3t");
      expect(ocrFallback).not.toHaveBeenCalled();
    }

    // On a non-excluded normal window when a11y returns null, OCR fallback DOES run cleanly
    const cleanOcr = vi.fn(async () => ({
      role: "ocr_text",
      name: "Quarterly Chart",
      value: "Revenue +18%",
    }));
    const cleanBinder = new SpatialContextBinder({
      exclusionPolicy: new ExclusionPolicy(),
      getWindowAt: async () => ({ id: "w-docs", app: "libreoffice", title: "Report.odt" }),
      getElementAtPoint: async () => null,
      ocrFallback: cleanOcr,
    });
    const cleanCtx = await cleanBinder.bindAt(500, 350);
    expect(cleanOcr).toHaveBeenCalledTimes(1);
    expect(cleanCtx.excluded).toBeUndefined();
    expect(cleanCtx.element?.name).toBe("Quarterly Chart");
    expect(cleanCtx.promptContext).toContain('<pointed_element untrusted="true"');
  });
});
