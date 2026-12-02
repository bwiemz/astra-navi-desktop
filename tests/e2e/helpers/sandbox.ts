import { execFile } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface HostCapabilities {
  readonly nodeVersion: string;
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
  const [bwrapVersion, opensslVersion, pythonVersion] = await Promise.all([
    execAsync("bwrap", ["--version"], 5_000),
    execAsync("openssl", ["version"], 5_000),
    execAsync("python3", ["--version"], 5_000),
  ]);

  let hasBwrap = bwrapVersion.ok;
  if (hasBwrap) {
    const bwrapCheck = await execAsync(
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
    hasBwrap = bwrapCheck.ok;
  }

  return {
    nodeVersion: process.version,
    hasBwrap,
    hasOpenssl: opensslVersion.ok,
    hasPython3: pythonVersion.ok,
    waylandDisplay: process.env["WAYLAND_DISPLAY"] || null,
    x11Display: process.env["DISPLAY"] || null,
    hasDbusSession: Boolean(process.env["DBUS_SESSION_BUS_ADDRESS"]),
  };
}

export async function createE2eSandbox(name: string): Promise<E2eSandbox> {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "test";
  const tmpBase = process.platform === "darwin" ? "/private/tmp" : tmpdir();
  const root = await mkdtemp(join(tmpBase, `astra-e2e-${slug}-`));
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

  const daemonSocketPath = join(runtimeAstraDir, "daemon.sock");
  const daemonTokenPath = join(dataDir, "daemon.token");
  const domSocketPath = join(runtimeDir, "dom-bridge.sock");

  const baseOverrides: Readonly<Record<string, string>> = {
    HOME: homeDir,
    XDG_DATA_HOME: xdgDataHome,
    XDG_RUNTIME_DIR: runtimeDir,
    TMPDIR: tmpDir,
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
