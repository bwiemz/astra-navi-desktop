import { createServer as createHttpServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import sharp from "sharp";
import type { ToolHost } from "../src/core/agentTools.ts";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import type { Hands } from "../src/core/hands.ts";
import { createHandsTools } from "../src/core/handsTools.ts";
import type { McpHub } from "../src/core/mcpClient.ts";
import { MemoryStore } from "../src/core/memory.ts";
import type { PlatformAdapter } from "../src/core/platform/adapter.ts";
import {
  decodeNativeMessages,
  EditorLspBridge,
  encodeLspMessage,
  decodeLspMessages,
  encodeNativeMessage,
  McpSemanticBridge,
  NativeBrowserDomClient,
  PipeWireAudioBridge,
  SemanticResolver,
  type PriorityTier,
} from "../src/core/semanticBridge.ts";
import { Sight } from "../src/core/sight.ts";
import { buildAccessibilityTreeContext, HybridVisualGrounder } from "../src/core/visualGrounder.ts";
import { listenLocal, localIpcPath } from "./helpers/localIpc.ts";

const tempDirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeToolHost(
  workspace: string,
  windowsFn?: () => Promise<{ id: string; app: string; title: string; pid: number; active: boolean; minimized: boolean; fullScreen: boolean; dialog: boolean; order: number; x: number; y: number; width: number; height: number }[]>,
): { host: ToolHost; outsideTextCalls: number } {
  const state = { outsideTextCalls: 0, steps: 0 };
  const host: ToolHost = {
    ask: async () => true,
    noteOutsideText: () => {
      state.outsideTextCalls += 1;
    },
    noteChange: () => undefined,
    learnAddresses: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    step: () => {
      state.steps += 1;
      return state.steps;
    },
    memory: new MemoryStore(join(workspace, "memory.json")),
    policy: () => ({
      workspace,
      home: workspace,
      privateDirs: [],
      handsOff: false,
      maySeeScreen: true,
      ownApps: ["ai-chan-desktop"],
      ...(windowsFn ? { windows: windowsFn } : {}),
    }),
    signal: () => new AbortController().signal,
  };
  return {
    host,
    get outsideTextCalls() {
      return state.outsideTextCalls;
    },
  };
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("F3.1 Strict Priority Seeing & Acting", () => {
  it("SemanticResolver.resolveTarget short-circuits strictly in order os_api -> connector_mcp -> accessibility -> screenshot", async () => {
    const resolver = new SemanticResolver();

    const calls: PriorityTier[] = [];
    const osHit = await resolver.resolveTarget({
      action: "click",
      target: "Save",
      osApi: async () => {
        calls.push("os_api");
        return { via: "os" };
      },
      connectorMcp: async () => {
        calls.push("connector_mcp");
        return { via: "mcp" };
      },
      accessibility: async () => {
        calls.push("accessibility");
        return { via: "a11y" };
      },
      screenshot: async () => {
        calls.push("screenshot");
        return { via: "screen" };
      },
    });
    expect(osHit.ok).toBe(true);
    expect(osHit.tier).toBe("os_api");
    expect(calls).toEqual(["os_api"]);
    expect(osHit.trace.map((t) => [t.tier, t.status])).toEqual([["os_api", "hit"]]);

    calls.length = 0;
    const mcpHit = await resolver.resolveTarget<unknown>({
      action: "inspect",
      target: "Editor",
      osApi: async () => {
        calls.push("os_api");
        return null;
      },
      connectorMcp: async () => {
        calls.push("connector_mcp");
        return { diagnostics: [] };
      },
      accessibility: async () => {
        calls.push("accessibility");
        return { controls: [] };
      },
      screenshot: async () => {
        calls.push("screenshot");
        return { pixels: true };
      },
    });
    expect(mcpHit.ok).toBe(true);
    expect(mcpHit.tier).toBe("connector_mcp");
    expect(calls).toEqual(["os_api", "connector_mcp"]);

    calls.length = 0;
    const a11yHit = await resolver.resolveTarget<unknown>({
      action: "click",
      target: "OK",
      osApi: async () => {
        calls.push("os_api");
        return null;
      },
      connectorMcp: async () => {
        calls.push("connector_mcp");
        return null;
      },
      accessibility: async () => {
        calls.push("accessibility");
        return { control: "OK" };
      },
      screenshot: async () => {
        calls.push("screenshot");
        return { x: 1, y: 2 };
      },
    });
    expect(a11yHit.ok).toBe(true);
    expect(a11yHit.tier).toBe("accessibility");
    expect(calls).toEqual(["os_api", "connector_mcp", "accessibility"]);

    const screenFallback = await resolver.resolveTarget({
      action: "click",
      target: "CanvasButton",
      osApi: async () => null,
      connectorMcp: async () => {
        throw new Error("bridge offline");
      },
      accessibility: async () => null,
      screenshot: async () => ({ x: 50, y: 80 }),
    });
    expect(screenFallback.ok).toBe(true);
    expect(screenFallback.tier).toBe("screenshot");
    expect(screenFallback.outsideTextTainted).toBe(true);

    const allFail = await resolver.resolveTarget({
      action: "click",
      target: "Missing",
      osApi: async () => null,
      connectorMcp: async () => null,
      accessibility: async () => null,
      screenshot: async () => null,
    });
    expect(allFail.ok).toBe(false);
    expect(allFail.tier).toBeNull();
    expect(allFail.target).toBeNull();

    await expect(
      resolver.resolveTarget({
        action: "click",
        target: "X",
        allowedTiers: ["invalid_tier" as PriorityTier],
      }),
    ).rejects.toThrow(/Unknown priority tier/i);
  });

  it("Sight.groundTargetInWindow skips screenshot & HTTP calls when OS accessibility already exposes the labeled control", async () => {
    const dir = await makeTempDir("astra-f31-sight-");
    let httpCalls = 0;
    const server = createHttpServer((_req, res) => {
      httpCalls += 1;
      const body = JSON.stringify({
        choices: [{ message: { content: '{"x":500,"y":500,"confidence":0.95}' } }],
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(body);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP port");

    const captureScreen = vi.fn(async (outPath: string) => {
      const png = await sharp({
        create: { width: 800, height: 600, channels: 4, background: { r: 20, g: 30, b: 40, alpha: 1 } },
      })
        .png()
        .toBuffer();
      const { writeFile } = await import("node:fs/promises");
      await writeFile(outPath, png);
    });

    const adapter = {
      screenCapture: { captureScreen },
    } as unknown as PlatformAdapter;

    const grounder = new HybridVisualGrounder({
      primary: { model: "ui-tars-1.5-7b", endpointUrl: `http://127.0.0.1:${addr.port}` },
    });
    const sight = new Sight(dir, dir, { adapter, visualGrounder: grounder });

    const skipped = await sight.groundTargetInWindow({
      window: { x: 100, y: 100, width: 400, height: 300, app: "app", title: "App" },
      desktop: { width: 800, height: 600 },
      controls: [{ n: 1, kind: "button", name: "Export Render" }],
      targetDescription: "Export Render",
    });
    expect(skipped.skippedScreenshot).toBe(true);
    expect(skipped.grounded).toBe(false);
    expect(captureScreen).not.toHaveBeenCalled();
    expect(httpCalls).toBe(0);

    const grounded = await sight.groundTargetInWindow({
      window: { x: 100, y: 100, width: 400, height: 300, app: "blender", title: "Viewport" },
      desktop: { width: 800, height: 600 },
      controls: [],
      targetDescription: "Export Icon",
    });
    expect(grounded.skippedScreenshot).toBe(false);
    expect(grounded.grounded).toBe(true);
    expect(grounded.outsideTextTainted).toBe(true);
    expect(captureScreen).toHaveBeenCalledTimes(1);
    expect(httpCalls).toBe(1);
    // Window [100..500, 100..400] centered at (500, 500) normalized-1000 => abs (300, 250) on 800x600 => (0.375, 0.4167)
    expect(grounded.coordinate?.normX).toBeCloseTo(0.375, 2);
    expect(grounded.coordinate?.normY).toBeCloseTo(0.4167, 2);
  });

  it("DesktopTools look_at_screen & sound route OS API -> LSP/DOM/MCP -> Accessibility before ever capturing a screenshot", async () => {
    const dir = await makeTempDir("astra-f31-desktop-");
    const { host } = makeToolHost(dir);

    const lsp = new EditorLspBridge();
    const state = { buf: Buffer.alloc(0) };
    const framed = encodeLspMessage({
      jsonrpc: "2.0",
      method: "textDocument/publishDiagnostics",
      params: {
        uri: "file:///workspace/index.ts",
        diagnostics: [{ range: { start: { line: 4 } }, severity: 1, message: "Type error" }],
      },
    });
    for (const msg of decodeLspMessages(framed, state)) {
      lsp.ingestNotification(msg as Record<string, unknown>);
    }

    // A named pipe on Windows: a socket file's path there never listens, and the test hung.
    const domSock = localIpcPath(dir, "dom");
    const domServer = createNetServer((conn) => {
      conn.on("data", (chunk: Buffer) => {
        const { messages } = decodeNativeMessages(chunk);
        for (const msg of messages as { id: string; action: string; url?: string }[]) {
          conn.write(
            encodeNativeMessage({
              id: msg.id,
              ok: true,
              data: {
                url: msg.url,
                title: "Docs Page",
                articleText: "Native DOM content without screenshot",
              },
            }),
          );
        }
      });
    });
    await listenLocal(domServer, domSock);
    cleanups.push(() => new Promise<void>((resolve) => domServer.close(() => resolve())));

    const browserDom = new NativeBrowserDomClient({
      allowlist: () => ["https://docs.example.org"],
      socketPath: () => domSock,
    });

    const pipeWireCalls: { program: string; args: readonly string[] }[] = [];
    const pipeWire = new PipeWireAudioBridge(async (program, args) => {
      pipeWireCalls.push({ program, args });
      return JSON.stringify([
        {
          id: 42,
          type: "PipeWire:Interface:Node",
          info: { props: { "node.name": "alsa_sink", "application.name": "Speakers", "media.class": "Audio/Sink" } },
        },
      ]);
    });

    const lookAtWindowWithSom = vi.fn(async () => ({
      description: "Fallback screenshot",
      text: "pixel text",
      marks: [],
      ocrMs: 5,
      engine: "tesseract" as const,
    }));
    const lookAtScreen = vi.fn(async () => ({ description: "Whole screen", text: "" }));
    const sight = { lookAtWindowWithSom, lookAtScreen } as unknown as Sight;

    let activeApp = "vscode";
    let activeTitle = "index.ts - vscode";
    let a11yControls = [{ n: 1, kind: "button", name: "Submit" }];
    let a11yText = ["Submit"];

    const adapter = {
      windowManager: {
        layout: async () => ({
          width: 1920,
          height: 1080,
          windows: [
            { id: "w1", app: activeApp, title: activeTitle, pid: 123, x: 0, y: 0, width: 1000, height: 800, active: true, minimized: false },
          ],
        }),
        act: async () => true,
        windowAt: async () => ({ id: "w1", app: activeApp, title: activeTitle }),
        lockScreen: async () => undefined,
      },
      accessibilityTree: {
        controls: async () => ({ controls: a11yControls, text: a11yText, more: 0 }),
      },
    } as unknown as PlatformAdapter;

    const resolvedTiers: PriorityTier[] = [];
    const tools = createDesktopTools(host, {
      sight,
      adapter,
      scriptDir: dir,
      semanticResolver: new SemanticResolver(),
      pipeWire,
      editorLsp: lsp,
      browserDom,
      activeBrowserUrl: (w) => (w.app === "firefox" ? "https://docs.example.org/spec" : null),
      onTierResolved: (ev) => resolvedTiers.push(ev.tier),
    });

    const lookFn = tools["look_at_screen"];
    const soundFn = tools["sound"];
    if (!lookFn || !soundFn) throw new Error("Expected look_at_screen and sound tools");

    // 1. OS API (PipeWire audio graph)
    const pwRes = await lookFn.handler({ window: "pipewire audio" });
    expect(pwRes).toContain("PipeWire OS API");
    expect(lookAtWindowWithSom).not.toHaveBeenCalled();

    // 2. Connector LSP
    const lspRes = await lookFn.handler({ window: "vscode" });
    expect(lspRes).toContain("Type error");
    expect(lookAtWindowWithSom).not.toHaveBeenCalled();

    // 3. Connector Browser DOM
    activeApp = "firefox";
    activeTitle = "Docs - Firefox";
    const domRes = await lookFn.handler({});
    expect(domRes).toContain("Native DOM content without screenshot");
    expect(lookAtWindowWithSom).not.toHaveBeenCalled();

    // 4. Accessibility tree
    activeApp = "gedit";
    activeTitle = "Notes";
    const a11yRes = await lookFn.handler({});
    expect(a11yRes).toContain("accessibility tree");
    expect(a11yRes).toContain('button "Submit"');
    expect(lookAtWindowWithSom).not.toHaveBeenCalled();

    // 5. Screenshot last resort (opaque canvas with 0 controls & 0 text)
    a11yControls = [];
    a11yText = [];
    const screenRes = await lookFn.handler({});
    expect(screenRes).toContain("Fallback screenshot");
    expect(lookAtWindowWithSom).toHaveBeenCalledTimes(1);

    expect(resolvedTiers).toEqual([
      "os_api",
      "connector_mcp",
      "connector_mcp",
      "accessibility",
      "screenshot",
    ]);

    // Sound tool via PipeWire
    const volRes = await soundFn.handler({ action: "set_volume", level: 75 });
    expect(volRes).toContain("75%");
    expect(pipeWireCalls).toContainEqual({ program: "wpctl", args: ["set-volume", "42", "75%"] });
  });

  it("HandsTools operate resolves click via MCP / Accessibility first before screenshot + HybridVisualGrounder", async () => {
    const dir = await makeTempDir("astra-f31-hands-");
    const winList = [
      { id: "w1", app: "notes", title: "Notes", pid: 10, x: 0, y: 0, width: 800, height: 600, active: true, minimized: false, fullScreen: false, dialog: false, order: 1 },
    ];
    const hostWrap = makeToolHost(dir, async () => winList);
    const pressCalls: string[] = [];
    const pointerCalls: { x: number; y: number }[] = [];

    const mockHub = {
      listPrefixedTools: () => [
        { fullName: "mcp:figma.export", serverId: "figma", tool: { description: "Export" } },
      ],
      listServers: () => ["figma"],
      callPrefixedTool: async (name: string) => ({
        isError: false,
        content: [{ type: "text", text: `MCP executed ${name}` }],
      }),
    } as unknown as McpHub;
    const mcpBridge = new McpSemanticBridge(mockHub);

    let controlsList = [{ n: 1, kind: "button", name: "Publish" }];
    const adapter = {
      windowManager: {
        layout: async () => ({
          width: 1000,
          height: 800,
          windows: [
            { id: "w1", app: "notes", title: "Notes", pid: 10, x: 0, y: 0, width: 800, height: 600, active: true, minimized: false },
          ],
        }),
        act: async () => true,
        windowAt: async () => ({ id: "w1", app: "notes", title: "Notes" }),
      },
      accessibilityTree: {
        controls: async () => ({ controls: controlsList, text: [], more: 0 }),
        press: async (_w: unknown, c: { name?: string }) => {
          pressCalls.push(c.name ?? "");
          return { kind: "button", name: c.name ?? "" };
        },
        fill: async () => ({ field: "", now: "" }),
      },
      inputInjector: {
        pointer: async (x: number, y: number) => {
          pointerCalls.push({ x, y });
        },
        keys: async () => undefined,
        scroll: async () => undefined,
        type: async () => undefined,
      },
      screenCapture: {
        captureScreen: async (outPath: string) => {
          const png = await sharp({
            create: { width: 1000, height: 800, channels: 4, background: { r: 10, g: 10, b: 10, alpha: 1 } },
          })
            .png()
            .toBuffer();
          const { writeFile } = await import("node:fs/promises");
          await writeFile(outPath, png);
        },
      },
    } as unknown as PlatformAdapter;

    const findOnScreen = vi.fn(async () => []);
    const sight = new Sight(dir, dir, { adapter });
    sight.findOnScreen = findOnScreen;

    const server = createHttpServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content: '{"x":250,"y":500,"confidence":0.9}' } }],
        }),
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP port");

    const visualGrounder = new HybridVisualGrounder({
      primary: { model: "ui-tars-1.5-7b", endpointUrl: `http://127.0.0.1:${addr.port}` },
    });

    const tiers: PriorityTier[] = [];
    const handsTools = createHandsTools(hostWrap.host, {
      hands: {} as Hands,
      adapter,
      sight,
      scriptDir: dir,
      ownApps: ["ai-chan-desktop"],
      semanticResolver: new SemanticResolver(),
      mcpBridge,
      visualGrounder,
      onTierResolved: (ev) => tiers.push(ev.tier),
    });

    const operate = handsTools["operate"];
    if (!operate) throw new Error("Expected operate tool");

    // 1. Accessibility hit (0 screenshots, 0 OCR, 0 grounder HTTP)
    const a11yClick = await operate.handler({ action: "click", name: "Publish" });
    expect(a11yClick).toContain('Pressed the button "Publish"');
    expect(pressCalls).toEqual(["Publish"]);
    expect(findOnScreen).not.toHaveBeenCalled();

    // 2. Opaque canvas fallback to HybridVisualGrounder
    controlsList = [];
    const groundClick = await operate.handler({ action: "click", name: "Opaque Icon" });
    expect(groundClick).toContain("visual grounder");
    expect(pointerCalls).toHaveLength(1);
    expect(hostWrap.outsideTextCalls).toBeGreaterThan(0);
    expect(tiers).toEqual(["accessibility", "screenshot"]);
  });

  it("enforces single screenshot fallback, routes double/right clicks via SemanticResolver with taint, matches short queries, and resolves MCP server/app names", async () => {
    const dir = await makeTempDir("astra-f31-regressions-");

    // 1. buildAccessibilityTreeContext short-query word boundary matching
    const shortMatch = buildAccessibilityTreeContext([{ name: "Pay $500 now" }], "Pay");
    expect(shortMatch.hasMatchingLabeledElement).toBe(true);
    const singleCharNoMatch = buildAccessibilityTreeContext([{ name: "Save" }], "a");
    expect(singleCharNoMatch.hasMatchingLabeledElement).toBe(false);

    // 2. McpSemanticBridge supports & resolveTool
    const mcpCalls: { tool: string; args: Record<string, unknown> }[] = [];
    const mockHub = {
      listPrefixedTools: () => [
        {
          fullName: "mcp:figma.inspect_canvas",
          serverId: "figma",
          tool: { name: "inspect_canvas", description: "Inspect", annotations: { readOnlyHint: true } },
        },
        {
          fullName: "mcp:figma.click_node",
          serverId: "figma",
          tool: { name: "click_node", description: "Click" },
        },
        {
          fullName: "mcp:filesystem.read_file",
          serverId: "filesystem",
          tool: { name: "read_file", description: "Read", annotations: { readOnlyHint: true } },
        },
      ],
      listServers: () => ["figma", "filesystem"],
      callPrefixedTool: async (tool: string, args: Record<string, unknown>) => {
        mcpCalls.push({ tool, args });
        return { isError: false, content: [{ type: "text", text: `ok:${tool}` }] };
      },
    } as unknown as McpHub;
    const mcpBridge = new McpSemanticBridge(mockHub);
    expect(mcpBridge.supports("figma")).toBe(true);
    expect(mcpBridge.supports("org.desktop.figma")).toBe(true);
    expect(mcpBridge.supports("filesystem.read_file")).toBe(true);
    expect(mcpBridge.supports("filesystem.nonexistent")).toBe(false);
    expect(mcpBridge.resolveTool("figma", "inspect")).toBe("mcp:figma.inspect_canvas");
    expect(mcpBridge.resolveTool("figma", "click")).toBe("mcp:figma.click_node");

    // 3. DesktopTools.look_at_screen calls screenshot fallback at most ONCE when it throws
    const hostA = makeToolHost(dir);
    const throwingScreen = vi.fn(async () => {
      throw new Error("capture failed");
    });
    const desktopTools = createDesktopTools(hostA.host, {
      sight: { lookAtWindowWithSom: throwingScreen, lookAtScreen: throwingScreen } as unknown as Sight,
      adapter: {
        windowManager: {
          layout: async () => ({
            width: 800,
            height: 600,
            windows: [{ id: "w1", app: "unknown", title: "Canvas", pid: 1, x: 0, y: 0, width: 800, height: 600, active: true, minimized: false }],
          }),
          act: async () => true,
          windowAt: async () => ({ id: "w1", app: "unknown", title: "Canvas" }),
          lockScreen: async () => undefined,
        },
        accessibilityTree: {
          controls: async () => ({ controls: [], text: [], more: 0 }),
        },
      } as unknown as PlatformAdapter,
      scriptDir: dir,
      semanticResolver: new SemanticResolver(),
    });
    const lookAt = desktopTools["look_at_screen"];
    if (!lookAt) throw new Error("Expected look_at_screen");
    const lookErr = await lookAt.handler({});
    expect(lookErr).toContain("capture failed");
    expect(throwingScreen).toHaveBeenCalledTimes(1);

    // 4. HandsTools operate click(how="double"|"right") routes via SemanticResolver (MCP & a11y rect) + calls noteOutsideText
    const winList = [
      { id: "w1", app: "figma", title: "Design", pid: 20, x: 0, y: 0, width: 800, height: 600, active: true, minimized: false, fullScreen: false, dialog: false, order: 1 },
    ];
    const hostB = makeToolHost(dir, async () => winList);
    const pointerLog: { x: number; y: number; button?: string; clicks?: number }[] = [];
    const tiersB: PriorityTier[] = [];
    let currentApp = "figma";
    const adapterB = {
      windowManager: {
        layout: async () => ({
          width: 1000,
          height: 800,
          windows: [{ id: "w1", app: currentApp, title: "Design", pid: 20, x: 0, y: 0, width: 800, height: 600, active: true, minimized: false }],
        }),
        act: async () => true,
        windowAt: async () => ({ id: "w1", app: currentApp, title: "Design" }),
      },
      accessibilityTree: {
        controls: async () => ({
          controls: [{ n: 1, kind: "button", name: "Item", rect: { x: 100, y: 200, width: 80, height: 40 } }],
          text: [],
          more: 0,
        }),
        press: async () => ({ kind: "button", name: "Item" }),
        fill: async () => ({ field: "", now: "" }),
      },
      inputInjector: {
        pointer: async (x: number, y: number, click?: { button: "left" | "right" | "middle"; clicks: number }) => {
          pointerLog.push({ x, y, ...click });
        },
        keys: async () => undefined,
        scroll: async () => undefined,
        type: async () => undefined,
      },
    } as unknown as PlatformAdapter;

    const findOnScreenSpy = vi.fn(async () => []);
    const sightB = new Sight(dir, dir, { adapter: adapterB });
    sightB.findOnScreen = findOnScreenSpy;

    const handsB = createHandsTools(hostB.host, {
      hands: {} as Hands,
      adapter: adapterB,
      sight: sightB,
      scriptDir: dir,
      ownApps: ["ai-chan-desktop"],
      semanticResolver: new SemanticResolver(),
      mcpBridge,
      onTierResolved: (ev) => tiersB.push(ev.tier),
    });
    const opB = handsB["operate"];
    if (!opB) throw new Error("Expected operate");

    // MCP connector hit for app="figma"
    const mcpDouble = await opB.handler({ action: "click", name: "Item", how: "double" });
    expect(mcpDouble).toContain("ok:mcp:figma.click_node");
    expect(mcpCalls[0]?.tool).toBe("mcp:figma.click_node");
    expect(mcpCalls[0]?.args["how"]).toBe("double");
    expect(findOnScreenSpy).not.toHaveBeenCalled();

    // Accessibility rect hit for app="notes" (no MCP) with how="right" and how="double", calling noteOutsideText()
    currentApp = "notes";
    if (winList[0]) winList[0].app = "notes";
    const beforeTaint = hostB.outsideTextCalls;
    const a11yRight = await opB.handler({ action: "click", name: "Item", how: "right" });
    expect(a11yRight).toContain("Clicked (right)");
    expect(hostB.outsideTextCalls).toBeGreaterThan(beforeTaint);
    expect(pointerLog[0]).toMatchObject({ button: "right", clicks: 1 });
    expect(findOnScreenSpy).not.toHaveBeenCalled();

    // Single click accessibility branch also calls noteOutsideText()
    const beforeSingleTaint = hostB.outsideTextCalls;
    await opB.handler({ action: "click", name: "Item" });
    expect(hostB.outsideTextCalls).toBeGreaterThan(beforeSingleTaint);
    expect(tiersB).toEqual(["connector_mcp", "accessibility", "accessibility"]);
  });
});
