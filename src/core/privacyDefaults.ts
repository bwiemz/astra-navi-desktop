/**
 * Canonical privacy defaults shared across `DataRoutingPolicy`, `ExclusionPolicy`,
 * `ScreenWatch`, `NoticeWatch`, `SpatialContextBinder`, `operateRules`, `multimodal`,
 * and `ruleAudit`. The lists of private apps, private-window titles and banking sites
 * (those in `bankingSites.ts`) live here only; `tests/privacyListsAgree.test.ts` fails
 * when a consumer decides differently from `isPrivateAppName`, `isPrivateWindowTitle`,
 * `isBankingWindowTitle` or `isBankingUrl`.
 */
import { BANKING_SITE_DOMAINS } from "./bankingSites.ts";

/** Matched as substrings, in a program's name and in any text. */
export const CANONICAL_PASSWORD_MANAGER_APPS: readonly string[] = [
  "keepass",
  "keepassxc",
  "lastpass",
  "dashlane",
  "enpass",
  "1password",
  "bitwarden",
  "nordpass",
  "protonpass",
  "proton-pass",
  "kwallet",
  "seahorse",
  "pinentry",
  "ksshaskpass",
  "gnome-keyring",
  "authenticator",
  "keyring",
  "keychain access",
  "keychainaccess",
  "com.apple.keychainaccess",
  "apple passwords",
  "com.apple.passwords",
  "keeper password manager",
  "keeperpasswordmanager",
  "keeper security",
];

export const CANONICAL_SECRET_PROMPT_APPS: readonly string[] = [
  "polkit",
  "kscreenlocker",
  "gcr-prompter",
  "gnome-screensaver",
];

/** Browsers whose every window is private. */
export const CANONICAL_PRIVATE_BROWSER_APPS: readonly string[] = [
  "torbrowser",
  "tor-browser",
  "tor browser",
];

/** Cryptocurrency wallets. */
export const CANONICAL_WALLET_APPS: readonly string[] = ["electrum", "ledger live", "ledger-live"];

export const CANONICAL_PRIVATE_APPS: readonly string[] = [
  ...CANONICAL_PASSWORD_MANAGER_APPS,
  ...CANONICAL_SECRET_PROMPT_APPS,
  ...CANONICAL_PRIVATE_BROWSER_APPS,
  ...CANONICAL_WALLET_APPS,
];

/**
 * Words that make a program private when they are a whole word of its own name
 * ("Passwords", "com.apple.Passwords", "Keeper", "MyBank", "Ledger") but mean other
 * things inside ordinary text ("river bank", "zookeeper"), so they are not looked for
 * there.
 */
export const CANONICAL_PRIVATE_APP_NAME_WORDS: readonly string[] = [
  "passwords",
  "keeper",
  "bank",
  "banking",
  "ledger",
];

/** The words of a program's name: split at punctuation, spaces and camelCase humps. */
function appNameWords(app: string): string[] {
  return app
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

/** True when a program, by its name, is one whose windows hold secrets or money. */
export function isPrivateAppName(app: string): boolean {
  const clean = app.trim();
  if (!clean) return false;
  const lower = clean.toLowerCase();
  if (CANONICAL_PRIVATE_APPS.some((name) => lower.includes(name))) return true;
  const words = appNameWords(clean);
  return CANONICAL_PRIVATE_APP_NAME_WORDS.some((word) => words.includes(word));
}

function escapeRegExpSource(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const CANONICAL_PRIVATE_WINDOW_TITLE_PATTERNS: readonly string[] = [
  "private browsing",
  "private window",
  "incognito",
  "inprivate",
  "プライベート",
  "シークレット",
  "隐私",
  "無痕",
  "无痕",
];

export const CANONICAL_PRIVATE_WINDOW_TITLE_RE = new RegExp(
  CANONICAL_PRIVATE_WINDOW_TITLE_PATTERNS.map(escapeRegExpSource).join("|"),
  "i",
);

/** Titles of sign-in and secret-entry windows: not kept by the screen watch. */
const SECRET_ENTRY_WINDOW_TITLE_SOURCE =
  "\\bpass(?:word|phrase|wort|code)s?\\b|パスワード|密码|密碼|\\bsign[ -]?in\\b|\\blog[ -]?in\\b|\\b2fa\\b|verification code|recovery (?:key|phrase|code)|seed phrase";

export const CANONICAL_SENSITIVE_WINDOW_TITLE_RE = new RegExp(
  `${CANONICAL_PRIVATE_WINDOW_TITLE_RE.source}|${SECRET_ENTRY_WINDOW_TITLE_SOURCE}`,
  "i",
);

/**
 * Phrases in a window title (or a message quoting one) that show a banking session.
 * Brand names are only the ones that cannot mean anything else; single words such as
 * "Chase" or "Discover" are not enough on their own.
 */
export const CANONICAL_BANKING_WINDOW_TITLE_PATTERNS: readonly string[] = [
  "online banking",
  "internet banking",
  "mobile banking",
  "net banking",
  "netbanking",
  "e-banking",
  "ebanking",
  "bank account",
  "credit union",
  "bank of america",
  "wells fargo",
  "chase online",
  "chase bank",
  "citibank",
  "capital one",
  "pnc bank",
  "td bank",
  "ally bank",
  "charles schwab",
  "american express",
  "interactive brokers",
  "hsbc",
  "barclays",
];

export const CANONICAL_BANKING_WINDOW_TITLE_RE = new RegExp(
  `\\b(?:${CANONICAL_BANKING_WINDOW_TITLE_PATTERNS.map(escapeRegExpSource).join("|")})\\b`,
  "i",
);

/** Known banking and money sites; each covers its subdomains (`bankingSites.ts` holds the list). */
export const CANONICAL_BANKING_DOMAINS: readonly string[] = BANKING_SITE_DOMAINS;

const BANKING_DOMAIN_SET: ReadonlySet<string> = new Set(CANONICAL_BANKING_DOMAINS);
const BANKING_DOMAIN_MAX_LABELS = Math.max(
  ...CANONICAL_BANKING_DOMAINS.map((domain) => domain.split(".").length),
);

/**
 * Strict hostname-label regex blocking banking/financial hostnames (e.g. `bank.example.com`,
 * `mail.bank.com`, `secret.bank.local`) without false-positives on unrelated domains
 * like `portal.example.org:8443` or `docs.astranavi.local`. The local savings and
 * cooperative banks of the German-speaking countries (`sparkasse-bochum.de`, `vrbank-*.de`) are
 * too many to list.
 */
export const CANONICAL_BANKING_HOST_LABEL_RE =
  /(?:^|[.-])(?:e-?|net|online|internet)?(?:bank|banking)(?:[.-]|$)|(?:^|[.-])(?:creditunion|(?:kreis|stadt)?sparkasse|volksbank|vrbank|raiffeisenbank)(?:[.-]|$)/i;

/** Banks that hold no money: `food-bank.org`, `question-bank.example`, `image-bank.example`. */
const NOT_MONEY_BANK_RE =
  /(?:^|[.-])(?:blood|bone|clothing|data|diaper|egg|exam|eye|food|gene|idea|image|item|job|memory|milk|organ|photo|piggy|power|question|quiz|seed|sperm|test|time|tissue|tool|toy|video|word)-banks?(?=[.-]|$)/gi;

/**
 * File endings that no site can have, as they are not top-level domains: `bank.ts` in a tab
 * strip or a sentence is a file.
 */
const FILE_ONLY_ENDINGS: ReadonlySet<string> = new Set(
  `7z apk astro avif bak bash bat bib bmp bz2 c cfg cjs class cmd conf cpp css csv cts cxx dart
  db deb dll doc docx dylib ejs env epub exe flac fs gif go gql gradle graphql gz h heic hpp htm html
  ico ini ipynb iso jar java jpeg jpg js json json5 jsonc jsonl jsx kt kts less lock log lua m4a mdx
  mjs mkv mp3 mp4 mts ods odp odt ogg opus otf parquet patch pdf php png ppt pptx proto ps1 psd
  r rar rb rpm rst rtf sass scala scss sln sql sqlite sqlite3 sum svelte svg swift tar tex tgz tif
  tiff toml ts tsv tsx ttf txt vb vue wasm wav webm webmanifest webp woff woff2 xls xlsm xlsx xml xsd
  xz yaml yml zsh zst`.split(/\s+/),
);

/** `bank.py` or `banking.md`: endings that are both a kind of file and a real top-level domain. */
const FILE_OR_SITE_NAME_RE = /^[^.]+\.(?:cc|md|mov|py|rs|sh|zip)$/;

/**
 * `host` without the dots at its end. In place of `replace(/(?<!\.)\.+$/, "")`, which is tried from each
 * dot of a run that does not reach the end, and so costs the square of the run: a URL's host is
 * outside text, and can hold thousands.
 */
function trimTrailingDotsLocal(host: string): string {
  let end = host.length;
  while (end > 0 && host[end - 1] === ".") end -= 1;
  return end === host.length ? host : host.slice(0, end);
}

function safePercentDecodeLocal(raw: string, maxPasses = 64): string {
  let cur = raw;
  for (let pass = 0; pass < maxPasses; pass += 1) {
    const next = cur.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq.replace(/%[0-9A-Fa-f]{2}/g, (one) => {
          try {
            return decodeURIComponent(one);
          } catch {
            return one;
          }
        });
      }
    });
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

export function isPrivateWindowTitle(title: string): boolean {
  const clean = title.trim();
  if (!clean) return false;
  if (CANONICAL_PRIVATE_WINDOW_TITLE_RE.test(clean)) return true;
  const decoded = safePercentDecodeLocal(clean).trim();
  return Boolean(decoded && decoded !== clean && CANONICAL_PRIVATE_WINDOW_TITLE_RE.test(decoded));
}

export function isBankingWindowTitle(title: string): boolean {
  const clean = title.trim();
  if (!clean) return false;
  if (CANONICAL_BANKING_WINDOW_TITLE_RE.test(clean)) return true;
  const decoded = safePercentDecodeLocal(clean).trim();
  return Boolean(decoded && decoded !== clean && CANONICAL_BANKING_WINDOW_TITLE_RE.test(decoded));
}

/** Public developer, documentation, status, and help subdomains on payment/financial domains. */
const PUBLIC_NON_BANKING_SUBDOMAIN_LABELS = new Set([
  "developer",
  "developers",
  "docs",
  "doc",
  "api-docs",
  "apidocs",
  "status",
  "support",
  "help",
  "community",
  "blog",
  "newsroom",
  "about",
  "careers",
  "press",
  "investor",
  "investors",
  "ir",
]);

function isPublicNonBankingSubdomainOf(host: string, bankingDomain: string): boolean {
  if (!host.endsWith(`.${bankingDomain}`)) return false;
  const prefix = host.slice(0, -(bankingDomain.length + 1));
  if (!prefix) return false;
  const labels = prefix.split(".").filter(Boolean);
  if (labels.length === 0) return false;
  const effective = labels[0] === "www" && labels.length > 1 ? labels.slice(1) : labels;
  return (
    effective.length > 0 &&
    effective.every((label) => PUBLIC_NON_BANKING_SUBDOMAIN_LABELS.has(label))
  );
}

/**
 * True for a bank's hostname. Pass `text` when the name was picked out of it: a name that stands
 * there alone, with no scheme or path, may be a file (`bank.py`) rather than an address.
 */
export function isBankingHostname(rawHost: string, text = ""): boolean {
  const host = trimTrailingDotsLocal(rawHost.trim().toLowerCase());
  if (!host) return false;
  if (FILE_ONLY_ENDINGS.has(host.slice(host.lastIndexOf(".") + 1))) return false;
  const maybeFile = FILE_OR_SITE_NAME_RE.test(host) && text.trim().toLowerCase() === host;
  if (!maybeFile && CANONICAL_BANKING_HOST_LABEL_RE.test(host.replace(NOT_MONEY_BANK_RE, ""))) {
    return true;
  }
  // Only the last few labels can be a listed name, however many a hostile host holds.
  let start = host.length;
  for (let labels = 0; labels < BANKING_DOMAIN_MAX_LABELS && start > 0; labels += 1) {
    const dot = host.lastIndexOf(".", start - 2);
    start = dot + 1;
    const domain = host.slice(start);
    if (BANKING_DOMAIN_SET.has(domain)) return !isPublicNonBankingSubdomainOf(host, domain);
    if (dot < 0) break;
  }
  return false;
}

const HEX_BYTE_STICKY_RE = /%[0-9A-Fa-f]{2}/y;
const LABEL_STICKY_RE = /[A-Za-z0-9+._-]+/y;

function readOneDecodedCharLocal(
  raw: string,
  pos: number,
  depth = 0,
): { ch: string; end: number } | null {
  if (depth > 16 || pos >= raw.length) return null;
  const chAt = raw[pos];
  if (chAt === undefined) return null;
  if (chAt !== "%") {
    return depth > 0 ? { ch: chAt, end: pos + 1 } : null;
  }
  HEX_BYTE_STICKY_RE.lastIndex = pos;
  const m = HEX_BYTE_STICKY_RE.exec(raw);
  if (!m) return null;
  let curCh = String.fromCharCode(Number.parseInt(m[0].slice(1), 16));
  let curEnd = pos + 3;
  let passes = depth;
  while (curCh === "%" && passes < 16) {
    passes += 1;
    const h1 = readOneDecodedCharLocal(raw, curEnd, passes);
    if (!h1 || !/[0-9A-Fa-f]/.test(h1.ch)) break;
    const h2 = readOneDecodedCharLocal(raw, h1.end, passes);
    if (!h2 || !/[0-9A-Fa-f]/.test(h2.ch)) break;
    curCh = String.fromCharCode(Number.parseInt(`${h1.ch}${h2.ch}`, 16));
    curEnd = h2.end;
  }
  return { ch: curCh, end: curEnd };
}

function readSlashRunLocal(
  raw: string,
  start: number,
): { end: number; count: number; allLiteralBackslash: boolean } {
  let idx = start;
  let count = 0;
  let allLiteralBackslash = true;
  while (idx < raw.length) {
    const ch = raw[idx];
    if (ch === "/") {
      count += 1;
      allLiteralBackslash = false;
      idx += 1;
    } else if (ch === "\\") {
      count += 1;
      idx += 1;
    } else if (ch === "%") {
      const dec = readOneDecodedCharLocal(raw, idx);
      if (!dec || (dec.ch !== "/" && dec.ch !== "\\")) break;
      count += 1;
      allLiteralBackslash = false;
      idx = dec.end;
    } else {
      break;
    }
  }
  return { end: idx, count, allLiteralBackslash };
}

interface LabelColonStep {
  label: string;
  colonEnd: number;
  end: number;
  slashCount: number;
  allLiteralBackslash: boolean;
}

function readLabelAndColonLocal(raw: string, start: number): LabelColonStep | null {
  let idx = start;
  let label = "";
  while (idx < raw.length) {
    const ch = raw[idx];
    if (ch === ":") {
      if (!label) return null;
      const slashRun = readSlashRunLocal(raw, idx + 1);
      return {
        label,
        colonEnd: idx + 1,
        end: slashRun.end,
        slashCount: slashRun.count,
        allLiteralBackslash: slashRun.allLiteralBackslash,
      };
    }
    if (ch === "%") {
      const dec = readOneDecodedCharLocal(raw, idx);
      if (!dec) return null;
      if (dec.ch === ":") {
        if (!label) return null;
        const slashRun = readSlashRunLocal(raw, dec.end);
        return {
          label,
          colonEnd: dec.end,
          end: slashRun.end,
          slashCount: slashRun.count,
          allLiteralBackslash: slashRun.allLiteralBackslash,
        };
      }
      if (/^[A-Za-z0-9+._-]$/.test(dec.ch)) {
        label += dec.ch;
        idx = dec.end;
        continue;
      }
      return null;
    }
    LABEL_STICKY_RE.lastIndex = idx;
    const lm = LABEL_STICKY_RE.exec(raw);
    if (!lm) return null;
    label += lm[0];
    idx += lm[0].length;
  }
  return null;
}

function decodeAtRunsLocal(raw: string): string {
  return raw.replace(/(?:%[0-9A-Fa-f]{2})+/g, (seq) => {
    const dec = safePercentDecodeLocal(seq, 16);
    if (!dec.includes("@")) return seq;
    try {
      return dec
        .split("@")
        .map((part) => (part ? encodeURIComponent(part) : ""))
        .join("@");
    } catch {
      return seq;
    }
  });
}

export function normalizeLeadingEncodedUrlPrefix(raw: string): string {
  let pos = 0;
  for (let stepIdx = 0; stepIdx < raw.length; stepIdx += 1) {
    const step = readLabelAndColonLocal(raw, pos);
    if (!step) {
      const slashRun = readSlashRunLocal(raw, pos);
      if (slashRun.count >= 2 && !slashRun.allLiteralBackslash) {
        return `//${raw.slice(slashRun.end)}`;
      }
      return raw;
    }
    const lowerLabel = step.label.toLowerCase();
    if (lowerLabel === "file") {
      if (step.slashCount >= 1) {
        return `file:${"/".repeat(step.slashCount)}${raw.slice(step.end)}`;
      }
      return pos === 0 && raw.slice(0, 5).toLowerCase() === "file:"
        ? raw
        : `file:${raw.slice(step.colonEnd)}`;
    }
    if (lowerLabel === "http" || lowerLabel === "https") {
      if (step.slashCount >= 1) {
        return `${lowerLabel}://${raw.slice(step.end)}`;
      }
      return raw;
    }
    if (step.slashCount >= 2) {
      if (step.allLiteralBackslash) {
        return raw;
      }
      return `//${raw.slice(step.end)}`;
    }
    if (step.slashCount === 0) {
      pos = step.end;
      continue;
    }
    return raw;
  }
  return raw;
}

const FILE_URI_CANDIDATE_PREFIX_RE =
  /^file:(?:\/\/|[\\/]|(?:~|%7e)(?:[\\/]|%2f|%5c|$)|[A-Za-z]:(?:[\\/]|~(?:[\\/]|$)))/i;

export function normalizeFileUriCandidate(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const noWhatwgWs = trimmed.replace(/[\t\r\n]+/g, "");
  if (!noWhatwgWs) return null;
  const normalized = normalizeLeadingEncodedUrlPrefix(noWhatwgWs);
  if (FILE_URI_CANDIDATE_PREFIX_RE.test(normalized)) {
    return normalized;
  }
  if (/^file:/i.test(normalized)) {
    const decodedRest = safePercentDecodeLocal(normalized.slice(5), 16);
    const recombined = `file:${decodedRest}`;
    if (FILE_URI_CANDIDATE_PREFIX_RE.test(recombined)) {
      return recombined;
    }
  }
  return null;
}

function parseHostnameCandidate(candidate: string): string | null {
  const noWhatwgWs = candidate.trim().replace(/[\t\r\n]+/g, "");
  if (!noWhatwgWs) return null;
  const trimmed = normalizeLeadingEncodedUrlPrefix(noWhatwgWs);
  if (!trimmed || /^file(?::|%(?:25)*3a)/i.test(trimmed)) return null;
  const isHttpScheme = /^https?:\/\//i.test(trimmed);
  const hasScheme = /^[A-Za-z0-9+._-]+:\/\//i.test(trimmed);
  const forUrlParse = isHttpScheme
    ? trimmed
    : hasScheme
      ? `https://${trimmed.replace(/^[A-Za-z0-9+._-]+:\/\//i, "")}`
      : `https://${trimmed.replace(/^\/\/+/, "")}`;
  try {
    const parsed = new URL(forUrlParse);
    let hostRaw = parsed.hostname;
    const hostWithAt = decodeAtRunsLocal(hostRaw);
    const atIdx = hostWithAt.lastIndexOf("@");
    if (atIdx >= 0) {
      hostRaw = hostWithAt.slice(atIdx + 1);
    }
    const host = trimTrailingDotsLocal(safePercentDecodeLocal(hostRaw).toLowerCase());
    return host && !/[\s/\\?#]/.test(host) ? host : null;
  } catch {
    const afterScheme = (
      hasScheme
        ? trimmed.replace(/^[A-Za-z0-9+._-]+:\/\//i, "")
        : trimmed.replace(/^\/\/+/, "")
    ).replace(/\\/g, "/");
    const delimIdx = afterScheme.search(/[/?#]/);
    const rawAuthPart = delimIdx >= 0 ? afterScheme.slice(0, delimIdx) : afterScheme;
    if (/\s/.test(rawAuthPart)) return null;
    // Strip userinfo up to the last `@` (including `%40` / `%2540` / `%25%34%30`) before percent-decoding host/path,
    // so `%2F`/`%3F`/`%23`/`%5C` inside userinfo cannot split authority prematurely.
    const authWithAt = decodeAtRunsLocal(rawAuthPart);
    const atIdx = authWithAt.lastIndexOf("@");
    const hostSideRaw = atIdx >= 0 ? authWithAt.slice(atIdx + 1) : authWithAt;
    const decodedHostSide = safePercentDecodeLocal(hostSideRaw).replace(/\\/g, "/");
    const hostDelimIdx = decodedHostSide.search(/[/?#]/);
    const hostPort = (
      hostDelimIdx >= 0 ? decodedHostSide.slice(0, hostDelimIdx) : decodedHostSide
    ).trim();
    if (!hostPort || /\s/.test(hostPort)) return null;
    const hostPortMatch = hostPort.startsWith("[")
      ? /^(\[[^\]]+\])(?::\d+\.*)?$/.exec(hostPort)
      : /^([^:]+?)(?::\d+\.*)?$/.exec(hostPort);
    const host = trimTrailingDotsLocal((hostPortMatch?.[1] ?? hostPort).toLowerCase());
    return host && !/[\s/\\?#]/.test(host) ? host : null;
  }
}

export function extractHostnameFromUrlLike(rawUrl: string): string | null {
  return parseHostnameCandidate(rawUrl);
}

export function isBankingUrl(rawUrl: string): boolean {
  const host = extractHostnameFromUrlLike(rawUrl);
  return host !== null && isBankingHostname(host, rawUrl);
}

const SENSITIVE_MODAL_TITLE_RE =
  /\b(?:user[\s-]+account[\s-]+control|uac|authentication[\s-]+required|polkit|pkexec|sudo[\s-]+password|authorize[\s-]+payment|confirm[\s-]+payment|wire[\s-]+transfer|checkout|credit[\s-]+card|enter[\s-]+password|keychain[\s-]+access|kwallet|unlock[\s-]+keyring|two[\s-]+factor|2fa[\s-]+verification|verify[\s-]+your[\s-]+identity|sign[\s-]+in[\s-]+to[\s-]+bank|banking|consent\.exe)\b/i;

const SENSITIVE_MODAL_CJK_RE =
  /(?:管理者パスワード|パスワード|認証が必要|本人確認|二段階認証|支払い|決済|銀行|振込|送金|クレジットカード|管理员|密码|密碼|支付|付款|银行|銀行|转账|轉帳|身份验证|身份驗證|授权|授權|信用卡)/;

const SENSITIVE_MODAL_APP_RE =
  /\b(?:polkit|pkexec|kdesu|gksu|pinentry|ssh-askpass|consent\.exe|uac|kwallet|gnome-keyring|keepass|1password|bitwarden|seahorse|credentialuibroker)\b/i;

const SENSITIVE_MODAL_INVISIBLE_OR_BIDI_RE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;

function normalizeSensitiveModalText(raw: string | null | undefined): string {
  return (raw ?? "").normalize("NFKC").replace(SENSITIVE_MODAL_INVISIBLE_OR_BIDI_RE, "").trim();
}

/**
 * Canonical fail-closed detector for unexpected UAC / Polkit / sudo / password-manager /
 * private / banking / payment / EN+JA+ZH CJK modals (NFKC & zero-width/BiDi hardened).
 * Shared by `actionTransaction.ts` and `coactRouter.ts` with zero circular imports.
 */
export function detectSensitiveModalWindow(
  window: { readonly app?: string | null; readonly title?: string | null; readonly dialog?: boolean } | null | undefined,
  extraTextLines: readonly string[] = [],
): { detected: boolean; reason: string } {
  if (window) {
    const title = normalizeSensitiveModalText(window.title);
    const app = normalizeSensitiveModalText(window.app);
    if (title && isBankingWindowTitle(title)) {
      return {
        detected: true,
        reason: `Unexpected banking/financial window "${title.slice(0, 80)}" intercepted focus.`,
      };
    }
    if (title && isPrivateWindowTitle(title)) {
      return {
        detected: true,
        reason: `Unexpected private/incognito window "${title.slice(0, 80)}" intercepted focus.`,
      };
    }
    if (app && isPrivateAppName(app)) {
      return {
        detected: true,
        reason: `Unexpected password manager / private app "${app.slice(0, 80)}" intercepted focus.`,
      };
    }
    if (
      SENSITIVE_MODAL_APP_RE.test(app) ||
      SENSITIVE_MODAL_TITLE_RE.test(title) ||
      SENSITIVE_MODAL_CJK_RE.test(title) ||
      SENSITIVE_MODAL_CJK_RE.test(app)
    ) {
      return {
        detected: true,
        reason: `Unexpected UAC/auth/payment modal detected (${app || "modal"}: "${title.slice(0, 80)}").`,
      };
    }
  }
  for (const rawLine of extraTextLines) {
    const line = normalizeSensitiveModalText(rawLine);
    if (SENSITIVE_MODAL_TITLE_RE.test(line) || SENSITIVE_MODAL_CJK_RE.test(line)) {
      return {
        detected: true,
        reason: `Unexpected UAC/auth/payment prompt appeared in UI text ("${line.slice(0, 80)}").`,
      };
    }
  }
  return { detected: false, reason: "" };
}

/**
 * Canonical credential, token, and secret filesystem path patterns shared across
 * `pathRiskRules.ts` (`isSensitivePath` / `isPrivatePath`), `permissions.ts`,
 * `dataRoutingPolicy.ts`, and `exclusionPolicy.ts`.
 *
 * Covers AI-tool auth caches/stores, DB/package/cloud/git credential files,
 * keyrings, private keys, and `.env*` secrets while excluding ML tokenizer
 * metadata (`tokenizer.json`, `tokenizer_config.json`, `special_tokens_map.json`,
 * `added_tokens.json`).
 */
export const CANONICAL_CREDENTIAL_PATH_PATTERNS: readonly RegExp[] = [
  // AI CLI / SDK / model-hub credential directories & token caches
  /(^|\/)\.cache\/huggingface(\/|$)/i,
  /(^|\/)\.huggingface(\/|$)/i,
  /(^|\/)\.codex(\/|$)/i,
  /(^|\/)\.claude(\/|$)/i,
  /(^|\/)\.gemini(\/|$)/i,
  /(^|\/)\.openai(\/|$)/i,
  /(^|\/)\.anthropic(\/|$)/i,
  // DB, net, package-registry, VCS, cloud & secret-manager dotfiles/dirs
  /(^|\/)\.(my\.cnf|pgpass|netrc|npmrc|pypirc|git-credentials|vault-token|terraformrc|s3cfg)$/i,
  /(^|\/)\.(boto|rclone|terraform\.d)(\/|$)/i,
  /(^|\/)\.rclone\.conf$/i,
  /(^|\/)\.docker\/config\.json$/i,
  /(^|\/)\.(aws|azure|kube)(\/|$)/i,
  /(^|\/)\.cargo\/credentials[^/]*$/i,
  /(^|\/)\.config\/(anthropic|gh|glab-cli|gcloud|rclone|hub)(\/|$)/i,
  /(^|\/)\.local\/share\/keyrings(\/|$)/i,
  // Generic auth/credential/token filenames (excluding HF tokenizer metadata files)
  /(^|\/)auth\.json$/i,
  /(^|\/)credentials\.json$/i,
  /(^|\/)oauth_creds\.json$/i,
  /(^|\/)(?!(?:tokenizer(?:_config)?|special_tokens_map|added_tokens)\.json$)[^/]*token[^/]*\.json$/i,
  /(^|\/)huggingface\/token$/i,
  // Keys, certificates, password databases, and environment secret files
  /(^|\/)\.env(\.[\w.-]+)?$/i,
  /\.(pem|key|p12|pfx|kdbx)$/i,
];

/** Canonical secret-directory globs for `ExclusionPolicy` locked default rules. */
export const CANONICAL_LOCKED_SECRET_DIR_GLOBS: readonly string[] = [
  "**/.ssh/**",
  "**/.gnupg/**",
  "**/.aws/**",
  "**/.azure/**",
  "**/.kube/**",
  "**/.password-store/**",
  "**/.cache/huggingface/**",
  "**/.huggingface/**",
  "**/.codex/**",
  "**/.claude/**",
  "**/.gemini/**",
  "**/.openai/**",
  "**/.anthropic/**",
  "**/.terraform.d/**",
  "**/.rclone/**",
  "**/.boto/**",
  "**/.config/gh/**",
  "**/.config/glab-cli/**",
  "**/.config/gcloud/**",
  "**/.config/rclone/**",
  "**/.local/share/keyrings/**",
];

/** Canonical secret-file globs for `ExclusionPolicy` locked default rules. */
export const CANONICAL_LOCKED_SECRET_FILE_GLOBS: readonly string[] = [
  "**/.env",
  "**/.env.*",
  "**/*.pem",
  "**/*.key",
  "**/*.p12",
  "**/*.pfx",
  "**/*.kdbx",
  "**/*.age",
  "**/id_rsa",
  "**/id_rsa.*",
  "**/id_ed25519",
  "**/id_ed25519.*",
  "**/id_ecdsa",
  "**/id_ecdsa.*",
  "**/.my.cnf",
  "**/.pgpass",
  "**/.netrc",
  "**/.npmrc",
  "**/.pypirc",
  "**/.git-credentials",
  "**/.vault-token",
  "**/.s3cfg",
  "**/.boto",
  "**/.rclone.conf",
  "**/.docker/config.json",
  "**/.cargo/credentials",
  "**/.cargo/credentials.*",
  "**/auth.json",
  "**/credentials.json",
  "**/oauth_creds.json",
  "**/token.json",
  "**/tokens.json",
  "**/huggingface/token",
];
