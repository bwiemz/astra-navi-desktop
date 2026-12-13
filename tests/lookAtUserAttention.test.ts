import { afterEach, describe, expect, it, vi } from "vitest";
import type { VoiceEvent } from "../src/shared/ipc.ts";
import { UserAttention } from "../src/renderer/src/userAttention.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { standInStage } from "./helpers/stageStandIn.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);

/**
 * When he is speaking or typing to her, as her page tells the stage (`Stage.setUserAttention`):
 * voice while he is heard and the speech is for her, and for 2.5 s after her name is accepted;
 * typing while her chat box's text changed in the last second. The stage adds the 1.5 s tail
 * itself (`tests/lookAtUserStage.test.ts`). A timer runs only while one of them is on.
 */

describe("UserAttention", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function attention(): { calls: [string, boolean][]; user: UserAttention } {
    const calls: [string, boolean][] = [];
    const user = new UserAttention((source, active) => calls.push([source, active]));
    return { calls, user };
  }

  it("counts voice while he is heard and it is for her, and only then", () => {
    vi.useFakeTimers();
    const { calls, user } = attention();
    user.voiceState("hearing", false);
    user.voiceState("transcribing", false);
    expect(calls).toEqual([]);

    user.voiceState("hearing", true);
    user.voiceState("transcribing", true);
    expect(calls).toEqual([["voice", true]]);
    user.voiceState("listening", true);
    expect(calls).toEqual([
      ["voice", true],
      ["voice", false],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts voice for 2.5 s after her name is accepted, from the last time it was", () => {
    vi.useFakeTimers();
    const { calls, user } = attention();
    user.addressed();
    expect(calls).toEqual([["voice", true]]);
    vi.advanceTimersByTime(2_000);
    user.addressed();
    vi.advanceTimersByTime(2_499);
    expect(calls).toEqual([["voice", true]]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual([
      ["voice", true],
      ["voice", false],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps voice on past the 2.5 s while he is still heard speaking to her", () => {
    vi.useFakeTimers();
    const { calls, user } = attention();
    user.addressed();
    user.voiceState("hearing", true);
    vi.advanceTimersByTime(3_000);
    expect(calls).toEqual([["voice", true]]);
    user.voiceState("listening", true);
    expect(calls).toEqual([
      ["voice", true],
      ["voice", false],
    ]);
  });

  it("counts typing until a second after the text last changed, or until the box loses focus", () => {
    vi.useFakeTimers();
    const { calls, user } = attention();
    user.typed();
    vi.advanceTimersByTime(800);
    user.typed();
    vi.advanceTimersByTime(999);
    expect(calls).toEqual([["typing", true]]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual([
      ["typing", true],
      ["typing", false],
    ]);
    expect(vi.getTimerCount()).toBe(0);

    user.typed();
    user.typingEnded();
    expect(calls.at(-1)).toEqual(["typing", false]);
    expect(vi.getTimerCount()).toBe(0);
    // A box that loses focus while nothing was typed says nothing.
    user.typingEnded();
    expect(calls).toHaveLength(4);
  });
});

describe("her page tells the stage when he speaks or types to her", () => {
  const MODEL = { url: "astra-model://model/1/test-character.pmx", hash: "lookatuser123456" };
  let page: CompanionPage | null = null;

  afterEach(async () => {
    const closing = page;
    page = null;
    await closing?.close();
  });

  async function voice(companion: CompanionPage, event: VoiceEvent): Promise<void> {
    companion.push("voice:event", event);
    await companion.settle();
  }

  function attentionCalls(): unknown[][] {
    return standInStage().callsOf("setUserAttention");
  }

  it("from the voice's state and her name, and from typing in her chat box", async () => {
    const companion = await openCompanionPage({
      model: MODEL,
      seed: async ({ config }) => {
        await config.update({ noticeShown: true });
      },
    });
    page = companion;
    await companion.settle();
    expect(attentionCalls()).toEqual([]);

    // Speech that is not for her (the TV, with her name required) leaves her gaze alone.
    await voice(companion, { type: "state", state: "hearing", forHer: false });
    expect(attentionCalls()).toEqual([]);
    await voice(companion, { type: "state", state: "hearing", forHer: true });
    expect(attentionCalls()).toEqual([["voice", true]]);
    await voice(companion, { type: "state", state: "listening", forHer: true });
    expect(attentionCalls()).toEqual([
      ["voice", true],
      ["voice", false],
    ]);
    await voice(companion, { type: "addressed" });
    expect(attentionCalls().at(-1)).toEqual(["voice", true]);
    // On its own timer, 2.5 s after her name: the page does not wait for another voice event.
    await companion.until(
      () => JSON.stringify(attentionCalls().at(-1)) === JSON.stringify(["voice", false]),
      "the 2.5 s after her name to pass",
      5_000,
    );

    const box = companion.textarea("ask-input");
    box.value = "hello";
    companion.fire(box, "input");
    expect(attentionCalls().at(-1)).toEqual(["typing", true]);
    companion.fire(box, "blur");
    expect(attentionCalls().at(-1)).toEqual(["typing", false]);
  }, testLimit(30_000));
});
