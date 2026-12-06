import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCowCleanupArgs,
  buildCowCreateArgs,
  CausalDryRunner,
  detectCowBackend,
} from "../src/core/dryRun.ts";
import {
  buildRefsBlockCloneScript,
  buildRefsCloneContract,
  buildWindowsVolumeProbeSpec,
  COPYFILE_CLONE_FLAG,
  detectWindowsRefsVolume,
  extractWindowsDriveLetter,
  FSCTL_DUPLICATE_EXTENTS_TO_FILE,
  parseWindowsVolumeInfo,
  stageWindowsSandboxDirectory,
} from "../src/core/platform/winSandbox.ts";

const tempDirs: string[] = [];

// Windows' own fsutil and PowerShell are named from SystemRoot, by full path (see
// windowsPrograms.ts): the stood-in Windows has it, as every Windows process does.
const FSUTIL = "C:\\Windows\\System32\\fsutil.exe";
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const realSystemRoot = process.env["SystemRoot"];

beforeEach(() => {
  process.env["SystemRoot"] = "C:\\Windows";
});

async function makeTempDir(prefix = "astranavi-refs-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (realSystemRoot === undefined) Reflect.deleteProperty(process.env, "SystemRoot");
  else process.env["SystemRoot"] = realSystemRoot;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const SAMPLE_FSUTIL_REFS = `
Volume Name : DevDrive
Volume Serial Number : 0x12345678
Max Component Length : 255
File System Name : ReFS
Is ReadOnly : 0
Supports Block Cloning
Bytes Per Cluster : 65536
`;

const SAMPLE_FSUTIL_NTFS = `
Volume Name : Windows
Volume Serial Number : 0x87654321
Max Component Length : 255
File System Name : NTFS
Bytes Per Cluster : 4096
`;

describe("Windows ReFS / Dev Drive Copy-on-Write Fast Staging", () => {
  it("extracts Windows drive letters and parses fsutil + Get-Volume ReFS / Dev Drive / NTFS metadata", () => {
    expect(extractWindowsDriveLetter("D:\\Dev\\astra-navi")).toBe("D");
    expect(extractWindowsDriveLetter("d:/repo")).toBe("D");
    expect(extractWindowsDriveLetter("\\\\?\\E:\\sandbox")).toBe("E");
    expect(extractWindowsDriveLetter("/home/user/repo")).toBeNull();

    expect(buildWindowsVolumeProbeSpec("D:\\Dev\\repo")).toEqual({
      driveLetter: "D",
      volumePath: "D:\\",
      program: FSUTIL,
      args: ["fsinfo", "volumeinfo", "D:\\"],
    });
    expect(buildWindowsVolumeProbeSpec("/srv/repo")).toBeNull();

    const refs = parseWindowsVolumeInfo(SAMPLE_FSUTIL_REFS, "D");
    expect(refs).toEqual({
      driveLetter: "D",
      volumePath: "D:\\",
      fileSystem: "ReFS",
      isReFS: true,
      isDevDrive: true,
      supportsBlockCloning: true,
      clusterSizeBytes: 65536,
    });

    const ntfs = parseWindowsVolumeInfo(SAMPLE_FSUTIL_NTFS, "C");
    expect(ntfs).toEqual({
      driveLetter: "C",
      volumePath: "C:\\",
      fileSystem: "NTFS",
      isReFS: false,
      isDevDrive: false,
      supportsBlockCloning: false,
      clusterSizeBytes: 4096,
    });

    const jsonDevDrive = parseWindowsVolumeInfo(
      JSON.stringify({
        DriveLetter: "F",
        FileSystemType: "ReFS",
        FileSystemLabel: "Dev Drive",
        AllocationUnitSize: 4096,
      }),
    );
    expect(jsonDevDrive).toEqual({
      driveLetter: "F",
      volumePath: "F:\\",
      fileSystem: "ReFS",
      isReFS: true,
      isDevDrive: true,
      supportsBlockCloning: true,
      clusterSizeBytes: 4096,
    });
  });

  it("detects ReFS/Dev Drive on win32 and transparently falls back to copy on NTFS, Linux, and macOS", async () => {
    const winExec = vi.fn(async (program: string, args: readonly string[]) => {
      if (program === FSUTIL && args[0] === "fsinfo" && args[2] === "D:\\") {
        return {
          stdout: "File System Name : ReFS\nBytes Per Cluster : 65536\n",
          stderr: "",
        };
      }
      if (program === FSUTIL && args[0] === "devdrv" && args[2] === "D:") {
        return { stdout: "D: is a developer volume.", stderr: "" };
      }
      if (program === FSUTIL && args[2] === "C:\\") {
        return { stdout: SAMPLE_FSUTIL_NTFS, stderr: "" };
      }
      throw new Error("unexpected probe");
    });

    const detectedRefs = await detectCowBackend("D:\\work\\repo", winExec, { platform: "win32" });
    expect(detectedRefs.backend).toBe("refs");
    expect(detectedRefs.source).toBe("D:\\");
    expect(detectedRefs.isDevDrive).toBe(true);

    const detectedNtfs = await detectCowBackend("C:\\Users\\alice\\repo", winExec, {
      platform: "win32",
    });
    expect(detectedNtfs.backend).toBe("copy");
    expect(detectedNtfs.source).toBe("C:\\");

    // Non-Windows platforms never invoke Windows fsutil probes.
    expect(await detectWindowsRefsVolume("D:\\work\\repo", winExec, "linux")).toBeNull();
    expect(await detectWindowsRefsVolume("D:\\work\\repo", winExec, "darwin")).toBeNull();
    expect(await detectCowBackend("/Users/alice/repo", winExec, { platform: "darwin" })).toEqual({
      backend: "copy",
    });
  });

  it("builds FSCTL_DUPLICATE_EXTENTS_TO_FILE / COPYFILE_CLONE helper contract safely and stages with transparent fallback", async () => {
    expect(FSCTL_DUPLICATE_EXTENTS_TO_FILE).toBe(0x00098344);
    expect(COPYFILE_CLONE_FLAG).toBe("COPYFILE_CLONE");

    const script = buildRefsBlockCloneScript("D:\\src'dir", "D:\\dst'dir");
    expect(script).toContain("FSCTL_DUPLICATE_EXTENTS_TO_FILE = 0x00098344");
    expect(script).toContain("COPYFILE_CLONE");
    expect(script).toContain(Buffer.from("D:\\src'dir", "utf8").toString("base64"));
    expect(script).not.toContain("D:\\src'dir");

    const volume = {
      driveLetter: "D",
      volumePath: "D:\\",
      fileSystem: "ReFS",
      isReFS: true,
      isDevDrive: true,
      supportsBlockCloning: true,
    };
    const contract = buildRefsCloneContract("D:\\src", "D:\\dst", volume);
    expect(contract.ioctl).toBe("FSCTL_DUPLICATE_EXTENTS_TO_FILE");
    expect(contract.ioctlCode).toBe(0x00098344);
    expect(contract.copyFlag).toBe("COPYFILE_CLONE");
    expect(contract.program).toBe(POWERSHELL);
    expect(contract.args[2]).toBe("-EncodedCommand");

    const createSpecs = buildCowCreateArgs("refs", "D:\\src", "D:\\dst", "D:\\");
    expect(createSpecs).toHaveLength(1);
    expect(createSpecs[0]?.program).toBe(POWERSHELL);
    expect(buildCowCleanupArgs("refs", "D:\\dst")).toEqual([]);

    // 1. Same-volume ReFS uses refs-block-clone helper without fallback copy.
    const fallbackSpy = vi.fn(async () => undefined);
    const sameVolExec = vi.fn(async (program: string, args: readonly string[]) => {
      if (program === FSUTIL && args[0] === "fsinfo") {
        return { stdout: SAMPLE_FSUTIL_REFS, stderr: "" };
      }
      return { stdout: "COPYFILE_CLONE cloned=4 copied=0\n", stderr: "" };
    });
    const refsRes = await stageWindowsSandboxDirectory({
      sourceDir: "D:\\repo",
      destDir: "D:\\.stage\\work",
      platform: "win32",
      exec: sameVolExec,
      fallbackCopy: fallbackSpy,
    });
    expect(refsRes.ok).toBe(true);
    expect(refsRes.method).toBe("refs-block-clone");
    expect(fallbackSpy).not.toHaveBeenCalled();

    // 2. Cross-volume staging (D: -> C:) falls back transparently to standard copy.
    const crossRes = await stageWindowsSandboxDirectory({
      sourceDir: "D:\\repo",
      destDir: "C:\\Temp\\work",
      platform: "win32",
      exec: sameVolExec,
      fallbackCopy: fallbackSpy,
    });
    expect(crossRes.method).toBe("standard-copy");
    expect(crossRes.fallbackReason).toMatch(/Cross-volume/i);
    expect(fallbackSpy).toHaveBeenCalledTimes(1);

    // 3. Helper failure on ReFS falls back transparently to standard copy.
    const failingCloneExec = vi.fn(async (program: string) => {
      if (program === FSUTIL) return { stdout: SAMPLE_FSUTIL_REFS, stderr: "" };
      throw new Error("ERROR_NOT_SUPPORTED");
    });
    const failRes = await stageWindowsSandboxDirectory({
      sourceDir: "D:\\repo",
      destDir: "D:\\stage",
      platform: "win32",
      exec: failingCloneExec,
      fallbackCopy: fallbackSpy,
    });
    expect(failRes.method).toBe("standard-copy");
    expect(failRes.fallbackReason).toMatch(/ERROR_NOT_SUPPORTED/);
    expect(fallbackSpy).toHaveBeenCalledTimes(2);

    // 4. Linux / macOS transparent standard copy actually copies files.
    const root = await makeTempDir();
    const src = join(root, "src");
    const dst = join(root, "dst");
    await cp(root, src, { recursive: false }).catch(() => undefined);
    const realSrc = await makeTempDir("astranavi-refs-src-");
    await writeFile(join(realSrc, "hello.txt"), "cow-fallback", "utf8");
    const linuxRes = await stageWindowsSandboxDirectory({
      sourceDir: realSrc,
      destDir: dst,
      platform: "linux",
    });
    expect(linuxRes.method).toBe("standard-copy");
    expect(await readFile(join(dst, "hello.txt"), "utf8")).toBe("cow-fallback");
  });

  it("integrates transparent ReFS fallback cleanly inside CausalDryRunner.dryRunShellPipeline", async () => {
    const src = await makeTempDir("astranavi-dryrun-refs-");
    const stageRoot = await makeTempDir("astranavi-dryrun-refs-stage-");
    await writeFile(join(src, "settings.env"), "MODE=dev\n", "utf8");

    // Simulate win32 environment on a POSIX path (no Windows drive letter -> falls back transparently to copy).
    const runner = new CausalDryRunner({
      platform: "win32",
      tempRoot: stageRoot,
      exec: async () => ({ stdout: SAMPLE_FSUTIL_NTFS, stderr: "" }),
    });
    const result = await runner.dryRunShellPipeline({
      targetDir: src,
      isolatedOnly: false,
      steps: [
        {
          title: "Flip mode",
          command:
            process.platform === "win32"
              ? `node --input-type=commonjs -e "const fs=require('fs');fs.writeFileSync('settings.env',fs.readFileSync('settings.env','utf8').replace('MODE=dev','MODE=prod'))"`
              : "sed 's/MODE=dev/MODE=prod/' settings.env > settings.env.tmp && mv settings.env.tmp settings.env",
        },
      ],
      postConditions: [{ kind: "file_contains", path: "settings.env", pattern: "MODE=prod" }],
    });

    expect(result.ok).toBe(true);
    expect(result.backend).toBe("copy");
    expect(result.diffs.map((d) => `${d.status}:${d.path}`)).toEqual(["modified:settings.env"]);
    expect(await readFile(join(src, "settings.env"), "utf8")).toBe("MODE=dev\n");
  });

  it("Base64-encodes paths in buildRefsBlockCloneScript so Unicode curly quotes, ASCII quotes, and semicolons cannot inject PowerShell", () => {
    const evilSrc = "D:\\Bob\u2019s; calc.exe; 'quoted'\u2018dir";
    const evilDst = "D:\\Stage\u2019s; whoami; $(id); 'dst'";
    const script = buildRefsBlockCloneScript(evilSrc, evilDst);

    // Raw path characters / injection tokens must NEVER appear unencoded in PowerShell syntax.
    expect(script).not.toContain("calc.exe");
    expect(script).not.toContain("whoami");
    expect(script).not.toContain("\u2019");
    expect(script).not.toContain("\u2018");
    expect(script).toContain("[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(");

    // Extracting the Base64 payloads decodes cleanly to the exact original paths.
    const matches = [...script.matchAll(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/g)];
    expect(matches).toHaveLength(2);
    expect(Buffer.from(matches[0]?.[1] ?? "", "base64").toString("utf8")).toBe(evilSrc);
    expect(Buffer.from(matches[1]?.[1] ?? "", "base64").toString("utf8")).toBe(evilDst);
  });
});
