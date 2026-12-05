import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve as resolvePath } from "node:path";
import {
  hasPassphraseKeySlot,
  recoveryPassphraseOpens,
  whatAPassphraseOpens,
  type EncryptedStoreOptions,
  type KeyringSecretBackend,
} from "./encryptedStore.ts";

export const PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----[\s\S]*?-----END [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----/g;
export const PRIVATE_KEY_HEADER_RE =
  /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----/g;
export const PRIVATE_KEY_HEADER_TEST_RE =
  /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----/;
export const PRIVATE_KEY_END_TEST_RE =
  /-----END [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----/;
export const PRIVATE_KEY_TRUNCATED_RE =
  /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----[\s\S]{0,4000}/g;

/**
 * Blanks out things that look like credentials before anything is kept: a command line
 * can carry a token, and a note is replayed into future conversations and sits in a file.
 */
export function withoutSecrets(text: string): string {
  return (
    text
      .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [hidden]")
      .replace(
        /\b((?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth)[\w-]*\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi,
        "$1[hidden]",
      )
      // As written in a tool call's arguments: {"password":"…"}, {"api_key": "…"}.
      .replace(
        /("(?:[\w-]*(?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth)[\w-]*)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
        '$1"[hidden]"',
      )
      .replace(/(--?(?:password|passwd|token|secret|api-key|key)[= ])(\S+)/gi, "$1[hidden]")
      .replace(/(:\/\/[^\s/:@]+:)[^\s/@]+@/g, "$1[hidden]@")
      .replace(/\b(?:sk|pk|ghp|gho|github_pat|xox[abp]|hf)[-_][A-Za-z0-9_-]{16,}\b/g, "[hidden]")
      .replace(/\bastra_tok_[A-Za-z0-9_-]{16,}\b/g, "[hidden]")
      .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "[hidden]")
      .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[hidden]")
      .replace(PRIVATE_KEY_BLOCK_RE, "[redacted-private-key]")
      .replace(PRIVATE_KEY_HEADER_RE, "[redacted-private-key]")
      .replace(/\b[A-Fa-f0-9]{40,}\b/g, "[hidden]")
  );
}

export interface LocalSecretBackendProbe {
  platform: NodeJS.Platform;
  safeStorageAvailable: boolean;
  hasSecretService?: boolean;
}

export interface LocalSecretBackendResolution {
  backend: "os-keyring" | "owner-file-0600";
  degraded: boolean;
  notice: string | null;
}

/**
 * Resolves the local secret storage strategy without crashing on minimal Linux desktops
 * (Sway/Hyprland/headless X11) that do not run gnome-keyring or KWallet Secret Service.
 */
export function resolveLocalSecretBackend(
  probe: LocalSecretBackendProbe,
): LocalSecretBackendResolution {
  if (probe.platform !== "linux") {
    return probe.safeStorageAvailable
      ? { backend: "os-keyring", degraded: false, notice: null }
      : {
          backend: "owner-file-0600",
          degraded: true,
          notice: "OS credential store unavailable; storing local key material in 0600 owner-only file.",
        };
  }

  const secretServiceReady = probe.safeStorageAvailable && probe.hasSecretService !== false;
  if (secretServiceReady) {
    return { backend: "os-keyring", degraded: false, notice: null };
  }

  return {
    backend: "owner-file-0600",
    degraded: true,
    notice:
      "No Linux Secret Service daemon (gnome-keyring / KWallet) detected; cleanly using 0600 owner-only key file.",
  };
}

const KEY_LENGTH = 32;

export interface OsKeyringProbeResult {
  available: boolean;
  backendName: "secret-tool" | "kwallet-query" | "macos-keychain" | "windows-dpapi" | "none";
  keyring?: KeyringSecretBackend;
  probe: LocalSecretBackendProbe;
}

export interface CreateOsKeyringOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  commandExists?: (cmd: string) => boolean;
  fileExists?: (path: string) => boolean;
  execSyncImpl?: (
    file: string,
    args: readonly string[],
    options: ExecFileSyncOptionsWithStringEncoding,
  ) => string;
}

function defaultCommandExists(cmd: string, env: NodeJS.ProcessEnv, fileExists: (p: string) => boolean): boolean {
  const pathRaw = env["PATH"] ?? "";
  for (const dir of pathRaw.split(delimiter)) {
    if (!dir) continue;
    if (fileExists(join(dir, cmd))) return true;
  }
  return false;
}

function hashKeyAccount(keyId: string): string {
  const digest = createHash("sha256").update(keyId, "utf8").digest("hex").slice(0, 32);
  return `astra-navi-${digest}`;
}

function decodeBase64Key(raw: string): Buffer {
  const buf = Buffer.from(raw.trim(), "base64");
  if (buf.length !== KEY_LENGTH) {
    throw new Error(`OS keyring entry decoded to invalid length (${buf.length} bytes).`);
  }
  return buf;
}

function extractExecErrorInfo(error: unknown): { status: number | null; stderr: string; stdout: string } {
  const rec = error as { status?: unknown; stderr?: unknown; stdout?: unknown; message?: unknown };
  const status = typeof rec.status === "number" ? rec.status : null;
  const stderr =
    typeof rec.stderr === "string"
      ? rec.stderr
      : Buffer.isBuffer(rec.stderr)
        ? rec.stderr.toString("utf8")
        : "";
  const stdout =
    typeof rec.stdout === "string"
      ? rec.stdout
      : Buffer.isBuffer(rec.stdout)
        ? rec.stdout.toString("utf8")
        : "";
  return { status, stderr: stderr.trim(), stdout: stdout.trim() };
}

/**
 * Set to "1", the daemon and the CLI never ask the OS keyring for her key (`secret-tool`,
 * `kwallet-query`, `security`, DPAPI): no command is run and nothing is stored there.
 */
export const NO_OS_KEYRING_ENV = "ASTRA_NAVI_NO_OS_KEYRING";

/**
 * Creates a headless Node/CLI OS keychain backend (`secret-tool` / `kwallet-query` on Linux
 * when D-Bus session is active, `security` on macOS, DPAPI `CurrentUser` on Windows).
 * Returns `{ available: false }` when no OS credential service is reachable.
 */
export function createOsKeyringBackend(options: CreateOsKeyringOptions = {}): OsKeyringProbeResult {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const fileExists = options.fileExists ?? existsSync;
  const cmdExists = options.commandExists ?? ((cmd: string) => defaultCommandExists(cmd, env, fileExists));
  const runSync =
    options.execSyncImpl ??
    ((file: string, args: readonly string[], execOpts: ExecFileSyncOptionsWithStringEncoding) =>
      execFileSync(file, [...args], execOpts));

  // Told not to: the OS keyring is neither read nor written, and her data then opens with a
  // passphrase or not at all. For a machine whose keyring must stay untouched, and for tests.
  if (env[NO_OS_KEYRING_ENV] === "1") {
    return {
      available: false,
      backendName: "none",
      probe: { platform, safeStorageAvailable: false, hasSecretService: false },
    };
  }

  if (platform === "linux") {
    const hasDbus = Boolean(env["DBUS_SESSION_BUS_ADDRESS"]?.trim());
    if (!hasDbus) {
      return {
        available: false,
        backendName: "none",
        probe: { platform, safeStorageAvailable: false, hasSecretService: false },
      };
    }

    if (cmdExists("secret-tool")) {
      const keyring: KeyringSecretBackend = {
        getSecret(keyId: string): Buffer | null {
          const account = hashKeyAccount(keyId);
          try {
            const out = runSync(
              "secret-tool",
              ["lookup", "application", "astra-navi", "key-id", account],
              { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000, env },
            );
            if (!out.trim()) return null;
            return decodeBase64Key(out);
          } catch (error) {
            const info = extractExecErrorInfo(error);
            if (info.status === 1 && info.stderr === "" && info.stdout === "") {
              return null;
            }
            throw new Error(
              `Linux Secret Service lookup failed (${info.stderr || (error instanceof Error ? error.message : String(error))}).`,
              { cause: error },
            );
          }
        },
        setSecret(keyId: string, secret: Buffer): void {
          if (secret.length !== KEY_LENGTH) {
            throw new Error(`OS keyring secret must be ${KEY_LENGTH} bytes.`);
          }
          const account = hashKeyAccount(keyId);
          runSync(
            "secret-tool",
            ["store", "--label=Astra Navi Key", "application", "astra-navi", "key-id", account],
            {
              encoding: "utf8",
              input: secret.toString("base64"),
              stdio: ["pipe", "ignore", "pipe"],
              timeout: 5000,
              env,
            },
          );
        },
      };
      return {
        available: true,
        backendName: "secret-tool",
        keyring,
        probe: { platform, safeStorageAvailable: true, hasSecretService: true },
      };
    }

    if (cmdExists("kwallet-query")) {
      const keyring: KeyringSecretBackend = {
        getSecret(keyId: string): Buffer | null {
          const account = hashKeyAccount(keyId);
          try {
            const out = runSync(
              "kwallet-query",
              ["-r", account, "kdewallet", "-f", "astra-navi"],
              { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000, env },
            );
            if (!out.trim()) return null;
            return decodeBase64Key(out);
          } catch (error) {
            const info = extractExecErrorInfo(error);
            const combined = `${info.stderr} ${info.stdout}`.toLowerCase();
            if (
              info.status === 1 &&
              (combined === " " ||
                combined.includes("failed to read") ||
                combined.includes("does not exist"))
            ) {
              return null;
            }
            throw new Error(
              `KWallet lookup failed (${info.stderr || (error instanceof Error ? error.message : String(error))}).`,
              { cause: error },
            );
          }
        },
        setSecret(keyId: string, secret: Buffer): void {
          if (secret.length !== KEY_LENGTH) {
            throw new Error(`OS keyring secret must be ${KEY_LENGTH} bytes.`);
          }
          const account = hashKeyAccount(keyId);
          runSync("kwallet-query", ["-w", account, "kdewallet", "-f", "astra-navi"], {
            encoding: "utf8",
            input: secret.toString("base64"),
            stdio: ["pipe", "ignore", "pipe"],
            timeout: 5000,
            env,
          });
        },
      };
      return {
        available: true,
        backendName: "kwallet-query",
        keyring,
        probe: { platform, safeStorageAvailable: true, hasSecretService: true },
      };
    }

    return {
      available: false,
      backendName: "none",
      probe: { platform, safeStorageAvailable: false, hasSecretService: false },
    };
  }

  if (platform === "darwin") {
    const securityBin = fileExists("/usr/bin/security") ? "/usr/bin/security" : "security";
    if (!fileExists("/usr/bin/security") && !cmdExists("security")) {
      return {
        available: false,
        backendName: "none",
        probe: { platform, safeStorageAvailable: false },
      };
    }
    const keyring: KeyringSecretBackend = {
      getSecret(keyId: string): Buffer | null {
        const account = hashKeyAccount(keyId);
        try {
          const out = runSync(
            securityBin,
            ["find-generic-password", "-s", "astra-navi", "-a", account, "-w"],
            { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 5000, env },
          );
          if (!out.trim()) return null;
          return decodeBase64Key(out);
        } catch (error) {
          const info = extractExecErrorInfo(error);
          if (
            info.status === 44 ||
            /could not be found in the keychain/i.test(info.stderr)
          ) {
            return null;
          }
          throw new Error(
            `macOS Keychain lookup failed (${info.stderr || (error instanceof Error ? error.message : String(error))}).`,
            { cause: error },
          );
        }
      },
      setSecret(keyId: string, secret: Buffer): void {
        if (secret.length !== KEY_LENGTH) {
          throw new Error(`OS keyring secret must be ${KEY_LENGTH} bytes.`);
        }
        const account = hashKeyAccount(keyId);
        const secretB64 = secret.toString("base64");
        runSync(securityBin, ["-i"], {
          encoding: "utf8",
          input: `add-generic-password -U -s astra-navi -a ${account} -w ${secretB64}\n`,
          stdio: ["pipe", "ignore", "pipe"],
          timeout: 5000,
          env,
        });
      },
    };
    return {
      available: true,
      backendName: "macos-keychain",
      keyring,
      probe: { platform, safeStorageAvailable: true },
    };
  }

  if (platform === "win32") {
    const systemRoot = env["SystemRoot"]?.trim() || "C:\\Windows";
    const psDefault = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const psBin = fileExists(psDefault)
      ? psDefault
      : cmdExists("powershell.exe")
        ? "powershell.exe"
        : null;
    if (!psBin) {
      return {
        available: false,
        backendName: "none",
        probe: { platform, safeStorageAvailable: false },
      };
    }
    const localAppData = env["LOCALAPPDATA"]?.trim() || join(homedir(), "AppData", "Local");
    const keystoreDir = join(localAppData, "astra-navi", "keystore");

    const keyring: KeyringSecretBackend = {
      getSecret(keyId: string): Buffer | null {
        const blobPath = join(keystoreDir, `${hashKeyAccount(keyId)}.dpapi`);
        if (!fileExists(blobPath)) return null;
        const pathB64 = Buffer.from(blobPath, "utf8").toString("base64");
        const script = [
          "$ErrorActionPreference = 'Stop'",
          "Add-Type -AssemblyName System.Security",
          `$p = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${pathB64}'))`,
          "$enc = [System.IO.File]::ReadAllBytes($p)",
          "$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
          "[System.Console]::Out.Write([System.Convert]::ToBase64String($dec))",
        ].join("\n");
        const out = runSync(psBin, ["-NoProfile", "-NonInteractive", "-Command", "-"], {
          encoding: "utf8",
          input: script,
          stdio: ["pipe", "pipe", "pipe"],
          timeout: 10_000,
          env,
        });
        return decodeBase64Key(out);
      },
      setSecret(keyId: string, secret: Buffer): void {
        if (secret.length !== KEY_LENGTH) {
          throw new Error(`OS keyring secret must be ${KEY_LENGTH} bytes.`);
        }
        mkdirSync(keystoreDir, { recursive: true, mode: 0o700 });
        const blobPath = join(keystoreDir, `${hashKeyAccount(keyId)}.dpapi`);
        const pathB64 = Buffer.from(blobPath, "utf8").toString("base64");
        const secretB64 = secret.toString("base64");
        const script = [
          "$ErrorActionPreference = 'Stop'",
          "Add-Type -AssemblyName System.Security",
          `$p = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${pathB64}'))`,
          `$raw = [System.Convert]::FromBase64String('${secretB64}')`,
          "$enc = [System.Security.Cryptography.ProtectedData]::Protect($raw, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
          "$tmp = \"$p.\" + [System.Guid]::NewGuid().ToString('N') + '.tmp'",
          "[System.IO.File]::WriteAllBytes($tmp, $enc)",
          "Move-Item -LiteralPath $tmp -Destination $p -Force",
        ].join("\n");
        runSync(psBin, ["-NoProfile", "-NonInteractive", "-Command", "-"], {
          encoding: "utf8",
          input: script,
          stdio: ["pipe", "ignore", "pipe"],
          timeout: 10_000,
          env,
        });
      },
    };
    return {
      available: true,
      backendName: "windows-dpapi",
      keyring,
      probe: { platform, safeStorageAvailable: true },
    };
  }

  return {
    available: false,
    backendName: "none",
    probe: { platform, safeStorageAvailable: false, hasSecretService: false },
  };
}

/** The variable her data's passphrase can be given in. */
export const PASSPHRASE_ENV = "ASTRA_NAVI_PASSPHRASE";

let heldPassphrase: string | undefined;

/**
 * Takes `ASTRA_NAVI_PASSPHRASE` out of this process's environment and keeps it here, so that
 * no program this one starts (her commands, the model and voice servers, anything else) is
 * handed the key to her data. Each program of hers calls it first thing, and
 * `resolveDefaultEncryptedStoreOptions` reads it from here afterwards.
 *
 * What this cannot do: the kernel keeps the environment a process was started with, so a
 * program running under the same account can still read it in `/proc/<pid>/environ` of this
 * process or of the shell that set it. Her commands that read there are asked about first.
 */
export function holdPassphraseOutOfEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  const value = env[PASSPHRASE_ENV];
  if (value === undefined) return;
  heldPassphrase = value;
  Reflect.deleteProperty(env, PASSPHRASE_ENV);
}

/** What a program of hers that has to open her data (the background service) is started with. */
export function heldPassphraseForOwnProgram(): Record<string, string> {
  return heldPassphrase === undefined ? {} : { [PASSPHRASE_ENV]: heldPassphrase };
}

export interface ResolveDefaultEncryptedStoreInput {
  dataDir: string;
  keyring?: KeyringSecretBackend;
  secretBackend?: LocalSecretBackendProbe;
  passphrase?: string;
  env?: NodeJS.ProcessEnv;
  osKeyringFactory?: () => OsKeyringProbeResult;
}

/** Data folders already told that the passphrase they were given was not used (once each). */
const toldPassphraseUnused = new Set<string>();

/**
 * The keyring a start can open her data with: the one handed in when it is usable, or, when
 * none was handed in, the OS keyring if one is there (`createOsKeyringBackend`). Null when
 * there is none, or the one handed in cannot be used (Chromium's `basic_text`).
 */
function usableKeyringFor(
  options: ResolveDefaultEncryptedStoreInput,
  env: NodeJS.ProcessEnv,
): { keyring: KeyringSecretBackend; probe: LocalSecretBackendProbe } | null {
  if (options.keyring !== undefined) {
    const probe = options.secretBackend ?? {
      platform: process.platform,
      safeStorageAvailable: true,
      hasSecretService: true,
    };
    return resolveLocalSecretBackend(probe).backend === "os-keyring"
      ? { keyring: options.keyring, probe }
      : null;
  }
  const os = (options.osKeyringFactory ?? (() => createOsKeyringBackend({ env })))();
  return os.available && os.keyring ? { keyring: os.keyring, probe: os.probe } : null;
}

/**
 * Resolves `EncryptedStoreOptions` for runtime entry points (`AstraDaemon`, `LocalApiServer`,
 * `McpServer`) from an explicit passphrase, Electron `safeStorage` / injected keyring,
 * `ASTRA_NAVI_PASSPHRASE`, or the headless OS keychain. Never defaults to sibling `.memory.key`
 * and never falls back to a static key.
 *
 * A set `ASTRA_NAVI_PASSPHRASE` wins over a keyring that cannot be used (Linux with only
 * Chromium's `basic_text` store), and over any keyring once the data dir has something the
 * passphrase opens (a passphrase slot, or the recovery passphrase set in Settings), so
 * installing a Secret Service later does not lock passphrase data out, and a keyring that is
 * gone or locked does not lock out data that also has a passphrase.
 *
 * Data whose key only the OS keyring and the recovery key hold has nothing a passphrase can
 * open. A set passphrase is then not used and not tried as something else: with a usable
 * keyring the data opens with it and this says, once, that the passphrase was not used;
 * without one, the store refuses with a message saying the data has no passphrase.
 */
export function resolveDefaultEncryptedStoreOptions(
  options: ResolveDefaultEncryptedStoreInput,
): EncryptedStoreOptions {
  const env = options.env ?? process.env;
  const envPassphrase =
    env[PASSPHRASE_ENV] ?? (options.env === undefined ? heldPassphrase : undefined);
  const validEnvPassphrase =
    typeof envPassphrase === "string" && envPassphrase.trim().length > 0 ? envPassphrase : undefined;

  if (options.passphrase !== undefined) {
    return {
      dataDir: options.dataDir,
      passphrase: options.passphrase,
      ...(options.secretBackend ? { secretBackend: options.secretBackend } : {}),
    };
  }

  const suppliedKeyringUsable =
    options.keyring !== undefined &&
    (options.secretBackend === undefined ||
      resolveLocalSecretBackend(options.secretBackend).backend === "os-keyring");
  const passphraseOpens = validEnvPassphrase ? whatAPassphraseOpens(options.dataDir) : "unset";
  if (validEnvPassphrase && passphraseOpens === "passphrase-slot") {
    return {
      dataDir: options.dataDir,
      passphrase: validEnvPassphrase,
      ...(options.secretBackend ? { secretBackend: options.secretBackend } : {}),
    };
  }
  if (
    validEnvPassphrase &&
    (passphraseOpens === "recovery-passphrase" || passphraseOpens === "nothing")
  ) {
    // Data whose key the keyring keeps. The passphrase is used where it opens something (the
    // recovery passphrase); otherwise a usable keyring opens it, and that is said once.
    const usable = usableKeyringFor(options, env);
    if (
      usable === null ||
      (passphraseOpens === "recovery-passphrase" &&
        recoveryPassphraseOpens(options.dataDir, validEnvPassphrase))
    ) {
      // With no keyring, a passphrase that opens nothing is refused by the store, which says
      // plainly why (`noPassphraseMessage`), or that it is not the recovery passphrase.
      return {
        dataDir: options.dataDir,
        passphrase: validEnvPassphrase,
        ...(options.secretBackend ? { secretBackend: options.secretBackend } : {}),
      };
    }
    const told = resolvePath(options.dataDir);
    if (!toldPassphraseUnused.has(told)) {
      toldPassphraseUnused.add(told);
      // No path: this goes to logs.
      console.warn(
        passphraseOpens === "nothing"
          ? `[encrypted-store] ${PASSPHRASE_ENV} is set, but her data has no passphrase: it was opened with the OS keyring, and the passphrase was not used.`
          : `[encrypted-store] ${PASSPHRASE_ENV} is set, but it is not her data's recovery passphrase: her data was opened with the OS keyring, and the passphrase was not used.`,
      );
    }
    return { dataDir: options.dataDir, keyring: usable.keyring, secretBackend: usable.probe };
  }
  if (validEnvPassphrase && (!suppliedKeyringUsable || hasPassphraseKeySlot(options.dataDir))) {
    return {
      dataDir: options.dataDir,
      passphrase: validEnvPassphrase,
      ...(options.secretBackend ? { secretBackend: options.secretBackend } : {}),
    };
  }

  if (options.keyring) {
    const probe = options.secretBackend ?? {
      platform: process.platform,
      safeStorageAvailable: true,
      hasSecretService: true,
    };
    return {
      dataDir: options.dataDir,
      keyring: options.keyring,
      secretBackend: probe,
    };
  }

  if (
    options.secretBackend !== undefined &&
    resolveLocalSecretBackend(options.secretBackend).backend !== "os-keyring"
  ) {
    return {
      dataDir: options.dataDir,
      secretBackend: options.secretBackend,
    };
  }

  if (validEnvPassphrase) {
    return {
      dataDir: options.dataDir,
      passphrase: validEnvPassphrase,
      ...(options.secretBackend ? { secretBackend: options.secretBackend } : {}),
    };
  }

  const osProbe = (options.osKeyringFactory ?? (() => createOsKeyringBackend({ env })))();
  if (osProbe.available && osProbe.keyring) {
    return {
      dataDir: options.dataDir,
      keyring: osProbe.keyring,
      secretBackend: osProbe.probe,
    };
  }

  return {
    dataDir: options.dataDir,
    secretBackend: options.secretBackend ?? osProbe.probe,
  };
}
