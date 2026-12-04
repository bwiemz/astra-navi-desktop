import { execFile } from "node:child_process";
import { createServer } from "node:net";

export interface CapabilityCheck {
  readonly available: boolean;
  readonly reason: string;
}

function runProbeCommand(
  command: string,
  args: readonly string[],
  timeoutMs = 5_000,
): Promise<{ ok: boolean; stdout: string; stderr: string; detail: string }> {
  return new Promise((resolve) => {
    execFile(command, [...args], { timeout: timeoutMs }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ ok: true, stdout: stdout.trim(), stderr: stderr.trim(), detail: "" });
        return;
      }
      const err = error as NodeJS.ErrnoException;
      const detail =
        stderr.trim() ||
        err.message ||
        (typeof err.code === "string" ? err.code : `exit ${String(err.code ?? "error")}`);
      resolve({
        ok: false,
        stdout: typeof stdout === "string" ? stdout.trim() : "",
        stderr: typeof stderr === "string" ? stderr.trim() : "",
        detail,
      });
    });
  });
}

export async function hasBwrap(): Promise<CapabilityCheck> {
  if (process.platform !== "linux") {
    return {
      available: false,
      reason: `bubblewrap (bwrap) is Linux-only; current platform is ${process.platform}.`,
    };
  }

  const versionProbe = await runProbeCommand("bwrap", ["--version"], 5_000);
  if (!versionProbe.ok) {
    return {
      available: false,
      reason: `bwrap --version failed: ${versionProbe.detail}`,
    };
  }

  const sandboxProbe = await runProbeCommand(
    "bwrap",
    [
      "--unshare-all",
      "--unshare-net",
      "--ro-bind",
      "/usr",
      "/usr",
      "--ro-bind",
      "/bin",
      "/bin",
      "--ro-bind",
      "/lib",
      "/lib",
      "--ro-bind",
      "/lib64",
      "/lib64",
      "--",
      "/bin/true",
    ],
    5_000,
  );

  if (!sandboxProbe.ok) {
    return {
      available: false,
      reason: `bwrap user-namespace probe failed: ${sandboxProbe.detail}`,
    };
  }

  return {
    available: true,
    reason: `${versionProbe.stdout || "bwrap"} functional (--unshare-all --unshare-net)`,
  };
}

export async function hasIpv6Loopback(): Promise<CapabilityCheck> {
  return new Promise((resolve) => {
    const server = createServer();
    let settled = false;

    const done = (result: CapabilityCheck): void => {
      if (settled) return;
      settled = true;
      server.removeAllListeners();
      try {
        server.close();
      } catch {
        // Ignore close error on failed bind
      }
      resolve(result);
    };

    server.once("error", (err) => {
      const e = err as NodeJS.ErrnoException;
      done({
        available: false,
        reason: `IPv6 loopback ::1 unavailable: ${e.code ?? "ERR"} ${e.message}`,
      });
    });

    try {
      server.listen(0, "::1", () => {
        const addr = server.address();
        const port = typeof addr === "object" && addr !== null ? addr.port : 0;
        server.close(() => {
          done({
            available: true,
            reason: `IPv6 loopback ::1 bind succeeded (ephemeral port ${port})`,
          });
        });
      });
    } catch (err) {
      const e = err as NodeJS.ErrnoException;
      done({
        available: false,
        reason: `IPv6 loopback ::1 threw synchronously: ${e.code ?? "ERR"} ${e.message}`,
      });
    }
  });
}
