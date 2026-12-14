import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ToolHost } from "../src/core/agentTools.ts";
import { TOOLS, type PolicyContext } from "../src/core/permissions.ts";
import {
  buildRlmBwrapArgs,
  createRlmPythonReplTools,
  executeRlmPythonRepl,
  resolveVerifiedRlmBwrapBinary,
  resolveVerifiedRlmPythonBinary,
} from "../src/core/rlmPythonRepl.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeToolHost(workspace: string): ToolHost {
  let steps = 0;
  const policy: PolicyContext = { workspace, home: workspace };
  return {
    policy: () => policy,
    memory: undefined as never,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    signal: () => undefined,
    activity: () => undefined,
    audit: () => undefined,
    ran: () => undefined,
    ask: async () => true,
    step: () => {
      steps += 1;
      return steps;
    },
    isOffMachineRoute: () => false,
  };
}

async function runReplTool(
  host: ToolHost,
  services: Parameters<typeof createRlmPythonReplTools>[1],
  code: string,
): Promise<string> {
  const tool = createRlmPythonReplTools(host, services)[TOOLS.rlmPythonRepl];
  if (!tool) throw new Error("Expected the rlm_python_repl tool");
  return String(await tool.handler({ code } as never));
}

const pythonBinary = resolveVerifiedRlmPythonBinary();
const bwrapBinary = resolveVerifiedRlmBwrapBinary();

describe("RLM Python REPL bwrap sandbox", () => {
  it("covers /run and drops every namespace and capability it can", () => {
    const args = buildRlmBwrapArgs({
      sandboxDir: "/tmp/rlm-sandbox-x",
      mounts: [],
      pythonBinary: "/usr/bin/python3",
    });
    const pythonAt = args.indexOf("/usr/bin/python3");
    expect(pythonAt).toBeGreaterThan(0);
    const sandboxFlags = args.slice(0, pythonAt);
    for (const flag of [
      "--unshare-net",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--unshare-user-try",
      "--unshare-cgroup-try",
    ]) {
      expect(sandboxFlags).toContain(flag);
    }
    const capDrop = sandboxFlags.indexOf("--cap-drop");
    expect(capDrop).toBeGreaterThanOrEqual(0);
    expect(sandboxFlags[capDrop + 1]).toBe("ALL");

    if (existsSync("/run")) {
      const runTmpfs = sandboxFlags.findIndex(
        (a, i) => a === "--tmpfs" && sandboxFlags[i + 1] === "/run",
      );
      expect(runTmpfs).toBeGreaterThan(sandboxFlags.indexOf("/")); // after --ro-bind / /
      // The sandbox's own files are bound on top of the covered tree, never under it.
      expect(runTmpfs).toBeLessThan(sandboxFlags.indexOf("/tmp/rlm-sys"));
    }
  });

  it.runIf(process.platform === "linux" && bwrapBinary !== null && pythonBinary !== null)(
    "hides /run, the session bus and the system bus from the code it runs",
    async () => {
      // A runner with no session bus would pass the bus checks even unfixed; an empty /run
      // inside the sandbox is the check that means something on every host that has entries there.
      expect(readdirSync("/run").length).toBeGreaterThan(0);
      const workspaceDir = makeTempDir("rlm-harden-ws-");
      const res = await executeRlmPythonRepl({
        workspaceDir,
        requireBubblewrap: true,
        code: [
          "import os",
          'RESULT = {"run_entries": sorted(os.listdir("/run")),',
          '          "user_bus": os.path.exists(f"/run/user/{os.getuid()}/bus"),',
          '          "system_bus": os.path.exists("/run/dbus/system_bus_socket")}',
        ].join("\n"),
      });
      expect(res.error ?? "").toBe("");
      expect(res.ok).toBe(true);
      expect(res.isolationMode).toBe("bwrap");
      expect(JSON.parse(res.resultText ?? "null")).toEqual({
        run_entries: [],
        user_bus: false,
        system_bus: false,
      });
    },
  );
});

describe("RLM Python REPL chat tool", () => {
  it("requires bwrap whenever the permission policy counted on it, whatever the model asked for", async () => {
    const workspaceDir = makeTempDir("rlm-harden-req-");
    // A file that exists but is not an executable bwrap, so the executor's own check fails.
    const notBwrap = join(workspaceDir, "not-bwrap");
    writeFileSync(notBwrap, "not a binary");
    const out = await runReplTool(
      makeToolHost(workspaceDir),
      {
        kernelSandboxAvailable: () => true,
        bwrapBinaryPath: notBwrap,
        // Any verified executable passes the python check; the run is refused before it starts.
        pythonBinaryPath: process.execPath,
      },
      "RESULT = 1",
    );
    expect(out).toContain("bubblewrap (bwrap) was required");
  });

  it.runIf(pythonBinary !== null)(
    "keeps the asked-about subprocess fallback when the policy saw no bwrap",
    async () => {
      const workspaceDir = makeTempDir("rlm-harden-fallback-");
      const notBwrap = join(workspaceDir, "not-bwrap");
      writeFileSync(notBwrap, "not a binary");
      const out = await runReplTool(
        makeToolHost(workspaceDir),
        {
          kernelSandboxAvailable: () => false,
          bwrapBinaryPath: notBwrap,
          ...(pythonBinary ? { pythonBinaryPath: pythonBinary } : {}),
        },
        "RESULT = 1",
      );
      expect(out).not.toContain("bubblewrap (bwrap) was required");
      expect(out).toContain("RLM Python REPL succeeded");
    },
  );
});
