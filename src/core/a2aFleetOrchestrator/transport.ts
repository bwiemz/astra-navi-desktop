import type { ChildProcess } from "node:child_process";

export class PinnedMtlsA2aError extends Error {
  readonly code:
    | "DISALLOWED_ENDPOINT"
    | "INVALID_PIN"
    | "MISSING_SERVER_CERT"
    | "CERT_PIN_MISMATCH"
    | "PEER_DISCONNECTED"
    | "REQUEST_TIMEOUT"
    | "REQUEST_ABORTED";
  readonly applicationBytesWritten: number;

  constructor(
    code: PinnedMtlsA2aError["code"],
    message: string,
    applicationBytesWritten = 0,
  ) {
    super(message);
    this.name = "PinnedMtlsA2aError";
    this.code = code;
    this.applicationBytesWritten = applicationBytesWritten;
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function reapChildProcess(child: ChildProcess, graceMs = 250): Promise<number | null> {
  const pid = child.pid ?? null;
  if (pid === null) return null;
  if (child.exitCode !== null || child.signalCode !== null || !isPidAlive(pid)) {
    return pid;
  }
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(escalateTimer);
      clearTimeout(hardTimer);
      resolve();
    };
    child.once("exit", finish);
    try {
      child.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    const escalateTimer = setTimeout(() => {
      if (child.exitCode === null && isPidAlive(pid)) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore already exited
        }
      }
    }, graceMs);
    const hardTimer = setTimeout(finish, graceMs + 750);
  });
  return pid;
}
