import { join } from "node:path";
import {
  buildRefsCloneContract,
  buildVssShadowCreateContract,
  detectWindowsRefsVolume,
  extractWindowsDriveLetter,
} from "../platform/winSandbox.ts";
import { isInside } from "../riskRules.ts";
import { extractTmutilDate } from "./helpers.ts";
import type { SnapshotBackend, SnapshotExecFn, SnapshotRecord } from "./types.ts";

export interface NativeSnapshotDeps {
  enableNativeSnapshots: boolean;
  enableVss: boolean;
  mayKeepPlainCopies: boolean;
  platform: NodeJS.Platform;
  exec: SnapshotExecFn;
  env: NodeJS.ProcessEnv;
  now: () => Date;
  maxTmutilSnapshots: number;
  maxSnapshotCount: number;
  tmutilCooldownMs: number;
  listSnapshots: (limit: number) => Promise<SnapshotRecord[]>;
  updateRecord: (record: SnapshotRecord) => Promise<void>;
}

export async function tryNativeDirectorySnapshot(
  targetDir: string,
  snapshotDir: string,
  snapshotId: string,
  deps: NativeSnapshotDeps,
): Promise<{ backend: SnapshotBackend; nativeRef: string } | null> {
  if (!deps.enableNativeSnapshots) return null;

  const mayKeepPlainCopies = deps.mayKeepPlainCopies;

  if (deps.platform === "linux") {
    // 1. Btrfs subvolume snapshot (only succeeds if targetDir is an actual Btrfs subvolume and permitted).
    if (mayKeepPlainCopies) {
      try {
        await deps.exec("btrfs", ["subvolume", "show", targetDir], { timeoutMs: 3000 });
        const snapSubvol = join(snapshotDir, "native-subvol");
        await deps.exec("btrfs", ["subvolume", "snapshot", "-r", targetDir, snapSubvol], {
          timeoutMs: 8000,
        });
        return { backend: "btrfs-subvolume", nativeRef: snapSubvol };
      } catch {
        // Not a subvolume or unprivileged; try snapper next.
      }
    }

    // 2. Snapper CLI if a matching non-root config exists and succeeds unprivileged.
    try {
      const list = await deps.exec("snapper", ["--no-dbus", "list-configs"], { timeoutMs: 3000 });
      const lines = list.stdout.split(/\r?\n/).slice(2);
      for (const line of lines) {
        const parts = line.split("|").map((s) => s.trim());
        const cfgName = parts[0];
        const subvol = parts[1];
        if (!cfgName || !subvol || subvol === "/") continue;
        if (isInside(targetDir, subvol)) {
          const created = await deps.exec(
            "snapper",
            ["--no-dbus", "-c", cfgName, "create", "--print-number", "--description", snapshotId],
            { timeoutMs: 5000 },
          );
          const snapNum = created.stdout.trim();
          if (/^\d+$/.test(snapNum)) {
            return { backend: "snapper", nativeRef: `${cfgName}:${snapNum}` };
          }
        }
      }
    } catch {
      // Snapper unavailable or unprivileged.
    }
    return null;
  }

  if (deps.platform === "darwin") {
    if (deps.maxTmutilSnapshots <= 0) return null;
    const existingTmutil = (await deps.listSnapshots(Math.max(deps.maxSnapshotCount, 200)))
      .filter((rec) => rec.backend === "apfs-tmutil");
    if (existingTmutil.length > 0) {
      const latestMs = Date.parse(existingTmutil[0]?.createdAt ?? "");
      if (
        Number.isFinite(latestMs) &&
        deps.tmutilCooldownMs > 0 &&
        deps.now().getTime() - latestMs < deps.tmutilCooldownMs
      ) {
        return null;
      }
    }
    if (existingTmutil.length >= deps.maxTmutilSnapshots) {
      const oldestFirst = [...existingTmutil].sort((a, b) =>
        a.createdAt.localeCompare(b.createdAt),
      );
      while (oldestFirst.length >= deps.maxTmutilSnapshots) {
        const oldest = oldestFirst.shift();
        if (!oldest) break;
        const dateToken = extractTmutilDate(oldest.nativeRef);
        if (dateToken) {
          await deps.exec("tmutil", ["deletelocalsnapshots", dateToken], {
            timeoutMs: 8000,
          }).catch(() => undefined);
        }
        const updatedOld: SnapshotRecord = { ...oldest, backend: "cow-journal" };
        delete updatedOld.nativeRef;
        await deps.updateRecord(updatedOld).catch(
          () => undefined,
        );
      }
    }
    try {
      const out = await deps.exec("tmutil", ["localsnapshot"], { timeoutMs: 8000 });
      const ref = out.stdout.trim() || `tmutil:${snapshotId}`;
      return { backend: "apfs-tmutil", nativeRef: ref };
    } catch {
      return null;
    }
  }

  if (deps.platform === "win32") {
    const vol = await detectWindowsRefsVolume(targetDir, deps.exec, "win32", deps.env);
    const srcDrive = extractWindowsDriveLetter(targetDir);
    const dstDrive = extractWindowsDriveLetter(snapshotDir);
    if (
      mayKeepPlainCopies &&
      vol?.isReFS &&
      vol.supportsBlockCloning &&
      srcDrive &&
      dstDrive &&
      srcDrive === dstDrive
    ) {
      try {
        const refsBackupDir = join(snapshotDir, "native-refs");
        const contract = buildRefsCloneContract(targetDir, refsBackupDir, vol, deps.env);
        await deps.exec(contract.program, contract.args, { timeoutMs: 15_000 });
        return { backend: "refs-clone", nativeRef: refsBackupDir };
      } catch {
        // Fall through to VSS or CoW journal.
      }
    }
    if (deps.enableVss) {
      try {
        const vss = buildVssShadowCreateContract(targetDir, deps.env);
        const out = await deps.exec(vss.program, vss.args, { timeoutMs: 15_000 });
        const shadowId = out.stdout.trim() || `vss:${snapshotId}`;
        return { backend: "vss", nativeRef: shadowId };
      } catch {
        // Fall back to CoW journal.
      }
    }
  }

  return null;
}
