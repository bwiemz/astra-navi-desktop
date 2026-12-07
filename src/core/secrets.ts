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
import { windowsSystemProgram } from "./windowsPrograms.ts";

export const PRIVATE_KEY_HEADER_RE =
  /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----/g;
export const PRIVATE_KEY_HEADER_TEST_RE =
  /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----/;
export const PRIVATE_KEY_END_TEST_RE =
  /-----END [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----/;
export const PRIVATE_KEY_TRUNCATED_RE =
  /-----BEGIN [A-Z0-9 -]{0,40}PRIVATE KEY[A-Z0-9 -]{0,40}-----[\s\S]{0,4000}/g;

/** What a hidden value is replaced with. */
const HIDDEN = "[hidden]";

/** A private key block found in a text: where its header starts and ends, and where it ends. */
export interface PrivateKeyBlock {
  start: number;
  headerEnd: number;
  /** After the first end line that follows the header; null when no end line follows it. */
  end: number | null;
}

/**
 * The private key blocks in `text`, in one pass: each header, with the first end line after
 * it. A header inside a block is part of that block. The blocks with an end are the ones a
 * pattern `-----BEGIN …-----[\s\S]*?-----END …-----` finds, but such a pattern looks for an
 * end from every header to the end of the text, which over many headers with no end takes
 * time growing with the square of the text; here, once no end is found after a point, none
 * is looked for again.
 */
export function findPrivateKeyBlocks(text: string): PrivateKeyBlock[] {
  const header = new RegExp(PRIVATE_KEY_HEADER_RE.source, "g");
  const endLine = new RegExp(PRIVATE_KEY_END_TEST_RE.source, "g");
  const blocks: PrivateKeyBlock[] = [];
  let noEndFrom = Number.POSITIVE_INFINITY;
  for (let found = header.exec(text); found !== null; found = header.exec(text)) {
    const headerEnd = found.index + found[0].length;
    // The end line is looked for from inside the header: the header pattern's last part can
    // run on into the end line of a key written on one line ("-----BEGIN … KEY-----ABC-----END
    // … KEY-----"), and that end line is this key's.
    const searchFrom = found.index + "-----BEGIN".length;
    let end: number | null = null;
    if (searchFrom < noEndFrom) {
      endLine.lastIndex = searchFrom;
      const closing = endLine.exec(text);
      if (closing) end = Math.max(headerEnd, closing.index + closing[0].length);
      else noEndFrom = searchFrom;
    }
    blocks.push({ start: found.index, headerEnd, end });
    if (end !== null) header.lastIndex = end;
  }
  return blocks;
}

/**
 * Every private key block in `text` replaced with `replacement`, in one pass
 * (`findPrivateKeyBlocks`). A header with no end line after it (a key pasted cut short) is
 * taken out with everything after it to the end of the text: where its key lines stop cannot
 * be told safely (trailing spaces, blank lines and "Proc-Type:" fields all occur in keys, and a
 * line of plain letters reads as base64), so this fails closed.
 */
export function hidePrivateKeyBlocks(text: string, replacement = "[redacted-private-key]"): string {
  let out = "";
  let at = 0;
  for (const block of findPrivateKeyBlocks(text)) {
    if (block.start < at) continue;
    out += `${text.slice(at, block.start)}${replacement}`;
    at = block.end ?? text.length;
  }
  return at === 0 ? text : `${out}${text.slice(at)}`;
}

/**
 * `text.replace(pattern, replacement)` for a pattern every match of which ends with `closer`
 * (a tag's `>`, a bracket's `]`), run only up to the last `closer`. No match can end after it,
 * and there a pattern such as `<system\b[^>]*>` would read to the end of the text from every
 * opener (`<system<system<system…`), in time growing with the square of the text.
 */
export function replaceBeforeLastCloser(
  text: string,
  pattern: RegExp,
  closer: string,
  replacement: string,
): string {
  const last = text.lastIndexOf(closer);
  if (last < 0) return text;
  const upTo = last + closer.length;
  return `${text.slice(0, upTo).replace(pattern, replacement)}${text.slice(upTo)}`;
}

/** A word in a name that makes it a secret's wherever it stands: `PGPASSWORD`, `dbPassword`. */
const SECRET_WORD_IN_NAME =
  /pass(?:word|wd|phrase|code)|secret(?!ar|ion)|token(?!s$|iz)|credential/;
/** Whole parts of a name that make it a secret's: `db_pass`, `MYSQL_PWD`, `auth`. */
const SECRET_NAME_PARTS = new Set([
  "pass",
  "pwd",
  "pw",
  "auth",
  "authorization",
  "creds",
  "apikey",
  "storepass",
  "keypass",
  "srcstorepass",
  "deststorepass",
  "srckeypass",
  "destkeypass",
]);
/** What a key is for when its name makes it a secret: `api_key`, `AccountKey`, `ssh-key`. */
const SECRET_KEY_KINDS = new Set([
  "api",
  "access",
  "secret",
  "private",
  "account",
  "master",
  "signing",
  "encryption",
  "shared",
  "client",
  "app",
  "consumer",
  "license",
  "licence",
  "storage",
  "subscription",
  "session",
  "webhook",
  "deploy",
  "ssh",
  "gpg",
  "pgp",
  "sas",
  "service",
  "admin",
  "root",
  "hmac",
  "jwt",
  "aes",
  "rsa",
  "auth",
]);
/** The last part of a name that says something about a secret, not the secret: `token_type`. */
const ABOUT_A_SECRET = new Set([
  "type",
  "types",
  "count",
  "limit",
  "limits",
  "budget",
  "usage",
  "length",
  "len",
  "size",
  "ttl",
  "expiry",
  "expires",
  "url",
  "uri",
  "endpoint",
  "file",
  "path",
  "dir",
  "name",
  "hint",
  "policy",
  "prompt",
  "label",
  "enabled",
  "required",
  "min",
  "max",
]);
/** Names in a URL's query that carry a secret though they say little: `?key=`, `&sig=`. */
const SECRET_QUERY_NAMES = new Set(["key", "sig", "signature", "code_verifier"]);

/** The parts of a name, lower-cased: `dbPassword` is db, password; `X-Amz-Signature` x, amz, signature. */
function nameParts(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part.length > 0);
}

/**
 * Whether `name` names a credential: `DB_PASSWORD`, `client_secret`, `AccountKey`,
 * `x-api-key`, `GITHUB_TOKEN`; in a URL's query also `key` and `sig`. Not `author`, `passed`,
 * `max_tokens`, `secretary`, `primary_key`, or the shell's working folder: `PWD` (or `OLDPWD`)
 * whose value, as `valueStart` shows its first characters, is a path.
 */
function namesASecret(name: string, valueStart: string, inQuery: boolean): boolean {
  const parts = nameParts(name);
  const last = parts.at(-1);
  if (last === undefined) return false;
  if (/^(?:old)?pwd$/i.test(name) && /^["']?[/~]/.test(valueStart)) return false;
  if (parts.length > 1 && ABOUT_A_SECRET.has(last)) return false;
  if (inQuery && (SECRET_QUERY_NAMES.has(last) || parts.includes("signature"))) return true;
  return parts.some((part, i) => {
    if (SECRET_WORD_IN_NAME.test(part) || SECRET_NAME_PARTS.has(part)) return true;
    const keyOf = /^([a-z]+)key$/.exec(part)?.[1] ?? (part === "key" ? parts[i - 1] : undefined);
    return keyOf !== undefined && SECRET_KEY_KINDS.has(keyOf);
  });
}

/**
 * An environment variable named `…_KEY` (`STRIPE_KEY`, `MAILGUN_KEY`) whose name does not say
 * what the key is for: a credential when its value looks made by a machine, and not when it
 * reads like a word (`PRIMARY_KEY: id`, `SORT_KEY=created_at`).
 */
const UNQUALIFIED_ENV_KEY = /^[A-Z][A-Z0-9_]*_KEY$/;

/** Whether a value looks made by a machine: a digit, `+` or `=` in it, or 32 characters or more. */
function looksMachineMade(value: string): boolean {
  const core = value.replace(/^["']|["',.;:!?)]+$/g, "");
  return core.length >= 8 && (/[\d+=]/.test(core) || core.length >= 32);
}

/** A value as it was written, hidden: quotes kept so JSON stays JSON. */
function hiddenValue(value: string): string {
  if (value.startsWith('\\"')) return '\\"[hidden]\\"';
  if (value.startsWith('"')) return '"[hidden]"';
  if (value.startsWith("'")) return "'[hidden]'";
  return HIDDEN;
}

/**
 * `name=value`, `name: value`, `"name": "value"`, `name := value`, `name => value`, a name
 * written in escaped JSON (`\"password\": \"…\"`). The value is read separately
 * (`ASSIGNED_VALUE`), so text after a name that is not a secret's is looked at in turn.
 */
const ASSIGNMENT_NAME =
  /(?<![\w?&#.-])(\\?["']?)([A-Za-z_][\w.-]{0,127})\1([ \t]*(?::=|=>|={1,3}|:)[ \t]*)/g;
/**
 * The value after an assignment: quoted (closed or not, at most 2 kB), or everything up to a
 * space (a `&` or `;` in a password is hidden with the rest: `DB_PASSWORD=p&ss;word`).
 * Each alternative takes what it can and gives nothing back.
 */
const ASSIGNED_VALUE =
  /\\"(?:[^"\\\n]|\\[^"\n]){0,2048}(?:\\")?|"(?:[^"\\\n]|\\.){0,2048}"?|'(?:[^'\\\n]|\\.){0,2048}'?|\S+/y;

/** The credential after an authorization scheme's name. */
const SCHEME_CREDENTIAL = /[ \t]+\S+/y;

function hideAssignedSecrets(text: string): string {
  ASSIGNMENT_NAME.lastIndex = 0;
  let out = "";
  let at = 0;
  for (let found = ASSIGNMENT_NAME.exec(text); found !== null; found = ASSIGNMENT_NAME.exec(text)) {
    const afterName = found.index + found[0].length;
    const name = found[2] ?? "";
    // The value is read only after a secret's name, and then passed over: reading it after
    // every name would read `a=a=a=…` to its end once per name. An unqualified `…_KEY` is
    // judged by the start of its value, a bounded look.
    if (!namesASecret(name, text.slice(afterName, afterName + 2), false)) {
      if (!UNQUALIFIED_ENV_KEY.test(name)) continue;
      if (!looksMachineMade(/^\S*/.exec(text.slice(afterName, afterName + 128))?.[0] ?? "")) {
        continue;
      }
    }
    ASSIGNED_VALUE.lastIndex = afterName;
    let value = ASSIGNED_VALUE.exec(text)?.[0];
    // Nothing there, or hidden already (by the query pass: `;AccountKey=[hidden];…`).
    if (value === undefined || /^(?:\\?["'])?\[hidden\]/.test(value)) continue;
    // "Auth: Bearer x", "token = Basic x": the scheme and the credential after it.
    if (/^(?:Bearer|Basic|Digest|Token|Bot)$/i.test(value)) {
      SCHEME_CREDENTIAL.lastIndex = afterName + value.length;
      value += SCHEME_CREDENTIAL.exec(text)?.[0] ?? "";
    }
    out += `${text.slice(at, afterName)}${hiddenValue(value)}`;
    at = afterName + value.length;
    ASSIGNMENT_NAME.lastIndex = at;
  }
  return at === 0 ? text : `${out}${text.slice(at)}`;
}

/**
 * Commands whose `-p` carries the password after a space: `sshpass -p x`, `docker login -p x`.
 * The MySQL tools take it attached only (`-phunter2`): `-p 3306:3306` on a line that names a
 * `mysql` image is a port.
 */
const PASSWORD_OPTION_COMMAND = /\b(?:sshpass|(?:docker|podman|nerdctl)[ \t]+login)\b[^\n]*/g;
const MYSQL_COMMAND = /\b(?:mysql\w*|mariadb[\w-]*)\b[^\n]*/g;

/**
 * Blanks out things that look like credentials before anything is kept: a command line
 * can carry a token, and a note is replayed into future conversations and sits in a file.
 * It also guards what leaves for a cloud model (`scrubTextForCloud`) and the readable files
 * she writes (the Deck Log, research reports). Every pattern runs in time linear in the
 * text: none can backtrack over what it has already passed.
 */
export function withoutSecrets(text: string): string {
  let out = hidePrivateKeyBlocks(text);
  out = out
    // Headers: Authorization (any scheme), Proxy-Authorization, and cookies as sent.
    .replace(
      /\b((?:proxy-)?authorization)([ \t]*[:=][ \t]*)([^\r\n"']+)/gi,
      (_all, name: string, sep: string) => `${name}${sep}${HIDDEN}`,
    )
    .replace(
      /\b((?:set-)?cookie)([ \t]*:[ \t]*)[^\s=;"']+=[^\r\n"']*/gi,
      (_all, name: string, sep: string) => `${name}${sep}${HIDDEN}`,
    )
    // scheme://user:password@host, with or without a user (redis://:password@host).
    .replace(/(:\/\/[^\s/?#@:]*:)[^\s/?#]+@/g, `$1${HIDDEN}@`)
    // Password options: mysql -phunter2, sshpass -p x, curl -u user:pass, a .netrc entry.
    .replace(PASSWORD_OPTION_COMMAND, (line) =>
      line.replace(/(\s-p)([ \t]*)(?!-)\S+/g, `$1$2${HIDDEN}`),
    )
    .replace(MYSQL_COMMAND, (line) => line.replace(/(\s-p)(?![-\s])\S+/g, `$1${HIDDEN}`))
    .replace(/\bcurl\b[^\n]*/g, (line) =>
      line.replace(/(\s(?:-u|--user)(?:[ \t]+|=)?[^\s:]+:)\S+/g, `$1${HIDDEN}`),
    )
    .replace(/(\blogin\s+\S+\s+password[ \t]+)\S+/g, `$1${HIDDEN}`)
    // --password=hunter2, --password hunter2, -storepass x: an option named for a secret.
    .replace(
      /(?<![\w-])(--?)([A-Za-z][\w-]{0,63})(=|[ \t]+(?!-))(\S+)/g,
      (all, dashes: string, name: string, gap: string, value: string) =>
        namesASecret(name, value, false) ? `${dashes}${name}${gap}${HIDDEN}` : all,
    )
    // A URL's query or fragment: ?access_token=…, &key=…, &sig=…, #access_token=….
    .replace(
      /([?&#;])([A-Za-z_][\w.[\]-]{0,127})=([^\s&#"'<>;]+)/g,
      (all, sep: string, name: string, value: string) =>
        value !== HIDDEN && namesASecret(name, value, true) ? `${sep}${name}=${HIDDEN}` : all,
    );
  out = hideAssignedSecrets(out)
    // "Bearer …", "Basic …", "token …" in prose: only what looks made by a machine, so
    // "basic explanations." and "token re-issue" stay. Punctuation after it is kept.
    .replace(
      /\b(Bearer|Basic|Digest|Token)([ \t]+)([A-Za-z0-9._~+/-]+=*)/gi,
      (all, scheme: string, gap: string, value: string) => {
        const core = value.replace(/(?<![._~/-])[._~/-]+$/, "");
        return looksMachineMade(core) ? `${scheme}${gap}${HIDDEN}${value.slice(core.length)}` : all;
      },
    )
    // Token formats whose prefix says what they are.
    .replace(
      /\b(?:gh[pousr]_|github_pat_|glpat-|xox[a-z]-|xapp-|sk-ant-|sk-proj-|shp(?:at|ss|ca|pa)_|dop_v1_|astra_tok_|SG\.)[A-Za-z0-9_.-]{16,}/g,
      HIDDEN,
    )
    // Shorter prefixes that ordinary names also start with (`pk_users_id`): with a digit only.
    .replace(/\b(?:(?:sk|rk|pk)[-_]|hf_|npm_|pypi-)[A-Za-z0-9_-]{16,}/g, (all: string) =>
      /\d/.test(all) ? HIDDEN : all,
    )
    .replace(
      /\b(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AIPA|ANPA|ANVA|APKA|AROA|ASCA)[0-9A-Z]{16}\b/g,
      HIDDEN,
    )
    .replace(/\bAIza[0-9A-Za-z_-]{16,}/g, HIDDEN)
    .replace(/\bya29\.[0-9A-Za-z_-]{20,}/g, HIDDEN)
    // A JSON Web Token: header.payload.signature, the header starting {" in base64.
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, HIDDEN)
    // Forty hex digits or more, except a git object named as one ("commit 8ad1566…", a ref
    // line "<hash> refs/heads/main"), or a hash named by its algorithm ("sha256:…", "SHA-256:
    // …"). A bare "digest=" or "checksum:" may name a signature, so it is hidden.
    .replace(
      /(?<!\b(?:commit|tree|parent|object|blob) |\bsha-?(?:1|224|256|384|512)[:=] ?)\b[a-f0-9]{40,}\b(?![ \t]+(?:refs\/|HEAD\b))/gi,
      HIDDEN,
    );
  return out;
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
  /**
   * Why there is no OS keyring when one was looked for and refused (on Windows: Windows' own
   * PowerShell, which seals and opens her key, cannot be named or is not there).
   */
  reason?: string;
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
    // Her data key is sealed and opened by PowerShell, so it is handed to whichever program
    // that is: only Windows' own, by its full path under a SystemRoot that is a local folder.
    // Nothing is looked up by name in its place (see windowsPrograms.ts).
    const unavailable = (why: string): OsKeyringProbeResult => ({
      available: false,
      backendName: "none",
      probe: { platform, safeStorageAvailable: false },
      reason: `The OS keyring is unavailable on this computer (her data key is sealed through Windows' own PowerShell): ${why}`,
    });
    let psBin: string;
    try {
      psBin = windowsSystemProgram("powershell.exe", env);
    } catch (error) {
      return unavailable(error instanceof Error ? error.message : String(error));
    }
    if (!fileExists(psBin)) {
      return unavailable(
        `${psBin} is not there, and no PowerShell is looked up by name in its place.`,
      );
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

/** Zeroes a sensitive byte buffer in place (best-effort RAM scrubbing). */
export function zeroBuffer(buf: Uint8Array | Buffer | null | undefined): void {
  if (!buf || buf.byteLength === 0) return;
  buf.fill(0);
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
 * Prefer interactive IPC passphrase unlock (`auth.unlockWithPassphrase`) so the passphrase
 * never enters `/proc/<pid>/environ` in the first place.
 */
export function holdPassphraseOutOfEnvironment(env: NodeJS.ProcessEnv = process.env): void {
  const value = env[PASSPHRASE_ENV];
  if (value === undefined) return;
  heldPassphrase = value;
  Reflect.deleteProperty(env, PASSPHRASE_ENV);
}

/** Whether a process-held passphrase was captured from `ASTRA_NAVI_PASSPHRASE`. */
export function hasHeldPassphrase(): boolean {
  return typeof heldPassphrase === "string" && heldPassphrase.trim().length > 0;
}

/** Clears the process-held passphrase reference from memory. */
export function clearHeldPassphrase(): void {
  heldPassphrase = undefined;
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
  /** Optional raw 32-byte data key unlocked interactively in RAM (never via process.env). */
  key?: Buffer;
  env?: NodeJS.ProcessEnv;
  osKeyringFactory?: () => OsKeyringProbeResult;
}

/** Data folders already told that the passphrase they were given was not used (once each). */
const toldPassphraseUnused = new Set<string>();

/** Why the OS keyring was refused, as already said in the log (once each). */
const toldNoOsKeyring = new Set<string>();

/**
 * Canonical daemon-owned OS keyring probe shared by headless `AstraDaemon`, the CLI, and
 * Electron desktop (after one-time atomic migration from legacy `userData/keystore/*.safe`).
 * Logs any platform refusal reason once.
 */
export function resolveCanonicalDaemonKeyring(
  options: CreateOsKeyringOptions = {},
): OsKeyringProbeResult {
  const os = createOsKeyringBackend(options);
  if (!os.available && os.reason !== undefined && !toldNoOsKeyring.has(os.reason)) {
    toldNoOsKeyring.add(os.reason);
    console.warn(`[encrypted-store] ${os.reason}`);
  }
  return os;
}

/** The OS keyring, as `createOsKeyringBackend` finds it; when it was refused, says why, once. */
function osKeyringFor(
  options: ResolveDefaultEncryptedStoreInput,
  env: NodeJS.ProcessEnv,
): OsKeyringProbeResult {
  if (options.osKeyringFactory) {
    const os = options.osKeyringFactory();
    if (!os.available && os.reason !== undefined && !toldNoOsKeyring.has(os.reason)) {
      toldNoOsKeyring.add(os.reason);
      console.warn(`[encrypted-store] ${os.reason}`);
    }
    return os;
  }
  return resolveCanonicalDaemonKeyring({ env });
}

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
  const os = osKeyringFor(options, env);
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

  if (options.key !== undefined) {
    if (!Buffer.isBuffer(options.key) || options.key.length !== KEY_LENGTH) {
      throw new Error(`resolveDefaultEncryptedStoreOptions key must be exactly ${KEY_LENGTH} bytes.`);
    }
    return {
      dataDir: options.dataDir,
      key: Buffer.from(options.key),
      ...(options.secretBackend ? { secretBackend: options.secretBackend } : {}),
    };
  }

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

  const osProbe = osKeyringFor(options, env);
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
