import { scrubCredentialTokens } from "../credentialScrub.ts";
import {
  extractCodeRunTestsArgs,
  HOST_TEST_EXECUTION_NOTICE,
  isCodeRunTestsToolName,
  previewTestCommand,
} from "../ideBridge.ts";
import { isInside } from "../pathHelpers.ts";
import type { PolicyContext, RequestSummary } from "../permissions.ts";
import { analyzeCommandSnapshotTargets } from "../shellSnapshotTargets.ts";
import { normalizeToolNameForMatching } from "./sequenceGuard.ts";
import { GIT_BLAST_RE, GIT_DESTRUCTIVE_SOURCE, type CommandRisk } from "./shellRiskRules.ts";
import { extractUnwrappedTokenLists, normalizeShellForPreview } from "./shellUnwrap.ts";

// ---------- unified irreversible action confirmation previews (F6.4) ----------

export type ActionPreviewType =
  | "shell_destructive"
  | "outbound_send"
  | "payment"
  | "delete"
  | "public_post"
  | "file_write"
  | "remote_action"
  | "mcp_action"
  | "other";

export type ActionBlastRadius =
  | "single_item"
  | "directory"
  | "workspace"
  | "external_recipients"
  | "system_wide";

export interface ActionPreview {
  irreversible: boolean;
  actionType: ActionPreviewType;
  targets: string[];
  summary: string;
  blastRadius: ActionBlastRadius;
  previewPayload: Record<string, unknown>;
}

const DESTRUCTIVE_SHELL_RE = new RegExp(
  `(?:^|[;&|(\\n]\\s*)(?:rm|rmdir|mv|dd|mkfs(?:\\.[a-z0-9]+)?|shred|truncate|killall|pkill|format|diskpart)\\b|(?:^|[;&|(\\n]\\s*)kill\\s+-9\\b|(?:^|[;&|(\\n]\\s*)find\\b[^\\n;|&]*(?:\\s-delete\\b|\\s-(?:exec|execdir|ok|okdir)\\s+(?:[^\\s;|&]*\\/)?(?:rm|rmdir|mv|shred|truncate|dd)\\b)|${GIT_DESTRUCTIVE_SOURCE}|\\b(?:chmod|chown)\\b[^\\n;|&]*(?:\\s-[a-zA-Z]*[rR][a-zA-Z]*\\b|\\s--recursive\\b)|\\bsystemctl\\s+(?:stop|disable|mask)\\b|\\b(?:DROP\\s+(?:TABLE|DATABASE|SCHEMA|INDEX)|TRUNCATE\\s+TABLE|DELETE\\s+FROM)\\b`,
  "i",
);

const PAYMENT_TOOL_RE =
  /(?:^|[_:.-])(pay|payment|transfer|charge|checkout|purchase|invoice_send|send_invoice|stripe|billing|wire|refund|send_money)(?:$|[_:.-])/i;
const PUBLIC_POST_TOOL_RE =
  /(?:^|[_:.-])(post|publish|tweet|toot|comment|issue_create|create_issue|pr_create|create_pull_request|deploy|release|broadcast|submit_post)(?:$|[_:.-])/i;
const OUTBOUND_SEND_TOOL_RE =
  /(?:^|[_:.-])(send_email|send_mail|email|mail|send_message|send|reply|dm|sms|call|webhook|notify|forward|invite|upload)(?:$|[_:.-])/i;
const DELETE_TOOL_RE =
  /(?:^|[_:.-])(delete|remove|unlink|purge|drop|trash|erase|wipe|destroy)(?:$|[_:.-])/i;

function scrubPreviewText(text: string, maxLen = 400): string {
  const scrubbed = scrubCredentialTokens(text).replace(/\s+/g, " ").trim();
  return scrubbed.length > maxLen ? `${scrubbed.slice(0, maxLen)}…` : scrubbed;
}

function scrubPreviewValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[truncated]";
  if (typeof value === "string") return scrubPreviewText(value, 500);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => scrubPreviewValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 20) break;
      if (/pass(?:word|wd)?|secret|token|api[_-]?key|private[_-]?key|auth/i.test(k)) {
        out[k] = "[redacted]";
      } else {
        out[k] = scrubPreviewValue(v, depth + 1);
      }
      count += 1;
    }
    return out;
  }
  return String(value);
}

function extractStringList(record: Record<string, unknown>, keys: readonly string[]): string[] {
  const found: string[] = [];
  for (const key of keys) {
    const raw = record[key];
    if (typeof raw === "string" && raw.trim()) {
      found.push(scrubPreviewText(raw, 200));
    } else if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string" && item.trim()) {
          found.push(scrubPreviewText(item, 200));
        }
      }
    }
  }
  return [...new Set(found)];
}

/**
 * What a command names, at most `limit`. `asRun`: in the reading of the system it runs on, as a
 * preview shows them; otherwise in every reading the rules judge, as how far it reaches is.
 */
function extractCommandTargets(rawCommand: string, asRun = true, limit = 12): string[] {
  const unwrappedLists = extractUnwrappedTokenLists(rawCommand, asRun);
  const targets: string[] = [];
  for (const tokenList of unwrappedLists) {
    let pastDoubleDash = false;
    for (const tok of tokenList.slice(1)) {
      const val = tok.value.trim();
      if (!val) continue;
      if (!pastDoubleDash && val === "--") {
        pastDoubleDash = true;
        continue;
      }
      if (!pastDoubleDash && val.startsWith("-")) continue;
      if (/^(?:&&|\|\||[|;]|[0-9]*>>?|[0-9]*<<?|&>>?|<>)$/.test(val)) continue;
      targets.push(scrubPreviewText(val, 200));
      if (targets.length >= limit) break;
    }
    if (targets.length >= limit) break;
  }
  if (targets.length > 0) return [...new Set(targets)];

  const scrubbed = scrubCredentialTokens(rawCommand);
  const tokens = scrubbed
    .split(/[\s;|&<>()]+/)
    .map((t) => t.replace(/^["']|["']$/g, "").trim())
    .filter(Boolean);
  if (tokens.length <= 1) return [];
  for (const tok of tokens.slice(1)) {
    if (tok.startsWith("-")) continue;
    if (/^(?:&&|\|\||[|;])$/.test(tok)) continue;
    targets.push(scrubPreviewText(tok, 200));
    if (targets.length >= limit) break;
  }
  return [...new Set(targets)];
}

function classifyShellBlastRadius(command: string, targets: readonly string[]): ActionBlastRadius {
  // Judged in every reading, as the risk is: on Windows a program of Git's reads `'` as a
  // quote where cmd.exe does not, so `env -S'rm -rf /'` names `/` to it.
  const variants = normalizeShellForPreview(command);
  const named = [...targets, ...extractCommandTargets(command, false, Number.POSITIVE_INFINITY)];
  if (
    variants.some((v) =>
      /\b(?:mkfs|dd|diskpart|format|shutdown|reboot|poweroff|killall|systemctl\s+(?:stop|disable|mask)|DROP\s+DATABASE|DROP\s+TABLE|TRUNCATE\s+TABLE)\b/i.test(
        v,
      ),
    ) ||
    named.some((t) => /^\/(?:$|etc\b|usr\b|var\b|boot\b|bin\b|lib\b|sys\b|proc\b)/.test(t))
  ) {
    return "system_wide";
  }
  if (variants.some((v) => GIT_BLAST_RE.test(v))) {
    return "workspace";
  }
  if (
    variants.some(
      (v) =>
        /\s-[a-zA-Z]*[rR]/.test(v) ||
        /\brmdir\b|\b--recursive\b|\bfind\b[^\n;|&]*\s-delete\b/i.test(v),
    )
  ) {
    return "directory";
  }
  return targets.length > 1 ? "directory" : "single_item";
}

function isShellSnapshotDeterminableForPreview(
  rawCommand: string,
): boolean {
  return analyzeCommandSnapshotTargets(rawCommand).determinable;
}

/**
 * Builds a structured, secret-scrubbed `ActionPreview` describing reversibility,
 * targets, blast radius, and payload preview for permission prompts (F6.4).
 */
export function buildActionPreview(
  toolName: string,
  input: unknown,
  verdict: {
    sensitive?: boolean;
    reason?: string;
    commandRisk?: CommandRisk;
    summary?: RequestSummary;
    /** A program the command may run that it does not name (see `Verdict`). */
    unseenProgram?: string;
  } = {},
  context?: PolicyContext,
): ActionPreview {
  const rec = (typeof input === "object" && input !== null ? input : {}) as Record<
    string,
    unknown
  >;
  if (verdict.reason === "This was asked for from another device, not at this PC.") {
    return {
      irreversible: false,
      actionType: "other",
      targets: [],
      summary: "Blocked while away from PC",
      blastRadius: "single_item",
      previewPayload: {},
    };
  }
  const action = typeof rec["action"] === "string" ? rec["action"].trim() : "";
  const scrubbedSummaryDiff =
    typeof verdict.summary?.diff === "string" ? scrubCredentialTokens(verdict.summary.diff) : null;

  // 1. Shell commands (run_command, start_mission, or remote action="run")
  if (
    toolName === "run_command" ||
    toolName === "start_mission" ||
    (toolName === "remote" && action === "run")
  ) {
    const rawCommand =
      typeof rec["command"] === "string"
        ? rec["command"]
        : typeof verdict.summary?.rawCommand === "string"
          ? verdict.summary.rawCommand
          : typeof verdict.summary?.detail === "string"
            ? verdict.summary.detail
            : "";
    const scrubbedCommand = scrubCredentialTokens(rawCommand);
    const targets = extractCommandTargets(rawCommand);
    const isRemote = toolName === "remote";
    // A program the command does not name may change any file: no undo copy covers it.
    const { unseenProgram } = verdict;
    const snapshotDeterminable =
      !isRemote && !unseenProgram && isShellSnapshotDeterminableForPreview(rawCommand);
    const undoUnavailable = !isRemote && !snapshotDeterminable;
    const undoWarning = undoUnavailable
      ? unseenProgram
        ? `Undo is unavailable for this command because it may run ${unseenProgram}, which can change any file.`
        : "Undo is unavailable for this command because target paths cannot be determined ahead of time."
      : undefined;
    const destructive = normalizeShellForPreview(rawCommand).some((v) =>
      DESTRUCTIVE_SHELL_RE.test(v),
    );
    if (destructive) {
      const blastRadius = classifyShellBlastRadius(rawCommand, targets);
      return {
        irreversible: true,
        actionType: "shell_destructive",
        targets: targets.length > 0 ? targets : [scrubPreviewText(scrubbedCommand, 160)],
        summary: `Irreversible shell command (${blastRadius.replace("_", " ")}): ${scrubPreviewText(scrubbedCommand, 180)}${undoUnavailable ? " [Undo unavailable]" : ""}`,
        blastRadius,
        previewPayload: {
          command: scrubPreviewText(scrubbedCommand, 800),
          snapshotBacked: false,
          ...(undoUnavailable ? { undoUnavailable: true, undoWarning } : {}),
          ...(verdict.commandRisk ? { commandRisk: verdict.commandRisk } : {}),
          ...(isRemote && typeof rec["machine"] === "string"
            ? { machine: scrubPreviewText(rec["machine"], 80) }
            : {}),
        },
      };
    }
    return {
      irreversible: false,
      actionType: isRemote ? "remote_action" : "other",
      targets: targets.length > 0 ? targets : [scrubPreviewText(scrubbedCommand, 160)],
      summary: `Shell command: ${scrubPreviewText(scrubbedCommand, 180)}${undoUnavailable ? " [Undo unavailable: target paths cannot be determined ahead of time]" : ""}`,
      blastRadius: isRemote ? "external_recipients" : "single_item",
      previewPayload: {
        command: scrubPreviewText(scrubbedCommand, 800),
        snapshotBacked: snapshotDeterminable,
        ...(undoUnavailable ? { undoUnavailable: true, undoWarning } : {}),
        ...(verdict.commandRisk ? { commandRisk: verdict.commandRisk } : {}),
      },
    };
  }

  // 1b. Coding Companion host test execution (`plugin:code.run_tests`)
  if (isCodeRunTestsToolName(toolName)) {
    const extracted = extractCodeRunTestsArgs(input);
    const ws = context?.workspace ?? process.cwd();
    const preview = extracted.conflictError
      ? {
          ok: false,
          workspace: ws,
          command: "(refused: ambiguous arguments)",
          error: extracted.conflictError,
          hostExecutionNotice: HOST_TEST_EXECUTION_NOTICE,
        }
      : previewTestCommand(ws, {
          ...(extracted.command !== undefined ? { command: extracted.command } : {}),
          ...(extracted.target !== undefined ? { target: extracted.target } : {}),
          ...(extracted.filter !== undefined ? { filter: extracted.filter } : {}),
        });
    const scrubbedCmd = scrubPreviewText(scrubCredentialTokens(preview.command), 400);
    const previewTargets = [
      preview.workspace,
      ...(extracted.target ? [scrubPreviewText(extracted.target, 200)] : []),
    ];
    return {
      irreversible: false,
      actionType: "other",
      targets: previewTargets,
      summary: `Run host tests (${scrubbedCmd}) in ${preview.workspace} — ${preview.hostExecutionNotice}${preview.error ? ` [Refused: ${preview.error}]` : ""}`,
      blastRadius: "workspace",
      previewPayload: {
        command: scrubbedCmd,
        ...(preview.runner ? { runner: preview.runner } : {}),
        ...(preview.program ? { program: preview.program } : {}),
        ...(preview.args ? { args: preview.args } : {}),
        ...(preview.argv ? { argv: preview.argv } : {}),
        workspace: preview.workspace,
        hostExecution: true,
        outsidePluginSandbox: true,
        warning: preview.hostExecutionNotice,
        ...(preview.error ? { error: preview.error } : {}),
      },
    };
  }

  // 2. Local file writes
  if (toolName === "write_file" || (toolName === "remote" && (action === "write_file" || action === "put"))) {
    const path = typeof rec["path"] === "string" ? scrubPreviewText(rec["path"], 240) : "";
    const content = typeof rec["content"] === "string" ? rec["content"] : "";
    const isRemote = toolName === "remote";
    const insideWorkspace = Boolean(path && context?.workspace && isInside(path, context.workspace));
    const blastRadius: ActionBlastRadius = isRemote
      ? "external_recipients"
      : insideWorkspace
        ? "workspace"
        : "single_item";
    return {
      irreversible: isRemote,
      actionType: isRemote ? "remote_action" : "file_write",
      targets: path ? [path] : [],
      summary: `${isRemote ? "Remote file write" : "Write file"}${path ? `: ${path}` : ""} (${content.length} chars)`,
      blastRadius,
      previewPayload: {
        ...(path ? { path } : {}),
        bytes: Buffer.byteLength(content, "utf8"),
        diff: scrubbedSummaryDiff,
        snapshotBacked: !isRemote,
      },
    };
  }

  const combinedName = action ? `${toolName}:${action}` : toolName;
  const matchName = normalizeToolNameForMatching(combinedName);

  // 3. Payments / financial transfers
  if (PAYMENT_TOOL_RE.test(matchName)) {
    const targets = extractStringList(rec, [
      "recipient",
      "to",
      "account",
      "destination",
      "vendor",
      "invoice",
      "invoiceId",
      "customer",
    ]);
    const amount = rec["amount"] ?? rec["total"] ?? rec["price"];
    const currency = typeof rec["currency"] === "string" ? rec["currency"].trim() : undefined;
    const amountLabel =
      amount !== undefined ? `${String(amount)}${currency ? ` ${currency}` : ""}` : "payment";
    return {
      irreversible: true,
      actionType: "payment",
      targets,
      summary: `Irreversible payment (${amountLabel})${targets.length ? ` to ${targets.join(", ")}` : ""}`,
      blastRadius: "external_recipients",
      previewPayload: scrubPreviewValue({
        ...(amount !== undefined ? { amount } : {}),
        ...(currency ? { currency } : {}),
        recipients: targets,
        ...(action ? { action } : {}),
      }) as Record<string, unknown>,
    };
  }

  // 4. Public posts / publications / deployments
  if (PUBLIC_POST_TOOL_RE.test(matchName)) {
    const targets = extractStringList(rec, [
      "repo",
      "repository",
      "channel",
      "forum",
      "board",
      "url",
      "target",
      "environment",
      "org",
    ]);
    const title = typeof rec["title"] === "string" ? scrubPreviewText(rec["title"], 160) : undefined;
    const body =
      typeof rec["body"] === "string"
        ? rec["body"]
        : typeof rec["text"] === "string"
          ? rec["text"]
          : typeof rec["content"] === "string"
            ? rec["content"]
            : "";
    return {
      irreversible: true,
      actionType: "public_post",
      targets,
      summary: `Irreversible public post via ${toolName}${targets.length ? ` -> ${targets.join(", ")}` : ""}`,
      blastRadius: "external_recipients",
      previewPayload: scrubPreviewValue({
        ...(title ? { title } : {}),
        ...(body ? { bodyPreview: body.slice(0, 300) } : {}),
        targets,
      }) as Record<string, unknown>,
    };
  }

  // 5. Outbound sends (email, SMS, chat, webhook, phone send/ping)
  if (
    OUTBOUND_SEND_TOOL_RE.test(matchName) ||
    (toolName === "phone" && (action === "send_text" || action === "send_link" || action === "send_file"))
  ) {
    const targets = extractStringList(rec, [
      "to",
      "cc",
      "bcc",
      "recipient",
      "recipients",
      "email",
      "channel",
      "chat_id",
      "phone",
      "number",
      "url",
      "webhook",
      "path",
    ]);
    const subject =
      typeof rec["subject"] === "string" ? scrubPreviewText(rec["subject"], 160) : undefined;
    const body =
      typeof rec["body"] === "string"
        ? rec["body"]
        : typeof rec["text"] === "string"
          ? rec["text"]
          : typeof rec["message"] === "string"
            ? rec["message"]
            : "";
    return {
      irreversible: true,
      actionType: "outbound_send",
      targets,
      summary: `Irreversible outbound send via ${toolName}${targets.length ? ` to ${targets.join(", ")}` : ""}`,
      blastRadius: "external_recipients",
      previewPayload: scrubPreviewValue({
        ...(subject ? { subject } : {}),
        recipientCount: targets.length,
        targets,
        ...(body ? { bodyPreview: body.slice(0, 300) } : {}),
      }) as Record<string, unknown>,
    };
  }

  // 6. Deletes (tidy_storage, forget, delete_*, remove_*, etc.)
  if (
    toolName === "tidy_storage" ||
    toolName === "forget" ||
    DELETE_TOOL_RE.test(matchName)
  ) {
    const targets = extractStringList(rec, ["path", "id", "target", "file", "table", "bucket", "resource"]);
    const blastRadius: ActionBlastRadius =
      toolName === "tidy_storage"
        ? "workspace"
        : targets.some((t) => t.endsWith("/") || t.includes("*"))
          ? "directory"
          : "single_item";
    return {
      irreversible: true,
      actionType: "delete",
      targets:
        targets.length > 0
          ? targets
          : toolName === "tidy_storage"
            ? ["unused downloaded models / voice designer"]
            : [],
      summary: `Irreversible delete via ${toolName}${targets.length ? `: ${targets.join(", ")}` : ""}`,
      blastRadius,
      previewPayload: scrubPreviewValue({
        targets,
        ...(action ? { action } : {}),
        snapshotBacked: false,
      }) as Record<string, unknown>,
    };
  }

  // 7. Fallback for MCP / remote / windows / other tools
  const targets = extractStringList(rec, ["path", "url", "target", "machine", "window", "id"]);
  if (toolName.startsWith("mcp:")) {
    return {
      irreversible: false,
      actionType: "mcp_action",
      targets,
      summary: `MCP tool ${toolName}${targets.length ? ` (${targets.join(", ")})` : ""}`,
      blastRadius: "external_recipients",
      previewPayload: scrubPreviewValue(rec) as Record<string, unknown>,
    };
  }
  if (toolName === "remote") {
    return {
      irreversible: false,
      actionType: "remote_action",
      targets,
      summary: `Remote action (${action || "call"})${targets.length ? `: ${targets.join(", ")}` : ""}`,
      blastRadius: "external_recipients",
      previewPayload: scrubPreviewValue(rec) as Record<string, unknown>,
    };
  }
  return {
    irreversible: false,
    actionType: "other",
    targets,
    summary: scrubPreviewText(verdict.summary?.title || verdict.reason || toolName, 180),
    blastRadius: "single_item",
    previewPayload: scrubPreviewValue(rec) as Record<string, unknown>,
  };
}
