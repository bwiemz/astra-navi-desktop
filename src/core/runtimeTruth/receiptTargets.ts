import type { ServiceActionKind } from "./types.ts";

export const FILE_EXT_PATTERN =
  String.raw`(?:md|txt|json|ya?ml|ts|tsx|js|jsx|mjs|cjs|py|rs|go|toml|ini|cfg|conf|env|html|css|scss|csv|xml|sh|bash|zsh|sql|pdf|log|c|cc|cpp|h|hpp|java|kt|rb|php|swift|dart|lock|tmp|bak)`;

const FILE_TARGET_RE = new RegExp(
  String.raw`(?:^|[\s"'(\`])((?:[A-Za-z]:[\\/]|~\/|\/|\.\.?\/)?(?:[\w.-]+[\\/])*[\w.-]+\.${FILE_EXT_PATTERN})(?=$|[\s"'.,;:!?)\`])`,
  "gi",
);

const PATH_TARGET_RE = /(?:^|[\s"'(`])((?:~\/|\/)[\w.-]+(?:\/[\w.-]+)+)(?=$|[\s"'.,;:!?`)])/g;

const CLAIM_DIR_HINT_RE =
  /(?:^|\s)(?:in|to|into|under|at|from)\s+["'`]?((?:[A-Za-z]:[\\/]|~\/|\/)[\w.-]+(?:[\\/][\w.-]+)*[\\/]?|[\w.-]+\/(?:[\w.-]+\/)*)(?=$|[\s"'.,;:!?)`])/gi;

export const FILE_EXT_END_RE = new RegExp(String.raw`\.${FILE_EXT_PATTERN}$`, "i");

export const EMAIL_ADDR_RE = /\b([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/g;

export function normalizeTargetToken(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`(<[]+|["'`>),.;:!?]+$/g, "")
    .replace(/\\/g, "/")
    .toLowerCase();
}

/** "Desktop/a.txt": a path that does not say where its first folder is. */
export function isBelowSomeFolder(path: string): boolean {
  return /^[^\\/~:]+[\\/]/.test(path.trim());
}

/** The name of a file for which no folder was given: "a.txt", and also "/a.txt", right on the disk. */
export function nameWithoutFolder(path: string): string | undefined {
  const [, name] = /^(?:(?:[a-z]:)?[\\/])?([^\\/:~]+)$/i.exec(path.trim()) ?? [];
  return name;
}

export function normalizePathTarget(raw: string): string {
  const norm = normalizeTargetToken(raw).replace(/\/{2,}/g, "/");
  if (!norm) return "";
  const driveMatch = /^([a-z]:)\/(.*)$/.exec(norm);
  let prefix = "";
  let body = norm;
  if (driveMatch) {
    prefix = `${driveMatch[1]}/`;
    body = driveMatch[2] ?? "";
  } else if (norm.startsWith("~/")) {
    prefix = "~/";
    body = norm.slice(2);
  } else if (norm.startsWith("/")) {
    prefix = "/";
    body = norm.slice(1);
  }
  const parts: string[] = [];
  for (const seg of body.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") {
        parts.pop();
      } else if (!prefix) {
        parts.push("..");
      }
      continue;
    }
    parts.push(seg);
  }
  const joined = `${prefix}${parts.join("/")}`;
  if (joined.length > 1 && joined.endsWith("/")) {
    return joined.slice(0, -1);
  }
  return joined || prefix;
}

export function isAbsolutePathTarget(norm: string): boolean {
  return norm.startsWith("/") || norm.startsWith("~/") || /^[a-z]:\//.test(norm);
}

export function hasDirectoryPrefix(norm: string): boolean {
  return norm.includes("/");
}

export function addPathTargets(targets: Set<string>, filePaths: Set<string>, raw: string): void {
  const norm = normalizePathTarget(raw);
  if (!norm) return;
  filePaths.add(norm);
  targets.add(norm);
  const slash = norm.lastIndexOf("/");
  if (slash >= 0 && slash + 1 < norm.length) {
    targets.add(norm.slice(slash + 1));
  }
}

/** Extracts raw normalized file targets from text WITHOUT synthesizing bare basenames. */
export function extractRawFileTargetsFromText(text: string): string[] {
  const out = new Set<string>();
  // Scrub URL schemes so `https://example.com/a/b.html` is not treated as a local file path.
  const scrubbed = text.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, " ");
  FILE_TARGET_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_TARGET_RE.exec(scrubbed)) !== null) {
    if (m[1]) {
      const norm = normalizePathTarget(m[1]);
      if (norm) out.add(norm);
    }
  }
  PATH_TARGET_RE.lastIndex = 0;
  while ((m = PATH_TARGET_RE.exec(scrubbed)) !== null) {
    if (m[1]) {
      const norm = normalizePathTarget(m[1]);
      if (norm) out.add(norm);
    }
  }
  return [...out];
}

export function extractClaimDirectoryHints(text: string, extractedFileTargets: readonly string[]): string[] {
  const out = new Set<string>();
  const fileSet = new Set(extractedFileTargets.map((f) => normalizePathTarget(f)));
  const scrubbed = text.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, " ");
  CLAIM_DIR_HINT_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CLAIM_DIR_HINT_RE.exec(scrubbed)) !== null) {
    if (!m[1]) continue;
    const norm = normalizePathTarget(m[1]);
    if (!norm || fileSet.has(norm)) continue;
    // Ignore paths that already match an extracted file target's full path (e.g. `to /beta/notes.md`).
    if ([...fileSet].some((f) => f === norm || f.startsWith(`${norm}/`))) continue;
    out.add(norm);
  }
  return [...out];
}

export function addRecipientTokens(out: Set<string>, rawValue: unknown): void {
  if (Array.isArray(rawValue)) {
    for (const item of rawValue) addRecipientTokens(out, item);
    return;
  }
  if (typeof rawValue !== "string") return;
  const trimmed = rawValue.trim();
  if (!trimmed) return;
  // Split comma/semicolon recipient lists (`Alice <alice@example.com>, Bob <bob@example.com>`).
  for (const part of trimmed.split(/[;,]+/)) {
    const seg = part.trim();
    if (!seg) continue;
    EMAIL_ADDR_RE.lastIndex = 0;
    let emailMatch: RegExpExecArray | null;
    while ((emailMatch = EMAIL_ADDR_RE.exec(seg)) !== null) {
      if (emailMatch[1]) out.add(emailMatch[1].toLowerCase());
    }
    const withoutAngles = seg
      .replace(/<[^>]*>/g, " ")
      .replace(/\([^)]*@[^)]*\)/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^["'`]+|["'`.,;:!?]+$/g, "")
      .toLowerCase();
    if (withoutAngles && !withoutAngles.includes("@")) {
      out.add(withoutAngles.slice(0, 120));
    }
  }
}

const RECEIPT_SEND_TO_RESULT_RE =
  /\b(?:sent|emailed|messaged|delivered|dispatched)\s+(?:(?:an?\s+|the\s+)?(?:email|mail|message|reply|sms|text|notification)\s+)?to\s+([^.\n!?;]{1,120})/gi;

export function extractReceiptRecipientsFromResult(result: string, out: Set<string>): void {
  EMAIL_ADDR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EMAIL_ADDR_RE.exec(result)) !== null) {
    if (m[1]) out.add(m[1].toLowerCase());
  }
  RECEIPT_SEND_TO_RESULT_RE.lastIndex = 0;
  while ((m = RECEIPT_SEND_TO_RESULT_RE.exec(result)) !== null) {
    if (m[1]) {
      const cleaned = m[1]
        .replace(/\s+(?:about|regarding|with|at|on|via|successfully)\b[\s\S]*$/i, "")
        .trim();
      if (cleaned) addRecipientTokens(out, cleaned);
    }
  }
}

export function mapServiceVerbToKind(verb: string): ServiceActionKind {
  switch (verb.trim().toLowerCase()) {
    case "start":
    case "up":
      return "service_start";
    case "stop":
    case "down":
    case "kill":
    case "disable":
    case "mask":
    case "delete":
    case "killall":
    case "pkill":
      return "service_stop";
    case "reload":
      return "service_reload";
    default:
      return "service_restart";
  }
}

const SHELL_SVC_TOKEN_RE = /^[\w@.-]+$/;

function parseShellServiceArgs(rawArgs: string): string[] {
  const services: string[] = [];
  for (const tok of rawArgs.trim().split(/\s+/)) {
    if (!tok) continue;
    if (tok.startsWith("-")) continue;
    if (!SHELL_SVC_TOKEN_RE.test(tok)) break;
    const norm = normalizeTargetToken(tok);
    if (norm) services.push(norm);
  }
  return services;
}

export function extractServiceCommandsFromShell(
  cmd: string,
): { kind: ServiceActionKind; service: string | null }[] {
  const out: { kind: ServiceActionKind; service: string | null }[] = [];
  const multiArgPatterns: { re: RegExp; verbGroup: number; argsGroup: number; allowEmpty?: boolean }[] = [
    {
      re: /\bsystemctl\s+(?:--user\s+)?(restart|try-restart|reload-or-restart|start|stop|reload|kill|disable|mask)\s+([^\n;|&><]+)/gi,
      verbGroup: 1,
      argsGroup: 2,
    },
    {
      re: /\b(?:docker|podman)\s+compose\s+(up|down|start|stop|restart)\b([^\n;|&><]*)/gi,
      verbGroup: 1,
      argsGroup: 2,
      allowEmpty: true,
    },
    {
      re: /\b(?:docker|podman)\s+(restart|start|stop|kill)\s+([^\n;|&><]+)/gi,
      verbGroup: 1,
      argsGroup: 2,
    },
    {
      re: /\bpm2\s+(restart|start|stop|reload|delete)\s+([^\n;|&><]+)/gi,
      verbGroup: 1,
      argsGroup: 2,
    },
    {
      re: /\bsupervisorctl\s+(restart|start|stop)\s+([^\n;|&><]+)/gi,
      verbGroup: 1,
      argsGroup: 2,
    },
  ];
  for (const { re, verbGroup, argsGroup, allowEmpty } of multiArgPatterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cmd)) !== null) {
      const verb = m[verbGroup];
      if (!verb) continue;
      const kind = mapServiceVerbToKind(verb);
      const services = parseShellServiceArgs(m[argsGroup] ?? "");
      if (services.length > 0) {
        for (const svc of services) {
          out.push({ kind, service: svc });
        }
      } else if (allowEmpty) {
        out.push({ kind, service: null });
      }
    }
  }
  const singleArgPatterns: { re: RegExp; verbGroup: number; svcGroup: number }[] = [
    {
      re: /\bservice\s+([\w.-]+)\s+(restart|start|stop|reload)\b/gi,
      verbGroup: 2,
      svcGroup: 1,
    },
    {
      re: /\b(killall|pkill)\s+(?:-[^\s]+\s+)*([\w.-]+)/gi,
      verbGroup: 1,
      svcGroup: 2,
    },
  ];
  for (const { re, verbGroup, svcGroup } of singleArgPatterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cmd)) !== null) {
      const verb = m[verbGroup];
      if (!verb) continue;
      const rawSvc = m[svcGroup];
      const svc = rawSvc ? normalizeTargetToken(rawSvc) : null;
      out.push({ kind: mapServiceVerbToKind(verb), service: svc });
    }
  }
  return out;
}
