import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PluginManifestSchema, runPluginBundledEvals } from "../src/core/pluginSdk.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function bundledManifest(id: string) {
  const raw = await readFile(join(process.cwd(), "plugins", id, "manifest.json"), "utf8");
  return PluginManifestSchema.parse(JSON.parse(raw));
}

describe("bundled plugin evals do not depend on where the app or checkout lives", () => {
  it("passes creative-pipeline evals when the caller's workspace sits under a .claude folder", async () => {
    // A git worktree under `<repo>/.claude/worktrees/<name>` is how sessions on this machine
    // work; `.claude` is a sensitive path, so resolving the eval fixture `renders/shot01`
    // against the real checkout turned the expected "allow" into "ask".
    const base = await mkdtemp(join(tmpdir(), "astra-eval-hermetic-"));
    tempDirs.push(base);
    const workspace = join(base, ".claude", "worktrees", "agent-x");
    await mkdir(workspace, { recursive: true });

    const manifest = await bundledManifest("creative-pipeline");
    const res = await runPluginBundledEvals(manifest, { workspace, home: base });
    expect(res.failures).toEqual([]);
    expect(res.passed).toBe(res.total);
  });

  it("does not let live conversation state (outside text already read) fail a plugin's evals", async () => {
    const base = await mkdtemp(join(tmpdir(), "astra-eval-hermetic-"));
    tempDirs.push(base);
    for (const id of ["creative-pipeline", "obs-cohost", "home-assistant-mqtt"]) {
      const manifest = await bundledManifest(id);
      const res = await runPluginBundledEvals(manifest, {
        workspace: base,
        home: base,
        readOutsideText: true,
      });
      expect(res.failures, id).toEqual([]);
    }
  });
});
