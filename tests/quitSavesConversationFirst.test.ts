import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EncryptedStore } from "../src/core/encryptedStore.ts";
import type { ChatSessionLike, ChatSessionPromptOptions } from "../src/core/openaiBackend.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * Quitting keeps her last replies. A quit gives her closing 5 s and then the app exits, whatever
 * is still running. Her conversation used to be saved last in that closing, after the parts of her
 * that can be slow to close (an MCP server that will not exit, a mission winding down): when
 * those took the 5 s, the reply being written when he quit, and his message that started it, were
 * never saved. Here a part of her that does not finish closing stands for that, and the saved
 * conversation is read while she is still closing it, as it would be found at the next launch.
 */

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** How long her closing may take to reach the slow part (the steps before it write files). */
const REACHES_THE_SLOW_PART_MS = 20_000;

/** The conversation saved for the next launch, as text, or "" when none is saved. */
async function savedConversation(enc: EncryptedStore): Promise<string> {
  try {
    return (await enc.readEncrypted("conversation.enc")).toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  }
}

/**
 * The local model: it answers at once, except a message about the green mug, whose reply it is
 * still writing when she is stopped. Stopped, it keeps what it had written, as llama.cpp does.
 */
class ReplyStillBeingWritten implements ChatSessionLike {
  private history: ChatHistoryItem[];
  readonly writing: Promise<void>;
  private began: () => void = () => undefined;
  constructor(systemPrompt: string) {
    this.history = [{ type: "system", text: systemPrompt }];
    this.writing = new Promise<void>((resolve) => {
      this.began = resolve;
    });
  }
  getChatHistory(): ChatHistoryItem[] {
    return [...this.history];
  }
  setChatHistory(items: ChatHistoryItem[]): void {
    this.history = [...items];
  }
  async prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
    if (!/green mug/i.test(text)) {
      const reply = "[[neutral]] Noted, the blue mug.";
      options?.onTextChunk?.(reply);
      this.history.push({ type: "user", text }, { type: "model", response: [reply] });
      return reply;
    }
    const signal = options?.signal;
    if (!signal) throw new Error("Expected the turn to pass a signal that stops it.");
    const partial = "[[neutral]] The green mug is on the";
    options?.onTextChunk?.(partial);
    this.began();
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    });
    this.history.push({ type: "user", text }, { type: "model", response: [partial] });
    return partial;
  }
  decide(): Promise<{ claimed: { value: number } }> {
    return Promise.resolve({ claimed: { value: 0 } });
  }
  dispose(): void {
    // nothing held
  }
}

/**
 * Puts `ReplyStillBeingWritten` in place of her local model. The engine reads the conversation
 * back from it and writes it to it, as it does with llama.cpp's session.
 */
function useReplyStillBeingWritten(daemon: AstraDaemon): {
  session: () => ReplyStillBeingWritten | null;
} {
  const { engine } = useScriptedLocalModel(daemon, () => []);
  let session: ReplyStillBeingWritten | null = null;
  engine.nativeLocalSession = (systemPrompt) => {
    session ??= new ReplyStillBeingWritten(systemPrompt);
    return Promise.resolve(session);
  };
  const conversation = engine as unknown as {
    getHistory: () => ChatHistoryItem[];
    setHistory: (items: ChatHistoryItem[]) => void;
  };
  const setHistory = conversation.setHistory.bind(engine);
  conversation.getHistory = () =>
    session?.getChatHistory().filter((item) => item.type !== "system") ?? [];
  conversation.setHistory = (items) => {
    session?.setChatHistory(items.filter((item) => item.type !== "system"));
    setHistory(items);
  };
  return { session: () => session };
}

describe("quitting", { timeout: testLimit(30_000) }, () => {
  it("saves the reply being written, and his message, before the slow parts of her close", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-quit-saves-"));
    dirs.push(dir);
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "quit-saves-local-only",
    });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let closingTheSlowPart = false;
    // A part of her that does not finish closing in the time a quit gives her.
    daemon.registerSubsystem("slow-to-close", {
      start: () => undefined,
      stop: async () => {
        closingTheSlowPart = true;
        await held;
      },
    });
    await daemon.start();
    const model = useReplyStillBeingWritten(daemon);
    const enc = daemon.getEncryptedStore();
    if (!enc) throw new Error("Expected her encrypted store.");

    await daemon.sendChat({ taskId: "default", text: "Remember the blue mug." });
    // Control: a finished reply is saved as it ends.
    await vi.waitFor(async () =>
      expect(await savedConversation(enc)).toContain("Remember the blue mug."),
    );

    const asking = daemon.sendChat({ taskId: "default", text: "Where is the green mug?" });
    await vi.waitFor(() => expect(model.session()).not.toBeNull());
    await model.session()?.writing;

    const stopped = daemon.stop();
    try {
      await vi.waitFor(() => expect(closingTheSlowPart).toBe(true), {
        timeout: REACHES_THE_SLOW_PART_MS,
      });
      // The quit would give up here and exit. What the next launch finds holds his question and
      // what she had written of the reply.
      const saved = await savedConversation(enc);
      expect(saved).toContain("Where is the green mug?");
      expect(saved).toContain("The green mug is on the");
    } finally {
      release();
      await stopped;
      await asking.catch(() => undefined);
    }
  });

  it("still closes the rest of her when her conversation cannot be saved in time, and says so", async () => {
    const dir = await mkdtemp(join(tmpdir(), "astra-quit-save-stuck-"));
    dirs.push(dir);
    // Its own wait is shortened here (3 s otherwise), so the test does not sit through it.
    const daemon = new AstraDaemon({
      dataDirOverride: dir,
      startIpcServer: false,
      skipBackgroundTimers: true,
      encryptionPassphrase: "quit-save-stuck-local-only",
      conversationSaveWaitMs: 50,
    });
    let closingTheRest = false;
    daemon.registerSubsystem("closes-after-the-conversation", {
      start: () => undefined,
      stop: () => {
        closingTheRest = true;
      },
    });
    await daemon.start();
    useReplyStillBeingWritten(daemon);
    const enc = daemon.getEncryptedStore();
    if (!enc) throw new Error("Expected her encrypted store.");
    // A disk that does not finish writing the conversation until the test lets it.
    let letItWrite: () => void = () => undefined;
    const writes = new Promise<void>((resolve) => {
      letItWrite = resolve;
    });
    const write = enc.writeEncrypted.bind(enc);
    vi.spyOn(enc, "writeEncrypted").mockImplementation(async (name, plaintext) => {
      if (name === "conversation.enc") await writes;
      await write(name, plaintext);
    });
    const warned: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warned.push(args.map(String).join(" "));
    });

    await daemon.sendChat({ taskId: "default", text: "Remember the blue mug." });
    const stopped = daemon.stop();
    try {
      await vi.waitFor(() => expect(closingTheRest).toBe(true), {
        timeout: REACHES_THE_SLOW_PART_MS,
      });
      expect(warned.some((line) => line.includes("Her conversation was still being saved"))).toBe(
        true,
      );
    } finally {
      letItWrite();
      await stopped;
      vi.restoreAllMocks();
    }
    // Control: the save was only late. Once the disk wrote it, the conversation is there.
    expect(await savedConversation(enc)).toContain("Remember the blue mug.");
  });
});
