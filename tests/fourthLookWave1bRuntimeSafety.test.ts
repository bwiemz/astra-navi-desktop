import { execFileSync } from "node:child_process";
import { generateKeyPairSync, randomBytes, X509Certificate } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  A2aFleetOrchestrator,
  createPinnedMtlsA2aWorkerServer,
  signAaifAgentCard,
} from "../src/core/a2aFleetOrchestrator.ts";
import type { ToolHost } from "../src/core/agentTools.ts";
import {
  BuildFixCowRegistry,
  resolveBuildFixBwrapBinary,
} from "../src/core/buildFixCowSandbox.ts";
import { ClusterRoutedChatSession } from "../src/core/clusterChatSession.ts";
import { ClusterFailoverController } from "../src/core/clusterFailover.ts";
import { DataRoutingPolicy } from "../src/core/dataRoutingPolicy.ts";
import {
  parseAtspiWindowsJson,
  parseHyprlandClientsJson,
} from "../src/core/desktop.ts";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { certDerSha256 } from "../src/core/lanOffload.ts";
import { ModelRouter } from "../src/core/modelRouter.ts";
import type { ChatSessionLike, ChatSessionPromptOptions } from "../src/core/openaiBackend.ts";
import { ExclusionBlockedError, type PolicyContext } from "../src/core/permissions.ts";
import { judgeToolCall } from "../src/core/permissions/judgeToolCall.ts";
import { buildPqcTlsServerOptions } from "../src/core/pqcTls.ts";
import { isBankingUrl } from "../src/core/privacyDefaults.ts";
import { LocalLlamaAdapter } from "../src/core/providers/localLlama.ts";
import { generateSelfSignedCertPem } from "../src/core/selfSignedCert.ts";
import { defineChatSessionFunction } from "../src/core/toolFunction.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTemp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function initGitRepo(repoDir: string, files: Record<string, string | Buffer>): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore" });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(repoDir, rel);
    execFileSync(process.execPath, [
      "-e",
      `const fs=require("node:fs"),p=require("node:path");fs.mkdirSync(p.dirname(${JSON.stringify(abs)}),{recursive:true});fs.writeFileSync(${JSON.stringify(abs)},Buffer.from(${JSON.stringify(
        (Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8")).toString("base64"),
      )},"base64"));`,
    ]);
  }
  execFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
}

function makeToolHost(workspace: string, exclusionPolicy?: ExclusionPolicy): ToolHost {
  return {
    policy: () => ({ workspace, home: workspace, exclusionPolicy }),
    memory: undefined as never,
    exclusionPolicy,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    ask: async () => true,
    activity: () => undefined,
    ran: () => undefined,
    step: () => 0,
    signal: () => new AbortController().signal,
  };
}

function makeFakeSession(
  reply: string,
  opts?: {
    onPrompt?: (text: string, options?: ChatSessionPromptOptions) => Promise<void> | void;
  },
): ChatSessionLike {
  let history: ChatHistoryItem[] = [];
  return {
    getChatHistory: () => structuredClone(history),
    setChatHistory: (items) => {
      history = structuredClone(items);
    },
    prompt: async (text, options) => {
      await opts?.onPrompt?.(text, options);
      if (reply) options?.onTextChunk?.(reply);
      history.push({ type: "user", text }, { type: "model", response: [reply] });
      return reply;
    },
    decide: async () => ({ claimed: { value: 0 } }),
    dispose: () => undefined,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    await Promise.resolve(cleanups.pop()?.()).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe("Fourth Look Wave 1B: build-fix binary drift, Hyprland/GNOME masking, cluster repeats/failover, locked fleet abort, bank list precision", () => {
  it("build-fix refuses to overwrite or delete newer binary files added or modified on the host while proposal waited", async () => {
    const bwrap = resolveBuildFixBwrapBinary();
    if (process.platform === "linux" && !bwrap) return;

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const originalImg = Buffer.concat([pngHeader, Buffer.from("ORIGINAL_V1_IMAGE")]);
    const proposalImg = Buffer.concat([pngHeader, Buffer.from("PROPOSAL_V2_IMAGE")]);
    const ownerNewerImg = Buffer.concat([pngHeader, Buffer.from("OWNER_NEWER_V3_IMAGE")]);

    const registry = new BuildFixCowRegistry();
    const sandboxOpts =
      process.platform === "linux" && bwrap
        ? { bwrapBinaryPath: bwrap }
        : { allowUnsandboxedFallback: true };

    // Case 1: Proposal modifies an existing image; owner edits the host image before Apply.
    const repoMod = await makeTemp("astra-fl4-bf-mod-");
    initGitRepo(repoMod, { "logo.png": originalImg, "readme.txt": "v1\n" });
    const propMod = await registry.runBuildFix({
      workerId: "w-mod",
      title: "Update logo",
      repoDir: repoMod,
      command: {
        command: process.execPath,
        args: [
          "-e",
          `require("node:fs").writeFileSync("logo.png", Buffer.from(${JSON.stringify(proposalImg.toString("base64"))}, "base64"));`,
        ],
      },
      ...sandboxOpts,
    });
    expect(propMod.status).toBe("pending_review");
    await writeFile(join(repoMod, "logo.png"), ownerNewerImg);

    const modRes = await registry.approveAndApply(propMod.proposalId, {
      ownerConfirmed: true,
      expectedDiffDigest: propMod.diffDigest,
    });
    expect(modRes.ok).toBe(false);
    expect(modRes.applied).toBe(false);
    expect(modRes.code).toBe("APPLY_FAILED");
    expect(Buffer.compare(await readFile(join(repoMod, "logo.png")), ownerNewerImg)).toBe(0);
    await registry.discard(propMod.proposalId);

    // Case 2: Proposal adds a new image; owner adds a file at the same path before Apply.
    const repoAdd = await makeTemp("astra-fl4-bf-add-");
    initGitRepo(repoAdd, { "readme.txt": "v1\n" });
    const propAdd = await registry.runBuildFix({
      workerId: "w-add",
      title: "Add banner",
      repoDir: repoAdd,
      command: {
        command: process.execPath,
        args: [
          "-e",
          `require("node:fs").writeFileSync("banner.png", Buffer.from(${JSON.stringify(proposalImg.toString("base64"))}, "base64"));`,
        ],
      },
      ...sandboxOpts,
    });
    await writeFile(join(repoAdd, "banner.png"), ownerNewerImg);

    const addRes = await registry.approveAndApply(propAdd.proposalId, {
      ownerConfirmed: true,
      expectedDiffDigest: propAdd.diffDigest,
    });
    expect(addRes.ok).toBe(false);
    expect(addRes.applied).toBe(false);
    expect(addRes.code).toBe("APPLY_FAILED");
    expect(Buffer.compare(await readFile(join(repoAdd, "banner.png")), ownerNewerImg)).toBe(0);
    await registry.discard(propAdd.proposalId);

    // Case 3: Proposal deletes an image; owner updates it on the host before Apply.
    const repoDel = await makeTemp("astra-fl4-bf-del-");
    initGitRepo(repoDel, { "old.png": originalImg });
    const propDel = await registry.runBuildFix({
      workerId: "w-del",
      title: "Delete old image",
      repoDir: repoDel,
      command: {
        command: process.execPath,
        args: ["-e", `require("node:fs").unlinkSync("old.png");`],
      },
      ...sandboxOpts,
    });
    await writeFile(join(repoDel, "old.png"), ownerNewerImg);

    const delRes = await registry.approveAndApply(propDel.proposalId, {
      ownerConfirmed: true,
      expectedDiffDigest: propDel.diffDigest,
    });
    expect(delRes.ok).toBe(false);
    expect(delRes.applied).toBe(false);
    expect(delRes.code).toBe("APPLY_FAILED");
    expect(existsSync(join(repoDel, "old.png"))).toBe(true);
    expect(Buffer.compare(await readFile(join(repoDel, "old.png")), ownerNewerImg)).toBe(0);
    await registry.discard(propDel.proposalId);
  }, testLimit(30_000));

  it("masks overlapping private windows on Hyprland and GNOME where window order is not visual z-order", async () => {
    const workspace = await makeTemp("astra-fl4-mask-");

    // Hyprland: focused editor has focusHistoryID 0, floating KeePassXC has focusHistoryID 5.
    const hyprLayout = parseHyprlandClientsJson(
      JSON.stringify([
        {
          address: "0x1001",
          at: [0, 0],
          size: [1920, 1080],
          class: "Code",
          title: "main.ts - Visual Studio Code",
          pid: 101,
          focusHistoryID: 0,
          mapped: true,
          floating: false,
        },
        {
          address: "0x1002",
          at: [400, 200],
          size: [600, 400],
          class: "org.keepassxc.KeePassXC",
          title: "passwords.kdbx",
          pid: 102,
          focusHistoryID: 5,
          mapped: true,
          floating: true,
        },
      ]),
      JSON.stringify([{ x: 0, y: 0, width: 1920, height: 1080 }]),
      "0x1001",
    );
    expect(hyprLayout.stackingOrderReliable).toBe(false);
    expect(hyprLayout.windows.every((w) => w.order === undefined)).toBe(true);

    const hyprSomSpy = vi.fn(async () => ({ text: "code", description: "", marks: [] }));
    const hyprTools = createDesktopTools(makeToolHost(workspace), {
      sight: { lookAtWindowWithSom: hyprSomSpy, lookAtScreen: vi.fn() } as never,
      ownApps: ["astra-navi"],
      scriptDir: workspace,
      adapter: {
        windowManager: { layout: async () => hyprLayout, list: async () => hyprLayout.windows },
        accessibilityTree: { controls: async () => ({ controls: [], text: [] }) },
      } as never,
    });
    await hyprTools["look_at_screen"]?.handler?.({} as never);
    expect(hyprSomSpy).toHaveBeenCalledTimes(1);
    const hyprArg = (hyprSomSpy.mock.calls as unknown[][])[0]?.[0] as {
      maskRects?: Array<{ x: number; y: number; width: number; height: number }>;
    };
    expect(hyprArg.maskRects).toEqual([{ x: 400, y: 200, width: 600, height: 400 }]);

    // GNOME AT-SPI2: KeePassXC listed before editor (lower list order), overlapping editor.
    const gnomeLayout = parseAtspiWindowsJson(
      JSON.stringify({
        width: 1920,
        height: 1080,
        windows: [
          {
            id: "atspi:201:0",
            title: "vault.kdbx",
            app: "KeePassXC",
            active: false,
            minimized: false,
            pid: 201,
            fullScreen: false,
            dialog: false,
            order: 1,
            x: 300,
            y: 150,
            width: 500,
            height: 350,
          },
          {
            id: "atspi:202:0",
            title: "editor.ts",
            app: "Code",
            active: true,
            minimized: false,
            pid: 202,
            fullScreen: false,
            dialog: false,
            order: 2,
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
          },
        ],
      }),
    );
    expect(gnomeLayout.stackingOrderReliable).toBe(false);
    expect(gnomeLayout.windows.every((w) => w.order === undefined)).toBe(true);

    const gnomeSomSpy = vi.fn(async () => ({ text: "code", description: "", marks: [] }));
    const gnomeTools = createDesktopTools(makeToolHost(workspace), {
      sight: { lookAtWindowWithSom: gnomeSomSpy, lookAtScreen: vi.fn() } as never,
      ownApps: ["astra-navi"],
      scriptDir: workspace,
      adapter: {
        windowManager: { layout: async () => gnomeLayout, list: async () => gnomeLayout.windows },
        accessibilityTree: { controls: async () => ({ controls: [], text: [] }) },
      } as never,
    });
    await gnomeTools["look_at_screen"]?.handler?.({} as never);
    expect(gnomeSomSpy).toHaveBeenCalledTimes(1);
    const gnomeArg = (gnomeSomSpy.mock.calls as unknown[][])[0]?.[0] as {
      maskRects?: Array<{ x: number; y: number; width: number; height: number }>;
    };
    expect(gnomeArg.maskRects).toEqual([{ x: 300, y: 150, width: 500, height: 350 }]);
  });

  it("allows repeating tools normally on Home Cluster PC and preserves read-only/different-arg tools across peer failover", async () => {
    const dataDir = await makeTemp("astra-fl4-cluster-");
    const enc = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const failover = new ClusterFailoverController({ dataDir, encryptedStore: enc });

    const { certPem, keyPem } = generateSelfSignedCertPem({
      commonName: "cluster-repeat-peer",
      ipAddresses: ["127.0.0.1"],
      days: 1,
    });
    const pin = certDerSha256(new X509Certificate(certPem).raw).toLowerCase();

    // Part A: Normal Home Cluster session (no drop) — run_command("npm test") -> write_file -> run_command("npm test") + 2x look_at_screen.
    let reqA = 0;
    const srvA = createTlsServer(
      { cert: certPem, key: keyPem, requestCert: false, ...buildPqcTlsServerOptions() },
      (sock) => {
        let raw = "";
        sock.on("data", (chunk: Buffer) => {
          raw += chunk.toString("utf8");
          const sep = raw.indexOf("\r\n\r\n");
          if (sep < 0) return;
          const cl = Number(/content-length:\s*(\d+)/i.exec(raw.slice(0, sep))?.[1] ?? 0);
          if (Buffer.byteLength(raw.slice(sep + 4), "utf8") < cl) return;
          reqA += 1;
          let sse: string;
          if (reqA === 1) {
            sse =
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"run_command","arguments":"{\\"command\\":\\"npm test\\"}"}},{"index":1,"id":"c2","type":"function","function":{"name":"look_at_screen","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n';
          } else if (reqA === 2) {
            sse =
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c3","type":"function","function":{"name":"write_file","arguments":"{\\"path\\":\\"fix.ts\\",\\"content\\":\\"ok\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n';
          } else if (reqA === 3) {
            sse =
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c4","type":"function","function":{"name":"run_command","arguments":"{\\"command\\":\\"npm test\\"}"}},{"index":1,"id":"c5","type":"function","function":{"name":"look_at_screen","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n';
          } else {
            sse =
              'data: {"choices":[{"delta":{"content":"Tests now pass and screen updated."},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
          }
          sock.end(
            `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(sse)}\r\nConnection: close\r\n\r\n${sse}`,
          );
        });
      },
    );
    await new Promise<void>((res) => srvA.listen(0, "127.0.0.1", () => res()));
    cleanups.push(() => new Promise<void>((res) => srvA.close(() => res())));

    await failover.upsertConfiguredPeer({
      id: "peer-a",
      label: "Office GPU",
      host: "127.0.0.1",
      port: (srvA.address() as AddressInfo).port,
      certPinSha256: pin,
      backend: "llama-server",
      role: "primary",
      modelId: "qwen3.5-27b",
    });

    const testOutputs: string[] = [];
    const screenOutputs: string[] = [];
    let fixed = false;
    const routerA = new ModelRouter({ providers: [], clusterFailoverController: failover });
    const sessionA = new ClusterRoutedChatSession({
      modelRouter: routerA,
      taskId: "task-repeat",
      systemPrompt: "You are Astra.",
      peerId: "peer-a",
    });
    const replyA = await sessionA.prompt("Run tests, fix, run tests again and check screen", {
      maxToolSteps: 6,
      functions: {
        run_command: defineChatSessionFunction({
          description: "Run shell command",
          params: { type: "object", properties: { command: { type: "string" } } },
          handler: async () => {
            const out = fixed ? "PASS (2/2)" : "FAIL (1/2)";
            testOutputs.push(out);
            return out;
          },
        }),
        write_file: defineChatSessionFunction({
          description: "Write file",
          params: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
          handler: async () => {
            fixed = true;
            return "WROTE";
          },
        }),
        look_at_screen: defineChatSessionFunction({
          description: "Look at screen",
          params: { type: "object", properties: {} },
          handler: async () => {
            const out = fixed ? "SCREEN_AFTER_FIX" : "SCREEN_BEFORE_FIX";
            screenOutputs.push(out);
            return out;
          },
        }),
      },
    });
    expect(replyA).toContain("Tests now pass");
    expect(testOutputs).toEqual(["FAIL (1/2)", "PASS (2/2)"]);
    expect(screenOutputs).toEqual(["SCREEN_BEFORE_FIX", "SCREEN_AFTER_FIX"]);

    // Part B: Peer drops after `read_file("a.txt")` + `write_file("out.txt", "v1")` — local fallback
    // MUST still have `read_file` to read `b.txt`, MUST allow `write_file("other.txt", "v2")`,
    // and MUST skip exact repeat `write_file("out.txt", "v1")`.
    let reqB = 0;
    const srvB = createTlsServer(
      { cert: certPem, key: keyPem, requestCert: false, ...buildPqcTlsServerOptions() },
      (sock) => {
        let raw = "";
        sock.on("data", (chunk: Buffer) => {
          raw += chunk.toString("utf8");
          const sep = raw.indexOf("\r\n\r\n");
          if (sep < 0) return;
          const cl = Number(/content-length:\s*(\d+)/i.exec(raw.slice(0, sep))?.[1] ?? 0);
          if (Buffer.byteLength(raw.slice(sep + 4), "utf8") < cl) return;
          reqB += 1;
          if (reqB === 1) {
            const sse =
              'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"r1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.txt\\"}"}},{"index":1,"id":"w1","type":"function","function":{"name":"write_file","arguments":"{\\"path\\":\\"out.txt\\",\\"content\\":\\"v1\\"}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n';
            sock.end(
              `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(sse)}\r\nConnection: close\r\n\r\n${sse}`,
            );
          } else {
            sock.destroy();
          }
        });
      },
    );
    await new Promise<void>((res) => srvB.listen(0, "127.0.0.1", () => res()));
    cleanups.push(() => new Promise<void>((res) => srvB.close(() => res())));

    await failover.upsertConfiguredPeer({
      id: "peer-b",
      label: "Drop GPU",
      host: "127.0.0.1",
      port: (srvB.address() as AddressInfo).port,
      certPinSha256: pin,
      backend: "llama-server",
      role: "primary",
      modelId: "qwen3.5-27b",
    });

    const readCalls: string[] = [];
    const writeCalls: string[] = [];
    let dupWriteReply = "";
    const localAdapter = new LocalLlamaAdapter({
      createNativeSession: async (systemPrompt: string) => {
        const s = makeFakeSession("Read a.txt and b.txt.", {
          onPrompt: async (_text, opts) => {
            expect(Object.keys(opts?.functions ?? {})).toContain("read_file");
            expect(Object.keys(opts?.functions ?? {})).toContain("write_file");
            const readB = await opts?.functions?.["read_file"]?.handler({ path: "b.txt" } as never);
            expect(String(readB)).toBe("CONTENT_B");
            dupWriteReply = String(
              await opts?.functions?.["write_file"]?.handler({ path: "out.txt", content: "v1" } as never),
            );
            await opts?.functions?.["write_file"]?.handler({ path: "other.txt", content: "v2" } as never);
          },
        });
        s.setChatHistory([{ type: "system", text: systemPrompt }]);
        return s;
      },
      sideQuestion: async () => null,
      isAvailable: async () => ({ ok: true }),
      hasModelReady: () => true,
      getModelLabel: () => "Local Qwen 9B",
      getContextWindow: () => 16_384,
    });

    const routerB = new ModelRouter({
      providers: [localAdapter],
      clusterFailoverController: failover,
    });
    const sessionB = new ClusterRoutedChatSession({
      modelRouter: routerB,
      taskId: "task-drop-read",
      systemPrompt: "You are Astra.",
      peerId: "peer-b",
    });
    const replyB = await sessionB.prompt("Read a.txt and b.txt", {
      maxToolSteps: 4,
      functions: {
        read_file: defineChatSessionFunction({
          description: "Read file",
          params: { type: "object", properties: { path: { type: "string" } } },
          handler: async (params: { path?: string }) => {
            readCalls.push(params.path ?? "");
            return params.path === "b.txt" ? "CONTENT_B" : "CONTENT_A";
          },
        }),
        write_file: defineChatSessionFunction({
          description: "Write file",
          params: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } } },
          handler: async (params: { path?: string; content?: string }) => {
            writeCalls.push(`${params.path}:${params.content}`);
            return `WROTE:${params.path}`;
          },
        }),
      },
    });
    expect(replyB).toContain("Read a.txt and b.txt");
    expect(readCalls).toEqual(["a.txt", "b.txt"]);
    expect(dupWriteReply).toMatch(/Already executed earlier/i);
    expect(writeCalls).toEqual(["out.txt:v1", "other.txt:v2"]);
  });

  it("lists and aborts held fleet missions while the PC is locked so approved remote writes never run on unlock", async () => {
    const dir = await makeTemp("astra-fl4-fleet-lock-");
    const enc = new EncryptedStore({ dataDir: dir, key: randomBytes(32) });

    const { certPem: workerCert, keyPem: workerKey } = generateSelfSignedCertPem({
      commonName: "fleet-worker",
      ipAddresses: ["127.0.0.1"],
      days: 1,
    });
    const workerPin = certDerSha256(new X509Certificate(workerCert).raw).toLowerCase();
    const { publicKey: workerPub, privateKey: workerPriv } = generateKeyPairSync("ed25519");
    const workerPubPem = workerPub.export({ type: "spki", format: "pem" }).toString();
    const workerPrivPem = workerPriv.export({ type: "pkcs8", format: "pem" }).toString();

    let remoteWriteExecutions = 0;
    let vaultLocked = false;
    const orch = new A2aFleetOrchestrator({
      dataDir: dir,
      encryptedStore: enc,
      isVaultLocked: () => vaultLocked,
    });
    const localId = orch.getLocalIdentity();

    let workerEndpointUrl = "";
    const makeWorkerCard = () =>
      signAaifAgentCard(
        {
          protocolVersion: "1.0",
          nodeId: "worker-1",
          displayName: "Remote Workstation",
          endpoint: workerEndpointUrl,
          pinnedCertSha256: workerPin,
          signingPublicKeyPem: workerPubPem,
          capabilities: [
            {
              id: "write_artifact",
              name: "Write Artifact",
              description: "Writes an artifact",
              accessClass: "write_or_destructive",
            },
          ],
          mcpTools: [],
          vramTotalMb: 16_384,
          vramFreeMb: 12_000,
          issuedAt: new Date(Date.now() - 5_000).toISOString(),
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        workerPrivPem,
      );

    const workerSrv = await createPinnedMtlsA2aWorkerServer({
      tlsCertPem: workerCert,
      tlsKeyPem: workerKey,
      getAgentCard: () => makeWorkerCard(),
      allowedClientCertSha256: [localId.certSha256],
      trustedClientPublicKeys: { [localId.nodeId]: localId.signingPublicKeyPem },
      onExecute: async () => {
        remoteWriteExecutions += 1;
        return { ok: true, outputSummary: "WROTE_REMOTE" };
      },
    });
    cleanups.push(() => workerSrv.close());
    workerEndpointUrl = workerSrv.url;

    const card = makeWorkerCard();
    expect(orch.enrollNode({ card, expectedCertSha256: workerPin }).ok).toBe(true);

    const started = orch.dispatchMission({
      title: "Remote Write",
      nodes: [
        {
          id: "step-write",
          title: "Write remote artifact",
          targetNodeId: "worker-1",
          skill: "write_artifact",
          accessClass: "write_or_destructive",
          taskScopedPayload: { path: "artifact.bin" },
          taintLabel: "task_scoped_clean",
        },
      ],
    });
    expect(started.ok, started.message).toBe(true);
    const missionId = started.mission?.missionId ?? "";
    const approvalId = started.mission?.steps[0]?.approvalId ?? "";
    expect(missionId).toBeTruthy();
    expect(approvalId).toBeTruthy();
    const approvalCmd = `a2a-fleet:${missionId}:step-write:worker-1:write_artifact`;
    await orch.flushPersistence();

    // Lock the PC (drops idle caches and moves active mission to inFlightMissions).
    vaultLocked = true;
    orch.releaseLockedCaches();

    // Approve from phone while locked -> queued for dispatch on unlock.
    const approved = orch.handleVerifiedStationApproval({
      actionId: approvalId,
      approvalId,
      command: approvalCmd,
      actionDigest: "a".repeat(64),
      deviceId: "phone-1",
      allow: true,
      endpoint: "phone",
      tokenId: "phone-tok-1",
    });
    expect(approved.ok).toBe(true);
    expect(remoteWriteExecutions).toBe(0);

    // Snapshot MUST still include the held mission while locked!
    expect(orch.snapshot().missions.map((m) => m.missionId)).toContain(missionId);

    // Abort while STILL locked -> MUST succeed (never "Unknown fleet mission")!
    const aborted = await orch.abortMission(missionId, "Owner cancelled before unlock");
    expect(aborted.ok).toBe(true);
    expect(aborted.mission?.status).toBe("cancelled");

    // Unlock and hydrate -> remote write MUST NOT execute, and mission MUST stay cancelled!
    vaultLocked = false;
    await orch.hydrateIfPersisted();
    await orch.flushPersistence();
    await new Promise((r) => setTimeout(r, 80));

    expect(remoteWriteExecutions).toBe(0);
    const afterUnlock = orch.snapshot().missions.find((m) => m.missionId === missionId);
    expect(afterUnlock?.status).toBe("cancelled");
  });

  it("allows ordinary PayPal README links, developer.paypal.com docs, and pages mentioning paypal.com while still blocking real banking URLs", async () => {
    const dir = await makeTemp("astra-fl4-bank-");
    // Default policy with ZERO custom rules of the user's own.
    const policy = new ExclusionPolicy({ home: dir, workspace: dir });
    const routing = new DataRoutingPolicy({ home: dir, workspace: dir });
    const ctx: PolicyContext = { home: dir, workspace: dir, exclusionPolicy: policy };

    // 1. Writing a README containing a PayPal donate link MUST NOT be blocked.
    const writeVerdict = await judgeToolCall(
      "write_file",
      {
        path: "README.md",
        content: "# My Open Source Project\n\nSupport development: https://www.paypal.com/donate?hosted_button_id=123\n",
      },
      ctx,
    );
    expect(writeVerdict.decision).not.toBe("deny");

    // Non-network shell write mentioning a PayPal link is also not a network fetch.
    await expect(
      judgeToolCall(
        "run_command",
        { command: 'echo "Donate: https://www.paypal.com/donate" >> README.md' },
        ctx,
      ),
    ).resolves.toBeDefined();

    // 2. Reading public developer documentation at developer.paypal.com MUST NOT be blocked.
    expect(isBankingUrl("https://developer.paypal.com/docs/api/overview/")).toBe(false);
    expect(policy.isExcluded({ url: "https://developer.paypal.com/docs/api/overview/" })).toBe(false);
    expect(
      routing.evaluate({
        urls: ["https://developer.paypal.com/docs/api/overview/"],
        targetProvider: "openai",
        targetLocality: "remote-internet",
      }).allowed,
    ).toBe(true);
    await expect(
      judgeToolCall("read_web_page", { url: "https://developer.paypal.com/docs/api/overview/" }, ctx),
    ).resolves.toBeDefined();

    // Real banking URLs on paypal.com (account/www/apex) and network commands to them MUST remain blocked.
    expect(isBankingUrl("https://www.paypal.com/myaccount/summary")).toBe(true);
    expect(policy.isExcluded({ url: "https://www.paypal.com/myaccount/summary" })).toBe(true);
    await expect(
      judgeToolCall("read_web_page", { url: "https://www.paypal.com/myaccount/summary" }, ctx),
    ).rejects.toBeInstanceOf(ExclusionBlockedError);
    await expect(
      judgeToolCall("run_command", { command: "curl https://www.paypal.com/myaccount" }, ctx),
    ).rejects.toBeInstanceOf(ExclusionBlockedError);

    // 3. Looking at a web page that merely mentions paypal.com in body text/controls/OCR MUST NOT be blocked,
    //    while looking at a window whose OWN address bar or activeBrowserUrl is paypal.com MUST be blocked.
    const browserWin = {
      id: "win-1",
      pid: 42,
      app: "Firefox",
      title: "Sponsor this project — GitHub",
      active: true,
      minimized: false,
      fullScreen: false,
      dialog: false,
      x: 0,
      y: 0,
      width: 1280,
      height: 800,
    };
    const makeScreen = (activeUrl: string | null, addressBar: string, bodyMention: string) =>
      createDesktopTools(makeToolHost(dir, policy), {
        exclusionPolicy: policy,
        scriptDir: dir,
        activeBrowserUrl: () => activeUrl,
        sight: {
          lookAtWindowWithSom: async () => ({
            width: 1280,
            height: 800,
            description: `Project page mentioning ${bodyMention}`,
            text: `Donate via ${bodyMention}`,
            marks: [],
          }),
          lookAtScreen: async () => ({
            width: 1280,
            height: 800,
            description: `Project page mentioning ${bodyMention}`,
            text: `Donate via ${bodyMention}`,
          }),
        } as never,
        adapter: {
          windowManager: {
            list: async () => [browserWin],
            layout: async () => ({ width: 1280, height: 800, windows: [browserWin] }),
          },
          accessibilityTree: {
            controls: async () => ({
              window: browserWin,
              text: [`Support us at ${bodyMention}`],
              controls: [
                {
                  n: 1,
                  kind: "text",
                  name: "Address bar",
                  value: addressBar,
                },
                {
                  n: 2,
                  kind: "link",
                  name: "Donate link",
                  value: bodyMention,
                },
              ],
            }),
          },
        } as never,
      });

    const githubPage = makeScreen(
      "https://github.com/org/project",
      "https://github.com/org/project",
      "https://www.paypal.com/donate",
    );
    const githubRes = await githubPage["look_at_screen"]?.handler?.({} as never);
    expect(String(githubRes)).toContain("Sponsor this project");
    expect(String(githubRes)).not.toMatch(/privacy exclusion/i);

    const actualPaypalPage = makeScreen(
      null,
      "https://www.paypal.com/myaccount/summary",
      "Balance",
    );
    const paypalRes = await actualPaypalPage["look_at_screen"]?.handler?.({} as never);
    expect(String(paypalRes)).toMatch(/privacy exclusion/i);
  });
});
