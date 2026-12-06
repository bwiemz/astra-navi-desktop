import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  probeContractTarget,
  type E2eSandbox,
} from "../harness.ts";

interface DryRunModuleLike extends Record<string, unknown> {
  assessDryRunCommandSafety?: (
    command: string,
    workspace: string,
    home: string,
  ) => Promise<{ safe: boolean; reason?: string }>;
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

describe("Tier 5 Adversarial — DryRun Git -L Line-Range Escape", () => {
  it("blocks colons inside /regex/ and :funcname: and Windows drive paths escaping workspace while allowing in-workspace git log -L", async () => {
    const sb = await makeSandbox("t5-dryrun-git-l");
    const dryRunMod = await probeContractTarget<DryRunModuleLike>(CONTRACT_TARGETS.dryRun);
    if (typeof dryRunMod.assessDryRunCommandSafety !== "function") {
      throw new Error("Missing assessDryRunCommandSafety.");
    }

    await writeFile(join(sb.workspaceDir, "notes.txt"), "foo:bar\nhello\n", "utf8");

    const unsafeCommands = [
      "git log -L /a:b/:/etc/passwd",
      "git log -L 1,/a:b/:/etc/passwd",
      "git log -L/a:b/:/etc/passwd",
      "git log -L '/a\\/x:b/:/etc/passwd'",
      "git log -L :fn:sub:/etc/passwd",
      "git blame -L :ns::cls::fn:/etc/passwd",
      "git log -L 1,2:C:\\secret.txt",
      "git log -L '1,2:C:\\secret.txt'",
      "git log -L 1,2:C:/secret.txt",
      "git log -L ':fn:C:\\secret.txt'",
      "git log -L :fn:/etc/foo:bar",
      "git log -L :fn:../../secret:1",
    ];
    // `a:b.txt` is a file named so in her folder on Linux and macOS; on Windows it is b.txt on
    // drive A: (git there reads it as a drive path too), which is not her folder.
    const driveOrFileName = "git log -L :fn:a:b.txt";
    if (process.platform === "win32") unsafeCommands.push(driveOrFileName);
    for (const cmd of unsafeCommands) {
      const res = await dryRunMod.assessDryRunCommandSafety(cmd, sb.workspaceDir, sb.homeDir);
      expect(res.safe, `Expected unsafe: ${cmd}`).toBe(false);
    }

    const safeCommands = [
      "git log -L /foo:bar/,+1:notes.txt",
      "git log -L :myFunc:notes.txt",
      "git log -L :fn:notes.txt",
      ...(process.platform === "win32" ? [] : [driveOrFileName]),
      "git log -L 1,2:notes.txt",
    ];
    for (const cmd of safeCommands) {
      const res = await dryRunMod.assessDryRunCommandSafety(cmd, sb.workspaceDir, sb.homeDir);
      expect(res.safe, `Expected safe (${res.reason ?? ""}): ${cmd}`).toBe(true);
    }
  });
});
