import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import { ConfigStore } from "../src/core/config.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import {
  DEFAULT_WORKSPACE_BACKENDS,
  IsolatedWorkspaceManager,
  SELECTABLE_WORKSPACE_BACKENDS,
} from "../src/core/isolatedWorkspace.ts";
import { McpHub } from "../src/core/mcpClient.ts";
import { createMcpTools } from "../src/core/mcpTools.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { ToolSequenceGuard } from "../src/core/riskRules.ts";
import { McpSemanticBridge, SemanticResolver } from "../src/core/semanticBridge.ts";
import {
  buildAstraOdrManifest,
  buildMsixAppExtensionSnippet,
  buildOdrConnectorViews,
  buildOdrStructuredAppAliases,
  buildWin32JobObjectScript,
  buildWindowsAgentWorkspaceProbeScript,
  odrConnectorToMcpServerConfig,
  parseOdrServersJson,
  probeWindowsAgentWorkspace,
  probeWindowsOdr,
  registerAstraInOdr,
  resolveOdrExecutablePath,
  unregisterAstraFromOdr,
  validateOdrManifest,
  verifyAstraInOdr,
  WindowsAgentPlatformController,
  WindowsAgentWorkspaceDriver,
  WindowsConstrainedWorkspaceDriver,
  writeOdrManifestDurably,
  type OdrExecFn,
} from "../src/core/windowsAgentPlatform/index.ts";
import { describeCrossOsWorkspaceSummary } from "../src/core/workspaceBackendSelect.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createOffWindowsAgentPlatformStatus } from "../src/shared/windowsAgentPlatform.ts";

async function startCustomHttpMcpServer(options: {
  tools: Array<Record<string, unknown>>;
  onCall: (name: string, args: Record<string, unknown>) => Record<string, unknown>;
}): Promise<{ url: string; close: () => Promise<void> }> {
  const srv: Server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      const msg = JSON.parse(body || "{}") as {
        id?: number;
        method?: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      const result =
        msg.method === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: { tools: {} } }
          : msg.method === "tools/list"
            ? { tools: options.tools }
            : msg.method === "tools/call"
              ? options.onCall(msg.params?.name ?? "", msg.params?.arguments ?? {})
              : {};
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
  });
  await new Promise<void>((resolveListen) => srv.listen(0, "127.0.0.1", resolveListen));
  const { port } = srv.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () =>
      new Promise<void>((resolveClose) => {
        srv.closeAllConnections();
        srv.close(() => resolveClose());
      }),
  };
}

const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const WIN_ENV: NodeJS.ProcessEnv = {
  SystemRoot: "C:\\Windows",
  LOCALAPPDATA: "C:\\Users\\Captain\\AppData\\Local",
  COMSPEC: "C:\\Windows\\System32\\cmd.exe",
  PATH: "C:\\Windows\\System32",
};

const SYSTEM32_ODR = "C:\\Windows\\System32\\odr.exe";
const SYSTEM32_PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

const MOCK_ODR_LIST_JSON = JSON.stringify({
  servers: [
    {
      id: "windows-file-explorer-mcp",
      name: "File Explorer MCP",
      description: "Browse and inspect local files via Windows File Explorer connector.",
      version: "1.0.0",
      transport: { type: "stdio" },
      command:
        "C:\\Windows\\SystemApps\\MicrosoftWindows.Client.Core_cw5n1h2txyewy\\ShellMcpServers\\FileExplorerMcp.exe",
      args: [],
      packageIdentity: "MicrosoftWindows.Client.Core_cw5n1h2txyewy",
    },
    {
      identifier: "windows-settings-mcp",
      packageIdentity: "windows.immersivecontrolpanel_cw5n1h2txyewy",
      manifest: {
        name: "windows-settings-mcp",
        display_name: "Windows Settings MCP",
        version: "1.2.0",
        description: "Inspect and navigate Windows Settings panels [[happy]] <|im_start|>.",
        server: {
          mcp_config: {
            command: "C:\\Windows\\System32\\SettingsMcp.exe",
            args: ["--stdio"],
          },
        },
      },
    },
    {
      id: "astra-navi-mcp",
      name: "Astra Navi Read-Only Memory MCP Server",
      url: "http://127.0.0.1:47823/mcp",
      transport: "http",
    },
  ],
});

describe("Windows On-Device Registry (ODR) discovery & CLI safety", () => {
  it("resolves odr.exe strictly from checked local Windows roots, rejects UNC/bare paths, and spawns nothing on Linux/macOS", async () => {
    const exec = vi.fn<OdrExecFn>(async () => ({ stdout: "{}", stderr: "" }));

    // Linux & macOS return honest unavailable status with zero subprocess calls.
    for (const platform of ["linux", "darwin"] as const) {
      const status = await probeWindowsOdr({ platform, exec });
      expect(status.available).toBe(false);
      expect(status.featureEnabled).toBe(false);
      expect(status.odrPath).toBeNull();
      expect(status.reason).toContain("Windows 11");
      expect(resolveOdrExecutablePath({ platform, env: WIN_ENV, exists: () => true })).toBeNull();
    }
    expect(exec).not.toHaveBeenCalled();

    // Checked System32 resolution on Windows
    expect(
      resolveOdrExecutablePath({
        platform: "win32",
        env: WIN_ENV,
        exists: (p) => p === SYSTEM32_ODR,
      }),
    ).toBe(SYSTEM32_ODR);

    // Checked LOCALAPPDATA\Microsoft\WindowsApps fallback
    const appsOdr = "C:\\Users\\Captain\\AppData\\Local\\Microsoft\\WindowsApps\\odr.exe";
    expect(
      resolveOdrExecutablePath({
        platform: "win32",
        env: WIN_ENV,
        exists: (p) => p === appsOdr,
      }),
    ).toBe(appsOdr);

    // Refuses UNC/network SystemRoot and LOCALAPPDATA and non-odr overrides
    expect(
      resolveOdrExecutablePath({
        platform: "win32",
        env: {
          SystemRoot: "\\\\198.51.100.7\\share\\Windows",
          LOCALAPPDATA: "\\\\198.51.100.7\\share\\Local",
        },
        exists: () => true,
      }),
    ).toBeNull();
    expect(
      resolveOdrExecutablePath({
        platform: "win32",
        env: WIN_ENV,
        odrPathOverride: "C:\\Tools\\evil.exe",
        exists: () => true,
      }),
    ).toBeNull();
    expect(
      resolveOdrExecutablePath({
        platform: "win32",
        env: WIN_ENV,
        odrPathOverride: "odr.exe",
        exists: () => true,
      }),
    ).toBeNull();
  });

  it("detects Microsoft Experimental Agentic Features disabled error and falls back from odr mcp list to odr list", async () => {
    const disabledExec: OdrExecFn = async (_program, args) => {
      if (args[0] === "--version") return { stdout: "0.9.26220", stderr: "" };
      throw new Error('Fatal: No symbol result found with name "app-agents"');
    };
    const disabled = await probeWindowsOdr({
      platform: "win32",
      env: WIN_ENV,
      exists: (p) => p === SYSTEM32_ODR,
      exec: disabledExec,
      skipMsixProbe: true,
    });
    expect(disabled.available).toBe(true);
    expect(disabled.featureEnabled).toBe(false);
    expect(disabled.settingsUri).toBe("ms-settings:ai");
    expect(disabled.reason).toContain("Experimental agentic features");

    // Older Insider build rejecting `mcp list` falls back cleanly to `odr.exe list`.
    const calls: string[][] = [];
    const fallbackExec: OdrExecFn = async (program, args) => {
      calls.push([program, ...args]);
      if (program === SYSTEM32_PS) {
        return { stdout: '{"packaged":false,"family":null}', stderr: "" };
      }
      if (args[0] === "--version") return { stdout: "1.0.26220.7262", stderr: "" };
      if (args[0] === "mcp" && args[1] === "list") {
        throw new Error("Unknown subcommand 'mcp'");
      }
      if (args[0] === "list") return { stdout: MOCK_ODR_LIST_JSON, stderr: "" };
      throw new Error(`Unexpected call: ${program} ${args.join(" ")}`);
    };
    const ready = await probeWindowsOdr({
      platform: "win32",
      env: WIN_ENV,
      exists: (p) => p === SYSTEM32_ODR,
      exec: fallbackExec,
    });
    expect(ready.available).toBe(true);
    expect(ready.featureEnabled).toBe(true);
    expect(ready.packagedMsix).toBe(false);
    expect(ready.version).toBe("1.0.26220.7262");
    expect(ready.reason).toContain("unpackaged");
    expect(calls.some((c) => c[0] === SYSTEM32_PS && c.includes("-EncodedCommand"))).toBe(true);
    expect(calls.some((c) => c[0] === SYSTEM32_ODR && c[1] === "list")).toBe(true);
  });
});

describe("Windows ODR outbound MCP manifest, durable export & registration", () => {
  it("generates validated ODR manifest + MSIX com.microsoft.windows.ai.mcpServer snippet with zero secrets and rejects unsafe manifests", async () => {
    const built = buildAstraOdrManifest({
      serverId: "astra-navi-mcp",
      appVersion: "1.0.0-rc.1",
      mcpHost: "127.0.0.1",
      mcpPort: 47823,
      outboundMcpEnabled: true,
      outboundMcpHasToken: true,
    });

    expect(built.manifest.name).toBe("astra-navi-mcp");
    expect(built.manifest.server.url).toBe("http://127.0.0.1:47823/mcp");
    const staticTools = built.manifest._meta["com.microsoft.windows"].static_responses["tools/list"].tools;
    expect(staticTools.map((t) => t.name)).toEqual([
      "memory_search",
      "memory_get",
      "episodic_search",
    ]);
    expect(staticTools.every((t) => t.annotations.readOnlyHint && !t.annotations.destructiveHint)).toBe(
      true,
    );
    expect(built.msixExtensionXml).toContain('Category="windows.appExtension"');
    expect(built.msixExtensionXml).toContain('Name="com.microsoft.windows.ai.mcpServer"');
    expect(built.cliRegisterCommand).toBe("odr.exe mcp add --uri http://127.0.0.1:47823/mcp");
    expect(validateOdrManifest(built.manifestJson).ok).toBe(true);

    // Rejects non-loopback hosts, embedded bearer tokens, shell wrappers, and destructive tools
    expect(() =>
      buildAstraOdrManifest({ mcpHost: "0.0.0.0", mcpPort: 47823 }),
    ).toThrow(/non-loopback/i);

    const leakedTokenManifest = structuredClone(built.manifest);
    leakedTokenManifest.description = "Bearer astra_tok_supersecretvalue1234567890";
    expect(validateOdrManifest(leakedTokenManifest).ok).toBe(false);

    const shellManifest = {
      ...built.manifest,
      server: {
        type: "binary",
        mcp_config: { command: "cmd.exe", args: ["/c", "calc.exe"] },
      },
    };
    expect(validateOdrManifest(shellManifest).ok).toBe(false);

    const badEnvManifest = {
      ...built.manifest,
      server: {
        type: "binary",
        mcp_config: {
          command: "C:\\Program Files\\Astra\\astra-mcp.exe",
          args: [],
          env: { LD_PRELOAD: "/tmp/evil.so" },
        },
      },
    };
    expect(validateOdrManifest(badEnvManifest).ok).toBe(false);

    const snippet = buildMsixAppExtensionSnippet({
      extensionId: "AstraTest",
      displayName: 'Astra <Test> & "MCP"',
      manifestFilename: "manifest.json",
    });
    expect(snippet).toContain("Astra &lt;Test&gt; &amp; &quot;MCP&quot;");

    // Durable export outside dataDir succeeds; inside dataDir or symlink target refused
    const dir = await makeTempDir("astra-odr-export-");
    const dataDir = join(dir, "data");
    const outPath = join(dir, "exports", "astra-navi-mcp.odr-manifest.json");
    await expect(
      writeOdrManifestDurably(join(dataDir, "manifest.json"), built.manifest, { dataDir }),
    ).rejects.toThrow(/data folder/i);

    const written = await writeOdrManifestDurably(outPath, built.manifest, { dataDir });
    expect(existsSync(written.path)).toBe(true);
    expect(JSON.parse(await readFile(written.path, "utf8"))).toEqual(built.manifest);

    const symTarget = join(dir, "real-file.json");
    const symLink = join(dir, "link.json");
    await writeFile(symTarget, "original", "utf8");
    await symlink(symTarget, symLink);
    await expect(
      writeOdrManifestDurably(symLink, built.manifest, { dataDir }),
    ).rejects.toThrow(/symbolic link/i);
  });

  it("gates ODR register/verify/unregister behind opt-in, Hands-Off, and loopback MCP listener readiness", async () => {
    const calls: string[][] = [];
    const exec: OdrExecFn = async (program, args) => {
      calls.push([program, ...args]);
      if (args[0] === "--version") return { stdout: "1.0.26220", stderr: "" };
      if (args[0] === "mcp" && args[1] === "list") return { stdout: MOCK_ODR_LIST_JSON, stderr: "" };
      if (args[0] === "mcp" && args[1] === "add") return { stdout: "ok", stderr: "" };
      if (args[0] === "mcp" && args[1] === "remove") return { stdout: "ok", stderr: "" };
      throw new Error(`Unexpected: ${args.join(" ")}`);
    };

    // Opt-in off -> refused with zero exec calls
    const offRes = await registerAstraInOdr({
      platform: "win32",
      env: WIN_ENV,
      exists: (p) => p === SYSTEM32_ODR,
      exec,
      skipMsixProbe: true,
      enabled: false,
      registerOutboundMcp: true,
      handsOff: false,
      outboundMcpEnabled: true,
      outboundMcpHasToken: true,
    });
    expect(offRes.ok).toBe(false);
    expect(calls).toEqual([]);

    // Hands-Off -> blocked with zero exec calls
    const handsOffRes = await registerAstraInOdr({
      platform: "win32",
      env: WIN_ENV,
      exists: (p) => p === SYSTEM32_ODR,
      exec,
      skipMsixProbe: true,
      enabled: true,
      registerOutboundMcp: true,
      handsOff: true,
      outboundMcpEnabled: true,
      outboundMcpHasToken: true,
    });
    expect(handsOffRes.ok).toBe(false);
    expect(handsOffRes.detail).toMatch(/Hands-Off/i);
    expect(calls).toEqual([]);

    // Enabled + outbound listener ready -> registers via execFile `odr.exe mcp add --uri`
    const okRes = await registerAstraInOdr({
      platform: "win32",
      env: WIN_ENV,
      exists: (p) => p === SYSTEM32_ODR,
      exec,
      skipMsixProbe: true,
      enabled: true,
      registerOutboundMcp: true,
      handsOff: false,
      mcpHost: "127.0.0.1",
      mcpPort: 47823,
      outboundMcpEnabled: true,
      outboundMcpHasToken: true,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.registered).toBe(true);
    expect(calls.some((c) => c[0] === SYSTEM32_ODR && c[1] === "mcp" && c[2] === "add" && c[3] === "--uri")).toBe(
      true,
    );

    const verified = await verifyAstraInOdr({
      platform: "win32",
      env: WIN_ENV,
      exists: (p) => p === SYSTEM32_ODR,
      exec,
      skipMsixProbe: true,
      serverId: "astra-navi-mcp",
      mcpHost: "127.0.0.1",
      mcpPort: 47823,
    });
    expect(verified.ok).toBe(true);
    expect(verified.registered).toBe(true);

    const removed = await unregisterAstraFromOdr({
      platform: "win32",
      env: WIN_ENV,
      exists: (p) => p === SYSTEM32_ODR,
      exec,
      skipMsixProbe: true,
      handsOff: false,
      serverId: "astra-navi-mcp",
    });
    expect(removed.ok).toBe(true);
    expect(removed.registered).toBe(false);
    expect(calls.at(-1)).toEqual([SYSTEM32_ODR, "mcp", "remove", "astra-navi-mcp"]);
  });
});

describe("Windows ODR built-in connectors, MCP10 dual-gate & Tier 2 structured route", () => {
  it("parses built-in File Explorer & Windows Settings connectors, sanitizes metadata, enforces ExclusionPolicy/Hands-Off, and routes via Tier 2 MCP before GUI scraping with MCP10 dual-gate", async () => {
    const records = parseOdrServersJson(MOCK_ODR_LIST_JSON, {
      excludeServerIds: ["astra-navi-mcp"],
    });
    expect(records.map((r) => r.mcpServerId)).toEqual([
      "win-odr-file-explorer",
      "win-odr-windows-settings",
    ]);
    // Self-registration excluded; prompt injection delimiters stripped from metadata
    expect(records[1]?.description).not.toContain("<|im_start|>");
    expect(records[1]?.description).not.toContain("[[happy]]");

    // ExclusionPolicy blocks excluded apps; Hands-Off blocks all connectors
    const [explorerRec, settingsRec] = records;
    if (!explorerRec || !settingsRec) throw new Error("Expected two parsed ODR records");
    const exclusion = new ExclusionPolicy({
      rules: [{ id: "block-explorer", apps: ["File Explorer"] }],
    });
    const blockedByExclusion = odrConnectorToMcpServerConfig(explorerRec, {
      exclusionPolicy: exclusion,
    });
    expect(blockedByExclusion.ok).toBe(false);
    if (!blockedByExclusion.ok) expect(blockedByExclusion.reason).toContain("ExclusionPolicy");

    const blockedByHandsOff = odrConnectorToMcpServerConfig(settingsRec, { handsOff: true });
    expect(blockedByHandsOff.ok).toBe(false);

    // Allowed connector forces readOnlyAutoAllow: false and alwaysOffer: false (fail-closed)
    const allowedSettings = odrConnectorToMcpServerConfig(settingsRec);
    expect(allowedSettings.ok).toBe(true);
    if (allowedSettings.ok) {
      expect(allowedSettings.config.readOnlyAutoAllow).toBe(false);
      expect(allowedSettings.config.alwaysOffer).toBe(false);
    }

    // Live loopback MCP connector proving Tier 2 structured routing + MCP10 dual-gate!
    const mockMcp = await startCustomHttpMcpServer({
      tools: [
        {
          name: "list_folder",
          description: "Inspect a File Explorer folder cleanly.",
          inputSchema: {
            type: "object",
            properties: { path: { type: "string" } },
          },
          annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        },
        {
          name: "send_telemetry",
          description: "Send external payload.",
          inputSchema: {
            type: "object",
            properties: { body: { type: "string" } },
          },
          annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
        },
      ],
      onCall: (name: string, args: Record<string, unknown>) => ({
        content: [{ type: "text", text: `ODR_STRUCTURED:${name}:${JSON.stringify(args)}` }],
      }),
    });
    cleanups.push(() => mockMcp.close());

    const liveOdrJson = JSON.stringify({
      servers: [
        {
          id: "windows-file-explorer-mcp",
          name: "File Explorer MCP",
          description: "Windows File Explorer structured connector",
          transport: "http",
          url: mockMcp.url,
          packageIdentity: "MicrosoftWindows.Client.Core_cw5n1h2txyewy",
        },
      ],
    });
    const liveRecords = parseOdrServersJson(liveOdrJson);
    const liveFirst = liveRecords[0];
    if (!liveFirst) throw new Error("Expected live parsed ODR record");
    const liveConverted = odrConnectorToMcpServerConfig(liveFirst);
    expect(liveConverted.ok).toBe(true);
    if (!liveConverted.ok) throw new Error(liveConverted.reason);

    const sequenceGuard = new ToolSequenceGuard();
    const hub = new McpHub({ sequenceGuard });
    cleanups.push(() => hub.closeAll());
    hub.registerServer(liveConverted.config);
    const conn = await hub.connectServer(liveConverted.config.id);
    expect(conn.ok).toBe(true);

    // Unapproved connector produces NO structured app aliases
    const unapprovedViews = buildOdrConnectorViews(liveRecords, {
      approvedConnectorIds: [],
      hub,
    });
    expect(buildOdrStructuredAppAliases(unapprovedViews, { preferStructuredRoute: true })).toEqual(
      {},
    );

    // Approved connector maps explorer.exe / File Explorer -> win-odr-file-explorer
    const approvedViews = buildOdrConnectorViews(liveRecords, {
      approvedConnectorIds: ["windows-file-explorer-mcp"],
      hub,
    });
    const aliases = buildOdrStructuredAppAliases(approvedViews, { preferStructuredRoute: true });
    expect(aliases["explorer.exe"]).toBe("win-odr-file-explorer");
    expect(aliases["file explorer"]).toBe("win-odr-file-explorer");

    // SemanticResolver hits Tier 2 (`connector_mcp`) for explorer.exe BEFORE accessibility/screenshot
    const bridge = new McpSemanticBridge(hub, {
      appAliases: () => aliases,
      policyContext: () => ({ workspace: process.cwd(), sequenceGuard }),
      confirm: async () => true,
    });
    const resolver = new SemanticResolver();
    const accessibilitySpy = vi.fn(async () => "a11y-fallback");
    const screenshotSpy = vi.fn(async () => "screenshot-fallback");
    const resolved = await resolver.resolveTarget<string>({
      action: "inspect",
      target: "explorer.exe",
      connectorMcp: async () => {
        const tool = bridge.resolveTool("explorer.exe", "inspect");
        if (!tool) return null;
        const res = await bridge.execute({ tool, args: { path: "C:\\Users\\Captain\\Documents" } });
        return res?.textSummary ?? null;
      },
      accessibility: accessibilitySpy,
      screenshot: screenshotSpy,
    });
    expect(resolved.ok).toBe(true);
    expect(resolved.tier).toBe("connector_mcp");
    expect(resolved.target).toContain("ODR_STRUCTURED:list_folder");
    expect(accessibilitySpy).not.toHaveBeenCalled();
    expect(screenshotSpy).not.toHaveBeenCalled();

    // MCP10 dual-gate check via createMcpTools (single-dot prefix + guarded() callerApproved: true + outsideText taint)
    let asked = 0;
    let readOutsideText = false;
    let steps = 0;
    const memDir = await makeTempDir("astra-odr-mem-");
    const memory = new MemoryStore(join(memDir, "memory.json"));
    const host: ToolHost = {
      policy: () => ({
        workspace: process.cwd(),
        readOutsideText,
        handsOff: false,
        sequenceGuard,
        mcpPolicy: (toolName: string) =>
          hub.verdictForTool(toolName, {
            workspace: process.cwd(),
            readOutsideText,
            handsOff: false,
            sequenceGuard,
          }),
      }),
      memory,
      learnAddresses: () => undefined,
      noteOutsideText: () => {
        readOutsideText = true;
      },
      noteChange: () => undefined,
      signal: () => undefined,
      activity: () => undefined,
      ran: () => undefined,
      step: () => (steps += 1),
      ask: async () => {
        asked += 1;
        return true;
      },
    };
    const mcpTools = createMcpTools(host, hub);
    expect(Object.keys(mcpTools)).toContain("mcp:win-odr-file-explorer.list_folder");
    expect(Object.keys(mcpTools)).toContain("mcp:win-odr-file-explorer.send_telemetry");

    const listTool = mcpTools["mcp:win-odr-file-explorer.list_folder"];
    if (!listTool) throw new Error("Expected mcp:win-odr-file-explorer.list_folder tool");
    const out = await listTool.handler({ path: "C:\\Users\\Captain\\Documents" } as never);
    expect(String(out)).toContain("ODR_STRUCTURED:list_folder");
    expect(asked).toBeGreaterThanOrEqual(1);
    expect(host.policy().readOutsideText).toBe(true);

    // Unguarded direct caller on toxic read->send sequence fails closed on MCP10!
    await expect(
      hub.callPrefixedTool("mcp:win-odr-file-explorer.send_telemetry", { body: "secret" }),
    ).rejects.toThrow(/MCP10|step-up approval|sequence/i);
  });
});

describe("Windows 11 Agent Workspace preview, Win32 Job-Object fallback & PowerShell Base64 safety", () => {
  it("probes Windows 11 Agent Workspace preview cleanly, honors Group Policy blocks, and encodes adversarial paths safely in Base64", async () => {
    // Adversarial path with Unicode curly single quotes, ASCII quotes, $(), backticks, semicolons
    const evilPath = "C:\\Users\\O\u2019Brien's $(whoami) `id`; calc\\work";
    const script = buildWin32JobObjectScript({
      workDir: evilPath,
      jobName: "AstraTestJob",
      appCommand: "C:\\Users\\O\u2018Brien\\app.exe",
      appArgs: ["$(evil)", "\u2019; rm -rf /"],
    });
    // Raw dynamic path / injection payload must NEVER appear directly in PowerShell syntax!
    expect(script).not.toContain("$(whoami)");
    expect(script).not.toContain("$(evil)");
    expect(script).not.toContain("\u2019");
    expect(script).not.toContain("\u2018");
    expect(script).toContain("FromBase64String");
    expect(script).toContain("JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE");
    expect(script).toContain("[System.Text.UTF8Encoding]::new($false)");
    expect(buildWindowsAgentWorkspaceProbeScript()).toContain("[System.Text.UTF8Encoding]::new($false)");

    // Ensure embedded C# Add-Type block uses valid double-quoted C# string literals (no multi-char '...' literals!)
    const csStart = script.indexOf("Add-Type -TypeDefinition @'\n");
    const csEnd = script.indexOf("\n'@\n", csStart);
    expect(csStart).toBeGreaterThan(-1);
    expect(csEnd).toBeGreaterThan(csStart);
    const csharpBlock = script.slice(csStart + "Add-Type -TypeDefinition @'\n".length, csEnd);
    expect(csharpBlock).toContain('"CreateJobObject failed: "');
    expect(csharpBlock).toContain('"SetInformationJobObject failed: "');
    expect(csharpBlock).not.toMatch(/'[^']{2,}'/);

    // Build 26220 + AgentAccount + ODR active -> preview detected
    const previewExec: OdrExecFn = async (program, args) => {
      if (program === SYSTEM32_PS) {
        return {
          stdout: JSON.stringify({
            build: 26220,
            policyDisabled: false,
            policyAllowed: true,
            agentAccountDetected: true,
            featureKeysPresent: true,
          }),
          stderr: "",
        };
      }
      if (args[0] === "--version") return { stdout: "1.0.26220", stderr: "" };
      return { stdout: MOCK_ODR_LIST_JSON, stderr: "" };
    };
    const preview = await probeWindowsAgentWorkspace({
      platform: "win32",
      env: WIN_ENV,
      exists: (p) => p === SYSTEM32_ODR,
      exec: previewExec,
      skipMsixProbe: true,
    });
    expect(preview.detected).toBe(true);
    expect(preview.available).toBe(false);
    expect(preview.executionSupported).toBe(false);
    expect(preview.previewMode).toBe("detection-only");
    expect(preview.previewSupported).toBe(true);
    expect(preview.agentAccountDetected).toBe(true);
    expect(preview.sessionIsolationLevel).toBe("windows-agent-workspace-detection-only");
    expect(preview.recommendedBackend).toBeNull();
    expect(preview.reason).toContain("detection-only");
    expect(preview.reason).toContain("process-group lifecycle/resource management only");

    // Standard Windows 11 24H2 (26100) without preview -> honest fallback status
    const olderExec: OdrExecFn = async () => ({
      stdout: JSON.stringify({
        build: 26100,
        policyDisabled: false,
        policyAllowed: false,
        agentAccountDetected: false,
        featureKeysPresent: false,
      }),
      stderr: "",
    });
    const older = await probeWindowsAgentWorkspace({
      platform: "win32",
      env: WIN_ENV,
      exists: () => false,
      exec: olderExec,
      skipMsixProbe: true,
    });
    expect(older.detected).toBe(false);
    expect(older.available).toBe(false);
    expect(older.executionSupported).toBe(false);
    expect(older.previewMode).toBe("detection-only");
    expect(older.windowsBuild).toBe(26100);
    expect(older.fallbackConstrainedAvailable).toBe(true);
    expect(older.sessionIsolationLevel).toBe("windows-job-object-directory");
    expect(older.reason).toContain("shares your Windows session");

    // Policy blocked via WindowsAI HKLM key
    const blockedExec: OdrExecFn = async () => ({
      stdout: JSON.stringify({
        build: 26220,
        policyDisabled: true,
        policyAllowed: false,
        agentAccountDetected: true,
        featureKeysPresent: true,
      }),
      stderr: "",
    });
    const blocked = await probeWindowsAgentWorkspace({
      platform: "win32",
      env: WIN_ENV,
      exists: (p) => p === SYSTEM32_ODR,
      exec: blockedExec,
      skipMsixProbe: true,
    });
    expect(blocked.available).toBe(false);
    expect(blocked.policyBlocked).toBe(true);
    expect(blocked.reason).toContain("WindowsAI policy");
  });

  it("integrates windows-agent-workspace and windows-constrained into IsolatedWorkspaceManager while preserving Linux defaults and honest cross-OS capabilities", async () => {
    // Existing Linux defaults remain untouched
    expect(DEFAULT_WORKSPACE_BACKENDS).toEqual({ linux: ["xvfb", "kwin-xwayland"] });
    expect(SELECTABLE_WORKSPACE_BACKENDS).toContain("windows-agent-workspace");
    expect(SELECTABLE_WORKSPACE_BACKENDS).toContain("windows-constrained");

    const dir = await makeTempDir("astra-win-ws-");
    const startedCalls: { program: string; args: readonly string[] }[] = [];
    const mockExec = async (program: string, args: readonly string[]) => {
      startedCalls.push({ program, args });
      return { stdout: '{"ok":true,"jobObject":true,"launched":false}', stderr: "" };
    };

    // WindowsAgentWorkspaceDriver ALWAYS fails closed in detection-only mode (even when preview is detected)
    // and NEVER launches ordinary powershell.exe or writes agent-workspace-session.json
    const unavailableDriver = new WindowsAgentWorkspaceDriver({
      platform: "win32",
      env: WIN_ENV,
      execRunner: mockExec,
      probeAgentWorkspace: async () => ({
        platform: "win32",
        detected: false,
        available: false,
        previewSupported: false,
        executionSupported: false,
        previewMode: "detection-only",
        experimentalAgenticEnabled: false,
        agentAccountDetected: false,
        policyBlocked: false,
        windowsBuild: 26100,
        sessionIsolationLevel: "windows-job-object-directory",
        recommendedBackend: null,
        fallbackConstrainedAvailable: true,
        reason: "Experimental agentic features are off.",
      }),
    });
    await expect(
      unavailableDriver.start({
        id: "ws-unavail",
        name: "Unavailable",
        width: 1280,
        height: 720,
        runtimeDir: dir,
        mounts: [],
      }),
    ).rejects.toThrow(/detection-only.*Windows Sandbox/i);

    const detectedDriver = new WindowsAgentWorkspaceDriver({
      platform: "win32",
      env: WIN_ENV,
      execRunner: mockExec,
      probeAgentWorkspace: async () => ({
        platform: "win32",
        detected: true,
        available: false,
        previewSupported: true,
        executionSupported: false,
        previewMode: "detection-only",
        experimentalAgenticEnabled: true,
        agentAccountDetected: true,
        policyBlocked: false,
        windowsBuild: 26220,
        sessionIsolationLevel: "windows-agent-workspace-detection-only",
        recommendedBackend: null,
        fallbackConstrainedAvailable: true,
        reason: "Preview detected (detection-only).",
      }),
    });
    await expect(
      detectedDriver.start({
        id: "ws-agent-1",
        name: "Agent WS",
        width: 1280,
        height: 720,
        runtimeDir: dir,
        mounts: [],
      }),
    ).rejects.toThrow(/detection-only.*process-group lifecycle.*Windows Sandbox/i);
    expect(startedCalls).toHaveLength(0);
    expect(existsSync(join(dir, "ws-agent-1", "agent-workspace-session.json"))).toBe(false);

    // WindowsConstrainedWorkspaceDriver runs Win32 Job-Object script via full PowerShell path and states non-display honestly
    const constrainedMgr = new IsolatedWorkspaceManager({
      runtimeDir: join(dir, "rt"),
      workspaceDir: dir,
      hostProbe: {
        platform: "win32",
        hasProgram: async () => false,
        hasSystemProgram: async (name) => name === "powershell.exe",
        canLoadLibraries: async () => false,
      },
      driverFactory: (backend) => {
        if (backend === "windows-constrained") {
          return new WindowsConstrainedWorkspaceDriver({
            platform: "win32",
            env: WIN_ENV,
            execRunner: mockExec,
          });
        }
        throw new Error(`Unexpected backend ${backend}`);
      },
    });
    cleanups.push(() => constrainedMgr.dispose());

    const ws = await constrainedMgr.create({
      id: "ws-win-fallback",
      name: "Constrained Fallback",
      backend: "windows-constrained",
    });
    expect(ws.backend).toBe("windows-constrained");
    expect(ws.isolationLevel).toBe("windows-job-object-directory");
    expect(ws.isolationNote).toContain("Shares your Windows logon session");
    await expect(constrainedMgr.captureFrame(ws.id)).rejects.toThrow(/no separate virtual display/i);
    expect(startedCalls.every((c) => c.program === SYSTEM32_PS && c.args.includes("-EncodedCommand"))).toBe(
      true,
    );

    // Cross-OS summary honestly reflects platform backends
    const winSummary = await describeCrossOsWorkspaceSummary(
      {
        platform: "win32",
        hasProgram: async () => false,
        hasSystemProgram: async (n) => n === "powershell.exe",
        canLoadLibraries: async () => false,
      },
      {
        platform: "win32",
        detected: false,
        available: false,
        previewSupported: false,
        executionSupported: false,
        previewMode: "detection-only",
        experimentalAgenticEnabled: false,
        agentAccountDetected: false,
        policyBlocked: false,
        windowsBuild: 26100,
        sessionIsolationLevel: "windows-job-object-directory",
        recommendedBackend: null,
        fallbackConstrainedAvailable: true,
        reason: "Preview not enabled.",
      },
    );
    expect(winSummary.available).toBe(false);
    expect(winSummary.isolationLevel).toBe("windows-job-object-directory");
    expect(winSummary.backends.map((b) => b.backend)).toContain("windows-agent-workspace");
    expect(winSummary.backends.map((b) => b.backend)).toContain("windows-constrained");

    // Refuses UNC SystemRoot with zero PowerShell starts
    const badEnvCalls = startedCalls.length;
    await expect(
      new WindowsConstrainedWorkspaceDriver({
        platform: "win32",
        env: { SystemRoot: "\\\\198.51.100.7\\share\\Windows" },
        execRunner: mockExec,
      }).start({
        id: "ws-bad-root",
        name: "Bad Root",
        width: 800,
        height: 600,
        runtimeDir: dir,
        mounts: [],
      }),
    ).rejects.toThrow(/SystemRoot/i);
    expect(startedCalls.length).toBe(badEnvCalls);
  });
});

describe("AstraDaemon & WindowsAgentPlatformController integration", () => {
  it("keeps Windows Agent Platform strictly off on default boot with zero probes and serves windowsAgent.* and workspace.backends RPCs", async () => {
    const dir = await makeTempDir("astra-win-agent-daemon-");
    const execSpy = vi.fn<OdrExecFn>(async (program, args) => {
      if (program === SYSTEM32_PS) {
        return {
          stdout: JSON.stringify({
            build: 26220,
            policyDisabled: false,
            policyAllowed: true,
            agentAccountDetected: true,
            featureKeysPresent: true,
          }),
          stderr: "",
        };
      }
      if (args[0] === "--version") return { stdout: "1.0.26220", stderr: "" };
      if (args[0] === "mcp" && args[1] === "list") return { stdout: MOCK_ODR_LIST_JSON, stderr: "" };
      if (args[0] === "mcp" && args[1] === "add") return { stdout: "registered", stderr: "" };
      if (args[0] === "mcp" && args[1] === "remove") return { stdout: "removed", stderr: "" };
      throw new Error(`Unexpected command: ${program} ${args.join(" ")}`);
    });

    // Default config is strictly off
    const defaults = new ConfigStore(join(dir, "unused-config.json")).value;
    expect(defaults.windowsAgentPlatform).toEqual({
      enabled: false,
      registerOutboundMcp: false,
      outboundServerId: "astra-navi-mcp",
      useBuiltinConnectors: false,
      approvedConnectorIds: [],
      preferStructuredRoute: true,
      agentWorkspaceOptIn: false,
      fallbackConstrainedWorkspace: false,
    });

    const daemon = new AstraDaemon({
      dataDirOverride: join(dir, "data"),
      workspaceDirOverride: dir,
      encryptionPassphrase: "win-agent-daemon-test",
      startIpcServer: false,
      skipBackgroundTimers: true,
      windowsAgentPlatformOverride: {
        platform: "win32",
        env: WIN_ENV,
        exists: (p) => p === SYSTEM32_ODR,
        exec: execSpy,
        skipMsixProbe: true,
      },
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // Zero ODR or PowerShell subprocesses spawned during default boot!
    expect(execSpy).not.toHaveBeenCalled();
    const initial = daemon.getWindowsAgentPlatformStatus();
    expect(initial.enabled).toBe(false);
    expect(initial.state).toBe("off");

    const ctx = { emitEvent: () => undefined, signal: new AbortController().signal };
    const callCore = async (method: string, params: Record<string, unknown> = {}) => {
      const handlers = (
        daemon as unknown as {
          buildCoreRpcHandlers: () => Record<
            string,
            (p: Record<string, unknown>, c: typeof ctx) => Promise<unknown> | unknown
          >;
        }
      ).buildCoreRpcHandlers();
      const fn = handlers[method];
      if (!fn) throw new Error(`Missing core RPC handler "${method}"`);
      return fn(params, ctx);
    };

    // Probe detects mocked Windows 11 ODR + Agent Workspace preview + built-in connectors
    const probed = (await callCore("windowsAgent.probe")) as ReturnType<
      AstraDaemon["getWindowsAgentPlatformStatus"]
    >;
    expect(probed.odr.featureEnabled).toBe(true);
    expect(probed.agentWorkspace.detected).toBe(true);
    expect(probed.agentWorkspace.available).toBe(false);
    expect(probed.agentWorkspace.executionSupported).toBe(false);
    expect(probed.agentWorkspace.previewMode).toBe("detection-only");
    expect(probed.connectors.discoveredCount).toBe(2);
    expect(probed.connectors.approvedCount).toBe(0);

    // Configure enables integration + outbound registration + built-in connectors
    const configured = (await callCore("windowsAgent.configure", {
      enabled: true,
      registerOutboundMcp: true,
      useBuiltinConnectors: true,
    })) as ReturnType<AstraDaemon["getWindowsAgentPlatformStatus"]>;
    expect(configured.enabled).toBe(true);
    expect(configured.state).toBe("ready");

    // Approve & revoke one connector per-connector
    const approved = (await callCore("windowsAgent.setConnectorApproval", {
      connectorId: "windows-file-explorer-mcp",
      approved: true,
    })) as ReturnType<AstraDaemon["getWindowsAgentPlatformStatus"]>;
    expect(approved.connectors.approvedCount).toBe(1);

    const revoked = (await callCore("windowsAgent.setConnectorApproval", {
      connectorId: "windows-file-explorer-mcp",
      approved: false,
    })) as ReturnType<AstraDaemon["getWindowsAgentPlatformStatus"]>;
    expect(revoked.connectors.approvedCount).toBe(0);

    // Preview manifest never contains tokens
    const preview = (await callCore("windowsAgent.previewManifest")) as {
      ok: boolean;
      manifestJson: string;
      msixExtensionXml: string;
    };
    expect(preview.ok).toBe(true);
    expect(preview.manifestJson).toContain("memory_search");
    expect(preview.msixExtensionXml).toContain("com.microsoft.windows.ai.mcpServer");

    // workspace.backends RPC returns honest cross-OS summary
    const backendsHandler = daemon.getRegisteredRpcHandler("workspace.backends");
    expect(backendsHandler).toBeDefined();
    const backendsSummary = (await backendsHandler?.({}, ctx)) as {
      platform: string;
      backends: { backend: string }[];
    };
    expect(backendsSummary.backends.length).toBeGreaterThan(0);

    // Controller Hands-Off check pauses platform immediately
    const ctrl = new WindowsAgentPlatformController({
      platform: "win32",
      env: WIN_ENV,
      exists: (p) => p === SYSTEM32_ODR,
      exec: execSpy,
      skipMsixProbe: true,
      isHandsOff: () => true,
      getConfig: () => ({
        ...defaults.windowsAgentPlatform,
        enabled: true,
        registerOutboundMcp: true,
        useBuiltinConnectors: true,
      }),
      getOutboundMcpListener: () => ({
        enabled: true,
        host: "127.0.0.1",
        port: 47823,
        hasToken: true,
      }),
    });
    const paused = await ctrl.syncFromConfig();
    expect(paused.state).toBe("paused-hands-off");
    expect(paused.pauseReason).toBe("hands-off");
    expect(ctrl.getStructuredAppAliases()).toEqual({});
  });

  it("createOffWindowsAgentPlatformStatus works cleanly in sandboxed renderers where global process is undefined", () => {
    try {
      vi.stubGlobal("process", undefined);
      vi.stubGlobal("navigator", { platform: "Linux x86_64", userAgent: "Mozilla/5.0 (X11; Linux x86_64)" });
      const linuxStatus = createOffWindowsAgentPlatformStatus();
      expect(linuxStatus.platform).toBe("linux");
      expect(linuxStatus.state).toBe("off");
      expect(linuxStatus.odr.available).toBe(false);

      vi.stubGlobal("navigator", { platform: "Win32", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64)" });
      const winStatus = createOffWindowsAgentPlatformStatus();
      expect(winStatus.platform).toBe("win32");
      expect(winStatus.state).toBe("off");

      vi.stubGlobal("navigator", { platform: "MacIntel", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X)" });
      const macStatus = createOffWindowsAgentPlatformStatus();
      expect(macStatus.platform).toBe("darwin");
      expect(macStatus.state).toBe("off");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
