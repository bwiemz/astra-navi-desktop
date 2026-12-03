import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { registerWorkspaceWorkflowSubsystem } from "../src/core/workflowRunner.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
let prevDataDir: string | undefined;

async function makeTempDir(prefix = "astranavi-cli-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function captureStream(): { stream: { write(s: string): void }; text(): string } {
  const chunks: string[] = [];
  return {
    stream: {
      write: (s: string) => {
        chunks.push(s);
      },
    },
    text: () => chunks.join(""),
  };
}

beforeEach(() => {
  prevDataDir = process.env["ASTRA_NAVI_DATA_DIR"];
});

afterEach(async () => {
  if (prevDataDir === undefined) delete process.env["ASTRA_NAVI_DATA_DIR"];
  else process.env["ASTRA_NAVI_DATA_DIR"] = prevDataDir;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("astra first-class CLI", () => {
  it("runs health, status, models, routing, offline, and daemon unit commands via attached AstraDaemon", async () => {
    const dir = await makeTempDir();
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const sockPath = join(dir, "cli-test.sock");
    const tokenFile = join(dir, "cli-test.token");
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      socketPath: sockPath,
      tokenFile,
      skipBackgroundTimers: true,
    });
    await daemon.start();

    try {
      const clientFactory = () => new DaemonIpcClient({ socketPath: sockPath, tokenFile });

      const out1 = captureStream();
      const code1 = await runCli(["health", "--json"], {
        stdout: out1.stream,
        createClient: clientFactory,
      });
      expect(code1).toBe(0);
      expect(JSON.parse(out1.text())).toMatchObject({ via: "daemon", ok: true });

      const out2 = captureStream();
      const code2 = await runCli(["models", "bind", "coding", "anthropic:claude-sonnet-4-5", "--json"], {
        stdout: out2.stream,
        createClient: clientFactory,
      });
      expect(code2).toBe(0);
      expect(JSON.parse(out2.text())).toMatchObject({
        taskId: "coding",
        provider: "anthropic",
        modelId: "claude-sonnet-4-5",
      });

      const out3 = captureStream();
      const code3 = await runCli(["routing", "lock-local", "~/taxes/**", "--json"], {
        stdout: out3.stream,
        createClient: clientFactory,
      });
      expect(code3).toBe(0);
      const policyRes = JSON.parse(out3.text()) as { rules: { pathGlobs?: string[]; mode: string }[] };
      expect(policyRes.rules.some((r) => r.pathGlobs?.includes("~/taxes/**") && r.mode === "local-only")).toBe(true);

      const out4 = captureStream();
      expect(
        await runCli(["offline", "on", "--json"], { stdout: out4.stream, createClient: clientFactory }),
      ).toBe(0);
      expect(JSON.parse(out4.text())).toMatchObject({ mode: "offline_reduced", online: false });

      const out5 = captureStream();
      expect(
        await runCli(["offline", "off", "--json"], { stdout: out5.stream, createClient: clientFactory }),
      ).toBe(0);
      expect(JSON.parse(out5.text())).toMatchObject({ mode: "normal", online: true });

      const out6 = captureStream();
      expect(
        await runCli(["daemon", "unit", "print", "--platform", "linux"], { stdout: out6.stream }),
      ).toBe(0);
      expect(out6.text()).toContain("astranavi-daemon.service");
    } finally {
      await daemon.stop();
    }
  });

  it("falls back cleanly to standalone AstraDaemon when no background daemon is running", async () => {
    const dir = await makeTempDir();
    process.env["ASTRA_NAVI_DATA_DIR"] = dir;
    const out = captureStream();
    const err = captureStream();
    const code = await runCli(["health", "--json"], {
      stdout: out.stream,
      stderr: err.stream,
      createClient: () =>
        new DaemonIpcClient({
          socketPath: join(dir, "nonexistent.sock"),
          tokenFile: join(dir, "nonexistent.token"),
        }),
      createDaemon: () =>
        new AstraDaemon({
          dataDirOverride: dir,
          startIpcServer: false,
          skipBackgroundTimers: true,
        }),
    });
    expect(code).toBe(0);
    expect(err.text()).toBe("");
    expect(JSON.parse(out.text())).toMatchObject({ via: "standalone", ok: true });
  });

  it("executes src/cli/index.ts directly under Node 24 without compilation", async () => {
    const { stdout } = await execFileAsync(process.execPath, ["src/cli/index.ts", "--help"], {
      timeout: 10_000,
    });
    expect(stdout).toContain("Astra Navi CLI (astra)");
    expect(stdout).toContain("astra daemon unit print");
  });

  it("supports astra workflow ratify/run (--params, --dry-run, exit code 1 on ok:false) and astra queue commands (F17a)", async () => {
    const root = await makeTempDir("astranavi-cli-wf-");
    const dataDir = join(root, "data");
    const workspaceDir = join(root, "ws");
    await mkdir(dataDir, { recursive: true });
    await mkdir(workspaceDir, { recursive: true });
    const prevWs = process.env["ASTRA_NAVI_WORKSPACE_DIR"];
    process.env["ASTRA_NAVI_WORKSPACE_DIR"] = workspaceDir;
    process.env["ASTRA_NAVI_DATA_DIR"] = dataDir;

    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      socketPath: join(root, "daemon.sock"),
      tokenFile: join(root, "daemon.token"),
      startIpcServer: true,
      skipBackgroundTimers: true,
    });
    registerWorkspaceWorkflowSubsystem(daemon);
    await daemon.start();

    try {
      const clientFactory = () =>
        new DaemonIpcClient({
          socketPath: join(root, "daemon.sock"),
          tokenFile: join(root, "daemon.token"),
        });
      const rec = daemon.getWorkflowRecorder();
      if (!rec) throw new Error("Expected daemon workflow recorder");
      const targetFile = join(workspaceDir, "cli-dry.txt");
      await writeFile(join(workspaceDir, "cli-read.txt"), "cli-read-ok", "utf8");

      await rec.startRecording({ name: "CLI Read" });
      await rec.recordStep({
        tier: "os_api",
        tool: "read_file",
        args: { path: join(workspaceDir, "{{file}}") },
        capability: "read_workspace",
      });
      const readWf = await rec.stopRecording();
      await rec.save(readWf);

      // Proposed imported workflow cannot run until ratified via `astra workflow ratify`
      const proposedWfId = "wf-cli-proposed";
      await rec.save({
        ...readWf,
        id: proposedWfId,
        slug: "cli-proposed",
        name: "CLI Proposed",
        status: "proposed",
        imported: true,
        untrusted: true,
        ratifiedAt: null,
      });
      // Local write workflow for --dry-run check
      await rec.startRecording({ name: "CLI Write" });
      await rec.recordStep({
        id: "step-write",
        tier: "os_api",
        tool: "write_file",
        args: { path: targetFile, content: "nope" },
        capability: "write_workspace",
      });
      const writeWf = await rec.stopRecording();
      await rec.save(writeWf);

      const errFail = captureStream();
      const outFail = captureStream();
      const failCode = await runCli(
        ["workflow", "run", proposedWfId, "--params", '{"file":"cli-read.txt"}', "--json"],
        { stdout: outFail.stream, stderr: errFail.stream, createClient: clientFactory },
      );
      expect(failCode).toBe(1);
      expect(errFail.text()).toMatch(/proposed/i);

      // Ratified workflow whose mutating step fails approval returns { ok: false } JSON and exits 1
      await rec.startRecording({ name: "CLI Denied Cmd" });
      await rec.recordStep({
        id: "step-cmd",
        tier: "os_api",
        tool: "run_command",
        command: `touch ${JSON.stringify(join(workspaceDir, "should-not-exist.txt"))}`,
        args: { command: `touch ${JSON.stringify(join(workspaceDir, "should-not-exist.txt"))}` },
        capability: "run_commands",
      });
      const cmdWf = await rec.stopRecording();
      await rec.save(cmdWf);
      const outDenied = captureStream();
      const errDenied = captureStream();
      const deniedCode = await runCli(["workflow", "run", cmdWf.id, "--json"], {
        stdout: outDenied.stream,
        stderr: errDenied.stream,
        createClient: clientFactory,
      });
      expect(deniedCode).toBe(1);
      expect(JSON.parse(outDenied.text())).toMatchObject({ ok: false });

      const outRatify = captureStream();
      expect(
        await runCli(["workflow", "ratify", proposedWfId, "--json"], {
          stdout: outRatify.stream,
          createClient: clientFactory,
        }),
      ).toBe(0);
      expect(JSON.parse(outRatify.text())).toMatchObject({
        id: proposedWfId,
        status: "active",
        untrusted: false,
      });

      const outDry = captureStream();
      expect(
        await runCli(
          ["workflow", "run", writeWf.id, "--dry-run", "--approve-steps", "step-write", "--json"],
          {
            stdout: outDry.stream,
            createClient: clientFactory,
          },
        ),
      ).toBe(0);
      expect(JSON.parse(outDry.text())).toMatchObject({ ok: true });

      const outEnq = captureStream();
      expect(
        await runCli(
          ["queue", "enqueue", "--title", "CLI Hold Job", "--id", "cli-job-1", "--json"],
          { stdout: outEnq.stream, createClient: clientFactory },
        ),
      ).toBe(0);
      expect(JSON.parse(outEnq.text())).toMatchObject({ id: "cli-job-1", state: "running" });

      const outPause = captureStream();
      expect(
        await runCli(["queue", "pause", "cli-job-1", "--json"], {
          stdout: outPause.stream,
          createClient: clientFactory,
        }),
      ).toBe(0);
      expect(JSON.parse(outPause.text())).toMatchObject({ id: "cli-job-1", state: "paused" });

      const outResume = captureStream();
      expect(
        await runCli(["queue", "resume", "cli-job-1", "--json"], {
          stdout: outResume.stream,
          createClient: clientFactory,
        }),
      ).toBe(0);
      expect(JSON.parse(outResume.text())).toMatchObject({ id: "cli-job-1", state: "running" });

      const outCancel = captureStream();
      expect(
        await runCli(["queue", "cancel", "cli-job-1", "--json"], {
          stdout: outCancel.stream,
          createClient: clientFactory,
        }),
      ).toBe(0);
      expect(JSON.parse(outCancel.text())).toMatchObject({ id: "cli-job-1", state: "cancelled" });
    } finally {
      if (prevWs === undefined) {
        delete process.env["ASTRA_NAVI_WORKSPACE_DIR"];
      } else {
        process.env["ASTRA_NAVI_WORKSPACE_DIR"] = prevWs;
      }
      await daemon.stop();
    }
  });
});
