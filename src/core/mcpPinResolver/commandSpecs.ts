import { basename as pathBasename, win32 as win32Path } from "node:path";
import type { McpPinErrorCode } from "../../shared/mcpDirectoryIpc.ts";
import {
  COMMIT_SHA_RE,
  EXACT_NPM_SEMVER_RE,
  EXACT_PYPI_VERSION_RE,
  MAX_TOKENS,
  NPM_PACKAGE_NAME_RE,
  PYPI_BASE_NAME_RE,
  PYPI_EXTRAS_RE,
} from "./constants.ts";
import type { ParsedPackageSpecSlot } from "./types.ts";

export function normalizeBinary(command: string): string {
  const trimmed = command.trim();
  const winBase = win32Path.basename(trimmed);
  const base = pathBasename(winBase).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|com|ps1)$/i, "");
}

export function mapPinErrorToLauncherViolationCode(
  code: McpPinErrorCode,
): "MCP_SHELL_WRAPPER" | "MCP_UNPINNED_PACKAGE" | "MCP_PRIVILEGE_WRAPPER" {
  if (code === "privilege-wrapper") return "MCP_PRIVILEGE_WRAPPER";
  if (
    code === "floating-version-specifier" ||
    code === "missing-package" ||
    code === "invalid-package-name" ||
    code === "unpinned-git-ref" ||
    code === "url-tarball-forbidden" ||
    code === "registry-disallowed-host"
  ) {
    return "MCP_UNPINNED_PACKAGE";
  }
  return "MCP_SHELL_WRAPPER";
}

export function tokenizeWithoutShell(
  raw: string,
): { ok: true; tokens: string[] } | { ok: false; code: McpPinErrorCode; reason: string } {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i] ?? "";
    const next = raw[i + 1] ?? "";

    if (quote === null) {
      if (ch === " ") {
        if (inToken) {
          tokens.push(current);
          current = "";
          inToken = false;
          if (tokens.length > MAX_TOKENS) {
            return {
              ok: false,
              code: "command-too-long",
              reason: `Command exceeds maximum allowed ${MAX_TOKENS} tokens.`,
            };
          }
        }
        continue;
      }
      if (ch === "&") {
        return {
          ok: false,
          code: "shell-metacharacter",
          reason: 'Rejected shell metacharacter "&" in pasted MCP command.',
        };
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        inToken = true;
        continue;
      }
      if (ch === "\\" && (next === " " || next === '"' || next === "'")) {
        current += next;
        inToken = true;
        i += 1;
        continue;
      }
      current += ch;
      inToken = true;
    } else if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
    } else {
      // Inside double quotes: only unescape `\"` and `\\` so Windows paths stay intact.
      if (ch === "\\" && (next === '"' || next === "\\")) {
        current += next;
        i += 1;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
    }
  }

  if (quote !== null) {
    return {
      ok: false,
      code: "unterminated-quote",
      reason: `Unterminated ${quote === "'" ? "single" : "double"} quote in pasted MCP command.`,
    };
  }

  if (inToken) {
    tokens.push(current);
  }
  return { ok: true, tokens };
}

export function classifyGitOrUrlSpec(
  rawSpec: string,
  ecosystem: "npm" | "pypi",
): { kind: "none" } | { kind: "pinned-git"; sha: string } | { kind: "error"; code: McpPinErrorCode; reason: string } {
  const trimmed = rawSpec.trim();

  if (
    /^(?:https?|file|ftp):/i.test(trimmed) ||
    /\.(?:tgz|tar\.gz|tar|whl|zip)(?:$|[?#])/i.test(trimmed)
  ) {
    return {
      kind: "error",
      code: "url-tarball-forbidden",
      reason: `Direct URL tarballs, wheels, or file:// packages ("${trimmed}") are forbidden (OWASP MCP04). Use a version-pinned registry package or a 40-char git commit SHA.`,
    };
  }

  if (/^(?:git\+|git:|ssh:|github:|gitlab:|bitbucket:)/i.test(trimmed)) {
    if (!/^git\+https:\/\//i.test(trimmed)) {
      return {
        kind: "error",
        code: "unpinned-git-ref",
        reason: `Git MCP specifier "${trimmed}" must use git+https:// pinned to an immutable 40-char commit SHA.`,
      };
    }
    const sep = ecosystem === "npm" ? "#" : "@";
    const idx = trimmed.lastIndexOf(sep);
    if (idx <= "git+https://".length) {
      return {
        kind: "error",
        code: "unpinned-git-ref",
        reason: `Unpinned git MCP specifier "${trimmed}" is blocked. Pin an exact 40-char commit SHA (${sep}<40-hex-sha>).`,
      };
    }
    const repoPart = trimmed.slice("git+".length, idx);
    const refPart = trimmed.slice(idx + 1);
    let parsedRepo: URL;
    try {
      parsedRepo = new URL(repoPart);
    } catch {
      return {
        kind: "error",
        code: "unpinned-git-ref",
        reason: `Malformed git repository URL in "${trimmed}".`,
      };
    }
    if (parsedRepo.protocol !== "https:" || parsedRepo.username || parsedRepo.password) {
      return {
        kind: "error",
        code: "unpinned-git-ref",
        reason: `Git MCP URL must use https:// without embedded credentials ("${trimmed}").`,
      };
    }
    if (!COMMIT_SHA_RE.test(refPart)) {
      return {
        kind: "error",
        code: "unpinned-git-ref",
        reason: `Mutable git ref "${refPart}" in "${trimmed}" is blocked; only immutable 40-char commit SHAs are allowed.`,
      };
    }
    return { kind: "pinned-git", sha: refPart.toLowerCase() };
  }

  return { kind: "none" };
}

export function parseNpmPackageSpec(
  rawSpec: string,
  argIndex: number,
  argPrefix: string,
): { ok: true; slot: ParsedPackageSpecSlot } | { ok: false; code: McpPinErrorCode; reason: string } {
  const trimmed = rawSpec.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    return {
      ok: false,
      code: "missing-package",
      reason: "Missing npm package specifier.",
    };
  }
  const gitOrUrl = classifyGitOrUrlSpec(trimmed, "npm");
  if (gitOrUrl.kind === "error") {
    return { ok: false, code: gitOrUrl.code, reason: gitOrUrl.reason };
  }
  if (gitOrUrl.kind === "pinned-git") {
    return {
      ok: true,
      slot: {
        ecosystem: "npm",
        argIndex,
        argPrefix,
        rawSpec: trimmed,
        packageName: trimmed,
        alreadyPinned: true,
        pinnedVersion: gitOrUrl.sha,
      },
    };
  }

  const searchFrom = trimmed.startsWith("@") ? trimmed.indexOf("/") + 1 : 0;
  if (trimmed.startsWith("@") && searchFrom <= 1) {
    return {
      ok: false,
      code: "invalid-package-name",
      reason: `Invalid scoped npm package specifier "${trimmed}".`,
    };
  }
  const atIdx = trimmed.indexOf("@", searchFrom);
  const pkgName = atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
  const verPart = atIdx > 0 ? trimmed.slice(atIdx + 1) : "";

  if (!NPM_PACKAGE_NAME_RE.test(pkgName) || pkgName.includes("..")) {
    return {
      ok: false,
      code: "invalid-package-name",
      reason: `Invalid npm package name "${pkgName}".`,
    };
  }

  if (atIdx < 0) {
    return {
      ok: true,
      slot: {
        ecosystem: "npm",
        argIndex,
        argPrefix,
        rawSpec: trimmed,
        packageName: pkgName,
        alreadyPinned: false,
      },
    };
  }

  if (!EXACT_NPM_SEMVER_RE.test(verPart)) {
    return {
      ok: false,
      code: "floating-version-specifier",
      reason: `Floating or mutable npm version specifier "${trimmed}" is blocked (OWASP MCP04). Use either a bare package name for exact-version pin resolution or an exact immutable version (e.g. "${pkgName}@1.2.3").`,
    };
  }

  return {
    ok: true,
    slot: {
      ecosystem: "npm",
      argIndex,
      argPrefix,
      rawSpec: trimmed,
      packageName: pkgName,
      alreadyPinned: true,
      pinnedVersion: verPart,
    },
  };
}

export function parsePypiPackageSpec(
  rawSpec: string,
  argIndex: number,
  argPrefix: string,
): { ok: true; slot: ParsedPackageSpecSlot } | { ok: false; code: McpPinErrorCode; reason: string } {
  const trimmed = rawSpec.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    return {
      ok: false,
      code: "missing-package",
      reason: "Missing Python package specifier.",
    };
  }
  const gitOrUrl = classifyGitOrUrlSpec(trimmed, "pypi");
  if (gitOrUrl.kind === "error") {
    return { ok: false, code: gitOrUrl.code, reason: gitOrUrl.reason };
  }
  if (gitOrUrl.kind === "pinned-git") {
    return {
      ok: true,
      slot: {
        ecosystem: "pypi",
        argIndex,
        argPrefix,
        rawSpec: trimmed,
        packageName: trimmed,
        alreadyPinned: true,
        pinnedVersion: gitOrUrl.sha,
      },
    };
  }

  // Reject any PEP 440 floating/range/wildcard operators (`>=`, `<=`, `~=`, `!=`, `===`, `>`, `<`, `*`, `,`).
  if (/(?:>=|<=|~=|!=|===|[><*,])/.test(trimmed)) {
    return {
      ok: false,
      code: "floating-version-specifier",
      reason: `Floating or ranged Python package specifier "${trimmed}" is blocked (OWASP MCP04). Use either a bare package name for exact-version pin resolution or an exact "pkg==1.2.3" pin.`,
    };
  }

  const eqMatch = /^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[A-Za-z0-9._,-]+\])?(?:==|@)(.+)$/.exec(trimmed);
  if (eqMatch) {
    const baseName = eqMatch[1] ?? "";
    const extras = eqMatch[2];
    const verPart = (eqMatch[3] ?? "").trim();
    if (!PYPI_BASE_NAME_RE.test(baseName) || baseName.includes("..")) {
      return {
        ok: false,
        code: "invalid-package-name",
        reason: `Invalid PyPI package name "${baseName}".`,
      };
    }
    if (extras && !PYPI_EXTRAS_RE.test(extras)) {
      return {
        ok: false,
        code: "invalid-package-name",
        reason: `Invalid PyPI extras specifier "${extras}".`,
      };
    }
    if (!EXACT_PYPI_VERSION_RE.test(verPart)) {
      return {
        ok: false,
        code: "floating-version-specifier",
        reason: `Mutable or invalid Python version pin "${trimmed}" is blocked (OWASP MCP04). Pin an exact version like "${baseName}==1.2.3".`,
      };
    }
    return {
      ok: true,
      slot: {
        ecosystem: "pypi",
        argIndex,
        argPrefix,
        rawSpec: trimmed,
        packageName: baseName,
        ...(extras ? { extras } : {}),
        alreadyPinned: true,
        pinnedVersion: verPart,
      },
    };
  }

  const bareMatch = /^([A-Za-z0-9][A-Za-z0-9._-]*)(\[[A-Za-z0-9._,-]+\])?$/.exec(trimmed);
  if (!bareMatch) {
    return {
      ok: false,
      code: "invalid-package-name",
      reason: `Invalid PyPI package specifier "${trimmed}".`,
    };
  }
  const baseName = bareMatch[1] ?? "";
  const extras = bareMatch[2];
  if (!PYPI_BASE_NAME_RE.test(baseName) || baseName.includes("..")) {
    return {
      ok: false,
      code: "invalid-package-name",
      reason: `Invalid PyPI package name "${baseName}".`,
    };
  }
  if (extras && !PYPI_EXTRAS_RE.test(extras)) {
    return {
      ok: false,
      code: "invalid-package-name",
      reason: `Invalid PyPI extras specifier "${extras}".`,
    };
  }
  return {
    ok: true,
    slot: {
      ecosystem: "pypi",
      argIndex,
      argPrefix,
      rawSpec: trimmed,
      packageName: baseName,
      ...(extras ? { extras } : {}),
      alreadyPinned: false,
    },
  };
}
