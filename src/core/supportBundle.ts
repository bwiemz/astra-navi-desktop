import { isIP, isIPv6 } from "node:net";
import { homedir } from "node:os";
import type { BootstrapStatusView, HardwareRecommendationView } from "../shared/settings.ts";
import type { SelfCheckResult } from "./selfCheck.ts";
import { withoutSecrets } from "./secrets.ts";

export interface SupportBundleInput {
  appVersion: string;
  edition: string;
  platform: string;
  arch: string;
  nodeVersion: string;
  electronVersion?: string;
  desktopSessionNotice?: string | null;
  selfCheck?: SelfCheckResult | null;
  hardware?: HardwareRecommendationView | null;
  bootstrapStatus?: BootstrapStatusView | null;
  recentErrors?: readonly string[];
  settingsSummary?: {
    brain: string;
    language: string;
    voiceEngine: string;
    speak: string;
    handsOff: boolean;
    lookWithoutAsking: boolean;
    yieldToGames: boolean;
    quietInGames: boolean;
    fittingTools: boolean;
    keepTraces: boolean;
    advancedSettings: boolean;
    stationOpen: boolean;
    enabledTier10Flags: readonly string[];
  };
  /** Strict credentials (API keys, tokens, passwords, PINs): redacted at any length (>= 2), never exempted by dictionary words. */
  credentialLiterals?: readonly string[];
  /** Identifiers (hostnames, usernames, machine names, MCP HOST*): whole-token case-insensitive, skipping common dictionary words left to structural scrubbers. */
  extraSecretLiterals?: readonly string[];
  /** Legacy MCP env/header values (treated as credentials excluding obvious boolean/log-level values). */
  mcpEnvLiterals?: readonly string[];
}

export interface RedactedSupportBundle {
  schemaVersion: 1;
  generatedAt: string;
  privacyNotice: string;
  app: {
    version: string;
    edition: string;
    platform: string;
    arch: string;
    nodeVersion: string;
    electronVersion: string | null;
  };
  desktopSession: {
    notice: string | null;
  };
  hardware: HardwareRecommendationView | null;
  bootstrapStatus: BootstrapStatusView | null;
  selfCheck: {
    lines: { system: string; ok: boolean; detail: string }[];
    storage: { label: string; bytes: number; inUse?: boolean; spare?: boolean }[];
    freeBytes: number | null;
  } | null;
  settingsSummary: SupportBundleInput["settingsSummary"] | null;
  recentErrors: string[];
  redactionsApplied: number;
}

const FORBIDDEN_BUNDLE_FIELDS = [
  "conversations",
  "conversationHistory",
  "pastExchanges",
  "memory",
  "journal",
  "transcripts",
  "braveApiKey",
  "searxngUrl",
  "sshHost",
  "privateKey",
  "stationAccount",
  "password",
  "apiKey",
  "openaiApiKey",
  "anthropicApiKey",
  "geminiApiKey",
  "providers",
  "headers",
  "env",
  "credentialLiterals",
  "extraSecretLiterals",
  "mcpEnvLiterals",
] as const;

const COMMON_NON_SECRET_LITERALS = new Set([
  "true",
  "false",
  "null",
  "none",
  "info",
  "debug",
  "warn",
  "warning",
  "error",
  "trace",
  "fatal",
  "verbose",
  "silent",
  "localhost",
  "default",
  "development",
  "production",
  "staging",
  "testing",
  "local",
  "public",
  "private",
  "enabled",
  "disabled",
  "utf8",
  "utf-8",
  "ascii",
  "json",
  "text",
  "plain",
  "http",
  "https",
  "stdio",
  "status",
  "server",
  "client",
  "system",
]);

/**
 * Common English dictionary words that may appear as machine nicknames or first names
 * ("Home", "Will", "May", "Work", "Main") — left to the structural path/email/IP/URL
 * pass in Pass 1 so prose ("I will check", "at home") and paths aren't mangled.
 * Never includes short host/user identifiers like `admin`, `nas`, `pve`, or `kenji`,
 * and never includes `COMMON_NON_SECRET_LITERALS` (`true`/`info` exemptions apply to MCP env only).
 */
const COMMON_IDENTIFIER_DICTIONARY_WORDS = new Set([
  "home",
  "will",
  "may",
  "mark",
  "grace",
  "hope",
  "bill",
  "grant",
  "chase",
  "work",
  "office",
  "desk",
  "main",
  "play",
  "game",
  "media",
  "host",
  "user",
  "test",
  "dev",
  "prod",
]);

/** Non-secret MCP config env key patterns (ports, timeouts, limits, retries, region/mode/logging) — NEVER skips HOST/HOSTNAME! */
const NON_SECRET_MCP_ENV_KEY_RE =
  /^(?:PORT|.*_PORT|.*TIMEOUT.*|.*_MS|.*_SEC|.*_SECONDS|MAX_.*|MIN_.*|.*_LIMIT|.*LIMIT|RETRIES|.*_RETRIES|WORKERS|.*_WORKERS|CONCURRENCY|TZ|LANG|LC_ALL|NODE_ENV|LOG_LEVEL|DEBUG|VERBOSE|COLOR|NO_COLOR|TERM|CI|REGION|.*_REGION|ZONE|.*_ZONE|ENV|ENVIRONMENT|STAGE|MODE|FORMAT|LOCALE|LANGUAGE|ENCODING|CHARSET|THEME|PLATFORM|ARCH)$/i;

/** MCP env keys that hold host/user/endpoint identifiers (including HOST and HOSTNAME). */
const IDENTIFIER_MCP_ENV_KEY_RE =
  /(?:^|_)(?:HOST|HOSTNAME|SERVER|DOMAIN|USER|USERNAME|EMAIL|URL|URI|ENDPOINT)$/i;

/** MCP env keys that hold credentials/secrets (tokens, keys, passwords, PINs, auth headers). */
const CREDENTIAL_MCP_ENV_KEY_RE =
  /(?:^|_)(?:TOKEN|SECRET|KEY|PASS|PASSWORD|PWD|AUTH|AUTHORIZATION|CRED|CREDENTIAL|CREDENTIALS|BEARER|COOKIE|SESSION|PIN|PRIVATE|SIGNING|WEBHOOK|DSN|CERT|JWT|OAUTH|PAT|API)$/i;

/** Secret-shaped value prefixes for unlisted env keys. */
const SECRET_VALUE_PREFIX_RE = /^(?:sk-|ghp_|gho_|github_pat_|xox[baprs]-|AIza|AKIA|Bearer\s|Basic\s)/i;

/**
 * Separates MCP server headers and environment variables into `credentials` (headers, tokens,
 * passwords, PINs) and `identifiers` (HOST, HOSTNAME, *_HOST, *_USER, *_URL), while skipping
 * benign numeric/config env keys (`*_PORT`, `*TIMEOUT*`, `*_MS`, `MAX_*`, `*LIMIT*`, `REGION`)
 * and never treating short unlisted config values like `REGION=us` as unrestricted credentials.
 */
export function collectMcpRedactionLists(
  servers: readonly { headers?: Record<string, string>; env?: Record<string, string> }[],
): { credentials: string[]; identifiers: string[] } {
  const credentials: string[] = [];
  const identifiers: string[] = [];
  for (const server of servers) {
    for (const val of Object.values(server.headers ?? {})) {
      if (typeof val === "string" && val.trim().length > 0) credentials.push(val);
    }
    for (const [rawKey, val] of Object.entries(server.env ?? {})) {
      if (typeof val !== "string") continue;
      const trimmedVal = val.trim();
      if (trimmedVal.length === 0) continue;
      const key = rawKey.trim();
      if (NON_SECRET_MCP_ENV_KEY_RE.test(key)) continue;
      if (IDENTIFIER_MCP_ENV_KEY_RE.test(key)) {
        identifiers.push(trimmedVal);
      } else if (CREDENTIAL_MCP_ENV_KEY_RE.test(key)) {
        credentials.push(trimmedVal);
      } else if (trimmedVal.length >= 12 || SECRET_VALUE_PREFIX_RE.test(trimmedVal)) {
        credentials.push(trimmedVal);
      } else if (
        trimmedVal.length >= 3 &&
        !COMMON_IDENTIFIER_DICTIONARY_WORDS.has(trimmedVal.toLowerCase())
      ) {
        identifiers.push(trimmedVal);
      }
    }
  }
  return { credentials, identifiers };
}

/** Backwards-compatible wrapper returning all MCP secrets (credentials + host/user identifiers) except non-secret config keys. */
export function collectMcpEnvSecrets(
  servers: readonly { headers?: Record<string, string>; env?: Record<string, string> }[],
): string[] {
  const { credentials, identifiers } = collectMcpRedactionLists(servers);
  return [...credentials, ...identifiers];
}

export interface ConfigRedactionSource {
  search?: { braveApiKey?: string | null; searxngUrl?: string | null };
  inference?: { apiKey?: string | null; baseUrl?: string | null };
  providers?: {
    openai?: { apiKey?: string | null; baseUrl?: string | null };
    anthropic?: { apiKey?: string | null; baseUrl?: string | null };
    gemini?: { apiKey?: string | null; baseUrl?: string | null };
  };
  routing?: {
    bindings?: Record<string, { baseUrl?: string | null }>;
  };
  agenda?: {
    calendars?: readonly { source?: string | null }[];
  };
  fleet?: {
    machines?: readonly { name?: string | null; host?: string | null; user?: string | null }[];
  };
  wave2?: {
    lanPeers?: readonly { id?: string | null; label?: string | null; endpoint?: string | null }[];
  };
  mcp?: {
    servers?: readonly {
      url?: string | null;
      headers?: Record<string, string>;
      env?: Record<string, string>;
    }[];
  };
}

/**
 * Collects ALL provider keys, search/inference secrets, MCP secrets, and custom endpoints/identifiers
 * from config for redaction in support bundles and AI incident reports (F05b).
 */
export function collectConfigRedactionLists(
  config: ConfigRedactionSource,
  options: { stationUsername?: string | null } = {},
): { credentials: string[]; mcpCredentials: string[]; identifiers: string[] } {
  const mcpServers = config.mcp?.servers ?? [];
  const mcpRedaction = collectMcpRedactionLists(mcpServers);

  const nonEmpty = (values: readonly (string | null | undefined)[]): string[] =>
    values
      .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
      .map((entry) => entry.trim());

  const credentials = nonEmpty([
    config.search?.braveApiKey,
    config.inference?.apiKey,
    config.providers?.openai?.apiKey,
    config.providers?.anthropic?.apiKey,
    config.providers?.gemini?.apiKey,
  ]);

  const rawIdentifiers = nonEmpty([
    config.search?.searxngUrl,
    config.inference?.baseUrl,
    config.providers?.openai?.baseUrl,
    config.providers?.anthropic?.baseUrl,
    config.providers?.gemini?.baseUrl,
    ...Object.values(config.routing?.bindings ?? {}).map((b) => b?.baseUrl),
    ...(config.agenda?.calendars ?? []).map((c) => c?.source),
    ...mcpServers.map((s) => s?.url),
    ...(config.wave2?.lanPeers ?? []).flatMap((p) => [p?.id, p?.label, p?.endpoint]),
    options.stationUsername,
    ...(config.fleet?.machines ?? []).flatMap((m) => [m?.name, m?.host, m?.user]),
    ...mcpRedaction.identifiers,
  ]);

  // Also include userinfo-stripped URLs, origin+pathname, origin, and non-loopback host/path
  // variants so Pass 1 URL/userinfo/query stripping or embedded secrets cannot leave private
  // hosts or paths exposed.
  const identifiers: string[] = [];
  const seenId = new Set<string>();
  const addId = (val: string): void => {
    if (!val || seenId.has(val)) return;
    seenId.add(val);
    identifiers.push(val);
  };
  const isLoopbackHostname = (host: string): boolean => {
    const h = host.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h === "0.0.0.0";
  };
  for (const item of rawIdentifiers) {
    addId(item);
    if (/^https?:\/\//i.test(item)) {
      try {
        const parsed = new URL(item);
        if (parsed.password) {
          credentials.push(parsed.password);
          try {
            const decodedPw = decodeURIComponent(parsed.password);
            if (decodedPw && decodedPw !== parsed.password) credentials.push(decodedPw);
          } catch {
            // Keep raw password if percent-decoding fails.
          }
        }
        const stripped = new URL(parsed.toString());
        stripped.username = "";
        stripped.password = "";
        const strippedStr = stripped.toString();
        if (strippedStr && strippedStr !== item) addId(strippedStr);
        const withoutQuery = `${parsed.origin}${parsed.pathname}`;
        if (withoutQuery && withoutQuery !== item) addId(withoutQuery);
        if (parsed.origin && parsed.origin !== item) addId(parsed.origin);
        if (!isLoopbackHostname(parsed.hostname)) {
          if (parsed.pathname && parsed.pathname !== "/") {
            addId(`${parsed.host}${parsed.pathname}`);
          }
          if (parsed.host) addId(parsed.host);
          if (parsed.hostname && !COMMON_IDENTIFIER_DICTIONARY_WORDS.has(parsed.hostname.toLowerCase())) {
            addId(parsed.hostname);
          }
        }
      } catch {
        // Not a parseable URL; keep raw item.
      }
    }
  }

  return {
    credentials,
    mcpCredentials: nonEmpty(mcpRedaction.credentials),
    identifiers,
  };
}

function escapeRegexLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function shouldRedactCredentialLiteral(secret: string): boolean {
  if (secret.length < 2) return false;
  if (COMMON_NON_SECRET_LITERALS.has(secret.toLowerCase())) return false;
  return true;
}

function shouldRedactIdentifierLiteral(secret: string): boolean {
  if (secret.length < 2) return false;
  if (COMMON_IDENTIFIER_DICTIONARY_WORDS.has(secret.toLowerCase())) return false;
  return true;
}

/** Scrubs credentials, API keys (`AIza`, `AKIA`/`ASIA`, `sk-`, etc.), and PEM private keys without altering benign paths or recipient addresses. */
export function scrubCredentialTokens(text: string): string {
  return withoutSecrets(text)
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
      "[redacted-private-key]",
    )
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{0,4000}/g, "[redacted-private-key]")
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[redacted-api-key]")
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted-aws-key]");
}

/**
 * Redacts text in three strictly separated passes by type:
 * 1. **Structural scrubbers FIRST:** API token shapes, private/SSH keys, OS user paths
 *    (`/home/<user>`, `/Users/<user>`, `C:\Users\<user>`), emails, URLs with credentials/queries,
 *    IPv4, and IPv6 addresses — so literal names like `"Home"` or `"kenji"` can NEVER break path
 *    or email scrubbers.
 * 2. **Credentials ALWAYS (any length >= 2, longest-first, case-insensitive):** API keys, tokens,
 *    passwords, PINs (including 4-digit MCP PINs).
 * 3. **Identifiers (longest-first, case-insensitive, whole-token for `< 16`-char alphanumerics):**
 *    hostnames (`nas.tail1234.ts.net`, `homeassistant.tail9f3k.ts.net`, `pve.home.arpa`),
 *    usernames (`admin`, `kenji`), machine names (`nas`, `pve`, `kenjis-nas`), skipping common
 *    English dictionary words (`home`, `will`, `may`) that are already covered structurally.
 */
export function redactSupportText(
  text: string,
  identifierSecrets: readonly string[] = [],
  credentialSecrets: readonly string[] = [],
  strictCredentialSecrets: readonly string[] = [],
): { text: string; count: number } {
  let out = text;
  let count = 0;

  const replaceCount = (pattern: RegExp, replacement: string | ((m: string, ...args: string[]) => string)): void => {
    const next =
      typeof replacement === "string"
        ? out.replace(pattern, replacement)
        : out.replace(pattern, replacement);
    if (next !== out) {
      count += 1;
      out = next;
    }
  };

  // --- Helper for longest-first literal redaction ---
  const dedupeLongestFirst = (
    rawList: readonly string[],
    predicate: (s: string) => boolean,
  ): string[] => {
    const seenExact = new Set<string>();
    const ordered: string[] = [];
    for (const raw of rawList) {
      const secret = raw.trim();
      if (!predicate(secret)) continue;
      if (seenExact.has(secret)) continue;
      seenExact.add(secret);
      ordered.push(secret);
    }
    ordered.sort((a, b) => {
      if (b.length !== a.length) return b.length - a.length;
      const aPlain = /^[A-Za-z0-9_.-]+$/.test(a) ? 0 : 1;
      const bPlain = /^[A-Za-z0-9_.-]+$/.test(b) ? 0 : 1;
      return aPlain - bPlain;
    });
    return ordered;
  };

  const scrubOrderedLiterals = (ordered: readonly string[]): void => {
    for (const secret of ordered) {
      if (secret.length < 16 && /^[A-Za-z0-9_]+$/.test(secret)) {
        replaceCount(
          new RegExp(`(?<![A-Za-z0-9_])${escapeRegexLiteral(secret)}(?![A-Za-z0-9_])`, "gi"),
          "[redacted]",
        );
      } else {
        replaceCount(new RegExp(escapeRegexLiteral(secret), "gi"), "[redacted]");
      }
    }
  };

  // Build combined longest-first literal list across strict credentials, non-exempt MCP credentials,
  // and non-dictionary identifiers so short credentials (e.g. "nas") never fracture longer URLs/FQDNs.
  const combinedRaw = [
    ...strictCredentialSecrets.map((s) => s.trim()).filter((s) => s.length >= 2),
    ...credentialSecrets.map((s) => s.trim()).filter(shouldRedactCredentialLiteral),
    ...identifierSecrets.map((s) => s.trim()).filter(shouldRedactIdentifierLiteral),
  ];
  const seenLowerCombined = new Set<string>();
  const combinedOrdered = dedupeLongestFirst(combinedRaw, (s) => s.length >= 2).filter((secret) => {
    const lower = secret.toLowerCase();
    if (seenLowerCombined.has(lower)) return false;
    seenLowerCombined.add(lower);
    return true;
  });

  // Pass 0: Configured literals containing URL/query/assignment/special characters (anything outside
  // [A-Za-z0-9_.-]), non-IP domain/host/hyphenated literals containing `.` or `-`, and any longer
  // literals overlapping tokens of special-character literals MUST all run together longest-first
  // BEFORE `withoutSecrets` and Pass 1 URL/query scrubbers so embedded `user:pass@`, `token=...`,
  // and `?` inside API keys/URLs never fracture longer FQDNs/hostnames (e.g. `user@priv` vs
  // `priv-host.internal`), while plain usernames/IPs still defer to Pass 1 structural scrubbers.
  const specialTokenPairs: [string, number][] = [];
  for (const s of combinedOrdered) {
    if (!/^[A-Za-z0-9_.-]+$/.test(s)) {
      for (const tok of s.toLowerCase().split(/[^a-z0-9_]+/)) {
        if (tok.length >= 3) {
          specialTokenPairs.push([tok, s.length]);
        }
      }
    }
  }
  const isPreStructuralLiteral = (s: string): boolean => {
    if (!/^[A-Za-z0-9_.-]+$/.test(s)) return true;
    if (/[.-]/.test(s) && isIP(s) === 0) return true;
    const lower = s.toLowerCase();
    return specialTokenPairs.some(([tok, spLen]) => s.length >= spLen && lower.includes(tok));
  };
  const preStructuralLiterals = combinedOrdered.filter(isPreStructuralLiteral);
  const postStructuralLiterals = combinedOrdered.filter((s) => !isPreStructuralLiteral(s));

  scrubOrderedLiterals(preStructuralLiterals);

  const afterWithoutSecrets = withoutSecrets(out);
  if (afterWithoutSecrets !== out) {
    count += 1;
    out = afterWithoutSecrets;
  }

  // --- Pass 1: Structural scrubbers (paths, keys, emails, URLs, IPv4, IPv6) ---
  const currentHome = homedir();
  if (currentHome && currentHome.length > 1 && out.includes(currentHome)) {
    out = out.split(currentHome).join("~");
    count += 1;
  }

  // PEM private key blocks, cloud API keys (Google AIza / AWS AKIA/ASIA), and OpenSSH public keys / host fingerprints
  replaceCount(
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    "[redacted-private-key]",
  );
  replaceCount(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{0,4000}/g, "[redacted-private-key]");
  replaceCount(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[redacted-api-key]");
  replaceCount(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted-aws-key]");
  replaceCount(/ssh-(?:ed25519|rsa|ecdsa)\s+[A-Za-z0-9+/=]{16,}(?:\s+\S+)?/g, "[redacted-ssh-key]");
  replaceCount(/SHA256:[A-Za-z0-9+/=]{16,}/g, "SHA256:[redacted]");

  // Windows and POSIX user profile paths (MUST run before literal pass so machine "Home" never breaks `/home/alice`;
  // negative lookbehind `(?<![A-Za-z0-9_/])` avoids matching `http://home/api` as `/home/<user>`).
  replaceCount(/[A-Za-z]:\\Users\\[^\\\s"':]+/gi, "C:\\Users\\[user]");
  replaceCount(/[A-Za-z]:\/Users\/[^/\s"':]+/gi, "C:/Users/[user]");
  replaceCount(/(?<![A-Za-z0-9_/])\/home\/[^/\s"':]+/g, "/home/[user]");
  replaceCount(/(?<![A-Za-z0-9_/])\/Users\/[^/\s"':]+/g, "/Users/[user]");

  // user@host / emails (MUST run before literal pass so "kenji" never leaves `[redacted]@Example.com`)
  replaceCount(/\b[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b/g, "[redacted-email]");
  replaceCount(
    /\b[A-Za-z0-9._-]+@(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g,
    "[redacted-ssh-target]",
  );

  // Embedded credentials and query parameters on HTTP(S) URLs
  replaceCount(/(https?:\/\/)[^/\s@"'#?]+@/gi, "$1[redacted]@");
  replaceCount(/(https?:\/\/[^\s"'?#]+)\?[^\s"'#]+/gi, "$1?[redacted-query]");

  // IPv6 addresses validated with `net.isIPv6()` (runs BEFORE IPv4 so `::ffff:192.168.1.5`
  // scrubs cleanly as one token). Full identifier boundaries prevent matching C++/Vulkan/Rust
  // scope tokens like `std::bad_alloc`, `vk::Device::Create`, or `node::Start`; preserves `::` / `::1`.
  replaceCount(
    /(?<![A-Za-z0-9_:.])(?:[0-9a-fA-F:]{2,39}(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){0,3})(?:%[A-Za-z0-9_.-]+)?(?![A-Za-z0-9_:.])/g,
    (match) => {
      if (!match.includes(":")) return match;
      const withoutZone = match.split("%")[0] ?? match;
      const lower = withoutZone.toLowerCase();
      if (lower === "::" || lower === "::1") return match;
      if (!isIPv6(withoutZone)) return match;
      return "[redacted-ip]";
    },
  );

  // IPv4 addresses (avoid matching leading-v version strings like v1.2.3.4)
  replaceCount(
    /(?<![vV.\d])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?![.\d])/g,
    "[redacted-ip]",
  );

  // --- Pass 2: Remaining combined credentials & non-dictionary identifiers (longest-first, case-insensitive) ---
  scrubOrderedLiterals(postStructuralLiterals);

  // --- Pass 3b: Dictionary-word identifiers (`home`, `Mark`, `Will`, etc.) ---
  // Redact exact-case matches when configured with uppercase (e.g. `Mark`, `Home`, `Will`)
  // AND redact ANY case in identifier contexts (after host/machine/server/ssh/user, around `@`,
  // before `:port`, and inside hostnames/URLs) while leaving ordinary prose untouched.
  const dictIdentifiers = dedupeLongestFirst(
    identifierSecrets,
    (s) => s.length >= 2 && COMMON_IDENTIFIER_DICTIONARY_WORDS.has(s.toLowerCase()),
  );
  for (const secret of dictIdentifiers) {
    const esc = escapeRegexLiteral(secret);
    // 1. Any case in explicit identifier contexts:
    replaceCount(
      new RegExp(
        `(\\b(?:host|hostname|machine|server|node|ssh|user|username|login|box|vm|target|remote|cluster)\\s+)${esc}(?![A-Za-z0-9_])`,
        "gi",
      ),
      "$1[redacted]",
    );
    replaceCount(new RegExp(`(?<![A-Za-z0-9_.])${esc}(?=@)`, "gi"), "[redacted]");
    replaceCount(new RegExp(`(?<=@)${esc}(?![A-Za-z0-9_-])`, "gi"), "[redacted]");
    replaceCount(new RegExp(`(?<![A-Za-z0-9_.])${esc}(?=:\\d{1,5}\\b)`, "gi"), "[redacted]");
    replaceCount(new RegExp(`(?<=:\\/\\/)${esc}(?=[/:?#\\s]|$)`, "gi"), "[redacted]");
    replaceCount(new RegExp(`(?<![A-Za-z0-9_-])${esc}(?=\\.[A-Za-z0-9-]+\\b)`, "gi"), "[redacted]");
    replaceCount(new RegExp(`(?<=[A-Za-z0-9-]\\.)${esc}(?![A-Za-z0-9_-])`, "gi"), "[redacted]");
    // 2. Exact-case match when the configured value carries capitalization (e.g. "Mark", "Home"):
    if (secret !== secret.toLowerCase()) {
      replaceCount(new RegExp(`(?<![A-Za-z0-9_])${esc}(?![A-Za-z0-9_])`, "g"), "[redacted]");
    }
  }

  return { text: out, count };
}

export function buildRedactedSupportBundle(input: SupportBundleInput): RedactedSupportBundle {
  let redactionsApplied = 0;
  const strictCredentials = input.credentialLiterals ?? [];
  const mcpCredentials = input.mcpEnvLiterals ?? [];
  const identifiers = input.extraSecretLiterals ?? [];
  const scrub = (value: string): string => {
    const res = redactSupportText(value, identifiers, mcpCredentials, strictCredentials);
    redactionsApplied += res.count;
    return res.text;
  };

  const scrubBootstrap = (
    status: BootstrapStatusView | null | undefined,
  ): BootstrapStatusView | null => {
    if (!status) return null;
    return {
      voice: { ready: status.voice.ready, detail: scrub(status.voice.detail) },
      ocr: { ready: status.ocr.ready, detail: scrub(status.ocr.detail) },
      launcher: { ready: status.launcher.ready, detail: scrub(status.launcher.detail) },
      browserBridge: {
        ready: status.browserBridge.ready,
        detail: scrub(status.browserBridge.detail),
      },
    };
  };

  const hardware = input.hardware
    ? {
        ...input.hardware,
        gpuName: input.hardware.gpuName ? scrub(input.hardware.gpuName) : null,
        reason: scrub(input.hardware.reason),
      }
    : null;

  const selfCheck = input.selfCheck
    ? {
        lines: input.selfCheck.lines.map((line) => ({
          system: scrub(line.system),
          ok: line.ok,
          detail: scrub(line.detail),
        })),
        // Intentionally drop absolute `path` strings from storage items to avoid leaking host paths.
        storage: input.selfCheck.storage.map((item) => ({
          label: scrub(item.label),
          bytes: item.bytes,
          ...(item.inUse !== undefined ? { inUse: item.inUse } : {}),
          ...(item.spare !== undefined ? { spare: item.spare } : {}),
        })),
        freeBytes: input.selfCheck.freeBytes,
      }
    : null;

  return {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    privacyNotice:
      "Redacted local diagnostics bundle. Excludes conversation history, long-term memory, SSH hostnames/IPs, API keys, and user home directories.",
    app: {
      version: input.appVersion,
      edition: input.edition,
      platform: input.platform,
      arch: input.arch,
      nodeVersion: input.nodeVersion,
      electronVersion: input.electronVersion ?? null,
    },
    desktopSession: {
      notice: input.desktopSessionNotice ? scrub(input.desktopSessionNotice) : null,
    },
    hardware,
    bootstrapStatus: scrubBootstrap(input.bootstrapStatus),
    selfCheck,
    settingsSummary: input.settingsSummary
      ? {
          ...input.settingsSummary,
          brain: scrub(
            /^[A-Za-z]:[\\/]|^\/|^\\\\|\\|\.gguf$/i.test(input.settingsSummary.brain)
              ? (input.settingsSummary.brain.split(/[\\/]+/).filter(Boolean).pop() ?? "custom.gguf")
              : input.settingsSummary.brain,
          ),
        }
      : null,
    recentErrors: (input.recentErrors ?? []).slice(-30).map((err) => scrub(err)),
    redactionsApplied,
  };
}

function findForbiddenField(value: unknown, forbiddenSet: ReadonlySet<string>): string | null {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findForbiddenField(item, forbiddenSet);
      if (hit) return hit;
    }
    return null;
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (forbiddenSet.has(key)) return key;
    const hit = findForbiddenField(obj[key], forbiddenSet);
    if (hit) return hit;
  }
  return null;
}

/** Verifies serialized bundle JSON contains no forbidden private fields or raw secret patterns. */
export function assertSupportBundleSafe(jsonText: string): void {
  const parsed = JSON.parse(jsonText) as Record<string, unknown>;
  const forbiddenSet = new Set<string>(FORBIDDEN_BUNDLE_FIELDS);
  const hit = findForbiddenField(parsed, forbiddenSet);
  if (hit) {
    throw new Error(`Unsafe support bundle: forbidden field "${hit}" present.`);
  }
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(jsonText)) {
    throw new Error("Unsafe support bundle: private key material detected.");
  }
  if (
    /\b(?:sk|pk|ghp|gho|github_pat|xox[abp]|hf)[-_][A-Za-z0-9_-]{16,}\b/.test(jsonText) ||
    /\bAIza[0-9A-Za-z_-]{20,}\b/.test(jsonText) ||
    /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/.test(jsonText)
  ) {
    throw new Error("Unsafe support bundle: unredacted API token detected.");
  }
}

export function formatSupportBundleJson(bundle: RedactedSupportBundle): string {
  const json = `${JSON.stringify(bundle, null, 2)}\n`;
  assertSupportBundleSafe(json);
  return json;
}
