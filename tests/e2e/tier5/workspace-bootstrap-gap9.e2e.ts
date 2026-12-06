import { existsSync } from "node:fs";
import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { REPO_ROOT } from "../helpers/contractProbe.ts";
import {
  createE2eSandbox,
  spawnNodeScript,
  type E2eSandbox,
} from "../harness.ts";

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

// Her commands run in cmd.exe on Windows, which has no pwd or printf: found on PATH there, Git's
// pwd.exe prints the folder in its own spelling (/c/...), as a Windows run of the unit test
// (workspaceBootstrapGap9.test.ts) found. So there the steps are cmd.exe's own: cd prints the
// folder as Windows names it, and echo writes the text with a line end. cd is not one of the
// commands she may run unasked, so on Windows that step is approved as well.
const windows = process.platform === "win32";
const SHOW_FOLDER = windows ? "cd" : "pwd";
const WRITE_WF = windows ? 'echo gap9-wf-ok>"wf-gap9.txt"' : 'printf "gap9-wf-ok" > "wf-gap9.txt"';
const WRITE_DIRECT = windows
  ? 'echo direct-ok>"direct.txt"'
  : 'printf "direct-ok" > "direct.txt" && pwd';
const APPROVED_STEPS = windows ? ["step-pwd", "step-touch"] : ["step-touch"];
const LINE_END = windows ? "\r\n" : "";

describe("Tier 5 E2E — GAP-9A / GAP-9B Clean Workspace Bootstrap & Env Isolation", () => {
  it("boots AstraDaemon and runs run_command + WorkflowRunner os_api steps on a fresh non-existent HOME (no Documents/Astra-Navi) and fresh non-existent ASTRA_NAVI_WORKSPACE", async () => {
    const sb = await makeSandbox("t5-gap9-workspace-bootstrap");

    const probeScript = join(sb.tmpDir, "gap9-bootstrap-probe.mts");
    await writeFile(
      probeScript,
      [
        `import { existsSync } from "node:fs";`,
        `import { readFile } from "node:fs/promises";`,
        `import { join } from "node:path";`,
        `import { AstraDaemon } from ${JSON.stringify(pathToFileURL(resolve(REPO_ROOT, "src/daemon/runtime.ts")).href)};`,
        `import { registerWorkspaceWorkflowSubsystem } from ${JSON.stringify(pathToFileURL(resolve(REPO_ROOT, "src/core/workflowRunner.ts")).href)};`,
        `import { createTools } from ${JSON.stringify(pathToFileURL(resolve(REPO_ROOT, "src/core/agentTools.ts")).href)};`,
        `import { MemoryStore } from ${JSON.stringify(pathToFileURL(resolve(REPO_ROOT, "src/core/memory.ts")).href)};`,
        "",
        "const mode = process.argv[2];",
        "const dataDir = process.env.ASTRA_NAVI_DATA_DIR;",
        "if (!dataDir) throw new Error('Missing ASTRA_NAVI_DATA_DIR');",
        "",
        "const daemon = new AstraDaemon({",
        "  dataDirOverride: dataDir,",
        "  startIpcServer: false,",
        "  skipBackgroundTimers: true,",
        "});",
        "registerWorkspaceWorkflowSubsystem(daemon);",
        "await daemon.start();",
        "",
        "try {",
        "  const ws = daemon.getWorkspaceDir();",
        "  const envWs = daemon.getEnvironment()?.workspace ?? '';",
        "  const recorder = daemon.getWorkflowRecorder();",
        "  const runHandler = daemon.getRegisteredRpcHandler('workflow.run');",
        "  if (!recorder || !runHandler) throw new Error('Missing workflow subsystem');",
        "",
        "  await recorder.startRecording({ name: 'Gap9 E2E Flow' });",
        "  await recorder.recordStep({",
        "    id: 'step-pwd',",
        "    tier: 'os_api',",
        "    tool: 'run_command',",
        `    command: ${JSON.stringify(SHOW_FOLDER)},`,
        `    args: { command: ${JSON.stringify(SHOW_FOLDER)} },`,
        "    capability: 'run_commands',",
        "  });",
        "  await recorder.recordStep({",
        "    id: 'step-touch',",
        "    tier: 'os_api',",
        "    tool: 'run_command',",
        `    command: ${JSON.stringify(WRITE_WF)},`,
        `    args: { command: ${JSON.stringify(WRITE_WF)} },`,
        "    capability: 'run_commands',",
        "  });",
        "  const wf = await recorder.stopRecording();",
        "  await recorder.save(wf);",
        "",
        "  const wfRes = await runHandler(",
        `    { workflowId: wf.id, approvedStepIds: ${JSON.stringify(APPROVED_STEPS)} },`,
        "    { emitEvent: () => undefined, principal: 'owner' },",
        "  );",
        "",
        "  // Also verify createTools().run_command on a brand-new non-existent policy.workspace",
        "  const directMissingWs = join(dataDir, '..', 'direct-missing-ws', 'nested');",
        "  const memory = daemon.getMemoryStore() ?? new MemoryStore(join(dataDir, 'fallback-mem.json'));",
        "  let stepCount = 0;",
        "  const tools = createTools({",
        "    policy: () => ({ workspace: directMissingWs, home: process.env.HOME ?? dataDir }),",
        "    memory,",
        "    learnAddresses: () => undefined,",
        "    noteOutsideText: () => undefined,",
        "    noteChange: () => undefined,",
        "    signal: () => undefined,",
        "    activity: () => undefined,",
        "    ran: () => undefined,",
        "    ask: async () => true,",
        "    step: () => (++stepCount),",
        "  });",
        "  const directOut = await tools.run_command.handler({",
        `    command: ${JSON.stringify(WRITE_DIRECT)},`,
        "    why: 'Verify direct run_command creates fresh policy.workspace',",
        "  });",
        "",
        "  process.stdout.write(JSON.stringify({",
        "    mode,",
        "    ws,",
        "    envWs,",
        "    wsExists: existsSync(ws),",
        "    wfOk: wfRes.ok,",
        "    wfReason: wfRes.reason ?? null,",
        "    wfPwd: wfRes.stepResults?.[0]?.output ?? '',",
        "    wfFile: await readFile(join(ws, 'wf-gap9.txt'), 'utf8'),",
        "    directMissingWs,",
        "    directWsExists: existsSync(directMissingWs),",
        "    directOut,",
        "    directFile: await readFile(join(directMissingWs, 'direct.txt'), 'utf8'),",
        "  }));",
        "} finally {",
        "  await daemon.stop();",
        "}",
      ].join("\n"),
      "utf8",
    );

    // Case 1: Fresh non-existent HOME and ALL workspace env vars unset -> creates $HOME/Documents/Astra-Navi and succeeds
    const freshHome1 = join(sb.root, "fresh-home-1");
    const dataDir1 = join(sb.root, "data-1");
    await mkdir(dataDir1, { recursive: true });
    expect(existsSync(freshHome1)).toBe(false);

    const res1 = await spawnNodeScript(sb, probeScript, ["default-home"], {
      cwd: process.cwd(),
      env: {
        HOME: freshHome1,
        USERPROFILE: freshHome1,
        ASTRA_NAVI_DATA_DIR: dataDir1,
        AI_CHAN_DATA_DIR: dataDir1,
        ASTRA_NAVI_WORKSPACE: undefined,
        AI_CHAN_WORKSPACE: undefined,
        ASTRA_NAVI_WORKSPACE_DIR: undefined,
        AI_CHAN_WORKSPACE_DIR: undefined,
      },
    });
    expect(res1.exitCode, `stderr: ${res1.stderr}`).toBe(0);
    const parsed1 = res1.json<{
      ws: string;
      envWs: string;
      wsExists: boolean;
      wfOk: boolean;
      wfReason: string | null;
      wfPwd: string;
      wfFile: string;
      directWsExists: boolean;
      directOut: string;
      directFile: string;
    }>();
    const expectedDefaultWs = join(freshHome1, "Documents", "Astra-Navi");
    expect(parsed1.ws).toBe(expectedDefaultWs);
    expect(parsed1.envWs).toBe(expectedDefaultWs);
    expect(parsed1.wsExists).toBe(true);
    expect(parsed1.wfOk).toBe(true);
    expect(parsed1.wfReason).toBeNull();
    expect(parsed1.wfPwd).toContain(expectedDefaultWs);
    expect(parsed1.wfFile).toBe(`gap9-wf-ok${LINE_END}`);
    expect(parsed1.directWsExists).toBe(true);
    expect(parsed1.directOut).toContain("Exit code 0 (success)");
    expect(parsed1.directFile).toBe(`direct-ok${LINE_END}`);
    expect((await stat(expectedDefaultWs)).isDirectory()).toBe(true);

    // Case 2: Fresh non-existent HOME + fresh non-existent ASTRA_NAVI_WORKSPACE -> creates configured workspace ONLY, never touches $HOME/Documents/Astra-Navi
    const freshHome2 = join(sb.root, "fresh-home-2");
    const dataDir2 = join(sb.root, "data-2");
    const customWs2 = join(sb.root, "custom-workspace-2", "nested");
    await mkdir(dataDir2, { recursive: true });
    expect(existsSync(freshHome2)).toBe(false);
    expect(existsSync(customWs2)).toBe(false);

    const res2 = await spawnNodeScript(sb, probeScript, ["configured-ws"], {
      cwd: process.cwd(),
      env: {
        HOME: freshHome2,
        USERPROFILE: freshHome2,
        ASTRA_NAVI_DATA_DIR: dataDir2,
        AI_CHAN_DATA_DIR: dataDir2,
        ASTRA_NAVI_WORKSPACE: customWs2,
        AI_CHAN_WORKSPACE: undefined,
        ASTRA_NAVI_WORKSPACE_DIR: undefined,
        AI_CHAN_WORKSPACE_DIR: undefined,
      },
    });
    expect(res2.exitCode, `stderr: ${res2.stderr}`).toBe(0);
    const parsed2 = res2.json<{
      ws: string;
      envWs: string;
      wsExists: boolean;
      wfOk: boolean;
      wfPwd: string;
      wfFile: string;
      directOut: string;
      directFile: string;
    }>();
    expect(parsed2.ws).toBe(customWs2);
    expect(parsed2.envWs).toBe(customWs2);
    expect(parsed2.wsExists).toBe(true);
    expect(parsed2.wfOk).toBe(true);
    expect(parsed2.wfPwd).toContain(customWs2);
    expect(parsed2.wfFile).toBe(`gap9-wf-ok${LINE_END}`);
    expect(parsed2.directOut).toContain("Exit code 0 (success)");
    expect(parsed2.directFile).toBe(`direct-ok${LINE_END}`);
    expect(existsSync(join(freshHome2, "Documents", "Astra-Navi"))).toBe(false);

    // Case 3 (GAP-10A): Whitespace-padded ASTRA_NAVI_WORKSPACE trims to actual target and NEVER creates space-prefixed dirs in cwd
    const freshHome3 = join(sb.root, "fresh-home-3");
    const dataDir3 = join(sb.root, "data-3");
    const customWs3 = join(sb.root, "actual-ws-target", "nested");
    const isolatedCwd3 = join(sb.root, "isolated-cwd-3");
    await mkdir(dataDir3, { recursive: true });
    await mkdir(isolatedCwd3, { recursive: true });

    const res3 = await spawnNodeScript(sb, probeScript, ["padded-ws-env"], {
      cwd: isolatedCwd3,
      env: {
        HOME: freshHome3,
        USERPROFILE: freshHome3,
        ASTRA_NAVI_DATA_DIR: dataDir3,
        AI_CHAN_DATA_DIR: dataDir3,
        ASTRA_NAVI_WORKSPACE: `  ${customWs3}  `,
        AI_CHAN_WORKSPACE: undefined,
        ASTRA_NAVI_WORKSPACE_DIR: undefined,
        AI_CHAN_WORKSPACE_DIR: undefined,
      },
    });
    expect(res3.exitCode, `stderr: ${res3.stderr}`).toBe(0);
    const parsed3 = res3.json<{
      ws: string;
      envWs: string;
      wsExists: boolean;
      wfOk: boolean;
      wfPwd: string;
      wfFile: string;
    }>();
    expect(parsed3.ws).toBe(customWs3);
    expect(parsed3.envWs).toBe(customWs3);
    expect(parsed3.wsExists).toBe(true);
    expect(parsed3.wfOk).toBe(true);
    expect(parsed3.wfPwd).toContain(customWs3);
    expect(parsed3.wfFile).toBe(`gap9-wf-ok${LINE_END}`);
    expect(await readdir(isolatedCwd3)).toEqual([]);
    expect(existsSync(join(freshHome3, "Documents", "Astra-Navi"))).toBe(false);
  });
});
