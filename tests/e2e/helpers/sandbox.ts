import { execFile } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { realpathSync, statfsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, win32 } from "node:path";
import { probeTestBwrap } from "../../helpers/bwrap.ts";

export interface HostCapabilities {
  readonly nodeVersion: string;
  /**
   * Whether bwrap can really build a sandbox here. Tests that need it should call
   * `requireBwrap` / `bwrapForOptionalPart` instead, which also fail in CI rather than skip.
   */
  readonly hasBwrap: boolean;
  readonly hasOpenssl: boolean;
  readonly hasPython3: boolean;
  readonly waylandDisplay: string | null;
  readonly x11Display: string | null;
  readonly hasDbusSession: boolean;
}

export interface TlsCertBundle {
  readonly certPemPath: string;
  readonly keyPemPath: string;
  readonly sha256: string;
}

export interface E2eSandbox {
  readonly name: string;
  readonly root: string;
  readonly dataDir: string;
  readonly workspaceDir: string;
  readonly runtimeDir: string;
  readonly homeDir: string;
  readonly xdgDataHome: string;
  readonly modelsDir: string;
  readonly stationDir: string;
  readonly pluginsDir: string;
  readonly tmpDir: string;
  readonly daemonSocketPath: string;
  readonly daemonTokenPath: string;
  env(extra?: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv;
  scopedProcessEnv<T>(fn: () => Promise<T> | T): Promise<T>;
  onDispose(hook: () => Promise<void> | void): void;
  ensureTlsCert(targetDir?: string): Promise<TlsCertBundle>;
  dispose(): Promise<void>;
}

function execAsync(
  command: string,
  args: readonly string[],
  timeoutMs = 15_000,
): Promise<{
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  errnoCode?: string;
}> {
  return new Promise((resolve) => {
    execFile(command, [...args], { timeout: timeoutMs }, (error, stdout, stderr) => {
      if (!error) {
        resolve({ ok: true, stdout, stderr, code: 0 });
        return;
      }
      const err = error as NodeJS.ErrnoException & { code?: string | number };
      resolve({
        ok: false,
        stdout: typeof stdout === "string" ? stdout : "",
        stderr: typeof stderr === "string" ? stderr : "",
        code: typeof err.code === "number" ? err.code : null,
        errnoCode: typeof err.code === "string" ? err.code : undefined,
      });
    });
  });
}

async function mkdirExact(dirPath: string, mode: number): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode });
  await chmod(dirPath, mode);
}

export function escapeToRootPrefix(fromDir: string): string {
  const abs = resolve(fromDir);
  let probe = abs;
  const tail: string[] = [];
  let realResolved: string;
  for (;;) {
    try {
      realResolved = join(realpathSync.native(probe), ...tail);
      break;
    } catch {
      const parent = dirname(probe);
      if (parent === probe) {
        realResolved = abs;
        break;
      }
      tail.unshift(basename(probe));
      probe = parent;
    }
  }
  const logicalDepth = abs.split(/[\\/]/).filter(Boolean).length;
  const realDepth = realResolved.split(/[\\/]/).filter(Boolean).length;
  const depth = Math.max(1, logicalDepth, realDepth);
  return "../".repeat(depth);
}

export async function probeCapabilities(): Promise<HostCapabilities> {
  const [bwrap, opensslVersion, pythonVersion] = await Promise.all([
    probeTestBwrap(),
    execAsync("openssl", ["version"], 5_000),
    execAsync("python3", ["--version"], 5_000),
  ]);

  return {
    nodeVersion: process.version,
    hasBwrap: bwrap.usable,
    hasOpenssl: opensslVersion.ok,
    hasPython3: pythonVersion.ok,
    waylandDisplay: process.env["WAYLAND_DISPLAY"] || null,
    x11Display: process.env["DISPLAY"] || null,
    hasDbusSession: Boolean(process.env["DBUS_SESSION_BUS_ADDRESS"]),
  };
}

/**
 * Where the daemon keeps its session token for a data folder: never in the data folder, but
 * in a folder named after it, under the per-user runtime folder when that is held in memory
 * (Linux) and otherwise under the temporary folder. Worked out here from that rule, not asked
 * of the product, so that a daemon started as its own process is found where it should be.
 */
function sessionTokenPath(dataDir: string, runtimeDir: string, tmpDir: string): string {
  const real = realpathSync(dataDir);
  const tag = createHash("sha256")
    .update(process.platform === "win32" ? real.toLowerCase() : real)
    .digest("hex")
    .slice(0, 16);
  let inMemory = false;
  if (process.platform === "linux") {
    try {
      // tmpfs and ramfs, as statfs(2) names them
      const { type } = statfsSync(runtimeDir);
      inMemory = type === 0x01021994 || type === 0x858458f6;
    } catch {
      inMemory = false;
    }
  }
  if (inMemory) return join(runtimeDir, "astra-navi", tag, "ipc", "daemon.token");
  const uid = typeof process.getuid === "function" ? `-${process.getuid()}` : "";
  return join(tmpDir, `astra-navi-runtime${uid}`, tag, "ipc", "daemon.token");
}

/**
 * The root folder of every sandbox not yet disposed: each test's own private folder. On POSIX it
 * is owner-only (0o700); on Windows it is made in the user's own temporary folder, whose ACL
 * everything in it inherits. `assertFileMode` looks for a file in one of these on Windows.
 */
const liveSandboxRoots = new Set<string>();

/** The roots of the sandboxes not yet disposed (see `liveSandboxRoots`). */
export function liveSandboxRootList(): readonly string[] {
  return [...liveSandboxRoots];
}

export async function createE2eSandbox(name: string): Promise<E2eSandbox> {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "test";
  const tmpBase = process.platform === "darwin" ? "/private/tmp" : tmpdir();
  // Kept short: every path a test builds starts here, and on Windows the temporary folder is
  // already deep in the profile. A note keeps only the first 240 characters of its excerpt, and
  // a UNIX socket path has a length limit too.
  const root = await mkdtemp(join(tmpBase, `e2e-${slug.slice(0, 8)}-`));
  await chmod(root, 0o700);

  const homeDir = join(root, "home");
  const xdgDataHome = join(root, "xdg-data");
  const runtimeDir = join(root, "runtime");
  const runtimeAstraDir = join(runtimeDir, "astranavi");
  const dataDir = join(root, "data");
  const stationDir = join(root, "station");
  const tmpDir = join(root, "tmp");
  const workspaceDir = join(root, "workspace");
  const modelsDir = join(root, "models");
  const pluginsDir = join(root, "plugins");

  await Promise.all([
    mkdirExact(homeDir, 0o700),
    mkdirExact(xdgDataHome, 0o700),
    mkdirExact(runtimeDir, 0o700).then(() => mkdirExact(runtimeAstraDir, 0o700)),
    mkdirExact(dataDir, 0o700),
    mkdirExact(stationDir, 0o700),
    mkdirExact(tmpDir, 0o700),
    mkdirExact(workspaceDir, 0o755),
    mkdirExact(modelsDir, 0o755),
    mkdirExact(pluginsDir, 0o755),
  ]);
  // Only once it is whole: a sandbox whose making failed is never disposed, so never removed.
  liveSandboxRoots.add(root);

  const daemonSocketPath = join(runtimeAstraDir, "daemon.sock");
  const daemonTokenPath = sessionTokenPath(dataDir, runtimeDir, tmpDir);
  const domSocketPath = join(runtimeDir, "dom-bridge.sock");

  // Every variable a program finds its home, its data or its temporary folder by, on every
  // system: on Windows `os.homedir()` reads `USERPROFILE`, and the temporary folder `TEMP`.
  const homeVariables: Record<string, string> = {
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: join(homeDir, "AppData", "Roaming"),
    LOCALAPPDATA: join(homeDir, "AppData", "Local"),
    XDG_DATA_HOME: xdgDataHome,
    XDG_CONFIG_HOME: join(homeDir, ".config"),
    XDG_CACHE_HOME: join(homeDir, ".cache"),
    XDG_STATE_HOME: join(homeDir, ".local", "state"),
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
  };
  if (process.platform === "win32") {
    const drive = win32.parse(homeDir).root.replace(/[\\/]+$/, "");
    homeVariables["HOMEDRIVE"] = drive;
    homeVariables["HOMEPATH"] = homeDir.slice(drive.length) || "\\";
  }

  const baseOverrides: Readonly<Record<string, string>> = {
    ...homeVariables,
    XDG_RUNTIME_DIR: runtimeDir,
    ASTRA_NAVI_DATA_DIR: dataDir,
    AI_CHAN_DATA_DIR: dataDir,
    ASTRA_NAVI_WORKSPACE: workspaceDir,
    AI_CHAN_WORKSPACE: workspaceDir,
    ASTRA_NAVI_MODELS_DIR: modelsDir,
    AI_CHAN_MODELS_DIR: modelsDir,
    ASTRA_NAVI_DOM_SOCKET: domSocketPath,
    ASTRA_NAVI_DAEMON_SOCKET: daemonSocketPath,
    ASTRA_NAVI_FORCE_PYTHON_HANDS: "1",
  };

  const disposeHooks: (() => Promise<void> | void)[] = [];
  let disposePromise: Promise<void> | null = null;

  const env = (extra?: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv => {
    const merged: NodeJS.ProcessEnv = { ...process.env, ...baseOverrides };
    // A home share would make the sandbox's home drive count as another machine's.
    Reflect.deleteProperty(merged, "HOMESHARE");
    if (extra) {
      for (const [key, value] of Object.entries(extra)) {
        if (value === undefined) {
          Reflect.deleteProperty(merged, key);
        } else {
          merged[key] = value;
        }
      }
    }
    return merged;
  };

  const scopedProcessEnv = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    const saved = new Map<string, { existed: boolean; value: string | undefined }>();
    for (const [key, value] of Object.entries(baseOverrides)) {
      saved.set(key, {
        existed: Object.hasOwn(process.env, key),
        value: process.env[key],
      });
      process.env[key] = value;
    }
    try {
      return await fn();
    } finally {
      for (const [key, prev] of saved.entries()) {
        if (!prev.existed || prev.value === undefined) {
          Reflect.deleteProperty(process.env, key);
        } else {
          process.env[key] = prev.value;
        }
      }
    }
  };

  const onDispose = (hook: () => Promise<void> | void): void => {
    disposeHooks.push(hook);
  };

  const ensureTlsCert = async (targetDir = stationDir): Promise<TlsCertBundle> => {
    await mkdirExact(targetDir, 0o700);
    const certPemPath = join(targetDir, "cert.pem");
    const keyPemPath = join(targetDir, "key.pem");
    const certTmpPath = join(targetDir, "cert.pem.new");
    const keyTmpPath = join(targetDir, "key.pem.new");

    try {
      const res = await execAsync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "ec",
          "-pkeyopt",
          "ec_paramgen_curve:prime256v1",
          "-nodes",
          "-keyout",
          keyTmpPath,
          "-out",
          certTmpPath,
          "-days",
          "30",
          "-subj",
          "/CN=Astra Navi E2E",
          "-addext",
          "subjectAltName=IP:127.0.0.1,DNS:localhost",
        ],
        30_000,
      );
      if (!res.ok) {
        if (res.errnoCode === "ENOENT") {
          throw new Error("OpenSSL binary is required to generate E2E TLS certificates.");
        }
        throw new Error(`OpenSSL failed generating certificate: ${res.stderr || res.stdout}`);
      }
      await chmod(keyTmpPath, 0o600);
      await chmod(certTmpPath, 0o644);
      await rename(keyTmpPath, keyPemPath);
      await rename(certTmpPath, certPemPath);
    } finally {
      await rm(keyTmpPath, { force: true }).catch(() => undefined);
      await rm(certTmpPath, { force: true }).catch(() => undefined);
    }

    const certPem = await readFile(certPemPath, "utf8");
    const der = new X509Certificate(certPem).raw;
    const sha256 = createHash("sha256").update(der).digest("hex").toLowerCase();
    return { certPemPath, keyPemPath, sha256 };
  };

  const dispose = (): Promise<void> => {
    if (disposePromise !== null) return disposePromise;
    disposePromise = Promise.resolve().then(async () => {
      const errors: unknown[] = [];
      for (let i = disposeHooks.length - 1; i >= 0; i -= 1) {
        const hook = disposeHooks[i];
        if (!hook) continue;
        try {
          await hook();
        } catch (error) {
          errors.push(error);
        }
      }
      liveSandboxRoots.delete(root);
      await rm(root, { recursive: true, force: true });
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(errors, `Multiple E2E sandbox disposal errors in "${name}"`);
      }
    });
    return disposePromise;
  };

  return {
    name,
    root,
    dataDir,
    workspaceDir,
    runtimeDir,
    homeDir,
    xdgDataHome,
    modelsDir,
    stationDir,
    pluginsDir,
    tmpDir,
    daemonSocketPath,
    daemonTokenPath,
    env,
    scopedProcessEnv,
    onDispose,
    ensureTlsCert,
    dispose,
  };
}
