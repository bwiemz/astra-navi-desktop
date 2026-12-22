import { lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { PolicyContext } from "../permissions.ts";
import {
  canonical,
  isBroadPath,
  isDarwinRootSystemSymlink,
  isPrivatePath,
  isSensitivePath,
} from "../riskRules.ts";
import { validateContainerPath } from "./sandboxAndProcess.ts";
import type { WorkspaceMountSpec } from "./types.ts";

export async function validateWorkspaceMounts(
  mounts: readonly (string | WorkspaceMountSpec)[] | undefined,
  context: {
    runtimeDir: string;
    workspaceDir: string;
    dataDir?: string;
    homeDir: string;
  },
): Promise<{ hostPath: string; containerPath: string; readOnly: boolean }[]> {
  if (mounts === undefined) return [];
  if (!Array.isArray(mounts)) {
    throw new Error("Invalid mounts specification: expected an array.");
  }
  if (mounts.length === 0) return [];
  const privateDirs: string[] = [context.runtimeDir];
  if (context.dataDir) privateDirs.push(context.dataDir);
  const xdgData = process.env["XDG_DATA_HOME"];
  if (xdgData) privateDirs.push(join(xdgData, "astra-navi"), join(xdgData, "ai-chan"));

  const ctx: PolicyContext = {
    workspace: context.workspaceDir,
    home: context.homeDir,
    privateDirs,
  };

  const resolved: { hostPath: string; containerPath: string; readOnly: boolean }[] = [];
  const usedContainerPaths = new Set<string>();
  const symlinkAnchors = new Set(
    ["/", context.homeDir, context.workspaceDir, context.runtimeDir, tmpdir()].map((p) =>
      resolve(p),
    ),
  );

  for (let idx = 0; idx < mounts.length; idx += 1) {
    const rawEntry = mounts[idx];
    if (
      !rawEntry ||
      (typeof rawEntry !== "string" && (typeof rawEntry !== "object" || Array.isArray(rawEntry)))
    ) {
      throw new Error("Invalid mount entry.");
    }
    const spec: WorkspaceMountSpec =
      typeof rawEntry === "string" ? { hostPath: rawEntry, readOnly: true } : rawEntry;
    const rawPath = spec.hostPath;
    if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
      throw new Error("Invalid mount path.");
    }
    const expanded =
      rawPath === "~"
        ? context.homeDir
        : rawPath.startsWith("~/")
          ? join(context.homeDir, rawPath.slice(2))
          : rawPath;
    const abs = resolve(context.workspaceDir, expanded);
    const st = await lstat(abs).catch(() => null);
    if (st?.isSymbolicLink() && !(await isDarwinRootSystemSymlink(abs))) {
      throw new Error(`Refused symlink mount "${rawPath}".`);
    }
    let cur = dirname(abs);
    while (cur && !symlinkAnchors.has(cur) && cur !== dirname(cur)) {
      const parentSt = await lstat(cur).catch(() => null);
      if (parentSt?.isSymbolicLink() && !(await isDarwinRootSystemSymlink(cur))) {
        throw new Error(`Refused symlink mount component "${cur}" in "${rawPath}".`);
      }
      cur = dirname(cur);
    }

    const canon = await canonical(abs);
    if (
      isSensitivePath(abs) ||
      isSensitivePath(canon) ||
      isPrivatePath(abs, ctx) ||
      isPrivatePath(canon, ctx) ||
      isBroadPath(abs, context.homeDir) ||
      isBroadPath(canon, context.homeDir)
    ) {
      throw new Error(
        `Host-path isolation refused mounting private/sensitive/broad path "${rawPath}" into isolated workspace.`,
      );
    }
    const containerPath = validateContainerPath(spec.containerPath ?? `/mounts/m${idx}`);
    if (usedContainerPaths.has(containerPath)) {
      throw new Error(`Duplicate container mount path "${containerPath}".`);
    }
    usedContainerPaths.add(containerPath);
    resolved.push({
      hostPath: canon,
      containerPath,
      readOnly: spec.readOnly ?? true,
    });
  }
  return resolved;
}
