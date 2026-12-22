import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CompanionSenses, DEFAULT_AWAY_HYSTERESIS_MS } from "../src/core/companionSenses.ts";
import { normalizedToScreenPoint, screenPointToNormalized } from "../src/core/desktop.ts";
import { Hands } from "../src/core/hands.ts";
import {
  MacOsPlatformAdapter,
  parseMacOsWindowsObject,
  scaleMacOsPointerCoords,
} from "../src/core/platform/macos.ts";
import { parseWin32WindowsJson } from "../src/core/platform/windows.ts";
import { createStartupWindowCoordinator } from "../src/main/bootstrap/mainRuntimeWiring.ts";

const ROOT = join(import.meta.dirname, "..");

describe("Wave B #15: multi-monitor & non-1080p pointer coordinate scaling", () => {
  it("converts pixels <-> normalized coords honoring negative virtual-desktop origins", () => {
    const layout = { width: 3840, height: 1440, originX: -1920, originY: -360 };
    const norm = screenPointToNormalized(0, 360, layout);
    expect(norm.normX).toBeCloseTo(0.5, 6);
    expect(norm.normY).toBeCloseTo(0.5, 6);
    const back = normalizedToScreenPoint(norm.normX, norm.normY, layout);
    expect(back).toEqual({ screenX: 0, screenY: 360 });
  });

  it("propagates originX/originY through Windows and macOS layout parsers and scaleMacOsPointerCoords", () => {
    const winLayout = parseWin32WindowsJson(
      JSON.stringify({
        width: 3840,
        height: 1080,
        originX: -1920,
        originY: -120,
        windows: [],
      }),
    );
    expect(winLayout.width).toBe(3840);
    expect(winLayout.height).toBe(1080);
    expect(winLayout.originX).toBe(-1920);
    expect(winLayout.originY).toBe(-120);

    const macLayout = parseMacOsWindowsObject({
      width: 3456,
      height: 1117,
      originX: -1728,
      originY: 0,
      windows: [],
    });
    expect(macLayout.originX).toBe(-1728);
    expect(macLayout.originY).toBe(0);

    const scaled = scaleMacOsPointerCoords(0.25, 0.5, 3840, 1200, -1920, -120);
    expect(scaled).toEqual({ x: -960, y: 480, normalized: true });
    const absClamped = scaleMacOsPointerCoords(-5000, 9999, 3840, 1200, -1920, -120);
    expect(absClamped).toEqual({ x: -1920, y: 1080, normalized: false });
  });

  it("forwards screenWidth/screenHeight/originX/originY from Hands.pointer to RPC payload", async () => {
    const sent: { op: string; args: Record<string, unknown> }[] = [];
    const hands = Object.create(Hands.prototype) as Hands;
    const fields = hands as unknown as Record<string, unknown>;
    fields["antiCheatGuard"] = null;
    fields["options"] = {};
    fields["ask"] = async (op: string, args: Record<string, unknown>) => {
      sent.push({ op, args });
      return {};
    };
    await hands.pointer(
      0.5,
      0.25,
      { button: "left", clicks: 1 },
      undefined,
      { width: 2560, height: 1440, originX: -1920, originY: -100 },
    );
    expect(sent).toEqual([
      {
        op: "pointer",
        args: {
          x: 0.5,
          y: 0.25,
          button: "left",
          clicks: 1,
          screenWidth: 2560,
          screenHeight: 1440,
          originX: -1920,
          originY: -100,
        },
      },
    ]);
  });

  it("keeps native Linux, Windows, and macOS pointer implementations aligned with virtual-desktop bounds", () => {
    const linuxMain = readFileSync(join(ROOT, "hands/linux-hands-native/src/main.rs"), "utf8");
    expect(linuxMain).toContain("detect_display_geometry");
    expect(linuxMain).toContain("origin_x + (x.clamp(0.0, 1.0) * screen_w).round() as i64");

    const winCs = readFileSync(join(ROOT, "hands/win-hands-native/Program.cs"), "utf8");
    expect(winCs).toContain("int deskX = GetSystemMetrics(76); // SM_XVIRTUALSCREEN");
    expect(winCs).toContain("int deskY = GetSystemMetrics(77); // SM_YVIRTUALSCREEN");
    expect(winCs).toContain("Math.Round(clampedNx * 65535.0)");
    expect(winCs).not.toContain("int px = (int)Math.Round(nx * vw) + vx;");

    const macSwift = readFileSync(
      join(ROOT, "hands/darwin-hands-native/Sources/DarwinHandsCore/MacAccessibility.swift"),
      "utf8",
    );
    expect(macSwift).toContain("let desktopBounds = combinedDisplayBounds()");
    expect(macSwift).toContain("desktopOriginX: Int(desktopBounds.origin.x.rounded())");
  });
});

describe("Wave B #16: Android presence safety & desktop lock-on-away defaults", () => {
  it("defaults CompanionSenses lockOnAway to false and applies 60s hysteresis even to combined away transitions", async () => {
    let clock = 1_733_520_000_000;
    const lockSpy = vi.fn(async () => undefined);
    const defaultSenses = new CompanionSenses({ now: () => clock, lockScreen: lockSpy });
    expect(defaultSenses.presenceSnapshot().lockOnAway).toBe(false);
    expect(DEFAULT_AWAY_HYSTERESIS_MS).toBe(60_000);

    await defaultSenses.updatePresence({ state: "home", source: "wifi", deviceName: "Pixel" });
    const pendingCombined = await defaultSenses.updatePresence({
      state: "away",
      source: "combined",
      deviceName: "Pixel",
    });
    expect(pendingCombined.pendingTransition).toBe(true);
    expect(pendingCombined.changed).toBe(false);
    expect(lockSpy).not.toHaveBeenCalled();

    clock += DEFAULT_AWAY_HYSTERESIS_MS;
    const confirmedAway = await defaultSenses.updatePresence({
      state: "away",
      source: "combined",
      deviceName: "Pixel",
    });
    expect(confirmedAway.changed).toBe(true);
    expect(confirmedAway.state).toBe("away");
    expect(confirmedAway.action).toBe("lock-disabled");
    expect(lockSpy).not.toHaveBeenCalled();
  });

  it("declares ACCESS_BACKGROUND_LOCATION without FOREGROUND_SERVICE and treats unreadable Wi-Fi as unknown", () => {
    const manifest = readFileSync(join(ROOT, "phone-app/AndroidManifest.xml"), "utf8");
    expect(manifest).toContain("android.permission.ACCESS_BACKGROUND_LOCATION");
    expect(manifest).not.toContain("FOREGROUND_SERVICE");

    const presenceJava = readFileSync(
      join(ROOT, "phone-app/java/app/astranavi/station/PresenceMonitorService.java"),
      "utf8",
    );
    expect(presenceJava).toContain("boolean unreadable = ssid.isEmpty() && bssidHash == null;");
    expect(presenceJava).toContain("if (checkWifi && wifiConnected && wifiUnreadable)");
    expect(presenceJava).toContain("if (obs == null)");
    expect(presenceJava).toContain('.put("immediate", forceImmediate);');
    expect(presenceJava).not.toContain("forceImmediate || debounceMs == 0L");

    const storeJava = readFileSync(
      join(ROOT, "phone-app/java/app/astranavi/station/CompanionStateStore.java"),
      "utf8",
    );
    expect(storeJava).toContain("DEFAULT_PRESENCE_DEBOUNCE_MS = 30_000L;");
  });
});

describe("Wave B #17: Windows system master volume uses Core Audio IAudioEndpointVolume", () => {
  it("uses IAudioEndpointVolume COM vtable slots 7/9/14/15 and removes waveOut per-process volume", () => {
    const winCs = readFileSync(join(ROOT, "hands/win-hands-native/Program.cs"), "utf8");
    expect(winCs).toContain('5cdf2c82-841e-4546-9722-0cf74078229a');
    expect(winCs).toContain("GetComMethod<AudioEndpointVolumeSetMasterScalarDelegate>(endpointVolume, 7)");
    expect(winCs).toContain("GetComMethod<AudioEndpointVolumeGetMasterScalarDelegate>(endpointVolume, 9)");
    expect(winCs).toContain("GetComMethod<AudioEndpointVolumeSetMuteDelegate>(endpointVolume, 14)");
    expect(winCs).toContain("GetComMethod<AudioEndpointVolumeGetMuteDelegate>(endpointVolume, 15)");
    expect(winCs).not.toContain("waveOutGetVolume");
    expect(winCs).not.toContain("waveOutSetVolume");
    expect(winCs).not.toContain("new VolumeStateResult(muted ? 0 : 50");
  });
});

describe("Wave B #18: macOS scroll direction contract (positive = down)", () => {
  it("negates positive scroll notches in MacOsPlatformAdapter JXA fallback and Swift helper", async () => {
    const commands: string[][] = [];
    const adapter = new MacOsPlatformAdapter({
      runCommand: async (cmd, args) => {
        commands.push([cmd, ...args]);
        return { stdout: "", stderr: "" };
      },
    });
    await adapter.inputInjector.scroll(3);
    expect(commands).toHaveLength(1);
    expect(commands[0]?.join(" ")).toContain("kCGScrollEventUnitLine, 1, -3)");

    const macSwift = readFileSync(
      join(ROOT, "hands/darwin-hands-native/Sources/DarwinHandsCore/MacAccessibility.swift"),
      "utf8",
    );
    expect(macSwift).toContain("public static func resolveScrollWheelDelta(notches: Int) -> Int32");
    expect(macSwift).toContain("return Int32(-clamped)");
    expect(macSwift).toContain("wheel1: wheelDelta");
  });
});

describe("Wave B #19: iOS local-network ATS exception", () => {
  it("enables NSAllowsLocalNetworking without opening NSAllowsArbitraryLoads", () => {
    const plist = readFileSync(join(ROOT, "ios-app/Info.plist"), "utf8");
    expect(plist).toContain("<key>NSAppTransportSecurity</key>");
    expect(plist).toContain("<key>NSAllowsLocalNetworking</key>");
    expect(plist).not.toContain("NSAllowsArbitraryLoads");
  });
});

describe("Wave B #20: SignPath waits, downloads, validates Zip-Slip, and verifies signatures", () => {
  it("polls SignPath to completion and verifies all targets with zero workflow bypasses", () => {
    const ps1 = readFileSync(join(ROOT, "scripts/sign-windows.ps1"), "utf8");
    expect(ps1).toContain("SigningRequests/$requestId");
    expect(ps1).toContain("isFinalStatus");
    expect(ps1).toContain("signedArtifactLink");
    expect(ps1).toContain("Zip-Slip");
    expect(ps1).toContain("ExtractToFile");
    expect(ps1).toMatch(/if \(\$resolvedProvider -eq "signpath"\)[\s\S]*Invoke-VerifySignature/);

    const releaseYml = readFileSync(join(ROOT, ".github/workflows/release.yml"), "utf8");
    expect(releaseYml).not.toContain("effective_mode != 'signpath'");
    expect(releaseYml).not.toContain('EFFECTIVE_PROVIDER -ne "signpath"');
    expect(releaseYml).not.toContain('& .\\scripts\\sign-windows.ps1 -Provider signpath');
  });
});

describe("Wave B #21: single-instance startup window coordinator prevents orphan windows", () => {
  it("coalesces a 2nd launch during async startup into one window and focuses it once ready", () => {
    let live = false;
    let createCalls = 0;
    let showCalls = 0;
    const coord = createStartupWindowCoordinator({
      hasLiveMainWindow: () => live,
      isLockedEncryption: () => false,
      isQuitting: () => false,
      showWindow: () => {
        showCalls += 1;
      },
    });

    // Simulate second launch arriving 150ms into startup before mainWindow exists
    coord.onSecondInstance();
    expect(createCalls).toBe(0);
    expect(coord.hasPendingFocus()).toBe(true);

    // Startup reaches window creation step
    coord.markStartupWindowReady(({ forceShow }) => {
      createCalls += 1;
      live = true;
      expect(forceShow).toBe(true);
    });
    expect(createCalls).toBe(1);
    expect(showCalls).toBe(1);
    expect(coord.hasPendingFocus()).toBe(false);

    // Another launch after startup focuses existing window without creating a second one
    coord.onSecondInstance();
    expect(createCalls).toBe(1);
    expect(showCalls).toBe(2);
  });

  it("never creates a stage window on second-instance while vault is locked or quitting", () => {
    let live = false;
    let showCalls = 0;
    const lockedCoord = createStartupWindowCoordinator({
      hasLiveMainWindow: () => live,
      isLockedEncryption: () => true,
      isQuitting: () => false,
      showWindow: () => {
        showCalls += 1;
      },
    });
    lockedCoord.onSecondInstance();
    expect(showCalls).toBe(0);
    expect(lockedCoord.hasPendingFocus()).toBe(false);

    live = true;
    lockedCoord.onSecondInstance();
    expect(showCalls).toBe(1);

    const indexSrc = readFileSync(join(ROOT, "src/main/index.ts"), "utf8");
    expect(indexSrc).toContain("if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;");
  });
});
