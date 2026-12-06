/**
 * A grant on her folder only must not match a path that leaves it. On a Windows PC
 * `<her folder>\public/a.txt+b:~/finance/tax.pdf` matched a grant on `<her folder>\**`: the
 * chained part `b:~/finance/tax.pdf` is not absolute there (a one-letter name and a colon make a
 * drive, and this one has no folder after it), so it was put after her folder like any relative
 * name and matched. Windows reads `b:x` from the folder drive B: was last left in, never from
 * hers, and the `~` after the drive means the home folder to whoever wrote it. Here `node:path`
 * is Windows' and so is the platform, as on a Windows PC.
 */
import type * as NodePath from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

const realPlatform = vi.hoisted(() => {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  return descriptor;
});

vi.mock("node:path", async (importOriginal) => {
  const real = await importOriginal<typeof NodePath>();
  return { ...real.win32, default: real.win32 };
});

import { sep } from "node:path";
import {
  arePathsAllowedByGlobs,
  canonicalizeGrantPathSync,
  CapabilityGrantStore,
  extractCompositePathChainTargets,
} from "../src/core/capabilityGrants.ts";
import { isPrivatePath } from "../src/core/riskRules.ts";

afterAll(() => {
  if (realPlatform) Object.defineProperty(process, "platform", realPlatform);
});

/** Nothing here exists: the paths are named without being found. */
const WORKSPACE = "C:\\Users\\tester\\ws";
const HOME = "C:\\Users\\tester";
const OPTIONS = { home: HOME, workspace: WORKSPACE };

function grantOnWorkspace(): CapabilityGrantStore {
  const grants = new CapabilityGrantStore({ home: HOME });
  grants.issue({
    taskId: "t",
    principal: "mcp:test",
    tools: ["files_read"],
    pathGlobs: [`${WORKSPACE}\\**`],
    workspace: WORKSPACE,
    home: HOME,
    maxInvocations: 50,
  });
  return grants;
}

const matches = (grants: CapabilityGrantStore, path: string): boolean =>
  grants.match({
    taskId: "t",
    principal: "mcp:test",
    toolName: "files_read",
    paths: [path],
    requiresPathMatch: true,
    ...OPTIONS,
  }) !== null;

describe("a grant on her folder, on Windows, and paths after a drive letter", () => {
  it("stands in Windows' node:path and platform", () => {
    expect(sep).toBe("\\");
    expect(process.platform).toBe("win32");
  });

  it("blocks a chain whose part after the drive letter is the home folder", () => {
    const grants = grantOnWorkspace();
    const pub = `${WORKSPACE}\\public`;
    for (const chained of [
      `${pub}/a.txt+b:~/finance/tax.pdf`,
      `${pub}/a.txt+b:%7e/finance/tax.pdf`,
      `${pub}/a.txt@b:~/finance/tax.pdf`,
      `${pub}/a.txt+C:~/finance/tax.pdf`,
      `${pub}\\a.txt+b:~\\finance\\tax.pdf`,
    ]) {
      expect(matches(grants, chained), chained).toBe(false);
      expect(arePathsAllowedByGlobs([chained], [`${WORKSPACE}\\**`], OPTIONS), chained).toBe(false);
    }
  });

  it("still sees the home folder in a chain after a one-letter drive", () => {
    const targets = extractCompositePathChainTargets("pub/a.txt+b:~/finance/tax.pdf");
    expect(targets).toContain("~/finance/tax.pdf");
    expect(extractCompositePathChainTargets("pub/a.txt+b:%7e/finance/tax.pdf")).toContain(
      "~/finance/tax.pdf",
    );
  });

  it("never reads a drive-relative path from her folder", () => {
    const grants = grantOnWorkspace();
    for (const path of ["b:~/finance/tax.pdf", "b:secret.txt", "c:notes.txt", "C:", "c:..\\x"]) {
      expect(matches(grants, path), path).toBe(false);
      expect(canonicalizeGrantPathSync(path, OPTIONS), path).not.toMatch(/^c:\/users\/tester\/ws/);
    }
  });

  it("judges a private folder written after a drive letter private, as it is elsewhere", () => {
    const context = { ...OPTIONS, privateDirs: [`${HOME}\\vault`] };
    for (const path of ["~/vault/x.txt", "b:~/vault/x.txt", "b:%7e/vault/x.txt", "C:~\\vault"]) {
      expect(isPrivatePath(path, context), path).toBe(true);
    }
    expect(isPrivatePath("b:~/public/x.txt", context)).toBe(false);
  });

  it("still matches what is in her folder, however it is written", () => {
    const grants = grantOnWorkspace();
    for (const path of [
      `${WORKSPACE}\\public\\a.txt`,
      `${WORKSPACE}/public/a.txt`,
      "C:/USERS/TESTER/WS/public/a.txt",
      "public/a.txt",
      `${WORKSPACE}\\public\\c++\\notes.txt`,
    ]) {
      expect(matches(grants, path), path).toBe(true);
    }
  });
});
