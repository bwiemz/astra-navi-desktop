import type { HTMLInputElement } from "happy-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BRAIN_MODELS } from "../src/core/models.ts";
import type * as twoStage from "../src/core/twoStageOnboarding.ts";
import type {
  ActiveOnboardingModel,
  StartTwoStageWarmupInput,
  TwoStageOnboardingManagerOptions,
  TwoStageOnboardingSnapshot,
} from "../src/core/twoStageOnboarding.ts";
import { GAMING_PC } from "./helpers/gamingPcHardware.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * "Let me talk sooner" in set-up: what the app's own handler asks of the downloader, and when
 * it changes her brain. The downloader is replaced by one that only takes notes, so nothing is
 * fetched; its own work (resuming, checksums) is tested in `v61OnboardingWarmup.test.ts`.
 */

const seen = vi.hoisted(() => ({
  options: null as TwoStageOnboardingManagerOptions | null,
  started: [] as StartTwoStageWarmupInput[],
  cancelled: 0,
  idle: null as TwoStageOnboardingSnapshot | null,
}));

vi.mock("../src/core/twoStageOnboarding.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof twoStage>();
  class NotingManager extends actual.TwoStageOnboardingManager {
    constructor(options: TwoStageOnboardingManagerOptions) {
      super(options);
      seen.options = options;
      seen.idle = this.getSnapshot();
    }
    override cancel(): TwoStageOnboardingSnapshot {
      seen.cancelled += 1;
      return super.cancel();
    }
    override start(input: StartTwoStageWarmupInput = {}): ReturnType<
      twoStage.TwoStageOnboardingManager["start"]
    > {
      seen.started.push(input);
      return Promise.resolve(this.getSnapshot());
    }
  }
  return { ...actual, TwoStageOnboardingManager: NotingManager };
});

let page: SettingsPage | null = null;

beforeEach(() => {
  seen.options = null;
  seen.started = [];
  seen.cancelled = 0;
  seen.idle = null;
});

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

const ready = (stage: 1 | 2, id: string): ActiveOnboardingModel => ({
  stage,
  id,
  label: id,
  pathOrUrl: `/models/${id}.gguf`,
  sha256: null,
  activatedAt: "2026-01-01T00:00:00.000Z",
});

/** The small brain is here and the better one is being fetched. */
function onItsWay(id: string): TwoStageOnboardingSnapshot {
  if (!seen.idle) throw new Error("no downloader");
  const part = (stage: 1 | 2, brain: string, phase: "ready" | "downloading") => ({
    stage,
    artifact: { id: brain, label: brain, url: "", sha256: "", sizeBytes: 100, fileName: "" },
    destPath: `/models/${brain}.gguf`,
    phase,
    receivedBytes: phase === "ready" ? 100 : 20,
    totalBytes: 100,
    resumedFromBytes: 0,
    bytesPerSec: 0,
    etaSeconds: null,
    xetCas: null,
    verifiedSha256: null,
    error: null,
  });
  return {
    ...seen.idle,
    state: "stage1-ready-stage2-downloading",
    stage1: part(1, "small", "ready"),
    stage2: part(2, id, "downloading"),
  };
}

describe("Set-up: a small brain first, the better one after it", () => {
  it("asks for the catalogue's small brain first, and for nothing before the button", async () => {
    const settings = await openSettingsPage({ install: "new", hardwareProfile: GAMING_PC });
    page = settings;
    settings.setChecked("wiz-early", true);
    await settings.settle();
    expect(seen.started).toEqual([]);

    settings.click("wiz-use-recommended");
    await settings.settle();
    expect(seen.started).toHaveLength(1);
    const { stage1Artifact, primaryTier } = seen.started[0] ?? {};
    // The pinned file of the small brain, with its size and checksum: a brain she can work with.
    expect(stage1Artifact).toMatchObject({
      id: "small",
      url: BRAIN_MODELS.small.url,
      sha256: BRAIN_MODELS.small.sha256,
      sizeBytes: BRAIN_MODELS.small.sizeBytes,
    });
    expect(primaryTier).toBe("standard");
  }, 60_000);

  it("uses the small brain at once, and changes to the better one only when she is not speaking", async () => {
    const chosen: string[] = [];
    let finishReply: () => void = () => undefined;
    const speaking = new Promise<void>((done) => {
      finishReply = done;
    });
    page = await openSettingsPage({
      seed: ({ config }) => config.update({ brainOnItsWay: { tier: "standard", meanwhile: "auto" } }),
      deps: () => ({ chooseBrain: (id) => chosen.push(id), whenBrainIdle: () => speaking }),
    });
    const { config } = page;
    const activate = seen.options?.onActivateModel;
    if (!activate) throw new Error("the downloader was not told what to do with a ready brain");

    await activate(ready(1, "small"), { isHotSwap: false, waitedForTurnId: null });
    expect(chosen).toEqual(["small"]);
    // Written down, so that a start after this one knows that a better one is still to come.
    expect(config.value).toMatchObject({
      brain: "small",
      brainOnItsWay: { tier: "standard", meanwhile: "small" },
    });

    const swap = Promise.resolve(
      activate(ready(2, "standard"), { isHotSwap: true, waitedForTurnId: null }),
    );
    await new Promise((turn) => setImmediate(turn));
    expect(chosen).toEqual(["small"]);
    finishReply();
    await swap;
    expect(chosen).toEqual(["small", "standard"]);
    expect(config.value).toMatchObject({ brain: "standard", brainOnItsWay: null });
  }, 60_000);

  it("writes down what he asked for, and leaves his brain alone when he chose another one since", async () => {
    const chosen: string[] = [];
    const settings = await openSettingsPage({
      install: "new",
      hardwareProfile: GAMING_PC,
      deps: () => ({ chooseBrain: (id) => chosen.push(id) }),
    });
    page = settings;
    settings.setChecked("wiz-early", true);
    settings.click("wiz-use-recommended");
    await settings.settle();
    expect(settings.config.value.brainOnItsWay).toEqual({ tier: "standard", meanwhile: "auto" });

    await settings.config.update({ brain: "large" });
    const activate = seen.options?.onActivateModel;
    await activate?.(ready(1, "small"), { isHotSwap: false, waitedForTurnId: null });
    await activate?.(ready(2, "standard"), { isHotSwap: true, waitedForTurnId: null });
    expect(chosen).toEqual([]);
    expect(settings.config.value).toMatchObject({ brain: "large", brainOnItsWay: null });
  }, 60_000);

  it("offers what was unfinished when the app was closed, and fetches it only when he goes on", async () => {
    const settings = await openSettingsPage({
      hardwareProfile: GAMING_PC,
      seed: ({ config }) =>
        config.update({
          brain: "small",
          brainOnItsWay: { tier: "standard", meanwhile: "small" },
        }),
    });
    page = settings;
    expect(settings.isShown("download-banner")).toBe(true);
    expect(settings.text("banner-dl-stats")).toMatch(/^Paused at 0 %, 0\.0 GB of 5\.7 GB/);
    expect(seen.started).toEqual([]);
    settings.click("banner-dl-toggle");
    await settings.settle();
    expect(seen.started).toHaveLength(1);
    expect(seen.started[0]?.stage2Artifact).toMatchObject({
      id: "standard",
      sha256: BRAIN_MODELS.standard.sha256,
    });
  }, 60_000);

  it("offers nothing again when he has given it up, or chosen another brain since", async () => {
    const settings = await openSettingsPage({
      hardwareProfile: GAMING_PC,
      seed: ({ config }) =>
        config.update({
          brain: "large",
          brainOnItsWay: { tier: "standard", meanwhile: "small" },
        }),
    });
    page = settings;
    expect(settings.isShown("download-banner")).toBe(false);
    await settings.close();

    const again = await openSettingsPage({
      hardwareProfile: GAMING_PC,
      seed: ({ config }) =>
        config.update({
          brain: "small",
          brainOnItsWay: { tier: "standard", meanwhile: "small" },
        }),
    });
    page = again;
    again.click("banner-dl-stop");
    await again.settle();
    expect(seen.cancelled).toBe(1);
    expect(again.config.value.brainOnItsWay).toBeNull();
    expect(again.isShown("download-banner")).toBe(false);
  }, 60_000);

  it("goes on with this download when that brain is asked for alone, and makes way for any other", async () => {
    const chosen: string[] = [];
    const settings = await openSettingsPage({
      hardwareProfile: GAMING_PC,
      seed: ({ config }) =>
        config.update({
          brain: "small",
          brainOnItsWay: { tier: "standard", meanwhile: "small" },
        }),
      deps: () => ({ chooseBrain: (id) => chosen.push(id) }),
    });
    page = settings;
    const choose = async (id: string): Promise<void> => {
      settings.click(settings.query(`#brain-choices input[value="${id}"]`));
      await settings.settle();
      settings.click("brain-get");
      await settings.settle();
    };
    await choose("standard");
    expect(seen.started).toHaveLength(1);
    expect(chosen).toEqual([]);
    expect(settings.config.value.brain).toBe("small");

    await choose("large");
    expect(seen.cancelled).toBe(1);
    expect(chosen).toEqual(["large"]);
    expect(settings.config.value).toMatchObject({ brain: "large", brainOnItsWay: null });
  }, 60_000);

  it("becomes his choice again when he asks for its brain after choosing another one", async () => {
    const chosen: string[] = [];
    const settings = await openSettingsPage({
      hardwareProfile: GAMING_PC,
      seed: ({ config }) =>
        config.update({ brain: "small", brainOnItsWay: { tier: "large", meanwhile: "small" } }),
      deps: ({ config }) => ({
        chooseBrain: (id) => {
          chosen.push(id);
          void config.update({ brain: id });
        },
      }),
    });
    page = settings;
    expect(settings.controller.settingsView().brainOnItsWay).toBe("large");
    settings.choose("brain", "standard");
    await settings.settle();
    expect(settings.controller.settingsView().brainOnItsWay).toBeNull();
    chosen.length = 0;

    const large = settings.query<HTMLInputElement>('#brain-choices input[value="large"]');
    settings.click(large);
    await settings.settle();
    expect(settings.text("brain-get")).toBe("Go on");
    settings.buttonById("brain-get").focus();
    settings.click("brain-get");
    await settings.settle();
    // This download goes on; no second one begins, and she keeps her brain until it is here.
    expect(seen.started).toHaveLength(1);
    expect(seen.cancelled).toBe(0);
    expect(chosen).toEqual([]);
    expect(settings.config.value).toMatchObject({
      brain: "standard",
      brainOnItsWay: { tier: "large", meanwhile: "standard" },
    });
    settings.push("onboarding:two-stage-progress", onItsWay("large"));
    await settings.settle();
    expect(settings.text("brain-choice-note")).toBe(
      "It is on its way. She changes over to it by herself as soon as it is here.",
    );
    expect(large.checked).toBe(true);
    // The button has done its part and is gone: the keyboard is at the card it was about.
    expect(settings.isShown("brain-get")).toBe(false);
    expect(settings.document.activeElement).toBe(large);

    const activate = seen.options?.onActivateModel;
    await activate?.(ready(2, "large"), { isHotSwap: true, waitedForTurnId: null });
    expect(chosen).toEqual(["large"]);
    expect(settings.config.value).toMatchObject({ brain: "large", brainOnItsWay: null });
  }, 60_000);

  it("makes way for its own small brain when only that one is wanted after another choice", async () => {
    const chosen: string[] = [];
    const settings = await openSettingsPage({
      hardwareProfile: GAMING_PC,
      seed: ({ config }) =>
        config.update({ brain: "auto", brainOnItsWay: { tier: "large", meanwhile: "auto" } }),
      deps: ({ config }) => ({
        chooseBrain: (id) => {
          chosen.push(id);
          void config.update({ brain: id });
        },
      }),
    });
    page = settings;
    settings.choose("brain", "standard");
    await settings.settle();
    settings.click(settings.query('#brain-choices input[value="small"]'));
    await settings.settle();
    settings.click("brain-get");
    await settings.settle();
    // Going on with the two would fetch the large one too, and leave the small one unused.
    expect(seen.started).toEqual([]);
    expect(seen.cancelled).toBe(1);
    expect(chosen).toEqual(["standard", "small"]);
    expect(settings.config.value).toMatchObject({ brain: "small", brainOnItsWay: null });
  }, 60_000);

  it("can be given up for good once it is paused", async () => {
    const settings = await openSettingsPage({ install: "new" });
    page = settings;
    const { idle } = seen;
    if (!idle) throw new Error("no downloader");
    const at = (state: TwoStageOnboardingSnapshot["state"]): void =>
      settings.push("onboarding:two-stage-progress", { ...idle, state });

    at("stage1-downloading");
    await settings.settle();
    expect(settings.isShown("wiz-download-box")).toBe(true);
    expect(settings.isShown("wiz-dl-stop")).toBe(false);
    at("paused");
    await settings.settle();
    expect(settings.text("wiz-dl-toggle")).toBe("Go on");
    settings.click("wiz-dl-stop");
    await settings.settle();
    expect(seen.cancelled).toBe(1);
    expect(settings.isShown("wiz-download-box")).toBe(false);
    expect(settings.isShown("download-banner")).toBe(false);
  }, 60_000);
});
