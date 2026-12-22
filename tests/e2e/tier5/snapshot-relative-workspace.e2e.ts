import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  probeContractTarget,
  type E2eSandbox,
} from "../harness.ts";

interface SnapshotRecordLike {
  snapshotId: string;
  targets: Array<{
    path: string;
    existedBefore: boolean;
    kind: string;
  }>;
}

interface UndoResultLike {
  ok: boolean;
  restoredPaths: string[];
  removedPaths: string[];
}

interface SnapshotUndoModuleLike extends Record<string, unknown> {
  SnapshotUndoManager?: new (options: Record<string, unknown>) => {
    capturePreChange(req: {
      tool: string;
      paths: readonly string[];
      reason: string;
      workspace?: string;
      allowPrivate?: boolean;
    }): Promise<SnapshotRecordLike>;
    recordPostChange(snapshotId: string): Promise<unknown>;
    undo(snapshotId: string): Promise<UndoResultLike>;
  };
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) await sb.dispose();
  }
});

describe("Tier 5 Adversarial — SnapshotUndoManager Relative Workspace Resolution", () => {
  it("resolves relative paths against req.workspace instead of process.cwd() and blocks relative escapes into ~/.ssh", async () => {
    const sb = await makeSandbox("t5-snapshot-rel-ws");
    const snapMod = await probeContractTarget<SnapshotUndoModuleLike>(CONTRACT_TARGETS.snapshotUndo);
    if (typeof snapMod.SnapshotUndoManager !== "function") {
      throw new Error("Missing SnapshotUndoManager.");
    }

    const nestedHomeSub = join(sb.homeDir, "projects", "app");
    const wsTarget = join(nestedHomeSub, "src");
    await mkdir(wsTarget, { recursive: true });
    await mkdir(join(sb.homeDir, ".ssh"), { recursive: true });
    await writeFile(join(sb.homeDir, ".ssh", "id_rsa"), "PRIVATE_KEY_DO_NOT_SNAP", "utf8");

    const notePath = join(wsTarget, "note.txt");
    await writeFile(notePath, "ORIGINAL_WS_NOTE\n", "utf8");

    expect(process.cwd()).not.toBe(wsTarget);

    const snapshotRoot = join(sb.dataDir, "snapshots");
    const mgr = new snapMod.SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot,
      home: sb.homeDir,
      enableNativeSnapshots: false,
    });

    // Relative path "note.txt" must resolve against wsTarget, NOT process.cwd()
    const snap = await mgr.capturePreChange({
      tool: "edit",
      paths: ["note.txt"],
      workspace: wsTarget,
      reason: "relative-workspace-edit",
    });

    expect(snap.targets).toHaveLength(1);
    expect(snap.targets[0]?.path).toBe(notePath);
    expect(snap.targets[0]?.existedBefore).toBe(true);
    expect(snap.targets[0]?.kind).toBe("file");

    await writeFile(notePath, "MUTATED_WS_NOTE\n", "utf8");
    await mgr.recordPostChange(snap.snapshotId);
    const undone = await mgr.undo(snap.snapshotId);
    expect(undone.ok).toBe(true);
    expect(undone.restoredPaths).toContain(notePath);
    expect(await readFile(notePath, "utf8")).toBe("ORIGINAL_WS_NOTE\n");

    // Relative traversal from wsTarget into ~/.ssh/id_rsa (3 levels up from ~/projects/app/src) MUST be refused
    await expect(
      mgr.capturePreChange({
        tool: "edit",
        paths: ["../../../.ssh/id_rsa"],
        workspace: wsTarget,
        reason: "relative-ssh-escape",
      }),
    ).rejects.toThrow(/private or sensitive/i);

    // Ancestor symlinks inside workspace (outside_link -> outsideDir, etc_link -> /etc) MUST be rejected before any dereference
    const outsideDir = join(sb.tmpDir, "outside_snap_victim");
    await mkdir(outsideDir, { recursive: true });
    const outsideExisting = join(outsideDir, "existing.txt");
    await writeFile(outsideExisting, "OUTSIDE_ORIG", "utf8");

    await symlink(outsideDir, join(wsTarget, "outside_link"));
    await symlink("/etc", join(wsTarget, "etc_link"));

    for (const attackPath of [
      "outside_link/new_outside.txt",
      "outside_link/existing.txt",
      "outside_link/../existing.txt",
      "etc_link/new_evil_conf",
      join(wsTarget, "outside_link", "new_outside.txt"),
    ]) {
      await expect(
        mgr.capturePreChange({
          tool: "write_file",
          paths: [attackPath],
          workspace: wsTarget,
          reason: "ancestor-symlink-escape",
        }),
        `capturePreChange(${attackPath})`,
      ).rejects.toThrow(/symbolic link/i);
    }
    expect(await readFile(outsideExisting, "utf8")).toBe("OUTSIDE_ORIG");

    // Legitimate symlinked workspace root (wsLink -> realWs) still works cleanly for normal files inside workspace
    const realWs = join(sb.tmpDir, "real_ws_root");
    const linkWs = join(sb.tmpDir, "link_ws_root");
    await mkdir(realWs, { recursive: true });
    await symlink(realWs, linkWs);
    const realWsFile = join(realWs, "inside.txt");
    await writeFile(realWsFile, "REAL_WS_ORIG", "utf8");

    const symWsSnap = await mgr.capturePreChange({
      tool: "write_file",
      paths: ["inside.txt"],
      workspace: linkWs,
      reason: "symlinked-workspace-root",
    });
    expect(symWsSnap.targets[0]?.path).toBe(realWsFile);
    await writeFile(realWsFile, "REAL_WS_MUTATED", "utf8");
    await mgr.recordPostChange(symWsSnap.snapshotId);
    const symWsUndo = await mgr.undo(symWsSnap.snapshotId);
    expect(symWsUndo.ok).toBe(true);
    expect(await readFile(realWsFile, "utf8")).toBe("REAL_WS_ORIG");

    // Concurrent undo(sameId) calls must serialize cleanly: 1 succeeds, 9 return already-undone with zero ENOENT throws
    const raceFile = join(wsTarget, "race.txt");
    await writeFile(raceFile, "RACE_ORIGINAL\n", "utf8");
    const raceSnap = await mgr.capturePreChange({
      tool: "edit",
      paths: ["race.txt"],
      workspace: wsTarget,
      reason: "concurrent-undo-test",
    });
    await writeFile(raceFile, "RACE_MUTATED\n", "utf8");
    await mgr.recordPostChange(raceSnap.snapshotId);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => mgr.undo(raceSnap.snapshotId)),
    );
    const successes = results.filter((r) => r.ok);
    const alreadyUndone = results.filter((r) => !r.ok);
    expect(successes).toHaveLength(1);
    expect(alreadyUndone).toHaveLength(9);
    expect(await readFile(raceFile, "utf8")).toBe("RACE_ORIGINAL\n");
  });
});
