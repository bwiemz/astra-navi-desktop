import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  openTestMemory,
  openTestStore,
  probeContractTarget,
  probeTargetModule,
  requestLocalApi,
  type E2eSandbox,
} from "../harness.ts";

interface LocalApiServerLike {
  readonly baseUrl: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface LocalApiModuleLike extends Record<string, unknown> {
  LocalApiServer?: new (options: Record<string, unknown>) => LocalApiServerLike;
}

interface McpServerLike {
  readonly baseUrl?: string;
  close?(): Promise<void>;
  stop?(): Promise<void>;
}

interface McpServerModuleLike extends Record<string, unknown> {
  createMcpServer?: (options: Record<string, unknown>) => Promise<McpServerLike>;
}

interface EpisodicModuleLike extends Record<string, unknown> {
  EpisodicGraph?: new (store: unknown) => {
    recordEpisode(input: Record<string, unknown>): void;
  };
}

interface ExclusionPolicyModuleLike extends Record<string, unknown> {
  ExclusionPolicy?: new (options: Record<string, unknown>) => unknown;
}

interface CapabilityGrantsModuleLike extends Record<string, unknown> {
  CapabilityGrantStore?: new (options?: { home?: string }) => {
    issue(input: {
      taskId: string;
      principal?: string;
      tools: readonly string[];
      pathGlobs?: readonly string[];
      maxInvocations?: number;
    }): { grantId: string };
    get(grantId: string): { remainingInvocations: number } | null;
  };
}

interface WorkflowRecorderModuleLike extends Record<string, unknown> {
  WorkflowRecorder?: new (options: { dataDir: string }) => {
    startRecording(options: Record<string, unknown>): Promise<void>;
    recordStep(step: Record<string, unknown>): Promise<void>;
    stopRecording(): Promise<{ id: string }>;
    save?(spec: { id: string }): Promise<void>;
  };
}

interface WorkflowRunnerModuleLike extends Record<string, unknown> {
  WorkflowRunner?: new (options: Record<string, unknown>) => unknown;
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) await sb.dispose();
  }
});

describe("Tier 5 Adversarial — Episode context.url Filtering & LocalApiServer CapabilityGrant Enforcement", () => {
  it("filters ep.context.url across LocalApiServer /v1/memory/search and McpServer memory_search/episodic_search (including pathGlobs)", async () => {
    const sb = await makeSandbox("t5-ep-url-filter");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    const exclMod = await probeContractTarget<ExclusionPolicyModuleLike>(
      CONTRACT_TARGETS.exclusionPolicy,
    );
    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
    );
    const epMod = await probeTargetModule<EpisodicModuleLike>(
      "src/core/episodic.ts",
      "EpisodicGraph",
      ["EpisodicGraph"],
    );
    if (
      typeof apiMod.LocalApiServer !== "function" ||
      typeof mcpMod.createMcpServer !== "function" ||
      typeof exclMod.ExclusionPolicy !== "function" ||
      typeof grantsMod.CapabilityGrantStore !== "function" ||
      typeof epMod.EpisodicGraph !== "function"
    ) {
      throw new Error("Missing required module exports.");
    }

    const store = await openTestStore(sb);
    sb.onDispose(async () => {
      store.close();
    });
    const memory = await openTestMemory(sb);
    const episodic = new epMod.EpisodicGraph(store);

    const publicDir = join(sb.workspaceDir, "allowed-ep");
    const otherDir = join(sb.workspaceDir, "other-ep");
    await mkdir(publicDir, { recursive: true });
    await mkdir(otherDir, { recursive: true });

    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:url-shadow",
      activeApp: "browser",
      mode: "active",
      summary: "Shadow via context.url url_probe",
      context: { url: "file:///etc/shadow" },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:url-winssh",
      activeApp: "browser",
      mode: "active",
      summary: "Windows SSH via context.url url_probe",
      context: { url: "file://localhost/C:/Users/alice/.ssh/id_rsa" },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:url-dbl",
      activeApp: "browser",
      mode: "active",
      summary: "Double-encoded shadow via context.url url_probe",
      context: { url: "file:///etc/%2573hadow" },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:url-hybrid",
      activeApp: "browser",
      mode: "active",
      summary: "Safe fileUri plus shadow url url_probe",
      context: {
        fileUri: `file://${join(publicDir, "ok.md")}`,
        url: "file:///etc/shadow",
      },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:url-bank",
      activeApp: "browser",
      mode: "active",
      summary: "Excluded bank URL url_probe",
      context: { url: "https://bank.example.com/accounts" },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:url-other-file",
      activeApp: "browser",
      mode: "active",
      summary: "Outside pathGlobs file URL url_probe",
      context: { url: `file://${join(otherDir, "notes.md")}` },
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "work:url-safe",
      activeApp: "browser",
      mode: "active",
      summary: "Safe allowed file plus docs URL url_probe",
      context: {
        fileUri: `file://${join(publicDir, "readme.md")}`,
        url: "https://docs.example.org/guide",
      },
    });

    const exclusionPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      urls: ["https://bank.example.com/*"],
    });

    const apiToken = "t5-url-api-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken: apiToken,
      memory,
      episodicGraph: episodic,
      exclusionPolicy,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    await api.start();
    sb.onDispose(() => api.stop());

    const apiSearch = await requestLocalApi<{
      episodes: Array<{ summary: string }>;
    }>(api.baseUrl, "/v1/memory/search", {
      method: "POST",
      bearerToken: apiToken,
      body: { query: "url_probe", limit: 20 },
    });
    expect(apiSearch.status).toBe(200);
    const apiSummaries = apiSearch.json().episodes.map((e) => e.summary);
    expect(apiSummaries).toContain("Safe allowed file plus docs URL url_probe");
    expect(apiSummaries).not.toContain("Shadow via context.url url_probe");
    expect(apiSummaries).not.toContain("Windows SSH via context.url url_probe");
    expect(apiSummaries).not.toContain("Double-encoded shadow via context.url url_probe");
    expect(apiSummaries).not.toContain("Safe fileUri plus shadow url url_probe");
    expect(apiSummaries).not.toContain("Excluded bank URL url_probe");

    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    grants.issue({
      taskId: "t5-ep-url-task",
      principal: "mcp:t5-ep-url",
      tools: ["memory_search", "episodic_search"],
      pathGlobs: [`${publicDir}/**`],
      maxInvocations: 10,
    });
    const mcpToken = "t5-url-mcp-token";
    const mcp = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      tokenBindings: {
        [mcpToken]: { principal: "mcp:t5-ep-url", taskId: "t5-ep-url-task" },
      },
      memory,
      episodicGraph: episodic,
      exclusionPolicy,
      grants,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof mcp.close === "function") await mcp.close();
      else if (typeof mcp.stop === "function") await mcp.stop();
    });
    const mcpUrl = mcp.baseUrl ?? "";

    for (const toolName of ["memory_search", "episodic_search"] as const) {
      const mcpRes = await requestLocalApi<{
        error?: { message: string };
        result?: { structuredContent?: { episodes?: Array<{ summary: string }> } };
      }>(mcpUrl, "", {
        method: "POST",
        bearerToken: mcpToken,
        body: {
          jsonrpc: "2.0",
          id: toolName,
          method: "tools/call",
          params: {
            paths: [join(publicDir, "readme.md")],
            name: toolName,
            arguments: { query: "url_probe", limit: 20 },
          },
        },
      });
      expect(mcpRes.json().error, toolName).toBeUndefined();
      const mcpSummaries =
        mcpRes.json().result?.structuredContent?.episodes?.map((e) => e.summary) ?? [];
      expect(mcpSummaries, toolName).toContain("Safe allowed file plus docs URL url_probe");
      expect(mcpSummaries, toolName).not.toContain("Shadow via context.url url_probe");
      expect(mcpSummaries, toolName).not.toContain("Windows SSH via context.url url_probe");
      expect(mcpSummaries, toolName).not.toContain("Double-encoded shadow via context.url url_probe");
      expect(mcpSummaries, toolName).not.toContain("Safe fileUri plus shadow url url_probe");
      expect(mcpSummaries, toolName).not.toContain("Excluded bank URL url_probe");
      expect(mcpSummaries, toolName).not.toContain("Outside pathGlobs file URL url_probe");
    }

    // Also test McpServer without pathGlobs (grants omitted): sensitive/excluded context.url still filtered
    const openMcp = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      bearerToken: mcpToken,
      memory,
      episodicGraph: episodic,
      exclusionPolicy,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof openMcp.close === "function") await openMcp.close();
      else if (typeof openMcp.stop === "function") await openMcp.stop();
    });
    const openMcpRes = await requestLocalApi<{
      result?: { structuredContent?: { episodes?: Array<{ summary: string }> } };
    }>(openMcp.baseUrl ?? "", "", {
      method: "POST",
      bearerToken: mcpToken,
      body: {
        jsonrpc: "2.0",
        id: "open-ep-search",
        method: "tools/call",
        params: {
          name: "episodic_search",
          arguments: { query: "url_probe", limit: 20 },
        },
      },
    });
    const openSummaries =
      openMcpRes.json().result?.structuredContent?.episodes?.map((e) => e.summary) ?? [];
    expect(openSummaries).toContain("Safe allowed file plus docs URL url_probe");
    expect(openSummaries).not.toContain("Shadow via context.url url_probe");
    expect(openSummaries).not.toContain("Windows SSH via context.url url_probe");
    expect(openSummaries).not.toContain("Double-encoded shadow via context.url url_probe");
    expect(openSummaries).not.toContain("Safe fileUri plus shadow url url_probe");
    expect(openSummaries).not.toContain("Excluded bank URL url_probe");
  });

  it("enforces strictly read-only LocalApiServer (404/405 on POST /v1/workflows/:id/run and POST /v1/tasks even with valid CapabilityGrants, while GET read routes succeed)", async () => {
    const sb = await makeSandbox("t5-local-api-grants");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
    );
    const recMod = await probeContractTarget<WorkflowRecorderModuleLike>(
      CONTRACT_TARGETS.workflowRecorder,
    );
    const runMod = await probeContractTarget<WorkflowRunnerModuleLike>(
      CONTRACT_TARGETS.workflowRunner,
    );
    if (
      typeof apiMod.LocalApiServer !== "function" ||
      typeof grantsMod.CapabilityGrantStore !== "function" ||
      typeof recMod.WorkflowRecorder !== "function" ||
      typeof runMod.WorkflowRunner !== "function"
    ) {
      throw new Error("Missing required module exports.");
    }

    const recorder = new recMod.WorkflowRecorder({ dataDir: sb.dataDir });
    await recorder.startRecording({ name: "Grant Gated WF", mode: "agent_run" });
    await recorder.recordStep({
      id: "s1",
      tier: "os_api",
      tool: "run_command",
      command: "echo granted",
      args: { command: "echo granted" },
    });
    const wf = await recorder.stopRecording();
    await recorder.save?.(wf);

    let wfExecutedCount = 0;
    const runner = new runMod.WorkflowRunner({
      dataDir: sb.dataDir,
      workspaceDir: sb.workspaceDir,
      recorder,
      stepExecutor: async () => {
        wfExecutedCount += 1;
        return { ok: true, output: "ran" };
      },
    });

    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    const memory = await openTestMemory(sb);
    const bearerToken = "t5-api-grants-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken,
      memory,
      capabilityGrants: grants,
      workflowRecorder: recorder,
      workflowRunner: runner,
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
    });
    await api.start();
    sb.onDispose(() => api.stop());

    // 1. With 0 grants: mutating routes are strictly disabled (404/405) with 0 executions
    const missingTaskIdWf = await requestLocalApi(api.baseUrl, `/v1/workflows/${wf.id}/run`, {
      method: "POST",
      bearerToken,
      body: {},
    });
    expect(missingTaskIdWf.status).toBe(404);
    expect(wfExecutedCount).toBe(0);

    const ungrantedWf = await requestLocalApi(api.baseUrl, `/v1/workflows/${wf.id}/run`, {
      method: "POST",
      bearerToken,
      body: { taskId: "ungranted-task" },
    });
    expect(ungrantedWf.status).toBe(404);
    expect(wfExecutedCount).toBe(0);

    const ungrantedTask = await requestLocalApi(api.baseUrl, "/v1/tasks", {
      method: "POST",
      bearerToken,
      body: { title: "Unauthorized task", taskId: "ungranted-task" },
    });
    expect(ungrantedTask.status).toBe(405);

    // 2. Even with valid workflow.run and task.create grants, LocalApiServer remains strictly read-only (404/405, 0 quota consumed)
    const wfGrant = grants.issue({
      taskId: "wf-grant-task",
      tools: ["workflow.run"],
      maxInvocations: 1,
    });
    const grantedWf = await requestLocalApi(api.baseUrl, `/v1/workflows/${wf.id}/run`, {
      method: "POST",
      bearerToken,
      body: { taskId: "wf-grant-task" },
    });
    expect(grantedWf.status).toBe(404);
    expect(wfExecutedCount).toBe(0);
    expect(grants.get(wfGrant.grantId)?.remainingInvocations).toBe(1);

    const taskGrant = grants.issue({
      taskId: "queue-grant-task",
      tools: ["task.create"],
      maxInvocations: 1,
    });
    const grantedTask = await requestLocalApi(api.baseUrl, "/v1/tasks", {
      method: "POST",
      bearerToken,
      body: { title: "Granted task", taskId: "queue-grant-task" },
    });
    expect(grantedTask.status).toBe(405);
    expect(grants.get(taskGrant.grantId)?.remainingInvocations).toBe(1);

    // 3. Read-only GET endpoints remain available
    const workflowsGet = await requestLocalApi<{ workflows: unknown[] }>(api.baseUrl, "/v1/workflows", {
      method: "GET",
      bearerToken,
    });
    expect(workflowsGet.status).toBe(200);
    expect(Array.isArray(workflowsGet.json().workflows)).toBe(true);

    const tasksGet = await requestLocalApi<{ tasks: unknown[] }>(api.baseUrl, "/v1/tasks", {
      method: "GET",
      bearerToken,
    });
    expect(tasksGet.status).toBe(200);
    expect(Array.isArray(tasksGet.json().tasks)).toBe(true);
  });
});
