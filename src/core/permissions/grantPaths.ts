import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  classifyToolSequenceRole,
  hasShellExpansion,
  resolvePath,
} from "../riskRules.ts";
import { parseSimpleCommandLine } from "../shell.ts";
import { stringField } from "./requestsAndState.ts";
import {
  INLINE_EXEC_FLAG_RE,
  OUTBOUND_EXFIL_TOOLS,
  PATH_BEARING_TOOLS,
  SAFE_GRANT_FILE_COMMANDS,
  TOOLS_DEF,
} from "./toolsAndSets.ts";
import type { PolicyContext } from "./types.ts";

export function isOutboundUnderTaint(
  toolName: string,
  input: unknown,
  context: PolicyContext,
  verdictReason?: string,
): boolean {
  if (OUTBOUND_EXFIL_TOOLS.has(toolName)) return true;
  if (toolName === TOOLS_DEF.open) {
    const target = stringField(input, "target") ?? "";
    return /^https?:\/\//i.test(target);
  }
  if (toolName.startsWith("mcp:")) {
    if (classifyToolSequenceRole(toolName, input, { context }).role === "exfil_egress") {
      return true;
    }
    if (
      verdictReason &&
      /(?:modify external state or reach open-world endpoints|blocked by per-tool permission scope|lockfile drift)/i.test(
        verdictReason,
      )
    ) {
      return true;
    }
  }
  if (toolName.startsWith("plugin:")) {
    if (
      !context.pluginPolicy ||
      classifyToolSequenceRole(toolName, input, { context }).role === "exfil_egress"
    ) {
      return true;
    }
  }
  return false;
}

export async function resolveGrantPaths(
  toolName: string,
  input: unknown,
  context: PolicyContext,
): Promise<{ paths: string[]; requiresPathMatch: boolean; unresolvable: boolean }> {
  if (toolName === TOOLS_DEF.readFile || toolName === TOOLS_DEF.writeFile) {
    const raw = stringField(input, "path");
    if (!raw) return { paths: [], requiresPathMatch: true, unresolvable: true };
    return {
      paths: [await resolvePath(raw, context)],
      requiresPathMatch: true,
      unresolvable: false,
    };
  }
  if (toolName === TOOLS_DEF.findFiles) {
    const raw = stringField(input, "folder")?.trim() || (context.home ?? homedir());
    return {
      paths: [await resolvePath(raw, context)],
      requiresPathMatch: true,
      unresolvable: false,
    };
  }
  if (toolName === TOOLS_DEF.batchOrganize) {
    const rawDir = stringField(input, "directory")?.trim();
    const home = context.home ?? homedir();
    const scope = stringField(input, "scope")?.trim();
    const target = rawDir
      ? rawDir
      : scope === "screenshots"
        ? join(home, "Pictures", "Screenshots")
        : join(home, "Downloads");
    if (!target || target.includes("\0")) {
      return { paths: [], requiresPathMatch: true, unresolvable: true };
    }
    return {
      paths: [await resolvePath(target, context)],
      requiresPathMatch: true,
      unresolvable: false,
    };
  }
  if (toolName === TOOLS_DEF.open) {
    const target = stringField(input, "target") ?? "";
    if (/^https?:\/\//i.test(target)) {
      return { paths: [], requiresPathMatch: false, unresolvable: false };
    }
    if (!target.trim()) return { paths: [], requiresPathMatch: true, unresolvable: true };
    return {
      paths: [await resolvePath(target, context)],
      requiresPathMatch: true,
      unresolvable: false,
    };
  }
  if (toolName === TOOLS_DEF.phone && stringField(input, "action") === "send_file") {
    const raw = stringField(input, "path");
    if (!raw) return { paths: [], requiresPathMatch: true, unresolvable: true };
    return {
      paths: [await resolvePath(raw, context)],
      requiresPathMatch: true,
      unresolvable: false,
    };
  }
  if (toolName === TOOLS_DEF.runCommand || toolName === TOOLS_DEF.startMission) {
    const cmd = stringField(input, "command") ?? "";
    if (hasShellExpansion(cmd)) return { paths: [], requiresPathMatch: true, unresolvable: true };
    const parsed = parseSimpleCommandLine(cmd);
    if (!parsed) return { paths: [], requiresPathMatch: true, unresolvable: true };
    const resolved: string[] = [];
    for (const seg of parsed.commands) {
      const rawBin = seg[0] ?? "";
      if (
        !rawBin ||
        rawBin.includes("\\") ||
        (rawBin.includes("/") && !rawBin.startsWith("/bin/") && !rawBin.startsWith("/usr/bin/"))
      ) {
        return { paths: [], requiresPathMatch: true, unresolvable: true };
      }
      const bin = basename(rawBin).toLowerCase();
      if (!SAFE_GRANT_FILE_COMMANDS.has(bin)) {
        return { paths: [], requiresPathMatch: true, unresolvable: true };
      }
      const hasUnsafeArgChars = (val: string): boolean =>
        val.trim() === "" ||
        /[\s\0;|&<>()`${}]/.test(val) ||
        val === ";" ||
        val.includes("://") ||
        /^[A-Za-z]:(?![\\/])/.test(val);
      let expectPathArg = false;
      let afterDoubleDash = false;
      for (const arg of seg.slice(1)) {
        if (expectPathArg) {
          expectPathArg = false;
          if (hasUnsafeArgChars(arg)) {
            return { paths: [], requiresPathMatch: true, unresolvable: true };
          }
          resolved.push(await resolvePath(arg, context));
          continue;
        }
        if (!afterDoubleDash && arg === "--") {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash && INLINE_EXEC_FLAG_RE.test(arg)) {
          return { paths: [], requiresPathMatch: true, unresolvable: true };
        }
        if (!afterDoubleDash && arg.startsWith("--")) {
          const eqIdx = arg.indexOf("=");
          if (eqIdx >= 0) {
            const flagName = arg.slice(0, eqIdx).toLowerCase();
            const val = arg.slice(eqIdx + 1);
            if (
              flagName === "--target-directory" ||
              flagName === "--output" ||
              flagName === "--files0-from" ||
              flagName === "--reference" ||
              flagName === "--backup-dir"
            ) {
              if (hasUnsafeArgChars(val)) {
                return { paths: [], requiresPathMatch: true, unresolvable: true };
              }
              resolved.push(await resolvePath(val, context));
              continue;
            }
            return { paths: [], requiresPathMatch: true, unresolvable: true };
          }
          const flagLower = arg.toLowerCase();
          if (
            flagLower === "--target-directory" ||
            flagLower === "--output" ||
            flagLower === "--files0-from" ||
            flagLower === "--reference" ||
            flagLower === "--backup-dir"
          ) {
            expectPathArg = true;
          }
          continue;
        }
        if (!afterDoubleDash && arg.startsWith("-") && arg.length > 1) {
          const pathFlagChar =
            bin === "cp" || bin === "mv" || bin === "ln"
              ? "t"
              : bin === "sort"
                ? "o"
                : null;
          if (pathFlagChar) {
            const flagMatch = /^-([A-Za-z]+)(.*)$/.exec(arg);
            const leadingFlags = flagMatch?.[1] ?? "";
            const flagIdx = leadingFlags.indexOf(pathFlagChar);
            if (flagIdx >= 0) {
              const attached = arg.slice(1 + flagIdx + 1);
              if (attached.length > 0) {
                if (hasUnsafeArgChars(attached)) {
                  return { paths: [], requiresPathMatch: true, unresolvable: true };
                }
                resolved.push(await resolvePath(attached, context));
              } else {
                expectPathArg = true;
              }
              continue;
            }
          }
          if (!/^-(?:[A-Za-z]+|\d+|[ncq]\d+)$/.test(arg)) {
            return { paths: [], requiresPathMatch: true, unresolvable: true };
          }
          continue;
        }
        if (hasUnsafeArgChars(arg)) {
          return { paths: [], requiresPathMatch: true, unresolvable: true };
        }
        resolved.push(await resolvePath(arg, context));
      }
      if (expectPathArg) {
        return { paths: [], requiresPathMatch: true, unresolvable: true };
      }
    }
    return {
      paths: resolved,
      requiresPathMatch: true,
      unresolvable: resolved.length === 0,
    };
  }
  if (toolName === TOOLS_DEF.remote) {
    const action = stringField(input, "action");
    if (action === "list") {
      return { paths: [], requiresPathMatch: false, unresolvable: false };
    }
    if (action === "send_file") {
      const local = stringField(input, "local");
      if (!local?.trim()) return { paths: [], requiresPathMatch: true, unresolvable: true };
      return {
        paths: [await resolvePath(local, context)],
        requiresPathMatch: true,
        unresolvable: false,
      };
    }
    if (action === "fetch_file") {
      const remotePath = stringField(input, "path") ?? "";
      if (!remotePath.trim()) return { paths: [], requiresPathMatch: true, unresolvable: true };
      const machineName = stringField(input, "machine") ?? "machine";
      const folder =
        machineName
          .toLowerCase()
          .replace(/[^\p{L}\p{N}]+/gu, "-")
          .replace(/^-+|-+$/g, "") || "machine";
      const name = basename(remotePath) || "file";
      const localDest = await resolvePath(
        join(context.workspace, `from-${folder}`, name),
        context,
      );
      return { paths: [localDest], requiresPathMatch: true, unresolvable: false };
    }
    return { paths: [], requiresPathMatch: true, unresolvable: false };
  }
  return {
    paths: [],
    requiresPathMatch: PATH_BEARING_TOOLS.has(toolName),
    unresolvable: false,
  };
}
