import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  probeContractTarget,
  type E2eSandbox,
} from "../harness.ts";

interface CrossDeviceDispatcherLike {
  dispatchCommand(req: {
    command: string;
    params?: Record<string, unknown>;
    deviceId?: string;
  }): Promise<{ ok: boolean; status: string; result?: unknown }>;
}

interface CrossDeviceModuleLike extends Record<string, unknown> {
  CrossDeviceDispatcher?: new (deps?: Record<string, unknown>) => CrossDeviceDispatcherLike;
  CrossDevicePolicyError?: new (message: string) => Error;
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

describe("Tier 5 Adversarial — CrossDeviceDispatcher Nested/Array Path Enforcement", () => {
  it("blocks private paths inside nested objects, arrays, path-like keys, and file:// URIs with CrossDevicePolicyError", async () => {
    const sb = await makeSandbox("t5-cross-dev-paths");
    const cdMod = await probeContractTarget<CrossDeviceModuleLike>(CONTRACT_TARGETS.crossDevice);
    if (
      typeof cdMod.CrossDeviceDispatcher !== "function" ||
      typeof cdMod.CrossDevicePolicyError !== "function"
    ) {
      throw new Error("Missing CrossDeviceDispatcher or CrossDevicePolicyError.");
    }

    const sshDir = join(sb.homeDir, ".ssh");
    const finDir = join(sb.homeDir, "finance");
    await mkdir(sshDir, { recursive: true });
    await mkdir(finDir, { recursive: true });
    await writeFile(join(sshDir, "id_rsa"), "PRIVATE", "utf8");
    await writeFile(join(finDir, "tax.pdf"), "TAX", "utf8");
    await writeFile(join(sb.workspaceDir, "render.mp4"), "ok", "utf8");

    const dispatcher = new cdMod.CrossDeviceDispatcher({
      policyContext: { workspace: sb.workspaceDir, home: sb.homeDir },
      // Handlers, so what the gates let through runs (a command with none is refused).
      commandHandlers: { status: () => ({ state: "idle" }) },
    });

    const blockedPayloads: Array<Record<string, unknown>> = [
      { nested: { path: "~/.ssh/id_rsa" } },
      { paths: ["~/.ssh/id_rsa"] },
      { deep: [{ outPath: "/etc/shadow" }] },
      { wrapper: { target: join(sb.homeDir, ".ssh", "id_rsa") } },
      { wrapper: { uri: `file://${join(sb.homeDir, ".ssh", "id_rsa")}` } },
      { meta: { note: "~/.ssh/id_rsa" } },
      { nested: { dir: `${sb.homeDir}/.gnupg` } },
      { path: "C:\\Users\\alice\\.ssh\\id_rsa" },
      { path: "file:///C:%5CUsers%5Calice%5C.ssh%5Cid_rsa" },
      { path: "~\\.ssh\\id_rsa" },
      { note: `file:${join(finDir, "tax.pdf")}` },
      { note: "%2fetc%2fshadow" },
      { "%2fetc%2fshadow": "x" },
      { note: `Check ${join(finDir, "tax.pdf")}` },
      { note: "Check /etc/shadow" },
      { note: "https://example.com/docs /etc/shadow" },
      { note: `https://example.com/docs ${finDir}/tax.pdf` },
      { note: "https://example.com/docs ~/finance/tax.pdf" },
      { note: "https://example.com/redirect?next=/etc/shadow" },
      { note: "https://example.com/redirect?next=~/finance/tax.pdf" },
      { "https://example.com/docs /etc/shadow": "ok" },
      { note: `b:${finDir}/tax.pdf` },
      { note: `C:${finDir}/tax.pdf` },
      { note: `${join(sb.workspaceDir, "public", "a.txt")}!${finDir}/tax.pdf` },
      { note: `Check ${join(sb.homeDir, "id_rsa@host", "bar")}` },
    ];

    for (const params of blockedPayloads) {
      await expect(
        dispatcher.dispatchCommand({ command: "status", params }),
        `Expected CrossDevicePolicyError for ${JSON.stringify(params)}`,
      ).rejects.toThrow(cdMod.CrossDevicePolicyError);
    }

    // Positive controls: safe workspace path, Yes / No prose, and https:// URL succeed
    for (const safeParams of [
      { nested: { path: "render.mp4", paths: ["sub/out.mp4"] } },
      { note: "Yes / No" },
      { url: "https://example.com/docs?q=1#top" },
      { note: "https://example.com/docs?q=1#top is great" },
      { note: `Check ${join(sb.workspaceDir, "public", "c++", "notes.txt")}` },
      { note: `Check ${join(sb.workspaceDir, "public", "@org", "notes.txt")}` },
      { note: "C:/Users/alice/public/notes.txt: summary" },
    ]) {
      const safeReceipt = await dispatcher.dispatchCommand({
        command: "status",
        params: safeParams,
      });
      expect(safeReceipt.ok, `safeParams=${JSON.stringify(safeParams)}`).toBe(true);
    }
  });
});
