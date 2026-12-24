import { execFile } from "node:child_process";
import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { nvidiaSmiProgram } from "./windowsPrograms.ts";

/**
 * Knowing when a game has the graphics card.
 *
 * Her language model sits in the same graphics memory a game wants. While she is being
 * talked to that is the price of having her; once she has answered, it is memory held
 * for nothing. So when a game is running she gives it back soon after each reply
 * instead of keeping it for the usual while. This file only answers "is a game on the
 * card?"; `LocalEngine` decides what to do about it.
 */

const run = promisify(execFile);

/** Marks of a game among the programs holding the card across platforms. */
const CROSS_PLATFORM_GAME_MARKS: readonly RegExp[] = [
  // Anything from a Steam library, on either kind of path.
  /steamapps[\\/]+common[\\/]/i,
  /(?:^|[\\/])gamescope(?:-wl)?$/i,
  // How Unreal and Unity name what they ship.
  /-(?:Win64|Linux)-Shipping(?:\.exe)?$/i,
  /\.x86_64$/i,
];

/** On Linux/macOS, an `.exe` holding the GPU means a Windows game running under Proton or Wine. */
const LINUX_EXE_GAME_MARK = /\.exe$/i;

/** Built-in Windows shell/compositor/app processes that hold the GPU and are never games. */
const WINDOWS_SYSTEM_NON_GAMES = new Set([
  "shellhost.exe",
  "shellexperiencehost.exe",
  "startmenuexperiencehost.exe",
  "searchhost.exe",
  "searchapp.exe",
  "textinputhost.exe",
  "lockapp.exe",
  "dwm.exe",
  "explorer.exe",
  "applicationframehost.exe",
  "systemsettings.exe",
  "widgets.exe",
  "widgetservice.exe",
  "screenclippinghost.exe",
  "sihost.exe",
  "csrss.exe",
  "winlogon.exe",
  "runtimebroker.exe",
  "ctfmon.exe",
  "taskhostw.exe",
  "dllhost.exe",
  "conhost.exe",
  "windowsterminal.exe",
  "openconsole.exe",
  "nvcontainer.exe",
  "nvdisplay.container.exe",
  "electron.exe",
  "astra navi desktop.exe",
]);

function lastPart(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** A program holding memory on the graphics card. */
export interface Holder {
  /** Its process id, when the card gave one. */
  pid: number | null;
  /** Its path or name, as the card reports it. */
  name: string;
}

/** The name of a game among the programs holding the card, or null when none looks like one. */
export function gameAmongHolders(
  holders: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string | null {
  const marks =
    platform === "win32"
      ? CROSS_PLATFORM_GAME_MARKS
      : [...CROSS_PLATFORM_GAME_MARKS, LINUX_EXE_GAME_MARK];
  for (const holder of holders) {
    const name = holder.trim();
    if (name === "") continue;
    const file = lastPart(name);
    if (WINDOWS_SYSTEM_NON_GAMES.has(file.toLowerCase())) continue;
    if (marks.some((mark) => mark.test(name))) return file;
  }
  return null;
}

/** The programs holding memory on the graphics card. Null when the card did not say. */
export async function cardHolders(
  command: string | null = nvidiaSmiProgram(),
): Promise<Holder[] | null> {
  // No nvidia-smi that can be named by its full path (see `nvidiaSmiProgram`): the card is
  // not asked.
  if (command === null) return null;
  try {
    const { stdout } = await run(
      command,
      ["--query-compute-apps=pid,process_name", "--format=csv,noheader"],
      { timeout: 5000, windowsHide: true },
    );
    return stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((line) => {
        const comma = line.indexOf(",");
        const pid = Number(line.slice(0, comma).trim());
        return {
          pid: comma > 0 && Number.isInteger(pid) && pid > 0 ? pid : null,
          name: line.slice(comma + 1).trim(),
        };
      });
  } catch {
    return null;
  }
}

/**
 * What a game launcher sets for the games it starts and for nothing else. The card
 * names a native game only by what it was started as ("./Civ7_linux_Vulkan"), which
 * says nothing; these do. The launcher's own window holds the card too and has none.
 */
const LAUNCHED_AS_GAME = /^(?:SteamAppId|SteamGameId|LUTRIS_GAME_UUID|HEROIC_APP_NAME)=./;
const STEAM_GAME_FOLDER = /steamapps[\\/]+common[\\/]+([^\\/]+)/i;

/** How a running program is looked into. Replaced in tests. */
export interface ProcessLook {
  /** The full path of the program file, or null when it cannot be read. */
  exe(pid: number): Promise<string | null>;
  /** The names and values the program was started with, or null when they cannot be read. */
  environment(pid: number): Promise<string[] | null>;
  /**
   * Whether the program belongs to the account she runs as: false for another account's,
   * null when that cannot be told (it ended meanwhile). A program of the user's own whose
   * file cannot be read (one started with special rights, as some game launchers are)
   * is still theirs.
   */
  mine(pid: number): Promise<boolean | null>;
}

const PROC: ProcessLook = {
  mine: (pid) =>
    stat(`/proc/${pid}`).then(
      (info) => info.uid === process.getuid?.(),
      () => null,
    ),
  exe: (pid) => readlink(`/proc/${pid}/exe`).catch(() => null),
  environment: (pid) =>
    readFile(`/proc/${pid}/environ`, "utf8").then(
      (text) => text.split("\0"),
      () => null, // another user's program, or it ended meanwhile
    ),
};

/** Folders in a Steam library that games run in, and are not games. */
const NOT_THE_GAME = /^(?:Proton|SteamLinuxRuntime|Steamworks|Steam Linux Runtime)/i;

/** The game's own folder in a Steam library, from a path that lies inside one. */
function steamGame(path: string | null): string | null {
  const folder = path ? STEAM_GAME_FOLDER.exec(path)?.[1] : undefined;
  return folder && !NOT_THE_GAME.test(folder) ? folder : null;
}

/** The game this program on the card is, or null when it is not one. */
async function gameBehind(
  holder: Holder,
  look: ProcessLook,
  platform: NodeJS.Platform,
): Promise<string | null> {
  if (WINDOWS_SYSTEM_NON_GAMES.has(lastPart(holder.name.trim()).toLowerCase())) return null;
  const byName = gameAmongHolders([holder.name], platform);
  if (holder.pid === null) return byName;
  // Another account's program is not this user's game, and what it calls itself is
  // not to be trusted: anyone can name a program "x.exe".
  if ((await look.mine(holder.pid)) === false) return null;
  const exe = await look.exe(holder.pid);
  if (exe && WINDOWS_SYSTEM_NON_GAMES.has(lastPart(exe.trim()).toLowerCase())) return null;
  // A Windows game is named by the card with its own path; the program file behind it
  // is the layer it runs in ("Proton"), which is not its name.
  const folder = steamGame(holder.name) ?? steamGame(exe);
  if (folder) return folder;
  if (byName !== null) return byName;
  if (exe && gameAmongHolders([exe], platform) !== null) return lastPart(exe);
  const started = await look.environment(holder.pid);
  if (started?.some((entry) => LAUNCHED_AS_GAME.test(entry))) {
    return lastPart(exe ?? holder.name);
  }
  return null;
}

/**
 * The name of the game that has the card right now, or null. Null also when the card
 * cannot be asked (no NVIDIA card, no nvidia-smi): then she simply behaves as she always
 * did, which is the safe way for this to fail.
 */
export async function gameOnCard(
  holders: () => Promise<Holder[] | null> = cardHolders,
  look: ProcessLook = PROC,
  platform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  for (const holder of (await holders()) ?? []) {
    // Herself, started from a game launcher's shell, is not a game.
    if (holder.pid === process.pid || holder.pid === process.ppid) continue;
    const game = await gameBehind(holder, look, platform);
    if (game !== null) return game;
  }
  return null;
}

export type GpuVendor = "nvidia" | "amd" | "intel" | "apple" | "unknown";

/** Dedicated VRAM & utilization telemetry read from Linux DRM sysfs (`/sys/class/drm/cardN/device/`). */
export interface LinuxDrmVramCard {
  card: string;
  vendor: GpuVendor;
  vendorId: string | null;
  deviceId: string | null;
  driver: string | null;
  gpuName: string;
  totalVramBytes: number;
  usedVramBytes: number;
  freeVramBytes: number;
  busyPercent: number | null;
  pcieBandwidthGbps?: number;
}

/** Unified Linux GPU VRAM snapshot sourced from either `nvidia-smi` (NVML) or DRM sysfs (AMD/Intel). */
export interface GpuVramSnapshot {
  gpuName: string | null;
  totalVramBytes: number;
  freeVramBytes: number;
  usedVramBytes: number;
  utilizationPercent: number | null;
  vendor: GpuVendor;
  source: "nvml" | "sysfs";
  pcieBandwidthGbps?: number;
}

/** Maps a Linux sysfs PCI vendor hex string (`0x1002`, `0x8086`, `0x10de`) to a normalized vendor tag. */
export function mapLinuxPciVendor(rawVendor: string | null | undefined): GpuVendor {
  const norm = (rawVendor ?? "").trim().toLowerCase();
  if (norm === "0x1002") return "amd";
  if (norm === "0x8086") return "intel";
  if (norm === "0x10de") return "nvidia";
  return "unknown";
}

async function readTrimmedFile(path: string): Promise<string | null> {
  try {
    const raw = (await readFile(path, "utf8")).trim();
    return raw.length > 0 ? raw : null;
  } catch {
    return null;
  }
}

async function readNonNegativeIntFile(path: string): Promise<number | null> {
  const raw = await readTrimmedFile(path);
  if (raw === null) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.trunc(parsed) : null;
}

function parseDriverFromUevent(uevent: string | null): string | null {
  if (!uevent) return null;
  const match = /^DRIVER=(.+)$/m.exec(uevent);
  return match?.[1]?.trim() || null;
}

function parseSysfsPcieBandwidthGbps(
  maxLinkSpeed: string | null,
  maxLinkWidth: string | null,
): number | undefined {
  if (!maxLinkSpeed || !maxLinkWidth) return undefined;
  const gtMatch = /([\d.]+)\s*GT\/s/i.exec(maxLinkSpeed);
  const gtPerSec = gtMatch?.[1] ? Number(gtMatch[1]) : Number.NaN;
  const width = Number(maxLinkWidth.trim());
  if (!Number.isFinite(gtPerSec) || !Number.isFinite(width) || gtPerSec <= 0 || width <= 0) {
    return undefined;
  }
  // Effective one-way GB/s per lane accounting for 128b/130b (PCIe 3+) or 8b/10b (PCIe 1/2) encoding.
  const perLaneGbps =
    gtPerSec >= 32
      ? 3.938
      : gtPerSec >= 16
        ? 1.969
        : gtPerSec >= 8
          ? 0.985
          : gtPerSec >= 5
            ? 0.5
            : 0.25;
  return Number((perLaneGbps * width).toFixed(1));
}

function formatLinuxDrmGpuName(
  vendor: GpuVendor,
  driver: string | null,
  deviceId: string | null,
  productName: string | null,
): string {
  if (productName) return productName;
  const prefix =
    vendor === "amd"
      ? "AMD Radeon"
      : vendor === "intel"
        ? "Intel Arc"
        : vendor === "nvidia"
          ? "NVIDIA GPU"
          : "Linux DRM GPU";
  const detail = [driver, deviceId].filter(Boolean).join(" ");
  return detail ? `${prefix} (${detail})` : prefix;
}

/**
 * Enumerates Linux DRM cards exposing dedicated VRAM via sysfs
 * (`/sys/class/drm/card*\/device/mem_info_vram_total` and `mem_info_vram_used`, with
 * fallback to `lmem_total_bytes` / `lmem_used_bytes` for Intel discrete GPUs).
 * Sorted descending by total dedicated VRAM so discrete GPUs precede integrated GPUs.
 */
export async function listLinuxDrmVramCards(
  drmRoot = "/sys/class/drm",
): Promise<LinuxDrmVramCard[]> {
  let entries: string[];
  try {
    entries = await readdir(drmRoot);
  } catch {
    return [];
  }

  const cardNames = entries
    .filter((entry) => /^card\d+$/.test(entry))
    .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));

  const cards: LinuxDrmVramCard[] = [];
  for (const card of cardNames) {
    const devDir = join(drmRoot, card, "device");
    const totalPrimary = await readNonNegativeIntFile(join(devDir, "mem_info_vram_total"));
    const totalBytes =
      totalPrimary !== null
        ? totalPrimary
        : await readNonNegativeIntFile(join(devDir, "lmem_total_bytes"));
    if (totalBytes === null || totalBytes <= 0) continue;

    const usedPrimary = await readNonNegativeIntFile(join(devDir, "mem_info_vram_used"));
    const usedRaw =
      usedPrimary !== null
        ? usedPrimary
        : await readNonNegativeIntFile(join(devDir, "lmem_used_bytes"));
    const usedVramBytes =
      usedRaw !== null ? Math.max(0, Math.min(totalBytes, usedRaw)) : 0;
    const freeVramBytes = Math.max(0, totalBytes - usedVramBytes);

    const [vendorId, deviceId, uevent, productName, busyRaw, maxSpeed, maxWidth] =
      await Promise.all([
        readTrimmedFile(join(devDir, "vendor")),
        readTrimmedFile(join(devDir, "device")),
        readTrimmedFile(join(devDir, "uevent")),
        readTrimmedFile(join(devDir, "product_name")),
        readNonNegativeIntFile(join(devDir, "gpu_busy_percent")),
        readTrimmedFile(join(devDir, "max_link_speed")),
        readTrimmedFile(join(devDir, "max_link_width")),
      ]);

    const vendor = mapLinuxPciVendor(vendorId);
    const driver = parseDriverFromUevent(uevent);
    const busyPercent = busyRaw !== null ? Math.max(0, Math.min(100, busyRaw)) : null;
    const pcieBandwidthGbps = parseSysfsPcieBandwidthGbps(maxSpeed, maxWidth);

    cards.push({
      card,
      vendor,
      vendorId,
      deviceId,
      driver,
      gpuName: formatLinuxDrmGpuName(vendor, driver, deviceId, productName),
      totalVramBytes: totalBytes,
      usedVramBytes,
      freeVramBytes,
      busyPercent,
      ...(pcieBandwidthGbps !== undefined ? { pcieBandwidthGbps } : {}),
    });
  }

  cards.sort((a, b) => b.totalVramBytes - a.totalVramBytes);
  return cards;
}

/** Reads dedicated VRAM for the primary (largest-VRAM) AMD/Intel GPU via Linux DRM sysfs. */
export async function readLinuxDrmVram(options?: {
  drmRoot?: string;
}): Promise<LinuxDrmVramCard | null> {
  const cards = await listLinuxDrmVramCards(options?.drmRoot);
  return cards[0] ?? null;
}

/** Parses `nvidia-smi --query-gpu=name,memory.total,memory.used,memory.free,utilization.gpu` CSV output. */
export function parseNvidiaSmiVramOutput(stdout: string): GpuVramSnapshot | null {
  let best: GpuVramSnapshot | null = null;
  const MIB = 1024 * 1024;
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(",").map((part) => part.trim());
    if (parts.length < 3) continue;
    const hasExplicitUsed = parts.length >= 5;
    const totalMb = Number(parts[1]);
    const explicitUsedMb = hasExplicitUsed ? Number(parts[2]) : Number.NaN;
    const freeMb = Number(hasExplicitUsed ? parts[3] : parts[2]);
    if (!Number.isFinite(totalMb) || totalMb <= 0) continue;
    const totalVramBytes = Math.round(totalMb * MIB);
    const freeVramBytes = Math.max(
      0,
      Math.min(totalVramBytes, Math.round((Number.isFinite(freeMb) ? freeMb : 0) * MIB)),
    );
    const usedVramBytes =
      Number.isFinite(explicitUsedMb) && explicitUsedMb >= 0
        ? Math.max(0, Math.min(totalVramBytes, Math.round(explicitUsedMb * MIB)))
        : Math.max(0, totalVramBytes - freeVramBytes);
    const util = hasExplicitUsed
      ? Number(parts[4])
      : parts.length >= 4
        ? Number(parts[3])
        : Number.NaN;
    if (!best || totalVramBytes > best.totalVramBytes) {
      best = {
        gpuName: parts[0] || null,
        totalVramBytes,
        freeVramBytes,
        usedVramBytes,
        utilizationPercent: Number.isFinite(util) && util >= 0 ? util : null,
        vendor: "nvidia",
        source: "nvml",
      };
    }
  }
  return best;
}

const NVIDIA_SMI_VRAM_ARGS = [
  "--query-gpu=name,memory.total,memory.used,memory.free,utilization.gpu",
  "--format=csv,noheader,nounits",
] as const;

async function queryNvidiaSmiVram(
  command: string | null = nvidiaSmiProgram(),
  runNvidiaSmi?: (args: readonly string[]) => Promise<string | null>,
): Promise<GpuVramSnapshot | null> {
  if (runNvidiaSmi) {
    try {
      const stdout = await runNvidiaSmi(NVIDIA_SMI_VRAM_ARGS);
      return stdout === null ? null : parseNvidiaSmiVramOutput(stdout);
    } catch {
      return null;
    }
  }
  if (command === null) return null;
  try {
    const { stdout } = await run(command, [...NVIDIA_SMI_VRAM_ARGS], {
      timeout: 4000,
      windowsHide: true,
    });
    return parseNvidiaSmiVramOutput(stdout);
  } catch {
    return null;
  }
}

/**
 * Reads dedicated GPU VRAM on Linux across NVIDIA (`nvidia-smi`) and AMD/Intel
 * (`/sys/class/drm/card*\/device/mem_info_vram_total` + `mem_info_vram_used`).
 */
export async function readLinuxGpuVram(options?: {
  nvidiaSmiCommand?: string;
  runNvidiaSmi?: (args: readonly string[]) => Promise<string | null>;
  drmRoot?: string;
}): Promise<GpuVramSnapshot | null> {
  const [nv, drm] = await Promise.all([
    queryNvidiaSmiVram(options?.nvidiaSmiCommand ?? nvidiaSmiProgram(), options?.runNvidiaSmi),
    readLinuxDrmVram({ drmRoot: options?.drmRoot }),
  ]);
  if (nv && drm) {
    if (drm.totalVramBytes > nv.totalVramBytes) {
      return {
        gpuName: drm.gpuName,
        totalVramBytes: drm.totalVramBytes,
        freeVramBytes: drm.freeVramBytes,
        usedVramBytes: drm.usedVramBytes,
        utilizationPercent: drm.busyPercent,
        vendor: drm.vendor,
        source: "sysfs",
        ...(drm.pcieBandwidthGbps !== undefined
          ? { pcieBandwidthGbps: drm.pcieBandwidthGbps }
          : {}),
      };
    }
    return nv;
  }
  if (nv) return nv;
  if (drm) {
    return {
      gpuName: drm.gpuName,
      totalVramBytes: drm.totalVramBytes,
      freeVramBytes: drm.freeVramBytes,
      usedVramBytes: drm.usedVramBytes,
      utilizationPercent: drm.busyPercent,
      vendor: drm.vendor,
      source: "sysfs",
      ...(drm.pcieBandwidthGbps !== undefined
        ? { pcieBandwidthGbps: drm.pcieBandwidthGbps }
        : {}),
    };
  }
  return null;
}

/**
 * Current graphics card compute utilisation (0-100), or null when the card will not say.
 * Checks `nvidia-smi` first and falls back to Linux DRM sysfs (`gpu_busy_percent`) for AMD/Intel.
 * Used to wait for an idle GPU window before running heavy background steps.
 */
export async function gpuUtilization(
  command: string | null = nvidiaSmiProgram(),
  options?: { drmRoot?: string },
): Promise<number | null> {
  try {
    if (command === null) throw new Error("No nvidia-smi to ask.");
    const { stdout } = await run(
      command,
      ["--query-gpu=utilization.gpu", "--format=csv,noheader,nounits"],
      { timeout: 5000, windowsHide: true },
    );
    const numbers = stdout
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((value) => Number.isFinite(value) && value >= 0);
    if (numbers.length > 0) return Math.max(...numbers);
  } catch {
    // Fall through to Linux DRM sysfs for AMD/Intel GPUs.
  }
  const drm = await readLinuxDrmVram({ drmRoot: options?.drmRoot });
  return drm?.busyPercent ?? null;
}
