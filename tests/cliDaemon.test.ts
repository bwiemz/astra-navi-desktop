import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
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
});
