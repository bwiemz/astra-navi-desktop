import { afterEach, describe, expect, it, vi } from "vitest";
import type { System2ToolExecutor } from "../src/core/talkerReasoner.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";

/**
 * The opt-in spoken auto-answer (`voice.talkerReasoner`) on her real page
 * (`tests/helpers/rendererHarness.ts`): the page's microphone and capture code, the real voice
 * controller and `Listener`, and a real `AstraDaemon` brain. The speech models are stand-ins
 * that return a set transcript (the real weights are not in the repository).
 *
 * A question she answers herself, here, gets no reply from the brain. The page must not keep
 * it waiting for one, or the next reply in the log is captioned with it.
 */

const models = vi.hoisted(() => ({ transcripts: [] as string[] }));

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());
vi.mock("../src/renderer/src/stage.ts", async () =>
  (await import("./helpers/stageStandIn.ts")).stageStandIn(),
);
vi.mock("@huggingface/transformers", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  interface VadInputs {
    input: { data: Float32Array };
    state: unknown;
  }
  return {
    ...actual,
    AutoModel: {
      from_pretrained: async () => async (inputs: VadInputs) => {
        const frame = inputs.input.data;
        let sum = 0;
        for (const sample of frame) sum += sample * sample;
        const speech = Math.sqrt(sum / Math.max(1, frame.length)) > 0.01;
        return { output: { data: [speech ? 0.95 : 0.02] }, stateN: inputs.state };
      },
    },
    pipeline: async () => async () => ({ text: models.transcripts.shift() ?? "" }),
  };
});

let page: CompanionPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  models.transcripts.length = 0;
  await closing?.close();
});

/** About 0.6 s of a loud tone, then a second and a half of silence: one utterance. */
function oneUtterance(): Float32Array {
  const samples = new Float32Array(512 * 20 + 512 * 48);
  for (let i = 0; i < 512 * 20; i += 1) {
    samples[i] = 0.1 * Math.sin((2 * Math.PI * 220 * i) / 16_000);
  }
  return samples;
}

const SPOKEN = "What is 37 times 23?";
const TYPED = "tell me a joke";

/** Her page with the auto-answer on and listening; `givenToHer` is what her brain was given. */
async function listeningPage(
  executor?: System2ToolExecutor,
): Promise<{ companion: CompanionPage; givenToHer: string[] }> {
  const givenToHer: string[] = [];
  const companion = await openCompanionPage({
    seed: async ({ config }) => {
      await config.update({
        language: "en",
        voice: { ...config.value.voice, speak: "never" },
        // The user's yes for the two speech models (stand-ins here).
        helperModels: { ...config.value.helperModels, vad: true, moonshine: true },
      });
    },
    voice: {
      talkerReasonerConfig: () => ({ enabled: true, totalVramGb: 32 }),
      ...(executor ? { talkerReasonerExecutor: executor } : {}),
    },
    beforeLoad: ({ daemon }) => {
      useScriptedLocalModel(daemon, (text) => {
        givenToHer.push(text);
        return [];
      });
    },
  });
  page = companion;
  companion.click("mic");
  await companion.until(
    () => companion.byId("mic").dataset["state"] === "listening",
    "the listener to start",
  );
  return { companion, givenToHer };
}

/** The captions of the exchanges in her log, oldest first. */
function captions(companion: CompanionPage): string[] {
  return companion.queryAll(".log-said").map((said) => said.textContent ?? "");
}

/** Types a message, and waits until her reply to it is in the log. */
async function typeAndWait(companion: CompanionPage, givenToHer: string[]): Promise<void> {
  const logged = captions(companion).length;
  const before = givenToHer.length;
  companion.click("stage");
  companion.fill("ask-input", TYPED);
  companion.press("ask-input", "Enter");
  await companion.until(() => givenToHer.length > before, "the typed message to reach her");
  await companion.daemon.getBrain()?.whenIdle();
  await companion.until(() => captions(companion).length > logged, "her reply to be logged");
}

describe("her window: a spoken question she answers herself", () => {
  it("is shown, and the next reply in the log is captioned with what was typed, not with it", async () => {
    const { companion, givenToHer } = await listeningPage();

    models.transcripts.push(SPOKEN);
    companion.microphone.hear(oneUtterance());
    await companion.until(
      () => companion.voice.talkerReasonerStatus().lastDelegation?.outcome.result === 851,
      "her own answer to the question",
    );
    await companion.until(() => companion.text("heard") === SPOKEN, "his words to be shown");
    await companion.settle();
    // Answered here: her brain was never given it, and nothing was logged for it.
    expect(givenToHer.some((given) => given.includes(SPOKEN))).toBe(false);
    expect(captions(companion)).toEqual([]);

    await typeAndWait(companion, givenToHer);
    expect(captions(companion)).toEqual([TYPED]);
    expect(companion.refusedRequests).toEqual([]);
  }, 60_000);

  it("goes to her brain when her own answer fails, and is captioned once, on that reply", async () => {
    let tried = 0;
    const failing: System2ToolExecutor = () => {
      tried += 1;
      return { ok: false, result: "the calculator broke" };
    };
    const { companion, givenToHer } = await listeningPage(failing);

    models.transcripts.push(SPOKEN);
    companion.microphone.hear(oneUtterance());
    await companion.until(
      () => givenToHer.some((given) => given.includes(SPOKEN)),
      "the question to reach her brain",
    );
    await companion.daemon.getBrain()?.whenIdle();
    await companion.until(() => captions(companion).length > 0, "her reply to be logged");
    // She did try to answer it herself first.
    expect(tried).toBe(1);
    expect(companion.voice.talkerReasonerStatus().lastDelegation).toBeFalsy();
    expect(captions(companion)).toEqual([SPOKEN]);

    // His words were put up once: the typed message's reply is not captioned with them.
    await typeAndWait(companion, givenToHer);
    expect(captions(companion)).toEqual([SPOKEN, TYPED]);
    expect(companion.refusedRequests).toEqual([]);
  }, 60_000);
});
