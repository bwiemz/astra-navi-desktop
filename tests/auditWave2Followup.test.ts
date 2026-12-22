import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import { CompanionSenses } from "../src/core/companionSenses.ts";
import { ConfigSchema } from "../src/core/config.ts";
import type { DesktopLayout } from "../src/core/desktop.ts";
import type { Hands } from "../src/core/hands.ts";
import { createHandsTools } from "../src/core/handsTools.ts";
import { TOOLS } from "../src/core/permissions.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import {
  MacOsPlatformAdapter,
  scaleMacOsPointerCoords,
} from "../src/core/platform/macos.ts";
import { Sight } from "../src/core/sight.ts";
import type { HybridVisualGrounder } from "../src/core/visualGrounder.ts";

const ROOT = join(import.meta.dirname, "..");
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("Wave 2 follow-up #4: presenceLockOnAway live opt-in & Android two-step background location", () => {
  it("defaults presenceLockOnAway off and drives CompanionSenses live without hardcoding false", async () => {
    const defaults = ConfigSchema.parse({});
    expect(defaults.presenceLockOnAway).toBe(false);

    let cfgLockOnAway = defaults.presenceLockOnAway;
    const senses = new CompanionSenses({
      getLockOnAway: () => cfgLockOnAway,
      lockDryRun: true,
      awayHysteresisMs: 0,
      lockCooldownMs: 0,
      platform: "linux",
    });

    expect(senses.presenceSnapshot().lockOnAway).toBe(false);
    const offRes = await senses.updatePresence({ state: "away", source: "bluetooth", deviceName: "Phone" });
    expect(offRes.action).toBe("lock-disabled");

    cfgLockOnAway = true;
    expect(senses.presenceSnapshot().lockOnAway).toBe(true);
    await senses.updatePresence({ state: "home", source: "bluetooth", deviceName: "Phone" });
    const onRes = await senses.updatePresence({ state: "away", source: "bluetooth", deviceName: "Phone" });
    expect(onRes.action).toBe("lock-dry-run");
    expect(senses.lockAudit().length).toBeGreaterThanOrEqual(1);

    cfgLockOnAway = false;
    await senses.updatePresence({ state: "home", source: "bluetooth", deviceName: "Phone" });
    const backOffRes = await senses.updatePresence({ state: "away", source: "bluetooth", deviceName: "Phone" });
    expect(backOffRes.action).toBe("lock-disabled");
  });

  it("requests ACCESS_BACKGROUND_LOCATION separately after ACCESS_FINE_LOCATION on Android 10+", () => {
    const java = readFileSync(
      join(ROOT, "phone-app/java/app/astranavi/station/MainActivity.java"),
      "utf8",
    );
    expect(java).toContain("REQ_PRESENCE_BACKGROUND_LOCATION = 108");
    expect(java).toContain("Build.VERSION.SDK_INT < Build.VERSION_CODES.Q");
    expect(java).toContain("maybeRequestBackgroundLocationForPresence()");
    // Ensure ACCESS_BACKGROUND_LOCATION is NEVER requested inside the same array as ACCESS_FINE_LOCATION.
    const applyBlock = java.slice(
      java.indexOf("void applyPresenceConfigNow("),
      java.indexOf("PresenceMonitorService.checkNow(this);", java.indexOf("void applyPresenceConfigNow(")),
    );
    expect(applyBlock).toContain("ACCESS_FINE_LOCATION");
    expect(applyBlock).not.toContain("ACCESS_BACKGROUND_LOCATION");
    const resultBlock = java.slice(
      java.indexOf("} else if (requestCode == REQ_PRESENCE_PERMS) {"),
      java.indexOf("protected void onActivityResult("),
    );
    expect(resultBlock).toContain("maybeRequestBackgroundLocationForPresence()");
    expect(resultBlock).toContain("REQ_PRESENCE_BACKGROUND_LOCATION");
  });
});

describe("Wave 2 follow-up #5: negative/offset monitor origin across click, scroll, and groundTargetInWindow", () => {
  it("normalizes findOnScreen region, inWindow check, and scroll pointer against virtual-desktop originX/originY", async () => {
    const layout: DesktopLayout = {
      width: 3840,
      height: 2160,
      originX: -1920,
      originY: -1080,
      windows: [
        {
          id: "w-left",
          pid: 4242,
          app: "Notes",
          title: "Scratchpad",
          x: -1600,
          y: -900,
          width: 800,
          height: 600,
          active: true,
          minimized: false,
          fullScreen: false,
          dialog: false,
        },
      ],
    };

    const pointerCalls: Array<{
      x: number;
      y: number;
      click: unknown;
      screen: unknown;
    }> = [];
    const seenRegions: Array<{ left: number; top: number; width: number; height: number }> = [];

    const adapter = {
      platform: "win32",
      windowManager: {
        layout: vi.fn(async () => layout),
        windowAt: vi.fn(async (x: number, y: number) => ({
          id: "w-left",
          pid: 4242,
          app: "Notes",
          title: "Scratchpad",
          x: -1600,
          y: -900,
          width: 800,
          height: 600,
          dialog: false,
          at: { x, y },
        })),
        act: vi.fn(async () => ({ ok: true })),
      },
      accessibilityTree: {
        controls: vi.fn(async () => ({ window: "Scratchpad", controls: [], more: 0, text: [] })),
        press: vi.fn(async () => ({ kind: "button", name: "Save" })),
        fill: vi.fn(async () => ({ field: "", now: "" })),
        read: vi.fn(async () => ({ window: "Scratchpad", text: [] })),
      },
      inputInjector: {
        pointer: vi.fn(async (x: number, y: number, click?: unknown, screen?: unknown) => {
          pointerCalls.push({ x, y, click, screen });
        }),
        keys: vi.fn(async () => undefined),
        type: vi.fn(async () => undefined),
        scroll: vi.fn(async () => undefined),
      },
    } as unknown as PlatformAdapter;

    // Button center is at (-1200, -600) => normX = (-1200 - -1920)/3840 = 720/3840 = 0.1875, normY = 480/2160
    const targetNormX = (-1200 - -1920) / 3840;
    const targetNormY = (-600 - -1080) / 2160;
    const sightMock = {
      findOnScreen: vi.fn(async (_phrase: string, _sig: unknown, region: { left: number; top: number; width: number; height: number }) => {
        seenRegions.push(region);
        return [{ text: "Save", line: "Save", near: "Save", x: targetNormX, y: targetNormY }];
      }),
    } as unknown as Sight;

    const host: ToolHost = {
      policy: () => ({
        workspace: ROOT,
        home: ROOT,
        readOutsideText: false,
        windows: async () => layout.windows,
        ownApps: [],
      }),
      memory: undefined as never,
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      signal: () => undefined,
      activity: () => undefined,
      ran: () => undefined,
      audit: () => undefined,
      ask: async () => true,
      step: () => 1,
    };

    const tools = createHandsTools(host, {
      adapter,
      hands: {} as Hands,
      sight: sightMock,
      scriptDir: ROOT,
      ownApps: [],
    });
    const operateFn = tools[TOOLS.operate]?.handler as
      | ((input: Record<string, unknown>) => Promise<string>)
      | undefined;
    if (!operateFn) throw new Error("Missing operate tool handler");
    const operate = operateFn;

    const clickOut = await operate({
      action: "click",
      window: "Scratchpad",
      name: "Save",
    });
    expect(clickOut).toContain('Clicked on "Save"');
    expect(seenRegions[0]?.left).toBeCloseTo(320 / 3840, 5);
    expect(seenRegions[0]?.top).toBeCloseTo(180 / 2160, 5);
    expect(pointerCalls[0]?.x).toBeCloseTo(targetNormX, 5);
    expect(pointerCalls[0]?.y).toBeCloseTo(targetNormY, 5);
    expect(pointerCalls[0]?.screen).toEqual({
      width: 3840,
      height: 2160,
      originX: -1920,
      originY: -1080,
    });

    pointerCalls.length = 0;
    const scrollOut = await operate({
      action: "scroll",
      window: "Scratchpad",
      amount: 3,
    });
    expect(scrollOut).toContain("Scrolled down");
    expect(pointerCalls[0]?.x).toBeCloseTo(targetNormX, 5);
    expect(pointerCalls[0]?.y).toBeCloseTo(targetNormY, 5);
    expect(pointerCalls[0]?.screen).toEqual({
      width: 3840,
      height: 2160,
      originX: -1920,
      originY: -1080,
    });
  });

  it("crops and returns virtual-desktop coordinates with negative originX/originY in Sight.groundTargetInWindow", async () => {
    const dir = await makeTemp("astra-sight-origin-");
    const adapter = {
      platform: "win32",
      screenCapture: {
        captureWindow: async () => undefined,
        captureScreen: async (outPath: string) => {
          await sharp({
            create: {
              width: 384,
              height: 216,
              channels: 4,
              background: { r: 20, g: 40, b: 80, alpha: 1 },
            },
          })
            .png()
            .toFile(outPath);
        },
      },
    } as unknown as PlatformAdapter;

    let capturedCropSize: { width: number; height: number } | null = null;
    const grounder = {
      groundElement: vi.fn(async (req: { imageSize: { width: number; height: number } }) => {
        capturedCropSize = req.imageSize;
        return {
          grounded: true,
          coordinate: { x: req.imageSize.width / 2, y: req.imageSize.height / 2, confidence: 0.99 },
          modelUsed: "test-grounder",
          usedFallbackModel: false,
          reason: "centered",
        };
      }),
    } as unknown as HybridVisualGrounder;

    const sight = new Sight(dir, dir, { adapter, visualGrounder: grounder });
    const res = await sight.groundTargetInWindow({
      window: { x: -1600, y: -900, width: 800, height: 600, title: "Canvas", app: "Paint" },
      desktop: { width: 3840, height: 2160, originX: -1920, originY: -1080 },
      controls: [],
      targetDescription: "center button",
    });

    expect(res.grounded).toBe(true);
    expect(capturedCropSize).toEqual({ width: 80, height: 60 });
    expect(res.coordinate?.x).toBe(-1200);
    expect(res.coordinate?.y).toBe(-600);
    expect(res.coordinate?.normX).toBeCloseTo(720 / 3840, 3);
    expect(res.coordinate?.normY).toBeCloseTo(480 / 2160, 3);
  });
});

describe("Wave 2 follow-up #6: macOS multi-display captureScreen matches combined display bounds", () => {
  it("passes -R originX,originY,width,height to screencapture matching scaleMacOsPointerCoords", async () => {
    const calls: Array<{ cmd: string; args: readonly string[] }> = [];
    const adapter = new MacOsPlatformAdapter({
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === "osascript") {
          return {
            stdout: JSON.stringify({
              width: 3648,
              height: 1117,
              originX: -1920,
              originY: 0,
              windows: [],
            }),
            stderr: "",
          };
        }
        return { stdout: "", stderr: "" };
      },
    });

    await adapter.screenCapture.captureScreen("/tmp/astra-mac-combined.png");
    const sc = calls.find((c) => c.cmd === "screencapture");
    expect(sc).toBeDefined();
    expect(sc?.args).toEqual([
      "-x",
      "-t",
      "png",
      "-R",
      "-1920,0,3648,1117",
      "/tmp/astra-mac-combined.png",
    ]);

    const mid = scaleMacOsPointerCoords(0.5, 0.5, 3648, 1117, -1920, 0);
    expect(mid.x).toBe(-96);
    expect(mid.y).toBe(559);
  });
});

describe("Wave 2 follow-up #7: ios-app/project.yml preserves Info.plist properties", () => {
  it("mirrors every critical Info.plist key including NSAllowsLocalNetworking in project.yml", () => {
    const projectYml = readFileSync(join(ROOT, "ios-app/project.yml"), "utf8");
    const infoPlist = readFileSync(join(ROOT, "ios-app/Info.plist"), "utf8");

    const requiredKeys = [
      "NSAppTransportSecurity",
      "NSAllowsLocalNetworking",
      "NSLocalNetworkUsageDescription",
      "NSBonjourServices",
      "_astranavi._tcp",
      "CFBundleURLTypes",
      "astrastation",
      "astranavi",
      "LSRequiresIPhoneOS",
      "NSFaceIDUsageDescription",
      "NSCameraUsageDescription",
      "NSMicrophoneUsageDescription",
      "NSBluetoothAlwaysUsageDescription",
      "NSLocationWhenInUseUsageDescription",
      "NSSupportsLiveActivities",
      "NSSupportsLiveActivitiesFrequentUpdates",
      "UILaunchScreen",
    ];
    for (const key of requiredKeys) {
      expect(infoPlist, `Info.plist missing ${key}`).toContain(key);
      expect(projectYml, `project.yml missing ${key}`).toContain(key);
    }
    expect(projectYml).toMatch(/NSAppTransportSecurity:\s*\n\s*NSAllowsLocalNetworking:\s*true/);
  });
});
