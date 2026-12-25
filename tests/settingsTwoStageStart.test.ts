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
      deps: () => ({ chooseBrain: (id) => chosen.push(id), whenBrainIdle: () => speaking }),
    });
    const activate = seen.options?.onActivateModel;
    if (!activate) throw new Error("the downloader was not told what to do with a ready brain");

    await activate(ready(1, "small"), { isHotSwap: false, waitedForTurnId: null });
    expect(chosen).toEqual(["small"]);

    const swap = Promise.resolve(
      activate(ready(2, "standard"), { isHotSwap: true, waitedForTurnId: null }),
    );
    await new Promise((turn) => setImmediate(turn));
    expect(chosen).toEqual(["small"]);
    finishReply();
    await swap;
    expect(chosen).toEqual(["small", "standard"]);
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
