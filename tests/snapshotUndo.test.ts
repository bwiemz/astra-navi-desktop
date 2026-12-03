import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ActionLog } from "../src/core/actionLog.ts";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { buildActionPreview, TOOLS } from "../src/core/permissions.ts";
import { buildVssShadowCreateContract } from "../src/core/platform/winSandbox.ts";
import { canonical } from "../src/core/riskRules.ts";
import { SnapshotUndoManager } from "../src/core/snapshotUndo.ts";
import { HerStore } from "../src/core/store.ts";

const execFileAsync = promisify(execFile);
const extraCleanupDirs: string[] = [];

let root: string;
let workspace: string;
let snapshotRoot: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "aichan-snap-"));
  workspace = join(root, "workspace");
  snapshotRoot = join(root, "snapshots");
  await mkdir(workspace, { recursive: true });
  await mkdir(snapshotRoot, { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  while (extraCleanupDirs.length > 0) {
    const d = extraCleanupDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

describe("SnapshotUndoManager & ActionLog F6.3", () => {
  it("captures pre-change snapshots for write_file (overwrite + create) and restores via undo(snapshotId)", async () => {
    const store = new HerStore(":memory:");
    const actionLog = new ActionLog(join(root, "actions.jsonl"), 100, store);
    await actionLog.load();

    const manager = new SnapshotUndoManager({
      snapshotRoot,
      actionLog,
      home: root,
    });

    const existingFile = join(workspace, "notes.txt");
    await writeFile(existingFile, "original content\n", { encoding: "utf8", mode: 0o640 });
    await chmod(existingFile, 0o640);
    const newFile = join(workspace, "brand-new.txt");

    let steps = 0;
    const host: ToolHost = {
      policy: () => ({ workspace, home: root }),
      memory: undefined as never,
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      signal: () => undefined,
      activity: () => undefined,
      ran: () => undefined,
      snapshotBeforeChange: (req) =>
        manager.capturePreChange({
          tool: req.tool,
          paths: req.paths,
          reason: req.reason,
          workspace: req.workspace ?? workspace,
        }),
      snapshotAfterChange: (id) => manager.recordPostChange(id).then(() => undefined),
      audit: (entry) =>
        actionLog.add({
          ...entry,
          at: new Date().toISOString(),
          by: "her",
        }),
      ask: async () => true,
      step: () => (steps += 1),
    };

    const tools = createTools(host);
    const writeFileTool = tools[TOOLS.writeFile];
    if (!writeFileTool) throw new Error("Expected write_file tool");
    // 1. Overwrite existing file
    await writeFileTool.handler({ path: existingFile, content: "overwritten!\n" });
    expect(await readFile(existingFile, "utf8")).toBe("overwritten!\n");

    // 2. Create new file
    await writeFileTool.handler({ path: newFile, content: "created!\n" });
    expect(existsSync(newFile)).toBe(true);

    const recent = actionLog.recent(10);
    expect(recent).toHaveLength(2);
    const snapCreateId = recent[0]?.snapshotId ?? "";
    const snapOverwriteId = recent[1]?.snapshotId ?? "";
    expect(snapCreateId).toMatch(/^snap-/);
    expect(snapOverwriteId).toMatch(/^snap-/);
    expect(actionLog.verifyChain().ok).toBe(true);

    // Undo creation removes newly created file
    const undoCreate = await manager.undo(snapCreateId);
    expect(undoCreate.ok).toBe(true);
    const canonNewFile = await canonical(newFile);
    expect(
      undoCreate.removedPaths.includes(newFile) || undoCreate.removedPaths.includes(canonNewFile),
    ).toBe(true);
    expect(existsSync(newFile)).toBe(false);

    // Undo overwrite restores original bytes and mode
    const undoOverwrite = await manager.undo(snapOverwriteId);
    expect(undoOverwrite.ok).toBe(true);
    const canonExistingFile = await canonical(existingFile);
    expect(
      undoOverwrite.restoredPaths.includes(existingFile) ||
        undoOverwrite.restoredPaths.includes(canonExistingFile),
    ).toBe(true);
    expect(await readFile(existingFile, "utf8")).toBe("original content\n");
    expect((await stat(existingFile)).mode & 0o777).toBe(0o640);

    // Double-undo is refused
    const doubleUndo = await manager.undo(snapOverwriteId);
    expect(doubleUndo.ok).toBe(false);
    expect(doubleUndo.error).toMatch(/already undone/i);

    // ActionLog recorded the undo actions and maintains valid hash chain
    expect(actionLog.verifyChain().ok).toBe(true);
    store.close();
  });

  it("captures workspace snapshot before mutating run_command and restores modified/created/deleted files", async () => {
    const fileA = join(workspace, "a.txt");
    const fileB = join(workspace, "b.txt");
    await writeFile(fileA, "alpha", "utf8");
    await writeFile(fileB, "beta", "utf8");

    const actionLog = new ActionLog(join(root, "actions.jsonl"));
    const manager = new SnapshotUndoManager({
      snapshotRoot,
      actionLog,
      home: root,
    });

    let steps = 0;
    const host: ToolHost = {
      policy: () => ({ workspace, home: root }),
      memory: undefined as never,
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      signal: () => undefined,
      activity: () => undefined,
      ran: () => undefined,
      snapshotBeforeChange: (req) =>
        manager.capturePreChange({
          tool: req.tool,
          paths: req.paths,
          reason: req.reason,
          workspace: req.workspace ?? workspace,
        }),
      snapshotAfterChange: (id) => manager.recordPostChange(id).then(() => undefined),
      audit: (entry) =>
        actionLog.add({
          ...entry,
          at: new Date().toISOString(),
          by: "her",
        }),
      ask: async () => true,
      step: () => (steps += 1),
    };

    const tools = createTools(host);
    const runCmdTool = tools[TOOLS.runCommand];
    if (!runCmdTool) throw new Error("Expected run_command tool");
    await runCmdTool.handler({
      command: "echo mutated > a.txt && rm b.txt && echo added > c.txt",
      why: "Mutate workspace files",
    });

    expect(await readFile(fileA, "utf8")).toBe("mutated\n");
    expect(existsSync(fileB)).toBe(false);
    expect(existsSync(join(workspace, "c.txt"))).toBe(true);

    const snapId = actionLog.recent(1)[0]?.snapshotId ?? "";
    expect(snapId).toBeTruthy();

    const undoRes = await manager.undo(snapId);
    expect(undoRes.ok).toBe(true);
    expect(await readFile(fileA, "utf8")).toBe("alpha");
    expect(await readFile(fileB, "utf8")).toBe("beta");
    expect(existsSync(join(workspace, "c.txt"))).toBe(false);
  });

  it("uses real Btrfs COPYFILE_FICLONE CoW reflinks on Linux Btrfs hosts when available", async () => {
    if (process.platform !== "linux") return;
    const fsType = await execFileAsync("findmnt", ["-n", "-o", "FSTYPE", "--target", homedir()])
      .then((r) => r.stdout.trim().toLowerCase())
      .catch(() => "");
    if (fsType !== "btrfs") return;

    const cacheBase = join(homedir(), ".cache");
    await mkdir(cacheBase, { recursive: true });
    const btrfsTestRoot = await mkdtemp(join(cacheBase, "astranavi-btrfs-snap-"));
    extraCleanupDirs.push(btrfsTestRoot);

    const ws = join(btrfsTestRoot, "ws");
    const snaps = join(btrfsTestRoot, "snaps");
    await mkdir(ws, { recursive: true });
    await mkdir(snaps, { recursive: true });

    const target = join(ws, "data.bin");
    await writeFile(target, "Btrfs CoW reflink payload ".repeat(128), "utf8");

    const manager = new SnapshotUndoManager({
      snapshotRoot: snaps,
      home: btrfsTestRoot,
      enableNativeSnapshots: false,
    });
    const record = await manager.capturePreChange({
      tool: TOOLS.writeFile,
      paths: [target],
      workspace: ws,
      reason: "btrfs-reflink-test",
    });
    expect(record.backend).toBe("btrfs-reflink");

    await writeFile(target, "corrupted", "utf8");
    const undone = await manager.undo(record.snapshotId);
    expect(undone.ok).toBe(true);
    expect(await readFile(target, "utf8")).toBe("Btrfs CoW reflink payload ".repeat(128));
  });

  it("rejects tampered backup SHA-256, invalid snapshotId traversal, and symlink targets", async () => {
    const file = join(workspace, "safe.txt");
    await writeFile(file, "v1", "utf8");

    const manager = new SnapshotUndoManager({ snapshotRoot, home: root });
    const snap = await manager.capturePreChange({
      tool: TOOLS.writeFile,
      paths: [file],
      workspace,
      reason: "test",
    });

    // Tamper with backup file before undo
    await writeFile(join(snapshotRoot, snap.snapshotId, "files", "t0"), "tampered", "utf8");
    await writeFile(file, "v2", "utf8");

    const undoTampered = await manager.undo(snap.snapshotId);
    expect(undoTampered.ok).toBe(false);
    expect(undoTampered.error).toMatch(/integrity/i);
    // Live file was NOT overwritten with tampered backup
    expect(await readFile(file, "utf8")).toBe("v2");

    // Path traversal rejection
    await expect(manager.undo("../etc")).rejects.toThrow(/Invalid snapshotId/i);

    // Symlink target refusal
    const linkTarget = join(workspace, "sym.txt");
    await symlink(file, linkTarget);
    await expect(
      manager.capturePreChange({
        tool: TOOLS.writeFile,
        paths: [linkTarget],
        workspace,
        reason: "symlink",
      }),
    ).rejects.toThrow(/symbolic link/i);
  });

  it("supports mocked native Linux btrfs/snapper, macOS tmutil/cp -c, and Windows ReFS/VSS Base64 contracts", async () => {
    // Linux btrfs subvolume snapshot mock
    const btrfsManager = new SnapshotUndoManager({
      snapshotRoot,
      home: root,
      platform: "linux",
      exec: async (prog, args) => {
        if (prog === "btrfs" && args[0] === "subvolume" && args[1] === "show") {
          return { stdout: "Name: ws\n", stderr: "" };
        }
        if (prog === "btrfs" && args[0] === "subvolume" && args[1] === "snapshot") {
          return { stdout: "Create a readonly snapshot\n", stderr: "" };
        }
        throw new Error(`unexpected ${prog}`);
      },
    });
    const btrfsRec = await btrfsManager.capturePreChange({
      tool: TOOLS.runCommand,
      paths: [workspace],
      workspace,
      reason: "linux-btrfs",
    });
    expect(btrfsRec.backend).toBe("btrfs-subvolume");

    // macOS tmutil localsnapshot mock
    const macManager = new SnapshotUndoManager({
      snapshotRoot,
      home: root,
      platform: "darwin",
      exec: async (prog, args) => {
        if (prog === "tmutil" && args[0] === "localsnapshot") {
          return { stdout: "Created local snapshot with date: 2026-12-01\n", stderr: "" };
        }
        throw new Error(`unexpected ${prog}`);
      },
    });
    const macRec = await macManager.capturePreChange({
      tool: TOOLS.runCommand,
      paths: [workspace],
      workspace,
      reason: "macos-apfs",
    });
    expect(macRec.backend).toBe("apfs-tmutil");

    // Windows VSS Base64 UTF-8 + -EncodedCommand UTF-16LE invariant (including curly quotes)
    const vssContract = buildVssShadowCreateContract("D:\\Users\\O\u2019Brien\\work");
    expect(vssContract.program).toBe("powershell.exe");
    expect(vssContract.args[2]).toBe("-EncodedCommand");
    const encodedArg = vssContract.args[3] ?? "";
    const decodedScript = Buffer.from(encodedArg, "base64").toString("utf16le");
    expect(decodedScript).toContain("FromBase64String");
    expect(decodedScript).not.toContain("O\u2019Brien");

    // Windows VSS fallback mock
    const winManager = new SnapshotUndoManager({
      snapshotRoot,
      home: root,
      platform: "win32",
      enableVss: true,
      exec: async (prog) => {
        if (prog === "fsutil.exe") return { stdout: "File System Name : NTFS\n", stderr: "" };
        if (prog === "powershell.exe") return { stdout: "{SHADOW-GUID-1234}\n", stderr: "" };
        throw new Error(`unexpected ${prog}`);
      },
    });
    const winRec = await winManager.capturePreChange({
      tool: TOOLS.runCommand,
      paths: [workspace],
      workspace,
      reason: "win-vss",
    });
    expect(winRec.backend).toBe("vss");
    expect(winRec.nativeRef).toBe("{SHADOW-GUID-1234}");
  });

  it("preserves pre-existing files past maxFilesPerDir on undo, handles file-replaced-by-directory without EISDIR, snapshots outside redirections, and verifies dryRun:false SQLite ActionLog chain", async () => {
    // 1. Directory > maxFilesPerDir: delete f1, create new.txt -> undo restores f1, removes new.txt, keeps f6..f8
    const bigDir = join(workspace, "big-dir");
    await mkdir(bigDir, { recursive: true });
    for (let i = 1; i <= 8; i += 1) {
      await writeFile(join(bigDir, `f${String(i).padStart(2, "0")}.txt`), `val-${i}`, "utf8");
    }
    const cappedMgr = new SnapshotUndoManager({
      snapshotRoot,
      home: root,
      maxFilesPerDir: 5,
    });
    const bigSnap = await cappedMgr.capturePreChange({
      tool: TOOLS.runCommand,
      paths: [bigDir],
      workspace,
      reason: "big-dir-test",
    });
    expect(bigSnap.targets[0]?.dirTruncated).toBe(true);
    expect(bigSnap.targets[0]?.dirPreExistingPaths).toHaveLength(8);
    await rm(join(bigDir, "f01.txt"));
    await writeFile(join(bigDir, "new-created.txt"), "remove-me", "utf8");

    const bigUndo = await cappedMgr.undo(bigSnap.snapshotId);
    expect(bigUndo.ok).toBe(false);
    expect(bigUndo.partial).toBe(true);
    expect(bigUndo.error).toMatch(/partial|truncated/i);
    expect(await readFile(join(bigDir, "f01.txt"), "utf8")).toBe("val-1");
    expect(existsSync(join(bigDir, "new-created.txt"))).toBe(false);
    for (let i = 6; i <= 8; i += 1) {
      expect(await readFile(join(bigDir, `f${String(i).padStart(2, "0")}.txt`), "utf8")).toBe(
        `val-${i}`,
      );
    }

    // 2. Captured file replaced by a non-empty directory -> undo restores file cleanly without EISDIR
    const collideInDir = join(workspace, "collide.txt");
    const directCollide = join(root, "direct-collide.txt");
    await writeFile(collideInDir, "original-in-dir", "utf8");
    await writeFile(directCollide, "original-direct", "utf8");

    const mgr = new SnapshotUndoManager({ snapshotRoot, home: root });
    const dirReplaceSnap = await mgr.capturePreChange({
      tool: TOOLS.runCommand,
      paths: [workspace, directCollide],
      workspace,
      reason: "replace-with-dir",
    });
    await rm(collideInDir);
    await mkdir(join(collideInDir, "sub"), { recursive: true });
    await writeFile(join(collideInDir, "sub", "nested.txt"), "x", "utf8");
    await rm(directCollide);
    await mkdir(join(directCollide, "nested"), { recursive: true });
    await writeFile(join(directCollide, "nested", "y.txt"), "y", "utf8");

    const replaceUndo = await mgr.undo(dirReplaceSnap.snapshotId);
    expect(replaceUndo.ok).toBe(true);
    expect(await readFile(collideInDir, "utf8")).toBe("original-in-dir");
    expect(await readFile(directCollide, "utf8")).toBe("original-direct");

    // 3. run_command with redirection outside workspace & broad arg (`ls ~`) still snapshots both outside target and workspace
    const outsideDir = join(root, "outside");
    await mkdir(outsideDir, { recursive: true });
    const outsideVictim = join(outsideDir, "victim.txt");
    const insideTarget = join(workspace, "local.txt");
    await writeFile(insideTarget, "before-local", "utf8");

    const store = new HerStore(":memory:");
    const actionLog = new ActionLog(join(root, "actions-redir.jsonl"), 100, store);
    await actionLog.load();
    actionLog.add({
      at: new Date().toISOString(),
      tool: "write_file",
      detail: "explicit dryRun: false",
      outcome: "done",
      asked: false,
      by: "her",
      dryRun: false,
    });
    expect(actionLog.verifyChain().ok).toBe(true);

    const redirMgr = new SnapshotUndoManager({ snapshotRoot, actionLog, home: root });
    let steps = 0;
    const host: ToolHost = {
      policy: () => ({ workspace, home: root }),
      memory: undefined as never,
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      signal: () => undefined,
      activity: () => undefined,
      ran: () => undefined,
      snapshotBeforeChange: (req) =>
        redirMgr.capturePreChange({
          tool: req.tool,
          paths: req.paths,
          reason: req.reason,
          workspace: req.workspace ?? workspace,
        }),
      snapshotAfterChange: (id) => redirMgr.recordPostChange(id).then(() => undefined),
      audit: (entry) =>
        actionLog.add({
          ...entry,
          at: new Date().toISOString(),
          by: "her",
        }),
      ask: async () => true,
      step: () => (steps += 1),
    };
    const tools = createTools(host);
    const runCmdTool = tools[TOOLS.runCommand];
    if (!runCmdTool) throw new Error("Expected run_command tool");
    await runCmdTool.handler({
      command: `ls ${root} >/dev/null && echo pwned > ${outsideVictim} && echo changed > local.txt`,
      why: "test outside redirection and broad arg filtering",
    });
    expect(existsSync(outsideVictim)).toBe(true);
    expect(await readFile(insideTarget, "utf8")).toBe("changed\n");

    const latestSnapId = actionLog.recent(1)[0]?.snapshotId ?? "";
    expect(latestSnapId).toMatch(/^snap-/);
    const redirUndo = await redirMgr.undo(latestSnapId);
    expect(redirUndo.ok).toBe(true);
    expect(existsSync(outsideVictim)).toBe(false);
    expect(await readFile(insideTarget, "utf8")).toBe("before-local");
    expect(actionLog.verifyChain().ok).toBe(true);
    store.close();
  });

  it("refuses undo() when an intermediate directory component becomes a symlink for file, missing, or directory targets", async () => {
    const outsideVictimDir = join(root, "outside-victim-dir");
    await mkdir(outsideVictimDir, { recursive: true });
    const outsideProtectedFile = join(outsideVictimDir, "target.txt");
    const outsideProtectedDel = join(outsideVictimDir, "victim_del.txt");
    const outsideNestedFile = join(outsideVictimDir, "nested.txt");
    await writeFile(outsideProtectedFile, "DO_NOT_OVERWRITE", "utf8");
    await writeFile(outsideProtectedDel, "DO_NOT_DELETE", "utf8");
    await writeFile(outsideNestedFile, "DO_NOT_TOUCH_DIR", "utf8");

    const mgr = new SnapshotUndoManager({ snapshotRoot, home: root });

    // 1. kind: "file" intermediate symlink escape
    const fileAttackSub = join(workspace, "file_attack_sub");
    await mkdir(fileAttackSub, { recursive: true });
    const fileTarget = join(fileAttackSub, "target.txt");
    await writeFile(fileTarget, "SNAP_PAYLOAD", "utf8");
    const fileSnap = await mgr.capturePreChange({
      tool: TOOLS.writeFile,
      paths: [fileTarget],
      workspace,
      reason: "file-intermediate-symlink-test",
    });
    await rm(fileAttackSub, { recursive: true, force: true });
    await symlink(outsideVictimDir, fileAttackSub);

    const fileUndo = await mgr.undo(fileSnap.snapshotId);
    expect(fileUndo.ok).toBe(false);
    expect(fileUndo.error).toMatch(/skipped/i);
    expect(fileUndo.restoredPaths).toEqual([]);
    expect(fileUndo.skippedPaths).toHaveLength(1);
    expect(fileUndo.skippedPaths[0]?.path).toBe(fileTarget);
    expect(fileUndo.skippedPaths[0]?.reason).toMatch(/symbolic link/i);
    expect(await readFile(outsideProtectedFile, "utf8")).toBe("DO_NOT_OVERWRITE");

    // 2. kind: "missing" intermediate symlink escape
    const missAttackSub = join(workspace, "miss_attack_sub");
    await mkdir(missAttackSub, { recursive: true });
    const missTarget = join(missAttackSub, "victim_del.txt");
    const missSnap = await mgr.capturePreChange({
      tool: TOOLS.writeFile,
      paths: [missTarget],
      workspace,
      reason: "missing-intermediate-symlink-test",
    });
    await rm(missAttackSub, { recursive: true, force: true });
    await symlink(outsideVictimDir, missAttackSub);

    const missUndo = await mgr.undo(missSnap.snapshotId);
    expect(missUndo.ok).toBe(false);
    expect(missUndo.error).toMatch(/skipped/i);
    expect(missUndo.removedPaths).toEqual([]);
    expect(missUndo.skippedPaths).toHaveLength(1);
    expect(missUndo.skippedPaths[0]?.path).toBe(missTarget);
    expect(missUndo.skippedPaths[0]?.reason).toMatch(/symbolic link/i);
    expect(await readFile(outsideProtectedDel, "utf8")).toBe("DO_NOT_DELETE");

    // 3. kind: "directory" intermediate symlink escape on base directory parent
    const dirParent = join(workspace, "dir_attack_parent");
    const dirTarget = join(dirParent, "sub");
    await mkdir(dirTarget, { recursive: true });
    await writeFile(join(dirTarget, "nested.txt"), "ORIG", "utf8");
    const dirSnap = await mgr.capturePreChange({
      tool: TOOLS.runCommand,
      paths: [dirTarget],
      workspace,
      reason: "dir-parent-intermediate-symlink-test",
    });
    await rm(dirParent, { recursive: true, force: true });
    await symlink(outsideVictimDir, dirParent);

    const dirUndo = await mgr.undo(dirSnap.snapshotId);
    expect(dirUndo.ok).toBe(false);
    expect(dirUndo.error).toMatch(/skipped/i);
    expect(dirUndo.restoredPaths).toEqual([]);
    expect(dirUndo.skippedPaths).toHaveLength(1);
    expect(dirUndo.skippedPaths[0]?.path).toBe(dirTarget);
    expect(dirUndo.skippedPaths[0]?.reason).toMatch(/symbolic link/i);
    expect(await readFile(outsideNestedFile, "utf8")).toBe("DO_NOT_TOUCH_DIR");
  });

  it("rejects non-string snapshotId values in undo() and getSnapshot() with a validation error instead of ERR_INVALID_ARG_TYPE", async () => {
    const mgr = new SnapshotUndoManager({ snapshotRoot, home: root });
    const badInputs: unknown[] = [undefined, null, 123, {}, Symbol("snap"), Object.create(null), ""];
    for (const bad of badInputs) {
      await expect(mgr.undo(bad as string)).rejects.toThrow(/Invalid snapshotId/i);
      await expect(mgr.getSnapshot(bad as string)).rejects.toThrow(/Invalid snapshotId/i);
    }
  });

  it("passes permanent essay.md / new-chapter.md regression (target-only snapshot, post-action conflict detection, safe new file, pre-undo snapshot, accurate audit)", async () => {
    const dbPath = join(root, "her.db");
    const store = new HerStore(dbPath);
    const actionLog = new ActionLog(join(root, "actions-essay.jsonl"), 100, store);
    await actionLog.load();

    const manager = new SnapshotUndoManager({
      snapshotRoot,
      actionLog,
      home: root,
      enableNativeSnapshots: false,
    });

    const essayPath = join(workspace, "essay.md");
    const newChapterPath = join(workspace, "new-chapter.md");
    await writeFile(essayPath, "Chapter 1 original draft.\n", "utf8");

    let steps = 0;
    const capturedRequests: { tool: string; paths: readonly string[] }[] = [];
    const host: ToolHost = {
      policy: () => ({ workspace, home: root }),
      memory: undefined as never,
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      signal: () => undefined,
      activity: () => undefined,
      ran: () => undefined,
      snapshotBeforeChange: async (req) => {
        capturedRequests.push({ tool: req.tool, paths: [...req.paths] });
        return manager.capturePreChange({
          tool: req.tool,
          paths: req.paths,
          reason: req.reason,
          workspace: req.workspace ?? workspace,
        });
      },
      snapshotAfterChange: (id) => manager.recordPostChange(id).then(() => undefined),
      audit: (entry) =>
        actionLog.add({
          ...entry,
          at: new Date().toISOString(),
          by: "her",
        }),
      ask: async () => true,
      step: () => (steps += 1),
    };

    const tools = createTools(host);
    const runCmdTool = tools[TOOLS.runCommand];
    if (!runCmdTool) throw new Error("Expected run_command tool");

    // 1. AI runs command editing essay.md -> ONLY essay.md is snapshotted (NEVER whole workspace).
    const cmdOut = await runCmdTool.handler({
      command: "echo 'AI revision' > essay.md",
      why: "Update essay",
    });
    expect(cmdOut).toContain("Exit code 0 (success)");
    expect(capturedRequests).toHaveLength(1);
    const canonEssay = await canonical(essayPath);
    const canonWs = await canonical(workspace);
    expect(capturedRequests[0]?.paths).toEqual([canonEssay]);
    expect(capturedRequests[0]?.paths).not.toContain(canonWs);

    const snapId = actionLog.recent(1)[0]?.snapshotId ?? "";
    expect(snapId).toMatch(/^snap-/);
    const recorded = await manager.getSnapshot(snapId);
    expect(recorded?.targets[0]?.postRecorded).toBe(true);
    expect(recorded?.targets[0]?.sha256After).toBeTruthy();

    // 2. User edits essay.md externally AND creates new-chapter.md after the AI command.
    await writeFile(essayPath, "User carefully rewrote essay.md!\n", "utf8");
    await writeFile(newChapterPath, "Brand new chapter written by user!\n", "utf8");

    // 3. Undo detects conflict on essay.md, skips clobbering it, preserves new-chapter.md,
    //    returns ok: false, and logs asked: false, by: "user", outcome: "failed".
    const undoConflict = await manager.undo(snapId, { by: "user", asked: false });
    expect(undoConflict.ok).toBe(false);
    expect(undoConflict.conflicts?.length).toBeGreaterThan(0);
    expect(undoConflict.conflicts?.[0]?.path).toBe(canonEssay);
    expect(undoConflict.restoredPaths).toEqual([]);
    expect(await readFile(essayPath, "utf8")).toBe("User carefully rewrote essay.md!\n");
    expect(await readFile(newChapterPath, "utf8")).toBe("Brand new chapter written by user!\n");

    const undoAudit = actionLog.recent(1)[0];
    expect(undoAudit?.tool).toBe("snapshot_undo");
    expect(undoAudit?.asked).toBe(false);
    expect(undoAudit?.by).toBe("user");
    expect(undoAudit?.outcome).toBe("failed");

    // 4. Inside an explicitly snapshotted directory: action edits essay.md, post-change recorded,
    //    then user creates new-chapter.md -> undo restores essay.md, NEVER deletes new-chapter.md,
    //    and creates a preUndoSnapshotId.
    await writeFile(essayPath, "Before explicit dir snap\n", "utf8");
    await rm(newChapterPath, { force: true });
    const dirSnap = await manager.capturePreChange({
      tool: "manual",
      paths: [workspace],
      workspace,
      reason: "explicit-dir-test",
    });
    await writeFile(essayPath, "Action edited inside dir\n", "utf8");
    await manager.recordPostChange(dirSnap.snapshotId);
    await writeFile(newChapterPath, "Post-snapshot new-chapter.md\n", "utf8");

    const dirUndo = await manager.undo(dirSnap.snapshotId);
    expect(dirUndo.ok).toBe(false);
    expect(await readFile(essayPath, "utf8")).toBe("Before explicit dir snap\n");
    expect(await readFile(newChapterPath, "utf8")).toBe("Post-snapshot new-chapter.md\n");
    expect(dirUndo.removedPaths).toEqual([]);
    expect(dirUndo.conflicts?.some((c) => c.path.endsWith("new-chapter.md"))).toBe(true);
    expect(dirUndo.preUndoSnapshotId).toMatch(/^snap-/);

    // Reverting via preUndoSnapshotId restores the pre-undo state of essay.md!
    const preUndoSnapId = dirUndo.preUndoSnapshotId ?? "";
    const revertUndo = await manager.undo(preUndoSnapId);
    expect(revertUndo.ok).toBe(true);
    expect(await readFile(essayPath, "utf8")).toBe("Action edited inside dir\n");
    expect(await readFile(newChapterPath, "utf8")).toBe("Post-snapshot new-chapter.md\n");

    // Verify ActionLog hash chain survives SQLite reload with new "user"/"system" `by` values!
    expect(actionLog.verifyChain().ok).toBe(true);
    store.close();

    const reloadedStore = new HerStore(dbPath);
    const reloadedLog = new ActionLog(join(root, "actions-essay.jsonl"), 100, reloadedStore);
    await reloadedLog.load();
    expect(reloadedLog.verifyChain().ok).toBe(true);
    const reloadedUndo = reloadedLog.recent(10).find((e) => e.tool === "snapshot_undo");
    expect(reloadedUndo).toBeDefined();
    reloadedStore.close();
  });

  it("warns when run_command targets cannot be determined ahead of time without snapshotting workspace", async () => {
    const manager = new SnapshotUndoManager({
      snapshotRoot,
      home: root,
      enableNativeSnapshots: false,
    });
    let snapshotCalls = 0;
    let steps = 0;
    const host: ToolHost = {
      policy: () => ({ workspace, home: root }),
      memory: undefined as never,
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      signal: () => undefined,
      activity: () => undefined,
      ran: () => undefined,
      snapshotBeforeChange: async (req) => {
        snapshotCalls += 1;
        return manager.capturePreChange({
          tool: req.tool,
          paths: req.paths,
          reason: req.reason,
          workspace: req.workspace ?? workspace,
        });
      },
      snapshotAfterChange: (id) => manager.recordPostChange(id).then(() => undefined),
      ask: async () => true,
      step: () => (steps += 1),
    };

    const tools = createTools(host);
    const runCmdTool = tools[TOOLS.runCommand];
    if (!runCmdTool) throw new Error("Expected run_command tool");

    // Inline script (python3 / sh -c), glob expansion, variable expansion -> no snapshot + warning
    const inlineOut = await runCmdTool.handler({
      command: `python3 -c "open('essay.md','w').write('inline')"`,
      why: "Run inline python",
    });
    expect(snapshotCalls).toBe(0);
    expect(inlineOut).toMatch(/Exit code \d+/);
    expect(inlineOut).toMatch(/undo is unavailable/i);

    const globOut = await runCmdTool.handler({
      command: "rm *.nonexistent_ext",
      why: "Remove glob",
    });
    expect(snapshotCalls).toBe(0);
    expect(globOut).toMatch(/^Exit code \S+ \(failed\)\./);
    expect(globOut).toMatch(/undo is unavailable/i);

    const previewUnknown = buildActionPreview(TOOLS.runCommand, {
      command: `python3 -c "open('essay.md','w').write('inline')"`,
    });
    expect(previewUnknown.previewPayload["snapshotBacked"]).toBe(false);
    expect(previewUnknown.previewPayload["undoUnavailable"]).toBe(true);
    expect(previewUnknown.summary).toMatch(/undo unavailable/i);

    const previewKnown = buildActionPreview(TOOLS.runCommand, {
      command: "echo hi > essay.md",
    });
    expect(previewKnown.previewPayload["snapshotBacked"]).toBe(true);
    expect(previewKnown.previewPayload["undoUnavailable"]).toBeUndefined();
  });

  it("caps total snapshot storage size and count, bounds tmutil localsnapshots, and reports captureErrors as ok: false", async () => {
    // 1. Storage size and count pruning
    const nowMs = [Date.parse("2026-12-01T00:00:00.000Z")];
    const sizedMgr = new SnapshotUndoManager({
      snapshotRoot,
      home: root,
      enableNativeSnapshots: false,
      maxSnapshotCount: 2,
      maxTotalSnapshotBytes: 25_000,
      now: () => new Date(nowMs[0] ?? Date.now()),
    });
    const f1 = join(workspace, "f1.bin");
    const f2 = join(workspace, "f2.bin");
    const f3 = join(workspace, "f3.bin");
    await writeFile(f1, "A".repeat(10_000), "utf8");
    await writeFile(f2, "B".repeat(10_000), "utf8");
    await writeFile(f3, "C".repeat(10_000), "utf8");

    const s1 = await sizedMgr.capturePreChange({ tool: "edit", paths: [f1], workspace, reason: "1" });
    nowMs[0] = (nowMs[0] ?? 0) + 1000;
    const s2 = await sizedMgr.capturePreChange({ tool: "edit", paths: [f2], workspace, reason: "2" });
    nowMs[0] = (nowMs[0] ?? 0) + 1000;
    const s3 = await sizedMgr.capturePreChange({ tool: "edit", paths: [f3], workspace, reason: "3" });

    const remaining = await sizedMgr.listSnapshots(10);
    expect(remaining.length).toBeLessThanOrEqual(2);
    expect(remaining.some((r) => r.snapshotId === s1.snapshotId)).toBe(false);
    expect(remaining.some((r) => r.snapshotId === s3.snapshotId)).toBe(true);
    expect(s2.snapshotId).toBeTruthy();

    // 2. Bounded tmutil localsnapshot (cooldown + maxTmutilSnapshots + deletelocalsnapshots)
    const tmutilCalls: string[][] = [];
    const macNowMs = [Date.parse("2026-12-01T12:00:00.000Z")];
    const macSnapRoot = join(root, "mac-snaps");
    await mkdir(macSnapRoot, { recursive: true });
    let snapIdx = 0;
    const macMgr = new SnapshotUndoManager({
      snapshotRoot: macSnapRoot,
      home: root,
      platform: "darwin",
      maxTmutilSnapshots: 2,
      tmutilCooldownMs: 60_000,
      now: () => new Date(macNowMs[0] ?? Date.now()),
      exec: async (prog, args) => {
        if (prog === "tmutil") {
          tmutilCalls.push([...args]);
          if (args[0] === "localsnapshot") {
            snapIdx += 1;
            return {
              stdout: `Created local snapshot with date: 2026-12-01-12000${snapIdx}\n`,
              stderr: "",
            };
          }
          if (args[0] === "deletelocalsnapshots") {
            return { stdout: "", stderr: "" };
          }
        }
        throw new Error(`unexpected ${prog}`);
      },
    });
    const m1 = await macMgr.capturePreChange({ tool: "t", paths: [workspace], workspace, reason: "m1" });
    expect(m1.backend).toBe("apfs-tmutil");
    // Within cooldown -> skips tmutil localsnapshot
    macNowMs[0] = (macNowMs[0] ?? 0) + 10_000;
    const m2 = await macMgr.capturePreChange({ tool: "t", paths: [workspace], workspace, reason: "m2" });
    expect(m2.backend).not.toBe("apfs-tmutil");
    // Past cooldown -> creates second tmutil snapshot
    macNowMs[0] = (macNowMs[0] ?? 0) + 120_000;
    const m3 = await macMgr.capturePreChange({ tool: "t", paths: [workspace], workspace, reason: "m3" });
    expect(m3.backend).toBe("apfs-tmutil");
    // Past cooldown and at maxTmutilSnapshots (2) -> prunes oldest via deletelocalsnapshots before creating 3rd
    macNowMs[0] = (macNowMs[0] ?? 0) + 120_000;
    const m4 = await macMgr.capturePreChange({ tool: "t", paths: [workspace], workspace, reason: "m4" });
    expect(m4.backend).toBe("apfs-tmutil");
    expect(tmutilCalls.some((a) => a[0] === "deletelocalsnapshots")).toBe(true);

    // 3. Partial capture with captureErrors (unreadable directory inside snapshotted dir) -> ok: false
    if (process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0) {
      const partialDir = join(workspace, "partial-err-dir");
      const lockedSub = join(partialDir, "locked");
      await mkdir(lockedSub, { recursive: true });
      await writeFile(join(partialDir, "ok.txt"), "before", "utf8");
      await writeFile(join(lockedSub, "hidden.txt"), "secret", "utf8");
      await chmod(lockedSub, 0o000);
      try {
        const partialMgr = new SnapshotUndoManager({
          snapshotRoot: join(root, "partial-snaps"),
          home: root,
          enableNativeSnapshots: false,
        });
        const pSnap = await partialMgr.capturePreChange({
          tool: "manual",
          paths: [partialDir],
          workspace,
          reason: "partial-error-test",
        });
        expect(pSnap.partial).toBe(true);
        expect(pSnap.targets[0]?.captureErrors?.length).toBeGreaterThan(0);

        await writeFile(join(partialDir, "ok.txt"), "after", "utf8");
        const pUndo = await partialMgr.undo(pSnap.snapshotId);
        expect(pUndo.ok).toBe(false);
        expect(pUndo.partial).toBe(true);
        expect(await readFile(join(partialDir, "ok.txt"), "utf8")).toBe("before");
      } finally {
        await chmod(lockedSub, 0o755);
      }
    }
  });
});
