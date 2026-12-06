import type * as NodeFs from "node:fs";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Before she writes her key slots, every name in her data folder is looked at for a link where
 * a sealed file belongs. A name that was gone by the time it was looked at ended the whole check
 * there, quietly: on a Windows PC another of her programs made a file beside its name
 * (`.astra-new-…`, src/core/noFollowOpen.ts) and removed it between the reading of the folder
 * and the look, and NTFS lists that name before her usual ones, so almost nothing was checked.
 */

const ghost = vi.hoisted(() => ({ dir: null as string | null, name: "" }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  return {
    ...actual,
    // The folder is read with a name in it that is gone by the time it is looked at.
    readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
      const listed = actual.readdirSync(...args) as unknown[];
      const options = args[1] as { withFileTypes?: boolean } | undefined;
      if (ghost.dir === null || String(args[0]) !== ghost.dir || !options?.withFileTypes) {
        return listed;
      }
      const gone = { name: ghost.name, isFile: () => true, isDirectory: () => false };
      return [gone, ...listed];
    }) as typeof actual.readdirSync,
  };
});

const { EncryptedStore } = await import("../src/core/encryptedStore.ts");

const dirs: string[] = [];
afterEach(async () => {
  ghost.dir = null;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("the check for links in her data folder", () => {
  it("goes on past a name that is gone when it is looked at, and still finds a link after it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-link-check-"));
    dirs.push(dir);
    await writeFile(join(dir, "elsewhere.txt"), "not hers\n");
    await symlink(join(dir, "elsewhere.txt"), join(dir, "planted.enc"));
    Object.assign(ghost, { dir, name: ".astra-new-0123456789abcdef01234567" });

    const store = new EncryptedStore({ dataDir: dir, passphrase: "link-check-local-only" });

    await expect(store.writeEncrypted("notes.enc", "hello")).rejects.toThrow(
      /Refused symlink target "planted\.enc"/,
    );
  });
});
