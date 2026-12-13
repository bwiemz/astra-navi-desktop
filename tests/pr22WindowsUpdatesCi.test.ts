import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildUnsignedRuntimeManifestFromChecksums,
  inferRuntimeArtifactMetadata,
  signRuntimeManifestFromChecksums,
  verifyRuntimeManifestFile,
} from "../scripts/sign-release.ts";
import { ConfigStore } from "../src/core/config.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  computeSha256Hex,
  DEFAULT_SIGNED_MANIFEST_URL,
  MAX_MANIFEST_LIFETIME_MS,
  SIGNED_RUNTIME_MANIFEST_SCHEMA_VERSION,
  signRuntimeManifest,
  UPDATE_FLOOR_SEALED_FILE,
  UpdateFloorStore,
  verifySignedRuntimeManifest,
  type SignedRuntimeManifest,
  type UnsignedSignedRuntimeManifest,
} from "../src/core/signedRuntimeManifest.ts";
import { TraceKeeper } from "../src/core/trace.ts";
import { checkSignedRuntimeUpdate } from "../src/core/updateCheck.ts";
import {
  probeWindowsAgentWorkspace,
  WindowsAgentWorkspaceDriver,
} from "../src/core/windowsAgentPlatform/agentWorkspace.ts";
import type { OdrExecFn } from "../src/core/windowsAgentPlatform/odrDiscovery.ts";
import {
  describeCrossOsWorkspaceSummary,
  describeWorkspaceBackendCapability,
} from "../src/core/workspaceBackendSelect.ts";

type IpcHandler = (event: { sender: unknown }, ...args: unknown[]) => unknown;

const { invokeHandlers, mockWebContents } = vi.hoisted(() => {
  const invokeHandlers = new Map<string, IpcHandler>();
  const mockWebContents = {
    id: 77,
    send: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    on: vi.fn(),
  };
  return { invokeHandlers, mockWebContents };
});

vi.mock("electron", () => {
  class MockBrowserWindow {
    webContents = mockWebContents;
    isDestroyed(): boolean {
      return false;
    }
    removeMenu(): void {}
    once(): void {}
    on(): void {}
    show(): void {}
    focus(): void {}
    loadURL(): Promise<void> {
      return Promise.resolve();
    }
  }
  return {
    app: {
      isPackaged: false,
      getVersion: () => "1.0.0",
      getAppPath: () => process.cwd(),
      getPath: () => tmpdir(),
    },
    BrowserWindow: MockBrowserWindow,
    dialog: {
      showOpenDialog: vi.fn(),
      showSaveDialog: vi.fn(),
      showMessageBox: vi.fn(),
    },
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => {
        invokeHandlers.set(channel, handler);
      },
      on: vi.fn(),
    },
    shell: {
      showItemInFolder: vi.fn(),
    },
  };
});

import { createSettingsController, type SettingsIpcDeps } from "../src/main/settingsIpc.ts";
import { testLimit } from "./helpers/testLimit.ts";

const REPO_ROOT = resolve(dirname(import.meta.dirname), ".");
const SYSTEM32_ODR = "C:\\Windows\\System32\\odr.exe";
const SYSTEM32_PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const WIN_ENV: NodeJS.ProcessEnv = {
  SystemRoot: "C:\\Windows",
  LOCALAPPDATA: "C:\\Users\\Captain\\AppData\\Local",
  COMSPEC: "C:\\Windows\\System32\\cmd.exe",
};

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeEd25519Pair(): { privateKeyPem: string; publicKeyPem: string } {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

function runSignRelease(args: readonly string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolveRun) => {
    execFile(
      process.execPath,
      [join(REPO_ROOT, "scripts", "sign-release.ts"), ...args],
      { cwd: REPO_ROOT, timeout: 60_000 },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
        resolveRun({ code, out: `${stdout}${stderr}` });
      },
    );
  });
}

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collectTsFiles(full));
    else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) out.push(full);
  }
  return out;
}

function makeSampleUnsignedManifest(
  overrides: Partial<UnsignedSignedRuntimeManifest> = {},
): UnsignedSignedRuntimeManifest {
  const now = overrides.issuedAt ? Date.parse(overrides.issuedAt) : Date.now();
  const payload = Buffer.from("installer-bytes-v1.2.0", "utf8");
  return {
    schemaVersion: SIGNED_RUNTIME_MANIFEST_SCHEMA_VERSION,
    sequenceNumber: 10,
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 14 * 24 * 60 * 60 * 1000).toISOString(),
    appVersion: "1.2.0",
    tag: "v1.2.0",
    releaseUrl: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.2.0",
    minCompanionProtocolVersion: 1,
    minimumSafeVersion: "1.2.0",
    rollbackFloor: 10,
    artifacts: [
      {
        kind: "app",
        id: "astra-linux-x64-appimage",
        version: "1.2.0",
        platform: "linux",
        arch: "x64",
        format: "AppImage",
        url: "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.2.0/Astra-1.2.0.AppImage",
        sha256: computeSha256Hex(payload),
        sizeBytes: payload.length,
        osSignaturePolicy: "ed25519-only",
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  invokeHandlers.clear();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("PR22 P0: Windows Agent Workspace strictly detection-only", () => {
  it("reports honest detection-only metadata on Windows 11 Build 26220+ and never claims execution or a restricted session", async () => {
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
      return { stdout: JSON.stringify({ servers: [] }), stderr: "" };
    };

    const probe = await probeWindowsAgentWorkspace({
      platform: "win32",
      env: WIN_ENV,
      exists: (p) => p === SYSTEM32_ODR,
      exec: previewExec,
      skipMsixProbe: true,
    });

    expect(probe.detected).toBe(true);
    expect(probe.available).toBe(false);
    expect(probe.executionSupported).toBe(false);
    expect(probe.previewMode).toBe("detection-only");
    expect(probe.recommendedBackend).toBeNull();
    expect(probe.sessionIsolationLevel).toBe("windows-agent-workspace-detection-only");
    expect(probe.reason).toMatch(/detection-only/i);
    expect(probe.reason).toMatch(/process-group lifecycle\/resource management only/i);
    expect(probe.reason).toMatch(/restricted Windows user identity/i);
    expect(probe.reason).toMatch(/Windows Sandbox/i);

    const cap = describeWorkspaceBackendCapability("windows-agent-workspace", true);
    expect(cap.available).toBe(false);
    expect(cap.isolationLevel).toBe("windows-agent-workspace-detection-only");
    expect(cap.hasSessionIsolation).toBe(false);
    expect(cap.hasProcessIsolation).toBe(false);
    expect(cap.hasFilesystemIsolation).toBe(false);
    expect(cap.previewOnly).toBe(true);

    const summary = await describeCrossOsWorkspaceSummary(
      {
        platform: "win32",
        hasProgram: async () => false,
        hasSystemProgram: async (n) => n === "powershell.exe",
        canLoadLibraries: async () => false,
      },
      probe,
    );
    expect(summary.available).toBe(false);
    expect(summary.isolationLevel).toBe("windows-agent-workspace-detection-only");
    const agentWsEntry = summary.backends.find((b) => b.backend === "windows-agent-workspace");
    expect(agentWsEntry?.available).toBe(false);
    expect(agentWsEntry?.hasSessionIsolation).toBe(false);
    expect(agentWsEntry?.hasFilesystemIsolation).toBe(false);
  });

  it("fails closed in WindowsAgentWorkspaceDriver.start() with zero PowerShell spawns and zero false session files", async () => {
    const dir = await makeTempDir("astra-pr22-win-ws-");
    const execSpy = vi.fn(async () => ({ stdout: "should-never-run", stderr: "" }));

    const driver = new WindowsAgentWorkspaceDriver({
      platform: "win32",
      env: WIN_ENV,
      execRunner: execSpy,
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
        reason: "Detection-only.",
      }),
    });

    await expect(
      driver.start({
        id: "ws-fail-closed",
        name: "Should Refuse",
        width: 1280,
        height: 720,
        runtimeDir: dir,
        mounts: [],
        appCommand: "notepad.exe",
      }),
    ).rejects.toThrow(/detection-only.*Win32 Job Objects.*Windows Sandbox/i);

    expect(execSpy).not.toHaveBeenCalled();
    expect(existsSync(join(dir, "ws-fail-closed"))).toBe(false);
    expect(existsSync(join(dir, "ws-fail-closed", "agent-workspace-session.json"))).toBe(false);

    // Zero runtime references to false "windows-agent-workspace-session" claim anywhere in src/
    const srcFiles = collectTsFiles(join(REPO_ROOT, "src"));
    for (const file of srcFiles) {
      const content = readFileSync(file, "utf8");
      expect(content, `${file} must not claim windows-agent-workspace-session`).not.toContain(
        "windows-agent-workspace-session",
      );
    }
  });
});

describe("PR22 P1: Signed runtime-manifest.json CLI, release workflow, and CI LuaJIT", () => {
  it("runs sign-runtime-manifest -> verify-runtime-manifest round-trip and rejects tamper, wrong key, missing file, and expiry", async () => {
    const dir = await makeTempDir("astra-pr22-manifest-");
    const uploadDir = join(dir, "upload");
    await mkdir(uploadDir, { recursive: true });

    const key = makeEd25519Pair();
    const otherKey = makeEd25519Pair();
    const privPath = join(dir, "release-priv.pem");
    const pubPath = join(dir, "release-pub.pem");
    const otherPubPath = join(dir, "other-pub.pem");
    await writeFile(privPath, key.privateKeyPem, { mode: 0o600 });
    await writeFile(pubPath, key.publicKeyPem, "utf8");
    await writeFile(otherPubPath, otherKey.publicKeyPem, "utf8");

    const files: Record<string, string> = {
      "Astra Navi Desktop-1.2.3-x64.AppImage": "linux-appimage-x64-payload",
      "Astra Navi Desktop-1.2.3-arm64.deb": "linux-deb-arm64-payload",
      "Astra Navi Desktop-1.2.3-x64.rpm": "linux-rpm-x64-payload",
      "Astra Navi Desktop Setup 1.2.3.exe": "windows-nsis-setup-payload",
      "Astra Navi Desktop Setup 1.2.3.exe.blockmap": "windows-nsis-blockmap-payload",
      "Astra Navi Desktop-1.2.3-arm64.dmg": "macos-dmg-arm64-payload",
      "Astra Navi Desktop-1.2.3-x64-mac.zip": "macos-zip-x64-payload",
      "astra-navi-companion-1.2.3.apk": "android-companion-apk-payload",
      // Non-installer metadata / helper files that must NOT be emitted as app installers
      "edition-manifest.json": '{"edition":"community"}\n',
      "astra-navi-browser-bridge-chromium-1.2.3.zip": "browser-extension-zip",
      "win-hands.exe": "internal-helper-exe",
    };

    const sumLines: string[] = [];
    for (const [name, body] of Object.entries(files)) {
      await writeFile(join(uploadDir, name), body, "utf8");
      const sha = createHash("sha256").update(body).digest("hex");
      sumLines.push(`${sha}  ${name}`);
    }
    const sumsPath = join(uploadDir, "SHA256SUMS.txt");
    const manifestPath = join(uploadDir, "runtime-manifest.json");
    await writeFile(sumsPath, `${sumLines.join("\n")}\n`, "utf8");

    // Metadata classification check
    expect(inferRuntimeArtifactMetadata("edition-manifest.json")).toBeNull();
    expect(inferRuntimeArtifactMetadata("win-hands.exe")).toBeNull();
    expect(inferRuntimeArtifactMetadata("astra-navi-browser-bridge-chromium-1.2.3.zip")).toBeNull();
    expect(inferRuntimeArtifactMetadata("Astra Navi Desktop Setup 1.2.3.exe")).toMatchObject({
      kind: "app",
      platform: "win32",
      arch: "x64",
      format: "nsis",
      osSignaturePolicy: "authenticode",
    });

    // CLI sign-runtime-manifest
    const signedRes = await runSignRelease([
      "sign-runtime-manifest",
      "--key-file",
      privPath,
      "--checksums",
      sumsPath,
      "--version",
      "1.2.3",
      "--tag",
      "v1.2.3",
      "--repo",
      "bwiemz/astra-navi-desktop",
      "--sequence",
      "42",
      "--min-safe-version",
      "1.2.0",
      "--rollback-floor",
      "40",
      "--out",
      manifestPath,
      "--public-key-file",
      pubPath,
    ]);
    expect(signedRes.code, signedRes.out).toBe(0);
    expect(signedRes.out).toContain("7 artifacts");

    const parsed = JSON.parse(await readFile(manifestPath, "utf8")) as SignedRuntimeManifest;
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.appVersion).toBe("1.2.3");
    expect(parsed.tag).toBe("v1.2.3");
    expect(parsed.sequenceNumber).toBe(42);
    expect(parsed.minimumSafeVersion).toBe("1.2.0");
    expect(parsed.rollbackFloor).toBe(40);
    expect(Date.parse(parsed.expiresAt) - Date.parse(parsed.issuedAt)).toBeLessThanOrEqual(
      MAX_MANIFEST_LIFETIME_MS,
    );
    expect(parsed.artifacts).toHaveLength(7);

    const winSetup = parsed.artifacts.find((a) => a.platform === "win32" && a.format === "nsis");
    expect(winSetup).toBeDefined();
    expect(winSetup?.sizeBytes).toBe(Buffer.byteLength("windows-nsis-setup-payload"));
    expect(winSetup?.url).toBe(
      "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.2.3/Astra%20Navi%20Desktop%20Setup%201.2.3.exe",
    );
    expect(winSetup?.blockmapUrl).toBe(
      "https://github.com/bwiemz/astra-navi-desktop/releases/download/v1.2.3/Astra%20Navi%20Desktop%20Setup%201.2.3.exe.blockmap",
    );
    expect(winSetup?.blockmapSha256).toBe(
      createHash("sha256").update("windows-nsis-blockmap-payload").digest("hex"),
    );

    // CLI verify-runtime-manifest passes with matching public key
    const verifiedRes = await runSignRelease([
      "verify-runtime-manifest",
      "--file",
      manifestPath,
      "--public-key-file",
      pubPath,
    ]);
    expect(verifiedRes.code, verifiedRes.out).toBe(0);
    expect(verifiedRes.out).toContain("7 artifacts match");

    // Rejects wrong public key & pinned key
    for (const extraArgs of [["--public-key-file", otherPubPath], []]) {
      const wrongKey = await runSignRelease([
        "verify-runtime-manifest",
        "--file",
        manifestPath,
        ...extraArgs,
      ]);
      expect(wrongKey.code, wrongKey.out).toBe(1);
      expect(wrongKey.out).toContain("signature verification failed");
    }

    // Rejects tampered manifest field
    const originalManifestText = await readFile(manifestPath, "utf8");
    const tampered = { ...parsed, appVersion: "1.2.4" };
    await writeFile(manifestPath, JSON.stringify(tampered, null, 2), "utf8");
    const tamperedRes = await runSignRelease([
      "verify-runtime-manifest",
      "--file",
      manifestPath,
      "--public-key-file",
      pubPath,
    ]);
    expect(tamperedRes.code, tamperedRes.out).toBe(1);
    expect(tamperedRes.out).toContain("signature verification failed");
    await writeFile(manifestPath, originalManifestText, "utf8");

    // Rejects tampered artifact bytes & size mismatch
    const appImagePath = join(uploadDir, "Astra Navi Desktop-1.2.3-x64.AppImage");
    await writeFile(appImagePath, "TAMPERED-APPIMAGE-LONGER-BYTES", "utf8");
    const badArtifact = await verifyRuntimeManifestFile(manifestPath, {
      publicKeyPem: key.publicKeyPem,
    });
    expect(badArtifact.ok).toBe(false);
    expect(badArtifact.problems.join(" ")).toContain("size mismatch");
    expect(badArtifact.problems.join(" ")).toContain("does not match its SHA-256");
    await writeFile(appImagePath, "linux-appimage-x64-payload", "utf8");

    // Rejects expired manifest (nowMs past expiresAt)
    const expiredVerdict = await verifyRuntimeManifestFile(manifestPath, {
      publicKeyPem: key.publicKeyPem,
      nowMs: () => Date.parse(parsed.expiresAt) + 1_000,
    });
    expect(expiredVerdict.ok).toBe(false);
    expect(expiredVerdict.code).toBe("MANIFEST_EXPIRED");

    // Rejects lifetime > 30 days
    await expect(
      buildUnsignedRuntimeManifestFromChecksums({
        checksumsPath: sumsPath,
        version: "1.2.3",
        lifetimeDays: 31,
      }),
    ).rejects.toThrow(/lifetime-days/i);

    // Rejects wrong private key on sign-runtime-manifest
    await expect(
      signRuntimeManifestFromChecksums({
        checksumsPath: sumsPath,
        version: "1.2.3",
        privateKeyPem: key.privateKeyPem,
        expectedPublicKeyPem: otherKey.publicKeyPem,
      }),
    ).rejects.toThrow(/not the release key/i);

    // Rejects missing artifact on disk
    await rm(appImagePath);
    const missingRes = await runSignRelease([
      "verify-runtime-manifest",
      "--file",
      manifestPath,
      "--public-key-file",
      pubPath,
    ]);
    expect(missingRes.code, missingRes.out).toBe(1);
    expect(missingRes.out).toContain("is not there");
  }, testLimit(45_000));

  it("verifies .github/workflows/release.yml publishes & verifies runtime-manifest.json and .github/workflows/ci.yml installs luajit", () => {
    const releaseYml = readFileSync(join(REPO_ROOT, ".github", "workflows", "release.yml"), "utf8");
    const signSumsIdx = releaseYml.indexOf("sign-release.ts sign-checksums");
    const signManifestIdx = releaseYml.indexOf("sign-release.ts sign-runtime-manifest");
    const deleteKeyIdx = releaseYml.indexOf('rm -f "${RELEASE_KEY_FILE}"');
    const testManifestIdx = releaseYml.indexOf("test -s upload/runtime-manifest.json");
    const verifyManifestIdx = releaseYml.indexOf(
      "sign-release.ts verify-runtime-manifest --file upload/runtime-manifest.json",
    );
    const ghReleaseIdx = releaseYml.indexOf('gh release create "${TAG}" upload/*');

    expect(signSumsIdx).toBeGreaterThan(0);
    expect(signManifestIdx).toBeGreaterThan(signSumsIdx);
    expect(deleteKeyIdx).toBeGreaterThan(signManifestIdx);
    expect(testManifestIdx).toBeGreaterThan(deleteKeyIdx);
    expect(verifyManifestIdx).toBeGreaterThan(testManifestIdx);
    expect(ghReleaseIdx).toBeGreaterThan(verifyManifestIdx);
    expect(releaseYml).toContain("--out upload/runtime-manifest.json");

    const ciYml = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
    expect(ciYml).toMatch(/sudo apt-get install -y[^\n]*\bluajit\b/);
    // Live BlueZ/ANCS D-Bus tests (tests/helpers/pythonDbus.ts) run for real in Linux CI.
    expect(ciYml).toMatch(/sudo apt-get install -y[^\n]*\bpython3-dbus\b[^\n]*\bpython3-gi\b/);
    expect(ciYml).toContain("node scripts/check-doc-counts.mjs");

    // The LuaJIT gate lives in one helper: present -> run; missing locally -> one skip line;
    // missing on Linux CI -> fail loudly. Both live-bridge suites go through it.
    const luajitHelper = readFileSync(join(REPO_ROOT, "tests", "helpers", "luajit.ts"), "utf8");
    expect(luajitHelper).toContain("export const HAS_LUAJIT");
    expect(luajitHelper).toContain("hostToolRequired()");
    const hostTools = readFileSync(join(REPO_ROOT, "tests", "helpers", "hostTools.ts"), "utf8");
    expect(hostTools).toMatch(/env\[?["'.]?CI/);
    for (const testRel of ["tests/p6MultiIdeBridge.test.ts", "tests/p6QaBlockersRegression.test.ts"]) {
      const src = readFileSync(join(REPO_ROOT, testRel), "utf8");
      expect(src, `${testRel} should gate on helpers/luajit.ts`).toContain('from "./helpers/luajit.ts"');
      expect(src, `${testRel} should fail loudly in CI when LuaJIT is missing`).toContain("requireLuajit()");
    }
  });
});

describe("PR22 P1: settings:check-updates IPC uses Ed25519 SignedRuntimeManifest & sealed update-floor.enc", () => {
  async function createSettingsHarness(overrides: Partial<SettingsIpcDeps> = {}) {
    const dir = await makeTempDir("astra-pr22-settings-ipc-");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "pr22-updates-passphrase" });
    const traces = new TraceKeeper();
    const controller = createSettingsController({
      appOrigin: "app://astra-navi",
      config,
      engine: () => null,
      memoryStore: () => null,
      archive: () => null,
      traces,
      noticeWatch: () => null,
      initiative: () => null,
      reach: () => null,
      searchBudget: () => null,
      designedVoices: () => [],
      fullVoiceReady: () => false,
      createVoice: async () => undefined,
      chooseBrain: () => undefined,
      chooseLean: () => undefined,
      chooseLanguage: () => undefined,
      chooseVoice: () => undefined,
      setHandsOff: async () => undefined,
      forgetConversations: async () => undefined,
      showLearned: async () => undefined,
      showActions: async () => undefined,
      showSelfCheck: async () => undefined,
      encryptedStore: () => enc,
      sendToWindow: () => undefined,
      rebuildTrayMenu: () => undefined,
      ...overrides,
    });
    controller.openSettings();
    controller.registerSettingsIpc();
    const handler = invokeHandlers.get("settings:check-updates");
    if (!handler) throw new Error("Expected settings:check-updates IPC handler to be registered");
    return { dir, enc, handler };
  }

  it("verifies signed manifest, advances sealed update-floor.enc, and rejects unsigned, tampered, expired, and rolled-back manifests", async () => {
    const { privateKeyPem, publicKeyPem } = makeEd25519Pair();
    const now = Date.parse("2026-12-09T12:00:00.000Z");

    const validV120 = signRuntimeManifest(
      makeSampleUnsignedManifest({
        sequenceNumber: 20,
        appVersion: "1.2.0",
        tag: "v1.2.0",
        minimumSafeVersion: "1.2.0",
        rollbackFloor: 20,
        issuedAt: new Date(now - 60_000).toISOString(),
        expiresAt: new Date(now + 10 * 24 * 60 * 60 * 1000).toISOString(),
      }),
      privateKeyPem,
    );
    const rollbackSeq19 = signRuntimeManifest(
      makeSampleUnsignedManifest({
        sequenceNumber: 19,
        appVersion: "1.2.0",
        tag: "v1.2.0",
        minimumSafeVersion: "1.2.0",
        rollbackFloor: 19,
        issuedAt: new Date(now - 30_000).toISOString(),
        expiresAt: new Date(now + 10 * 24 * 60 * 60 * 1000).toISOString(),
      }),
      privateKeyPem,
    );
    const expiredManifest = signRuntimeManifest(
      makeSampleUnsignedManifest({
        sequenceNumber: 21,
        appVersion: "1.3.0",
        tag: "v1.3.0",
        minimumSafeVersion: "1.3.0",
        rollbackFloor: 21,
        issuedAt: new Date(now - 20 * 24 * 60 * 60 * 1000).toISOString(),
        expiresAt: new Date(now - 1_000).toISOString(),
      }),
      privateKeyPem,
    );

    let nextPayload: unknown = validV120;
    const requestedUrls: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      return new Response(JSON.stringify(nextPayload), { status: 200 });
    }) as unknown as typeof fetch;

    const dir = await makeTempDir("astra-pr22-signed-dep-");
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "pr22-dep-passphrase" });
    const floorStore = new UpdateFloorStore({ encryptedStore: enc, nowMs: () => now });

    const { handler } = await createSettingsHarness({
      encryptedStore: () => enc,
      checkSignedUpdates: () =>
        checkSignedRuntimeUpdate({
          currentVersion: "1.0.0",
          manifestUrl: DEFAULT_SIGNED_MANIFEST_URL,
          trustedPublicKeysPem: [publicKeyPem],
          floorStore,
          env: {},
          exists: () => false,
          fetchImpl: mockFetch,
          nowMs: () => now,
        }),
    });

    const senderEvent = { sender: mockWebContents };

    // 1. Valid signed manifest succeeds & seals update-floor.enc
    const okRes = (await handler(senderEvent)) as {
      status: string;
      latestVersion?: string;
      releaseUrl?: string;
    };
    expect(okRes.status).toBe("update-available");
    expect(okRes.latestVersion).toBe("1.2.0");
    expect(okRes.releaseUrl).toBe("https://github.com/bwiemz/astra-navi-desktop/releases/tag/v1.2.0");
    expect(requestedUrls[0]).toBe(DEFAULT_SIGNED_MANIFEST_URL);
    expect(existsSync(join(dir, UPDATE_FLOOR_SEALED_FILE))).toBe(true);
    expect(existsSync(join(dir, "update-floor.json"))).toBe(false);

    // 2. Rollback manifest (seq #19 < sealed floor #20) rejected fail-closed
    nextPayload = rollbackSeq19;
    const rollbackRes = (await handler(senderEvent)) as { status: string; reason?: string };
    expect(rollbackRes.status).toBe("error");
    expect(rollbackRes.reason).toMatch(/rollback|sequenceNumber/i);

    // 3. Expired manifest rejected fail-closed
    nextPayload = expiredManifest;
    const expiredRes = (await handler(senderEvent)) as { status: string; reason?: string };
    expect(expiredRes.status).toBe("error");
    expect(expiredRes.reason).toMatch(/expired/i);

    // 4. Tampered manifest rejected fail-closed
    nextPayload = { ...validV120, sequenceNumber: 25, appVersion: "9.9.9" };
    const tamperedRes = (await handler(senderEvent)) as { status: string; reason?: string };
    expect(tamperedRes.status).toBe("error");
    expect(tamperedRes.reason).toMatch(/signature/i);

    // 5. Unsigned GitHub REST payload rejected fail-closed
    nextPayload = {
      tag_name: "v9.9.9",
      html_url: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v9.9.9",
      draft: false,
      prerelease: false,
      assets: [],
    };
    const unsignedRes = (await handler(senderEvent)) as { status: string; reason?: string };
    expect(unsignedRes.status).toBe("error");
    expect(unsignedRes.reason).toMatch(/schema/i);
  });

  it("defaults settings:check-updates (without checkSignedUpdates override) to pinned runtime-manifest.json and fails closed on unsigned/tampered manifests", async () => {
    const { privateKeyPem } = makeEd25519Pair();
    const fetchedUrls: string[] = [];
    let responseBody: unknown = {
      tag_name: "v2.0.0",
      html_url: "https://github.com/bwiemz/astra-navi-desktop/releases/tag/v2.0.0",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        fetchedUrls.push(url);
        return new Response(JSON.stringify(responseBody), { status: 200 });
      }),
    );

    const { handler } = await createSettingsHarness();
    const senderEvent = { sender: mockWebContents };

    // Unsigned metadata -> rejected fail-closed, and strictly fetched DEFAULT_SIGNED_MANIFEST_URL (not api.github.com)
    const unsignedRes = (await handler(senderEvent)) as { status: string; reason?: string };
    expect(unsignedRes.status).toBe("error");
    expect(fetchedUrls).toEqual([DEFAULT_SIGNED_MANIFEST_URL]);

    // Manifest signed with an untrusted key -> rejected fail-closed against pinned DEFAULT_TRUSTED_MANIFEST_PUBLIC_KEYS_PEM
    responseBody = signRuntimeManifest(makeSampleUnsignedManifest(), privateKeyPem);
    const untrustedRes = (await handler(senderEvent)) as { status: string; reason?: string };
    expect(untrustedRes.status).toBe("error");
    expect(untrustedRes.reason).toMatch(/signature/i);

    // Invariants: settingsIpc.ts <= 2,800 LOC and 0 \bautoUpdater\b identifiers across src/
    const settingsIpcLines = readFileSync(join(REPO_ROOT, "src", "main", "settingsIpc.ts"), "utf8").split(
      "\n",
    ).length;
    expect(settingsIpcLines).toBeLessThanOrEqual(2800);

    for (const file of collectTsFiles(join(REPO_ROOT, "src"))) {
      const content = readFileSync(file, "utf8");
      expect(content, `${file} must not reference forbidden autoUpdater identifier`).not.toMatch(
        /\bautoUpdater\b/,
      );
    }

    // verifySignedRuntimeManifest self-consistency checks on minimumSafeVersion & rollbackFloor
    const pairCheck = makeEd25519Pair();
    const badSafeVersion = signRuntimeManifest(
      makeSampleUnsignedManifest({
        appVersion: "1.2.0",
        minimumSafeVersion: "1.3.0",
      }),
      pairCheck.privateKeyPem,
    );
    const badFloor = signRuntimeManifest(
      makeSampleUnsignedManifest({
        sequenceNumber: 10,
        rollbackFloor: 11,
      }),
      pairCheck.privateKeyPem,
    );
    const safeCheck = verifySignedRuntimeManifest(badSafeVersion, {
      trustedPublicKeysPem: [pairCheck.publicKeyPem],
    });
    expect(safeCheck.ok).toBe(false);
    if (!safeCheck.ok) expect(safeCheck.code).toBe("VERSION_ROLLBACK");
    const floorCheck = verifySignedRuntimeManifest(badFloor, {
      trustedPublicKeysPem: [pairCheck.publicKeyPem],
    });
    expect(floorCheck.ok).toBe(false);
    if (!floorCheck.ok) expect(floorCheck.code).toBe("SEQUENCE_ROLLBACK");
  });
});
