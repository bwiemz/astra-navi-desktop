import { HOST_TEST_EXECUTION_NOTICE } from "./constants.ts";
import { canonicalizeWorkspaceDir, hasControlChars } from "./pathContainment.ts";
import { resolveSafeTestInvocation } from "./testCommand.ts";
import type {
  ExtractedCodeRunTestsArgs,
  IdeTestCommandPreview,
  NodeTestRuntimeLookup,
} from "./types.ts";

/**
 * Resolves the exact runner command, argv, and canonical workspace for an approval prompt
 * before running `code.run_tests`. Never throws so approval UI can always render cleanly.
 */
export function previewTestCommand(
  workspaceDir: string,
  options: { command?: string; target?: string; filter?: string; runtime?: NodeTestRuntimeLookup } = {},
): IdeTestCommandPreview {
  const fallbackCmd =
    typeof options.command === "string" && options.command.trim()
      ? options.command.trim()
      : "(auto-detect workspace test runner)";
  let canonWorkspace: string;
  try {
    canonWorkspace = canonicalizeWorkspaceDir(workspaceDir);
  } catch (err) {
    return {
      ok: false,
      workspace: workspaceDir,
      command: fallbackCmd,
      error: err instanceof Error ? err.message : String(err),
      hostExecutionNotice: HOST_TEST_EXECUTION_NOTICE,
    };
  }
  try {
    const invocation = resolveSafeTestInvocation(canonWorkspace, options);
    if (!invocation) {
      return {
        ok: false,
        workspace: canonWorkspace,
        command: fallbackCmd,
        error: "No supported test runner was detected in the workspace.",
        hostExecutionNotice: HOST_TEST_EXECUTION_NOTICE,
      };
    }
    return {
      ok: true,
      workspace: canonWorkspace,
      runner: invocation.runner,
      program: invocation.program,
      args: [...invocation.args],
      argv: [invocation.program, ...invocation.args],
      command: invocation.displayCommand,
      hostExecutionNotice: HOST_TEST_EXECUTION_NOTICE,
    };
  } catch (err) {
    return {
      ok: false,
      workspace: canonWorkspace,
      command: fallbackCmd,
      error: err instanceof Error ? err.message : String(err),
      hostExecutionNotice: HOST_TEST_EXECUTION_NOTICE,
    };
  }
}

export function isCodeRunTestsToolName(toolName: string): boolean {
  return (
    toolName === "plugin:code.run_tests" ||
    toolName === "plugin:coding-companion:plugin:code.run_tests" ||
    toolName === "plugin:coding-companion:code.run_tests"
  );
}

/**
 * Extracts `command`, `target`, and `filter` from `plugin:code.run_tests` tool input using the
 * exact same unwrapping rules as `plugins/coding-companion/index.ts`, failing closed with
 * `conflictError` whenever top-level fields are mixed with a nested `args` object (preventing
 * approval-prompt spoofing).
/**
 * Extracts `command`, `target`, and `filter` from `plugin:code.run_tests` tool input using the
 * exact same unwrapping rules as `plugins/coding-companion/index.ts`, failing closed with
 * `conflictError` whenever top-level fields are mixed with a nested `args` object (preventing
 * approval-prompt spoofing).
 */
export function extractCodeRunTestsArgs(input: unknown): ExtractedCodeRunTestsArgs {
  const rec = (typeof input === "object" && input !== null && !Array.isArray(input)
    ? input
    : {}) as Record<string, unknown>;
  const hasArgsProp = Object.prototype.hasOwnProperty.call(rec, "args") && rec["args"] !== undefined;
  const nestedArgs =
    typeof rec["args"] === "object" && rec["args"] !== null && !Array.isArray(rec["args"])
      ? (rec["args"] as Record<string, unknown>)
      : null;

  if (hasArgsProp && !nestedArgs) {
    return {
      conflictError: "Refused malformed run_tests input: nested args must be a plain object.",
    };
  }

  const conflictingTopKeys = Object.keys(rec).filter(
    (k) => k !== "tool" && k !== "args" && rec[k] !== undefined,
  );
  if (nestedArgs && conflictingTopKeys.length > 0) {
    return {
      conflictError:
        "Refused ambiguous run_tests arguments: cannot combine top-level fields with a nested args object.",
    };
  }

  const source = nestedArgs ?? rec;
  const readRaw = (key: string): string | undefined => {
    const val = source[key];
    if (typeof val !== "string") return undefined;
    if (hasControlChars(val)) return val;
    const trimmed = val.trim();
    return trimmed ? trimmed : undefined;
  };
  const command = readRaw("command");
  const target = readRaw("target");
  const filter = readRaw("filter");
  return {
    ...(command !== undefined ? { command } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(filter !== undefined ? { filter } : {}),
  };
}

export function describeCodeRunTestsRequest(
  input: unknown,
  workspaceDir?: string,
): {
  title: string;
  detail: string;
  rawCommand: string;
  note: string;
  preview: IdeTestCommandPreview;
} {
  const extracted = extractCodeRunTestsArgs(input);
  const ws = workspaceDir?.trim() || process.cwd();
  const preview: IdeTestCommandPreview = extracted.conflictError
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
  const detailLines = [preview.command, `Workspace: ${preview.workspace}`];
  if (preview.argv && preview.argv.length > 0) {
    detailLines.push(`Argv: ${JSON.stringify(preview.argv)}`);
  }
  const note = preview.error
    ? `${preview.hostExecutionNotice}\nWarning: ${preview.error}`
    : preview.hostExecutionNotice;
  return {
    title: "Run repository tests on this computer?",
    detail: detailLines.join("\n"),
    rawCommand: preview.command,
    note,
    preview,
  };
}

const ALLOWED_TEST_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "TERM",
  "CI",
  "NO_COLOR",
  "FORCE_COLOR",
  "NODE_ENV",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "APPDATA",
  "LOCALAPPDATA",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOMODCACHE",
  "GOCACHE",
  "VIRTUAL_ENV",
  "DOTNET_ROOT",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_RUNTIME_DIR",
]);
const SAFE_LOCALE_ENV_RE = /^LC_[A-Z0-9_]+$/;

/**
 * Builds a minimal, strict-allowlist environment for spawned host test runners so secrets
 * (`ASTRA_*`, `*_API_KEY`, `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `NODE_OPTIONS`, `LD_PRELOAD`,
 * `DYLD_*`, etc.) are never leaked into repository test code.
 */
export function buildSanitizedTestEnv(
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (ALLOWED_TEST_ENV_KEYS.has(upper) || SAFE_LOCALE_ENV_RE.test(key)) {
      out[key] = value;
    }
  }
  out["CI"] = "true";
  out["NO_COLOR"] = "1";
  out["FORCE_COLOR"] = "0";
  return out;
}
