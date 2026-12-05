import { describe, expect, it } from "vitest";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import {
  isDeicticUtterance,
  sanitizeSpatialText,
  SpatialContextBinder,
} from "../src/core/spatialBinding.ts";

describe("Point-and-Talk Spatial Binding (F7.1)", () => {
  it("captures cursor, window, and AT-SPI element and formats sanitized <pointed_element> context", async () => {
    const binder = new SpatialContextBinder({
      platform: "linux",
      getCursorPosition: async () => ({ x: 420, y: 310 }),
      getWindowAt: async () => ({ id: "0x200", app: "libreoffice-calc", title: "Budget.ods" }),
      getElementAtPoint: async (x, y) => ({
        role: "table_cell",
        name: "Q4 Revenue",
        value: "125000",
        bounds: { x: x - 20, y: y - 10, width: 120, height: 24 },
      }),
    });

    const ctx = await binder.capture({ utterance: "this, but as a table" });
    expect(ctx.coordinates).toEqual({ x: 420, y: 310 });
    expect(ctx.window?.app).toBe("libreoffice-calc");
    expect(ctx.element?.name).toBe("Q4 Revenue");
    expect(isDeicticUtterance("this, but as a table")).toBe(true);
    expect(isDeicticUtterance("what time is it")).toBe(false);

    const xml = binder.formatForPrompt(ctx);
    expect(xml).toContain('<pointed_element untrusted="true"');
    expect(xml).toContain('app="libreoffice-calc"');
    expect(xml).toContain('name="Q4 Revenue"');
    expect(xml).toContain("125000</pointed_element>");
  });

  it("tells words that point at something from words that do not, in each language she speaks", () => {
    // What the pointer is on goes to her only with words that point (src/main/voiceControl.ts),
    // so a language whose pointing words were not known would never send it.
    const pointing = [
      "Read this to me",
      "what's that",
      "put it over here",
      "fix it",
      "これを読んで",
      "それは何？",
      "ここを直して",
      "あれを開いて",
      "この表を要約して",
      "这个是什么",
      "把这里改一下",
      "那是什么意思",
      "读一下这段",
    ];
    const notPointing = [
      "What is the weather tomorrow?",
      "tell me a joke",
      "what time is it",
      "明日の天気は？",
      "冗談を言って",
      "今何時？",
      "明天天气怎么样",
      "讲个笑话",
      "现在几点了",
    ];
    for (const words of pointing) expect(isDeicticUtterance(words), words).toBe(true);
    for (const words of notPointing) expect(isDeicticUtterance(words), words).toBe(false);
  });

  it("sanitizes HTML, control/bidi characters, secrets, password fields, and excluded password apps", async () => {
    expect(sanitizeSpatialText(`<b>Hello</b>\u202e\u0007 ${"x".repeat(400)}`).length).toBeLessThanOrEqual(
      256,
    );
    expect(sanitizeSpatialText("Bearer sk-live-secret-token-1234567890")).not.toContain(
      "sk-live-secret-token-1234567890",
    );

    const passwordBinder = new SpatialContextBinder({
      getCursorPosition: async () => ({ x: 400, y: 300 }),
      getWindowAt: async () => ({ id: "w-kp", app: "KeePassXC", title: "Vault.kdbx" }),
      getElementAtPoint: async () => ({
        role: "password_text",
        name: "Master Password",
        value: "super-secret-pass-99",
      }),
    });
    const kpCtx = await passwordBinder.capture();
    expect(JSON.stringify(kpCtx)).not.toContain("super-secret-pass-99");
    expect(kpCtx.element).toBeNull();
  });

  it("handles stale TTL expiry, NaN rejection, and AT-SPI failure degradation cleanly", async () => {
    let nowMs = 1_000_000;
    const binder = new SpatialContextBinder({
      now: () => nowMs,
      maxAgeMs: 5_000,
      getCursorPosition: async () => ({ x: 100, y: 200 }),
      getWindowAt: async () => ({ id: "win-1", app: "blender", title: "Scene.blend" }),
      getElementAtPoint: async () => {
        throw new Error("AT-SPI unavailable");
      },
    });

    const degradedCtx = await binder.bindAt(100, 200);
    expect(degradedCtx.degraded).toBe(true);
    expect(degradedCtx.element).toBeNull();
    expect(degradedCtx.window?.app).toBe("blender");

    nowMs += 15_000;
    const staleCtx = await binder.bindAt(100, 200, { capturedAtMs: 1_000_000 });
    expect(staleCtx.stale).toBe(true);
    expect(binder.formatForPrompt(staleCtx)).toBe("");

    await expect(binder.bindAt(Number.NaN, 10)).rejects.toThrow(/finite/i);
  });

  it("resolves window pid from adapter.windowManager.layout() when windowAt() omits pid and falls back to adapter.accessibilityTree.controls()", async () => {
    const runnerCalls: { program: string; args: readonly string[] }[] = [];
    const controlCalls: { pid: number; title: string }[] = [];

    const mockAdapter = {
      platform: "linux",
      windowManager: {
        windowAt: async () => ({ id: "w-calc", app: "libreoffice-calc", title: "Budget.ods" }),
        layout: async () => ({
          width: 1920,
          height: 1080,
          windows: [
            {
              id: "w-other",
              app: "firefox",
              title: "Docs",
              pid: 1111,
              active: false,
              minimized: false,
              fullScreen: false,
              dialog: false,
              x: 0,
              y: 0,
              width: 800,
              height: 600,
            },
            {
              id: "w-calc",
              app: "libreoffice-calc",
              title: "Budget.ods",
              pid: 4242,
              active: true,
              minimized: false,
              fullScreen: false,
              dialog: false,
              x: 100,
              y: 100,
              width: 900,
              height: 700,
            },
          ],
        }),
      },
      accessibilityTree: {
        controls: async (target: { pid: number; title: string }) => {
          controlCalls.push(target);
          return {
            window: "Budget.ods",
            more: 0,
            text: [],
            controls: [
              {
                n: 1,
                kind: "button",
                name: "Sum Column",
                value: "42",
                rect: { x: 400, y: 280, width: 120, height: 40 },
              },
            ],
          };
        },
      },
    } as unknown as PlatformAdapter;

    const binder = new SpatialContextBinder({
      platform: "linux",
      adapter: mockAdapter,
      getCursorPosition: async () => ({ x: 450, y: 300 }),
      runner: async (program, args) => {
        runnerCalls.push({ program, args });
        return "null";
      },
    });

    const ctx = await binder.capture({ utterance: "explain this" });
    expect(ctx.window?.pid).toBe(4242);
    expect(ctx.degraded).toBe(false);
    expect(ctx.element?.role).toBe("button");
    expect(ctx.element?.name).toBe("Sum Column");
    expect(ctx.element?.value).toBe("42");

    // AT-SPI point script received resolved pid, app name, and window title
    expect(runnerCalls).toHaveLength(1);
    expect(runnerCalls[0]?.args.slice(3)).toEqual(["450", "300", "4242", "libreoffice-calc", "Budget.ods"]);
    expect(runnerCalls[0]?.args[2]).toContain("frame_contains_point");
    expect(runnerCalls[0]?.args[2]).toContain("frame_matches_title");

    // adapter.accessibilityTree.controls fallback received resolved pid + title
    expect(controlCalls).toEqual([{ pid: 4242, title: "Budget.ods" }]);
  });
});
