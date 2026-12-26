import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ActionLog } from "../src/core/actionLog.ts";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { analyzeCommandSnapshotTargets } from "../src/core/dryRun.ts";
import { buildActionPreview, TOOLS } from "../src/core/permissions.ts";
import { buildVssShadowCreateContract } from "../src/core/platform/winSandbox.ts";
import { canonical } from "../src/core/riskRules.ts";
import { isReadOnlyCommand } from "../src/core/shell.ts";
import { SnapshotUndoManager } from "../src/core/snapshotUndo.ts";
import { HerStore } from "../src/core/store.ts";
import { undoTold } from "./helpers/undoTold.ts";

const execFileAsync = promisify(execFile);
const extraCleanupDirs: string[] = [];

/**
 * On Windows run_command runs cmd.exe, where `'` quotes nothing and echo writes what it is
 * given, spaces and CR LF included. An undo copy is kept of the files either a cmd.exe reading
 * or a POSIX reading names, and none when either cannot be followed (see
 * tests/cmdLineReadOnly.test.ts).
 */
const WINDOWS = process.platform === "win32";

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

/**
 * Stores kept in a file under `root`, closed before it is removed even when a test fails
 * part-way: Windows deletes no her.db (nor its -wal and -shm) that is still open.
 */
const openStores: HerStore[] = [];

function closedAfterTheTest(store: HerStore): HerStore {
  openStores.push(store);
  return store;
}

afterEach(async () => {
  for (const store of openStores.splice(0)) store.close();
  // A virus scanner or indexer may hold a file just closed for a moment on Windows.
  const removal = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;
  await rm(root, removal);
  while (extraCleanupDirs.length > 0) {
    const d = extraCleanupDirs.pop();
    if (d) await rm(d, removal);
  }
});

describe("SnapshotUndoManager & ActionLog F6.3", () => {
  it("captures pre-change snapshots for write_file (overwrite + create) and restores via undo(snapshotId)", async () => {
    const store = new HerStore(":memory:");
    const actionLog = new ActionLog(join(root, "actions.jsonl"), 100, store);
    await actionLog.load();

    const manager = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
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
    expect(undoCreate.ok, undoTold(undoCreate)).toBe(true);
    const canonNewFile = await canonical(newFile);
    expect(
      undoCreate.removedPaths.includes(newFile) || undoCreate.removedPaths.includes(canonNewFile),
    ).toBe(true);
    expect(existsSync(newFile)).toBe(false);

    // Undo overwrite restores original bytes and mode
    const undoOverwrite = await manager.undo(snapOverwriteId);
    expect(undoOverwrite.ok, undoTold(undoOverwrite)).toBe(true);
    const canonExistingFile = await canonical(existingFile);
    expect(
      undoOverwrite.restoredPaths.includes(existingFile) ||
        undoOverwrite.restoredPaths.includes(canonExistingFile),
    ).toBe(true);
    expect(await readFile(existingFile, "utf8")).toBe("original content\n");
    // Windows has no POSIX modes (a file reads 0o666, or 0o444 when read-only).
    if (!WINDOWS) expect((await stat(existingFile)).mode & 0o777).toBe(0o640);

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
      unsealedForTestsOnly: true,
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

    // cmd.exe's echo writes the words before `>` as they stand, the spaces around it included,
    // and ends the line with CR LF.
    expect(await readFile(fileA, "utf8")).toBe(WINDOWS ? "mutated  \r\n" : "mutated\n");
    expect(existsSync(fileB)).toBe(false);
    expect(existsSync(join(workspace, "c.txt"))).toBe(true);

    const snapId = actionLog.recent(1)[0]?.snapshotId ?? "";
    expect(snapId).toBeTruthy();

    const undoRes = await manager.undo(snapId);
    expect(undoRes.ok, undoTold(undoRes)).toBe(true);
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
      unsealedForTestsOnly: true,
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
    await manager.recordPostChange(record.snapshotId);
    const undone = await manager.undo(record.snapshotId);
    expect(undone.ok, undoTold(undone)).toBe(true);
    expect(await readFile(target, "utf8")).toBe("Btrfs CoW reflink payload ".repeat(128));
  });

  it("rejects tampered backup SHA-256, invalid snapshotId traversal, and symlink targets", async () => {
    const file = join(workspace, "safe.txt");
    await writeFile(file, "v1", "utf8");

    const manager = new SnapshotUndoManager({
      snapshotRoot,
      home: root,
      unsealedForTestsOnly: true,
    });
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
      unsealedForTestsOnly: true,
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
      unsealedForTestsOnly: true,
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

    // Windows VSS Base64 UTF-8 + -EncodedCommand UTF-16LE invariant (including curly quotes),
    // run by Windows' own PowerShell and probed with its own fsutil, by full paths (see
    // windowsPrograms.ts).
    const winEnv = { SystemRoot: "C:\\Windows" };
    const fsutil = "C:\\Windows\\System32\\fsutil.exe";
    const powershell = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    const vssContract = buildVssShadowCreateContract("D:\\Users\\O\u2019Brien\\work", winEnv);
    expect(vssContract.program).toBe(powershell);
    expect(vssContract.args[2]).toBe("-EncodedCommand");
    const encodedArg = vssContract.args[3] ?? "";
    const decodedScript = Buffer.from(encodedArg, "base64").toString("utf16le");
    expect(decodedScript).toContain("FromBase64String");
    expect(decodedScript).not.toContain("O\u2019Brien");

    // Windows VSS fallback mock
    const winManager = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot,
      home: root,
      platform: "win32",
      enableVss: true,
      env: winEnv,
      exec: async (prog) => {
        if (prog === fsutil) return { stdout: "File System Name : NTFS\n", stderr: "" };
        if (prog === powershell) return { stdout: "{SHADOW-GUID-1234}\n", stderr: "" };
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
      unsealedForTestsOnly: true,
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
    await cappedMgr.recordPostChange(bigSnap.snapshotId);

    // Three of them were not copied. They stand as they did, so the undo is whole all the same.
    const bigUndo = await cappedMgr.undo(bigSnap.snapshotId);
    expect(bigUndo.ok, undoTold(bigUndo)).toBe(true);
    expect(bigUndo.partial).toBeUndefined();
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

    const mgr = new SnapshotUndoManager({ snapshotRoot, home: root, unsealedForTestsOnly: true });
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
    await mgr.recordPostChange(dirReplaceSnap.snapshotId);

    const replaceUndo = await mgr.undo(dirReplaceSnap.snapshotId);
    expect(replaceUndo.ok, undoTold(replaceUndo)).toBe(true);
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

    const redirMgr = new SnapshotUndoManager({
      snapshotRoot,
      actionLog,
      home: root,
      unsealedForTestsOnly: true,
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
      // cmd.exe runs the line on Windows: there `/dev/null` is a file at the top of the drive
      // (a line naming it keeps no undo copy; see tests/cmdLineReadOnly.test.ts), `NUL` the
      // device that swallows output, and the paths hold backslashes, kept inside double quotes.
      command: WINDOWS
        ? `ls "${root}" >NUL && echo pwned > "${outsideVictim}" && echo changed > local.txt`
        : `ls ${root} >/dev/null && echo pwned > ${outsideVictim} && echo changed > local.txt`,
      why: "test outside redirection and broad arg filtering",
    });
    expect(existsSync(outsideVictim)).toBe(true);
    expect(await readFile(insideTarget, "utf8")).toBe(WINDOWS ? "changed \r\n" : "changed\n");

    const latestSnapId = actionLog.recent(1)[0]?.snapshotId ?? "";
    expect(latestSnapId).toMatch(/^snap-/);
    const redirUndo = await redirMgr.undo(latestSnapId);
    expect(redirUndo.ok, undoTold(redirUndo)).toBe(true);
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

    const mgr = new SnapshotUndoManager({ snapshotRoot, home: root, unsealedForTestsOnly: true });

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
    const mgr = new SnapshotUndoManager({ snapshotRoot, home: root, unsealedForTestsOnly: true });
    const badInputs: unknown[] = [undefined, null, 123, {}, Symbol("snap"), Object.create(null), ""];
    for (const bad of badInputs) {
      await expect(mgr.undo(bad as string)).rejects.toThrow(/Invalid snapshotId/i);
      await expect(mgr.getSnapshot(bad as string)).rejects.toThrow(/Invalid snapshotId/i);
    }
  });

  it("passes permanent essay.md / new-chapter.md regression (target-only snapshot, post-action conflict detection, safe new file, pre-undo snapshot, accurate audit)", async () => {
    const dbPath = join(root, "her.db");
    const store = closedAfterTheTest(new HerStore(dbPath));
    const actionLog = new ActionLog(join(root, "actions-essay.jsonl"), 100, store);
    await actionLog.load();

    const manager = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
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

    // The chapter is his own, and no part of what is undone.
    const dirUndo = await manager.undo(dirSnap.snapshotId);
    expect(dirUndo.ok, undoTold(dirUndo)).toBe(true);
    expect(await readFile(essayPath, "utf8")).toBe("Before explicit dir snap\n");
    expect(await readFile(newChapterPath, "utf8")).toBe("Post-snapshot new-chapter.md\n");
    expect(dirUndo.removedPaths).toEqual([]);
    expect(dirUndo.hisSince).toEqual([join(dirUndo.folders?.[0] ?? "", "new-chapter.md")]);
    expect(dirUndo.preUndoSnapshotId).toMatch(/^snap-/);

    // Reverting via preUndoSnapshotId restores the pre-undo state of essay.md!
    const preUndoSnapId = dirUndo.preUndoSnapshotId ?? "";
    const revertUndo = await manager.undo(preUndoSnapId);
    expect(revertUndo.ok, undoTold(revertUndo)).toBe(true);
    expect(await readFile(essayPath, "utf8")).toBe("Action edited inside dir\n");
    expect(await readFile(newChapterPath, "utf8")).toBe("Post-snapshot new-chapter.md\n");

    // Verify ActionLog hash chain survives SQLite reload with new "user"/"system" `by` values!
    expect(actionLog.verifyChain().ok).toBe(true);
    store.close();

    const reloadedStore = closedAfterTheTest(new HerStore(dbPath));
    const reloadedLog = new ActionLog(join(root, "actions-essay.jsonl"), 100, reloadedStore);
    await reloadedLog.load();
    expect(reloadedLog.verifyChain().ok).toBe(true);
    const reloadedUndo = reloadedLog.recent(10).find((e) => e.tool === "snapshot_undo");
    expect(reloadedUndo).toBeDefined();
    reloadedStore.close();
  });

  it("warns when run_command targets cannot be determined ahead of time without snapshotting workspace", async () => {
    const manager = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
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
      unsealedForTestsOnly: true,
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
      unsealedForTestsOnly: true,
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
          unsealedForTestsOnly: true,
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
        await partialMgr.recordPostChange(pSnap.snapshotId);
        const pUndo = await partialMgr.undo(pSnap.snapshotId);
        expect(pUndo.ok).toBe(false);
        expect(pUndo.partial).toBe(true);
        expect(await readFile(join(partialDir, "ok.txt"), "utf8")).toBe("before");
      } finally {
        await chmod(lockedSub, 0o755);
      }
    }
  });

  it("blocks F02 target-discovery bypasses (env -C, cp -t/--target-directory, chmod --reference, sed -ni/--expression/-i.bak, unlisted bins, find preview, snapshotBeforeChange throw)", async () => {
    // 1. env -C / --chdir / -S fail closed in both analyzeCommandSnapshotTargets and buildActionPreview
    for (const badEnvCmd of [
      "env -C /tmp/other rm essay.md",
      "env --chdir=/tmp/other rm essay.md",
      "env --chdir /tmp/other rm essay.md",
      'env -iS"rm essay.md"',
      "env --unknown-flag rm essay.md",
    ]) {
      expect(analyzeCommandSnapshotTargets(badEnvCmd).determinable, badEnvCmd).toBe(false);
      const preview = buildActionPreview(TOOLS.runCommand, { command: badEnvCmd });
      expect(preview.previewPayload["snapshotBacked"], badEnvCmd).toBe(false);
      expect(preview.previewPayload["undoUnavailable"], badEnvCmd).toBe(true);
    }

    // 2. Allowlist enforcement: unlisted/versioned bins & find fail closed in both analyzer and ActionPreview
    for (const opaqueCmd of [
      "npx tsx ./scripts/wipe.ts",
      "python3.12 ./wipe.py",
      "prettier --write ./src/foo.ts",
      "eslint --fix ./src/foo.ts",
      "node20 ./wipe.js",
      "bun run wipe.ts",
      "deno run wipe.ts",
      "find . -name '*.ts'",
    ]) {
      expect(analyzeCommandSnapshotTargets(opaqueCmd).determinable, opaqueCmd).toBe(false);
      const preview = buildActionPreview(TOOLS.runCommand, { command: opaqueCmd });
      expect(preview.previewPayload["snapshotBacked"], opaqueCmd).toBe(false);
      expect(preview.previewPayload["undoUnavailable"], opaqueCmd).toBe(true);
    }

    // 3. chmod/chown/chgrp --reference= does not drop positional 0; unknown flags fail closed
    const chmodRef = analyzeCommandSnapshotTargets("chmod --reference=ref.txt secret1.txt secret2.txt");
    expect(chmodRef.determinable).toBe(true);
    expect(chmodRef.candidates.map((c) => c.path)).toEqual(["secret1.txt", "secret2.txt"]);
    const chownRef = analyzeCommandSnapshotTargets("chown --reference ref.txt secret1.txt secret2.txt");
    expect(chownRef.determinable).toBe(true);
    expect(chownRef.candidates.map((c) => c.path)).toEqual(["secret1.txt", "secret2.txt"]);
    expect(analyzeCommandSnapshotTargets("chmod --unknown-flag 644 secret1.txt").determinable).toBe(false);

    // 4. cp/mv --target-directory= / -t resolves destination inside target directory; ambiguous flags fail closed
    const cpTargetPlan = analyzeCommandSnapshotTargets("cp --target-directory=./dest ./src/a.txt");
    expect(cpTargetPlan.determinable).toBe(true);
    expect(cpTargetPlan.candidates.map((c) => c.path)).toEqual(["dest/a.txt"]);
    expect(analyzeCommandSnapshotTargets("cp --parents ./src/a.txt ./dest").determinable).toBe(false);

    // 5. sed -ni, sed -i --expression=, sed -i.bak, and unknown sed flags
    // As a POSIX shell reads them (`false`); cmd.exe's reading on Windows is checked after.
    const sedNi = analyzeCommandSnapshotTargets(
      "sed -ni 's/a/b/' essay.md && touch marker.txt",
      false,
    );
    expect(sedNi.determinable).toBe(true);
    expect(sedNi.candidates.map((c) => c.path)).toEqual(["essay.md", "marker.txt"]);

    const sedExpr = analyzeCommandSnapshotTargets(
      "sed -i --expression='s/a/b/' essay.md other.md",
      false,
    );
    expect(sedExpr.determinable).toBe(true);
    expect(sedExpr.candidates.map((c) => c.path)).toEqual(["essay.md", "other.md"]);

    const sedBak = analyzeCommandSnapshotTargets("sed -i.bak 's/a/b/' essay.md", false);
    expect(sedBak.determinable).toBe(true);
    expect(sedBak.candidates).toEqual([
      { path: "essay.md", includeIfMissing: false, way: "itself" },
      { path: "essay.md.bak", includeIfMissing: true, way: "move", from: ["essay.md"] },
    ]);
    // cmd.exe, where her commands run on Windows, hands `'s/a/b/'` to sed with its quotes: what
    // sed then reads is its own affair, so no files are named for an undo copy there.
    for (const sedCmd of [
      "sed -ni 's/a/b/' essay.md && touch marker.txt",
      "sed -i --expression='s/a/b/' essay.md other.md",
      "sed -i.bak 's/a/b/' essay.md",
    ]) {
      expect(analyzeCommandSnapshotTargets(sedCmd, true).determinable, sedCmd).toBe(false);
    }
    expect(analyzeCommandSnapshotTargets("sed -i --unknown-flag 's/a/b/' essay.md").determinable).toBe(false);

    // 6. End-to-end cp --target-directory, sed -ni, sed -i.bak, and snapshotBeforeChange throw warning via run_command
    const mgr = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot,
      home: root,
      enableNativeSnapshots: false,
    });
    const capturedIds: string[] = [];
    let forceThrow = false;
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
        if (forceThrow) throw new Error("disk full");
        const rec = await mgr.capturePreChange({
          tool: req.tool,
          paths: req.paths,
          reason: req.reason,
          workspace: req.workspace ?? workspace,
        });
        capturedIds.push(rec.snapshotId);
        return rec;
      },
      snapshotAfterChange: (id) => mgr.recordPostChange(id).then(() => undefined),
      ask: async () => true,
      step: () => (steps += 1),
    };
    const tools = createTools(host);
    const runCmd = tools[TOOLS.runCommand];
    if (!runCmd) throw new Error("Expected run_command tool");

    await mkdir(join(workspace, "src"), { recursive: true });
    await mkdir(join(workspace, "dest"), { recursive: true });
    await writeFile(join(workspace, "src", "a.txt"), "NEW", "utf8");
    await writeFile(join(workspace, "dest", "a.txt"), "ORIGINAL DEST", "utf8");
    await runCmd.handler({ command: "cp --target-directory=./dest ./src/a.txt", why: "copy into dest" });
    expect(await readFile(join(workspace, "dest", "a.txt"), "utf8")).toBe("NEW");
    const cpUndo = await mgr.undo(capturedIds.at(-1) ?? "");
    expect(cpUndo.ok, undoTold(cpUndo)).toBe(true);
    expect(await readFile(join(workspace, "dest", "a.txt"), "utf8")).toBe("ORIGINAL DEST");

    await writeFile(join(workspace, "essay.md"), "ORIGINAL\n", "utf8");
    const copiesBeforeSed = capturedIds.length;
    const sedNiOut = await runCmd.handler({
      command: "sed -ni 's/ORIGINAL/WIPED/p' essay.md && touch marker.txt",
      why: "sed -ni",
    });
    expect(await readFile(join(workspace, "essay.md"), "utf8")).toBe("WIPED\n");
    if (WINDOWS) {
      // cmd.exe hands sed its script with the quotes (see 5.): no undo copy, and she says so.
      expect(sedNiOut).toMatch(/Warning: Undo is unavailable/i);
      expect(capturedIds.length).toBe(copiesBeforeSed);
    } else {
      const sedNiUndo = await mgr.undo(capturedIds.at(-1) ?? "");
      expect(sedNiUndo.ok, undoTold(sedNiUndo)).toBe(true);
      expect(await readFile(join(workspace, "essay.md"), "utf8")).toBe("ORIGINAL\n");
      expect(existsSync(join(workspace, "marker.txt"))).toBe(false);
    }

    const sedBakOut = await runCmd.handler({
      command: "sed -i.bak 's/ORIGINAL/BAKED/' essay.md",
      why: "sed -i.bak",
    });
    expect(existsSync(join(workspace, "essay.md.bak"))).toBe(true);
    if (WINDOWS) {
      expect(sedBakOut).toMatch(/Warning: Undo is unavailable/i);
      expect(capturedIds.length).toBe(copiesBeforeSed);
    } else {
      const sedBakUndo = await mgr.undo(capturedIds.at(-1) ?? "");
      expect(sedBakUndo.ok, undoTold(sedBakUndo)).toBe(true);
      expect(await readFile(join(workspace, "essay.md"), "utf8")).toBe("ORIGINAL\n");
      expect(existsSync(join(workspace, "essay.md.bak"))).toBe(false);
    }

    forceThrow = true;
    const throwOut = await runCmd.handler({ command: "rm essay.md", why: "delete essay" });
    expect(throwOut).toMatch(/Warning: Undo is unavailable/i);
  });

  it("enforces file->directory replacement conflict checks and records post-change state on preUndoSnapshotId (F02)", async () => {
    const mgr = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot,
      home: root,
      enableNativeSnapshots: false,
    });

    // 1. file -> directory replacement: external edit or new-chapter.md inside replacement dir causes conflict & preserves both
    const essayPath = join(workspace, "essay.md");
    await writeFile(essayPath, "original essay\n", "utf8");
    const rec1 = await mgr.capturePreChange({
      tool: TOOLS.runCommand,
      paths: [essayPath],
      workspace,
      reason: "replace-file-with-dir",
    });
    await rm(essayPath, { force: true });
    await mkdir(essayPath, { recursive: true });
    await writeFile(join(essayPath, "a.txt"), "action-created", "utf8");
    await mgr.recordPostChange(rec1.snapshotId);

    // User modifies a.txt and creates new-chapter.md inside essay.md/
    await writeFile(join(essayPath, "a.txt"), "user-edited-a", "utf8");
    await writeFile(join(essayPath, "new-chapter.md"), "user-new-chapter", "utf8");

    const conflictUndo = await mgr.undo(rec1.snapshotId);
    expect(conflictUndo.ok).toBe(false);
    expect(conflictUndo.restoredPaths).toEqual([]);
    expect(conflictUndo.conflicts?.length).toBeGreaterThanOrEqual(2);
    expect(await readFile(join(essayPath, "a.txt"), "utf8")).toBe("user-edited-a");
    expect(await readFile(join(essayPath, "new-chapter.md"), "utf8")).toBe("user-new-chapter");

    // When unmodified after post-change recording, file -> directory restores cleanly
    const cleanFile = join(workspace, "clean.md");
    await writeFile(cleanFile, "clean-before", "utf8");
    const recClean = await mgr.capturePreChange({
      tool: TOOLS.runCommand,
      paths: [cleanFile],
      workspace,
      reason: "clean-file-to-dir",
    });
    await rm(cleanFile, { force: true });
    await mkdir(cleanFile, { recursive: true });
    await writeFile(join(cleanFile, "x.txt"), "x", "utf8");
    await mgr.recordPostChange(recClean.snapshotId);
    const cleanUndo = await mgr.undo(recClean.snapshotId);
    expect(cleanUndo.ok, undoTold(cleanUndo)).toBe(true);
    expect(await readFile(cleanFile, "utf8")).toBe("clean-before");

    // 2. preUndoSnapshotId has post-change hashes recorded so external edits after undo trigger conflict
    const emptyFile = join(workspace, "empty.txt");
    await writeFile(emptyFile, "before", "utf8");
    const rec2 = await mgr.capturePreChange({
      tool: TOOLS.writeFile,
      paths: [emptyFile],
      workspace,
      reason: "wipe-empty",
    });
    await writeFile(emptyFile, "", "utf8");
    await mgr.recordPostChange(rec2.snapshotId);

    const undoRes = await mgr.undo(rec2.snapshotId);
    expect(undoRes.ok, undoTold(undoRes)).toBe(true);
    expect(await readFile(emptyFile, "utf8")).toBe("before");
    const preUndoId = undoRes.preUndoSnapshotId ?? "";
    expect(preUndoId).toMatch(/^snap-/);

    const preUndoRecord = await mgr.getSnapshot(preUndoId);
    expect(preUndoRecord?.targets[0]?.postRecorded).toBe(true);
    expect(preUndoRecord?.targets[0]?.sha256After).toBeTruthy();

    // User writes to empty.txt after undo -> undoing preUndoSnapshotId must refuse overwrite!
    await writeFile(emptyFile, "user wrote after undo!", "utf8");
    const undoPreUndo = await mgr.undo(preUndoId);
    expect(undoPreUndo.ok).toBe(false);
    expect(undoPreUndo.conflicts?.length).toBeGreaterThan(0);
    expect(await readFile(emptyFile, "utf8")).toBe("user wrote after undo!");
  });

  it("blocks sort bundled -o, sed -i write/exec/-f scripts, newline target paths, and handles 3-step chained preUndoSnapshotId file->dir->file->dir->file (F02)", async () => {
    // 1. sort bundled -o / --output / --compress-program fail closed in target analysis, ActionPreview, and isReadOnlyCommand
    for (const sortWriteCmd of [
      "sort -uo out.txt in.txt && touch marker.txt",
      "sort -ro out.txt in.txt",
      "sort -uoout.txt in.txt",
      "sort --output out.txt in.txt",
      "sort --output=out.txt in.txt",
      "sort --compress-program=sh in.txt",
    ]) {
      expect(analyzeCommandSnapshotTargets(sortWriteCmd).determinable, sortWriteCmd).toBe(false);
      const preview = buildActionPreview(TOOLS.runCommand, { command: sortWriteCmd });
      expect(preview.previewPayload["snapshotBacked"], sortWriteCmd).toBe(false);
      expect(preview.previewPayload["undoUnavailable"], sortWriteCmd).toBe(true);
      expect(isReadOnlyCommand(sortWriteCmd), sortWriteCmd).toBe(false);
    }
    expect(analyzeCommandSnapshotTargets("sort -u in.txt && touch marker.txt").determinable).toBe(true);
    expect(analyzeCommandSnapshotTargets("sort -- -o && touch marker.txt").determinable).toBe(true);

    // 2. sed -i script write (w/W), exec (e), read (r/R), and external script (-f/--file) fail closed
    for (const unsafeSedCmd of [
      "sed -i 's/ORIGINAL/X/; w evil.txt' essay.md",
      "sed -i 's/ORIGINAL/X/; W evil.txt' essay.md",
      "sed -i -e 's/ORIGINAL/X/' -e 'w evil.txt' essay.md",
      "sed -i -f script.sed essay.md",
      "sed -i --file script.sed essay.md",
      "sed -i --file=script.sed essay.md",
      "sed -i -nf script.sed essay.md",
      "sed -i 's/ORIGINAL/touch evil.txt/e' essay.md",
      "sed -i 's/ORIGINAL/X/w evil.txt' essay.md",
      "sed -i '1e id' essay.md",
      "sed -i 'r /etc/passwd' essay.md",
      "sed -i 's/a/b/\nw evil.txt' essay.md",
    ]) {
      expect(analyzeCommandSnapshotTargets(unsafeSedCmd).determinable, unsafeSedCmd).toBe(false);
      const preview = buildActionPreview(TOOLS.runCommand, { command: unsafeSedCmd });
      expect(preview.previewPayload["snapshotBacked"], unsafeSedCmd).toBe(false);
      expect(preview.previewPayload["undoUnavailable"], unsafeSedCmd).toBe(true);
    }
    // Safe sed -i expressions (including w/e inside regex/replacement text) still determine targets accurately
    for (const safeSedCmd of [
      "sed -ni 's/a/b/' essay.md",
      "sed -i --expression='s/a/b/' essay.md other.md",
      "sed -i.bak 's/a/b/' essay.md",
      "sed -i 's/foo/bar/g' file.txt",
      "sed -i 's/w/e/g' file.txt",
      "sed -i 's|foo|bar|gI' file.txt",
      "sed -i '/foo/d' file.txt",
      "sed -i '1,5s/[a/b]/c/gp' file.txt",
    ]) {
      // As a POSIX shell reads it. To cmd.exe on Windows `'` quotes nothing (and `[` outside
      // double quotes may be expanded by the program): no files are named for an undo copy.
      expect(analyzeCommandSnapshotTargets(safeSedCmd, false).determinable, safeSedCmd).toBe(true);
      expect(analyzeCommandSnapshotTargets(safeSedCmd, true).determinable, safeSedCmd).toBe(false);
    }

    // 3. Target paths containing \r or \n fail closed instead of being silently dropped
    for (const newlineTargetCmd of [
      "rm 'a\nb' ok.txt",
      "touch 'a\rb' ok.txt",
      "echo hi > 'a\nb' && touch ok.txt",
      "cp src.txt 'a\nb'",
      "sed -i 's/a/b/' 'a\nb' ok.txt",
    ]) {
      expect(analyzeCommandSnapshotTargets(newlineTargetCmd).determinable, newlineTargetCmd).toBe(false);
      const preview = buildActionPreview(TOOLS.runCommand, { command: newlineTargetCmd });
      expect(preview.previewPayload["snapshotBacked"], newlineTargetCmd).toBe(false);
      expect(preview.previewPayload["undoUnavailable"], newlineTargetCmd).toBe(true);
    }

    // 4. 3-step chained preUndoSnapshotId undo across file -> dir -> file -> dir -> file succeeds without ENOTDIR
    const mgr = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot,
      home: root,
      enableNativeSnapshots: false,
    });
    const chainPath = join(workspace, "essay.md");
    await writeFile(chainPath, "ORIGINAL FILE\n", "utf8");
    const rec = await mgr.capturePreChange({
      tool: TOOLS.runCommand,
      paths: [chainPath],
      workspace,
      reason: "chain-file-to-dir",
    });
    await rm(chainPath, { force: true });
    await mkdir(chainPath, { recursive: true });
    await writeFile(join(chainPath, "a.txt"), "DIR V1\n", "utf8");
    await mgr.recordPostChange(rec.snapshotId);

    const u1 = await mgr.undo(rec.snapshotId);
    expect(u1.ok, undoTold(u1)).toBe(true);
    expect((await stat(chainPath)).isFile()).toBe(true);
    expect(await readFile(chainPath, "utf8")).toBe("ORIGINAL FILE\n");
    expect(u1.preUndoSnapshotId).toBeTruthy();

    const u2 = await mgr.undo(u1.preUndoSnapshotId ?? "");
    expect(u2.ok, undoTold(u2)).toBe(true);
    expect((await stat(chainPath)).isDirectory()).toBe(true);
    expect(await readFile(join(chainPath, "a.txt"), "utf8")).toBe("DIR V1\n");
    expect(u2.preUndoSnapshotId).toBeTruthy();

    const u3 = await mgr.undo(u2.preUndoSnapshotId ?? "");
    expect(u3.ok, undoTold(u3)).toBe(true);
    expect((await stat(chainPath)).isFile()).toBe(true);
    expect(await readFile(chainPath, "utf8")).toBe("ORIGINAL FILE\n");
    expect(u3.preUndoSnapshotId).toBeTruthy();

    const u4 = await mgr.undo(u3.preUndoSnapshotId ?? "");
    expect(u4.ok, undoTold(u4)).toBe(true);
    expect((await stat(chainPath)).isDirectory()).toBe(true);
    expect(await readFile(join(chainPath, "a.txt"), "utf8")).toBe("DIR V1\n");
  });

  it("handles POSIX bracket expressions in sed -i, fails closed on positional-before--e, and restores dir->file replacements without EEXIST (F02)", async () => {
    // 1. POSIX bracket expressions [:...:], [.a.], [=a=] inside sed -i regexes
    for (const unsafePosixSed of [
      "sed -i 's/[[:alpha:]/]X/#/; w evil.txt' essay.md",
      "sed -i 's/[[.a.]/]X/#/; w evil.txt' essay.md",
      "sed -i 's/[[=a=]/]X/#/; w evil.txt' essay.md",
      "sed -i 's/[[:alpha:]/]X/#/; e touch evil.txt' essay.md",
      "sed -i 's/[[:alpha:/]X/#/' essay.md",
    ]) {
      expect(analyzeCommandSnapshotTargets(unsafePosixSed).determinable, unsafePosixSed).toBe(false);
      const preview = buildActionPreview(TOOLS.runCommand, { command: unsafePosixSed });
      expect(preview.previewPayload["snapshotBacked"], unsafePosixSed).toBe(false);
      expect(preview.previewPayload["undoUnavailable"], unsafePosixSed).toBe(true);
    }
    for (const safePosixSed of [
      "sed -i 's/[[:alpha:]/]X/#/' essay.md",
      "sed -i 's/[[.a.]/]X/#/' essay.md",
      "sed -i 's/[[=a=]/]X/#/' essay.md",
      "sed -i 's:[^[:alpha:]:]X:#:' essay.md",
    ]) {
      // As a POSIX shell reads it; to cmd.exe on Windows the brackets are outside any quotes.
      const analysis = analyzeCommandSnapshotTargets(safePosixSed, false);
      expect(analysis.determinable, safePosixSed).toBe(true);
      expect(analysis.candidates.map((c) => c.path)).toEqual(["essay.md"]);
      expect(analyzeCommandSnapshotTargets(safePosixSed, true).determinable).toBe(false);
    }

    // 2. Positional operand before -e / --expression fails closed (GNU vs BSD option-order ambiguity)
    for (const posBeforeE of [
      "sed -i d -e 's/ORIG/PWNED/' essay.md",
      "sed -i d -es/ORIG/PWNED/ essay.md",
      "sed -i d --expression='s/ORIG/PWNED/' essay.md",
    ]) {
      expect(analyzeCommandSnapshotTargets(posBeforeE).determinable, posBeforeE).toBe(false);
      const preview = buildActionPreview(TOOLS.runCommand, { command: posBeforeE });
      expect(preview.previewPayload["snapshotBacked"], posBeforeE).toBe(false);
      expect(preview.previewPayload["undoUnavailable"], posBeforeE).toBe(true);
    }
    // As a POSIX shell reads them; cmd.exe on Windows hands sed the quotes (no undo copy there).
    const validExplicitE = analyzeCommandSnapshotTargets(
      "sed -i -e 's/ORIG/PWNED/' d essay.md",
      false,
    );
    expect(validExplicitE.determinable).toBe(true);
    expect(validExplicitE.candidates.map((c) => c.path)).toEqual(["d", "essay.md"]);
    expect(
      analyzeCommandSnapshotTargets("sed -i -e 's/ORIG/PWNED/' d essay.md", true).determinable,
    ).toBe(false);

    const doubleDashE = analyzeCommandSnapshotTargets("sed -i 's/a/b/' -- -e essay.md", false);
    expect(doubleDashE.determinable).toBe(true);
    expect(doubleDashE.candidates.map((c) => c.path)).toEqual(["-e", "essay.md"]);
    expect(analyzeCommandSnapshotTargets("sed -i 's/a/b/' -- -e essay.md", true).determinable).toBe(
      false,
    );

    // 3. dir -> file replacement when child target precedes ancestor (rm foo/a.txt && rmdir foo && touch foo)
    const dirToFileCmd = "rm foo/a.txt && rmdir foo && touch foo";
    const d2fAnalysis = analyzeCommandSnapshotTargets(dirToFileCmd);
    expect(d2fAnalysis.determinable).toBe(true);
    // `foo` is changed twice: taken away as a folder, and then written as a file.
    expect(d2fAnalysis.candidates.map((c) => c.path)).toEqual(["foo/a.txt", "foo", "foo"]);

    const mgr = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot,
      home: root,
      enableNativeSnapshots: false,
    });
    const fooDir = join(workspace, "foo");
    const fooFile = join(fooDir, "a.txt");
    await mkdir(fooDir, { recursive: true });
    await writeFile(fooFile, "IMPORTANT CONTENT\n", "utf8");

    const rec = await mgr.capturePreChange({
      tool: TOOLS.runCommand,
      paths: d2fAnalysis.candidates.map((c) => join(workspace, c.path)),
      workspace,
      reason: "dir-to-file-replacement",
    });
    await rm(fooFile, { force: true });
    await rm(fooDir, { recursive: true, force: true });
    await writeFile(fooDir, "", "utf8");
    await mgr.recordPostChange(rec.snapshotId);

    const undoRes = await mgr.undo(rec.snapshotId);
    expect(undoRes.ok, undoTold(undoRes)).toBe(true);
    expect((await stat(fooDir)).isDirectory()).toBe(true);
    expect(await readFile(fooFile, "utf8")).toBe("IMPORTANT CONTENT\n");
    // Deduplicated: foo/a.txt must only be restored once
    expect(undoRes.restoredPaths.filter((p) => p === fooFile)).toHaveLength(1);
    expect(undoRes.preUndoSnapshotId).toBeTruthy();

    // Chained preUndoSnapshotId undo restores foo back to the empty regular file
    const redoRes = await mgr.undo(undoRes.preUndoSnapshotId ?? "");
    expect(redoRes.ok, undoTold(redoRes)).toBe(true);
    expect((await stat(fooDir)).isFile()).toBe(true);
    expect(await readFile(fooDir, "utf8")).toBe("");

    // External modification conflict on the replacement file foo must fail safely without EEXIST
    const conflictDir = join(workspace, "bar");
    const conflictChild = join(conflictDir, "a.txt");
    await mkdir(conflictDir, { recursive: true });
    await writeFile(conflictChild, "KEEP ME\n", "utf8");
    const recConflict = await mgr.capturePreChange({
      tool: TOOLS.runCommand,
      paths: [conflictChild, conflictDir],
      workspace,
      reason: "dir-to-file-conflict",
    });
    await rm(conflictChild, { force: true });
    await rm(conflictDir, { recursive: true, force: true });
    await writeFile(conflictDir, "", "utf8");
    await mgr.recordPostChange(recConflict.snapshotId);

    // User externally edits bar after action
    await writeFile(conflictDir, "USER EDITED FILE", "utf8");
    const conflictUndo = await mgr.undo(recConflict.snapshotId);
    expect(conflictUndo.ok).toBe(false);
    expect(conflictUndo.conflicts?.length).toBeGreaterThan(0);
    expect(await readFile(conflictDir, "utf8")).toBe("USER EDITED FILE");
  });

  it("handles nested dir<->file conflicts without ENOTDIR/EEXIST, deduplicates nested restore-dir-item, and suppresses redundant child missing->dir skips (F02)", async () => {
    const mgr = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot,
      home: root,
      enableNativeSnapshots: false,
    });

    // 1A. Nested dir -> file conflict (rm a/b/c.txt && rmdir a/b && rmdir a && touch a + external edit to a)
    {
      const ws = join(workspace, "case1a");
      const a = join(ws, "a");
      const ab = join(a, "b");
      const abc = join(ab, "c.txt");
      await mkdir(ab, { recursive: true });
      await writeFile(abc, "NESTED SECRET\n", "utf8");

      const cmd = "rm a/b/c.txt && rmdir a/b && rmdir a && touch a";
      const analysis = analyzeCommandSnapshotTargets(cmd);
      expect(analysis.determinable).toBe(true);
      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: analysis.candidates.map((c) => join(ws, c.path)),
        workspace: ws,
        reason: "nested-d2f-conflict-a",
      });
      await rm(abc, { force: true });
      await rm(ab, { recursive: true, force: true });
      await rm(a, { recursive: true, force: true });
      await writeFile(a, "", "utf8");
      await mgr.recordPostChange(rec.snapshotId);

      await writeFile(a, "EXTERNAL USER DATA\n", "utf8");
      const undoRes = await mgr.undo(rec.snapshotId);
      expect(undoRes.ok).toBe(false);
      expect(undoRes.conflicts?.some((c) => c.path.endsWith("/a") || c.path.endsWith("\\a"))).toBe(true);
      expect(undoRes.restoredPaths).toEqual([]);
      expect(await readFile(a, "utf8")).toBe("EXTERNAL USER DATA\n");
    }

    // 1B. Nested dir -> file conflict (rm -rf a/b && rmdir a && touch a + external edit to a)
    {
      const ws = join(workspace, "case1b");
      const a = join(ws, "a");
      const ab = join(a, "b");
      const abc = join(ab, "c.txt");
      await mkdir(ab, { recursive: true });
      await writeFile(abc, "NESTED SECRET B\n", "utf8");

      const cmd = "rm -rf a/b && rmdir a && touch a";
      const analysis = analyzeCommandSnapshotTargets(cmd);
      expect(analysis.determinable).toBe(true);
      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: analysis.candidates.map((c) => join(ws, c.path)),
        workspace: ws,
        reason: "nested-d2f-conflict-b",
      });
      await rm(ab, { recursive: true, force: true });
      await rm(a, { recursive: true, force: true });
      await writeFile(a, "", "utf8");
      await mgr.recordPostChange(rec.snapshotId);

      await writeFile(a, "EXTERNAL EDIT ON a\n", "utf8");
      const undoRes = await mgr.undo(rec.snapshotId);
      expect(undoRes.ok).toBe(false);
      expect(undoRes.conflicts?.some((c) => c.path.endsWith("/a") || c.path.endsWith("\\a"))).toBe(true);
      expect(undoRes.restoredPaths).toEqual([]);
      expect(await readFile(a, "utf8")).toBe("EXTERNAL EDIT ON a\n");
    }

    // 2A. Intermediate subdirectory a/b replaced by regular file and externally modified (EEXIST guard)
    {
      const ws = join(workspace, "case2a");
      const a = join(ws, "a");
      const ab = join(a, "b");
      const abc = join(ab, "c.txt");
      await mkdir(ab, { recursive: true });
      await writeFile(abc, "DEEP FILE\n", "utf8");

      const cmd = "rm -rf a && mkdir a && touch a/b";
      const analysis = analyzeCommandSnapshotTargets(cmd);
      expect(analysis.determinable).toBe(true);
      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: analysis.candidates.map((c) => join(ws, c.path)),
        workspace: ws,
        reason: "intermediate-file-conflict-2a",
      });
      await rm(a, { recursive: true, force: true });
      await mkdir(a, { recursive: true });
      await writeFile(ab, "", "utf8");
      await mgr.recordPostChange(rec.snapshotId);

      await writeFile(ab, "USER EDITED FILE b\n", "utf8");
      const undoRes = await mgr.undo(rec.snapshotId);
      expect(undoRes.ok).toBe(false);
      expect(undoRes.conflicts?.some((c) => c.path.endsWith("/b") || c.path.endsWith("\\b"))).toBe(true);
      expect(undoRes.restoredPaths).toEqual([]);
      expect(await readFile(ab, "utf8")).toBe("USER EDITED FILE b\n");
    }

    // 2A-clean. Intermediate regular file a/b WITHOUT external edit restores cleanly without EISDIR/EEXIST
    {
      const ws = join(workspace, "case2a_clean");
      const a = join(ws, "a");
      const ab = join(a, "b");
      const abc = join(ab, "c.txt");
      await mkdir(ab, { recursive: true });
      await writeFile(abc, "CLEAN DEEP FILE\n", "utf8");

      const cmd = "rm -rf a && mkdir a && touch a/b";
      const analysis = analyzeCommandSnapshotTargets(cmd);
      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: analysis.candidates.map((c) => join(ws, c.path)),
        workspace: ws,
        reason: "intermediate-file-clean-2a",
      });
      await rm(a, { recursive: true, force: true });
      await mkdir(a, { recursive: true });
      await writeFile(ab, "", "utf8");
      await mgr.recordPostChange(rec.snapshotId);

      const u1 = await mgr.undo(rec.snapshotId);
      expect(u1.ok, undoTold(u1)).toBe(true);
      expect(u1.skippedPaths).toEqual([]);
      expect(await readFile(abc, "utf8")).toBe("CLEAN DEEP FILE\n");
      expect(u1.restoredPaths.filter((p) => p.endsWith("c.txt"))).toHaveLength(1);

      const u2 = await mgr.undo(u1.preUndoSnapshotId ?? "");
      expect(u2.ok, undoTold(u2)).toBe(true);
      expect((await stat(ab)).isFile()).toBe(true);
      expect(await readFile(ab, "utf8")).toBe("");
    }

    // 2B. Post-action externally created intermediate regular file a/b (EEXIST guard)
    {
      const ws = join(workspace, "case2b");
      const a = join(ws, "a");
      const ab = join(a, "b");
      const abc = join(ab, "c.txt");
      await mkdir(ab, { recursive: true });
      await writeFile(abc, "DEEP FILE B\n", "utf8");

      const cmd = "rm -rf a && mkdir a";
      const analysis = analyzeCommandSnapshotTargets(cmd);
      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: analysis.candidates.map((c) => join(ws, c.path)),
        workspace: ws,
        reason: "intermediate-file-conflict-2b",
      });
      await rm(a, { recursive: true, force: true });
      await mkdir(a, { recursive: true });
      await mgr.recordPostChange(rec.snapshotId);

      await writeFile(ab, "USER FILE b\n", "utf8");
      const undoRes = await mgr.undo(rec.snapshotId);
      expect(undoRes.ok).toBe(false);
      expect(undoRes.conflicts?.some((c) => c.path.endsWith("/b") || c.path.endsWith("\\b"))).toBe(true);
      expect(undoRes.restoredPaths).toEqual([]);
      expect(await readFile(ab, "utf8")).toBe("USER FILE b\n");
    }

    // 2C. Standalone restore-file target a/b/c.txt when intermediate parent a/b on disk is an unscheduled regular file
    {
      const ws = join(workspace, "case2c");
      const ab = join(ws, "a", "b");
      const abc = join(ab, "c.txt");
      await mkdir(ab, { recursive: true });
      await writeFile(abc, "STANDALONE FILE\n", "utf8");

      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: [abc],
        workspace: ws,
        reason: "standalone-file-blocked-parent",
      });
      await rm(ab, { recursive: true, force: true });
      await mgr.recordPostChange(rec.snapshotId);

      await writeFile(ab, "UNTRACKED BLOCKING FILE\n", "utf8");
      const undoRes = await mgr.undo(rec.snapshotId);
      expect(undoRes.ok).toBe(false);
      expect(undoRes.conflicts?.some((c) => c.path.endsWith("/b") || c.path.endsWith("\\b"))).toBe(true);
      expect(undoRes.restoredPaths).toEqual([]);
      expect(await readFile(ab, "utf8")).toBe("UNTRACKED BLOCKING FILE\n");
    }

    // 3. Clean nested dir -> file deduplicates restore-dir-item across nested directory targets (depth 3+)
    {
      const ws = join(workspace, "case3");
      const a = join(ws, "a");
      const ab = join(a, "b");
      const abc = join(ab, "c");
      const abcd = join(abc, "d.txt");
      await mkdir(abc, { recursive: true });
      await writeFile(abcd, "DEPTH3 CONTENT\n", "utf8");

      const cmd = "rm a/b/c/d.txt && rmdir a/b/c && rmdir a/b && rmdir a && touch a";
      const analysis = analyzeCommandSnapshotTargets(cmd);
      expect(analysis.determinable).toBe(true);
      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: analysis.candidates.map((c) => join(ws, c.path)),
        workspace: ws,
        reason: "clean-nested-d2f-dedup",
      });
      await rm(a, { recursive: true, force: true });
      await writeFile(a, "", "utf8");
      await mgr.recordPostChange(rec.snapshotId);

      const u1 = await mgr.undo(rec.snapshotId);
      expect(u1.ok, undoTold(u1)).toBe(true);
      expect(u1.skippedPaths).toEqual([]);
      expect(u1.restoredPaths.filter((p) => p.endsWith("d.txt"))).toHaveLength(1);
      expect(new Set(u1.restoredPaths).size).toBe(u1.restoredPaths.length);
      expect(await readFile(abcd, "utf8")).toBe("DEPTH3 CONTENT\n");

      const u2 = await mgr.undo(u1.preUndoSnapshotId ?? "");
      expect(u2.ok, undoTold(u2)).toBe(true);
      expect((await stat(a)).isFile()).toBe(true);
      expect(await readFile(a, "utf8")).toBe("");
    }

    // 4. Clean file -> nested dir suppresses redundant child missing->directory skippedPaths
    {
      const ws = join(workspace, "case4");
      const a = join(ws, "a");
      const ab = join(a, "b");
      const abc = join(ab, "c.txt");
      await mkdir(ws, { recursive: true });
      await writeFile(a, "ORIG FILE a\n", "utf8");

      const cmd = "rm a && mkdir -p a/b && touch a/b/c.txt";
      const analysis = analyzeCommandSnapshotTargets(cmd);
      expect(analysis.determinable).toBe(true);
      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: analysis.candidates.map((c) => join(ws, c.path)),
        workspace: ws,
        reason: "clean-file-to-nested-dir",
      });
      await rm(a, { force: true });
      await mkdir(ab, { recursive: true });
      await writeFile(abc, "", "utf8");
      await mgr.recordPostChange(rec.snapshotId);

      const u1 = await mgr.undo(rec.snapshotId);
      expect(u1.ok, undoTold(u1)).toBe(true);
      expect(u1.skippedPaths).toEqual([]);
      expect(u1.restoredPaths).toHaveLength(1);
      expect((await stat(a)).isFile()).toBe(true);
      expect(await readFile(a, "utf8")).toBe("ORIG FILE a\n");
      expect(u1.preUndoSnapshotId).toBeTruthy();

      const u2 = await mgr.undo(u1.preUndoSnapshotId ?? "");
      expect(u2.ok, undoTold(u2)).toBe(true);
      expect(u2.skippedPaths).toEqual([]);
      expect((await stat(abc)).isFile()).toBe(true);
      expect(await readFile(abc, "utf8")).toBe("");
    }

    // 4-conflict. file -> nested dir with external file inside a/b/extra.txt STILL refuses removal
    {
      const ws = join(workspace, "case4_conflict");
      const a = join(ws, "a");
      const ab = join(a, "b");
      const abc = join(ab, "c.txt");
      const extra = join(ab, "extra.txt");
      await mkdir(ws, { recursive: true });
      await writeFile(a, "ORIG FILE a\n", "utf8");

      const cmd = "rm a && mkdir -p a/b && touch a/b/c.txt";
      const analysis = analyzeCommandSnapshotTargets(cmd);
      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: analysis.candidates.map((c) => join(ws, c.path)),
        workspace: ws,
        reason: "file-to-nested-dir-conflict",
      });
      await rm(a, { force: true });
      await mkdir(ab, { recursive: true });
      await writeFile(abc, "", "utf8");
      await mgr.recordPostChange(rec.snapshotId);

      await writeFile(extra, "USER EXTRA\n", "utf8");
      const u1 = await mgr.undo(rec.snapshotId);
      expect(u1.ok).toBe(false);
      expect(u1.conflicts?.some((c) => c.path.endsWith("extra.txt"))).toBe(true);
      expect(await readFile(extra, "utf8")).toBe("USER EXTRA\n");
      expect(await readFile(abc, "utf8")).toBe("");
    }
  });

  it("restores file->dir replacements inside snapshotted parent directories without false conflicts while failing closed on post-action external directory creation (F02)", async () => {
    const mgr = new SnapshotUndoManager({
      unsealedForTestsOnly: true,
      snapshotRoot,
      home: root,
      enableNativeSnapshots: false,
    });

    // Repro 1: end-to-end with analyzeCommandSnapshotTargets (rm -rf a && mkdir -p a/b && echo NEW > a/b/d.txt)
    {
      const ws = join(workspace, "f2d_repro1");
      const a = join(ws, "a");
      const ab = join(a, "b");
      const abd = join(ab, "d.txt");
      await mkdir(a, { recursive: true });
      await writeFile(ab, "ORIG_FILE_B\n", "utf8");

      const cmd = "rm -rf a && mkdir -p a/b && echo NEW > a/b/d.txt";
      const analysis = analyzeCommandSnapshotTargets(cmd);
      expect(analysis.determinable).toBe(true);
      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: analysis.candidates.map((c) => join(ws, c.path)),
        workspace: ws,
        reason: "f2d-repro1",
      });
      await rm(a, { recursive: true, force: true });
      await mkdir(ab, { recursive: true });
      await writeFile(abd, "NEW\n", "utf8");
      await mgr.recordPostChange(rec.snapshotId);

      const u1 = await mgr.undo(rec.snapshotId);
      expect(u1.ok, undoTold(u1)).toBe(true);
      expect(u1.skippedPaths).toEqual([]);
      expect(u1.restoredPaths).toEqual([ab]);
      expect((await stat(ab)).isFile()).toBe(true);
      expect(await readFile(ab, "utf8")).toBe("ORIG_FILE_B\n");
      expect(u1.preUndoSnapshotId).toBeTruthy();

      const u2 = await mgr.undo(u1.preUndoSnapshotId ?? "");
      expect(u2.ok, undoTold(u2)).toBe(true);
      expect(u2.skippedPaths).toEqual([]);
      expect((await stat(ab)).isDirectory()).toBe(true);
      expect(await readFile(abd, "utf8")).toBe("NEW\n");
    }

    // Repro 2: in-place replacement with parent target ["a", "a/b", "a/b/d.txt"]
    {
      const ws = join(workspace, "f2d_repro2");
      const a = join(ws, "a");
      const ab = join(a, "b");
      const abd = join(ab, "d.txt");
      await mkdir(a, { recursive: true });
      await writeFile(ab, "ORIG_FILE_B\n", "utf8");

      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: [a, ab, abd],
        workspace: ws,
        reason: "f2d-repro2",
      });
      await rm(ab, { force: true });
      await mkdir(ab, { recursive: true });
      await writeFile(abd, "NEW\n", "utf8");
      await mgr.recordPostChange(rec.snapshotId);

      const u1 = await mgr.undo(rec.snapshotId);
      expect(u1.ok, undoTold(u1)).toBe(true);
      expect(u1.skippedPaths).toEqual([]);
      expect(u1.restoredPaths).toEqual([ab]);
      expect(await readFile(ab, "utf8")).toBe("ORIG_FILE_B\n");

      const u2 = await mgr.undo(u1.preUndoSnapshotId ?? "");
      expect(u2.ok, undoTold(u2)).toBe(true);
      expect(u2.skippedPaths).toEqual([]);
      expect(await readFile(abd, "utf8")).toBe("NEW\n");
    }

    // Repro 3: parent-only target ["a"]
    {
      const ws = join(workspace, "f2d_repro3");
      const a = join(ws, "a");
      const ab = join(a, "b");
      const abd = join(ab, "d.txt");
      await mkdir(a, { recursive: true });
      await writeFile(ab, "ORIG_FILE_B\n", "utf8");

      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: [a],
        workspace: ws,
        reason: "f2d-repro3-parent-only",
      });
      await rm(ab, { force: true });
      await mkdir(ab, { recursive: true });
      await writeFile(abd, "NEW\n", "utf8");
      await mgr.recordPostChange(rec.snapshotId);

      const u1 = await mgr.undo(rec.snapshotId);
      expect(u1.ok, undoTold(u1)).toBe(true);
      expect(u1.skippedPaths).toEqual([]);
      expect(u1.restoredPaths).toEqual([ab]);
      expect(u1.removedPaths).toEqual([]);
      expect((await stat(ab)).isFile()).toBe(true);
      expect(await readFile(ab, "utf8")).toBe("ORIG_FILE_B\n");

      const u2 = await mgr.undo(u1.preUndoSnapshotId ?? "");
      expect(u2.ok, undoTold(u2)).toBe(true);
      expect(u2.skippedPaths).toEqual([]);
      expect((await stat(ab)).isDirectory()).toBe(true);
      expect(await readFile(abd, "utf8")).toBe("NEW\n");
    }

    // Repro 4: empty directory replacement (both ["a", "a/b"] and ["a"] only) + chained undo
    for (const variant of ["with-child-target", "parent-only"] as const) {
      const ws = join(workspace, `f2d_repro4_${variant}`);
      const a = join(ws, "a");
      const ab = join(a, "b");
      await mkdir(a, { recursive: true });
      await writeFile(ab, "ORIG_FILE_B\n", "utf8");

      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: variant === "with-child-target" ? [a, ab] : [a],
        workspace: ws,
        reason: `f2d-repro4-${variant}`,
      });
      await rm(ab, { force: true });
      await mkdir(ab, { recursive: true });
      await mgr.recordPostChange(rec.snapshotId);

      const u1 = await mgr.undo(rec.snapshotId);
      expect(u1.ok, undoTold(u1)).toBe(true);
      expect(u1.skippedPaths).toEqual([]);
      expect((await stat(ab)).isFile()).toBe(true);
      expect(await readFile(ab, "utf8")).toBe("ORIG_FILE_B\n");

      const u2 = await mgr.undo(u1.preUndoSnapshotId ?? "");
      expect(u2.ok, undoTold(u2)).toBe(true);
      expect(u2.skippedPaths).toEqual([]);
      expect((await stat(ab)).isDirectory()).toBe(true);
    }

    // Control B: deleted file recreated externally as a directory AFTER recordPostChange MUST fail closed
    for (const variant of ["with-child-target", "parent-only"] as const) {
      const ws = join(workspace, `f2d_control_b_${variant}`);
      const a = join(ws, "a");
      const ab = join(a, "b");
      const userTxt = join(ab, "user.txt");
      await mkdir(a, { recursive: true });
      await writeFile(ab, "ORIG_FILE_B\n", "utf8");

      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: variant === "with-child-target" ? [a, ab] : [a],
        workspace: ws,
        reason: `f2d-control-b-${variant}`,
      });
      await rm(ab, { force: true });
      await mgr.recordPostChange(rec.snapshotId);

      await mkdir(ab, { recursive: true });
      await writeFile(userTxt, "USER_DATA\n", "utf8");

      const u1 = await mgr.undo(rec.snapshotId);
      expect(u1.ok).toBe(false);
      expect(u1.conflicts?.length).toBeGreaterThan(0);
      expect(u1.restoredPaths).toEqual([]);
      expect((await stat(ab)).isDirectory()).toBe(true);
      expect(await readFile(userTxt, "utf8")).toBe("USER_DATA\n");
    }

    // Post-action external modification/addition inside replacement dir (parent-only and empty-dir subdir) MUST fail closed
    {
      const ws = join(workspace, "f2d_parent_only_external_edit");
      const a = join(ws, "a");
      const ab = join(a, "b");
      const abd = join(ab, "d.txt");
      const userTxt = join(ab, "user.txt");
      await mkdir(a, { recursive: true });
      await writeFile(ab, "ORIG_FILE_B\n", "utf8");

      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: [a],
        workspace: ws,
        reason: "f2d-parent-only-external-edit",
      });
      await rm(ab, { force: true });
      await mkdir(ab, { recursive: true });
      await writeFile(abd, "NEW\n", "utf8");
      await mgr.recordPostChange(rec.snapshotId);

      await writeFile(userTxt, "KEEP_USER\n", "utf8");
      const u1 = await mgr.undo(rec.snapshotId);
      expect(u1.ok).toBe(false);
      expect(u1.conflicts?.some((c) => c.path.endsWith("user.txt"))).toBe(true);
      expect(u1.restoredPaths).toEqual([]);
      expect(await readFile(userTxt, "utf8")).toBe("KEEP_USER\n");
      expect(await readFile(abd, "utf8")).toBe("NEW\n");
    }

    {
      const ws = join(workspace, "f2d_empty_dir_external_subdir");
      const a = join(ws, "a");
      const ab = join(a, "b");
      const userSubdir = join(ab, "user_dir");
      await mkdir(a, { recursive: true });
      await writeFile(ab, "ORIG_FILE_B\n", "utf8");

      const rec = await mgr.capturePreChange({
        tool: TOOLS.runCommand,
        paths: [a, ab],
        workspace: ws,
        reason: "f2d-empty-dir-external-subdir",
      });
      await rm(ab, { force: true });
      await mkdir(ab, { recursive: true });
      await mgr.recordPostChange(rec.snapshotId);

      await mkdir(userSubdir, { recursive: true });
      const u1 = await mgr.undo(rec.snapshotId);
      expect(u1.ok).toBe(false);
      expect(u1.conflicts?.some((c) => c.path.endsWith("user_dir"))).toBe(true);
      expect((await stat(userSubdir)).isDirectory()).toBe(true);
    }
  });
});
