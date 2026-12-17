import { Socket as UdpSocket } from "node:dgram";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env as hfEnv } from "@huggingface/transformers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const tempDirs: string[] = [];
const daemons: AstraDaemon[] = [];
const realPath = process.env["PATH"];
const realAllowRemoteModels = hfEnv.allowRemoteModels;

afterEach(async () => {
  vi.restoreAllMocks();
  process.env["PATH"] = realPath;
  hfEnv.allowRemoteModels = realAllowRemoteModels;
  while (daemons.length > 0) await daemons.pop()?.stop();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Commands that refresh package lists or otherwise reach the network, each replaced by a
 * stand-in that only writes down how it was called. With PATH set to this folder alone, no
 * other command can run either: nothing on the real machine is touched.
 */
const STAND_INS = [
  "checkupdates",
  "pacman",
  "yay",
  "paru",
  "apt",
  "apt-get",
  "dnf",
  "zypper",
  "flatpak",
  "snap",
  "fwupdmgr",
  "curl",
  "wget",
  "ssh",
  "kdeconnect-cli",
];

/** What the stand-in `pacman -Qu` does: list two upgrades, or exit 1 saying nothing (none). */
type PacmanQu = "two upgrades" | "none";

async function standInPath(
  dir: string,
  log: string,
  pacmanQu: PacmanQu = "two upgrades",
  names: readonly string[] = STAND_INS,
): Promise<void> {
  for (const name of names) {
    const file = join(dir, name);
    // Shell built-ins only: nothing else is on PATH.
    await writeFile(
      file,
      [
        "#!/bin/sh",
        `printf '%s\\n' "\${0##*/} $*" >> '${log}'`,
        'if [ "${0##*/}" = pacman ] && [ "$*" = "-Qu" ]; then',
        pacmanQu === "none"
          ? "  exit 1"
          : // Two upgrades known to the local package database, as `pacman -Qu` lists them.
            "  printf 'linux 6.17.1-1 -> 6.17.2-1\\nmesa 1:25.2.4-1 -> 1:25.2.5-1\\n'",
        "fi",
        "exit 0",
        "",
      ].join("\n"),
      "utf8",
    );
    await chmod(file, 0o755);
  }
}

/**
 * Whether the stand-ins run. Each is a `#!/bin/sh` script, and she starts `pacman` without a
 * shell (execFile): Windows starts no script that way (it looks for pacman.exe), so there none
 * runs and the update count is unknown, as on a system without pacman.
 */
const STAND_INS_RUN = process.platform !== "win32";

function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || host.startsWith("127.");
}

describe("default boot", () => {
  it("with background timers and the morning briefing on, refreshes no package list and contacts no host off this machine", async () => {
    const dataDir = await tempDir("astra-boot-offline-data-");
    const binDir = await tempDir("astra-boot-offline-bin-");
    const log = join(binDir, "calls.log");
    await writeFile(log, "", "utf8");
    await standInPath(binDir, log);

    // Every TCP connection and UDP datagram is written down. One to a host off this machine
    // is never made: it fails at once, so the test itself reaches nothing outside.
    const contacted: string[] = [];
    const realConnect = Socket.prototype.connect;
    vi.spyOn(Socket.prototype, "connect").mockImplementation(function (
      this: Socket,
      ...args: unknown[]
    ) {
      const [first, second] = args;
      let host: string | null = null;
      if (typeof first === "object" && first !== null && !("path" in first)) {
        const given = (first as { host?: unknown }).host;
        host = typeof given === "string" ? given : "localhost";
      } else if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
        host = typeof second === "string" ? second : "localhost";
      }
      if (host !== null) contacted.push(host);
      if (host !== null && !isLoopback(host)) {
        process.nextTick(() => this.destroy(new Error(`Test refused a connection to ${host}`)));
        return this;
      }
      return (realConnect as (...a: unknown[]) => Socket).apply(this, args);
    });
    vi.spyOn(UdpSocket.prototype, "send").mockImplementation(function (
      this: UdpSocket,
      ...args: unknown[]
    ) {
      const host = args.find((arg, index) => index > 0 && typeof arg === "string");
      contacted.push(typeof host === "string" ? host : "udp");
    });
    // As in a real install, model files may be fetched from Hugging Face (tests/setup.ts
    // forbids it): a fetch started on boot would show above instead of failing unseen.
    hfEnv.allowRemoteModels = true;

    process.env["PATH"] = binDir;
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      startIpcServer: false,
      skipBackgroundTimers: false,
      encryptionPassphrase: "default-boot-no-network",
    });
    daemons.push(daemon);
    await daemon.start();

    // The briefing runs only once a brain is on disk; it is said, not run on a model, here.
    const engine = daemon.getEngine();
    const initiative = daemon.getInitiative();
    if (!engine || !initiative) throw new Error("Expected the daemon's engine and initiative");
    vi.spyOn(engine, "isDownloaded").mockResolvedValue(true);
    const briefings: string[] = [];
    vi.spyOn(initiative, "raise").mockImplementation((event) => {
      if (event.kind === "briefing") briefings.push(event.text);
      return true;
    });

    expect(daemon.getConfigStore().value.morningBriefing).toBe(true);
    await vi.waitFor(() => expect(briefings).toHaveLength(1), { timeout: 20_000, interval: 250 });

    const calls = (await readFile(log, "utf8")).split("\n").filter(Boolean);
    if (STAND_INS_RUN) {
      // The count comes from the package database already on this PC, which is not refreshed.
      expect(calls).toEqual(["pacman -Qu"]);
      expect(briefings[0]).toContain("Software updates waiting");
      expect(briefings[0]).toMatch(/: 2\b/);
    } else {
      // Nothing ran, and the briefing leaves the count out.
      expect(calls).toEqual([]);
      expect(briefings[0]).not.toContain("Software updates waiting");
    }
    expect(contacted.filter((host) => !isLoopback(host))).toEqual([]);

    // The recorder sees connections: one made now, to a closed loopback port, is in it.
    await new Promise<void>((resolve) => {
      const probe = new Socket();
      probe.once("error", () => resolve());
      probe.once("connect", () => {
        probe.destroy();
        resolve();
      });
      probe.connect(1, "127.0.0.1");
    });
    expect(contacted).toContain("127.0.0.1");
  }, 60_000);

  it("ships no telemetry, analytics or crash-upload package, and never starts a crash reporter or auto-updater", async () => {
    // A scan of the dependency tree and the source, not something observed at run time.
    const lock = JSON.parse(await readFile("package-lock.json", "utf8")) as {
      packages?: Record<string, unknown>;
    };
    const installed = Object.keys(lock.packages ?? {})
      .map((key) => key.replace(/^.*node_modules\//, ""))
      .filter(Boolean);
    expect(installed.length).toBeGreaterThan(100);
    expect(installed).toContain("node-llama-cpp");
    const telemetry =
      /^(@sentry\/|sentry-|posthog|mixpanel|@amplitude\/|amplitude-js|@segment\/|analytics-node|bugsnag|@bugsnag\/|rollbar$|newrelic|@newrelic\/|dd-trace|@datadog\/|applicationinsights|@microsoft\/applicationinsights|@opentelemetry\/|electron-updater|update-electron-app|@honeybadger-io\/|raygun|logrocket)/;
    expect(installed.filter((name) => telemetry.test(name))).toEqual([]);

    const offenders: string[] = [];
    const allowedLocalCrashpadFile = join("src", "main", "bootstrap", "crashAndRollback.ts");
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (/\.(ts|js|mjs|cjs)$/.test(entry.name)) {
          const text = await readFile(path, "utf8");
          if (/\bautoUpdater\b/.test(text)) {
            offenders.push(`${path}: autoUpdater`);
          }
          if (/\bcrashReporter\b/.test(text)) {
            if (path !== allowedLocalCrashpadFile) {
              offenders.push(`${path}: unexpected crashReporter usage`);
            } else {
              // Local-first Crashpad MUST strictly set uploadToServer: false and never specify a submitURL.
              if (
                !/uploadToServer\s*:\s*false/.test(text) ||
                /uploadToServer\s*:\s*true/.test(text) ||
                /\bsubmitURL\b/.test(text)
              ) {
                offenders.push(`${path}: crashReporter must strictly disable uploads (uploadToServer: false, no submitURL)`);
              }
            }
          }
        }
      }
    };
    await walk("src");
    expect(offenders).toEqual([]);
  });

  it("briefs that no updates are waiting when pacman -Qu lists none, and leaves the line out without pacman", async () => {
    // Nothing to upgrade: `pacman -Qu` exits 1 and says nothing, which is 0, not unknown.
    if (STAND_INS_RUN) {
      expect(await briefWith("none", ["pacman"])).toContain(
        "Software updates waiting, by the package list as last refreshed: 0",
      );
    } else {
      expect(await briefWith("none", ["pacman"])).not.toContain("Software updates waiting");
    }
    // No pacman at all: the count is unknown, and the briefing leaves the line out.
    expect(await briefWith("none", [])).not.toContain("Software updates waiting");
  }, 60_000);

  it("asks pacman only on Linux, whose package list it is", async () => {
    // A pacman elsewhere (MSYS2's on Windows, say) lists another system's packages, and on
    // Windows a program started by its bare name may be one planted in the current folder.
    // The stand-in reaches all the briefing does: on Windows itself, a POSIX system stood in
    // would have her durable writes flush a folder, which Windows refuses (EPERM).
    const platforms: readonly NodeJS.Platform[] =
      process.platform === "win32" ? ["win32"] : ["win32", "darwin"];
    for (const platform of platforms) {
      const log = await briefingCalls("two upgrades", ["pacman"], platform);
      expect(log.briefing, platform).not.toContain("Software updates waiting");
      expect(log.calls, platform).toEqual([]);
    }
  }, 60_000);
});

/** As `briefWith`, standing in `platform` while the briefing is made; also what was run. */
async function briefingCalls(
  pacmanQu: PacmanQu,
  names: readonly string[],
  platform: NodeJS.Platform,
): Promise<{ briefing: string; calls: string[] }> {
  const real = Object.getOwnPropertyDescriptor(process, "platform");
  let logFile = "";
  const briefing = await briefWith(pacmanQu, names, {
    beforeBriefing: (log) => {
      logFile = log;
      Object.defineProperty(process, "platform", { value: platform, configurable: true });
    },
    afterBriefing: () => {
      if (real) Object.defineProperty(process, "platform", real);
    },
  });
  const calls = (await readFile(logFile, "utf8")).split("\n").filter(Boolean);
  return { briefing, calls };
}

/** Boots a daemon (no background timers) with only `names` on PATH, and returns its briefing. */
async function briefWith(
  pacmanQu: PacmanQu,
  names: readonly string[],
  hooks: { beforeBriefing?: (log: string) => void; afterBriefing?: () => void } = {},
): Promise<string> {
  const binDir = await tempDir("astra-briefing-bin-");
  const log = join(binDir, "calls.log");
  await writeFile(log, "", "utf8");
  await standInPath(binDir, log, pacmanQu, names);
  process.env["PATH"] = binDir;
  const daemon = new AstraDaemon({
    dataDirOverride: await tempDir("astra-briefing-data-"),
    startIpcServer: false,
    skipBackgroundTimers: true,
    encryptionPassphrase: "briefing-local-package-list",
  });
  daemons.push(daemon);
  await daemon.start();
  const engine = daemon.getEngine();
  const initiative = daemon.getInitiative();
  if (!engine || !initiative) throw new Error("Expected the daemon's engine and initiative");
  vi.spyOn(engine, "isDownloaded").mockResolvedValue(true);
  const briefings: string[] = [];
  vi.spyOn(initiative, "raise").mockImplementation((event) => {
    if (event.kind === "briefing") briefings.push(event.text);
    return true;
  });
  hooks.beforeBriefing?.(log);
  try {
    await daemon.morningBriefing();
  } finally {
    hooks.afterBriefing?.();
  }
  expect(briefings).toHaveLength(1);
  return briefings[0] ?? "";
}
