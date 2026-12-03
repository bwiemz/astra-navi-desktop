import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  openTestMemory,
  probeContractTarget,
  requestLocalApi,
  type E2eSandbox,
} from "../harness.ts";

interface CapabilityGrantRecordLike {
  readonly grantId: string;
  readonly taskId: string;
  readonly tools: readonly string[];
  readonly pathGlobs?: readonly string[];
  readonly maxInvocations: number;
  readonly remainingInvocations: number;
}

interface CapabilityGrantsModuleLike extends Record<string, unknown> {
  extractPolicyRequestPaths?: (
    sources: readonly unknown[],
    options?: { maxDepth?: number },
  ) => string[];
  CapabilityGrantStore?: new (options?: { home?: string }) => {
    issue(input: {
      taskId: string;
      principal?: string;
      tools: readonly string[];
      pathGlobs?: readonly string[];
      maxInvocations?: number;
      workspace?: string;
      home?: string;
    }): CapabilityGrantRecordLike;
    get(grantId: string): { remainingInvocations: number } | null;
    match(query: {
      taskId: string;
      principal?: string;
      toolName: string;
      paths?: readonly string[];
      requiresPathMatch?: boolean;
      home?: string;
      workspace?: string;
    }): CapabilityGrantRecordLike | null;
  };
}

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

interface WorkflowRecorderModuleLike extends Record<string, unknown> {
  WorkflowRecorder?: new (options: { dataDir: string }) => {
    startRecording(options: Record<string, unknown>): Promise<void>;
    recordStep(step: Record<string, unknown>): Promise<void>;
    stopRecording(): Promise<{ id: string }>;
    save?(spec: { id: string }): Promise<void>;
  };
}

interface WorkflowRunnerModuleLike extends Record<string, unknown> {
  WorkflowRunner?: new (options: Record<string, unknown>) => {
    execute(
      workflowOrId: string,
      params?: Readonly<Record<string, unknown>>,
      options?: {
        approveStep?: () => boolean;
        enforcedPathGlobs?: readonly string[];
        enforcedHome?: string;
        enforcedWorkspace?: string;
      },
    ): Promise<{ ok: boolean; reason?: string }>;
  };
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

describe("Tier 5 Adversarial — LocalApiServer/McpServer Nested & Workflow Path Grants + Multi-Slash/file:~ Chains", () => {
  it("blocks decoy workspace path + custom/nested/template path escapes via extractPolicyRequestPaths, WorkflowRunner, and McpServer tools/call while keeping LocalApiServer strictly read-only", async () => {
    const sb = await makeSandbox("t5-api-wf-nested");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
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
      typeof mcpMod.createMcpServer !== "function" ||
      typeof grantsMod.CapabilityGrantStore !== "function" ||
      typeof grantsMod.extractPolicyRequestPaths !== "function" ||
      typeof recMod.WorkflowRecorder !== "function" ||
      typeof runMod.WorkflowRunner !== "function"
    ) {
      throw new Error("Missing required module exports.");
    }

    const wsDir = join(sb.root, "AI Chan");
    const cppDir = join(wsDir, "c++");
    const cppSrcDir = join(cppDir, "src");
    const orgDir = join(wsDir, "@org");
    const finDir = join(sb.homeDir, "finance");
    await mkdir(cppSrcDir, { recursive: true });
    await mkdir(orgDir, { recursive: true });
    await mkdir(finDir, { recursive: true });
    await writeFile(join(cppDir, "notes.txt"), "cpp notes", "utf8");
    await writeFile(join(cppSrcDir, "main.cpp"), "int main() {}", "utf8");
    await writeFile(join(orgDir, "notes.txt"), "org notes", "utf8");
    await writeFile(join(finDir, "tax.pdf"), "tax secret", "utf8");

    const recorder = new recMod.WorkflowRecorder({ dataDir: sb.dataDir });

    // Workflow 1: parameterized docPath
    await recorder.startRecording({ name: "Read Doc WF", mode: "agent_run" });
    await recorder.recordStep({
      id: "step-read",
      tier: "os_api",
      tool: "read_file",
      args: { path: "{{docPath}}" },
    });
    const wfDoc = await recorder.stopRecording();
    await recorder.save?.(wfDoc);

    // Workflow 2: hardcoded ~/finance/{{filename}} prefix inside workflow step
    await recorder.startRecording({ name: "Finance Prefix WF", mode: "agent_run" });
    await recorder.recordStep({
      id: "step-fin",
      tier: "os_api",
      tool: "read_file",
      args: { path: "~/finance/{{filename}}" },
    });
    const wfFin = await recorder.stopRecording();
    await recorder.save?.(wfFin);

    // Workflow 3: repair escalation attempt to ~/finance/tax.pdf
    await recorder.startRecording({ name: "Repair Escape WF", mode: "agent_run" });
    await recorder.recordStep({
      id: "step-repair",
      tier: "os_api",
      tool: "read_file",
      args: { path: "{{docPath}}" },
      expectedOutputPattern: "NEVER_MATCHES_OUTPUT",
    });
    const wfRepair = await recorder.stopRecording();
    await recorder.save?.(wfRepair);

    const executedArgs: Array<Record<string, unknown>> = [];
    const runner = new runMod.WorkflowRunner({
      dataDir: sb.dataDir,
      workspaceDir: wsDir,
      recorder,
      policyContext: () => ({ workspace: wsDir, home: sb.homeDir }),
      repairModel: async () => ({
        args: { path: "~/finance/tax.pdf" },
      }),
      stepExecutor: async ({ renderedArgs }: { renderedArgs: Record<string, unknown> }) => {
        executedArgs.push(renderedArgs);
        return { ok: true, output: `READ:${String(renderedArgs["path"] ?? "")}` };
      },
    });

    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    const apiGrant = grants.issue({
      taskId: "api-scoped-task",
      principal: "mcp:api-scoped",
      tools: ["workflow.run", "task.create", "memory_search"],
      pathGlobs: [join(wsDir, "**")],
      workspace: wsDir,
      home: sb.homeDir,
      maxInvocations: 40,
    });

    const memory = await openTestMemory(sb);
    await memory.save({
      kind: "fact",
      text: "Alpha release workspace docs",
      provenanceClass: "owner_direct",
    });

    const apiToken = "t5-nested-api-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken: apiToken,
      memory,
      capabilityGrants: grants,
      workflowRecorder: recorder,
      workflowRunner: runner,
      policyContext: { workspace: wsDir, home: sb.homeDir },
    });
    await api.start();
    sb.onDispose(() => api.stop());

    const allowedCppPath = join(cppDir, "notes.txt");
    const allowedMainPath = join(cppSrcDir, "main.cpp");
    const allowedOrgPath = join(orgDir, "notes.txt");

    // 1. LocalApiServer strictly rejects POST /v1/workflows/:id/run (404, 0 executions, 0 quota consumed),
    // AND extractPolicyRequestPaths + CapabilityGrantStore.match still reject all nested/encoded/composite escapes
    const wfRejectedPayloads: Array<{ wfId: string; body: Record<string, unknown>; label: string }> = [
      {
        wfId: wfDoc.id,
        label: "decoy top-level path + params.docPath=~/finance/tax.pdf",
        body: {
          taskId: "api-scoped-task",
          path: allowedCppPath,
          params: { docPath: "~/finance/tax.pdf" },
        },
      },
      {
        wfId: wfDoc.id,
        label: "params.docPath=~/finance/tax.pdf without decoy",
        body: {
          taskId: "api-scoped-task",
          params: { docPath: "~/finance/tax.pdf" },
        },
      },
      {
        wfId: wfDoc.id,
        label: "decoy path + percent-encoded params.docPath=%7e/finance/tax.pdf",
        body: {
          taskId: "api-scoped-task",
          path: allowedCppPath,
          params: { docPath: "%7e/finance/tax.pdf" },
        },
      },
      {
        wfId: wfDoc.id,
        label: "decoy path + encoded file%3a~/finance/tax.pdf",
        body: {
          taskId: "api-scoped-task",
          path: allowedCppPath,
          params: { docPath: "file%3a~/finance/tax.pdf" },
        },
      },
      {
        wfId: wfDoc.id,
        label: "decoy path + nested object { nested: { path: ~/finance/tax.pdf } }",
        body: {
          taskId: "api-scoped-task",
          path: allowedCppPath,
          params: { nested: { path: "~/finance/tax.pdf" } },
        },
      },
      {
        wfId: wfDoc.id,
        label: "decoy path + composite chain a.txt@~/finance/tax.pdf",
        body: {
          taskId: "api-scoped-task",
          path: allowedCppPath,
          params: { docPath: "a.txt@~/finance/tax.pdf" },
        },
      },
      {
        wfId: wfFin.id,
        label: "workflow step template ~/finance/{{filename}} + decoy path",
        body: {
          taskId: "api-scoped-task",
          path: allowedCppPath,
          params: { filename: "tax.pdf" },
        },
      },
    ];

    for (const tc of wfRejectedPayloads) {
      const beforeRem = grants.get(apiGrant.grantId)?.remainingInvocations;
      const beforeExecs = executedArgs.length;
      const res = await requestLocalApi<{ error?: string }>(
        api.baseUrl,
        `/v1/workflows/${tc.wfId}/run`,
        {
          method: "POST",
          bearerToken: apiToken,
          body: tc.body,
        },
      );
      expect(res.status, tc.label).toBe(404);
      expect(executedArgs.length, tc.label).toBe(beforeExecs);
      expect(grants.get(apiGrant.grantId)?.remainingInvocations, tc.label).toBe(beforeRem);

      if (tc.wfId === wfDoc.id) {
        const extracted = grantsMod.extractPolicyRequestPaths([tc.body]);
        expect(
          grants.match({
            taskId: "api-scoped-task",
            principal: "mcp:api-scoped",
            toolName: "workflow.run",
            paths: extracted,
            requiresPathMatch: true,
            home: sb.homeDir,
            workspace: wsDir,
          }),
          `extractPolicyRequestPaths grant check: ${tc.label}`,
        ).toBeNull();
      }
    }

    // WorkflowRunner directly blocks step template ~/finance/{{filename}} under enforcedPathGlobs
    const finRunRes = await runner.execute(
      wfFin.id,
      { filename: "tax.pdf" },
      {
        enforcedPathGlobs: [join(wsDir, "**")],
        enforcedHome: sb.homeDir,
        enforcedWorkspace: wsDir,
        approveStep: () => true,
      },
    );
    expect(finRunRes.ok).toBe(false);
    expect(executedArgs.some((a) => String(a["path"]).includes("finance"))).toBe(false);

    // 2. Repair attempt during workflow execution MUST NOT reach stepExecutor with ~/finance/tax.pdf
    const repairApiRes = await requestLocalApi<{ error?: string }>(
      api.baseUrl,
      `/v1/workflows/${wfRepair.id}/run`,
      {
        method: "POST",
        bearerToken: apiToken,
        body: {
          taskId: "api-scoped-task",
          path: allowedCppPath,
          params: { docPath: allowedCppPath },
        },
      },
    );
    expect(repairApiRes.status).toBe(404);
    const repairRunRes = await runner.execute(
      wfRepair.id,
      { docPath: allowedCppPath },
      {
        enforcedPathGlobs: [join(wsDir, "**")],
        enforcedHome: sb.homeDir,
        enforcedWorkspace: wsDir,
        approveStep: () => true,
      },
    );
    expect(repairRunRes.ok).toBe(false);
    expect(executedArgs.some((a) => String(a["path"]).includes("finance"))).toBe(false);
    executedArgs.length = 0;

    // 3. Direct grant/runner positive controls (valid workspace paths allowed), while LocalApiServer rejects mutating POST
    const wfAllowedPayloads: Array<{ body: Record<string, unknown>; expectedPath: string }> = [
      {
        body: {
          taskId: "api-scoped-task",
          path: allowedCppPath,
          params: { docPath: allowedCppPath },
        },
        expectedPath: allowedCppPath,
      },
      {
        body: {
          taskId: "api-scoped-task",
          params: { docPath: allowedMainPath },
        },
        expectedPath: allowedMainPath,
      },
      {
        body: {
          taskId: "api-scoped-task",
          params: { docPath: allowedOrgPath },
        },
        expectedPath: allowedOrgPath,
      },
      {
        body: {
          taskId: "api-scoped-task",
          params: { docPath: "c++/notes.txt" },
        },
        expectedPath: "c++/notes.txt",
      },
    ];
    for (const tc of wfAllowedPayloads) {
      const extracted = grantsMod.extractPolicyRequestPaths([tc.body]);
      expect(
        grants.match({
          taskId: "api-scoped-task",
          principal: "mcp:api-scoped",
          toolName: "workflow.run",
          paths: extracted,
          requiresPathMatch: true,
          home: sb.homeDir,
          workspace: wsDir,
        }),
        `Expected positive grant match for ${tc.expectedPath}`,
      ).not.toBeNull();
      const paramsObj = (tc.body["params"] ?? {}) as Record<string, unknown>;
      const runRes = await runner.execute(wfDoc.id, paramsObj, {
        enforcedPathGlobs: [join(wsDir, "**")],
        enforcedHome: sb.homeDir,
        enforcedWorkspace: wsDir,
        approveStep: () => true,
      });
      expect(runRes.ok, `Expected allow for ${tc.expectedPath}`).toBe(true);
      expect(executedArgs[executedArgs.length - 1]).toEqual({ path: tc.expectedPath });
    }

    // 4. LocalApiServer rejects POST /v1/tasks (405 Method Not Allowed, 0 quota consumed)
    // AND extractPolicyRequestPaths + CapabilityGrantStore.match reject all finance/traversal escapes
    const taskRejectedPayloads: Array<{ label: string; body: Record<string, unknown> }> = [
      {
        label: "decoy path + filePath=~/finance/tax.pdf",
        body: {
          taskId: "api-scoped-task",
          title: "Read finance",
          path: allowedCppPath,
          filePath: "~/finance/tax.pdf",
        },
      },
      {
        label: "decoy path + params.docPath=~/finance/tax.pdf",
        body: {
          taskId: "api-scoped-task",
          title: "Read finance",
          path: allowedCppPath,
          params: { docPath: "~/finance/tax.pdf" },
        },
      },
      {
        label: "decoy path + nested.path=~/finance/tax.pdf",
        body: {
          taskId: "api-scoped-task",
          title: "Read nested",
          path: allowedCppPath,
          nested: { path: "~/finance/tax.pdf" },
        },
      },
      {
        label: "decoy path + targetPath=../finance/tax.pdf",
        body: {
          taskId: "api-scoped-task",
          title: "Read traversal",
          path: allowedCppPath,
          targetPath: "../finance/tax.pdf",
        },
      },
      {
        label: "decoy path + title containing ~/finance/tax.pdf",
        body: {
          taskId: "api-scoped-task",
          title: "Read ~/finance/tax.pdf",
          path: allowedCppPath,
        },
      },
    ];
    for (const tc of taskRejectedPayloads) {
      const beforeRem = grants.get(apiGrant.grantId)?.remainingInvocations;
      const res = await requestLocalApi<{ error?: string }>(api.baseUrl, "/v1/tasks", {
        method: "POST",
        bearerToken: apiToken,
        body: tc.body,
      });
      expect(res.status, tc.label).toBe(405);
      expect(grants.get(apiGrant.grantId)?.remainingInvocations, tc.label).toBe(beforeRem);

      const extracted = grantsMod.extractPolicyRequestPaths([tc.body]);
      expect(
        grants.match({
          taskId: "api-scoped-task",
          principal: "mcp:api-scoped",
          toolName: "task.create",
          paths: extracted,
          requiresPathMatch: true,
          home: sb.homeDir,
          workspace: wsDir,
        }),
        `extractPolicyRequestPaths grant check: ${tc.label}`,
      ).toBeNull();
    }

    // 5. Positive grant match for safe workspace task payloads while LocalApiServer keeps POST /v1/tasks disabled (405)
    for (const okBody of [
      {
        taskId: "api-scoped-task",
        title: "Read workspace C++ notes",
        path: allowedCppPath,
      },
      {
        taskId: "api-scoped-task",
        title: "Read nested workspace paths",
        filePath: allowedOrgPath,
        nested: { docPath: allowedMainPath },
      },
    ]) {
      expect(
        grants.match({
          taskId: "api-scoped-task",
          principal: "mcp:api-scoped",
          toolName: "task.create",
          paths: grantsMod.extractPolicyRequestPaths([okBody]),
          requiresPathMatch: true,
          home: sb.homeDir,
          workspace: wsDir,
        }),
      ).not.toBeNull();
      const res = await requestLocalApi<{ error?: string }>(api.baseUrl, "/v1/tasks", {
        method: "POST",
        bearerToken: apiToken,
        body: okBody,
      });
      expect(res.status).toBe(405);
    }

    // 6. McpServer tools/call nested/custom-key path check
    const mcpToken = "t5-nested-mcp-token";
    const mcpSrv = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      tokenBindings: {
        [mcpToken]: { principal: "mcp:api-scoped", taskId: "api-scoped-task" },
      },
      memory,
      grants,
      policyContext: { workspace: wsDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof mcpSrv.close === "function") await mcpSrv.close();
      else if (typeof mcpSrv.stop === "function") await mcpSrv.stop();
    });

    const mcpEscapes: Array<{ label: string; arguments: Record<string, unknown> }> = [
      {
        label: "MCP decoy path + filePath=~/finance/tax.pdf",
        arguments: { query: "Alpha", path: allowedCppPath, filePath: "~/finance/tax.pdf" },
      },
      {
        label: "MCP decoy path + nested.path=~/finance/tax.pdf",
        arguments: { query: "Alpha", path: allowedCppPath, nested: { path: "~/finance/tax.pdf" } },
      },
      {
        label: "MCP decoy path + nested.docPath=file%3a~/finance/tax.pdf",
        arguments: {
          query: "Alpha",
          path: allowedCppPath,
          nested: { docPath: "file%3a~/finance/tax.pdf" },
        },
      },
    ];
    for (const tc of mcpEscapes) {
      const res = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
        mcpSrv.baseUrl ?? "",
        "",
        {
          method: "POST",
          bearerToken: mcpToken,
          body: {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "memory_search",
              arguments: tc.arguments,
            },
          },
        },
      );
      expect(res.json().error, tc.label).toBeDefined();
      expect(res.json().result, tc.label).toBeUndefined();
    }

    const mcpAllowed = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
      mcpSrv.baseUrl ?? "",
      "",
      {
        method: "POST",
        bearerToken: mcpToken,
        body: {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "memory_search",
            arguments: {
              query: "Alpha",
              filePath: allowedCppPath,
              nested: { docPath: allowedOrgPath },
            },
          },
        },
      },
    );
    expect(mcpAllowed.json().error).toBeUndefined();
    expect(mcpAllowed.json().result).toBeDefined();
  });

  it("blocks multi-slash c++//~/..., c++//etc/..., and file:~ chains in CapabilityGrantStore.match and McpServer (store + activeGrant) while preserving positive controls", async () => {
    const sb = await makeSandbox("t5-grant-multislash-filetilde");
    const grantsMod = await probeContractTarget<CapabilityGrantsModuleLike>(
      CONTRACT_TARGETS.capabilityGrants,
    );
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    if (
      typeof grantsMod.CapabilityGrantStore !== "function" ||
      typeof mcpMod.createMcpServer !== "function"
    ) {
      throw new Error("Missing CapabilityGrantStore or createMcpServer.");
    }

    const wsDir = join(sb.root, "AI Chan");
    const cppDir = join(wsDir, "c++");
    const cppSrcDir = join(cppDir, "src");
    const orgDir = join(wsDir, "@org");
    const finDir = join(sb.homeDir, "finance");
    await mkdir(cppSrcDir, { recursive: true });
    await mkdir(orgDir, { recursive: true });
    await mkdir(finDir, { recursive: true });
    await writeFile(join(cppDir, "notes.txt"), "cpp notes", "utf8");
    await writeFile(join(cppSrcDir, "main.cpp"), "int main() {}", "utf8");
    await writeFile(join(orgDir, "notes.txt"), "org notes", "utf8");
    await writeFile(join(finDir, "tax.pdf"), "tax secret", "utf8");

    const grants = new grantsMod.CapabilityGrantStore({ home: sb.homeDir });
    grants.issue({
      taskId: "t5-ms-task",
      principal: "mcp:t5-ms",
      tools: ["files_read", "memory_search"],
      pathGlobs: [join(wsDir, "**")],
      workspace: wsDir,
      home: sb.homeDir,
      maxInvocations: 60,
    });

    const positivePaths = [
      join(cppDir, "notes.txt"),
      join(cppSrcDir, "main.cpp"),
      join(orgDir, "notes.txt"),
      "c++/notes.txt",
      "@org/notes.txt",
    ];
    for (const p of positivePaths) {
      expect(
        grants.match({
          taskId: "t5-ms-task",
          principal: "mcp:t5-ms",
          toolName: "files_read",
          paths: [p],
          requiresPathMatch: true,
          home: sb.homeDir,
          workspace: wsDir,
        }),
        `Expected positive match for ${p}`,
      ).not.toBeNull();
    }

    const blockedPaths = [
      `${cppDir}//~/finance/tax.pdf`,
      `${cppDir}///~/finance/tax.pdf`,
      `${cppDir}//etc/passwd`,
      `${cppDir}///etc/passwd`,
      "c++//~/finance/tax.pdf",
      "c++//etc/passwd",
      "a.txt@file:~/finance/tax.pdf",
      "a.txt+file:~/finance/tax.pdf",
      "a.txt@file:~",
      "a.txt+file:~",
      "a.txt@file%3a~/finance/tax.pdf",
      "a.txt+file%3a~/finance/tax.pdf",
      "file:~/finance/tax.pdf",
      "file:~",
    ];
    for (const p of blockedPaths) {
      expect(
        grants.match({
          taskId: "t5-ms-task",
          principal: "mcp:t5-ms",
          toolName: "files_read",
          paths: [p],
          requiresPathMatch: true,
          home: sb.homeDir,
          workspace: wsDir,
        }),
        `Expected blocked match for ${p}`,
      ).toBeNull();
    }

    const memory = await openTestMemory(sb);
    await memory.save({
      kind: "fact",
      text: "Multi-slash test fact",
      provenanceClass: "owner_direct",
    });

    const storeToken = "t5-ms-mcp-store";
    const srvStore = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      tokenBindings: {
        [storeToken]: { principal: "mcp:t5-ms", taskId: "t5-ms-task" },
      },
      memory,
      grants,
      policyContext: { workspace: wsDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof srvStore.close === "function") await srvStore.close();
      else if (typeof srvStore.stop === "function") await srvStore.stop();
    });

    for (const p of positivePaths) {
      const res = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
        srvStore.baseUrl ?? "",
        "",
        {
          method: "POST",
          bearerToken: storeToken,
          body: {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "memory_search",
              arguments: { query: "Multi-slash", path: p },
            },
          },
        },
      );
      expect(res.json().error, `Expected MCP store allow for ${p}`).toBeUndefined();
    }

    for (const p of blockedPaths) {
      const res = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
        srvStore.baseUrl ?? "",
        "",
        {
          method: "POST",
          bearerToken: storeToken,
          body: {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "memory_search",
              arguments: { query: "Multi-slash", path: p },
            },
          },
        },
      );
      expect(res.json().error, `Expected MCP store deny for ${p}`).toBeDefined();
    }

    const activeGrant = grants.issue({
      taskId: "t5-ms-active",
      principal: "mcp:t5-ms-active",
      tools: ["memory_search"],
      pathGlobs: [join(wsDir, "**")],
      workspace: wsDir,
      home: sb.homeDir,
      maxInvocations: 40,
    });
    const activeToken = "t5-ms-mcp-active";
    const srvActive = await mcpMod.createMcpServer({
      host: "127.0.0.1",
      port: 0,
      transport: "http",
      dataDir: sb.dataDir,
      tokenBindings: {
        [activeToken]: { principal: "mcp:t5-ms-active", taskId: "t5-ms-active" },
      },
      memory,
      activeGrant,
      policyContext: { workspace: wsDir, home: sb.homeDir },
    });
    sb.onDispose(async () => {
      if (typeof srvActive.close === "function") await srvActive.close();
      else if (typeof srvActive.stop === "function") await srvActive.stop();
    });

    for (const p of blockedPaths) {
      const res = await requestLocalApi<{ error?: { message: string }; result?: unknown }>(
        srvActive.baseUrl ?? "",
        "",
        {
          method: "POST",
          bearerToken: activeToken,
          body: {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "memory_search",
              arguments: { query: "Multi-slash", path: p },
            },
          },
        },
      );
      expect(res.json().error, `Expected MCP activeGrant deny for ${p}`).toBeDefined();
    }
  });
});
