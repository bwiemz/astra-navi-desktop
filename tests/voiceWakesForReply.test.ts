/**
 * After a quiet while her voice is out of memory. It is loaded again as soon as a reply is coming
 * that she will speak, so the first sentence does not wait for it; and only then.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigStore, type Config } from "../src/core/config.ts";
import { OnnxVoice } from "../src/core/voice/onnxVoice.ts";
import { createVoiceController, type VoiceController } from "../src/main/voiceControl.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { standInVoice, type StandInVoice } from "./helpers/standInVoice.ts";

vi.mock("electron", () => ({
  app: { getAppPath: () => process.cwd() },
}));

const WAIT = { timeout: 4_000 };
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

interface Given {
  speak?: Config["voice"]["speak"];
  language?: Config["language"];
  game?: boolean;
  loadFails?: boolean;
  /** The voice is loaded only when this has happened. */
  loadsAfter?: Promise<void>;
}

async function quietVoice(given: Given = {}): Promise<{ v: VoiceController; stand: StandInVoice }> {
  const dir = await mkdtemp(join(tmpdir(), "astra-voice-wakes-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const config = new ConfigStore(join(dir, "config.json"));
  await config.load();
  cleanups.push(() => config.whenSaved());
  await config.update({
    language: given.language ?? "en",
    voice: {
      ...config.value.voice,
      needsName: false,
      alwaysListening: false,
      speak: given.speak ?? "when-spoken-to",
    },
  });
  const stand = standInVoice();
  const loadEngine: typeof stand.loadEngine = async (cacheDir) => {
    if (given.loadFails) {
      stand.loads += 1;
      throw new Error("the voice model is broken");
    }
    const engine = await stand.loadEngine(cacheDir);
    await given.loadsAfter;
    return engine;
  };
  const v = createVoiceController({
    config,
    mainWindow: () => null,
    brain: () =>
      ({ send: () => undefined, interrupt: () => undefined }) as unknown as ReturnType<
        Parameters<typeof createVoiceController>[0]["brain"]
      >,
    sendToWindow: () => undefined,
    interruptBrain: () => undefined,
    rebuildTrayMenu: () => undefined,
    isGameModeActive: () => given.game === true,
    createBackendOverride: () =>
      new OnnxVoice({ cacheDir: dir, voice: "af_heart", speed: 1, loadEngine, shareSession: false }),
  });
  cleanups.push(() => v.dispose());
  await v.createVoice();
  return { v, stand };
}

function coming(event: Partial<Extract<BrainEvent, { type: "status" }>> = {}): BrainEvent {
  return {
    type: "status",
    state: "thinking",
    spoken: true,
    initiated: false,
    reply: "r1",
    ...event,
  };
}

const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 100));

describe("her voice wakes when a reply is coming that she will speak", () => {
  it("loads and tries itself out before there is a word to say, once", async () => {
    const { v, stand } = await quietVoice();
    expect(stand.loads).toBe(0);
    v.onBrainEvent(coming());
    await vi.waitFor(() => expect(stand.said.map((clause) => clause.text)).toEqual(["Hi."]), WAIT);
    v.onBrainEvent({ type: "text", delta: "The kettle is on. " });
    await vi.waitFor(() => expect(stand.said.at(-1)?.text).toBe("The kettle is on."), WAIT);
    v.onBrainEvent(coming({ reply: "r2" }));
    await settled();
    expect(stand.loads).toBe(1);
    expect(stand.said.map((clause) => clause.text)).toEqual(["Hi.", "The kettle is on."]);
  });

  it("does not let a sentence that is already there wait for an unheard one", async () => {
    let loaded: () => void = () => undefined;
    const loadsAfter = new Promise<void>((resolve) => {
      loaded = resolve;
    });
    const { v, stand } = await quietVoice({ loadsAfter });
    v.onBrainEvent(coming());
    v.onBrainEvent({ type: "text", delta: "The kettle is on. " });
    await settled();
    loaded();
    await vi.waitFor(() => expect(stand.said.at(-1)?.text).toBe("The kettle is on."), WAIT);
    // That sentence was the trial: the next reply needs none.
    v.onBrainEvent(coming({ reply: "r2" }));
    await settled();
    expect(stand.loads).toBe(1);
    expect(stand.said.map((clause) => clause.text)).toEqual(["The kettle is on."]);
  });

  it("wakes for a typed message only when she speaks every reply", async () => {
    const always = await quietVoice({ speak: "always" });
    always.v.onBrainEvent(coming({ spoken: false }));
    await vi.waitFor(() => expect(always.stand.loads).toBe(1), WAIT);
    const spokenTo = await quietVoice({ speak: "when-spoken-to" });
    spokenTo.v.onBrainEvent(coming({ spoken: false }));
    await settled();
    expect(spokenTo.stand.loads).toBe(0);
  });

  it.each([
    { name: "she never speaks", given: { speak: "never" as const } },
    { name: "a game is running", given: { game: true } },
    { name: "the light voice cannot speak the language", given: { language: "ja" as const } },
  ])("stays asleep when $name", async ({ given }) => {
    const { v, stand } = await quietVoice(given);
    v.onBrainEvent(coming());
    await settled();
    expect(stand.loads).toBe(0);
  });

  it("stays asleep while she is muted", async () => {
    const { v, stand } = await quietVoice();
    v.setMuted({ voice: true });
    v.onBrainEvent(coming());
    await settled();
    expect(stand.loads).toBe(0);
  });

  it("a voice that does not load breaks nothing before a word is said", async () => {
    const { v, stand } = await quietVoice({ loadFails: true });
    v.onBrainEvent(coming());
    await vi.waitFor(() => expect(stand.loads).toBe(1), WAIT);
    await settled();
    v.onBrainEvent({ type: "text", delta: "The kettle is on. " });
    await vi.waitFor(() => expect(stand.loads).toBeGreaterThan(1), WAIT);
  });
});
