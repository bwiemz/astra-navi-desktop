import { execFile } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { writeFileDurably } from "./durableFile.ts";
import { dataDir, modelsDir, resolveBundledRoot, voiceEnvPython } from "./paths.ts";
import {
  bytesMatchPin,
  describePin,
  isWellFormedPin,
  PinnedDigestMismatchError,
  type PinnedDigest,
} from "./pinnedDigest.ts";
import { windowsSystemProgram } from "./windowsPrograms.ts";

const execFileAsync = promisify(execFile);

/** Canonical reverse-DNS desktop application ID unified across Wayland, Flatpak, Electron, and XDG autostart. */
export const CANONICAL_APP_ID = "app.astranavi.Desktop" as const;

export type BootstrapTask = "voice" | "voice-onnx" | "ocr" | "launcher" | "browser-bridge" | "all";

export interface BootstrapProgress {
  task: BootstrapTask;
  step: string;
  percent: number;
  detail: string;
  ok: boolean;
}

export interface BootstrapComponentStatus {
  ready: boolean;
  detail: string;
}

export interface BootstrapStatus {
  voice: BootstrapComponentStatus;
  voiceOnnx: BootstrapComponentStatus;
  nativeHands: BootstrapComponentStatus;
  ocr: BootstrapComponentStatus;
  launcher: BootstrapComponentStatus;
  browserBridge: BootstrapComponentStatus;
}

export interface BootstrapDeps {
  platform?: NodeJS.Platform;
  home?: string;
  xdgConfigHome?: string;
  xdgDataHome?: string;
  appData?: string;
  localAppData?: string;
  dataRoot?: string;
  modelsRoot?: string;
  voicePython?: string;
  appRoot?: string;
  dryRun?: boolean;
  runCommand?(
    command: string,
    args: readonly string[],
    timeoutMs?: number,
    extraEnv?: Record<string, string>,
  ): Promise<{ stdout: string; stderr: string }>;
  fetchBytes?(url: string): Promise<Buffer>;
  onProgress?(progress: BootstrapProgress): void;
  /**
   * Where download-address overrides (`ASTRA_NAVI_OCR_*`) and, on Windows, `SystemRoot` (for
   * Windows' own PowerShell) are read from; default `process.env`.
   */
  env?: NodeJS.ProcessEnv;
}

/** The commit of `monkt/paddleocr-onnx` the OCR files are pinned to. */
export const OCR_REPO_REVISION = "7b02d0a30a07ba2b92ad1ff5a8941ae2c633de65";
const OCR_BASE_URL = `https://huggingface.co/monkt/paddleocr-onnx/resolve/${OCR_REPO_REVISION}`;

export interface OcrDownload {
  name: "det.onnx" | "rec.onnx" | "dict.txt";
  url: string;
  /**
   * The digest the download must match, or null when its address was overridden and no
   * SHA-256 was given for it (then nothing is installed).
   */
  pin: PinnedDigest | null;
}

/**
 * The OCR files, each pinned to the digest Hugging Face lists for it at `OCR_REPO_REVISION`:
 * the two ONNX models are LFS files with a published SHA-256; the dictionary is a plain git
 * file, for which Hugging Face publishes only its git blob id (SHA-1), so that is what it is
 * checked against. An address overridden with `ASTRA_NAVI_OCR_<DET|REC|DICT>_URL` (or the old
 * `AI_CHAN_` names) is used only with the file's SHA-256 in `ASTRA_NAVI_OCR_<...>_SHA256`.
 */
export function ocrDownloads(env: NodeJS.ProcessEnv = process.env): OcrDownload[] {
  const one = (
    name: OcrDownload["name"],
    key: "DET" | "REC" | "DICT",
    path: string,
    pin: PinnedDigest,
  ): OcrDownload => {
    const override = env[`ASTRA_NAVI_OCR_${key}_URL`] ?? env[`AI_CHAN_OCR_${key}_URL`];
    if (!override) return { name, url: `${OCR_BASE_URL}/${path}`, pin };
    const sha256 = (env[`ASTRA_NAVI_OCR_${key}_SHA256`] ?? "").trim().toLowerCase();
    return { name, url: override, pin: sha256 ? { sha256 } : null };
  };
  return [
    one("det.onnx", "DET", "detection/v5/det.onnx", {
      sha256: "61824840edf6e74581898930b8091b1b2318f4b2705a2e8a40ad3de7ac480133",
    }),
    one("rec.onnx", "REC", "languages/english/rec.onnx", {
      sha256: "4e16deb22c4da6468bdca539b2cd3c8687825538b67109177c47d359ab994cd7",
    }),
    one("dict.txt", "DICT", "languages/english/dict.txt", {
      gitBlobSha1: "7bf3f5fad8abead63f0c271d871bb3961b984cdd",
    }),
  ];
}

/** The OCR files as configured when this module loaded (see `ocrDownloads`). */
export const DEFAULT_OCR_FILES: readonly OcrDownload[] = ocrDownloads();

async function defaultRun(
  command: string,
  args: readonly string[],
  timeoutMs = 300_000,
  extraEnv?: Record<string, string>,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(command, [...args], {
    timeout: timeoutMs,
    encoding: "utf8",
    windowsHide: true,
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
  });
  return { stdout, stderr };
}

async function defaultFetchBytes(url: string): Promise<Buffer> {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length === 0) throw new Error(`Empty response fetching ${url}`);
  return bytes;
}

function desktopExecEscape(path: string): string {
  return `"${path.replace(/[\\"`$]/g, "\\$&").replaceAll("%", "%%")}"`;
}

function resolveEnv(deps: BootstrapDeps) {
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();
  const xdgConfigHome = deps.xdgConfigHome ?? process.env["XDG_CONFIG_HOME"] ?? join(home, ".config");
  const xdgDataHome = deps.xdgDataHome ?? process.env["XDG_DATA_HOME"] ?? join(home, ".local", "share");
  const appData = deps.appData ?? process.env["APPDATA"] ?? join(home, "AppData", "Roaming");
  const localAppData = deps.localAppData ?? process.env["LOCALAPPDATA"] ?? join(home, "AppData", "Local");
  const dataRoot = deps.dataRoot ?? dataDir();
  const modelsRoot = deps.modelsRoot ?? modelsDir();
  const voicePython =
    deps.voicePython ??
    (deps.dataRoot
      ? join(
          deps.dataRoot,
          "voice-env",
          platform === "win32" ? "Scripts" : "bin",
          platform === "win32" ? "python.exe" : "python",
        )
      : voiceEnvPython(platform));
  const appRoot = deps.appRoot ?? resolveBundledRoot(resolve(import.meta.dirname, "..", ".."));
  return {
    platform,
    home,
    xdgConfigHome,
    xdgDataHome,
    appData,
    localAppData,
    dataRoot,
    modelsRoot,
    voicePython,
    appRoot,
    dryRun: deps.dryRun === true,
    runCommand: deps.runCommand ?? defaultRun,
    fetchBytes: deps.fetchBytes ?? defaultFetchBytes,
    onProgress: deps.onProgress ?? (() => undefined),
    ocrFiles: ocrDownloads(deps.env ?? process.env),
    processEnv: deps.env ?? process.env,
  };
}

export function launcherTargetPath(deps: BootstrapDeps = {}): string {
  const env = resolveEnv(deps);
  if (env.platform === "win32") {
    return join(env.appData, "Microsoft", "Windows", "Start Menu", "Programs", "Astra Navi Desktop.lnk");
  }
  if (env.platform === "darwin") {
    return join(env.home, "Applications", "Astra Navi Desktop.command");
  }
  return join(env.xdgDataHome, "applications", `${CANONICAL_APP_ID}.desktop`);
}

/** Verifies real compiled `darwin-hands` binary existence on disk instead of assuming macOS readiness. */
export function hasNativeDarwinHandsBinary(
  appRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  resourcesPath?: string,
  checkExists: (path: string) => boolean = existsSync,
): boolean {
  const candidates = [
    env["ASTRA_NAVI_DARWIN_HANDS_BIN"],
    join(appRoot, "hands", "darwin-hands-native", "bin", "darwin-hands"),
    join(appRoot, "hands", "darwin-hands-native", ".build", "release", "darwin-hands"),
    join(appRoot, "hands", "darwin-hands-native", ".build", "debug", "darwin-hands"),
    ...(resourcesPath
      ? [
          join(resourcesPath, "hands", "darwin-hands-native", "bin", "darwin-hands"),
          join(resourcesPath, "hands", "darwin-hands-native", ".build", "release", "darwin-hands"),
        ]
      : []),
  ].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
  return candidates.some((candidate) => checkExists(candidate));
}

function hasNativeWinHandsBinary(
  appRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  resourcesPath?: string,
  checkExists: (path: string) => boolean = existsSync,
): boolean {
  const candidates = [
    env["ASTRA_NAVI_WIN_HANDS_BIN"],
    join(appRoot, "hands", "win-hands-native", "win-hands.exe"),
    join(appRoot, "hands", "win-hands-native", "bin", "win-hands.exe"),
    join(
      appRoot,
      "hands",
      "win-hands-native",
      "bin",
      "Release",
      "net9.0",
      "win-x64",
      "publish",
      "win-hands.exe",
    ),
    ...(resourcesPath
      ? [
          join(resourcesPath, "hands", "win-hands-native", "win-hands.exe"),
          join(resourcesPath, "hands", "win-hands-native", "bin", "win-hands.exe"),
        ]
      : []),
  ].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
  return candidates.some((candidate) => checkExists(candidate));
}

/** True when the optional Qwen-TTS Python environment exists and finished installing `qwen-tts`. */
export function isVoiceEnvReady(voicePythonPath: string): boolean {
  if (!existsSync(voicePythonPath)) return false;
  const envDir = dirname(dirname(voicePythonPath));
  if (existsSync(join(envDir, ".astranavi-voice-ready"))) return true;
  if (existsSync(join(envDir, "Lib", "site-packages", "qwen_tts"))) return true;
  const posixLib = join(envDir, "lib");
  if (existsSync(posixLib)) {
    try {
      for (const entry of readdirSync(posixLib)) {
        if (
          entry.startsWith("python3.") &&
          existsSync(join(posixLib, entry, "site-packages", "qwen_tts"))
        ) {
          return true;
        }
      }
    } catch {
      return false;
    }
  }
  return false;
}

export async function checkBootstrapStatus(deps: BootstrapDeps = {}): Promise<BootstrapStatus> {
  const env = resolveEnv(deps);
  const voiceReady = isVoiceEnvReady(env.voicePython);
  const ocrDir = join(env.modelsRoot, "ocr");
  const ocrReady =
    existsSync(join(ocrDir, "det.onnx")) &&
    existsSync(join(ocrDir, "rec.onnx")) &&
    existsSync(join(ocrDir, "dict.txt"));
  const launcherFile = launcherTargetPath(deps);
  const launcherReady =
    existsSync(launcherFile) ||
    (env.platform === "win32" && existsSync(launcherFile.replace(/\.lnk$/i, ".cmd")));

  const installer = (await import("../../browser-bridge/install-host.mjs")) as {
    DEFAULT_CHROMIUM_EXTENSION_ORIGIN: string;
    DEFAULT_GECKO_EXTENSION_ID: string;
    nativeHostTargets(opts?: {
      platform?: NodeJS.Platform;
      home?: string;
      configHome?: string;
      localAppData?: string;
      dataRoot?: string;
    }): { launcherPath: string; manifests: { kind: "chromium" | "firefox"; file: string }[] };
  };
  const targets = installer.nativeHostTargets({
    platform: env.platform,
    home: env.home,
    configHome: env.xdgConfigHome,
    localAppData: env.localAppData,
    dataRoot: join(env.dataRoot, "browser-bridge"),
  });
  const expectedChromiumOrigin = installer.DEFAULT_CHROMIUM_EXTENSION_ORIGIN;
  const expectedGeckoId = installer.DEFAULT_GECKO_EXTENSION_ID;
  const launcherExists = existsSync(targets.launcherPath);
  const existingManifests = targets.manifests.filter((m) => existsSync(m.file));
  let matchedValidManifest = false;
  let staleExtensionIdManifests = 0;
  for (const manifestTarget of existingManifests) {
    try {
      const parsed = JSON.parse(readFileSync(manifestTarget.file, "utf8")) as {
        path?: unknown;
        allowed_origins?: unknown;
        allowed_extensions?: unknown;
      };
      const pathOk =
        typeof parsed.path === "string" &&
        resolve(parsed.path) === resolve(targets.launcherPath);
      if (manifestTarget.kind === "chromium") {
        const origins = Array.isArray(parsed.allowed_origins)
          ? parsed.allowed_origins.filter((v): v is string => typeof v === "string")
          : [];
        if (pathOk && origins.includes(expectedChromiumOrigin)) {
          matchedValidManifest = true;
        } else {
          staleExtensionIdManifests += 1;
        }
      } else {
        const extensions = Array.isArray(parsed.allowed_extensions)
          ? parsed.allowed_extensions.filter((v): v is string => typeof v === "string")
          : [];
        if (pathOk && extensions.includes(expectedGeckoId)) {
          matchedValidManifest = true;
        } else {
          staleExtensionIdManifests += 1;
        }
      }
    } catch {
      staleExtensionIdManifests += 1;
    }
  }
  const bridgeReady = launcherExists && matchedValidManifest && staleExtensionIdManifests === 0;

  const onnxSpeechDir = join(env.modelsRoot, "speech");
  const nativeLinuxBin = join(env.appRoot, "hands", "linux-hands-native", "target", "release", "linux-hands");
  const bundledLinuxBin = join(env.appRoot, "hands", "linux-hands-native", "bin", "linux-hands");
  const resourcesPath = deps.appRoot
    ? undefined
    : (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const handsNativeReady =
    env.platform === "win32"
      ? hasNativeWinHandsBinary(env.appRoot, env.processEnv, resourcesPath)
      : env.platform === "darwin"
        ? hasNativeDarwinHandsBinary(env.appRoot, env.processEnv, resourcesPath)
        : existsSync(bundledLinuxBin) || existsSync(nativeLinuxBin);

  return {
    voice: {
      ready: voiceReady,
      detail: voiceReady ? `Legacy Python voice environment ready (${env.voicePython})` : "Not set up (optional legacy Python voice; embedded ONNX voice is built-in)",
    },
    voiceOnnx: {
      ready: true,
      detail: `Built-in zero-Python Kokoro ONNX voice ready (${onnxSpeechDir})`,
    },
    nativeHands: {
      ready: handsNativeReady,
      detail: handsNativeReady
        ? "Native desktop control helper ready (zero Python runtime required)"
        : "Native hands binary not built yet (falling back cleanly)",
    },
    ocr: {
      ready: ocrReady,
      detail: ocrReady ? `PP-OCRv4 ONNX models ready (${ocrDir})` : "Not downloaded (optional fast ONNX OCR)",
    },
    launcher: {
      ready: launcherReady,
      detail: launcherReady ? `Desktop launcher installed (${launcherFile})` : "Desktop menu shortcut not installed",
    },
    browserBridge: {
      ready: bridgeReady,
      detail: bridgeReady
        ? "Browser native messaging host registered"
        : staleExtensionIdManifests > 0
          ? "Browser DOM bridge host manifest has an outdated extension ID or launcher path — re-run setup to repair"
          : "Browser DOM bridge host not registered",
    },
  };
}

async function setupOnnxVoice(env: ReturnType<typeof resolveEnv>): Promise<string> {
  const speechDir = join(env.modelsRoot, "speech");
  env.onProgress({
    task: "voice-onnx",
    step: "prepare",
    percent: 40,
    detail: `Preparing zero-Python ONNX voice cache in ${speechDir}...`,
    ok: true,
  });
  if (!env.dryRun) {
    await mkdir(speechDir, { recursive: true, mode: 0o700 });
  }
  env.onProgress({
    task: "voice-onnx",
    step: "done",
    percent: 100,
    detail: `Embedded ONNX voice ready (${speechDir}; no Python runtime needed).`,
    ok: true,
  });
  return `Embedded ONNX voice cache ready in ${speechDir} (zero Python)`;
}

async function setupVoice(env: ReturnType<typeof resolveEnv>): Promise<string> {
  const emit = (step: string, percent: number, detail: string, ok = true) =>
    env.onProgress({ task: "voice", step, percent, detail, ok });

  const envDir = join(env.dataRoot, "voice-env");
  emit("probe", 15, "Checking Python / uv toolchain...");

  let hasUv = false;
  try {
    await env.runCommand("uv", ["--version"], 5000);
    hasUv = true;
  } catch {
    // uv not installed; fall back to python venv
  }

  let pyCmd: { cmd: string; preArgs: string[] } | null = null;
  for (const candidate of env.platform === "win32"
    ? [
        { cmd: "py", preArgs: ["-3"] },
        { cmd: "python", preArgs: [] },
      ]
    : [
        { cmd: "python3", preArgs: [] },
        { cmd: "python", preArgs: [] },
      ]) {
    try {
      const probeArgs =
        env.platform === "win32"
          ? [...candidate.preArgs, "-c", "import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)"]
          : [...candidate.preArgs, "--version"];
      await env.runCommand(candidate.cmd, probeArgs, 5000);
      pyCmd = candidate;
      break;
    } catch {
      // try next candidate
    }
  }

  if (!hasUv && !pyCmd) {
    throw new Error(
      "Optional full Qwen-TTS voice requires Python 3.10+ or uv (install Python from python.org or run 'winget install astral-sh.uv'). Built-in ONNX voice already works without Python.",
    );
  }

  const reqFile = join(env.appRoot, "voice-server", "requirements.txt");
  const hasReqs = existsSync(reqFile);
  if (env.dryRun) {
    const pkgDesc = hasReqs ? reqFile : "qwen-tts";
    emit("done", 100, `Dry run: would create ${envDir} and install ${pkgDesc}.`, true);
    return `Dry run: voice environment target ${envDir} (${hasReqs ? "voice-server/requirements.txt" : "qwen-tts"})`;
  }

  await mkdir(env.dataRoot, { recursive: true, mode: 0o700 });
  if (!isVoiceEnvReady(env.voicePython) && existsSync(envDir)) {
    await rm(envDir, { recursive: true, force: true });
  }
  emit("venv", 45, `Creating virtual environment in ${envDir}...`);
  const pipArgs = hasReqs ? ["-r", reqFile] : ["qwen-tts"];
  if (hasUv) {
    await env.runCommand("uv", ["venv", "--clear", envDir, "--python", "3.12"], 120_000);
    emit("install", 75, "Installing pinned voice packages via uv...");
    await env.runCommand("uv", ["pip", "install", "--python", env.voicePython, ...pipArgs], 600_000);
  } else if (pyCmd) {
    await env.runCommand(pyCmd.cmd, [...pyCmd.preArgs, "-m", "venv", "--clear", envDir], 120_000);
    emit("install", 75, "Installing pinned voice packages via pip...");
    await env.runCommand(
      env.voicePython,
      ["-m", "pip", "install", "--upgrade", ...pipArgs],
      600_000,
    );
  }

  await mkdir(envDir, { recursive: true, mode: 0o700 });
  await writeFile(join(envDir, ".astranavi-voice-ready"), "ok\n", {
    encoding: "utf8",
    mode: 0o600,
  });

  emit("done", 100, `Voice environment ready at ${envDir}.`);
  return `Voice environment installed in ${envDir}`;
}

async function setupOcr(env: ReturnType<typeof resolveEnv>): Promise<string> {
  const ocrDir = join(env.modelsRoot, "ocr");
  const files = env.ocrFiles;
  env.onProgress({ task: "ocr", step: "prepare", percent: 10, detail: `Preparing ${ocrDir}...`, ok: true });
  // Every file must have a digest to check before anything is fetched.
  const unpinned = files.filter((file) => !isWellFormedPin(file.pin));
  if (unpinned.length > 0) {
    const names = unpinned.map((file) => file.name).join(", ");
    throw new Error(
      `OCR setup refused: a custom download address was set for ${names} without a SHA-256 to ` +
        "check it against (set ASTRA_NAVI_OCR_<DET|REC|DICT>_SHA256). Nothing was installed.",
    );
  }
  if (env.dryRun) {
    env.onProgress({
      task: "ocr",
      step: "done",
      percent: 100,
      detail: `Dry run: would download ${files.length} ONNX OCR assets into ${ocrDir}.`,
      ok: true,
    });
    return `Dry run: OCR directory ${ocrDir}`;
  }

  // All three are fetched and checked before any is written, so a bad one installs nothing.
  const checked: { name: string; bytes: Buffer }[] = [];
  let idx = 0;
  for (const file of files) {
    idx += 1;
    const pct = Math.round((idx / (files.length + 1)) * 100);
    env.onProgress({ task: "ocr", step: "download", percent: pct, detail: `Fetching ${file.name}...`, ok: true });
    const bytes = await env.fetchBytes(file.url);
    const pin = file.pin as PinnedDigest;
    const check = bytesMatchPin(bytes, pin);
    if (!check.ok) {
      throw new PinnedDigestMismatchError(
        `The OCR download ${file.name}`,
        pin,
        check.actual,
        false,
      );
    }
    env.onProgress({
      task: "ocr",
      step: "verify",
      percent: pct,
      detail: `${file.name} matches its pinned ${describePin(pin)}.`,
      ok: true,
    });
    checked.push({ name: file.name, bytes });
  }
  await mkdir(ocrDir, { recursive: true, mode: 0o700 });
  for (const { name, bytes } of checked) {
    await writeFileDurably(join(ocrDir, name), bytes);
  }
  env.onProgress({ task: "ocr", step: "done", percent: 100, detail: `OCR models installed in ${ocrDir}.`, ok: true });
  return `OCR models installed in ${ocrDir}`;
}

async function setupLauncher(env: ReturnType<typeof resolveEnv>): Promise<string> {
  const target = launcherTargetPath(env);
  env.onProgress({ task: "launcher", step: "write", percent: 40, detail: `Installing shortcut at ${target}...`, ok: true });
  if (env.dryRun) {
    env.onProgress({ task: "launcher", step: "done", percent: 100, detail: `Dry run: would install launcher at ${target}.`, ok: true });
    return `Dry run: launcher ${target}`;
  }

  if (env.platform === "win32") {
    await mkdir(dirname(target), { recursive: true });
    const exeTarget = process.execPath;
    const iconIco = join(env.appRoot, "assets", "icon.ico");
    const iconPng = join(env.appRoot, "assets", "icon.png");
    const iconPath = existsSync(iconIco) ? iconIco : iconPng;
    const ps = [
      "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:ASTRA_LNK_OUT);",
      "$s.TargetPath=$env:ASTRA_LNK_EXE;",
      "$s.WorkingDirectory=$env:ASTRA_LNK_CWD;",
      `$s.Description='Astra Navi Desktop';`,
      `if (Test-Path $env:ASTRA_LNK_ICON) { $s.IconLocation=$env:ASTRA_LNK_ICON };`,
      "$s.Save();",
    ].join(" ");
    // Windows' own PowerShell by full path, never a "powershell.exe" looked up on PATH; when it
    // cannot be named, the .cmd launcher below is written instead, and that is said.
    const viaShortcut = async (): Promise<unknown> =>
      env.runCommand(
        windowsSystemProgram("powershell.exe", env.processEnv),
        ["-NoProfile", "-NonInteractive", "-Command", ps],
        15_000,
        {
          ASTRA_LNK_OUT: target,
          ASTRA_LNK_EXE: exeTarget,
          ASTRA_LNK_CWD: dirname(exeTarget),
          ASTRA_LNK_ICON: iconPath,
        },
      );
    await viaShortcut().catch(async (error: unknown) => {
      env.onProgress({
        task: "launcher",
        step: "write",
        percent: 70,
        detail: `The shortcut could not be made (${(error instanceof Error ? error.message : String(error)).split("\n")[0]}); a .cmd launcher is written instead.`,
        ok: true,
      });
      // Fallback: write a direct Start Menu .cmd launcher when COM shortcut creation is unavailable in CI/sandbox
      const fallbackCmd = target.replace(/\.lnk$/i, ".cmd");
      const isElectronBinary = /electron(?:\.exe)?$/i.test(basename(exeTarget));
      const launchArgs = isElectronBinary ? ` "${env.appRoot}"` : "";
      await writeFile(fallbackCmd, `@echo off\r\nstart "" "${exeTarget}"${launchArgs}\r\n`, "utf8");
    });
  } else if (env.platform === "darwin") {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(
      target,
      `#!/usr/bin/env sh\ncd "${env.appRoot}" && exec "${process.execPath}" .\n`,
      "utf8",
    );
    chmodSync(target, 0o755);
  } else {
    const iconDir = join(env.xdgDataHome, "icons", "hicolor", "256x256", "apps");
    const canonicalIconDest = join(iconDir, `${CANONICAL_APP_ID}.png`);
    const legacyIconDest = join(iconDir, "astra-navi-desktop.png");
    const iconSrc = join(env.appRoot, "assets", "icon.png");
    await mkdir(dirname(target), { recursive: true });
    await mkdir(iconDir, { recursive: true });
    if (existsSync(iconSrc)) {
      await copyFile(iconSrc, canonicalIconDest);
      await copyFile(iconSrc, legacyIconDest);
    }
    const appImagePath = env.processEnv["APPIMAGE"]?.trim();
    const devScript = join(env.appRoot, "scripts", "launch.sh");
    const isDevNodeRuntime = /^(?:node|electron)$/i.test(basename(process.execPath));
    const execTarget =
      appImagePath && appImagePath.startsWith("/")
        ? appImagePath
        : !existsSync(devScript) && !isDevNodeRuntime
          ? process.execPath
          : devScript;
    const entry = [
      "[Desktop Entry]",
      "Type=Application",
      "Name=Astra Navi Desktop",
      "GenericName=Local AI Navigator",
      "Comment=Local-first AI desktop companion with 3D MMD avatar.",
      `Exec=${desktopExecEscape(execTarget)}`,
      "Icon=astra-navi-desktop",
      "Terminal=false",
      "Categories=Utility;",
      `StartupWMClass=${CANONICAL_APP_ID}`,
      "StartupNotify=false",
      "",
    ].join("\n");
    await writeFile(target, entry, { encoding: "utf8", mode: 0o644 });
  }

  env.onProgress({ task: "launcher", step: "done", percent: 100, detail: `Launcher ready at ${target}.`, ok: true });
  return `Launcher installed at ${target}`;
}

async function setupBrowserBridge(env: ReturnType<typeof resolveEnv>): Promise<string> {
  env.onProgress({ task: "browser-bridge", step: "register", percent: 50, detail: "Registering browser native messaging host...", ok: true });
  const installer = (await import("../../browser-bridge/install-host.mjs")) as {
    installNativeHost(opts?: {
      platform?: NodeJS.Platform;
      home?: string;
      configHome?: string;
      localAppData?: string;
      dataRoot?: string;
      hostScript?: string;
      electronRunAsNode?: boolean;
      dryRun?: boolean;
    }): Promise<{ files: string[]; launcherPath: string }>;
  };
  const result = await installer.installNativeHost({
    platform: env.platform,
    home: env.home,
    configHome: env.xdgConfigHome,
    localAppData: env.localAppData,
    dataRoot: join(env.dataRoot, "browser-bridge"),
    hostScript: join(env.appRoot, "browser-bridge", "native-host.mjs"),
    electronRunAsNode: Boolean(process.versions["electron"]),
    dryRun: env.dryRun,
  });
  env.onProgress({
    task: "browser-bridge",
    step: "done",
    percent: 100,
    detail: `Registered ${result.files.length} browser host manifest(s).`,
    ok: true,
  });
  return `Registered browser native host (${result.files.length} target manifests)`;
}

export async function runBootstrapTask(
  task: BootstrapTask,
  deps: BootstrapDeps = {},
): Promise<{ ok: boolean; summary: string[] }> {
  const env = resolveEnv(deps);
  const summary: string[] = [];
  if (task === "voice") summary.push(await setupVoice(env));
  if (task === "voice-onnx" || task === "all") summary.push(await setupOnnxVoice(env));
  if (task === "ocr" || task === "all") summary.push(await setupOcr(env));
  if (task === "launcher" || task === "all") summary.push(await setupLauncher(env));
  if (task === "browser-bridge" || task === "all") summary.push(await setupBrowserBridge(env));
  return { ok: true, summary };
}
