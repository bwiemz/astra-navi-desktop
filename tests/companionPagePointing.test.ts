import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  SpatialCoordinates,
  SpatialElementInfo,
  SpatialWindowInfo,
} from "../src/core/spatialBinding.ts";
import { openCompanionPage, type CompanionPage } from "./helpers/rendererHarness.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";
import { standInStage } from "./helpers/stageStandIn.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * Where she is and what is pointed at, on her real page (`tests/helpers/rendererHarness.ts`).
 *
 * Point-and-Talk: the page's microphone button and capture code, the real voice controller
 * and `Listener`, the real `SpatialContextBinder` and a real `AstraDaemon` brain. Three things
 * are stand-ins: the microphone (a test says what it hears), the two speech models (a voice
 * detector that hears any loud frame and a recogniser that returns a set transcript; the
 * real weights are not in the repository) and what the desktop reports under the pointer
 * (the test sets it; this computer's own pointer and windows are never read).
 *
 * Framing: the wheel and a drag on her picture, and the pointer her eyes follow, on the real
 * page with the stage stand-in (`tests/helpers/stageStandIn.ts`), saved by the real handler.
 */

const models = vi.hoisted(() => ({ transcripts: [] as string[], recognised: 0, loaded: 0 }));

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
      from_pretrained: async () => {
        models.loaded += 1;
        return async (inputs: VadInputs) => {
          const frame = inputs.input.data;
          let sum = 0;
          for (const sample of frame) sum += sample * sample;
          const speech = Math.sqrt(sum / Math.max(1, frame.length)) > 0.01;
          return { output: { data: [speech ? 0.95 : 0.02] }, stateN: inputs.state };
        };
      },
    },
    pipeline: async () => {
      models.loaded += 1;
      return async () => {
        models.recognised += 1;
        return { text: models.transcripts.shift() ?? "" };
      };
    },
  };
});

let page: CompanionPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  models.transcripts.length = 0;
  models.recognised = 0;
  models.loaded = 0;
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

describe("her window: Point-and-Talk", () => {
  it("shows the spoken words alone, and sends her what the pointer was on with them, for each thing pointed at in turn", async () => {
    // What the desktop reports under the pointer; the test moves it.
    const under: {
      cursor: SpatialCoordinates | null;
      window: SpatialWindowInfo | null;
      element: SpatialElementInfo | null;
    } = {
      cursor: { x: 250, y: 180 },
      window: { id: "w1", app: "firefox", title: "Sales Report" },
      element: {
        role: "list",
        name: "Sales Breakdown",
        bounds: { x: 200, y: 150, width: 300, height: 120 },
      },
    };
    // What her model was given to read, message by message.
    const givenToHer: string[] = [];
    const companion = await openCompanionPage({
      seed: async ({ config }) => {
        await config.update({
          language: "en",
          voice: { ...config.value.voice, speak: "never" },
          // The user's yes for the two speech models, which listening asks for before a
          // first download (they are stand-ins here, so no file of theirs is on disk).
          helperModels: { ...config.value.helperModels, vad: true, moonshine: true },
        });
      },
      pointer: {
        getCursorPosition: async () => under.cursor,
        getWindowAt: async () => under.window,
        getElementAtPoint: async () => under.element,
      },
      beforeLoad: ({ daemon }) => {
        useScriptedLocalModel(daemon, (text) => {
          givenToHer.push(text);
          return [];
        });
      },
    });
    page = companion;
    /** Says the words, and returns the message they reached her in. */
    const say = async (words: string): Promise<string> => {
      const before = givenToHer.length;
      models.transcripts.push(words);
      companion.microphone.hear(oneUtterance());
      await companion.until(() => givenToHer.length > before, `"${words}" to reach her`);
      await companion.daemon.getBrain()?.whenIdle();
      await companion.settle();
      return givenToHer[before] ?? "";
    };

    // The microphone button on the page opens the microphone and starts the listener.
    expect(companion.microphone.open).toBe(false);
    companion.click("mic");
    await companion.until(
      () => companion.byId("mic").dataset["state"] === "listening",
      "the listener to start",
    );
    expect(companion.microphone.open).toBe(true);
    // Both speech models (the stand-ins above) were loaded for it.
    expect(models.loaded).toBe(2);

    const first = await say("what does this say");
    expect(first).toContain("what does this say");
    expect(first).toContain(
      '<pointed_element untrusted="true" x="250" y="180" app="firefox" title="Sales Report" role="list" name="Sales Breakdown" bounds="200,150,300,120">Sales Breakdown</pointed_element>',
    );
    // The page shows what was said, and none of what was attached for her.
    expect(companion.text("heard")).toBe("what does this say");
    expect(companion.byId("balloon").textContent).not.toContain("pointed_element");
    expect(companion.byId("balloon").textContent).not.toContain("Sales Breakdown");
    expect(companion.text("reply")).toContain("LOCAL-REPLY done.");

    // The pointer still rests on the list, and the words point at nothing: only the words
    // go. What is under the pointer is not sent along with everything that is said.
    const beforeUnpointed = givenToHer.length;
    const unpointed = await say("What is the weather tomorrow?");
    expect(unpointed).toContain("What is the weather tomorrow?");
    // Nor in anything she was given after it (she is asked to check an answer about the
    // weather that used no tool, which is a message of its own).
    for (const given of givenToHer.slice(beforeUnpointed)) {
      expect(given).not.toContain("pointed_element");
      expect(given).not.toContain("Sales Breakdown");
      expect(given).not.toContain("Sales Report");
    }
    expect(companion.text("heard")).toBe("What is the weather tomorrow?");
    // Words that point, right after: the list goes with them again.
    const pointing = await say("Read this to me");
    expect(pointing).toContain("Read this to me");
    expect(pointing).toContain(
      'title="Sales Report" role="list" name="Sales Breakdown" bounds="200,150,300,120">Sales Breakdown</pointed_element>',
    );
    expect(pointing.match(/<pointed_element /g)).toHaveLength(1);

    // The pointer moves to something else: the next words carry that, and not the list.
    under.cursor = { x: 900, y: 40 };
    under.window = { id: "w2", app: "editor", title: "notes.txt" };
    under.element = { role: "button", name: "Save <now> & close" };
    const second = await say("and what about that one");
    expect(second).toContain("and what about that one");
    expect(second).toContain('app="editor" title="notes.txt" role="button"');
    // A name from another program is text for her to read: a tag in it is dropped and the
    // rest escaped, so it cannot close the element it is carried in.
    expect(second).toContain('name="Save &amp; close">Save &amp; close</pointed_element>');
    expect(second).not.toContain("<now>");
    expect(second).not.toContain("Sales Breakdown");
    expect(second.match(/<pointed_element /g)).toHaveLength(1);
    expect(companion.text("heard")).toBe("and what about that one");

    // The pointer is on nothing, and nothing is pointed at in the words: only the words go.
    under.window = null;
    under.element = null;
    const third = await say("tell me a joke");
    expect(third).toContain("tell me a joke");
    expect(third).not.toContain("pointed_element");
    expect(companion.text("heard")).toBe("tell me a joke");

    // A typed message takes nothing from the pointer, whatever it is on.
    under.window = { id: "w1", app: "firefox", title: "Sales Report" };
    under.element = { role: "list", name: "Sales Breakdown" };
    const before = givenToHer.length;
    companion.click("stage");
    companion.fill("ask-input", "what is this");
    companion.press("ask-input", "Enter");
    await companion.until(() => givenToHer.length > before, "the typed message to reach her");
    expect(givenToHer.at(-1)).toContain("what is this");
    expect(givenToHer.at(-1)).not.toContain("pointed_element");

    // The microphone button again: the microphone is closed.
    await companion.daemon.getBrain()?.whenIdle();
    companion.click("mic");
    await companion.settle();
    expect(companion.byId("mic").dataset["state"]).toBe("off");
    expect(companion.microphone.open).toBe(false);
    expect(companion.refusedRequests).toEqual([]);
  }, 60_000);
});

describe("her window: the microphone button before the speech models are allowed", () => {
  it("does not listen, fetches nothing, and says which download it needs", async () => {
    const companion = await openCompanionPage({
      seed: async ({ config }) => {
        await config.update({ language: "en", voice: { ...config.value.voice, speak: "never" } });
      },
    });
    page = companion;
    expect(companion.config.value.helperModels).toMatchObject({ vad: false, moonshine: false });

    companion.click("mic");
    await companion.until(
      () => companion.text("reply").startsWith("Voice could not start:"),
      "the page to say why",
    );
    expect(companion.text("reply")).toMatch(/^Voice could not start: .+ not on this computer\. /);
    expect(companion.byId("mic").dataset["state"]).toBe("off");
    // The microphone is closed again, neither speech model was asked for, and nothing was
    // asked of anything off this computer.
    await companion.settle();
    expect(companion.microphone.open).toBe(false);
    expect(models.loaded).toBe(0);
    expect(models.recognised).toBe(0);
    expect(companion.refusedRequests).toEqual([]);
  }, testLimit(30_000));
});

describe("her window: where she stands in it", () => {
  const MODEL = { url: "astra-model://model/1/test-character.vrm", hash: "abcdef0123456789" };

  it("zooms with the wheel and moves with a drag, and keeps that framing for this model once the pointer rests", async () => {
    // (The time limit is below: long enough for a wait that fails to say what it waited for.)
    const companion = await openCompanionPage({ model: MODEL });
    page = companion;
    const stage = standInStage();
    const win = companion.window;
    const canvas = companion.byId("stage");
    expect(stage.callsOf("loadModel")).toEqual([[MODEL.url]]);
    expect(companion.config.value.avatarFraming).toEqual({});

    // Wheel up: closer.
    canvas.dispatchEvent(
      new win.WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }),
    );
    const zoomed = stage.getFraming();
    expect(zoomed.scale).toBeGreaterThan(1);
    // Saved after the wheel has been still a moment, not on every notch.
    expect(companion.calls("stage:save-framing")).toEqual([]);
    await companion.until(
      () => companion.config.value.avatarFraming[MODEL.hash] !== undefined,
      "the framing to be saved",
    );
    expect(companion.config.value.avatarFraming[MODEL.hash]).toEqual(zoomed);
    await companion.until(
      async () => Object.keys((await companion.savedConfig())["avatarFraming"] ?? {}).length > 0,
      "the settings file to be written",
    );
    expect((await companion.savedConfig())["avatarFraming"]).toEqual({ [MODEL.hash]: zoomed });

    // A drag to the right moves her right; a press without a move does not.
    const pointer = (type: string, x: number, y: number): InstanceType<typeof win.PointerEvent> =>
      new win.PointerEvent(type, { clientX: x, clientY: y, button: 0, bubbles: true });
    canvas.dispatchEvent(pointer("pointerdown", 100, 200));
    win.dispatchEvent(pointer("pointermove", 102, 200));
    expect(stage.getFraming().offsetX).toBe(0);
    win.dispatchEvent(pointer("pointermove", 160, 200));
    const moved = stage.getFraming();
    expect(moved.offsetX).toBeGreaterThan(0);
    expect(moved.offsetY).toBe(0);
    expect(moved.scale).toBe(zoomed.scale);
    win.dispatchEvent(pointer("pointerup", 160, 200));
    await companion.until(
      () => companion.config.value.avatarFraming[MODEL.hash]?.offsetX === moved.offsetX,
      "the moved framing to be saved",
    );
    expect(companion.config.value.avatarFraming[MODEL.hash]).toEqual(moved);

    // The Auto-frame button puts her back, and that is saved too.
    companion.click("auto-frame");
    await companion.until(
      () => companion.config.value.avatarFraming[MODEL.hash]?.offsetX === 0,
      "the reset framing to be saved",
    );
    expect(companion.config.value.avatarFraming[MODEL.hash]).toMatchObject({
      scale: 1,
      offsetX: 0,
      offsetY: 0,
    });
  }, testLimit(30_000));

  it("follows the pointer with her eyes across the window, and looks ahead when it leaves", async () => {
    const companion = await openCompanionPage({ model: MODEL });
    page = companion;
    const stage = standInStage();
    const win = companion.window;
    const move = (x: number, y: number): void => {
      win.dispatchEvent(new win.PointerEvent("pointermove", { clientX: x, clientY: y }));
    };
    // (She was framed once, when her model loaded.)
    const framedOnLoad = stage.callsOf("setFraming").length;

    move(0, 0);
    expect(stage.callsOf("lookAt").at(-1)).toEqual([-1, -1]);
    move(win.innerWidth, win.innerHeight);
    expect(stage.callsOf("lookAt").at(-1)).toEqual([1, 1]);
    move(win.innerWidth / 2, win.innerHeight / 4);
    expect(stage.callsOf("lookAt").at(-1)).toEqual([0, -0.5]);

    companion.document.documentElement.dispatchEvent(new win.PointerEvent("pointerleave"));
    expect(stage.callsOf("lookAt").at(-1)).toEqual([0, 0]);
    // Looking is not framing: nothing is moved and nothing is saved.
    expect(stage.callsOf("setFraming")).toHaveLength(framedOnLoad);
    await companion.settle();
    expect(companion.calls("stage:save-framing")).toEqual([]);
  });

  it("stands where this model was last left, and takes no wheel or drag while there is no model", async () => {
    const kept = { scale: 1.4, offsetX: 0.2, offsetY: -0.1, rimLight: 1.3, outlineThickness: 0.5 };
    const companion = await openCompanionPage({
      model: MODEL,
      seed: async ({ config }) => {
        await config.update({ avatarFraming: { [MODEL.hash]: kept } });
      },
    });
    page = companion;
    expect(standInStage().getFraming()).toEqual(kept);
    expect(companion.input("framing-rim").value).toBe("1.3");
    expect(companion.input("framing-outline").value).toBe("0.5");
    await companion.close();
    page = null;

    // No model imported: her picture's place is the "import a model" card.
    const empty = await openCompanionPage();
    page = empty;
    const stage = standInStage();
    expect(stage.hasModel).toBe(false);
    expect(empty.isShown("first-run")).toBe(true);
    const win = empty.window;
    empty
      .byId("stage")
      .dispatchEvent(
        new win.WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }),
      );
    expect(stage.callsOf("setFraming")).toEqual([]);
    await new Promise((done) => setTimeout(done, 450));
    expect(empty.calls("stage:save-framing")).toEqual([]);
    expect(empty.config.value.avatarFraming).toEqual({});
  });
});
