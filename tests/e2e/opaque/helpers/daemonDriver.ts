import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import { endianness } from "node:os";
import { join } from "node:path";
import {
  startDaemonClient,
  type DaemonHandle,
  type DaemonStartOptions,
} from "../../helpers/daemonClient.ts";
import type { IsolatedE2eEnv } from "./envIsolation.ts";

export interface ListeningTcpSocket {
  readonly family: "ipv4" | "ipv6";
  readonly localAddress: string;
  readonly localPort: number;
  readonly inode?: string;
}

export interface IsolatedDaemonHandle extends DaemonHandle {
  readonly mode: "in-process" | "subprocess";
  readonly pid: number;
  listListeningTcpSockets(): Promise<readonly ListeningTcpSocket[]>;
}

function decodeProcIpv4(hexIp: string): string {
  if (!/^[0-9A-Fa-f]{8}$/.test(hexIp)) return hexIp;
  const raw = Buffer.from(hexIp, "hex");
  const bytes = endianness() === "LE" ? [raw[3], raw[2], raw[1], raw[0]] : [raw[0], raw[1], raw[2], raw[3]];
  return bytes.map((b) => String(b ?? 0)).join(".");
}

function formatIpv6Hextets(hextets: readonly number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;

  for (let i = 0; i < hextets.length; i += 1) {
    if (hextets[i] === 0) {
      if (curStart === -1) {
        curStart = i;
        curLen = 1;
      } else {
        curLen += 1;
      }
      if (curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }

  if (bestLen < 2) {
    return hextets.map((h) => h.toString(16)).join(":");
  }

  const left = hextets.slice(0, bestStart).map((h) => h.toString(16));
  const right = hextets.slice(bestStart + bestLen).map((h) => h.toString(16));
  if (left.length === 0 && right.length === 0) return "::";
  if (left.length === 0) return `::${right.join(":")}`;
  if (right.length === 0) return `${left.join(":")}::`;
  return `${left.join(":")}::${right.join(":")}`;
}

function decodeProcIpv6(hexIp: string): string {
  if (!/^[0-9A-Fa-f]{32}$/.test(hexIp)) return hexIp;
  const out = Buffer.allocUnsafe(16);
  const isLe = endianness() === "LE";
  for (let word = 0; word < 4; word += 1) {
    const chunk = Buffer.from(hexIp.slice(word * 8, (word + 1) * 8), "hex");
    const offset = word * 4;
    if (isLe) {
      out[offset] = chunk[3] ?? 0;
      out[offset + 1] = chunk[2] ?? 0;
      out[offset + 2] = chunk[1] ?? 0;
      out[offset + 3] = chunk[0] ?? 0;
    } else {
      chunk.copy(out, offset);
    }
  }

  const hextets: number[] = [];
  for (let i = 0; i < 16; i += 2) {
    hextets.push(out.readUInt16BE(i));
  }
  return formatIpv6Hextets(hextets);
}

async function getProcessSocketInodes(pid: number): Promise<Set<string>> {
  const inodes = new Set<string>();
  const fdDir = `/proc/${pid}/fd`;
  let entries: string[];
  try {
    entries = await readdir(fdDir);
  } catch {
    return inodes;
  }

  await Promise.all(
    entries.map(async (fd) => {
      try {
        const target = await readlink(join(fdDir, fd));
        const match = /^socket:\[(\d+)\]$/.exec(target);
        if (match?.[1]) {
          inodes.add(match[1]);
        }
      } catch {
        // FD may close concurrently
      }
    }),
  );
  return inodes;
}

function parseProcNetTcp(
  content: string,
  family: "ipv4" | "ipv6",
  ownedInodes: ReadonlySet<string>,
  excludeInodes: ReadonlySet<string>,
): ListeningTcpSocket[] {
  const sockets: ListeningTcpSocket[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    const localRaw = cols[1];
    const stateHex = cols[3];
    const inode = cols[9];
    if (!localRaw || stateHex !== "0A" || !inode) continue;
    if (!ownedInodes.has(inode) || excludeInodes.has(inode)) continue;

    const colonIdx = localRaw.lastIndexOf(":");
    if (colonIdx === -1) continue;
    const hexIp = localRaw.slice(0, colonIdx);
    const hexPort = localRaw.slice(colonIdx + 1);
    const localPort = Number.parseInt(hexPort, 16);
    if (!Number.isInteger(localPort)) continue;

    const localAddress = family === "ipv4" ? decodeProcIpv4(hexIp) : decodeProcIpv6(hexIp);
    sockets.push({
      family,
      localAddress,
      localPort,
      inode,
    });
  }
  return sockets;
}

function listViaLsof(pid: number): Promise<readonly ListeningTcpSocket[]> {
  return new Promise((resolve) => {
    execFile(
      "lsof",
      ["-nP", "-p", String(pid), "-iTCP", "-sTCP:LISTEN"],
      { timeout: 5_000 },
      (error, stdout) => {
        if (error || !stdout) {
          resolve([]);
          return;
        }
        const results: ListeningTcpSocket[] = [];
        for (const line of stdout.split(/\r?\n/).slice(1)) {
          const ipv6Match = /\bTCP\s+\[([^\]]+)\]:(\d+)\s+\(LISTEN\)/.exec(line);
          if (ipv6Match?.[1] && ipv6Match[2]) {
            results.push({
              family: "ipv6",
              localAddress: ipv6Match[1],
              localPort: Number(ipv6Match[2]),
            });
            continue;
          }
          const ipv4Match = /\bTCP\s+([^:\s]+):(\d+)\s+\(LISTEN\)/.exec(line);
          if (ipv4Match?.[1] && ipv4Match[2]) {
            results.push({
              family: "ipv4",
              localAddress: ipv4Match[1],
              localPort: Number(ipv4Match[2]),
            });
          }
        }
        resolve(results);
      },
    );
  });
}

export async function listProcessListeningTcpSockets(
  pid: number,
  excludeInodes: ReadonlySet<string> = new Set(),
): Promise<readonly ListeningTcpSocket[]> {
  if (process.platform === "linux") {
    try {
      const [ownedInodes, tcp4, tcp6] = await Promise.all([
        getProcessSocketInodes(pid),
        readFile(`/proc/${pid}/net/tcp`, "utf8").catch(() => ""),
        readFile(`/proc/${pid}/net/tcp6`, "utf8").catch(() => ""),
      ]);
      return [
        ...parseProcNetTcp(tcp4, "ipv4", ownedInodes, excludeInodes),
        ...parseProcNetTcp(tcp6, "ipv6", ownedInodes, excludeInodes),
      ];
    } catch {
      // Fall through to lsof fallback
    }
  }
  return listViaLsof(pid);
}

export async function startIsolatedDaemon(
  env: IsolatedE2eEnv,
  options: DaemonStartOptions = {},
): Promise<IsolatedDaemonHandle> {
  const mode = options.mode ?? "in-process";
  const baselineInodes =
    mode === "in-process" && process.platform === "linux"
      ? await getProcessSocketInodes(process.pid)
      : new Set<string>();

  const handle = await startDaemonClient(env, options);
  const health = await handle.rpc<{ pid?: number }>("health");
  const pid = typeof health.pid === "number" && health.pid > 0 ? health.pid : process.pid;

  return {
    ...handle,
    mode,
    pid,
    listListeningTcpSockets: () => listProcessListeningTcpSockets(pid, baselineInodes),
  };
}
