import {
  validateMcpStdioLauncher,
  type McpLauncherValidationResult,
} from "../mcpClient.ts";
import { hasControlChars } from "../mcpDirectory.ts";
import {
  mapPinErrorToLauncherViolationCode,
  normalizeBinary,
  parseNpmPackageSpec,
  parsePypiPackageSpec,
} from "./commandSpecs.ts";
import {
  ALLOWED_NPM_RUNNER_BOOL_FLAGS,
  ALLOWED_UVX_RUNNER_BOOL_FLAGS,
  ALT_EPHEMERAL_RUNNERS,
  EXEC_WRAPPERS,
  MAX_TOKENS,
  NODE_DANGEROUS_LONG_FLAGS,
  NODE_RUNNERS,
  NODE_VALUE_FLAGS,
  POSIX_SHELLS,
  PRIVILEGE_WRAPPERS,
  PYTHON_INTERPRETER_RE,
  PYTHON_VALUE_FLAGS,
  REMOTE_OR_INLINE_SPEC_RE,
  SAFE_PYTHON_VERSION_ARG_RE,
  SHELL_META_ANYWHERE_RE,
  WINDOWS_SHELLS,
} from "./constants.ts";
import type {
  EntryCommandCheckResult,
  ParsePastedMcpCommandResult,
  ParsedPackageSpecSlot,
} from "./types.ts";

/**
 * Validates an executed binary + its arguments (used for both top-level direct binaries AND
 * post-`-p`/`--from`/`--` entry binaries inside `npx`/`uvx` runners).
 */
function validateExecutedEntryCommand(
  entryCommand: string,
  entryArgs: readonly string[],
  options: { disallowNestedRunners?: boolean } = {},
): EntryCommandCheckResult {
  const trimmedCmd = entryCommand.trim();
  if (!trimmedCmd || trimmedCmd.startsWith("-")) {
    return { ok: false, code: "empty-command", reason: "Missing or invalid MCP executable command." };
  }
  if (hasControlChars(trimmedCmd) || SHELL_META_ANYWHERE_RE.test(trimmedCmd)) {
    return {
      ok: false,
      code: "shell-metacharacter",
      reason: `Executable "${trimmedCmd}" contains forbidden control or shell characters.`,
    };
  }
  const bin = normalizeBinary(trimmedCmd);

  if (PRIVILEGE_WRAPPERS.has(bin)) {
    return {
      ok: false,
      code: "privilege-wrapper",
      reason: `Privilege wrapper "${bin}" is forbidden for MCP servers (OWASP MCP02/MCP05).`,
    };
  }
  if (POSIX_SHELLS.has(bin) || WINDOWS_SHELLS.has(bin)) {
    return {
      ok: false,
      code: "shell-wrapper",
      reason: `Shell wrapper "${bin}" is forbidden for MCP servers (OWASP MCP05). Point directly at npx, uvx, or a safe executable.`,
    };
  }
  if (bin === "env") {
    let idx = 0;
    while (idx < entryArgs.length) {
      const tok = entryArgs[idx] ?? "";
      if (tok === "--") {
        idx += 1;
        break;
      }
      if (tok.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
        idx += 1;
        continue;
      }
      break;
    }
    const innerTok = entryArgs[idx];
    const inner = innerTok ? normalizeBinary(innerTok) : "";
    if (PRIVILEGE_WRAPPERS.has(inner)) {
      return {
        ok: false,
        code: "privilege-wrapper",
        reason: `Wrapped privilege escalation "${inner}" via "env" is forbidden.`,
      };
    }
    return {
      ok: false,
      code: "shell-wrapper",
      reason:
        'Wrapping MCP commands in "env" is blocked. Configure environment variables in the dedicated Environment fields instead.',
    };
  }
  if (EXEC_WRAPPERS.has(bin)) {
    return {
      ok: false,
      code: "shell-wrapper",
      reason: `Command/process wrapper "${bin}" is forbidden for MCP servers (OWASP MCP05). Invoke the target executable directly.`,
    };
  }
  if (/\.(?:cmd|bat|ps1|vbs|vbe|hta)$/i.test(trimmedCmd)) {
    return {
      ok: false,
      code: "shell-wrapper",
      reason: `Batch/script wrapper "${trimmedCmd}" is forbidden; invoke a native executable directly.`,
    };
  }
  if (options.disallowNestedRunners && (NODE_RUNNERS.has(bin) || bin === "uvx" || bin === "uv")) {
    return {
      ok: false,
      code: "shell-wrapper",
      reason: `Nested ephemeral package runner "${bin}" inside a package entry command is forbidden.`,
    };
  }

  // Reject unpinned alternative ephemeral runners (npm exec, pnpm dlx, yarn dlx, bun x, pipx run, etc.).
  if (bin === "pipx" || bin === "npm" || bin === "pnpm" || bin === "yarn") {
    return {
      ok: false,
      code: "launcher-validation-failed",
      reason: `Unpinned package manager runner "${bin}" is blocked (OWASP MCP04). Use version-pinned npx/uvx or a direct local binary instead.`,
    };
  }
  const disallowedSubcommands = ALT_EPHEMERAL_RUNNERS[bin];
  if (disallowedSubcommands) {
    const firstNonFlag = entryArgs.find((arg) => arg.length > 0 && !arg.startsWith("-"))?.toLowerCase();
    if (firstNonFlag && disallowedSubcommands.has(firstNonFlag)) {
      return {
        ok: false,
        code: "launcher-validation-failed",
        reason: `Unpinned ephemeral runner "${bin} ${firstNonFlag}" is blocked (OWASP MCP04). Use version-pinned npx/uvx or a direct local binary instead.`,
      };
    }
  }

  // Python interpreters (python, python3, python3.12, py, pypy3, ...)
  if (PYTHON_INTERPRETER_RE.test(bin)) {
    for (let i = 0; i < entryArgs.length; i += 1) {
      const arg = entryArgs[i] ?? "";
      if (arg === "--") break;
      if (arg === "-") {
        return {
          ok: false,
          code: "inline-code-exec",
          reason: `Executing Python code from stdin ("${bin} -") is forbidden; point at a concrete server script.`,
        };
      }
      if (PYTHON_VALUE_FLAGS.has(arg)) {
        i += 1;
        continue;
      }
      if (arg.startsWith("--")) {
        if (arg === "--command" || arg.startsWith("--command=")) {
          return {
            ok: false,
            code: "inline-code-exec",
            reason: `Inline code execution flag "${arg}" on "${bin}" is forbidden.`,
          };
        }
        continue;
      }
      if (arg.startsWith("-")) {
        if (/^-[A-Za-z]*c/.test(arg)) {
          return {
            ok: false,
            code: "inline-code-exec",
            reason: `Inline code execution flag "${arg}" on "${bin}" is forbidden; point at a concrete server file instead.`,
          };
        }
        continue;
      }
      // First positional script path reached; remaining args belong to the MCP server script.
      break;
    }
  }

  // Node / Bun interpreters: block -e/--eval/-p/--print and preload/import flags (-r/--require/--import/--loader/--preload)
  if (bin === "node" || bin === "nodejs" || bin === "bun") {
    for (let i = 0; i < entryArgs.length; i += 1) {
      const arg = entryArgs[i] ?? "";
      if (arg === "--") break;
      if (arg === "-") {
        return {
          ok: false,
          code: "inline-code-exec",
          reason: `Executing ${bin} code from stdin ("-") is forbidden; point at a concrete server script.`,
        };
      }
      if (NODE_VALUE_FLAGS.has(arg)) {
        i += 1;
        continue;
      }
      if (arg.startsWith("--")) {
        const flagName = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
        if (NODE_DANGEROUS_LONG_FLAGS.has(flagName)) {
          return {
            ok: false,
            code: "inline-code-exec",
            reason: `Inline code execution or module-preload flag "${flagName}" on "${bin}" is forbidden.`,
          };
        }
        continue;
      }
      if (arg.startsWith("-")) {
        if (/^-[A-Za-z]*[epr]/.test(arg)) {
          return {
            ok: false,
            code: "inline-code-exec",
            reason: `Inline code execution or preload flag "${arg}" on "${bin}" is forbidden.`,
          };
        }
        continue;
      }
      break;
    }
  }

  // Deno: block `deno eval` and remote/inline specifiers in `deno run|serve|task|test`
  if (bin === "deno") {
    const sub = entryArgs[0]?.toLowerCase() ?? "";
    if (sub === "eval" || entryArgs.some((arg) => arg === "--eval" || arg.startsWith("--eval="))) {
      return {
        ok: false,
        code: "inline-code-exec",
        reason: 'Inline code execution with "deno eval" is forbidden.',
      };
    }
    if (sub === "run" || sub === "serve" || sub === "task" || sub === "test") {
      for (const arg of entryArgs.slice(1)) {
        if (REMOTE_OR_INLINE_SPEC_RE.test(arg)) {
          return {
            ok: false,
            code: "url-tarball-forbidden",
            reason: `Remote or inline Deno specifier "${arg}" is forbidden (OWASP MCP04). Use a pinned local script instead.`,
          };
        }
      }
    }
  }

  // Other scripting interpreters with inline execution flags
  if (bin === "awk" || bin === "gawk" || bin === "mawk") {
    return {
      ok: false,
      code: "inline-code-exec",
      reason: `Inline script interpreter "${bin}" is forbidden as an MCP launcher.`,
    };
  }
  if (bin === "ruby" || bin === "perl" || bin === "php" || bin === "lua") {
    for (const arg of entryArgs) {
      if (arg === "--") break;
      if (!arg.startsWith("-")) break;
      if (arg === "--eval" || arg.startsWith("--eval=") || /^-[A-Za-z]*[eEr]/.test(arg)) {
        return {
          ok: false,
          code: "inline-code-exec",
          reason: `Inline code execution flag "${arg}" on "${bin}" is forbidden.`,
        };
      }
    }
  }

  return { ok: true };
}

/**
 * Shared strict token-array validator for MCP commands + args.
 * Used identically by `parsePastedMcpCommand`, `validateMcpLauncherCommand`, `buildCustomStdioConfig`,
 * `probeStdioMcpTools`, and `approveAndPinMcpServer` so no caller can bypass runner or entry checks.
 */
export function parseAndValidateMcpCommandTokens(
  rawCommand: string,
  rawArgs: readonly string[],
): ParsePastedMcpCommandResult {
  const command = rawCommand.trim();
  if (!command) {
    return {
      ok: false,
      code: "empty-command",
      reason: "Paste an npx, uvx, or direct local binary MCP command first.",
      warnings: [],
    };
  }
  if (rawArgs.length >= MAX_TOKENS) {
    return {
      ok: false,
      code: "command-too-long",
      reason: `Command exceeds maximum allowed ${MAX_TOKENS} tokens.`,
      warnings: [],
    };
  }
  if (hasControlChars(rawCommand) || rawArgs.some((a) => hasControlChars(a))) {
    return {
      ok: false,
      code: "control-character",
      reason: "MCP command contains forbidden control characters (newlines, NUL, or control bytes).",
      warnings: [],
    };
  }
  if (SHELL_META_ANYWHERE_RE.test(command) || rawArgs.some((a) => SHELL_META_ANYWHERE_RE.test(a))) {
    return {
      ok: false,
      code: "shell-metacharacter",
      reason:
        "MCP command contains forbidden shell metacharacters (;, &&, ||, |, backticks, $(...), >, or <).",
      warnings: [],
    };
  }

  const args = [...rawArgs];
  const bin = normalizeBinary(command);

  // Node ephemeral runners: npx, pnpx, bunx
  if (NODE_RUNNERS.has(bin)) {
    const packages: ParsedPackageSpecSlot[] = [];
    let sawExplicitPackageFlag = false;
    let positionalIndex: number | null = null;

    for (let i = 0; i < args.length; i += 1) {
      const tok = args[i] ?? "";
      if (tok === "--") {
        if (i + 1 >= args.length || !args[i + 1]) {
          return {
            ok: false,
            code: "missing-package",
            reason: `Missing command or package specifier after "${bin} --".`,
            warnings: [],
          };
        }
        positionalIndex = i + 1;
        break;
      }
      if (ALLOWED_NPM_RUNNER_BOOL_FLAGS.has(tok)) {
        continue;
      }
      if (tok === "-p" || tok === "--package") {
        const next = args[i + 1];
        if (!next) {
          return {
            ok: false,
            code: "missing-package",
            reason: `Option "${tok}" requires a package specifier.`,
            warnings: [],
          };
        }
        const parsed = parseNpmPackageSpec(next, i + 1, "");
        if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason, warnings: [] };
        packages.push(parsed.slot);
        sawExplicitPackageFlag = true;
        i += 1;
        continue;
      }
      if (tok.startsWith("--package=")) {
        const rawSpec = tok.slice("--package=".length);
        const parsed = parseNpmPackageSpec(rawSpec, i, "--package=");
        if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason, warnings: [] };
        packages.push(parsed.slot);
        sawExplicitPackageFlag = true;
        continue;
      }
      if (tok.startsWith("-")) {
        const isRegistryFlag = tok === "--registry" || tok.startsWith("--registry=");
        return {
          ok: false,
          code: isRegistryFlag ? "registry-disallowed-host" : "shell-wrapper",
          reason: `Disallowed ${bin} runner option "${tok}" (only allowlisted flags -y/-q/-p/--package/--no/--offline are permitted before the package).`,
          warnings: [],
        };
      }
      positionalIndex = i;
      break;
    }

    if (sawExplicitPackageFlag) {
      if (positionalIndex === null) {
        return {
          ok: false,
          code: "missing-package",
          reason: `Option -p/--package on "${bin}" requires a package entry command to run.`,
          warnings: [],
        };
      }
      const entryCmd = args[positionalIndex] ?? "";
      const entryArgs = args.slice(positionalIndex + 1);
      const entryCheck = validateExecutedEntryCommand(entryCmd, entryArgs, {
        disallowNestedRunners: true,
      });
      if (!entryCheck.ok) {
        return { ok: false, code: entryCheck.code, reason: entryCheck.reason, warnings: [] };
      }
    } else {
      if (positionalIndex === null) {
        return {
          ok: false,
          code: "missing-package",
          reason: `No npm package specifier found after "${bin}".`,
          warnings: [],
        };
      }
      const targetSpec = args[positionalIndex] ?? "";
      const targetEntryCheck = validateExecutedEntryCommand(
        targetSpec,
        args.slice(positionalIndex + 1),
        { disallowNestedRunners: true },
      );
      if (!targetEntryCheck.ok) {
        return {
          ok: false,
          code: targetEntryCheck.code,
          reason: targetEntryCheck.reason,
          warnings: [],
        };
      }
      const parsed = parseNpmPackageSpec(targetSpec, positionalIndex, "");
      if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason, warnings: [] };
      packages.push(parsed.slot);
    }

    if (packages.length === 0) {
      return {
        ok: false,
        code: "missing-package",
        reason: `No npm package specifier found after "${bin}".`,
        warnings: [],
      };
    }

    return {
      ok: true,
      ecosystem: "npm",
      command,
      args,
      packages,
      warnings: [],
    };
  }

  // Python ephemeral runners: uvx, uv tool run, uv run
  const isUvToolRun = bin === "uv" && args[0] === "tool" && args[1] === "run";
  const isUvRun = bin === "uv" && args[0] === "run";
  if (bin === "uvx" || isUvToolRun || isUvRun) {
    const startIdx = isUvToolRun ? 2 : isUvRun ? 1 : 0;
    const packages: ParsedPackageSpecSlot[] = [];
    let sawFromFlag = false;
    let positionalIndex: number | null = null;

    for (let i = startIdx; i < args.length; i += 1) {
      const tok = args[i] ?? "";
      if (tok === "--") {
        if (i + 1 >= args.length || !args[i + 1]) {
          return {
            ok: false,
            code: "missing-package",
            reason: `Missing command or package specifier after "${command} --".`,
            warnings: [],
          };
        }
        positionalIndex = i + 1;
        break;
      }
      if (ALLOWED_UVX_RUNNER_BOOL_FLAGS.has(tok)) {
        continue;
      }
      if (tok === "--from" || tok === "--with") {
        const next = args[i + 1];
        if (!next) {
          return {
            ok: false,
            code: "missing-package",
            reason: `Option "${tok}" requires a package specifier.`,
            warnings: [],
          };
        }
        const parsed = parsePypiPackageSpec(next, i + 1, "");
        if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason, warnings: [] };
        packages.push(parsed.slot);
        if (tok === "--from") sawFromFlag = true;
        i += 1;
        continue;
      }
      if (tok.startsWith("--from=")) {
        const parsed = parsePypiPackageSpec(tok.slice("--from=".length), i, "--from=");
        if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason, warnings: [] };
        packages.push(parsed.slot);
        sawFromFlag = true;
        continue;
      }
      if (tok.startsWith("--with=")) {
        const parsed = parsePypiPackageSpec(tok.slice("--with=".length), i, "--with=");
        if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason, warnings: [] };
        packages.push(parsed.slot);
        continue;
      }
      if (tok === "-p" || tok === "--python") {
        const next = args[i + 1] ?? "";
        if (!SAFE_PYTHON_VERSION_ARG_RE.test(next)) {
          return {
            ok: false,
            code: "shell-wrapper",
            reason: `Option "${tok}" only accepts a Python 3 version token (e.g. "3.12"), got "${next || "(missing)"}".`,
            warnings: [],
          };
        }
        i += 1;
        continue;
      }
      if (tok.startsWith("--python=")) {
        const ver = tok.slice("--python=".length);
        if (!SAFE_PYTHON_VERSION_ARG_RE.test(ver)) {
          return {
            ok: false,
            code: "shell-wrapper",
            reason: `Option "--python=" only accepts a Python 3 version token (e.g. "3.12"), got "${ver || "(empty)"}".`,
            warnings: [],
          };
        }
        continue;
      }
      if (tok.startsWith("-")) {
        const isIndexFlag =
          tok.startsWith("-i") ||
          tok.startsWith("-f") ||
          tok.startsWith("--index") ||
          tok.startsWith("--extra-index") ||
          tok.startsWith("--default-index") ||
          tok.startsWith("--find-links");
        return {
          ok: false,
          code: isIndexFlag ? "registry-disallowed-host" : "shell-wrapper",
          reason: `Disallowed ${bin} runner option "${tok}" (only allowlisted flags --from/--with/-p/--python/-q/--offline/--no-cache are permitted before the package).`,
          warnings: [],
        };
      }
      positionalIndex = i;
      break;
    }

    if (sawFromFlag) {
      if (positionalIndex === null) {
        return {
          ok: false,
          code: "missing-package",
          reason: `Option --from on "${command}" requires a console script entry point.`,
          warnings: [],
        };
      }
      const entryCmd = args[positionalIndex] ?? "";
      const entryArgs = args.slice(positionalIndex + 1);
      const entryCheck = validateExecutedEntryCommand(entryCmd, entryArgs, {
        disallowNestedRunners: true,
      });
      if (!entryCheck.ok) {
        return { ok: false, code: entryCheck.code, reason: entryCheck.reason, warnings: [] };
      }
    } else {
      if (positionalIndex === null) {
        return {
          ok: false,
          code: "missing-package",
          reason: `No Python package specifier found after "${command}".`,
          warnings: [],
        };
      }
      const targetSpec = args[positionalIndex] ?? "";
      const targetEntryCheck = validateExecutedEntryCommand(
        targetSpec,
        args.slice(positionalIndex + 1),
        { disallowNestedRunners: true },
      );
      if (!targetEntryCheck.ok) {
        return {
          ok: false,
          code: targetEntryCheck.code,
          reason: targetEntryCheck.reason,
          warnings: [],
        };
      }
      const parsed = parsePypiPackageSpec(targetSpec, positionalIndex, "");
      if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason, warnings: [] };
      packages.push(parsed.slot);
    }

    if (packages.length === 0) {
      return {
        ok: false,
        code: "missing-package",
        reason: `No Python package specifier found after "${command}".`,
        warnings: [],
      };
    }

    return {
      ok: true,
      ecosystem: "pypi",
      command,
      args,
      packages,
      warnings: [],
    };
  }

  // Direct local binary command: validate against all shell/wrapper/alt-runner/interpreter rules AND `validateMcpStdioLauncher`.
  const directEntryCheck = validateExecutedEntryCommand(command, args);
  if (!directEntryCheck.ok) {
    return {
      ok: false,
      code: directEntryCheck.code,
      reason: directEntryCheck.reason,
      warnings: [],
    };
  }
  const directCheck = validateMcpStdioLauncher(command, args);
  if (!directCheck.ok || directCheck.blocked) {
    return {
      ok: false,
      code: "launcher-validation-failed",
      reason: directCheck.violations[0]?.message ?? "Direct MCP launcher failed validation.",
      warnings: [],
    };
  }

  return {
    ok: true,
    ecosystem: "binary",
    command,
    args,
    packages: [],
    warnings: [
      "Direct local executable detected (no registry package to pin). Verify the local binary path and review MCP03 tool schemas before approving.",
    ],
  };
}

/**
 * Validates a stdio launcher command + args against OWASP MCP04/MCP05 rules using the exact
 * same strict token-array validator as `parsePastedMcpCommand`, PLUS `validateMcpStdioLauncher`
 * from `src/core/mcpClient.ts`.
 */
export function validateMcpLauncherCommand(
  command: string,
  args: readonly string[] = [],
  options: { allowUnsafeLauncher?: boolean } = {},
): McpLauncherValidationResult {
  const parsed = parseAndValidateMcpCommandTokens(command, args);
  if (!parsed.ok) {
    return {
      ok: false,
      blocked: true,
      violations: [
        {
          code: mapPinErrorToLauncherViolationCode(parsed.code),
          severity: "critical",
          message: parsed.reason,
          remediation:
            "Use a version-pinned npx/uvx package specifier or a safe direct local executable without shell/interpreter/flag bypasses.",
        },
      ],
      warnings: [],
    };
  }

  const unpinned = parsed.packages.filter((slot) => !slot.alreadyPinned);
  if (unpinned.length > 0 && options.allowUnsafeLauncher !== true) {
    return {
      ok: false,
      blocked: true,
      violations: [
        {
          code: "MCP_UNPINNED_PACKAGE",
          severity: "critical",
          message: `Unpinned package specifier "${unpinned.map((u) => u.rawSpec).join(", ")}" is blocked by default (OWASP MCP04).`,
          remediation: "Resolve and pin an exact immutable version before executing.",
        },
      ],
      warnings: [],
    };
  }

  return validateMcpStdioLauncher(command.trim(), args, options);
}
