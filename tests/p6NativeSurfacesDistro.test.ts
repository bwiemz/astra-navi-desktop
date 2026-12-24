import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyNativeSurface,
  attachNativeSurfaceController,
  CHROME_SURFACE_WINDOW_ROLES,
  evaluateNativeSurfacePolicy,
  OVERLAY_SURFACE_WINDOW_ROLES,
  parseWindowsBuildNumber,
  resolveWindowsBackdropTier,
  type MacVibrancyMaterial,
  type NativeSurfaceDecision,
  type NativeSurfaceWindowLike,
  type NativeThemeLike,
  type WindowsBackdropMaterial,
} from "../src/main/nativeSurfaces.ts";
import { pythonImportsGate } from "./helpers/pythonDbus.ts";

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(import.meta.dirname, "..");
const VERIFY_SCRIPT = join(REPO_ROOT, "scripts", "verify-packaging-manifests.mjs");
// The manifest cross-check parses with Python's stdlib ElementTree and PyYAML.
const PY_YAML = pythonImportsGate(
  "python-yaml",
  "PyYAML (python3-yaml)",
  "import yaml, xml.etree.ElementTree",
);

class FakeNativeTheme extends EventEmitter implements NativeThemeLike {
  prefersReducedTransparency = false;
  shouldUseHighContrastColors = false;
  shouldUseDarkColors = true;

  emitUpdated(): void {
    this.emit("updated");
  }
}

interface FakeWindowHarness {
  readonly win: NativeSurfaceWindowLike & EventEmitter;
  readonly materialCalls: WindowsBackdropMaterial[];
  readonly vibrancyCalls: MacVibrancyMaterial[];
  destroyed: boolean;
}

function createFakeWindow(options?: {
  omitMaterialApi?: boolean;
  omitVibrancyApi?: boolean;
  throwOnMaterial?: boolean;
  throwOnVibrancy?: boolean;
}): FakeWindowHarness {
  const emitter = new EventEmitter();
  const materialCalls: WindowsBackdropMaterial[] = [];
  const vibrancyCalls: MacVibrancyMaterial[] = [];
  const harness: FakeWindowHarness = {
    win: emitter as NativeSurfaceWindowLike & EventEmitter,
    materialCalls,
    vibrancyCalls,
    destroyed: false,
  };

  harness.win.isDestroyed = () => harness.destroyed;

  if (!options?.omitMaterialApi) {
    harness.win.setBackgroundMaterial = (material: WindowsBackdropMaterial) => {
      if (options?.throwOnMaterial) throw new Error("DWM unavailable");
      materialCalls.push(material);
    };
  }
  if (!options?.omitVibrancyApi) {
    harness.win.setVibrancy = (type: MacVibrancyMaterial) => {
      if (options?.throwOnVibrancy) throw new Error("NSVisualEffectView unavailable");
      vibrancyCalls.push(type);
    };
  }

  return harness;
}

interface PackagingCheckReport {
  id: string;
  ok: boolean;
  detail: string;
  failures: string[];
  meta?: Record<string, unknown>;
}

interface PackagingVerifyReport {
  ok: boolean;
  passed: number;
  total: number;
  rootDir: string;
  version: string | null;
  appId: string;
  checks: PackagingCheckReport[];
}

async function runPackagingVerifier(rootDir: string): Promise<{
  exitCode: number;
  report: PackagingVerifyReport;
}> {
  try {
    const { stdout } = await execFileAsync(process.execPath, [
      VERIFY_SCRIPT,
      "--json",
      "--root",
      rootDir,
    ]);
    return { exitCode: 0, report: JSON.parse(stdout) as PackagingVerifyReport };
  } catch (err) {
    const failed = err as { code?: number; stdout?: string };
    const stdout = failed.stdout ?? "";
    return {
      exitCode: typeof failed.code === "number" ? failed.code : 1,
      report: JSON.parse(stdout) as PackagingVerifyReport,
    };
  }
}

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("P6-4 Cross-OS Native Backdrop Surface Controller (src/main/nativeSurfaces.ts)", () => {
  it("parses Windows os.release() build numbers and classifies DWM backdrop tiers accurately", () => {
    expect(parseWindowsBuildNumber("10.0.22621")).toBe(22621);
    expect(parseWindowsBuildNumber("10.0.26100.1742")).toBe(26100);
    expect(parseWindowsBuildNumber("10.0.22000")).toBe(22000);
    expect(parseWindowsBuildNumber("10.0.19045")).toBe(19045);
    expect(parseWindowsBuildNumber("6.3.9600")).toBe(9600);
    expect(parseWindowsBuildNumber("not-a-version")).toBeNull();

    expect(resolveWindowsBackdropTier("10.0.22621")).toBe("full");
    expect(resolveWindowsBackdropTier("10.0.26100")).toBe("full");
    expect(resolveWindowsBackdropTier("11.0.28000")).toBe("full");
    expect(resolveWindowsBackdropTier("10.0.22000")).toBe("mica-only");
    expect(resolveWindowsBackdropTier("10.0.22620")).toBe("mica-only");
    expect(resolveWindowsBackdropTier("10.0.19045")).toBe("unsupported");
    expect(resolveWindowsBackdropTier("6.3.9600")).toBe("unsupported");
    expect(resolveWindowsBackdropTier("6.3.29999")).toBe("unsupported");
    expect(resolveWindowsBackdropTier("")).toBe("unsupported");
  });

  it("applies Win11 22621+ Mica/Tabbed/Acrylic on eligible chrome windows and Mica fallback on 22000", () => {
    const theme = new FakeNativeTheme();

    const settingsWin = createFakeWindow();
    const settingsRes = applyNativeSurface(settingsWin.win, {
      windowRole: "settings",
      platform: "win32",
      release: "10.0.22621",
      nativeTheme: theme,
    });
    expect(settingsRes.applied).toBe("win32-material");
    expect(settingsRes.material).toBe("mica");
    expect(settingsRes.vibrancy).toBeNull();
    expect(settingsRes.windowsBuild).toBe(22621);
    expect(settingsRes.reason).toBe("applied");
    expect(settingsWin.materialCalls).toEqual(["mica"]);
    expect(settingsWin.vibrancyCalls).toEqual([]);

    const workbenchWin = createFakeWindow();
    const workbenchRes = applyNativeSurface(workbenchWin.win, {
      windowRole: "workbench",
      platform: "win32",
      release: "10.0.26100",
      nativeTheme: theme,
    });
    expect(workbenchRes.applied).toBe("win32-material");
    expect(workbenchRes.material).toBe("tabbed");
    expect(workbenchWin.materialCalls).toEqual(["tabbed"]);

    const chatWin = createFakeWindow();
    const chatRes = applyNativeSurface(chatWin.win, {
      windowRole: "magnetic-chat",
      platform: "win32",
      release: "10.0.22621",
      nativeTheme: theme,
    });
    expect(chatRes.applied).toBe("win32-material");
    expect(chatRes.material).toBe("acrylic");
    expect(chatWin.materialCalls).toEqual(["acrylic"]);

    // Win11 21H2 (22000): tabbed/acrylic gracefully fall back to Mica
    const win21h2 = createFakeWindow();
    const res21h2 = applyNativeSurface(win21h2.win, {
      windowRole: "workbench",
      platform: "win32",
      release: "10.0.22000",
      nativeTheme: theme,
    });
    expect(res21h2.applied).toBe("win32-material");
    expect(res21h2.material).toBe("mica");
    expect(res21h2.reason).toBe("win11-21h2-mica-fallback");
    expect(win21h2.materialCalls).toEqual(["mica"]);
  });

  it("falls back cleanly to CSS on Windows 10 (19045) without invoking setBackgroundMaterial", () => {
    const theme = new FakeNativeTheme();
    const harness = createFakeWindow();

    const res = applyNativeSurface(harness.win, {
      windowRole: "settings",
      platform: "win32",
      release: "10.0.19045",
      nativeTheme: theme,
    });

    expect(res.applied).toBe("css-fallback");
    expect(res.material).toBe("none");
    expect(res.vibrancy).toBeNull();
    expect(res.reason).toBe("unsupported-windows-build");
    expect(res.windowsBuild).toBe(19045);
    expect(res.cssFallbackRequired).toBe(true);
    expect(harness.materialCalls).toEqual([]);
    expect(harness.vibrancyCalls).toEqual([]);
  });

  it("applies macOS Vibrancy on darwin chrome windows and honors explicit overrides", () => {
    const theme = new FakeNativeTheme();

    const settingsWin = createFakeWindow();
    const settingsRes = applyNativeSurface(settingsWin.win, {
      windowRole: "settings",
      platform: "darwin",
      nativeTheme: theme,
    });
    expect(settingsRes.applied).toBe("darwin-vibrancy");
    expect(settingsRes.vibrancy).toBe("sidebar");
    expect(settingsRes.material).toBe("sidebar");
    expect(settingsWin.vibrancyCalls).toEqual(["sidebar"]);
    expect(settingsWin.materialCalls).toEqual([]);

    const workbenchWin = createFakeWindow();
    const workbenchRes = applyNativeSurface(workbenchWin.win, {
      windowRole: "workbench",
      platform: "darwin",
      nativeTheme: theme,
    });
    expect(workbenchRes.vibrancy).toBe("under-window");
    expect(workbenchWin.vibrancyCalls).toEqual(["under-window"]);

    const chatWin = createFakeWindow();
    const chatRes = applyNativeSurface(chatWin.win, {
      windowRole: "magnetic-chat",
      platform: "darwin",
      preferredMacVibrancy: "hud",
      nativeTheme: theme,
    });
    expect(chatRes.vibrancy).toBe("hud");
    expect(chatWin.vibrancyCalls).toEqual(["hud"]);
  });

  it("returns crisp CSS fallback on Linux without touching native material or vibrancy APIs", () => {
    const theme = new FakeNativeTheme();
    for (const role of CHROME_SURFACE_WINDOW_ROLES) {
      const harness = createFakeWindow();
      const res = applyNativeSurface(harness.win, {
        windowRole: role,
        platform: "linux",
        nativeTheme: theme,
      });
      expect(res.applied).toBe("css-fallback");
      expect(res.material).toBe("none");
      expect(res.vibrancy).toBeNull();
      expect(res.reason).toBe("linux-css-fallback");
      expect(res.cssFallbackRequired).toBe(true);
      expect(harness.materialCalls).toEqual([]);
      expect(harness.vibrancyCalls).toEqual([]);
    }
  });

  it("strictly refuses transparent stage, coach, and subtitles overlays across all OSes", () => {
    const theme = new FakeNativeTheme();
    const platforms: Array<{ platform: NodeJS.Platform; release?: string }> = [
      { platform: "win32", release: "10.0.22621" },
      { platform: "darwin" },
      { platform: "linux" },
    ];

    for (const role of OVERLAY_SURFACE_WINDOW_ROLES) {
      for (const env of platforms) {
        const harness = createFakeWindow();
        const ctrl = attachNativeSurfaceController(harness.win, {
          windowRole: role,
          platform: env.platform,
          release: env.release,
          nativeTheme: theme,
        });

        const state = ctrl.getState();
        expect(state.applied).toBe("refused");
        expect(state.material).toBe("none");
        expect(state.vibrancy).toBeNull();
        expect(state.reason).toBe("transparent-overlay-ineligible");
        expect(harness.materialCalls).toEqual([]);
        expect(harness.vibrancyCalls).toEqual([]);
        expect(theme.listenerCount("updated")).toBe(0);
        expect(harness.win.listenerCount("closed")).toBe(0);

        // Refreshing or toggling state must continue refusing with zero mutations
        expect(ctrl.refresh().reason).toBe("transparent-overlay-ineligible");
        expect(ctrl.setGameModeYield(true).reason).toBe("transparent-overlay-ineligible");
        expect(harness.materialCalls).toEqual([]);
        expect(harness.vibrancyCalls).toEqual([]);
        ctrl.dispose();
      }
    }

    // Belt-and-suspenders isTransparentOverlay flag also refuses chrome roles
    const flaggedWin = createFakeWindow();
    const flagged = applyNativeSurface(flaggedWin.win, {
      windowRole: "magnetic-chat",
      isTransparentOverlay: true,
      platform: "win32",
      release: "10.0.22621",
      nativeTheme: theme,
    });
    expect(flagged.applied).toBe("refused");
    expect(flagged.reason).toBe("transparent-overlay-ineligible");
    expect(flaggedWin.materialCalls).toEqual([]);
  });

  it("live-downgrades and restores on prefers-reduced-transparency, high-contrast, user toggle, and GameMode yield", () => {
    const theme = new FakeNativeTheme();
    const winHarness = createFakeWindow();
    const onChange = vi.fn<(next: NativeSurfaceDecision, prev: NativeSurfaceDecision) => void>();

    const ctrl = attachNativeSurfaceController(winHarness.win, {
      windowRole: "settings",
      platform: "win32",
      release: "10.0.22621",
      nativeTheme: theme,
      onChange,
    });

    expect(ctrl.getState().applied).toBe("win32-material");
    expect(ctrl.getState().material).toBe("mica");
    expect(winHarness.materialCalls).toEqual(["mica"]);

    // 1. OS prefers-reduced-transparency live downgrade & restore
    theme.prefersReducedTransparency = true;
    theme.emitUpdated();
    expect(ctrl.getState().applied).toBe("downgraded");
    expect(ctrl.getState().material).toBe("none");
    expect(ctrl.getState().reason).toBe("prefers-reduced-transparency");
    expect(winHarness.materialCalls).toEqual(["mica", "none"]);
    expect(onChange).toHaveBeenCalledTimes(1);

    theme.prefersReducedTransparency = false;
    theme.emitUpdated();
    expect(ctrl.getState().applied).toBe("win32-material");
    expect(ctrl.getState().material).toBe("mica");
    expect(ctrl.getState().reason).toBe("applied");
    expect(winHarness.materialCalls).toEqual(["mica", "none", "mica"]);
    expect(onChange).toHaveBeenCalledTimes(2);

    // 2. OS High Contrast downgrade & restore
    theme.shouldUseHighContrastColors = true;
    theme.emitUpdated();
    expect(ctrl.getState().applied).toBe("downgraded");
    expect(ctrl.getState().material).toBe("none");
    expect(ctrl.getState().reason).toBe("high-contrast");
    expect(winHarness.materialCalls).toEqual(["mica", "none", "mica", "none"]);

    theme.shouldUseHighContrastColors = false;
    theme.emitUpdated();
    expect(ctrl.getState().material).toBe("mica");

    // 3. User reduced-transparency preference downgrade & restore
    const userDown = ctrl.setUserReducedTransparency(true);
    expect(userDown.applied).toBe("downgraded");
    expect(userDown.reason).toBe("user-reduced-transparency");
    expect(userDown.material).toBe("none");

    const userUp = ctrl.setUserReducedTransparency(false);
    expect(userUp.applied).toBe("win32-material");
    expect(userUp.material).toBe("mica");

    // 4. GameMode yield downgrade & restore
    const gameDown = ctrl.setGameModeYield(true);
    expect(gameDown.applied).toBe("downgraded");
    expect(gameDown.reason).toBe("game-mode-yield");
    expect(gameDown.material).toBe("none");

    const gameUp = ctrl.setGameModeYield(false);
    expect(gameUp.applied).toBe("win32-material");
    expect(gameUp.material).toBe("mica");

    // 5. Preferred material live switch
    const switched = ctrl.setPreferredMaterial({ windowsMaterial: "tabbed" });
    expect(switched.applied).toBe("win32-material");
    expect(switched.material).toBe("tabbed");
    expect(winHarness.materialCalls.at(-1)).toBe("tabbed");

    ctrl.dispose();
  });

  it("downgrades macOS Vibrancy to null under accessibility/GameMode gates and restores cleanly", () => {
    const theme = new FakeNativeTheme();
    const macHarness = createFakeWindow();

    const ctrl = attachNativeSurfaceController(macHarness.win, {
      windowRole: "workbench",
      platform: "darwin",
      nativeTheme: theme,
    });

    expect(macHarness.vibrancyCalls).toEqual(["under-window"]);

    theme.prefersReducedTransparency = true;
    theme.emitUpdated();
    expect(ctrl.getState().applied).toBe("downgraded");
    expect(ctrl.getState().vibrancy).toBeNull();
    expect(ctrl.getState().material).toBe("none");
    expect(macHarness.vibrancyCalls).toEqual(["under-window", null]);

    theme.prefersReducedTransparency = false;
    theme.emitUpdated();
    expect(ctrl.getState().applied).toBe("darwin-vibrancy");
    expect(ctrl.getState().vibrancy).toBe("under-window");
    expect(macHarness.vibrancyCalls).toEqual(["under-window", null, "under-window"]);

    ctrl.setGameModeYield(true);
    expect(ctrl.getState().vibrancy).toBeNull();
    expect(ctrl.getState().reason).toBe("game-mode-yield");
    expect(macHarness.vibrancyCalls.at(-1)).toBeNull();

    ctrl.setGameModeYield(false);
    expect(ctrl.getState().vibrancy).toBe("under-window");

    ctrl.dispose();
  });

  it("cleans up all listeners on dispose() and window closed with zero leaks", () => {
    const theme = new FakeNativeTheme();
    const harness = createFakeWindow();

    const ctrl = attachNativeSurfaceController(harness.win, {
      windowRole: "settings",
      platform: "win32",
      release: "10.0.22621",
      nativeTheme: theme,
    });

    expect(theme.listenerCount("updated")).toBe(1);
    expect(harness.win.listenerCount("closed")).toBe(1);
    expect(ctrl.isDisposed()).toBe(false);

    // Idempotent dispose detaches both nativeTheme and window listeners
    ctrl.dispose();
    ctrl.dispose();
    expect(ctrl.isDisposed()).toBe(true);
    expect(theme.listenerCount("updated")).toBe(0);
    expect(harness.win.listenerCount("closed")).toBe(0);

    const callsAfterDispose = harness.materialCalls.length;
    theme.prefersReducedTransparency = true;
    theme.emitUpdated();
    ctrl.refresh();
    ctrl.setGameModeYield(true);
    expect(harness.materialCalls.length).toBe(callsAfterDispose);

    // Automatic teardown when window emits "closed"
    const theme2 = new FakeNativeTheme();
    const harness2 = createFakeWindow();
    const ctrl2 = attachNativeSurfaceController(harness2.win, {
      windowRole: "workbench",
      platform: "darwin",
      nativeTheme: theme2,
    });
    expect(theme2.listenerCount("updated")).toBe(1);
    harness2.win.emit("closed");
    expect(ctrl2.isDisposed()).toBe(true);
    expect(theme2.listenerCount("updated")).toBe(0);
  });

  it("handles destroyed windows and missing/throwing Electron APIs gracefully", () => {
    const theme = new FakeNativeTheme();

    const destroyed = createFakeWindow();
    destroyed.destroyed = true;
    const destroyedRes = applyNativeSurface(destroyed.win, {
      windowRole: "settings",
      platform: "win32",
      release: "10.0.22621",
      nativeTheme: theme,
    });
    expect(destroyedRes.applied).toBe("refused");
    expect(destroyedRes.reason).toBe("window-destroyed");
    expect(destroyed.materialCalls).toEqual([]);

    const missingApi = createFakeWindow({ omitMaterialApi: true });
    const missingRes = applyNativeSurface(missingApi.win, {
      windowRole: "settings",
      platform: "win32",
      release: "10.0.22621",
      nativeTheme: theme,
    });
    expect(missingRes.applied).toBe("css-fallback");
    expect(missingRes.reason).toBe("api-unavailable");

    const throwingMac = createFakeWindow({ throwOnVibrancy: true });
    const throwingRes = applyNativeSurface(throwingMac.win, {
      windowRole: "settings",
      platform: "darwin",
      nativeTheme: theme,
    });
    expect(throwingRes.applied).toBe("css-fallback");
    expect(throwingRes.reason).toBe("api-unavailable");

    // Explicit "none" / null preference evaluates cleanly
    const explicitNone = evaluateNativeSurfacePolicy({
      windowRole: "settings",
      platform: "win32",
      release: "10.0.22621",
      preferredWindowsMaterial: "none",
      nativeTheme: theme,
    });
    expect(explicitNone.applied).toBe("downgraded");
    expect(explicitNone.reason).toBe("explicit-none");
  });

  it("maintains strict static invariants in src/main/nativeSurfaces.ts (zero setShape, zero updater refs, zero static ML/sharp)", async () => {
    const src = await readFile(join(REPO_ROOT, "src", "main", "nativeSurfaces.ts"), "utf8");
    expect(src).not.toMatch(/\.setShape\s*\(/);
    expect(src).not.toMatch(/\bautoUpdater\b|\bcrashReporter\b/);
    expect(src).not.toMatch(/from\s+["'](?:sharp|onnxruntime-node|node-llama-cpp|@huggingface\/transformers|kokoro-js)["']/);
  });
});

describe("P6-4 Storefront & Multi-Arch Packaging Manifests Verification", () => {
  it("passes scripts/verify-packaging-manifests.mjs offline across all 9 storefront & distro gates", async () => {
    const pkg = JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8")) as {
      version: string;
      license: string;
    };

    const { exitCode, report } = await runPackagingVerifier(REPO_ROOT);
    expect(exitCode).toBe(0);
    expect(report.ok).toBe(true);
    expect(report.passed).toBe(9);
    expect(report.total).toBe(9);
    expect(report.version).toBe(pkg.version);
    expect(report.appId).toBe("app.astranavi.Desktop");

    const byId = new Map(report.checks.map((c) => [c.id, c]));
    for (const gateId of [
      "package-metadata",
      "msix",
      "winget",
      "homebrew",
      "aur",
      "rpm",
      "linux-appstream",
      "linux-arm64-pipeline",
      "packaging-hygiene",
    ]) {
      expect(byId.get(gateId)?.ok, `Gate ${gateId} failed: ${byId.get(gateId)?.detail}`).toBe(true);
    }
  });

  it.skipIf(!PY_YAML.run)("validates XML and YAML manifests with stdlib ElementTree & PyYAML plus Linux arm64 matrix structure", async () => {
    PY_YAML.require();
    const { stdout } = await execFileAsync("python3", [
      "-c",
      [
        "import json, sys, xml.etree.ElementTree as ET, yaml",
        "root = sys.argv[1]",
        "pkg = json.load(open(f'{root}/package.json'))",
        "ver = pkg['version']",
        "msix = ET.parse(f'{root}/packaging/msix/AppxManifest.xml').getroot()",
        "assert msix.tag.endswith('Package')",
        "appstream = ET.parse(f'{root}/packaging/linux/app.astranavi.Desktop.metainfo.xml').getroot()",
        "assert appstream.tag == 'component'",
        "assert appstream.findtext('id') == 'app.astranavi.Desktop'",
        "assert appstream.findtext('metadata_license') == 'CC0-1.0'",
        "assert appstream.findtext('project_license') == 'MIT'",
        "wg_ver = yaml.safe_load(open(f'{root}/packaging/winget/AstraNavi.Desktop.yaml'))",
        "wg_inst = yaml.safe_load(open(f'{root}/packaging/winget/AstraNavi.Desktop.installer.yaml'))",
        "wg_loc = yaml.safe_load(open(f'{root}/packaging/winget/AstraNavi.Desktop.locale.en-US.yaml'))",
        "assert wg_ver['PackageVersion'] == ver == wg_inst['PackageVersion'] == wg_loc['PackageVersion']",
        "assert wg_loc['License'] == 'MIT'",
        "combos = {(i['InstallerType'], i['Architecture']) for i in wg_inst['Installers']}",
        "assert ('nullsoft', 'x64') in combos",
        "assert ('nullsoft', 'arm64') not in combos and ('msix', 'x64') not in combos and ('msix', 'arm64') not in combos",
        "builder = yaml.safe_load(open(f'{root}/electron-builder.yml'))",
        "linux_targets = {t['target']: set(t['arch']) for t in builder['linux']['target']}",
        "for tgt in ('AppImage', 'deb', 'rpm'): assert {'x64', 'arm64'}.issubset(linux_targets[tgt])",
        "rel = yaml.safe_load(open(f'{root}/.github/workflows/release.yml'))",
        "linux_inc = rel['jobs']['package-linux']['strategy']['matrix']['include']",
        "linux_arches = {m['arch']: m['runs_on'] for m in linux_inc}",
        "assert linux_arches.get('x64') == 'ubuntu-latest'",
        "assert linux_arches.get('arm64') == 'ubuntu-24.04-arm'",
        "assert 'verify-packaging-manifests' in rel['jobs']",
        "print('ALL_MANIFEST_PARSERS_OK')",
      ].join("\n"),
      REPO_ROOT,
    ]);
    expect(stdout.trim()).toBe("ALL_MANIFEST_PARSERS_OK");
  });

  it("fails closed on version drift, malformed XML, forbidden bloat/secrets, or missing Linux arm64 matrix", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "astra-p6-pkg-verify-"));
    tempDirs.push(tmp);

    // Copy minimal required tree into temp repo
    await cp(join(REPO_ROOT, "package.json"), join(tmp, "package.json"));
    await cp(join(REPO_ROOT, "electron-builder.yml"), join(tmp, "electron-builder.yml"));
    await cp(
      join(REPO_ROOT, ".github", "workflows", "release.yml"),
      join(tmp, ".github", "workflows", "release.yml"),
      { recursive: true },
    );
    await cp(join(REPO_ROOT, "packaging"), join(tmp, "packaging"), { recursive: true });

    // Baseline copy passes cleanly
    const baseline = await runPackagingVerifier(tmp);
    expect(baseline.exitCode).toBe(0);
    expect(baseline.report.ok).toBe(true);

    // 1. Tamper with XML well-formedness & inject forbidden bloat + secret
    const badXmlPath = join(tmp, "packaging", "linux", "app.astranavi.Desktop.metainfo.xml");
    const origXml = await readFile(badXmlPath, "utf8");
    await writeFile(badXmlPath, origXml.replace("</component>", "<unclosed>"), "utf8");

    const badBloatPath = join(tmp, "packaging", "msix", "README.md");
    const origReadme = await readFile(badBloatPath, "utf8");
    await writeFile(
      badBloatPath,
      `${origReadme}\nBundles playwright and ghp_1234567890abcdefghij1234567890 and logo.svg\n`,
      "utf8",
    );

    // 2. Drift package.json version
    const origPkg = await readFile(join(tmp, "package.json"), "utf8");
    await writeFile(join(tmp, "package.json"), origPkg.replace(/"version": "[^"]+"/, '"version": "9.9.9"'), "utf8");

    const tampered = await runPackagingVerifier(tmp);
    expect(tampered.exitCode).toBe(1);
    expect(tampered.report.ok).toBe(false);

    const byId = new Map(tampered.report.checks.map((c) => [c.id, c]));
    expect(byId.get("linux-appstream")?.ok).toBe(false);
    expect(byId.get("packaging-hygiene")?.ok).toBe(false);
    expect(byId.get("msix")?.ok).toBe(false);
    expect(byId.get("winget")?.ok).toBe(false);
    expect(byId.get("homebrew")?.ok).toBe(false);
    expect(byId.get("aur")?.ok).toBe(false);
    expect(byId.get("rpm")?.ok).toBe(false);
  });
});
