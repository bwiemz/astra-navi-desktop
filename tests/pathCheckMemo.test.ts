import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalizeGrantPathSync } from "../src/core/capabilityGrants.ts";
import {
  ExclusionPolicy,
  extractMemoryPathRefs,
  getCrossSlashAtPlusVariants,
} from "../src/core/exclusionPolicy.ts";
import {
  memoInPathCheckScope,
  PureStringMemo,
  withPathCheckMemo,
} from "../src/core/pathCheckMemo.ts";

/**
 * The exclusion checks remember answers so a search stays well within its CPU bound. These
 * tests pin down what is remembered and for how long: file-system answers only within one
 * batch of checks, pure text work for its text alone, and never a check weakened.
 */

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

/**
 * How the grant checks name an existing path: as it is here; on Windows by the system's own
 * name for it, with `/` between folders and in lower case, as Windows ignores case.
 */
function grantForm(path: string): string {
  if (process.platform !== "win32") return path;
  return realpathSync.native(path).replace(/\\/g, "/").toLowerCase();
}

async function tempHome(): Promise<{ home: string; workspace: string }> {
  const root = await mkdtemp(join(tmpdir(), "astra-path-memo-"));
  dirs.push(root);
  const home = join(root, "home");
  const workspace = join(home, "workspace");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  writeFileSync(join(home, ".ssh", "notes.txt"), "nothing secret by name");
  mkdirSync(workspace, { recursive: true });
  return { home, workspace };
}

describe("withPathCheckMemo", () => {
  it("remembers a file-system answer within one batch only", () => {
    let walks = 0;
    const ask = (): string =>
      memoInPathCheckScope("test", "/a", () => {
        walks += 1;
        return `walk ${walks}`;
      });

    withPathCheckMemo(() => {
      expect(ask()).toBe("walk 1");
      expect(ask()).toBe("walk 1");
      // A nested batch shares the outer one.
      withPathCheckMemo(() => expect(ask()).toBe("walk 1"));
    });
    expect(walks).toBe(1);
    // Outside a batch nothing is remembered.
    expect(ask()).toBe("walk 2");
    expect(ask()).toBe("walk 3");
    // A new batch starts empty.
    withPathCheckMemo(() => expect(ask()).toBe("walk 4"));
  });

  it("forgets everything when the batch throws", () => {
    let walks = 0;
    const ask = (): number =>
      memoInPathCheckScope("test", "/b", () => {
        walks += 1;
        return walks;
      });
    expect(() =>
      withPathCheckMemo(() => {
        ask();
        throw new Error("stop");
      }),
    ).toThrow("stop");
    withPathCheckMemo(() => expect(ask()).toBe(2));
  });

  it("sees a symlink made between two batches", async () => {
    const { home, workspace } = await tempHome();
    const policy = new ExclusionPolicy({ home, workspace });
    const link = join(workspace, "notes");

    withPathCheckMemo(() => {
      expect(policy.isExcluded({ path: join(link, "notes.txt") })).toBe(false);
    });
    // Between two searches the harmless-looking folder becomes a link into ~/.ssh.
    symlinkSync(join(home, ".ssh"), link);
    withPathCheckMemo(() => {
      expect(policy.isExcluded({ path: join(link, "notes.txt") })).toBe(true);
    });
    expect(canonicalizeGrantPathSync(join(link, "notes.txt"), { home, workspace })).toBe(
      grantForm(join(home, ".ssh", "notes.txt")),
    );
  });

  it("gives the same answers inside a batch as outside it", async () => {
    const { home, workspace } = await tempHome();
    symlinkSync(join(home, ".ssh"), join(workspace, "keys"));
    const policy = new ExclusionPolicy({ home, workspace });
    const paths = [
      join(workspace, "keys", "notes.txt"),
      join(workspace, "keys", "..", "keys", "notes.txt"),
      join(workspace, "missing", "..", "keys", "notes.txt"),
      join(workspace, "plain.txt"),
      "~/.ssh/notes.txt",
      "~/workspace/keys/notes.txt",
      `file://${join(workspace, "keys", "notes.txt")}`,
    ];
    const outside = paths.map((path) => policy.isExcluded({ path }));
    const inside = withPathCheckMemo(() =>
      [...paths, ...paths].map((path) => policy.isExcluded({ path })),
    );
    expect(inside).toEqual([...outside, ...outside]);
    expect(outside).toEqual([true, true, true, false, true, true, true]);
  });
});

describe("PureStringMemo", () => {
  it("keeps the most recently used answers and drops the oldest", () => {
    const memo = new PureStringMemo<string>(2);
    let computed = 0;
    const get = (key: string): string =>
      memo.get(key, () => {
        computed += 1;
        return key.toUpperCase();
      });
    get("a");
    get("b");
    get("a"); // a is now the most recent
    get("c"); // drops b
    expect(computed).toBe(3);
    get("a");
    expect(computed).toBe(3);
    get("b");
    expect(computed).toBe(4);
  });

  it("does not remember a key longer than its limit", () => {
    const memo = new PureStringMemo<number>(8, 4);
    let computed = 0;
    memo.get("longer", () => (computed += 1));
    memo.get("longer", () => (computed += 1));
    expect(computed).toBe(2);
  });
});

describe("remembered text work hands out copies", () => {
  it("PureStringMemo: works a text out again once it was cleared, and not before", () => {
    const memo = new PureStringMemo<number>(8);
    let worked = 0;
    const ask = (): number => memo.get("Call Marten", () => (worked += 1));
    expect([ask(), ask()]).toEqual([1, 1]);
    memo.clear();
    expect([ask(), ask()]).toEqual([2, 2]);
  });

  it("extractMemoryPathRefs: changing a result does not change the next one", () => {
    const memory = { sourceExcerpt: "see ~/.ssh/notes.txt and /etc/passwd", tags: ["x"] };
    const first = extractMemoryPathRefs(memory);
    const expected = JSON.stringify(first);
    for (const entry of first) {
      entry.ref = "changed";
      entry.skipPathGlobs = true;
    }
    first.length = 0;
    expect(JSON.stringify(extractMemoryPathRefs(memory))).toBe(expected);
  });

  it("getCrossSlashAtPlusVariants: changing a result does not change the next one", () => {
    const raw = "/home/u/.ssh/notes.txt@v1";
    const first = getCrossSlashAtPlusVariants(raw);
    const expected = [...first];
    first.push("changed");
    expect(getCrossSlashAtPlusVariants(raw)).toEqual(expected);
  });

  it("extractMemoryPathRefs: tags and excerpt are both part of what is remembered", () => {
    const a = extractMemoryPathRefs({ tags: ["path:/etc/shadow"], sourceExcerpt: "x" });
    const b = extractMemoryPathRefs({ tags: [], sourceExcerpt: "x" });
    expect(a.some((r) => r.ref.includes("/etc/shadow"))).toBe(true);
    expect(b.some((r) => r.ref.includes("/etc/shadow"))).toBe(false);
  });
});
