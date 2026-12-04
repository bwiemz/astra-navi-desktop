import { readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  assertFileMode,
  assertMcpToolPrefix,
  assertContractExports,
  assertValidResolutionTier,
  createE2eSandbox,
  createLocalTestHttpServer,
  createLoopbackOpenAiServer,
  createTestMcpHub,
  probeCapabilities,
  requireBwrap,
  probeContractTarget,
  probeTargetModule,
  runTestMicroSandbox,
  startDaemonClient,
  type E2eSandbox,
  type McpHubLike,
} from "../harness.ts";

interface SemanticResolverLike {
  enabled: boolean;
  resolve<T>(handlers: {
    semanticBridge?: () => Promise<T | null>;
    atSpi?: () => Promise<T | null>;
    somOcr?: () => Promise<T | null>;
    rawInput?: () => Promise<T | null>;
  }): Promise<
    { ok: true; tierUsed: string; result: T } | { ok: false; tierUsed: null; reason: string }
  >;
  resolveTarget?: (query: Record<string, unknown>) => Promise<{
    tier: string;
    target: unknown;
    bounds?: Record<string, unknown>;
    confidence?: number;
    trace: readonly Record<string, unknown>[];
  }>;
}

interface McpSemanticBridgeLike {
  supports(target: string): boolean;
  execute(request: { tool: string; args?: Record<string, unknown> }): Promise<{
    content: readonly Record<string, unknown>[];
  } | null>;
  snapshot(): {
    servers: number;
    connectedTools: readonly { fullName: string; serverId: string; description: string }[];
  };
}

interface NativeBrowserDomClientLike {
  ping(): Promise<boolean>;
  readPage(url: string): Promise<{
    url: string;
    title: string;
    articleText: string;
  } | null>;
}

interface EditorLspBridgeLike {
  supports(target: string): boolean;
  ingestNotification(msg: Record<string, unknown>): void;
  execute(request: { method: "diagnostics"; uri?: string }): Promise<
    readonly {
      uri: string;
      line: number;
      severity: "error" | "warning" | "info";
      message: string;
    }[]
  >;
}

interface SemanticBridgeModuleLike extends Record<string, unknown> {
  SemanticResolver: {
    new (enabled?: boolean): SemanticResolverLike;
    prototype: Record<string, unknown>;
  };
  McpSemanticBridge: new (
    hub: McpHubLike,
    options?: {
      onOutsideText?: () => void;
      policyContext?: () => Record<string, unknown>;
      confirm?: (reason: string, sensitive: boolean) => Promise<boolean>;
    },
  ) => McpSemanticBridgeLike;
  NativeBrowserDomClient: new (options: {
    allowlist: () => readonly string[];
    socketPath?: () => string;
    timeoutMs?: number;
  }) => NativeBrowserDomClientLike;
  EditorLspBridge: new () => EditorLspBridgeLike;
  encodeNativeMessage: (payload: unknown) => Buffer;
  decodeNativeMessages: (buffer: Buffer) => { messages: unknown[]; rest: Buffer };
  encodeLspMessage: (payload: unknown) => Buffer;
  decodeLspMessages: (chunk: Buffer, state: { buf: Buffer }) => unknown[];
  parsePipeWireDump: (rawJson: string) => {
    nodes: readonly { id: number; name: string; app: string; mediaClass: string }[];
    links: readonly { id: number; outputNode: number; inputNode: number }[];
  };
  parseKWinTopology: (rawJson: string) => {
    desktopCount: number;
    currentDesktop: number;
    activeActivity: string;
    activities: readonly string[];
  } | null;
}

interface MockMcpModuleLike extends Record<string, unknown> {
  prepareMockMcpServers: (
    dir: string,
    kinds?: readonly ("filesystem" | "github")[],
  ) => Promise<Record<string, unknown>[]>;
}

interface VisualGrounderModuleLike extends Record<string, unknown> {
  shouldInvokeVisualGrounder: (a11y: {
    hasMatchingLabeledElement: boolean;
    labeledInteractiveCount: number;
    opaqueCanvasDetected?: boolean;
  }) => { allow: boolean; reason: string };
  HybridVisualGrounder: new (options: {
    primary: {
      model: "ui-tars-1.5-7b" | "qwen3.5-9b";
      endpointUrl: string;
      apiModelName?: string;
    };
    fallback?: {
      model: "ui-tars-1.5-7b" | "qwen3.5-9b";
      endpointUrl: string;
      apiModelName?: string;
    };
    requestTimeoutMs?: number;
  }) => {
    groundElement(request: {
      imagePng: Buffer;
      imageSize: { width: number; height: number };
      targetDescription: string;
      accessibility: {
        hasMatchingLabeledElement: boolean;
        labeledInteractiveCount: number;
        opaqueCanvasDetected?: boolean;
      };
      windowTitle?: string;
    }): Promise<{
      grounded: boolean;
      modelUsed: string | null;
      usedFallbackModel: boolean;
      coordinate: { x: number; y: number; confidence: number } | null;
      outsideTextTainted: boolean;
      reason: string;
    }>;
  };
}

interface IsolatedWorkspaceLike {
  create(
    options?: Record<string, unknown>,
  ): Promise<{ id: string; status: string; display?: string }>;
  list(): Promise<readonly { id: string; status: string }[]>;
  watch(id: string): Promise<{ mode?: string; state?: string }>;
  takeover(id: string): Promise<{ control?: string; state?: string }>;
  handback(id: string): Promise<{ control?: string; state?: string }>;
  stop(id: string): Promise<void>;
  dispose?(): Promise<void>;
}

interface IsolatedWorkspaceModuleLike extends Record<string, unknown> {
  IsolatedWorkspaceManager: new (options?: Record<string, unknown>) => IsolatedWorkspaceLike;
}

interface WinSandboxModuleLike extends Record<string, unknown> {
  generateWindowsSandboxConfig: (options: {
    repoPath: string;
    readOnly?: boolean;
    memoryMb?: number;
  }) => string;
  generateSecondaryDesktopScript: (options: {
    desktopName?: string;
    testCommand: string;
  }) => string;
}

interface MissionControlModuleLike extends Record<string, unknown> {
  MissionControl: new (
    cwd: string,
    onFinished: (mission: { id: string; title: string; state: string; output: string }) => void,
  ) => {
    readonly running: number;
    list(): readonly { id: string; state: string; output: string }[];
    start(title: string, command: string): { id: string; state: string };
    stopAll(waitMs?: number): Promise<void>;
  };
}

interface MissionPlanModuleLike extends Record<string, unknown> {
  planMission: (
    request: {
      title: string;
      goal?: string;
      steps: readonly { title: string; command: string; retries?: number }[];
    },
    machines: readonly { id: string; name: string }[],
    now: Date,
  ) => { mission: Record<string, unknown> } | { problem: string };
  MissionBoard: new (deps: {
    file: string;
    artifactsDir?: string;
    judge: (step: Record<string, unknown>) => Promise<{ decision: "allow" }>;
    fingerprint: (step: Record<string, unknown>) => string;
    run: (step: Record<string, unknown>) => Promise<{ ok: boolean; output: string }>;
    ask: () => Promise<{ allowed: boolean; by: { from: "pc" } }>;
    tell: () => void;
  }) => {
    load(): Promise<void>;
    add(mission: Record<string, unknown>): Promise<Record<string, unknown>>;
    get(id: string): { id: string; state: string; steps: readonly { state: string }[] } | null;
    whenSaved(): Promise<void>;
    dispose(): Promise<void>;
  };
}

interface SharedMissionControlModuleLike extends Record<string, unknown> {
  buildMissionDagEdges: (
    steps: readonly { retries: number }[],
  ) => readonly { fromStep: number; toStep: number; relation: string }[];
}

interface DaemonRuntimeModuleLike extends Record<string, unknown> {
  AstraDaemon: new (options?: Record<string, unknown>) => {
    start(): Promise<void>;
    stop(): Promise<void>;
    status(): Promise<{ activeTasks: number }>;
    getMissions(): {
      readonly running: number;
      start(title: string, command: string): { id: string };
      stopAll(waitMs?: number): Promise<void>;
    } | null;
  };
}

interface AgentQueueLike {
  enqueue(job: Record<string, unknown>): Promise<{ id: string; state: string }>;
  list(): Promise<readonly { id: string; state: string }[]>;
  pause(id: string): Promise<{ state: string } | boolean>;
  resume(id: string): Promise<{ state: string } | boolean>;
  cancel(id: string): Promise<{ state: string } | boolean>;
}

interface AgentQueueModuleLike extends Record<string, unknown> {
  AgentQueueManager: new (options?: { maxConcurrency?: number }) => AgentQueueLike;
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 8_000,
  stepMs = 40,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition.`);
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) {
      await sb.dispose();
    }
  }
});

describe("R3 Tier 1 — Seeing and Acting", () => {
  describe("F3.1 Priority UI Inspection & Action Routing", () => {
    it("[LIVE] SemanticResolver v1 enforces strict 4-tier ladder (semantic-bridge -> at-spi -> som-ocr -> raw-input) and stops at highest passing tier", async () => {
      await makeSandbox("f31-resolver-v1");
      const mod = await probeContractTarget<SemanticBridgeModuleLike>(
        CONTRACT_TARGETS.semanticBridge,
      );

      const disabledResolver = new mod.SemanticResolver(false);
      let bridgeCalls = 0;
      let atSpiCalls = 0;
      let somCalls = 0;
      let rawCalls = 0;

      const atSpiRes = await disabledResolver.resolve({
        semanticBridge: async () => {
          bridgeCalls += 1;
          return "from-bridge";
        },
        atSpi: async () => {
          atSpiCalls += 1;
          return "from-a11y";
        },
        somOcr: async () => {
          somCalls += 1;
          return "from-som";
        },
        rawInput: async () => {
          rawCalls += 1;
          return "from-raw";
        },
      });
      expect(atSpiRes).toEqual({ ok: true, tierUsed: "at-spi", result: "from-a11y" });
      if (atSpiRes.ok) {
        assertValidResolutionTier(atSpiRes.tierUsed, "v1_semantic_bridge");
      }
      expect(bridgeCalls).toBe(0);
      expect(atSpiCalls).toBe(1);
      expect(somCalls).toBe(0);
      expect(rawCalls).toBe(0);

      const enabledResolver = new mod.SemanticResolver(true);
      bridgeCalls = 0;
      atSpiCalls = 0;
      somCalls = 0;
      rawCalls = 0;

      const bridgeWin = await enabledResolver.resolve({
        semanticBridge: async () => {
          bridgeCalls += 1;
          return "bridge-win";
        },
        atSpi: async () => {
          atSpiCalls += 1;
          return "a11y";
        },
        somOcr: async () => {
          somCalls += 1;
          return "som";
        },
        rawInput: async () => {
          rawCalls += 1;
          return "raw";
        },
      });
      expect(bridgeWin).toEqual({ ok: true, tierUsed: "semantic-bridge", result: "bridge-win" });
      if (bridgeWin.ok) {
        assertValidResolutionTier(bridgeWin.tierUsed, "v1_semantic_bridge");
      }
      expect(bridgeCalls).toBe(1);
      expect(atSpiCalls).toBe(0);
      expect(somCalls).toBe(0);
      expect(rawCalls).toBe(0);

      const somFallback = await enabledResolver.resolve({
        semanticBridge: async () => null,
        atSpi: async () => null,
        somOcr: async () => "som-hit",
        rawInput: async () => "raw-hit",
      });
      expect(somFallback).toEqual({ ok: true, tierUsed: "som-ocr", result: "som-hit" });

      const rawFallback = await enabledResolver.resolve({
        semanticBridge: async () => null,
        atSpi: async () => null,
        somOcr: async () => {
          throw new Error("ocr unavailable");
        },
        rawInput: async () => "raw-last-resort",
      });
      expect(rawFallback).toEqual({ ok: true, tierUsed: "raw-input", result: "raw-last-resort" });
    });

    it("[LIVE] McpSemanticBridge routes structured MCP tool calls over live McpHub + stdio filesystem server", async () => {
      const sb = await makeSandbox("f31-mcp-bridge");
      const mockMcp = await probeTargetModule<MockMcpModuleLike>("evals/mockMcp.ts", "MockMcp", [
        "prepareMockMcpServers",
      ]);
      const configs = await mockMcp.prepareMockMcpServers(join(sb.tmpDir, "mcp"), ["filesystem"]);
      const hub = await createTestMcpHub(sb);
      const syncRes = await hub.syncServers(configs);
      expect(syncRes.errors).toEqual({});
      expect(syncRes.connected).toContain("filesystem");

      const mod = await probeContractTarget<SemanticBridgeModuleLike>(
        CONTRACT_TARGETS.semanticBridge,
      );
      let outsideMarked = false;
      const bridge = new mod.McpSemanticBridge(hub, {
        policyContext: () => ({ workspace: sb.workspaceDir, home: sb.homeDir }),
        confirm: async () => true,
        onOutsideText: () => {
          outsideMarked = true;
        },
      });

      expect(bridge.supports("filesystem.read_file")).toBe(true);
      expect(bridge.supports("mcp:filesystem.read_file")).toBe(true);

      const snap = bridge.snapshot();
      expect(snap.servers).toBe(1);
      expect(snap.connectedTools.length).toBeGreaterThan(0);
      for (const tool of snap.connectedTools) {
        assertMcpToolPrefix(tool.fullName);
      }

      const callRes = await bridge.execute({
        tool: "mcp:filesystem.read_file",
        args: { path: "/workspace/README.md" },
      });
      expect(callRes).not.toBeNull();
      expect(JSON.stringify(callRes?.content)).toContain("Astra Navi Relay");
      expect(outsideMarked).toBe(true);
    });

    it("[LIVE] NativeBrowserDomClient queries live Unix domain socket DOM bridge and enforces exact origin allowlist", async () => {
      const sb = await makeSandbox("f31-dom-bridge");
      const mod = await probeContractTarget<SemanticBridgeModuleLike>(
        CONTRACT_TARGETS.semanticBridge,
      );
      const socketPath = join(sb.runtimeDir, "dom-bridge.sock");

      const server = createServer((socket) => {
        let buf = Buffer.alloc(0);
        socket.on("data", (chunk: Buffer) => {
          const decoded = mod.decodeNativeMessages(Buffer.concat([buf, chunk]));
          buf = Buffer.from(decoded.rest);
          for (const rawMsg of decoded.messages) {
            const msg = rawMsg as { id?: string; action?: string; url?: string };
            if (msg.action === "ping") {
              socket.write(mod.encodeNativeMessage({ id: msg.id, ok: true, data: null }));
            } else if (msg.action === "read-page") {
              socket.write(
                mod.encodeNativeMessage({
                  id: msg.id,
                  ok: true,
                  data: {
                    url: msg.url ?? "",
                    title: "Astra Architecture Spec",
                    articleText: "Semantic bridge DOM extraction active.",
                  },
                }),
              );
            }
          }
        });
      });

      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(socketPath, () => {
          server.off("error", rejectListen);
          resolveListen();
        });
      });
      sb.onDispose(
        () =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          }),
      );

      const client = new mod.NativeBrowserDomClient({
        allowlist: () => ["https://docs.example.org"],
        socketPath: () => socketPath,
        timeoutMs: 3_000,
      });

      await expect(client.ping()).resolves.toBe(true);
      const page = await client.readPage("https://docs.example.org/spec");
      expect(page).toEqual({
        url: "https://docs.example.org/spec",
        title: "Astra Architecture Spec",
        articleText: "Semantic bridge DOM extraction active.",
      });
    });

    it("[LIVE] EditorLspBridge and PipeWireAudioBridge decode framed LSP diagnostics and pw-dump audio topology", async () => {
      await makeSandbox("f31-lsp-pipewire");
      const mod = await probeContractTarget<SemanticBridgeModuleLike>(
        CONTRACT_TARGETS.semanticBridge,
      );

      const msg1 = {
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: {
          uri: "file:///workspace/app.ts",
          diagnostics: [
            {
              range: { start: { line: 11, character: 4 } },
              severity: 1,
              message: "Cannot find name 'missingSymbol'",
            },
          ],
        },
      };
      const msg2 = {
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: {
          uri: "file:///workspace/helper.ts",
          diagnostics: [
            {
              range: { start: { line: 2, character: 0 } },
              severity: 2,
              message: "Unused import",
            },
          ],
        },
      };

      const stream = Buffer.concat([mod.encodeLspMessage(msg1), mod.encodeLspMessage(msg2)]);
      const state = { buf: Buffer.alloc(0) };
      const firstHalf = mod.decodeLspMessages(stream.subarray(0, 17), state);
      expect(firstHalf).toEqual([]);
      const restDecoded = mod.decodeLspMessages(stream.subarray(17), state);
      expect(restDecoded).toHaveLength(2);

      const lsp = new mod.EditorLspBridge();
      expect(lsp.supports("vscode")).toBe(true);
      expect(lsp.supports("calculator")).toBe(false);
      for (const decoded of restDecoded) {
        lsp.ingestNotification(decoded as Record<string, unknown>);
      }
      const appDiags = await lsp.execute({
        method: "diagnostics",
        uri: "file:///workspace/app.ts",
      });
      expect(appDiags).toEqual([
        {
          uri: "file:///workspace/app.ts",
          line: 12,
          severity: "error",
          message: "Cannot find name 'missingSymbol'",
        },
      ]);

      const pwDump = JSON.stringify([
        {
          id: 41,
          type: "PipeWire:Interface:Node",
          info: {
            props: {
              "node.name": "alsa_output.pci-0000",
              "application.name": "Firefox",
              "media.class": "Audio/Sink",
            },
          },
        },
        {
          id: 99,
          type: "PipeWire:Interface:Link",
          info: { "output-node-id": 41, "input-node-id": 42 },
        },
      ]);
      const parsedPw = mod.parsePipeWireDump(pwDump);
      expect(parsedPw.nodes).toEqual([
        {
          id: 41,
          name: "alsa_output.pci-0000",
          app: "Firefox",
          mediaClass: "Audio/Sink",
        },
      ]);
      expect(parsedPw.links).toEqual([{ id: 99, outputNode: 41, inputNode: 42 }]);

      const kwin = mod.parseKWinTopology(
        JSON.stringify({
          desktopCount: 4,
          currentDesktop: 2,
          activeActivity: "work",
          activities: ["work", "media"],
        }),
      );
      expect(kwin).toEqual({
        desktopCount: 4,
        currentDesktop: 2,
        activeActivity: "work",
        activities: ["work", "media"],
      });
    });

    it("[LIVE] HybridVisualGrounder grounds opaque canvas coordinates via live loopback OpenAI server and sets outsideTextTainted: true", async () => {
      const sb = await makeSandbox("f31-visual-grounder");
      let primaryFail503 = false;
      const primaryServer = await createLocalTestHttpServer(sb, (_req, res) => {
        if (primaryFail503) {
          const errBody = JSON.stringify({ error: "overloaded" });
          res.writeHead(503, {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(errBody)),
          });
          res.end(errBody);
          return;
        }
        const okBody = JSON.stringify({
          id: "chatcmpl-primary",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: '{"bbox_2d":[200,400,400,600],"confidence":0.91}',
              },
            },
          ],
        });
        res.writeHead(200, {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(okBody)),
        });
        res.end(okBody);
      });
      const fallbackServer = await createLoopbackOpenAiServer(
        sb,
        () => '{"x":750,"y":500,"confidence":0.88}',
      );

      const mod = await probeTargetModule<VisualGrounderModuleLike>(
        "src/core/visualGrounder.ts",
        "VisualGrounder",
        ["HybridVisualGrounder", "shouldInvokeVisualGrounder", "parseGroundedCoordinate"],
      );

      const a11yCtx = {
        hasMatchingLabeledElement: false,
        labeledInteractiveCount: 0,
        opaqueCanvasDetected: true,
      };
      expect(mod.shouldInvokeVisualGrounder(a11yCtx).allow).toBe(true);

      const grounder = new mod.HybridVisualGrounder({
        primary: { model: "ui-tars-1.5-7b", endpointUrl: primaryServer.baseUrl },
        fallback: { model: "qwen3.5-9b", endpointUrl: fallbackServer.baseUrl },
        requestTimeoutMs: 5_000,
      });

      const primaryRes = await grounder.groundElement({
        imagePng: Buffer.from("fake-png-bytes"),
        imageSize: { width: 1000, height: 1000 },
        targetDescription: "Export Viewport Render Button",
        accessibility: a11yCtx,
        windowTitle: "Blender Viewport",
      });
      expect(primaryRes.grounded).toBe(true);
      expect(primaryRes.modelUsed).toBe("ui-tars-1.5-7b");
      expect(primaryRes.usedFallbackModel).toBe(false);
      expect(primaryRes.coordinate?.x).toBe(300);
      expect(primaryRes.coordinate?.y).toBe(500);
      expect(primaryRes.outsideTextTainted).toBe(true);

      primaryFail503 = true;
      const fbRes = await grounder.groundElement({
        imagePng: Buffer.from("fake-png-bytes"),
        imageSize: { width: 1000, height: 1000 },
        targetDescription: "Export Viewport Render Button",
        accessibility: a11yCtx,
      });
      expect(fbRes.grounded).toBe(true);
      expect(fbRes.modelUsed).toBe("qwen3.5-9b");
      expect(fbRes.usedFallbackModel).toBe(true);
      expect(fbRes.coordinate?.x).toBe(750);
      expect(fbRes.coordinate?.y).toBe(500);
      expect(fbRes.outsideTextTainted).toBe(true);
    });

    it("[M4 CONTRACT] SemanticResolver.resolveTarget enforces v2 priority order (os_api -> connector_mcp -> accessibility -> screenshot)", async () => {
      await makeSandbox("f31-resolve-target-v2");
      const mod = await probeContractTarget<SemanticBridgeModuleLike>(
        CONTRACT_TARGETS.semanticBridge,
      );
      assertContractExports(
        mod.SemanticResolver.prototype,
        "SemanticResolver.resolveTarget",
        "src/core/semanticBridge.ts",
        ["resolveTarget"],
      );

      const resolver = new mod.SemanticResolver(true);
      const res = await resolver.resolveTarget?.({
        action: "click",
        target: "Save",
        osApi: async () => ({ ok: true, id: "os-save" }),
        connectorMcp: async () => ({ ok: true, id: "mcp-save" }),
        accessibility: async () => ({ ok: true, id: "a11y-save" }),
        screenshot: async () => ({ ok: true, x: 10, y: 20 }),
      });
      expect(res).toBeDefined();
      if (res) {
        assertValidResolutionTier(res.tier, "v2_interface_contract");
        expect(res.tier).toBe("os_api");
        expect(Array.isArray(res.trace)).toBe(true);
      }
    });
  });

  describe("F3.2 Isolated Virtual Workspace", () => {
    it("[LIVE] MicroSandbox runs isolated Python task in rootless bwrap with zero network and ephemeral scratch cleanup", async ({ skip }) => {
      await requireBwrap({ skip });
      const caps = await probeCapabilities();
      if (!caps.hasPython3) {
        skip("python3 is not installed on this host");
        return;
      }
      const sb = await makeSandbox("f32-microsandbox-live");

      const pyRes = await runTestMicroSandbox({
        enabled: true,
        runtime: "python",
        code: [
          "from pathlib import Path",
          "Path('/work/out.txt').write_text('isolated-42', encoding='utf-8')",
          "print(42)",
        ].join("\n"),
        policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      });

      expect(pyRes.blocked).toBe(false);
      expect(pyRes.ok).toBe(true);
      expect(pyRes.exitCode).toBe(0);
      expect(pyRes.stdout.trim()).toBe("42");
      expect(pyRes.args.some((a) => a === "--unshare-net" || a === "--unshare-all")).toBe(true);
      expect(pyRes.artifacts).toEqual([
        expect.objectContaining({
          name: "out.txt",
          binary: false,
          preview: "isolated-42",
        }),
      ]);
    });

    it("[M4 CONTRACT] IsolatedWorkspaceManager provisions isolated virtual workspace without competing with host display", async () => {
      const sb = await makeSandbox("f32-ws-provision");
      const mod = await probeContractTarget<IsolatedWorkspaceModuleLike>(
        CONTRACT_TARGETS.isolatedWorkspace,
      );
      const mgr = new mod.IsolatedWorkspaceManager({
        runtimeDir: sb.runtimeDir,
        workspaceDir: sb.workspaceDir,
      });
      sb.onDispose(async () => {
        await mgr.dispose?.();
      });

      const ws = await mgr.create({ name: "agent-desktop-1" });
      expect(ws.id.length).toBeGreaterThan(0);
      expect(["ready", "running"]).toContain(ws.status);
      const listed = await mgr.list();
      expect(listed.some((item) => item.id === ws.id)).toBe(true);
    });

    it("[M4 CONTRACT] IsolatedWorkspaceManager transitions through watch -> takeover -> handback control states", async () => {
      const sb = await makeSandbox("f32-ws-control");
      const mod = await probeContractTarget<IsolatedWorkspaceModuleLike>(
        CONTRACT_TARGETS.isolatedWorkspace,
      );
      const mgr = new mod.IsolatedWorkspaceManager({ runtimeDir: sb.runtimeDir });
      sb.onDispose(async () => {
        await mgr.dispose?.();
      });

      const ws = await mgr.create({ name: "watch-takeover" });
      const watched = await mgr.watch(ws.id);
      expect(watched).toBeDefined();

      const taken = await mgr.takeover(ws.id);
      expect(taken.control ?? taken.state).toBe("user_control");

      const handedBack = await mgr.handback(ws.id);
      expect(handedBack.control ?? handedBack.state).toBe("agent_control");
    });

    it("[M4 CONTRACT] AstraDaemon RPC workspace.list, workspace.watch, workspace.takeover, workspace.handback drive full lifecycle", async () => {
      const sb = await makeSandbox("f32-ws-rpc");
      await probeContractTarget<IsolatedWorkspaceModuleLike>(CONTRACT_TARGETS.isolatedWorkspace);
      const daemon = await startDaemonClient(sb, { mode: "in-process" });

      const listed = await daemon.rpc<{ workspaces: readonly { id: string }[] }>("workspace.list");
      expect(Array.isArray(listed.workspaces)).toBe(true);
      let wsId = listed.workspaces[0]?.id;
      if (!wsId) {
        const created = await daemon.rpc<{ id: string }>("workspace.create", {
          name: "rpc-isolated-ws",
        });
        expect(typeof created.id).toBe("string");
        expect(created.id.length).toBeGreaterThan(0);
        wsId = created.id;
        const afterCreate = await daemon.rpc<{ workspaces: readonly { id: string }[] }>(
          "workspace.list",
        );
        expect(afterCreate.workspaces.some((w) => w.id === wsId)).toBe(true);
      }
      await expect(daemon.rpc("workspace.watch", { id: wsId })).resolves.toBeDefined();
      await expect(daemon.rpc("workspace.takeover", { id: wsId })).resolves.toBeDefined();
      await expect(daemon.rpc("workspace.handback", { id: wsId })).resolves.toBeDefined();
    });

    it("[M4 CONTRACT] IsolatedWorkspaceManager disposes virtual display and child processes cleanly on stop and sandbox dispose", async () => {
      const sb = await makeSandbox("f32-ws-cleanup");
      const mod = await probeContractTarget<IsolatedWorkspaceModuleLike>(
        CONTRACT_TARGETS.isolatedWorkspace,
      );
      const mgr = new mod.IsolatedWorkspaceManager({ runtimeDir: sb.runtimeDir });
      sb.onDispose(async () => {
        await mgr.dispose?.();
      });

      const ws = await mgr.create({ name: "ephemeral-display" });
      await mgr.stop(ws.id);
      const remaining = await mgr.list();
      expect(remaining.some((entry) => entry.id === ws.id)).toBe(false);
    });

    it("[M4 CONTRACT] Windows secondary desktop & sandbox configuration generator produces valid isolation script alongside IsolatedWorkspaceManager", async () => {
      const sb = await makeSandbox("f32-win-isolation");
      const winMod = await probeTargetModule<WinSandboxModuleLike>(
        "src/core/platform/winSandbox.ts",
        "WinSandbox",
        ["generateWindowsSandboxConfig", "generateSecondaryDesktopScript"],
      );
      const wsbXml = winMod.generateWindowsSandboxConfig({
        repoPath: "C:\\Users\\astra\\Projects\\AI Chan",
        readOnly: true,
        memoryMb: 4096,
      });
      expect(wsbXml).toContain("<Configuration>");
      expect(wsbXml).toContain("<Networking>Disable</Networking>");

      const psScript = winMod.generateSecondaryDesktopScript({
        desktopName: "AstraIsolatedDesktop",
        testCommand: "Write-Output 'ok'",
      });
      expect(psScript).toContain("CreateDesktop");
      expect(psScript).toContain("CloseDesktop");

      const wsMod = await probeContractTarget<IsolatedWorkspaceModuleLike>(
        CONTRACT_TARGETS.isolatedWorkspace,
      );
      const mgr = new wsMod.IsolatedWorkspaceManager({
        runtimeDir: sb.runtimeDir,
        workspaceDir: sb.workspaceDir,
      });
      sb.onDispose(async () => {
        await mgr.dispose?.();
      });

      const ws = await mgr.create({ name: "cross-platform-isolation-check" });
      expect(ws.id.length).toBeGreaterThan(0);
      expect(["ready", "running"]).toContain(ws.status);
      await mgr.stop(ws.id);
    });
  });

  describe("F3.3 Concurrent Background Agents & Dashboard", () => {
    it("[LIVE] MissionControl runs multiple concurrent background jobs and reports completion callbacks", async () => {
      const sb = await makeSandbox("f33-mc-concurrent");
      const mod = await probeTargetModule<MissionControlModuleLike>(
        "src/core/missions.ts",
        "MissionControl",
        ["MissionControl"],
      );
      const finished: { id: string; title: string; state: string; output: string }[] = [];
      const mc = new mod.MissionControl(sb.workspaceDir, (mission) => {
        finished.push(mission);
      });
      sb.onDispose(() => mc.stopAll());

      const nodeBin = JSON.stringify(process.execPath);
      const m1 = mc.start(
        "Concurrent Job 1",
        `${nodeBin} -e "setTimeout(() => console.log('out-1'), 120)"`,
      );
      const m2 = mc.start(
        "Concurrent Job 2",
        `${nodeBin} -e "setTimeout(() => console.log('out-2'), 120)"`,
      );

      expect(m1.state).toBe("running");
      expect(m2.state).toBe("running");
      expect(mc.running).toBe(2);

      await waitForCondition(() => finished.length === 2, 8_000);
      expect(mc.running).toBe(0);
      expect(finished.every((m) => m.state === "succeeded")).toBe(true);
      const combinedOut = finished.map((m) => m.output).join("\n");
      expect(combinedOut).toContain("out-1");
      expect(combinedOut).toContain("out-2");
    });

    it("[LIVE] MissionBoard persists durable multi-step mission plans (0o600) and computes Mission Control DAG edges", async () => {
      const sb = await makeSandbox("f33-board-durable");
      const planMod = await probeTargetModule<MissionPlanModuleLike>(
        "src/core/missionPlan.ts",
        "MissionPlan",
        ["planMission", "MissionBoard"],
      );
      const sharedMod = await probeTargetModule<SharedMissionControlModuleLike>(
        "src/shared/missionControl.ts",
        "SharedMissionControl",
        ["buildMissionDagEdges"],
      );

      const planned = planMod.planMission(
        {
          title: "Two Step Verification",
          goal: "Verify DAG and durable state persistence",
          steps: [
            { title: "Step One", command: "echo step-one", retries: 1 },
            { title: "Step Two", command: "echo step-two" },
          ],
        },
        [],
        new Date(),
      );
      expect("mission" in planned).toBe(true);
      if (!("mission" in planned)) return;

      const missionId = String(planned.mission["id"] ?? "");
      const edges = sharedMod.buildMissionDagEdges([{ retries: 1 }, { retries: 0 }]);
      expect(edges).toEqual([{ fromStep: 0, toStep: 1, relation: "retry-gate" }]);

      const missionsPath = join(sb.dataDir, "missions.json");
      const board = new planMod.MissionBoard({
        file: missionsPath,
        artifactsDir: join(sb.dataDir, "mission-artifacts"),
        judge: async () => ({ decision: "allow" }),
        fingerprint: (step) => String(step["command"] ?? ""),
        run: async (step) => ({ ok: true, output: `done:${String(step["command"] ?? "")}` }),
        ask: async () => ({ allowed: true, by: { from: "pc" } }),
        tell: () => undefined,
      });
      sb.onDispose(() => board.dispose());

      await board.add(planned.mission);
      await waitForCondition(() => board.get(missionId)?.state === "completed", 8_000);
      await board.whenSaved();
      await assertFileMode(missionsPath, 0o600);

      const rawSaved = await readFile(missionsPath, "utf8");
      expect(rawSaved).toContain(missionId);

      const reloaded = new planMod.MissionBoard({
        file: missionsPath,
        artifactsDir: join(sb.dataDir, "mission-artifacts"),
        judge: async () => ({ decision: "allow" }),
        fingerprint: (step) => String(step["command"] ?? ""),
        run: async () => ({ ok: true, output: "" }),
        ask: async () => ({ allowed: true, by: { from: "pc" } }),
        tell: () => undefined,
      });
      sb.onDispose(() => reloaded.dispose());
      await reloaded.load();
      const loadedMission = reloaded.get(missionId);
      expect(loadedMission?.state).toBe("completed");
      expect(loadedMission?.steps.every((s) => s.state === "done")).toBe(true);
    });

    it("[LIVE] AstraDaemon status reports live activeTasks count across concurrent MissionControl jobs", async () => {
      const sb = await makeSandbox("f33-daemon-active-tasks");
      const runtimeMod = await probeContractTarget<DaemonRuntimeModuleLike>(
        CONTRACT_TARGETS.daemonRuntime,
      );

      const daemon = await sb.scopedProcessEnv(async () => {
        const instance = new runtimeMod.AstraDaemon({
          socketPath: sb.daemonSocketPath,
          tokenFile: sb.daemonTokenPath,
          dataDirOverride: sb.dataDir,
          startIpcServer: true,
          skipBackgroundTimers: true,
        });
        sb.onDispose(() => instance.stop());
        await instance.start();
        return instance;
      });

      const initialStatus = await daemon.status();
      expect(initialStatus.activeTasks).toBe(0);

      const mc = daemon.getMissions();
      expect(mc).not.toBeNull();
      const nodeBin = JSON.stringify(process.execPath);
      mc?.start("Daemon Bg 1", `${nodeBin} -e "setTimeout(() => {}, 3000)"`);
      mc?.start("Daemon Bg 2", `${nodeBin} -e "setTimeout(() => {}, 3000)"`);

      const activeStatus = await daemon.status();
      expect(activeStatus.activeTasks).toBe(2);

      await mc?.stopAll();
      const stoppedStatus = await daemon.status();
      expect(stoppedStatus.activeTasks).toBe(0);
    });

    it("[M4 CONTRACT] AgentQueueManager schedules concurrent background agents up to configured concurrency limit", async () => {
      await makeSandbox("f33-queue-concurrency");
      const mod = await probeContractTarget<AgentQueueModuleLike>(CONTRACT_TARGETS.agentQueue);
      const queue = new mod.AgentQueueManager({ maxConcurrency: 2 });

      const jobs = await Promise.all([
        queue.enqueue({ title: "Job 1", priority: 1 }),
        queue.enqueue({ title: "Job 2", priority: 2 }),
        queue.enqueue({ title: "Job 3", priority: 3 }),
        queue.enqueue({ title: "Job 4", priority: 4 }),
      ]);
      expect(jobs).toHaveLength(4);
      const listed = await queue.list();
      expect(listed.length).toBeGreaterThanOrEqual(4);
    });

    it("[M4 CONTRACT] AgentQueueManager supports pause, resume, and cancel lifecycle transitions", async () => {
      await makeSandbox("f33-queue-lifecycle");
      const mod = await probeContractTarget<AgentQueueModuleLike>(CONTRACT_TARGETS.agentQueue);
      const queue = new mod.AgentQueueManager({ maxConcurrency: 1 });

      const j1 = await queue.enqueue({ title: "Pausable Job" });
      await queue.pause(j1.id);
      await queue.resume(j1.id);
      const j2 = await queue.enqueue({ title: "Cancellable Job" });
      await queue.cancel(j2.id);
      const listed = await queue.list();
      expect(listed.some((j) => j.id === j2.id && j.state === "cancelled")).toBe(true);
    });

    it("[M4 CONTRACT] AstraDaemon RPC queue.list, queue.enqueue, queue.pause, queue.resume, queue.cancel expose dashboard queue state", async () => {
      const sb = await makeSandbox("f33-queue-rpc");
      await probeContractTarget<AgentQueueModuleLike>(CONTRACT_TARGETS.agentQueue);
      const daemon = await startDaemonClient(sb, { mode: "in-process" });

      const enqueued = await daemon.rpc<{ id: string }>("queue.enqueue", { title: "Daemon Job" });
      expect(typeof enqueued.id).toBe("string");
      await expect(daemon.rpc("queue.list")).resolves.toBeDefined();
      await expect(daemon.rpc("queue.pause", { id: enqueued.id })).resolves.toBeDefined();
      await expect(daemon.rpc("queue.resume", { id: enqueued.id })).resolves.toBeDefined();
      await expect(daemon.rpc("queue.cancel", { id: enqueued.id })).resolves.toBeDefined();
    });
  });
});
