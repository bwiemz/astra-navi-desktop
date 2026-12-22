import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { calculate } from "../calc.ts";
import { clockLine } from "../clock.ts";
import { canonicalSync, isInside } from "../pathHelpers.ts";
import { isPrivatePath, isSensitivePath } from "../riskRules/pathRiskRules.ts";
import { withoutSecrets } from "../secrets.ts";
import { describeShipStatus, readShipStatus } from "../status.ts";
import { canonicalizeValue } from "./helpers.ts";
import type {
  ProductionTalkerReasonerExecutorDeps,
  System2ToolExecutor,
} from "./types.ts";

const MAX_READ_FILE_BYTES = 128 * 1024;
const SKIP_SEARCH_DIRS = new Set([".git", "node_modules", "dist", "out", "build", ".next"]);

function makeToolReceipt(
  turnId: string,
  sessionId: string,
  toolName: string,
  input: unknown,
  result: unknown,
): string {
  const digest = createHash("sha256")
    .update(
      [
        "astra-system2-receipt-v1",
        turnId,
        sessionId,
        toolName,
        canonicalizeValue(input),
        canonicalizeValue(result),
      ].join("|"),
    )
    .digest("hex")
    .slice(0, 24);
  return `sha256:${digest}`;
}

function asInputRecord(input: unknown): Record<string, unknown> {
  if (input && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return {};
}

function parseExactFiniteNumber(formatted: string): number | null {
  const trimmed = formatted.trim();
  if (!/^-?[\d,]+(?:\.\d+)?$/.test(trimmed)) return null;
  const parsed = Number(trimmed.replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

async function safeSearchWorkspace(
  rootDir: string,
  query: string,
  limit = 20,
): Promise<string[]> {
  const needle = query.toLowerCase();
  const matches: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  let visited = 0;

  while (queue.length > 0 && matches.length < limit && visited < 400) {
    const current = queue.shift();
    if (!current) break;
    visited += 1;
    let entries;
    try {
      entries = await readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (matches.length >= limit) break;
      if (SKIP_SEARCH_DIRS.has(entry.name)) continue;
      const fullPath = resolve(current.dir, entry.name);
      if (isSensitivePath(fullPath) || isPrivatePath(fullPath, { workspace: rootDir })) continue;
      const rel = relative(rootDir, fullPath).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (current.depth < 4) {
          queue.push({ dir: fullPath, depth: current.depth + 1 });
        }
        continue;
      }
      if (!needle || rel.toLowerCase().includes(needle)) {
        matches.push(rel);
      }
    }
  }
  return matches;
}

export function buildProductionTalkerReasonerExecutor(
  deps: ProductionTalkerReasonerExecutorDeps = {},
): System2ToolExecutor {
  const nowFn = deps.now ?? (() => new Date());

  return async ({ toolName, input, turnId, sessionId, signal }) => {
    if (signal.aborted) {
      return {
        ok: false,
        result: "Aborted by barge-in.",
        explicitKind: "cancelled",
      };
    }

    const cleanName = toolName.trim().toLowerCase();
    const record = asInputRecord(input);

    // 1. Real deterministic calculation (`src/core/calc.ts`)
    if (cleanName === "calculate" || cleanName === "calc" || cleanName === "math") {
      const expr =
        typeof input === "string"
          ? input
          : typeof record["expression"] === "string"
            ? record["expression"]
            : typeof record["sum"] === "string"
              ? record["sum"]
              : typeof record["query"] === "string"
                ? record["query"]
                : typeof record["input"] === "string"
                  ? record["input"]
                  : "";
      if (!expr.trim()) {
        return {
          ok: false,
          result: 'Tool "calculate" requires a non-empty "expression".',
          explicitKind: "failed",
        };
      }
      try {
        const formatted = calculate(expr, nowFn());
        const numeric = parseExactFiniteNumber(formatted);
        const resultValue: number | string = numeric !== null ? numeric : formatted;
        return {
          ok: true,
          result: resultValue,
          target: expr.trim(),
          receipt: makeToolReceipt(turnId, sessionId, cleanName, expr.trim(), resultValue),
          explicitKind: "verified_complete",
        };
      } catch (err) {
        return {
          ok: false,
          result: withoutSecrets(err instanceof Error ? err.message : String(err)),
          target: expr.trim(),
          explicitKind: "failed",
        };
      }
    }

    // 2. Real local clock (`src/core/clock.ts`)
    if (
      cleanName === "get_time" ||
      cleanName === "current_time" ||
      cleanName === "clock" ||
      cleanName === "time"
    ) {
      const d = nowFn();
      const line = clockLine(d);
      const payload = {
        clock: line,
        iso: d.toISOString(),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        summary: line,
      };
      return {
        ok: true,
        result: payload,
        target: "system-clock",
        receipt: makeToolReceipt(turnId, sessionId, cleanName, input, payload),
        explicitKind: "verified_complete",
      };
    }

    // 3. Real local host telemetry (`src/core/status.ts`)
    if (cleanName === "ship_status" || cleanName === "get_status" || cleanName === "system_status") {
      const status = await readShipStatus();
      if (signal.aborted) {
        return { ok: false, result: "Aborted by barge-in.", explicitKind: "cancelled" };
      }
      const summary = describeShipStatus(status);
      const payload = { summary, status };
      return {
        ok: true,
        result: payload,
        target: "local-host",
        receipt: makeToolReceipt(turnId, sessionId, cleanName, input, summary),
        explicitKind: "verified_complete",
      };
    }

    // 4. Workspace-confined read-only file inspection (fails closed outside workspace & on sensitive paths!)
    if (cleanName === "read_file" || cleanName === "list_dir" || cleanName === "search_files") {
      const rawWorkspace = deps.getWorkspaceDir?.()?.trim();
      if (!rawWorkspace) {
        return {
          ok: false,
          result: `Tool "${cleanName}" requires an active workspace directory.`,
          explicitKind: "failed",
        };
      }
      const workspaceRoot = canonicalSync(resolve(rawWorkspace));
      const rawTarget =
        typeof input === "string"
          ? input
          : typeof record["path"] === "string"
            ? record["path"]
            : typeof record["dir"] === "string"
              ? record["dir"]
              : "";

      if (cleanName === "search_files") {
        const query =
          typeof record["query"] === "string"
            ? record["query"]
            : typeof record["pattern"] === "string"
              ? record["pattern"]
              : rawTarget;
        const matches = await safeSearchWorkspace(workspaceRoot, query.trim());
        const payload = {
          query: query.trim(),
          matches,
          summary: `Found ${matches.length} workspace file(s) matching "${query.trim() || "*"}".`,
        };
        return {
          ok: true,
          result: payload,
          target: query.trim() || ".",
          receipt: makeToolReceipt(turnId, sessionId, cleanName, query.trim(), matches),
          explicitKind: "verified_complete",
        };
      }

      if (cleanName === "read_file" && !rawTarget.trim()) {
        return {
          ok: false,
          result: 'Tool "read_file" requires a non-empty workspace "path".',
          explicitKind: "failed",
        };
      }

      const resolvedTarget = canonicalSync(resolve(workspaceRoot, rawTarget.trim() || "."));
      if (!isInside(resolvedTarget, workspaceRoot)) {
        return {
          ok: false,
          result: `Refused "${cleanName}": target path is outside the active workspace.`,
          target: rawTarget.trim(),
          explicitKind: "failed",
        };
      }
      if (isSensitivePath(resolvedTarget) || isPrivatePath(resolvedTarget, { workspace: workspaceRoot })) {
        return {
          ok: false,
          result: `Refused "${cleanName}": target path is a sensitive or private file requiring explicit user approval.`,
          target: rawTarget.trim(),
          explicitKind: "failed",
        };
      }

      if (cleanName === "list_dir") {
        try {
          const entries = await readdir(resolvedTarget, { withFileTypes: true });
          const safeNames = entries
            .filter((entry) => {
              const child = resolve(resolvedTarget, entry.name);
              return (
                !isSensitivePath(child) && !isPrivatePath(child, { workspace: workspaceRoot })
              );
            })
            .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
            .sort();
          const relTarget = relative(workspaceRoot, resolvedTarget).replace(/\\/g, "/") || ".";
          const payload = {
            path: relTarget,
            entries: safeNames,
            summary: `Listed ${safeNames.length} entries in ${relTarget}.`,
          };
          return {
            ok: true,
            result: payload,
            target: relTarget,
            receipt: makeToolReceipt(turnId, sessionId, cleanName, relTarget, safeNames),
            explicitKind: "verified_complete",
          };
        } catch (err) {
          return {
            ok: false,
            result: withoutSecrets(err instanceof Error ? err.message : String(err)),
            target: rawTarget.trim(),
            explicitKind: "failed",
          };
        }
      }

      // read_file
      try {
        const info = await stat(resolvedTarget);
        if (!info.isFile()) {
          return {
            ok: false,
            result: `Refused "read_file": "${rawTarget.trim()}" is not a regular file.`,
            target: rawTarget.trim(),
            explicitKind: "failed",
          };
        }
        if (info.size > MAX_READ_FILE_BYTES) {
          return {
            ok: false,
            result: `Refused "read_file": file exceeds ${MAX_READ_FILE_BYTES} byte limit.`,
            target: rawTarget.trim(),
            explicitKind: "failed",
          };
        }
        const content = withoutSecrets(await readFile(resolvedTarget, "utf8"));
        const relTarget = relative(workspaceRoot, resolvedTarget).replace(/\\/g, "/");
        return {
          ok: true,
          result: content,
          target: relTarget,
          receipt: makeToolReceipt(turnId, sessionId, cleanName, relTarget, content),
          explicitKind: "verified_complete",
        };
      } catch (err) {
        return {
          ok: false,
          result: withoutSecrets(err instanceof Error ? err.message : String(err)),
          target: rawTarget.trim(),
          explicitKind: "failed",
        };
      }
    }

    // 5. Live injected read-only service handlers (calendar, episodic memory, build status, active window)
    const customHandler = deps.handlers?.[cleanName] ?? deps.handlers?.[toolName];
    if (typeof customHandler === "function") {
      try {
        const value = await customHandler(record, { turnId, sessionId, signal });
        if (signal.aborted) {
          return { ok: false, result: "Aborted by barge-in.", explicitKind: "cancelled" };
        }
        return {
          ok: true,
          result: value,
          target: cleanName,
          receipt: makeToolReceipt(turnId, sessionId, cleanName, record, value),
          explicitKind: "verified_complete",
        };
      } catch (err) {
        return {
          ok: false,
          result: withoutSecrets(err instanceof Error ? err.message : String(err)),
          target: cleanName,
          explicitKind: "failed",
        };
      }
    }

    // 6. Fail closed on any unregistered or mutating/privileged tool!
    return {
      ok: false,
      result: `Tool "${toolName}" is not registered for autonomous System-2 delegated execution.`,
      target: toolName,
      explicitKind: "failed",
    };
  };
}
