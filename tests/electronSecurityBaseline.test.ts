import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

const { ipcOnHandlers, openExternalMock } = vi.hoisted(() => ({
  ipcOnHandlers: new Map<string, (event: { sender: unknown }, ...args: unknown[]) => void>(),
  openExternalMock: vi.fn(async () => undefined),
}));

vi.mock("electron", () => ({
  clipboard: { readText: () => "", writeText: () => undefined },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn(), showMessageBox: vi.fn() },
  ipcMain: {
    on: (channel: string, listener: (event: { sender: unknown }, ...args: unknown[]) => void) => {
      ipcOnHandlers.set(channel, listener);
    },
    handle: vi.fn(),
  },
  shell: {
    openExternal: openExternalMock,
    showItemInFolder: vi.fn(),
  },
}));

import { registerDesktopIpc } from "../src/main/desktopIpc.ts";
import {
  attachNavigationGuards,
  buildAppPageCspHeader,
  buildHardenedWebPreferences,
  isAllowedNavigationUrl,
  isWebContentsGuarded,
  sanitizeExternalOpenUrl,
} from "../src/main/windowSecurity.ts";

const ROOT = join(import.meta.dirname, "..");

describe("Electron Security Baseline (F07)", () => {
  it("enforces hardened webPreferences defaults across packaged and dev builds", () => {
    const devPrefs = buildHardenedWebPreferences({
      preload: "/app/preload/index.cjs",
      isPackaged: false,
      backgroundThrottling: false,
    });
    expect(devPrefs).toMatchObject({
      preload: "/app/preload/index.cjs",
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      navigateOnDragDrop: false,
      devTools: true,
      backgroundThrottling: false,
    });

    const prodPrefs = buildHardenedWebPreferences({ isPackaged: true });
    expect(prodPrefs.devTools).toBe(false);
    expect(prodPrefs.contextIsolation).toBe(true);
    expect(prodPrefs.sandbox).toBe(true);
    expect(prodPrefs.nodeIntegration).toBe(false);
    expect(prodPrefs.webSecurity).toBe(true);
  });

  it("enforces window.open deny, will-attach-webview deny, will-navigate, and will-redirect guards", () => {
    expect(
      isAllowedNavigationUrl("astranavi://app/index.html", {
        kind: "app-origin",
        appOrigin: "astranavi://app",
      }),
    ).toBe(true);
    expect(
      isAllowedNavigationUrl("astranavi://app/evil.html", {
        kind: "app-origin",
        appOrigin: "astranavi://app",
      }),
    ).toBe(false);
    expect(
      isAllowedNavigationUrl("https://evil.example/", {
        kind: "app-origin",
        appOrigin: "astranavi://app",
      }),
    ).toBe(false);
    expect(isAllowedNavigationUrl("https://example.com/", { kind: "deny-all" })).toBe(false);
    expect(
      isAllowedNavigationUrl("data:text/html,<script>alert(1)</script>", {
        kind: "http-https-only",
      }),
    ).toBe(false);
    expect(isAllowedNavigationUrl("https://example.com/docs", { kind: "http-https-only" })).toBe(
      true,
    );

    const listeners = new Map<string, (event: { preventDefault(): void }, url?: string) => void>();
    let openHandler: (() => { action: string }) | undefined;
    const mockContents = {
      setWindowOpenHandler: (fn: () => { action: string }) => {
        openHandler = fn;
      },
      on: (
        event: string,
        listener: (event: { preventDefault(): void }, ...args: never[]) => void,
      ) => {
        listeners.set(event, listener as (event: { preventDefault(): void }, url?: string) => void);
      },
    };

    attachNavigationGuards(mockContents, {
      kind: "app-origin",
      appOrigin: "astranavi://app",
    });
    expect(isWebContentsGuarded(mockContents)).toBe(true);
    expect(openHandler?.()).toEqual({ action: "deny" });

    const webviewEv = { preventDefault: vi.fn() };
    listeners.get("will-attach-webview")?.(webviewEv);
    expect(webviewEv.preventDefault).toHaveBeenCalledTimes(1);

    const badNavEv = { preventDefault: vi.fn() };
    listeners.get("will-navigate")?.(badNavEv, "https://attacker.example/");
    expect(badNavEv.preventDefault).toHaveBeenCalledTimes(1);

    const badRedirEv = { preventDefault: vi.fn() };
    listeners.get("will-redirect")?.(badRedirEv, "https://attacker.example/login");
    expect(badRedirEv.preventDefault).toHaveBeenCalledTimes(1);

    const goodNavEv = { preventDefault: vi.fn() };
    listeners.get("will-navigate")?.(goodNavEv, "astranavi://app/index.html");
    expect(goodNavEv.preventDefault).not.toHaveBeenCalled();
  });

  it("sanitizes external openExternal URLs strictly and rejects credentials, local/metadata IPs, and non-HTTP schemes", () => {
    expect(
      sanitizeExternalOpenUrl(
        "https://github.com/bwiemz/astra-navi-desktop/issues/new?title=Report&labels=ai-output-report",
      ),
    ).toBe(
      "https://github.com/bwiemz/astra-navi-desktop/issues/new?title=Report&labels=ai-output-report",
    );

    for (const unsafe of [
      "",
      null,
      undefined,
      123,
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<script>alert(1)</script>",
      "ftp://example.com/file",
      "https://user:pass@github.com/",
      "https://github.com/\nX-Evil: 1",
      "https://github.com/foo bar",
      "http://localhost:8080/",
      "http://sub.localhost/api",
      "http://printer.local/",
      "http://service.internal/",
      "http://127.0.0.1:11434/",
      "http://0.0.0.0/",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.100.100.200/latest/meta-data/",
      "http://metadata.google.internal/",
      "http://10.0.0.1/",
      "http://192.168.1.1/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
    ]) {
      expect(sanitizeExternalOpenUrl(unsafe), String(unsafe)).toBeNull();
    }
  });

  it("enforces hardened BrowserWindow creation across every main-process window module", () => {
    for (const relPath of [
      "src/main/index.ts",
      "src/main/settingsIpc.ts",
      "src/main/workbenchIpc.ts",
      "src/main/subtitlesOverlay.ts",
      "src/main/browser.ts",
    ]) {
      const src = readFileSync(join(ROOT, relPath), "utf8");
      expect(src, `${relPath} must use buildHardenedWebPreferences`).toContain(
        "buildHardenedWebPreferences(",
      );
      expect(src, `${relPath} must attach navigation/popup/redirect guards`).toContain(
        "attachNavigationGuards(",
      );
    }

    const mainSrc = readFileSync(join(ROOT, "src/main/index.ts"), "utf8");
    expect(mainSrc).toContain('app.on("web-contents-created"');

    const desktopIpcSrc = readFileSync(join(ROOT, "src/main/desktopIpc.ts"), "utf8");
    expect(desktopIpcSrc).toContain("sanitizeExternalOpenUrl(");
  });

  it("enforces strict CSP across index.html, settings.html, workbench.html, and HTTP protocol headers", () => {
    const pages: Array<{ file: string; page: "index" | "settings" | "workbench" | "subtitles" }> = [
      { file: "src/renderer/index.html", page: "index" },
      { file: "src/renderer/settings.html", page: "settings" },
      { file: "src/renderer/workbench.html", page: "workbench" },
      { file: "src/renderer/subtitles.html", page: "subtitles" },
    ];

    for (const { file, page } of pages) {
      const html = readFileSync(join(ROOT, file), "utf8");
      const metaMatch = html.match(
        /<meta[^>]+http-equiv=["']Content-Security-Policy["'][^>]+content="([^"]+)"/i,
      );
      expect(metaMatch?.[1], `${file} missing CSP meta tag`).toBeTruthy();
      const csp = metaMatch?.[1] ?? "";
      expect(csp).not.toContain("'unsafe-inline'");
      expect(csp).not.toContain("'unsafe-eval'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("base-uri 'none'");
      expect(csp).toContain("form-action 'self'");
      expect(csp).toContain("frame-src 'none'");
      const scriptSrc = /script-src\s+([^;]+)/i.exec(csp)?.[1] ?? "";
      expect(scriptSrc).not.toContain("blob:");
      const styleSrc = /style-src\s+([^;]+)/i.exec(csp)?.[1] ?? "";
      expect(styleSrc).toBe("'self'");

      const headerCsp = buildAppPageCspHeader(page);
      expect(headerCsp).toContain("frame-ancestors 'none'");
      expect(headerCsp).not.toContain("'unsafe-inline'");
    }
  });

  it("wires link:open IPC guard to reject unauthorized senders and unsafe URLs while opening canonical public HTTPS URLs", () => {
    ipcOnHandlers.clear();
    openExternalMock.mockClear();

    const mainSender = { id: 1 };
    registerDesktopIpc({
      config: { value: { avatarFraming: {} } } as never,
      fromMainWindow: (ev) => (ev.sender as unknown) === mainSender,
      appState: () => ({}) as never,
      sendPresence: () => undefined,
      resetTyped: () => undefined,
      noteTyped: () => undefined,
      brain: () => null,
      archive: () => null,
      voice: { stopSpeaking: () => undefined } as never,
      interruptBrain: () => undefined,
      resizeWindow: () => undefined,
      openSettings: () => undefined,
      importModel: async () => undefined,
    });

    const linkOpen = ipcOnHandlers.get("link:open");
    expect(linkOpen).toBeDefined();

    // Attacker window rejected
    linkOpen?.({ sender: { id: 999 } }, "https://github.com/bwiemz/astra-navi-desktop");
    expect(openExternalMock).not.toHaveBeenCalled();

    // Unsafe URLs from main window rejected
    for (const bad of [
      "http://127.0.0.1:8080/admin",
      "http://169.254.169.254/latest/meta-data/",
      "https://user:pass@github.com/",
      "javascript:alert(1)",
    ]) {
      linkOpen?.({ sender: mainSender }, bad);
    }
    expect(openExternalMock).not.toHaveBeenCalled();

    // Valid public GitHub issue URL forwarded canonicalized
    linkOpen?.({ sender: mainSender }, "  https://github.com/bwiemz/astra-navi-desktop/issues  ");
    expect(openExternalMock).toHaveBeenCalledTimes(1);
    expect(openExternalMock).toHaveBeenCalledWith(
      "https://github.com/bwiemz/astra-navi-desktop/issues",
    );
  });
});
