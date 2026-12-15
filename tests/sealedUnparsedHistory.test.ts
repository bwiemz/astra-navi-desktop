import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { asideCopies, expectKeptAsideOnce, sealedRig } from "./helpers/sealedAside.ts";

type Rig = Awaited<ReturnType<typeof sealedRig>>;

let rig: Rig;
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  process.env["ASTRA_NAVI_NO_OS_KEYRING"] = "1";
  rig = await sealedRig();
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rig.cleanup();
});

const NAME = "history.enc";

async function put(text: string): Promise<Buffer> {
  await rig.enc.writeEncrypted(NAME, text);
  return readFileSync(join(rig.dir, NAME));
}

function live(): string {
  return rig.enc.readEncryptedSync(NAME).toString("utf8");
}

interface Built {
  brain: Brain;
  history(): ChatHistoryItem[];
  localOnly(): boolean;
  say(text: string): Promise<void>;
}

/** A Brain on the sealed folder with the smallest engine that can take a turn. */
async function build(): Promise<Built> {
  let history: ChatHistoryItem[] = [];
  let localOnly = false;
  const engine = {
    getHistory: () => [...history],
    setHistory: (items: ChatHistoryItem[]) => {
      history = items.filter((item) => item.type !== "system");
    },
    refresh: () => undefined,
    renew: () => {
      history = [];
    },
    unload: async () => undefined,
    dispose: async () => undefined,
    meter: () => null,
    countTokens: (t: string) => Math.ceil(t.length / 4),
    sideQuestion: () => Promise.resolve(null),
    hooks: () => null,
    anchor: async () => undefined,
    wordBias: () => null,
    restingNow: () => undefined,
    markSessionLocalOnly: () => {
      localOnly = true;
    },
    clearSessionLocalOnly: () => {
      localOnly = false;
    },
    isSessionLocalOnly: () => localOnly,
    inferenceLocality: () => ({
      provider: "local" as const,
      scope: "local-gguf" as const,
      host: null,
      leavesMachine: false,
      label: "Local GGUF",
    }),
    brainInfo: async () => ({ label: "stub", fileName: null, onDisk: true, loaded: true }),
    session: async () => ({
      prompt: async (text: string, opts?: { onTextChunk?: (d: string) => void }) => {
        history.push({ type: "user", text });
        const reply = "[[happy]] Hello.";
        opts?.onTextChunk?.(reply);
        history.push({ type: "model", response: [reply] });
        return reply;
      },
      decide: async () => ({ claimed: { value: 0 } }),
    }),
  } as unknown as LocalEngine;
  const config = new ConfigStore(join(rig.dir, "config.json"));
  await config.load();
  const brain = new Brain({
    config,
    memory: new MemoryStore(join(rig.dir, "memory.json")),
    environment: {
      userName: "sam_os",
      home: join(rig.dir, "home"),
      workspace: join(rig.dir, "workspace"),
      osName: "Arch Linux",
      desktop: "KDE (wayland)",
      commands: new Set<"pacman">(),
    },
    engine,
    historyFile: join(rig.dir, "history.json"),
    encryptedStore: rig.enc,
    emit: () => undefined,
  });
  return {
    brain,
    history: () => engine.getHistory(),
    localOnly: () => localOnly,
    say: async (text: string) => {
      brain.send(text);
      await brain.whenIdle();
    },
  };
}

const OLD_ITEMS = [
  { type: "user", text: "Old question" },
  { type: "model", response: ["Old answer"] },
];

function envelope(version: number, localOnly: boolean): string {
  return JSON.stringify({
    version,
    localOnly,
    lanOwnerHandoffBlocked: localOnly,
    items: OLD_ITEMS,
    turnTaints: [{ outsideText: false, visualTaint: false }],
  });
}

/** Says two things in turn and waits for each save to reach the live file. */
async function sayTwice(built: Built): Promise<void> {
  await built.say("First");
  await vi.waitFor(() => expect(live()).toContain("First"), { timeout: 10_000 });
  await built.say("Second");
  await vi.waitFor(() => expect(live()).toContain("Second"), { timeout: 10_000 });
}

describe("brain history sealed file that won't parse", () => {
  it("brain history: a file that opens but won't parse is kept aside, and she starts empty", async () => {
    const original = await put("{not json");
    const built = await build();
    await built.say("First");
    await vi.waitFor(() => expect(live()).toContain("First"), { timeout: 10_000 });
    expect(built.history().map((item) => item.type)).toEqual(["user", "model"]);
    expect(built.localOnly()).toBe(false);
    expectKeptAsideOnce(rig.dir, NAME, original);
    await built.say("Second");
    await vi.waitFor(() => expect(live()).toContain("Second"), { timeout: 10_000 });
    expectKeptAsideOnce(rig.dir, NAME, original);
    await built.brain.dispose();
  });

  it("brain history: a document of the wrong shape is kept aside, and she starts empty", async () => {
    const original = await put(JSON.stringify({ version: 2, localOnly: false, items: "nope" }));
    const built = await build();
    await sayTwice(built);
    expect(built.history()).toHaveLength(4);
    expectKeptAsideOnce(rig.dir, NAME, original);
    await built.brain.dispose();
  });

  it("brain history: a newer version is kept aside, not read as hers", async () => {
    const original = await put(envelope(3, false));
    const built = await build();
    await built.say("First");
    await vi.waitFor(() => expect(live()).toContain("First"), { timeout: 10_000 });
    expect(built.history().map((item) => item.type)).toEqual(["user", "model"]);
    expect(live()).not.toContain("Old question");
    expect(built.localOnly()).toBe(false);
    expectKeptAsideOnce(rig.dir, NAME, original);
    await built.say("Second");
    await vi.waitFor(() => expect(live()).toContain("Second"), { timeout: 10_000 });
    expectKeptAsideOnce(rig.dir, NAME, original);
    await built.brain.dispose();
  });

  it("brain history: a newer version that was locked local-only keeps its lock", async () => {
    const original = await put(envelope(3, true));
    const built = await build();
    await built.say("First");
    await vi.waitFor(() => expect(live()).toContain("First"), { timeout: 10_000 });
    expect(built.history().map((item) => item.type)).toEqual(["user", "model"]);
    expect(built.localOnly()).toBe(true);
    expectKeptAsideOnce(rig.dir, NAME, original);
    await built.brain.dispose();
  });

  it("brain history: a file that parses is never set aside", async () => {
    await put(envelope(2, false));
    const built = await build();
    await sayTwice(built);
    expect(built.history()).toHaveLength(6);
    expect(built.history()[0]).toMatchObject({ type: "user", text: "Old question" });
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    await built.brain.dispose();
  });

  it("brain history: a legacy locked list with no version still reads as locked", async () => {
    await put(JSON.stringify({ localOnly: true, items: OLD_ITEMS }));
    const built = await build();
    await built.say("First");
    await vi.waitFor(() => expect(live()).toContain("First"), { timeout: 10_000 });
    expect(built.localOnly()).toBe(true);
    expect(built.history()[0]).toMatchObject({ type: "user", text: "Old question" });
    expect(asideCopies(rig.dir, NAME)).toEqual([]);
    await built.brain.dispose();
  });
});
