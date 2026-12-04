import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatHistoryItem } from "node-llama-cpp";
import type { ChatSessionLike } from "../src/core/openaiBackend.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { ScriptedLocalSession, useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";

/**
 * A dry run leaves her conversation as it was. The conversation saved at the last launch is
 * read in on the first turn; a dry run that is that first turn must put back the conversation
 * as read in, not the empty one there was before it was read.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
});

const EARLIER = "My locker is the blue one in the third row.";

async function boot(dataDir: string): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: dataDir,
    startIpcServer: false,
    skipBackgroundTimers: true,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  useScriptedLocalModel(daemon, () => []);
  // One stand-in plays the loaded local model, and the engine reads the conversation back
  // from it and writes it to it, as it does with llama.cpp's session.
  const local = new ScriptedLocalSession("", () => [], []);
  const engine = daemon.getEngine() as unknown as {
    nativeLocalSession: (systemPrompt: string) => Promise<ChatSessionLike>;
    getHistory: () => ChatHistoryItem[];
    setHistory: (items: ChatHistoryItem[]) => void;
  };
  const setHistory = engine.setHistory.bind(engine);
  engine.nativeLocalSession = () => Promise.resolve(local);
  engine.getHistory = () => local.getChatHistory().filter((item) => item.type !== "system");
  engine.setHistory = (items) => {
    local.setChatHistory(items.filter((item) => item.type !== "system"));
    setHistory(items);
  };
  return daemon;
}

function holds(daemon: AstraDaemon, words: string): boolean {
  return JSON.stringify(daemon.getEngine()?.getHistory() ?? []).includes(words);
}

describe("a dry run as the first turn after a launch", () => {
  it("keeps the conversation saved at the last launch, in mind and on disk", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "astra-dry-run-restart-"));
    cleanups.push(() => rm(dataDir, { recursive: true, force: true }));

    const first = await boot(dataDir);
    await first.sendChat({ taskId: "default", text: EARLIER });
    expect(holds(first, EARLIER)).toBe(true);
    await first.stop();

    const second = await boot(dataDir);
    await second.sendChat({ taskId: "default", text: "Tidy my desktop.", dryRun: true });
    expect(holds(second, EARLIER)).toBe(true);
    expect(holds(second, "Tidy my desktop.")).toBe(false);
    await second.sendChat({ taskId: "default", text: "Which row was it?" });
    expect(holds(second, EARLIER)).toBe(true);
    await second.stop();

    const third = await boot(dataDir);
    await third.sendChat({ taskId: "default", text: "And the colour?" });
    expect(holds(third, EARLIER)).toBe(true);
  }, 60_000);
});
