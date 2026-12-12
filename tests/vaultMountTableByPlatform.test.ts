import type * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The vault connector refuses a vault on a network mount by reading a Linux mount table
 * (`/proc/mounts`), whose mount points are POSIX paths. Told the platform is Linux, it must read
 * the vault's path by POSIX rules too, whatever system it runs on; a Windows host's own path
 * rules once turned `/srv/notes/vault` into `C:\srv\notes\vault`, which no mount point matched,
 * so the NFS vault was taken in. Here the host is stood in as Windows: `node:path` is its win32
 * module and the working folder is on a drive.
 */
vi.mock("node:path", async (importOriginal) => {
  const real = await importOriginal<typeof NodePath>();
  return { ...real.win32, posix: real.posix, win32: real.win32, default: real.win32 };
});

const { isVaultNetworkOrRemotePath } = await import("../src/core/connectors/vaultRagIndex.ts");

const LINUX_MOUNTS = [
  "nas:/exports/notes /srv/notes nfs4 rw,relatime 0 0",
  "//nas/share /mnt/nas\\134share cifs rw 0 0",
  "/dev/nvme0n1p2 / ext4 rw 0 0",
  "",
].join("\n");

beforeEach(() => {
  vi.spyOn(process, "cwd").mockReturnValue("C:\\Users\\user\\work");
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the vault's network mount check, on a Windows host told the platform is Linux", () => {
  const onLinux = { platform: "linux", mountTableProvider: () => LINUX_MOUNTS } as const;

  it("finds a vault under an NFS mount point by its POSIX path", () => {
    expect(isVaultNetworkOrRemotePath("/srv/notes/obsidian-vault", onLinux)).toBe(true);
    expect(isVaultNetworkOrRemotePath("/srv/notes", onLinux)).toBe(true);
    expect(isVaultNetworkOrRemotePath("/srv/notes/", onLinux)).toBe(true);
  });

  it("leaves a vault on a local mount alone", () => {
    expect(isVaultNetworkOrRemotePath("/srv/notes-local/vault", onLinux)).toBe(false);
    expect(isVaultNetworkOrRemotePath("/home/dev/vault", onLinux)).toBe(false);
  });

  it("reads a backslash in a Linux path as part of a name, as the mount table does", () => {
    // `\134` in the mount table is a backslash in the folder's name, not a separator.
    expect(isVaultNetworkOrRemotePath("/mnt/nas\\share/vault", onLinux)).toBe(true);
    expect(isVaultNetworkOrRemotePath("/mnt/nas/share/vault", onLinux)).toBe(false);
  });
});
