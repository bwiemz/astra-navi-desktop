/**
 * A D-Bus session bus of the tests' own: a `dbus-daemon` with a config written here,
 * listening on a Unix socket in a temporary folder, with no service folders (so nothing is
 * ever started on request) and nothing else on it. Tests that need a session bus use this
 * one; the user's own bus, and the desktop on it, are never reached.
 *
 * Where `dbus-daemon` is missing the tests are skipped with the reason. In CI on Linux they
 * fail instead: the workflow installs it, so a missing one there is coverage silently lost.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { announceHostSkip, hiddenForTest, hostToolRequired } from "./hostTools.ts";

export interface PrivateBus {
  /** The bus's address, for `DBUS_SESSION_BUS_ADDRESS`. */
  readonly address: string;
  stop(): Promise<void>;
}

const SYSTEM_DIRS = ["/usr/bin", "/bin", "/usr/local/bin"];

/** The `dbus-daemon` program, on PATH or in the usual folders, or null. */
export function findDbusDaemon(pathEnv: string = process.env["PATH"] ?? ""): string | null {
  if (hiddenForTest("dbus-daemon")) return null;
  const dirs = [...pathEnv.split(delimiter).filter((dir) => isAbsolute(dir)), ...SYSTEM_DIRS];
  for (const dir of new Set(dirs)) {
    const candidate = join(dir, "dbus-daemon");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** True where a test that needs a private bus must fail rather than skip: CI on Linux. */
export function privateBusRequired(env: NodeJS.ProcessEnv = process.env): boolean {
  return hostToolRequired(env);
}

/** Whether the private-bus tests run at all here. Prints why when not. */
export function shouldRunPrivateBus(): boolean {
  if (process.platform === "linux" && findDbusDaemon() !== null) return true;
  if (privateBusRequired()) return true;
  announceHostSkip(
    "dbus",
    process.platform === "linux"
      ? "dbus-daemon not installed (needed for a private session bus)"
      : `no private session bus on ${process.platform} (Linux-only)`,
  );
  return false;
}

function config(socket: string): string {
  return `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:path=${socket}</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
`;
}

/** Starts a bus of the tests' own and resolves once it takes connections. */
export async function startPrivateBus(): Promise<PrivateBus> {
  const program = findDbusDaemon();
  if (program === null) {
    throw new Error(
      "These tests need dbus-daemon for a session bus of their own, and CI must provide one " +
        "(CI=true on Linux). Install it (sudo apt-get install -y dbus).",
    );
  }
  const dir = await mkdtemp(join(tmpdir(), "astra-bus-"));
  const socket = join(dir, "socket");
  await writeFile(join(dir, "bus.conf"), config(socket));
  const child: ChildProcess = spawn(
    program,
    [`--config-file=${join(dir, "bus.conf")}`, "--nofork", "--nopidfile", "--print-address=1"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  let address: string;
  try {
    address = await new Promise<string>((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => reject(new Error("dbus-daemon did not start.")), 5000);
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        out += chunk;
        const line = out.split("\n")[0];
        if (out.includes("\n") && line) {
          clearTimeout(timer);
          resolve(line.trim());
        }
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`dbus-daemon left early (${String(code)}).`));
      });
    });
  } catch (error) {
    child.kill();
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    address,
    stop: async () => {
      if (child.exitCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve));
        child.kill();
        await exited;
      }
      await rm(dir, { recursive: true, force: true });
    },
  };
}
