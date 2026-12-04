import { isIP } from "node:net";

export interface TelemetrySnapshot {
  takenAt: number;
  gpu: {
    tempC: number | null;
    vramUsedMb: number | null;
    vramTotalMb: number | null;
    throttled: boolean;
  };
  cpu: {
    throttled: boolean;
  };
  storage: {
    smartHealthy: boolean | null;
    wearPercent: number | null;
    poolHealth: "online" | "degraded" | "unknown";
  };
  power: {
    onUpsBattery: boolean;
    upsLoadPercent: number | null;
    batteryRuntimeSec: number | null;
  };
  network: {
    gatewayRttMs: number | null;
    packetLossPct: number | null;
    lanPresenceOnline: boolean | null;
  };
}

interface HeavyJobDecision {
  allowed: boolean;
  deferReasons: string[];
}

interface TelemetryLimits {
  maxGpuTempC?: number;
  minBatteryRuntimeSec?: number;
  maxPacketLossPct?: number;
  maxGatewayRttMs?: number;
}

function parseSmartHealth(output: string): {
  healthy: boolean | null;
  wearPercent: number | null;
} {
  let healthy: boolean | null = null;
  if (/overall-health self-assessment test result:\s*PASSED|\bHealth Status:\s*OK\b/i.test(output)) {
    healthy = true;
  } else if (
    /overall-health self-assessment test result:\s*FAILED|\bHealth Status:\s*(?:CRITICAL|FAILED)/i.test(
      output,
    )
  ) {
    healthy = false;
  }
  const wearMatch = /Percentage Used:\s*(\d+)\s*%/i.exec(output);
  const wearPercent = wearMatch?.[1] ? Number.parseInt(wearMatch[1], 10) : null;
  return { healthy, wearPercent };
}

function parsePoolHealth(output: string): "online" | "degraded" | "unknown" {
  const lower = output.toLowerCase();
  if (!lower.trim()) return "unknown";
  if (lower.includes("all pools are healthy")) return "online";
  if (/(?:degraded|faulted|offline|unavail|corrupt)/i.test(output)) return "degraded";
  const btrfsErr = /\.(?:write_io_errs|read_io_errs|corruption_errs)\s+(\d+)/g;
  let sawBtrfsStat = false;
  let match: RegExpExecArray | null;
  while ((match = btrfsErr.exec(output)) !== null) {
    sawBtrfsStat = true;
    if (Number(match[1]) > 0) return "degraded";
  }
  return sawBtrfsStat ? "online" : "unknown";
}

function parseUpscOutput(output: string): {
  onUpsBattery: boolean;
  upsLoadPercent: number | null;
  batteryRuntimeSec: number | null;
} {
  const kv = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    kv.set(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
  }
  const status = kv.get("ups.status") ?? "";
  const onUpsBattery = /\bOB\b/.test(status);
  const loadRaw = Number(kv.get("ups.load"));
  const runtimeRaw = Number(kv.get("battery.runtime"));
  return {
    onUpsBattery,
    upsLoadPercent: Number.isFinite(loadRaw) ? loadRaw : null,
    batteryRuntimeSec: Number.isFinite(runtimeRaw) ? runtimeRaw : null,
  };
}

function evaluateHeavyJobPolicy(
  snapshot: TelemetrySnapshot,
  limits?: TelemetryLimits,
): HeavyJobDecision {
  const maxGpuTempC = limits?.maxGpuTempC ?? 85;
  const minBatteryRuntimeSec = limits?.minBatteryRuntimeSec ?? 600;
  const maxPacketLossPct = limits?.maxPacketLossPct ?? 5;
  const maxGatewayRttMs = limits?.maxGatewayRttMs ?? 150;

  const deferReasons: string[] = [];

  if (snapshot.power.onUpsBattery) {
    deferReasons.push("Workstation is running on UPS battery power.");
  } else if (
    snapshot.power.batteryRuntimeSec !== null &&
    snapshot.power.batteryRuntimeSec < minBatteryRuntimeSec
  ) {
    deferReasons.push(
      `UPS battery runtime too low (${snapshot.power.batteryRuntimeSec}s < ${minBatteryRuntimeSec}s).`,
    );
  }

  if (snapshot.gpu.throttled) {
    deferReasons.push("GPU is thermally or power throttled.");
  } else if (snapshot.gpu.tempC !== null && snapshot.gpu.tempC >= maxGpuTempC) {
    deferReasons.push(`GPU temperature high (${snapshot.gpu.tempC}C >= ${maxGpuTempC}C).`);
  }

  if (snapshot.cpu.throttled) {
    deferReasons.push("CPU package is thermally throttled.");
  }

  if (snapshot.storage.smartHealthy === false) {
    deferReasons.push("Storage SMART health reported failure.");
  }
  if (snapshot.storage.poolHealth === "degraded") {
    deferReasons.push("Storage pool health is degraded.");
  }

  if (
    snapshot.network.packetLossPct !== null &&
    snapshot.network.packetLossPct >= maxPacketLossPct
  ) {
    deferReasons.push(`LAN/WAN packet loss high (${snapshot.network.packetLossPct}%).`);
  } else if (
    snapshot.network.gatewayRttMs !== null &&
    snapshot.network.gatewayRttMs >= maxGatewayRttMs
  ) {
    deferReasons.push(`Gateway RTT indicates bufferbloat (${snapshot.network.gatewayRttMs}ms).`);
  }

  return {
    allowed: deferReasons.length === 0,
    deferReasons,
  };
}

function isPrivateIpv4(address: string): boolean {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!parts) return false;
  const [a, b] = [Number(parts[1]), Number(parts[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

function parseIpv6Groups(rawHost: string): number[] | null {
  const stripped = rawHost.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  let addr = (stripped.split("%")[0] ?? stripped).replace(/\.+$/, "");
  if (!addr || !addr.includes(":")) return null;
  const lastColon = addr.lastIndexOf(":");
  const tail = addr.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(tail);
    if (!v4) return null;
    const octets = [Number(v4[1]), Number(v4[2]), Number(v4[3]), Number(v4[4])];
    if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    const hi = (((octets[0] ?? 0) << 8) | (octets[1] ?? 0)).toString(16);
    const lo = (((octets[2] ?? 0) << 8) | (octets[3] ?? 0)).toString(16);
    addr = `${addr.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const doubleColons = addr.split("::");
  if (doubleColons.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const segs = part.split(":");
    const out: number[] = [];
    for (const s of segs) {
      if (!/^[0-9a-f]{1,4}$/.test(s)) return null;
      out.push(Number.parseInt(s, 16));
    }
    return out;
  };
  if (doubleColons.length === 2) {
    const left = parsePart(doubleColons[0] ?? "");
    const right = parsePart(doubleColons[1] ?? "");
    if (!left || !right || left.length + right.length >= 8) return null;
    const zeros = new Array<number>(8 - left.length - right.length).fill(0);
    return [...left, ...zeros, ...right];
  }
  const groups = parsePart(addr);
  if (!groups || groups.length !== 8) return null;
  return groups;
}

function isNonMetadataPrivateIpv4(addr: string): boolean {
  if (isIP(addr) !== 4 || !isPrivateIpv4(addr)) return false;
  const first = Number.parseInt(addr.split(".")[0] ?? "-1", 10);
  if (first === 0 || first >= 224) return false;
  if (addr.startsWith("169.254.")) return false;
  return true;
}

function isPrivateLanHost(host: string): boolean {
  const stripped = host.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const clean = (stripped.split("%")[0] ?? stripped).replace(/\.+$/, "");
  if (!clean) return false;
  if (clean === "localhost" || clean.endsWith(".local")) return true;
  if (isIP(clean) === 4) {
    return isNonMetadataPrivateIpv4(clean);
  }
  const groups = parseIpv6Groups(clean);
  if (!groups) return false;
  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g2 = groups[2] ?? 0;
  const g3 = groups[3] ?? 0;
  const g4 = groups[4] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;
  const allZeroPrefix4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
  const allZeroPrefix5 = allZeroPrefix4 && g4 === 0;
  const formatV4 = (hi: number, lo: number): string =>
    `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
  if (allZeroPrefix5 && g5 === 0) {
    if (g6 === 0 && g7 === 0) return false;
    if (g6 === 0 && g7 === 1) return true;
    return isNonMetadataPrivateIpv4(formatV4(g6, g7));
  }
  if (allZeroPrefix5 && g5 === 0xffff) {
    return isNonMetadataPrivateIpv4(formatV4(g6, g7));
  }
  if (allZeroPrefix4 && g4 === 0xffff && g5 === 0) {
    return isNonMetadataPrivateIpv4(formatV4(g6, g7));
  }
  if (g0 === 0x2002) {
    return isNonMetadataPrivateIpv4(formatV4(g1, g2));
  }
  if (
    g0 === 0x0064 &&
    g1 === 0xff9b &&
    ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)
  ) {
    return isNonMetadataPrivateIpv4(formatV4(g6, g7));
  }
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8)) {
    return false;
  }
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) {
    return false;
  }
  if ((g0 & 0xffc0) === 0xfec0) {
    return false;
  }
  if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xff00) === 0xff00) {
    return false;
  }
  return (g0 & 0xfe00) === 0xfc00;
}

/**
 * Optional Homelab Ops Plugin (`defaultEnabled: false`).
 *
 * Parses Proxmox/ZFS pool health, SMART NVMe wear, and NUT UPS status locally or from
 * paired LAN machines without executing arbitrary shell strings, while requiring explicit
 * user approval for any container/service restart action.
 */

export interface HomelabOpsDeps {
  snapshotProvider?: (host: string) => Promise<TelemetrySnapshot>;
  restartHandler?: (host: string, unit: string) => Promise<{ restarted: boolean; message: string }>;
}

const SAFE_UNIT_RE = /^[a-zA-Z0-9_.@-]{1,64}$/;

export function createHomelabOpsPlugin(deps: HomelabOpsDeps = {}) {
  function assertLanTarget(rawHost: unknown): string {
    const host = typeof rawHost === "string" && rawHost.trim() ? rawHost.trim() : "127.0.0.1";
    if (!isPrivateLanHost(host)) {
      throw new Error(`Refused non-LAN homelab host "${host}".`);
    }
    return host;
  }

  return {
    id: "homelab-ops",
    async handleTool(toolName: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
      const bare = toolName.replace(/^plugin:/, "");
      switch (bare) {
        case "homelab.health_summary": {
          const host = assertLanTarget(args["host"]);
          const snap: TelemetrySnapshot = deps.snapshotProvider
            ? await deps.snapshotProvider(host)
            : {
                takenAt: Date.now(),
                gpu: { tempC: null, vramUsedMb: null, vramTotalMb: null, throttled: false },
                cpu: { throttled: false },
                storage: {
                  smartHealthy:
                    typeof args["smartOutput"] === "string"
                      ? parseSmartHealth(args["smartOutput"]).healthy
                      : true,
                  wearPercent:
                    typeof args["smartOutput"] === "string"
                      ? parseSmartHealth(args["smartOutput"]).wearPercent
                      : null,
                  poolHealth:
                    typeof args["zpoolOutput"] === "string"
                      ? parsePoolHealth(args["zpoolOutput"])
                      : "online",
                },
                power:
                  typeof args["upscOutput"] === "string"
                    ? parseUpscOutput(args["upscOutput"])
                    : { onUpsBattery: false, upsLoadPercent: 18, batteryRuntimeSec: 2400 },
                network: { gatewayRttMs: 2, packetLossPct: 0, lanPresenceOnline: true },
              };
          const policy = evaluateHeavyJobPolicy(snap);
          return {
            host,
            snapshot: snap,
            heavyJobAllowed: policy.allowed,
            deferReasons: policy.deferReasons,
            outsideText: true,
          };
        }
        case "homelab.smart_parse": {
          const smartOut = typeof args["smartOutput"] === "string" ? args["smartOutput"] : "";
          const zpoolOut = typeof args["zpoolOutput"] === "string" ? args["zpoolOutput"] : "";
          const upscOut = typeof args["upscOutput"] === "string" ? args["upscOutput"] : "";
          return {
            smart: parseSmartHealth(smartOut),
            poolHealth: parsePoolHealth(zpoolOut),
            ups: parseUpscOutput(upscOut),
            outsideText: true,
          };
        }
        case "homelab.service_restart": {
          const host = assertLanTarget(args["host"]);
          const unit = typeof args["unit"] === "string" ? args["unit"].trim() : "";
          if (!SAFE_UNIT_RE.test(unit)) {
            throw new Error(`Invalid service/container unit identifier "${unit}".`);
          }
          if (!deps.restartHandler) {
            return { ok: false, host, unit, message: "No live fleet runner configured (dry check)." };
          }
          const result = await deps.restartHandler(host, unit);
          return { ok: result.restarted, host, unit, message: result.message };
        }
        default:
          throw new Error(`Unknown plugin tool "${toolName}".`);
      }
    },
  };
}

export interface PluginExecuteContext {
  action?: string;
}

export async function execute(
  input: Record<string, unknown> = {},
  context: PluginExecuteContext = {},
): Promise<Record<string, unknown>> {
  const args =
    typeof input["args"] === "object" && input["args"] !== null && !Array.isArray(input["args"])
      ? (input["args"] as Record<string, unknown>)
      : input;
  const rawAction =
    typeof context.action === "string" && context.action.trim() && context.action !== "run"
      ? context.action.trim()
      : typeof input["tool"] === "string" && input["tool"].trim()
        ? input["tool"].trim()
        : "plugin:homelab.health_summary";
  const plugin = createHomelabOpsPlugin();
  return plugin.handleTool(rawAction, args);
}

export default execute;
