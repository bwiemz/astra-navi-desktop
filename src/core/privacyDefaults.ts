/**
 * Canonical privacy defaults shared across `DataRoutingPolicy`, `ExclusionPolicy`,
 * `ScreenWatch`, `NoticeWatch`, `SpatialContextBinder`, `operateRules`, `multimodal`,
 * and `ruleAudit`.
 */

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
];

export const CANONICAL_SECRET_PROMPT_APPS: readonly string[] = [
  "polkit",
  "kscreenlocker",
  "gcr-prompter",
  "gnome-screensaver",
];

export const CANONICAL_PRIVATE_APPS: readonly string[] = [
  ...CANONICAL_PASSWORD_MANAGER_APPS,
  ...CANONICAL_SECRET_PROMPT_APPS,
];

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

export const CANONICAL_PRIVATE_WINDOW_TITLE_RE =
  /private browsing|private window|incognito|inprivate|プライベート|シークレット|隐私|無痕|无痕/i;

export const CANONICAL_SENSITIVE_WINDOW_TITLE_RE =
  /private browsing|private window|incognito|inprivate|プライベート|シークレット|隐私|無痕|无痕|\bpass(?:word|phrase|wort|code)s?\b|パスワード|密码|密碼|\bsign[ -]?in\b|\blog[ -]?in\b|\b2fa\b|verification code|recovery (?:key|phrase|code)|seed phrase/i;

export const CANONICAL_BANKING_DOMAINS: readonly string[] = [
  "bankofamerica.com",
  "chase.com",
  "wellsfargo.com",
  "citibank.com",
  "citi.com",
  "capitalone.com",
  "usbank.com",
  "pnc.com",
  "tdbank.com",
  "schwab.com",
  "fidelity.com",
  "vanguard.com",
  "etrade.com",
  "paypal.com",
  "venmo.com",
  "wise.com",
  "revolut.com",
  "monzo.com",
  "ally.com",
  "americanexpress.com",
  "discover.com",
  "hsbc.com",
  "barclays.co.uk",
  "barclays.com",
  "interactivebrokers.com",
  "robinhood.com",
  "coinbase.com",
  "kraken.com",
  "mint.intuit.com",
  "turbotax.intuit.com",
  "quickbooks.intuit.com",
  "ledger.com",
  "trezor.io",
];

/**
 * Strict hostname-label regex blocking banking/financial hostnames (e.g. `bank.example.com`,
 * `mail.bank.com`, `secret.bank.local`) without false-positives on unrelated domains
 * like `portal.example.org:8443` or `docs.astranavi.local`.
 */
export const CANONICAL_BANKING_HOST_LABEL_RE =
  /(?:^|[.-])(?:bank|banking|ebanking|netbank|creditunion)(?:[.-]|$)/i;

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

export function isBankingHostname(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/\.+$/, "");
  if (!host) return false;
  if (CANONICAL_BANKING_HOST_LABEL_RE.test(host)) return true;
  return CANONICAL_BANKING_DOMAINS.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}

function parseHostnameCandidate(candidate: string): string | null {
  const trimmed = candidate.trim();
  if (!trimmed) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed);
  try {
    const parsed = new URL(hasScheme ? trimmed : `https://${trimmed}`);
    const host = safePercentDecodeLocal(parsed.hostname).toLowerCase().replace(/\.+$/, "");
    return host && !/[\s/\\?#]/.test(host) ? host : null;
  } catch {
    const withoutScheme = (hasScheme
      ? trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
      : trimmed.replace(/^\/\/+/, "")
    ).replace(/\\/g, "/");
    const authorityWithQuery = (withoutScheme.split("/", 1)[0] ?? "").split(/[?#]/, 1)[0] ?? "";
    const authority = authorityWithQuery.split("@").pop() ?? "";
    const host = authority.replace(/:\d+$/, "").toLowerCase().replace(/\.+$/, "");
    const decodedHost = safePercentDecodeLocal(host).toLowerCase().replace(/\.+$/, "");
    const finalHost = decodedHost || host;
    return finalHost && !/[\s/\\?#]/.test(finalHost) ? finalHost : null;
  }
}

export function extractHostnameFromUrlLike(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const decoded = safePercentDecodeLocal(trimmed).trim();
  if (decoded && decoded !== trimmed) {
    const decodedHost = parseHostnameCandidate(decoded);
    if (decodedHost) return decodedHost;
  }
  return parseHostnameCandidate(trimmed);
}

export function isBankingUrl(rawUrl: string): boolean {
  const host = extractHostnameFromUrlLike(rawUrl);
  if (host !== null && isBankingHostname(host)) return true;
  const trimmed = rawUrl.trim();
  const rawHost = trimmed ? parseHostnameCandidate(trimmed) : null;
  return rawHost !== null && isBankingHostname(rawHost);
}
