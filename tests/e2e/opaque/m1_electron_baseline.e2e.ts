import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkGithubReleaseUpdate,
  PINNED_RELEASES_BASE,
  sanitizePinnedReleaseUrl,
} from "../../../src/core/updateCheck.ts";
import { sanitizeExternalOpenUrl } from "../../../src/main/windowSecurity.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";
import {
  findOpenExternalCallSites,
  inspectBrowserWindowConfigs,
  inspectPreloadBridges,
  inspectRendererHtmlCsp,
  inspectUpdateCheckPolicy,
} from "./helpers/electronInspect.ts";
import { createIsolatedE2eEnv, type IsolatedE2eEnv } from "./helpers/envIsolation.ts";

const activeEnvs: IsolatedE2eEnv[] = [];

async function makeIsolatedEnv(name: string): Promise<IsolatedE2eEnv> {
  const env = await createIsolatedE2eEnv(name);
  activeEnvs.push(env);
  return env;
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop();
    if (env) {
      await env.dispose();
    }
  }
});

describe("F07: Electron Security Baseline", () => {
  it("[Tier 1][F07] All 4 BrowserWindows enforce contextIsolation, sandbox, nodeIntegration:false, webSecurity, and packaged devTools off", async () => {
    await makeIsolatedEnv("f07-browser-windows");
    const windows = await inspectBrowserWindowConfigs();
    expect(windows).toHaveLength(4);

    const names = windows.map((w) => w.windowName).sort();
    expect(names).toEqual(["browser", "main", "settings", "workbench"]);

    for (const win of windows) {
      expect(win.contextIsolation, `${win.windowName} contextIsolation`).toBe(true);
      expect(win.sandbox, `${win.windowName} sandbox`).toBe(true);
      expect(win.nodeIntegration, `${win.windowName} nodeIntegration`).toBe(false);
      expect(win.webSecurity, `${win.windowName} webSecurity`).toBe(true);
      if (win.windowName !== "browser") {
        expect(win.devToolsExpression, `${win.windowName} devToolsExpression`).not.toBeNull();
        expect(win.devToolsExpression).toMatch(/!app\.isPackaged|false/);
      }
    }
  });

  it("[Tier 1][F07] All 3 renderer HTML pages define strict CSP policies", async () => {
    await makeIsolatedEnv("f07-renderer-csp");
    const indexCsp = await inspectRendererHtmlCsp("index");
    const settingsCsp = await inspectRendererHtmlCsp("settings");
    const workbenchCsp = await inspectRendererHtmlCsp("workbench");

    for (const audit of [indexCsp, settingsCsp, workbenchCsp]) {
      expect(audit.cspRaw, `${audit.file} missing CSP`).not.toBeNull();
      const styleSrc = audit.directives["style-src"] ?? [];
      const fontSrc = audit.directives["font-src"] ?? [];
      const imgSrc = audit.directives["img-src"] ?? [];
      for (const token of [...styleSrc, ...fontSrc, ...imgSrc]) {
        expect(token).not.toMatch(/^(?:https?:|\*)$/i);
      }
    }

    expect(indexCsp.directives["default-src"]).toEqual(["'self'"]);
    expect(settingsCsp.directives["default-src"]).toEqual(["'none'"]);
    expect(workbenchCsp.directives["default-src"]).toEqual(["'none'"]);
  });

  it("[Tier 1][F07] All 4 BrowserWindows enforce will-navigate guards against arbitrary external origins", async () => {
    await makeIsolatedEnv("f07-will-navigate");
    const windows = await inspectBrowserWindowConfigs();
    expect(windows).toHaveLength(4);

    for (const win of windows) {
      expect(win.hasWillNavigateGuard, `${win.windowName} will-navigate`).toBe(true);
      if (win.windowName !== "browser") {
        expect(win.allowsRemoteNavigation, `${win.windowName} remote nav`).toBe(false);
      }
    }

    const mainSrc = await readFile(resolve(REPO_ROOT, "src/main/index.ts"), "utf8");
    const winSecSrc = await readFile(resolve(REPO_ROOT, "src/main/windowSecurity.ts"), "utf8");
    expect(
      mainSrc.includes('window.webContents.on("will-navigate"') ||
        (mainSrc.includes("attachNavigationGuards(window.webContents") &&
          mainSrc.includes('kind: "app-origin"') &&
          winSecSrc.includes('.on("will-navigate"') &&
          winSecSrc.includes("isAllowedNavigationUrl")),
    ).toBe(true);
    expect(mainSrc).toContain("APP_ORIGIN");
  });

  it("[Tier 1][F07] All 4 BrowserWindows deny popups via setWindowOpenHandler", async () => {
    await makeIsolatedEnv("f07-window-open-deny");
    const windows = await inspectBrowserWindowConfigs();
    expect(windows).toHaveLength(4);
    for (const win of windows) {
      expect(win.hasWindowOpenDeny, `${win.windowName} setWindowOpenHandler`).toBe(true);
    }
  });

  it("[Tier 1][F07] Preload scripts expose only explicit contextBridge APIs without raw ipcRenderer or Node globals", async () => {
    await makeIsolatedEnv("f07-preload-bridges");
    const preloads = await inspectPreloadBridges();
    expect(preloads).toHaveLength(3);

    const byFile = new Map(preloads.map((p) => [p.file, p]));
    for (const p of preloads) {
      expect(p.usesContextBridge, `${p.file} contextBridge`).toBe(true);
      expect(p.exposesRawIpcRenderer, `${p.file} raw ipcRenderer`).toBe(false);
      expect(p.exposesNodeGlobals, `${p.file} node globals`).toBe(false);
      expect(p.exposedGlobals.length).toBeGreaterThan(0);
    }

    expect(byFile.get("src/preload/index.ts")?.exposedGlobals).toEqual(["aichan"]);
    expect(byFile.get("src/preload/settings.ts")?.exposedGlobals).toEqual(["aichanSettings"]);
    expect(byFile.get("src/preload/workbench.ts")?.exposedGlobals).toEqual(
      expect.arrayContaining(["workbench", "missionControl", "studioTools", "wave2Control"]),
    );
  });

  it("[Tier 2][F07] link:open rejects file://, javascript:, and data: protocols before shell.openExternal", async () => {
    await makeIsolatedEnv("f07-open-external");
    const sites = await findOpenExternalCallSites();
    expect(sites.length).toBeGreaterThanOrEqual(1);
    expect(sites.every((s) => s.file === "src/main/desktopIpc.ts")).toBe(true);

    const desktopIpcSrc = await readFile(resolve(REPO_ROOT, "src/main/desktopIpc.ts"), "utf8");
    const linkOpenMatch =
      /ipcMain\.on\(\s*["']link:open["'][\s\S]*?shell\.openExternal\([^)]+\)[\s\S]*?\}\);/.exec(
        desktopIpcSrc,
      );
    expect(linkOpenMatch).not.toBeNull();
    const handlerBody = linkOpenMatch?.[0] ?? "";
    expect(handlerBody).toContain("fromMainWindow(event)");
    expect(handlerBody).toContain("sanitizeExternalOpenUrl(url)");

    // Directly test sanitizeExternalOpenUrl against unsafe protocols, credentials, and private/metadata IPs
    expect(sanitizeExternalOpenUrl("file:///etc/passwd")).toBeNull();
    expect(sanitizeExternalOpenUrl("javascript:alert(1)")).toBeNull();
    expect(sanitizeExternalOpenUrl("data:text/html,<script>alert(1)</script>")).toBeNull();
    expect(sanitizeExternalOpenUrl("https://user:pass@github.com/bwiemz/astra-navi-desktop")).toBeNull();
    expect(sanitizeExternalOpenUrl("http://127.0.0.1:8080/admin")).toBeNull();
    expect(sanitizeExternalOpenUrl("http://169.254.169.254/latest/meta-data/")).toBeNull();
    expect(sanitizeExternalOpenUrl("http://192.168.1.1/")).toBeNull();
    expect(sanitizeExternalOpenUrl("http://localhost:3000/")).toBeNull();
    expect(sanitizeExternalOpenUrl("https://github.com/bwiemz/astra-navi-desktop")).toBe(
      "https://github.com/bwiemz/astra-navi-desktop",
    );
  });

  it("[Tier 2][F07] Renderer CSP rejects unsafe-eval and remote script-src or connect-src origins", async () => {
    await makeIsolatedEnv("f07-csp-strict-scripts");
    const indexCsp = await inspectRendererHtmlCsp("index");
    const settingsCsp = await inspectRendererHtmlCsp("settings");
    const workbenchCsp = await inspectRendererHtmlCsp("workbench");

    expect(settingsCsp.directives["script-src"]).toEqual(["'self'"]);
    expect(workbenchCsp.directives["script-src"]).toEqual(["'self'"]);

    const indexScriptSrc = indexCsp.directives["script-src"] ?? [];
    expect(indexScriptSrc).toContain("'self'");
    expect(indexScriptSrc).not.toContain("'unsafe-eval'");
    expect(indexScriptSrc).not.toContain("'unsafe-inline'");

    for (const audit of [indexCsp, settingsCsp, workbenchCsp]) {
      for (const dirName of ["script-src", "connect-src", "object-src"] as const) {
        const vals = audit.directives[dirName] ?? [];
        for (const v of vals) {
          expect(v).not.toBe("'unsafe-eval'");
          expect(v).not.toBe("*");
          expect(v).not.toMatch(/^https?:/i);
        }
      }
    }
  });

  it("[Tier 2][F07] Electron main source never disables webSecurity, contextIsolation, sandbox, or enables nodeIntegration", async () => {
    await makeIsolatedEnv("f07-no-insecure-webprefs");
    const mainDir = resolve(REPO_ROOT, "src/main");
    const entries = await readdir(mainDir);
    const tsFiles = entries.filter((f) => f.endsWith(".ts"));
    expect(tsFiles.length).toBeGreaterThan(0);

    for (const file of tsFiles) {
      const src = await readFile(join(mainDir, file), "utf8");
      expect(src, `${file} webSecurity: false`).not.toMatch(/\bwebSecurity\s*:\s*false\b/);
      expect(src, `${file} nodeIntegration: true`).not.toMatch(/\bnodeIntegration\s*:\s*true\b/);
      expect(src, `${file} contextIsolation: false`).not.toMatch(
        /\bcontextIsolation\s*:\s*false\b/,
      );
      expect(src, `${file} sandbox: false`).not.toMatch(/\bsandbox\s*:\s*false\b/);
    }
  });

  it("[Tier 2][F07] Session permission handlers deny non-media permissions and foreign origins", async () => {
    await makeIsolatedEnv("f07-permission-handlers");
    const mainSrc = await readFile(resolve(REPO_ROOT, "src/main/index.ts"), "utf8");
    expect(mainSrc).toContain("restrictPermissions()");
    const restrictMatch = /function restrictPermissions\(\): void \{[\s\S]*?\n\}/.exec(mainSrc);
    expect(restrictMatch).not.toBeNull();
    const restrictBody = restrictMatch?.[0] ?? "";
    expect(restrictBody).toContain("setPermissionRequestHandler");
    expect(restrictBody).toContain("setPermissionCheckHandler");
    expect(restrictBody).toContain('permission === "media"');
    expect(restrictBody).toContain("isOurWindow(contents)");

    const browserSrc = await readFile(resolve(REPO_ROOT, "src/main/browser.ts"), "utf8");
    expect(browserSrc).toContain("setPermissionRequestHandler((_contents, _permission, callback) => callback(false))");
    expect(browserSrc).toContain("setPermissionCheckHandler(() => false)");
    expect(browserSrc).toContain('browsing.on("will-download"');
  });

  it("[Tier 2][F07] Update checker enforces pinned origin, blocks redirects, caps response bytes, sanitizes URLs, and verifies update integrity", async () => {
    await makeIsolatedEnv("f07-update-check");
    const policyAudit = await inspectUpdateCheckPolicy();
    expect(policyAudit.hasPinnedReleasesApi).toBe(true);
    expect(policyAudit.blocksRedirects).toBe(true);
    expect(policyAudit.verifiesResponseOrigin).toBe(true);
    expect(policyAudit.enforcesResponseSizeCap).toBe(true);
    expect(policyAudit.sanitizesReleaseUrl).toBe(true);
    expect(policyAudit.downloadsOrExecutesBinaries).toBe(false);
    expect(policyAudit.electronBuilderConfigPresent).toBe(true);

    // Behavioral checks on sanitizePinnedReleaseUrl
    expect(sanitizePinnedReleaseUrl("javascript:alert(1)")).toBe(PINNED_RELEASES_BASE);
    expect(sanitizePinnedReleaseUrl("https://evil.example/bwiemz/astra-navi-desktop/releases")).toBe(
      PINNED_RELEASES_BASE,
    );
    expect(
      sanitizePinnedReleaseUrl("https://user:pass@github.com/bwiemz/astra-navi-desktop/releases"),
    ).toBe(PINNED_RELEASES_BASE);
    expect(
      sanitizePinnedReleaseUrl(
        "https://github.com/bwiemz/astra-navi-desktop/releases/../../other/repo",
      ),
    ).toBe(PINNED_RELEASES_BASE);
    expect(
      sanitizePinnedReleaseUrl(
        "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.0.0-rc.1",
      ),
    ).toBe("https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.0.0-rc.1");

    // Spoofed response.url must fail closed
    let observedRedirectMode: string | undefined;
    const spoofedRes = await checkGithubReleaseUpdate({
      currentVersion: "1.0.0",
      env: { ASTRA_NAVI_EDITION: "community", ASTRA_NAVI_DISTRIBUTION: "standalone" },
      exists: () => false,
      fetchImpl: async (_url, init) => {
        observedRedirectMode = init?.redirect;
        const fakeResponse = new Response(
          JSON.stringify({ tag_name: "v9.9.9", html_url: "https://evil.example/payload" }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
        Object.defineProperty(fakeResponse, "url", {
          value: "https://evil.example/releases/latest",
        });
        return fakeResponse;
      },
    });
    expect(observedRedirectMode).toBe("error");
    expect(spoofedRes.status).toBe("error");

    // Oversized response (> 256 KB) must fail closed
    const oversizedRes = await checkGithubReleaseUpdate({
      currentVersion: "1.0.0",
      env: { ASTRA_NAVI_EDITION: "community", ASTRA_NAVI_DISTRIBUTION: "standalone" },
      exists: () => false,
      fetchImpl: async () =>
        new Response("x".repeat(300 * 1024), {
          status: 200,
          headers: { "content-length": String(300 * 1024) },
        }),
    });
    expect(oversizedRes.status).toBe("error");

    // Malicious html_url inside valid API origin gets sanitized to PINNED_RELEASES_BASE
    const sanitizedUpdate = await checkGithubReleaseUpdate({
      currentVersion: "1.0.0",
      env: { ASTRA_NAVI_EDITION: "community", ASTRA_NAVI_DISTRIBUTION: "standalone" },
      exists: () => false,
      fetchImpl: async () => {
        const res = new Response(
          JSON.stringify({
            tag_name: "v1.0.1",
            html_url: "https://evil.example/steal-click",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
        Object.defineProperty(res, "url", {
          value: "https://api.github.com/repos/bwiemz/astra-navi-desktop/releases/latest",
        });
        return res;
      },
    });
    expect(sanitizedUpdate.status).toBe("update-available");
    expect(sanitizedUpdate.releaseUrl).toBe(PINNED_RELEASES_BASE);
  });
});
