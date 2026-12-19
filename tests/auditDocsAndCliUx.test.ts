import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "../src/cli/index.ts";
import {
  recommendHardwareTier,
  type HardwareProfile,
} from "../src/core/hardwareTuner.ts";
import { GIB } from "../src/core/resourceGovernor.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

const execFileAsync = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "..");
const JARGON_RE = /\b(?:Q8_0|Q4_K_M|UD-Q4_K_M|IQ3_S|dense|MoE|KV cache|f16|f8_e4m3)\b/i;

const cleanups: (() => Promise<void>)[] = [];
let openPage: SettingsPage | null = null;

afterEach(async () => {
  const closing = openPage;
  openPage = null;
  await closing?.close();
  while (cleanups.length > 0) {
    await cleanups.pop()?.().catch(() => undefined);
  }
});

async function makeIsolatedDirs(prefix: string): Promise<{
  root: string;
  dataDir: string;
  homeDir: string;
  cacheDir: string;
  runtimeDir: string;
}> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const dataDir = join(root, "data");
  const homeDir = join(root, "home");
  const cacheDir = join(root, "cache");
  const runtimeDir = join(root, "run");
  await Promise.all([
    mkdir(dataDir, { recursive: true }),
    mkdir(homeDir, { recursive: true }),
    mkdir(cacheDir, { recursive: true }),
    mkdir(runtimeDir, { recursive: true }),
  ]);
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return { root, dataDir, homeDir, cacheDir, runtimeDir };
}

async function spawnCliSubprocess(
  args: readonly string[],
  dirs: { dataDir: string; homeDir: string; cacheDir: string; runtimeDir: string },
): Promise<{ code: number; stdout: string; stderr: string }> {
  const builtCli = join(ROOT, "out", "cli", "index.js");
  const entry = existsSync(builtCli) ? builtCli : join(ROOT, "src", "cli", "index.ts");
  try {
    const res = await execFileAsync(process.execPath, [entry, ...args], {
      cwd: ROOT,
      timeout: 30_000,
      env: {
        ...process.env,
        HOME: dirs.homeDir,
        USERPROFILE: dirs.homeDir,
        XDG_CONFIG_HOME: join(dirs.homeDir, ".config"),
        XDG_DATA_HOME: join(dirs.homeDir, ".local", "share"),
        XDG_CACHE_HOME: dirs.cacheDir,
        XDG_RUNTIME_DIR: dirs.runtimeDir,
        ASTRA_NAVI_DATA_DIR: dirs.dataDir,
        ASTRA_NAVI_CACHE_DIR: dirs.cacheDir,
        ASTRA_NAVI_RUNTIME_DIR: dirs.runtimeDir,
        ASTRA_NAVI_NO_OS_KEYRING: "1",
        ASTRA_NAVI_PASSPHRASE: "audit-cli-test-pass",
      },
    });
    return { code: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}

describe("Pre-v8 Audit Track 4: Docs, Setup Wizard Clarity & CLI First-Run UX (CLM-193)", () => {
  it("1. enforces README.md word count <= 2,200, max line length <= 200 chars, doc-count markers, and docs/CAPABILITIES.md link", () => {
    const readmePath = join(ROOT, "README.md");
    const capabilitiesPath = join(ROOT, "docs", "CAPABILITIES.md");
    expect(existsSync(readmePath)).toBe(true);
    expect(existsSync(capabilitiesPath)).toBe(true);

    const readme = readFileSync(readmePath, "utf8");
    const words = readme.trim().split(/\s+/).filter(Boolean);
    expect(words.length).toBeGreaterThanOrEqual(1_000);
    expect(words.length).toBeLessThanOrEqual(2_200);

    const lines = readme.split(/\r?\n/);
    const longLines = lines
      .map((line, index) => ({ line: index + 1, length: line.length }))
      .filter((entry) => entry.length > 200);
    expect(longLines).toEqual([]);

    expect(readme).toContain("docs/CAPABILITIES.md");
    expect(readme).toMatch(/<!-- counts:unit -->[\d,]+<!-- \/counts -->/);
    expect(readme).toMatch(/<!-- counts:e2e -->[\d,]+<!-- \/counts -->/);
    expect(readme).toMatch(/<!-- counts:plugins -->[\d,]+<!-- \/counts -->/);
  });

  it("6. verifies README.md links to Getting Started, How It Works, and live demo media assets", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    expect(readme).toMatch(/\bbeta\b/i);
    expect(readme).toMatch(/Min RAM/i);
    expect(readme).toMatch(/Free Disk Space/i);
    for (const rel of [
      "docs/GETTING_STARTED.md",
      "docs/CAPABILITIES.md",
      "docs/HOW_IT_WORKS.md",
      "docs/media/astra-navi-demo.mp4",
      "docs/media/astra-navi-demo.gif",
    ]) {
      expect(existsSync(join(ROOT, rel)), `Expected ${rel} on disk`).toBe(true);
      expect(readme, `Expected README.md to link ${rel}`).toContain(rel);
    }

    const gettingStarted = readFileSync(join(ROOT, "docs", "GETTING_STARTED.md"), "utf8");
    for (const img of [
      "guide-wizard.png",
      "guide-settings-postures.png",
      "guide-ask-permission.png",
      "guide-task-done.png",
    ]) {
      expect(existsSync(join(ROOT, "docs", "media", img)), `Expected docs/media/${img}`).toBe(true);
      expect(gettingStarted, `Expected GETTING_STARTED.md to embed ${img}`).toContain(`media/${img}`);
    }
  });

  it("2. keeps hardwareTuner friendlyReason, wizard copy, and astra models recommend free of quant/KV/architecture jargon across 8GB/16GB/24GB/32GB/CPU profiles", async () => {
    const profiles: Array<{ label: string; profile: HardwareProfile }> = [
      {
        label: "8GB GPU",
        profile: {
          gpuName: "NVIDIA GeForce RTX 4060",
          totalVramBytes: 8 * GIB,
          freeVramBytes: 7 * GIB,
          systemRamBytes: 16 * GIB,
          cpuThreads: 8,
          activeGameOrRender: false,
          gpuVendor: "nvidia",
          platform: "linux",
        },
      },
      {
        label: "16GB GPU",
        profile: {
          gpuName: "NVIDIA GeForce RTX 4080",
          totalVramBytes: 16 * GIB,
          freeVramBytes: 15 * GIB,
          systemRamBytes: 32 * GIB,
          cpuThreads: 16,
          activeGameOrRender: false,
          gpuVendor: "nvidia",
          platform: "linux",
        },
      },
      {
        label: "24GB GPU",
        profile: {
          gpuName: "NVIDIA GeForce RTX 4090",
          totalVramBytes: 24 * GIB,
          freeVramBytes: 22 * GIB,
          systemRamBytes: 64 * GIB,
          cpuThreads: 16,
          activeGameOrRender: false,
          memoryBandwidthGbps: 1008,
          gpuVendor: "nvidia",
          platform: "linux",
        },
      },
      {
        label: "32GB GPU",
        profile: {
          gpuName: "NVIDIA RTX PRO 4500 Blackwell",
          totalVramBytes: 32 * GIB,
          freeVramBytes: 30 * GIB,
          systemRamBytes: 64 * GIB,
          cpuThreads: 16,
          activeGameOrRender: false,
          memoryBandwidthGbps: 672,
          gpuVendor: "nvidia",
          platform: "linux",
        },
      },
      {
        label: "CPU-only",
        profile: {
          gpuName: null,
          totalVramBytes: 0,
          freeVramBytes: 0,
          systemRamBytes: 16 * GIB,
          cpuThreads: 8,
          activeGameOrRender: false,
          platform: "linux",
        },
      },
    ];

    for (const { label, profile } of profiles) {
      const rec = recommendHardwareTier(profile);
      expect(rec.friendlyReason.length, `${label} friendlyReason non-empty`).toBeGreaterThan(20);
      expect(rec.friendlyReason, `${label} friendlyReason must contain zero jargon`).not.toMatch(
        JARGON_RE,
      );
      expect(rec.reason.length, `${label} technical reason preserved`).toBeGreaterThan(10);
    }

    const profile16Gb = profiles[1]?.profile;
    if (!profile16Gb) throw new Error("Expected 16GB GPU fixture profile");

    // Verify real Settings Setup Wizard DOM renders plain English in #wiz-hw-reason and tucks technical specs inside <details>
    openPage = await openSettingsPage({
      install: "new",
      hardwareProfile: profile16Gb,
    });
    const wizReason = openPage.text("wiz-hw-reason");
    expect(wizReason).toMatch(/^Recommended: Standard/i);
    expect(wizReason).not.toMatch(JARGON_RE);
    expect(openPage.text("wiz-hw-summary")).not.toMatch(JARGON_RE);
    expect(openPage.text("wiz-hw-fit-detail")).not.toMatch(JARGON_RE);
    const techDetails = openPage.query("#wiz-hw-tech-details");
    expect(techDetails.tagName).toBe("DETAILS");
    expect(techDetails.hidden).toBe(false);
    expect(openPage.text("wiz-hw-tech-reason")).toBe("");
    expect(openPage.query("#wiz-hw-tech-reason").textContent).toMatch(/Selected standard/i);
    techDetails.setAttribute("open", "");
    expect(openPage.text("wiz-hw-tech-reason")).toMatch(/Selected standard/i);

    // Verify CLI `astra models recommend` leads with plain English and keeps Q8_0 lean KV behind --verbose
    const dirs = await makeIsolatedDirs("astra-audit-recommend-");
    let stdout = "";
    let stderr = "";
    const code = await runCli(["models", "recommend", "--standalone"], {
      dataDir: dirs.dataDir,
      stdout: {
        write: (s) => {
          stdout += s;
        },
      },
      stderr: {
        write: (s) => {
          stderr += s;
        },
      },
      createDaemon: () =>
        new AstraDaemon({
          dataDirOverride: dirs.dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
        }),
      customModels: { hardwareProfile: () => profile16Gb },
    });
    expect(code, stderr).toBe(0);
    const firstLine = stdout.split(/\r?\n/)[0] ?? "";
    expect(firstLine).toMatch(/^Recommended brain: Standard/i);
    expect(stdout).toContain("Details:");
    expect(stdout).not.toMatch(/\bQ8_0\b|\bQ4_K_M\b|\bKV cache\b/i);

    let verboseOut = "";
    const verboseCode = await runCli(["models", "recommend", "--verbose", "--standalone"], {
      dataDir: dirs.dataDir,
      stdout: {
        write: (s) => {
          verboseOut += s;
        },
      },
      stderr: { write: () => undefined },
      createDaemon: () =>
        new AstraDaemon({
          dataDirOverride: dirs.dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
        }),
      customModels: { hardwareProfile: () => profile16Gb },
    });
    expect(verboseCode).toBe(0);
    expect(verboseOut).toContain("Q8_0 lean KV=");
  });

  it("3. makes live CLI astra chat 'hello' exit cleanly with actionable setup guidance when no model is running (never bare fetch failed)", async () => {
    const dirs = await makeIsolatedDirs("astra-audit-chat-nomodel-");
    const res = await spawnCliSubprocess(["chat", "hello", "--standalone"], dirs);
    expect(res.code).not.toBe(0);
    const combined = `${res.stdout}\n${res.stderr}`;
    expect(combined).toContain("No AI model is running or downloaded yet");
    expect(combined).toMatch(/Astra Desktop|astra models|--model/i);
    expect(combined).not.toMatch(/^\s*(?:TypeError:\s*)?fetch failed\s*$/im);

    // Also verify unreachable configured loopback inference endpoint formats ECONNREFUSED/fetch failed cleanly
    const deadServer: Server = createServer();
    await new Promise<void>((resListen) => deadServer.listen(0, "127.0.0.1", () => resListen()));
    const unusedPort = (deadServer.address() as AddressInfo).port;
    await new Promise<void>((resClose) => deadServer.close(() => resClose()));

    const unreachDirs = await makeIsolatedDirs("astra-audit-chat-unreach-");
    let stdout = "";
    let stderr = "";
    const daemon = new AstraDaemon({
      dataDirOverride: unreachDirs.dataDir,
      startIpcServer: false,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    await daemon.getConfigStore().update({
      inference: {
        ...daemon.getConfigStore().value.inference,
        provider: "openai-compatible",
        baseUrl: `http://127.0.0.1:${unusedPort}/v1`,
        model: "local-test-model",
      },
    });
    await daemon.stop();

    const unreachCode = await runCli(["chat", "hello", "--standalone"], {
      dataDir: unreachDirs.dataDir,
      stdout: {
        write: (s) => {
          stdout += s;
        },
      },
      stderr: {
        write: (s) => {
          stderr += s;
        },
      },
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      createClient: () =>
        new DaemonIpcClient({
          socketPath: join(unreachDirs.dataDir, "none.sock"),
          tokenFile: join(unreachDirs.dataDir, "none.token"),
        }),
      createDaemon: () =>
        new AstraDaemon({
          dataDirOverride: unreachDirs.dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
        }),
    });
    expect(unreachCode).toBe(1);
    const unreachCombined = `${stdout}\n${stderr}`;
    expect(unreachCombined).toContain("Could not reach the configured AI model backend");
    expect(unreachCombined).not.toMatch(/^\s*(?:TypeError:\s*)?fetch failed\s*$/im);
  }, testLimit(30_000));

  it("4. fixes astra chat 'What time is it?' --dry-run without a model so it never fabricates a Shell command preview", async () => {
    const dirs = await makeIsolatedDirs("astra-audit-dryrun-nomodel-");
    const res = await spawnCliSubprocess(
      ["chat", "What time is it?", "--dry-run", "--standalone"],
      dirs,
    );
    expect(res.code).toBe(0);
    const combined = `${res.stdout}\n${res.stderr}`;
    expect(combined).toContain("[DRY-RUN]");
    expect(combined).toContain("No AI model is running or downloaded yet");
    expect(combined).not.toContain("Shell command:");
    expect(combined).not.toContain("Shell command: What time is it?");
  }, testLimit(30_000));

  it("5. answers read-only questions normally under --dry-run when a model IS configured while intercepting mutating tool calls as [DRY-RUN]", async () => {
    const dirs = await makeIsolatedDirs("astra-audit-dryrun-model-");
    const targetFile = join(dirs.homeDir, "Documents", "Astra-Navi", "dryrun-probe.txt");
    await mkdir(join(dirs.homeDir, "Documents", "Astra-Navi"), { recursive: true });
    await writeFile(targetFile, "ORIGINAL_CONTENT", "utf8");

    // 1. Read-only question with a configured local model -> normal answer, ZERO shell command preview
    let readOut = "";
    let readErr = "";
    const readCode = await runCli(["chat", "What time is it?", "--dry-run", "--standalone"], {
      dataDir: dirs.dataDir,
      stdout: {
        write: (s) => {
          readOut += s;
        },
      },
      stderr: {
        write: (s) => {
          readErr += s;
        },
      },
      stdin: Object.assign(Readable.from([]), { isTTY: false }),
      createDaemon: () => {
        const d = new AstraDaemon({
          dataDirOverride: dirs.dataDir,
          startIpcServer: false,
          skipBackgroundTimers: true,
        });
        const origStart = d.start.bind(d);
        d.start = async () => {
          await origStart();
          useScriptedLocalModel(d, () => []);
        };
        return d;
      },
    });
    expect(readCode, readErr).toBe(0);
    expect(readOut).toContain("LOCAL-REPLY done.");
    expect(readOut).not.toContain("Shell command:");
    expect(readOut).not.toContain("[DRY-RUN]");

    // 2. Mutating tool call emitted by the model under --dry-run -> intercepted as [DRY-RUN], file untouched!
    let mutOut = "";
    let mutErr = "";
    let capturedToolResults: string[] = [];
    const mutCode = await runCli(
      ["chat", "Write a test note to dryrun-probe.txt", "--dry-run", "--standalone"],
      {
        dataDir: dirs.dataDir,
        stdout: {
          write: (s) => {
            mutOut += s;
          },
        },
        stderr: {
          write: (s) => {
            mutErr += s;
          },
        },
        stdin: Object.assign(Readable.from([]), { isTTY: false }),
        createDaemon: () => {
          const d = new AstraDaemon({
            dataDirOverride: dirs.dataDir,
            startIpcServer: false,
            skipBackgroundTimers: true,
          });
          const origStart = d.start.bind(d);
          d.start = async () => {
            await origStart();
            const scripted = useScriptedLocalModel(d, () => [
              {
                name: "write_file",
                params: { path: "dryrun-probe.txt", content: "MUTATED_BY_MODEL" },
              },
            ]);
            capturedToolResults = scripted.toolResults;
          };
          return d;
        },
      },
    );
    expect(mutCode, mutErr).toBe(0);
    expect(mutOut).toContain("LOCAL-REPLY done.");
    expect(capturedToolResults.length).toBeGreaterThanOrEqual(1);
    expect(capturedToolResults.join("\n")).toContain("[DRY-RUN]");
    expect(readFileSync(targetFile, "utf8")).toBe("ORIGINAL_CONTENT");
  }, testLimit(30_000));
});
