import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { workspaceDir } from "../src/core/paths.ts";
import { TOOLS, type PolicyContext } from "../src/core/permissions.ts";
import { registerWorkspaceWorkflowSubsystem } from "../src/core/workflowRunner.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const RPC_CTX: DaemonRpcContext = { emitEvent: () => undefined, principal: "owner" };

const ENV_KEYS = [
  "ASTRA_NAVI_WORKSPACE",
  "AI_CHAN_WORKSPACE",
  "ASTRA_NAVI_WORKSPACE_DIR",
  "AI_CHAN_WORKSPACE_DIR",
  "ASTRA_NAVI_DATA_DIR",
  "HOME",
] as const;

const cleanups: (() => Promise<void>)[] = [];
const savedEnv = new Map<string, string | undefined>();

async function makeTempDir(prefix = "astra-gap9-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeToolHost(
  memory: MemoryStore,
  policy: () => PolicyContext,
  opts: {
    ask?: ToolHost["ask"];
    dryRun?: boolean;
  } = {},
): ToolHost {
  let steps = 0;
  return {
    policy,
    memory,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    ran: () => undefined,
    dryRun: opts.dryRun ?? false,
    ask: opts.ask ?? (async () => true),
    step: () => {
      steps += 1;
      return steps;
    },
  };
}

function mustRunCommand(tools: ReturnType<typeof createTools>) {
  const fn = tools[TOOLS.runCommand];
  if (!fn) throw new Error("Missing run_command tool");
  return fn;
}

beforeEach(() => {
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
  }
});

afterEach(async () => {
  for (const key of ENV_KEYS) {
    const prev = savedEnv.get(key);
    if (prev === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = prev;
  }
  savedEnv.clear();

  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

describe("GAP-9A / GAP-9B workspace bootstrap & env resolution", () => {
  it("resolves workspaceDir() precedence across ASTRA_NAVI_WORKSPACE, AI_CHAN_WORKSPACE, ASTRA_NAVI_WORKSPACE_DIR, AI_CHAN_WORKSPACE_DIR, and HOME fallback", async () => {
    const root = await makeTempDir("astra-gap9-paths-");
    const ws1 = join(root, "ws1");
    const ws2 = join(root, "ws2");
    const ws3 = join(root, "ws3");
    const ws4 = join(root, "ws4");
    const fakeHome = join(root, "home");

    process.env["ASTRA_NAVI_WORKSPACE"] = ws1;
    process.env["AI_CHAN_WORKSPACE"] = ws2;
    process.env["ASTRA_NAVI_WORKSPACE_DIR"] = ws3;
    process.env["AI_CHAN_WORKSPACE_DIR"] = ws4;
    expect(workspaceDir()).toBe(ws1);

    // Empty / whitespace ASTRA_NAVI_WORKSPACE falls through cleanly
    process.env["ASTRA_NAVI_WORKSPACE"] = "   ";
    expect(workspaceDir()).toBe(ws2);

    delete process.env["ASTRA_NAVI_WORKSPACE"];
    delete process.env["AI_CHAN_WORKSPACE"];
    expect(workspaceDir()).toBe(ws3);

    process.env["ASTRA_NAVI_WORKSPACE_DIR"] = "";
    expect(workspaceDir()).toBe(ws4);

    delete process.env["ASTRA_NAVI_WORKSPACE_DIR"];
    delete process.env["AI_CHAN_WORKSPACE_DIR"];
    process.env["HOME"] = fakeHome;
    expect(workspaceDir()).toBe(join(fakeHome, "Documents", "Astra-Navi"));

    const legacyDir = join(fakeHome, "Documents", "AI-chan");
    await mkdir(legacyDir, { recursive: true });
    expect(workspaceDir()).toBe(legacyDir);
  });

  it("AstraDaemon.start() creates a non-existent nested workspaceDirOverride before detectEnvironment and executes WorkflowRunner os_api run_command", async () => {
    const root = await makeTempDir("astra-gap9-daemon-override-");
    const dataDir = join(root, "data");
    const missingWs = join(root, "missing-ws", "nested");
    const fakeHome = join(root, "nonexistent-home");
    process.env["HOME"] = fakeHome;
    delete process.env["ASTRA_NAVI_WORKSPACE"];
    delete process.env["AI_CHAN_WORKSPACE"];
    delete process.env["ASTRA_NAVI_WORKSPACE_DIR"];
    delete process.env["AI_CHAN_WORKSPACE_DIR"];

    expect(existsSync(missingWs)).toBe(false);

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: missingWs,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    registerWorkspaceWorkflowSubsystem(daemon);
    cleanups.push(() => daemon.stop());

    await daemon.start();

    expect(existsSync(missingWs)).toBe(true);
    expect((await stat(missingWs)).isDirectory()).toBe(true);
    expect(daemon.getWorkspaceDir()).toBe(missingWs);
    expect(daemon.getEnvironment()?.workspace).toBe(missingWs);
    expect(existsSync(join(fakeHome, "Documents", "Astra-Navi"))).toBe(false);

    const recorder = daemon.getWorkflowRecorder();
    const runHandler = daemon.getRegisteredRpcHandler("workflow.run");
    if (!recorder || !runHandler) {
      throw new Error("Expected workflowRecorder and workflow.run handler");
    }

    await recorder.startRecording({ name: "Bootstrap Cmd Flow" });
    await recorder.recordStep({
      id: "step-pwd",
      tier: "os_api",
      tool: "run_command",
      command: "pwd",
      args: { command: "pwd" },
      capability: "run_commands",
    });
    await recorder.recordStep({
      id: "step-write",
      tier: "os_api",
      tool: "run_command",
      command: 'printf "wf-ok" > "wf-out.txt"',
      args: { command: 'printf "wf-ok" > "wf-out.txt"' },
      capability: "run_commands",
    });
    const wf = await recorder.stopRecording();
    await recorder.save(wf);

    const res = (await runHandler(
      { workflowId: wf.id, approvedStepIds: ["step-write"] },
      RPC_CTX,
    )) as { ok: boolean; reason?: string; stepResults: { ok: boolean; output?: string }[] };
    expect(res.ok).toBe(true);
    expect(res.stepResults[0]?.output).toContain(missingWs);
    expect(await readFile(join(missingWs, "wf-out.txt"), "utf8")).toBe("wf-ok");
  });

  it("AstraDaemon.start() honors non-existent ASTRA_NAVI_WORKSPACE_DIR fallback and rejects a regular file in place of workspacePath", async () => {
    const root = await makeTempDir("astra-gap9-daemon-env-");
    const dataDir1 = join(root, "data1");
    const wsFromDirEnv = join(root, "ws-from-dir-env", "deep");
    const fakeHome = join(root, "fake-home");
    process.env["HOME"] = fakeHome;
    delete process.env["ASTRA_NAVI_WORKSPACE"];
    delete process.env["AI_CHAN_WORKSPACE"];
    process.env["ASTRA_NAVI_WORKSPACE_DIR"] = wsFromDirEnv;
    delete process.env["AI_CHAN_WORKSPACE_DIR"];

    const daemon1 = new AstraDaemon({
      dataDirOverride: dataDir1,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    cleanups.push(() => daemon1.stop());
    await daemon1.start();

    expect(existsSync(wsFromDirEnv)).toBe(true);
    expect(daemon1.getWorkspaceDir()).toBe(wsFromDirEnv);
    expect(existsSync(join(fakeHome, "Documents", "Astra-Navi"))).toBe(false);

    // Regular file in place of workspace must fail naturally (not bypass)
    const fileAsWorkspace = join(root, "not-a-directory");
    await writeFile(fileAsWorkspace, "blocking file", "utf8");
    const daemon2 = new AstraDaemon({
      dataDirOverride: join(root, "data2"),
      workspaceDirOverride: fileAsWorkspace,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    cleanups.push(() => daemon2.stop());
    await expect(daemon2.start()).rejects.toThrow(/EEXIST|ENOTDIR|exists/i);
  });

  it("createTools().run_command creates a missing valid policy.workspace only when executed, and fails naturally on file-in-place-of-dir", async () => {
    const root = await makeTempDir("astra-gap9-tools-");
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    const memory = new MemoryStore(join(dataDir, "memory.json"));
    await memory.load();

    // 1. Denied / handsOff / dryRun must NOT create a missing policy.workspace
    const uncreatedOnBlock = join(root, "uncreated-on-block");
    const blockedTools = createTools(
      makeToolHost(
        memory,
        () => ({ workspace: uncreatedOnBlock, home: root, handsOff: true }),
        { ask: async () => false },
      ),
    );
    const runBlocked = mustRunCommand(blockedTools);
    const handsOffOut = await runBlocked.handler({
      command: 'printf "nope" > "blocked.txt"',
      why: "Test handsOff",
    });
    expect(handsOffOut).toMatch(/hands off/i);
    expect(existsSync(uncreatedOnBlock)).toBe(false);

    const dryTools = createTools(
      makeToolHost(
        memory,
        () => ({ workspace: uncreatedOnBlock, home: root }),
        { ask: async () => true, dryRun: true },
      ),
    );
    const dryOut = await mustRunCommand(dryTools).handler({
      command: 'printf "nope" > "dry.txt"',
      why: "Test dryRun",
    });
    expect(dryOut).toContain("[DRY-RUN]");
    expect(existsSync(uncreatedOnBlock)).toBe(false);

    const denyTools = createTools(
      makeToolHost(
        memory,
        () => ({ workspace: uncreatedOnBlock, home: root }),
        { ask: async () => false },
      ),
    );
    const denyOut = await mustRunCommand(denyTools).handler({
      command: 'printf "nope" > "denied.txt"',
      why: "Test deny",
    });
    expect(denyOut).toMatch(/said no/i);
    expect(existsSync(uncreatedOnBlock)).toBe(false);

    // 2. Valid missing policy.workspace auto-creates cleanly on read-only & approved mutating commands
    const freshWs = join(root, "fresh-policy-ws", "sub");
    const askPrompts: string[] = [];
    const okTools = createTools(
      makeToolHost(
        memory,
        () => ({ workspace: freshWs, home: root }),
        {
          ask: async (req) => {
            askPrompts.push(req.title);
            return true;
          },
        },
      ),
    );
    const pwdOut = await mustRunCommand(okTools).handler({
      command: "pwd",
      why: "Check working directory",
    });
    expect(pwdOut).toContain("Exit code 0 (success)");
    expect(pwdOut).toContain(freshWs);
    expect(existsSync(freshWs)).toBe(true);

    const freshWsMutate = join(root, "fresh-policy-ws-mutate", "sub");
    const mutateTools = createTools(
      makeToolHost(
        memory,
        () => ({ workspace: freshWsMutate, home: root }),
        { ask: async () => true },
      ),
    );
    const mutOut = await mustRunCommand(mutateTools).handler({
      command: 'printf "created" > "hello.txt"',
      why: "Write file in fresh workspace",
    });
    expect(mutOut).toContain("Exit code 0 (success)");
    expect(await readFile(join(freshWsMutate, "hello.txt"), "utf8")).toBe("created");

    // 3. Regular file in place of policy.workspace fails naturally (not bypassed)
    const fileAsWs = join(root, "file-as-ws");
    await writeFile(fileAsWs, "file-not-dir", "utf8");
    const badWsTools = createTools(
      makeToolHost(
        memory,
        () => ({ workspace: fileAsWs, home: root }),
        { ask: async () => true },
      ),
    );
    const badWsOut = await mustRunCommand(badWsTools).handler({
      command: "pwd",
      why: "Should fail on file-in-place-of-dir",
    });
    expect(badWsOut).toMatch(/That failed:/i);
    expect(badWsOut).toMatch(/EEXIST|ENOTDIR/i);

    // 4. Sensitive/escape commands still trigger approval checks
    const sensitiveDeniedTools = createTools(
      makeToolHost(
        memory,
        () => ({ workspace: freshWs, home: root }),
        {
          ask: async (req) => {
            askPrompts.push(req.title);
            return false;
          },
        },
      ),
    );
    const sensitiveOut = await mustRunCommand(sensitiveDeniedTools).handler({
      command: "cat ~/.ssh/id_rsa",
      why: "Should be gated",
    });
    expect(sensitiveOut).toMatch(/said no/i);
    expect(askPrompts.length).toBeGreaterThan(0);
  });
});
