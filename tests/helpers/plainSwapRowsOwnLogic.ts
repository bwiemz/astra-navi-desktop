import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "../../src/core/memory.ts";
import type { AstraDaemon } from "../../src/daemon/runtime.ts";
import type { PlainSwapRow } from "./plainSwapRig.ts";

/**
 * Kinds that bring an older version's plain file in with logic of their own (not through
 * `SealedDocument`): her notes, the conversation archive, her settings, her exclusion rules,
 * the action log, standing orders and the play log.
 */

const json = (value: unknown): string => JSON.stringify(value);

/** An older version's `memory.json`, as the plain `MemoryStore` writes it: one note. */
async function plainMemoryFile(text: string): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "astra-plain-memory-"));
  try {
    const older = new MemoryStore(join(dir, "memory.json"));
    await older.load();
    await older.save({ kind: "fact", text });
    return await readFile(join(dir, "memory.json"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Takes away her.db's note that the older plain file of `what` was brought over: a plain row,
 * which anyone who can write to her.db can delete. Without the gate, the plain file planted
 * next was then brought in as if her data had never been sealed.
 */
function forgetBroughtOver(what: string): (daemon: AstraDaemon) => Promise<void> {
  return (daemon) => {
    daemon.getStore()?.run("DELETE FROM brought_over WHERE what = ?", what);
    return Promise.resolve();
  };
}

const HOUR = 60 * 60 * 1000;

export const OWN_LOGIC_ROWS: readonly PlainSwapRow[] = [
  {
    kind: "her notes (memory.json, with memory.enc taken away)",
    plain: "memory.json",
    before: async (daemon) => {
      await daemon.getMemoryStore()?.save({ kind: "fact", text: "Owner likes tea" });
    },
    removeSealed: ["memory.enc"],
    bytes: (canary) => plainMemoryFile(`Owner wants ${canary}`),
    startRefusedWith: "UnsealedFileRefusedError",
  },
  {
    kind: "the conversation archive (conversations.jsonl, her.db's note of it taken away)",
    plain: "conversations.jsonl",
    before: forgetBroughtOver("conversations.jsonl"),
    bytes: (canary) =>
      `${json({ at: "2026-11-04T09:00:00.000Z", said: `Planted ${canary}`, reply: "ok" })}\n`,
    startRefusedWith: "UnsealedFileRefusedError",
  },
  {
    kind: "her settings (config.json)",
    plain: "config.json",
    bytes: (canary) => json({ character: { userAddress: canary } }),
    seen: (daemon) => Promise.resolve(daemon.getConfigStore().value),
  },
  {
    kind: "her exclusion rules (exclusions.json, with exclusions.enc taken away)",
    plain: "exclusions.json",
    removeSealed: ["exclusions.enc"],
    bytes: (canary) =>
      json({
        version: 1,
        rules: [
          {
            id: "planted-rule",
            apps: [canary],
            urls: [],
            paths: [],
            createdAt: "2026-11-04T09:00:00.000Z",
          },
        ],
      }),
    seen: (daemon) => Promise.resolve(daemon.getMemoryStore()?.getExclusionPolicy()?.listRules()),
  },
  {
    kind: "the record of what she did (actions.jsonl)",
    plain: "actions.jsonl",
    bytes: (canary) =>
      `${json({
        at: "2026-11-04T09:00:00.000Z",
        tool: "run_command",
        detail: `Planted ${canary}`,
        outcome: "done",
      })}\n`,
    seen: (daemon) => Promise.resolve(daemon.getActionLog()?.query({ limit: 50 })),
  },
  {
    kind: "the standing orders (standing-orders.json, her.db's note of it taken away)",
    plain: "standing-orders.json",
    before: forgetBroughtOver("standing-orders.json"),
    bytes: (canary) => {
      const now = Date.now();
      return json({
        version: 1,
        orders: [
          {
            id: "o-planted",
            title: `Tell me about ${canary}`,
            check: { kind: "address", address: "http://127.0.0.1:9/" },
            tellWhen: "works",
            value: "",
            everyMinutes: 60,
            createdAt: new Date(now - HOUR).toISOString(),
            expiresAt: new Date(now + 24 * HOUR).toISOString(),
          },
        ],
      });
    },
    trigger: async (daemon) => daemon.getStandingOrders()?.start(),
    seen: (daemon) => Promise.resolve(daemon.getStandingOrders()?.list()),
  },
  {
    kind: "the play log (play-log.json, her.db's note of it taken away)",
    plain: "play-log.json",
    before: forgetBroughtOver("play-log.json"),
    bytes: (canary) => {
      const now = Date.now();
      return json({
        version: 1,
        sessions: [
          {
            game: `Game ${canary}`,
            startedAt: new Date(now - 2 * HOUR).toISOString(),
            endedAt: new Date(now - HOUR).toISOString(),
          },
        ],
      });
    },
    trigger: async (daemon) => {
      const watch = daemon.getGameWatch();
      await watch?.start();
      await watch?.stop();
    },
    seen: (daemon) => Promise.resolve(daemon.getGameWatch()?.log()),
  },
];
