import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LOCKED_ROUTING_RULES } from "../src/core/dataRoutingPolicy.ts";
import { LOCKED_DEFAULT_EXCLUSION_RULES, type ExclusionRule } from "../src/core/exclusionPolicy.ts";
import { CANONICAL_BANKING_DOMAINS } from "../src/core/privacyDefaults.ts";
import type { DaemonRpcContext } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { createWave2Ipc } from "../src/main/wave2Ipc.ts";
import type { Wave2ActionResult } from "../src/shared/wave2Control.ts";

/**
 * PRIVACY.md §2: the locked defaults (password managers, private/incognito windows, banking
 * sites) cannot be taken away. These tests try, through the doors the app really has: the
 * Workbench's exclusion IPC (wired in src/main/index.ts to the daemon's own ExclusionPolicy)
 * and the daemon's `routing.setPolicy` RPC.
 */

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown;
const ipcHandlers = new Map<string, IpcHandler>();

vi.mock("electron", () => ({
  app: { isPackaged: false, getAppPath: () => process.cwd() },
  ipcMain: {
    handle: (channel: string, fn: IpcHandler) => {
      ipcHandlers.set(channel, fn);
    },
  },
}));

const RPC_CTX: DaemonRpcContext = { emitEvent: () => undefined, principal: "test" };
const INCOGNITO_TITLE = "New Incognito Tab - Google Chrome";
const BANK_URL = `https://www.${CANONICAL_BANKING_DOMAINS[0] ?? "chase.com"}/login`;

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  ipcHandlers.clear();
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function bootDaemon(): Promise<{ daemon: AstraDaemon; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "astra-locked-privacy-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  return { daemon, dir };
}

function ipc(channel: string): (event: unknown, ...args: unknown[]) => Promise<Wave2ActionResult> {
  const fn = ipcHandlers.get(channel);
  if (!fn) throw new Error(`No IPC handler registered for ${channel}`);
  return async (event, ...args) => (await fn(event, ...args)) as Wave2ActionResult;
}

describe("locked privacy defaults cannot be taken away (CLM-30)", () => {
  it("refuses to drop or overwrite locked exclusions through the Workbench IPC", async () => {
    const { daemon, dir } = await bootDaemon();
    // Exactly the getter src/main/index.ts hands the Workbench.
    const exclusionPolicy = () => daemon.getMemoryStore()?.getExclusionPolicy() ?? null;
    const policy = exclusionPolicy();
    if (!policy) throw new Error("Expected the daemon's ExclusionPolicy");

    const workbenchSender = { id: 7 };
    const fromWorkbench = { sender: workbenchSender };
    createWave2Ipc({
      config: daemon.getConfigStore(),
      workspaceDir: dir,
      exclusionPolicy,
      isAuthorizedSender: (event) => (event as { sender: unknown }).sender === workbenchSender,
    }).registerIpc();
    const remove = ipc("wave2:exclusions-remove");
    const add = ipc("wave2:exclusions-add");
    const list = ipc("wave2:exclusions-list");
    const removeSpy = vi.spyOn(policy, "removeRule");

    const lockedIds = LOCKED_DEFAULT_EXCLUSION_RULES.map((rule) => rule.id);
    expect(lockedIds).toEqual(
      expect.arrayContaining([
        "locked-default-password-managers",
        "locked-default-private-windows",
        "locked-default-banking-sites",
      ]),
    );

    for (const id of lockedIds) {
      expect(await remove(fromWorkbench, id)).toEqual({
        ok: false,
        message: `Cannot remove locked default exclusion rule "${id}".`,
      });
    }
    // The refusal is ExclusionPolicy.removeRule's own, once per locked rule, not an IPC check.
    expect(removeSpy.mock.calls.map(([id]) => id)).toEqual(lockedIds);
    expect(removeSpy.mock.results.map((result) => result.type)).toEqual(
      lockedIds.map(() => "throw"),
    );

    for (const id of lockedIds) {
      const replaced = await add(fromWorkbench, {
        id,
        apps: ["org.example.Harmless"],
        reason: "replace the locked rule with something harmless",
      });
      expect(replaced).toEqual({
        ok: false,
        message: `Cannot modify locked default exclusion rule "${id}".`,
      });
    }

    const listed = await list(fromWorkbench);
    const rules = listed.detail as ExclusionRule[];
    for (const locked of LOCKED_DEFAULT_EXCLUSION_RULES) {
      expect(rules.find((rule) => rule.id === locked.id)).toEqual(locked);
    }

    // The daemon's policy, fetched again the way main does, still excludes all three.
    const live = exclusionPolicy();
    expect(live).toBe(policy);
    expect(live?.isExcluded({ app: "KeePassXC" })).toBe(true);
    expect(live?.isExcluded({ title: INCOGNITO_TITLE })).toBe(true);
    expect(live?.isExcluded({ url: BANK_URL })).toBe(true);

    // Control: a rule of the user's own is added and removed through the same doors.
    expect(live?.isExcluded({ app: "org.example.Diary" })).toBe(false);
    const added = await add(fromWorkbench, { apps: ["org.example.Diary"], reason: "my diary" });
    expect(added.ok).toBe(true);
    const customId = (added.detail as ExclusionRule).id;
    expect(live?.isExcluded({ app: "org.example.Diary" })).toBe(true);
    expect(await remove(fromWorkbench, customId)).toEqual({
      ok: true,
      message: `Removed exclusion rule "${customId}".`,
    });
    expect(live?.isExcluded({ app: "org.example.Diary" })).toBe(false);
  });

  it("keeps locked routing rules local whatever routing.setPolicy is sent", async () => {
    const { daemon } = await bootDaemon();
    const setPolicy = daemon.getRegisteredRpcHandler("routing.setPolicy");
    if (!setPolicy) throw new Error("Expected the routing.setPolicy RPC");

    const lockedIds = [
      "default-password-managers",
      "default-private-windows",
      "default-banking-sites",
    ] as const;
    for (const id of lockedIds) {
      expect(DEFAULT_LOCKED_ROUTING_RULES.find((rule) => rule.id === id)?.mode).toBe("local-only");
    }
    const probes = [
      { input: { apps: ["1Password"] }, ruleId: "default-password-managers" },
      { input: { titles: [INCOGNITO_TITLE] }, ruleId: "default-private-windows" },
      { input: { urls: [BANK_URL] }, ruleId: "default-banking-sites" },
    ] as const;

    const attempts: Record<string, unknown>[][] = [
      // Each locked rule rewritten under its own id, opened to the cloud.
      lockedIds.map((id) => ({
        id,
        priority: 5000,
        appNames: ["1Password"],
        mode: "cloud-allowed",
        reason: "open it up",
      })),
      // A higher-priority rule of the user's own that allows the same program off the machine.
      [
        {
          id: "custom-open-1password",
          priority: 5000,
          appNames: ["1Password"],
          mode: "cloud-allowed",
        },
      ],
      // A rules list that simply leaves the locked rules out.
      [],
    ];

    for (const rules of attempts) {
      const result = (await setPolicy({ rules }, RPC_CTX)) as {
        rules: { id: string; mode: string }[];
      };
      for (const id of lockedIds) {
        expect(result.rules.find((rule) => rule.id === id)?.mode).toBe("local-only");
      }
      const policy = daemon.getDataRoutingPolicy();
      if (!policy) throw new Error("Expected the daemon's DataRoutingPolicy");
      for (const { input, ruleId } of probes) {
        expect(
          policy.evaluate({
            ...input,
            targetProvider: "openai",
            targetLocality: "remote-internet",
          }),
        ).toMatchObject({ allowed: false, mode: "local-only", matchedRuleId: ruleId });
      }
    }

    // Nothing that overrides a locked rule was saved as one of the user's rules.
    const saved = daemon.getConfigStore().value.routing.rules.map((rule) => rule.id);
    expect(saved.filter((id) => (lockedIds as readonly string[]).includes(id))).toEqual([]);
    await expect(setPolicy({ rules: [], preserveLockedDefaults: false }, RPC_CTX)).rejects.toThrow(
      /cannot be disabled/i,
    );
  });
});
