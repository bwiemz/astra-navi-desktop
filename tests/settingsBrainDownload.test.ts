import type { HTMLInputElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LocalEngine } from "../src/core/engine.ts";
import { BRAIN_MODELS } from "../src/core/models.ts";
import {
  TwoStageOnboardingManager,
  type TwoStageOnboardingSnapshot,
} from "../src/core/twoStageOnboarding.ts";
import type { ModelDownloadStatusView } from "../src/shared/settings.ts";
import { GAMING_PC } from "./helpers/gamingPcHardware.ts";
import {
  openSettingsPage,
  type SettingsPage,
  type SettingsPageOptions,
} from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * What the pages say and offer while her brain is on its way: from the set-up as a small one
 * first and the better one after it, or from the brain page as one file. The disk and the
 * progress are given here; what is really fetched is tested with the two downloaders.
 */

type Tier = "small" | "standard" | "large";

let page: SettingsPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

const idle: ModelDownloadStatusView = {
  state: "idle",
  tier: "auto",
  label: "",
  received: 0,
  total: 0,
  bytesPerSec: 0,
  etaSeconds: null,
  freeDiskBytes: null,
  requiredBytes: 0,
  error: null,
};

interface Disk {
  free: number;
  readonly here: Set<string>;
}

/** An engine that knows this disk, takes notes, and downloads nothing. */
function engineOn(disk: Disk, asked: string[] = []): LocalEngine {
  const engine: Pick<
    LocalEngine,
    | "checkDiskSpaceFor"
    | "downloadState"
    | "startBackgroundDownload"
    | "pauseDownload"
    | "resumeDownload"
  > = {
    checkDiskSpaceFor: (choice) => {
      const tier = choice === undefined || choice === "auto" ? "standard" : (choice as Tier);
      const alreadyDownloaded = disk.here.has(tier);
      const requiredBytes = alreadyDownloaded ? 0 : BRAIN_MODELS[tier].sizeBytes;
      return Promise.resolve({
        availableBytes: disk.free,
        requiredBytes,
        enough: disk.free >= requiredBytes,
        label: tier,
        alreadyDownloaded,
      });
    },
    downloadState: () => idle,
    startBackgroundDownload: (tier) => {
      asked.push(`start ${String(tier)}`);
      return Promise.resolve(idle);
    },
    pauseDownload: () => {
      asked.push("pause");
      return idle;
    },
    resumeDownload: () => {
      asked.push("resume");
      return Promise.resolve(idle);
    },
  };
  return engine as LocalEngine;
}

async function open(
  disk: Disk,
  options: SettingsPageOptions & { brain?: string; toCome?: string; asked?: string[] } = {},
): Promise<SettingsPage> {
  const { brain, toCome, asked, ...rest } = options;
  page = await openSettingsPage({
    hardwareProfile: GAMING_PC,
    ...rest,
    seed: async ({ config }) => {
      if (brain) await config.update({ brain });
      if (toCome) {
        await config.update({ brainOnItsWay: { tier: toCome, meanwhile: config.value.brain } });
      }
    },
    deps: ({ config }) => ({
      engine: () => engineOn(disk, asked),
      chooseBrain: (id) => void config.update({ brain: id }),
    }),
  });
  return page;
}

type Part = NonNullable<TwoStageOnboardingSnapshot["stage1"]>;

function part(stage: 1 | 2, id: Tier, phase: Part["phase"], share = 0): Part {
  const { label, fileName, url, sizeBytes, sha256 } = BRAIN_MODELS[id];
  return {
    stage,
    artifact: { id, label, fileName, url, sizeBytes, sha256 },
    destPath: `/models/${fileName}`,
    phase,
    receivedBytes: phase === "ready" ? sizeBytes : Math.round(sizeBytes * share),
    totalBytes: sizeBytes,
    resumedFromBytes: 0,
    bytesPerSec: 0,
    etaSeconds: null,
    xetCas: null,
    verifiedSha256: null,
    error: null,
  };
}

/** The two-part download as it is told while the better brain is at `share`. */
async function betterOneAt(
  settings: SettingsPage,
  state: TwoStageOnboardingSnapshot["state"],
  phase: Part["phase"],
  share: number,
  id: Tier = "standard",
): Promise<void> {
  settings.push("onboarding:two-stage-progress", {
    ...new TwoStageOnboardingManager({ modelsDir: "/models" }).getSnapshot(),
    state,
    stage1: part(1, "small", "ready"),
    stage2: part(2, id, phase, share),
  } satisfies TwoStageOnboardingSnapshot);
  await settings.settle();
}

const single = (
  tier: Tier,
  state: ModelDownloadStatusView["state"],
  share: number,
): ModelDownloadStatusView => ({
  ...idle,
  state,
  tier,
  label: BRAIN_MODELS[tier].label,
  received: Math.round(BRAIN_MODELS[tier].sizeBytes * share),
  total: BRAIN_MODELS[tier].sizeBytes,
});

const tagOf = (settings: SettingsPage, id: Tier): string =>
  settings
    .query(`#brain-choices input[value="${id}"]`)
    .closest(".choice")
    ?.querySelector(".tag:not([hidden])")
    ?.textContent ?? "";

const card = (settings: SettingsPage, id: Tier): HTMLInputElement =>
  settings.query<HTMLInputElement>(`#brain-choices input[value="${id}"]`);

const toLastStep = async (settings: SettingsPage): Promise<void> => {
  for (let at = 1; at < 4; at += 1) settings.click("wiz-next");
  await settings.settle();
};

const GB = 1e9;

describe("Set-up: whether there is room, and what is downloaded", () => {
  it("counts both brains when a small one comes first, and does not start what cannot fit", async () => {
    // Room for the better brain (5.7 GB) or the small one (2.7 GB), not for the two.
    const settings = await open({ free: 7.5 * GB, here: new Set() }, { install: "new" });
    settings.setChecked("wiz-early", false);
    expect(settings.text("wiz-disk-status")).toBe("Enough space: 7.5 GB free");
    expect(settings.text("wiz-size-line")).toBe("5.7 GB, downloaded once from Hugging Face");
    expect(settings.text("wiz-use-recommended")).toBe("Download her brain (5.7 GB)");
    expect(settings.buttonById("wiz-use-recommended").disabled).toBe(false);

    settings.setChecked("wiz-early", true);
    expect(settings.text("wiz-size-line")).toBe("8.4 GB, downloaded once from Hugging Face");
    expect(settings.text("wiz-use-recommended")).toBe("Download her brain (8.4 GB)");
    expect(settings.text("wiz-disk-status")).toBe(
      "Not enough space for both: 7.5 GB free, they need 8.4 GB",
    );
    expect(settings.buttonById("wiz-use-recommended").disabled).toBe(true);

    settings.setChecked("wiz-early", false);
    expect(settings.text("wiz-disk-status")).toBe("Enough space: 7.5 GB free");
    expect(settings.buttonById("wiz-use-recommended").disabled).toBe(false);
  }, 60_000);

  it("offers a small brain that is here already for the meantime, without counting it", async () => {
    const settings = await open(
      { free: 7.5 * GB, here: new Set(["small"]) },
      { install: "new", brain: "small" },
    );
    expect(settings.isShown("wiz-early-row")).toBe(true);
    expect(settings.input("wiz-early").checked).toBe(true);
    expect(settings.text("wiz-early-text")).toMatch(/^The small brain is here already\./);
    expect(settings.text("wiz-early-row")).not.toMatch(/GB more/);
    expect(settings.text("wiz-size-line")).toBe("5.7 GB, downloaded once from Hugging Face");
    expect(settings.text("wiz-disk-status")).toBe("Enough space: 7.5 GB free");
    expect(settings.text("wiz-use-recommended")).toBe("Download her brain (5.7 GB)");
  }, 60_000);
});

describe("Set-up: before it is known which brain suits this PC", () => {
  it("names no amount and downloads nothing, unless he chooses a brain himself", async () => {
    const settings = await open({ free: 50 * GB, here: new Set() });
    const { invokeHandlers } = settings.electron;
    const look = invokeHandlers.get("settings:hardware-profile");
    if (!look) throw new Error("nobody looks at this PC");
    let answer: () => void = () => undefined;
    const held = new Promise<void>((go) => {
      answer = go;
    });
    invokeHandlers.set("settings:hardware-profile", async (...args) => {
      await held;
      return (await look(...args)) as unknown;
    });
    try {
      settings.click("open-wizard");
      expect(settings.text("wiz-hw-summary")).toBe("I am looking at your PC.");
      expect(settings.text("wiz-use-recommended")).toBe("Download her brain");
      expect(settings.text("wiz-size-line")).toBe("Downloaded once from Hugging Face");
      expect(settings.buttonById("wiz-use-recommended").disabled).toBe(true);

      settings.query("#wiz-more").setAttribute("open", "");
      settings.choose("wiz-brain-select", "large");
      expect(settings.text("wiz-use-recommended")).toMatch(/^Download her brain \(1\d GB\)$/);
      expect(settings.buttonById("wiz-use-recommended").disabled).toBe(false);
      settings.choose("wiz-brain-select", "auto");
      expect(settings.buttonById("wiz-use-recommended").disabled).toBe(true);
    } finally {
      answer();
    }
    await settings.settle();
    expect(settings.text("wiz-use-recommended")).toBe("Download her brain (5.7 GB)");
    expect(settings.buttonById("wiz-use-recommended").disabled).toBe(false);
  }, 60_000);
});

describe("Set-up: the last step says whether she can answer", () => {
  it("is ready with a brain on this PC, although nothing was downloaded in this set-up", async () => {
    const settings = await open(
      { free: 50 * GB, here: new Set(["small"]) },
      { install: "new", brain: "small" },
    );
    await toLastStep(settings);
    expect(settings.text("wiz-ready-line")).toBe(
      "I am ready. Try one of these, or just say hello.",
    );
  }, 60_000);

  it("is ready on her own choice while any brain she would take is here", async () => {
    const settings = await open({ free: 50 * GB, here: new Set(["small"]) }, { install: "new" });
    expect(settings.config.value.brain).toBe("auto");
    await toLastStep(settings);
    expect(settings.text("wiz-ready-line")).toMatch(/^I am ready\./);
  }, 60_000);

  it("says so when there is none, and follows a download from its start to its end", async () => {
    const disk: Disk = { free: 50 * GB, here: new Set() };
    const settings = await open(disk, { install: "new" });
    await toLastStep(settings);
    expect(settings.text("wiz-ready-line")).toMatch(/^I have no brain yet, so I cannot answer\./);

    settings.push("settings:download-progress", single("standard", "downloading", 0.4));
    await settings.settle();
    expect(settings.text("wiz-ready-line")).toMatch(/^My brain is still on its way\./);
    settings.push("settings:download-progress", single("standard", "paused", 0.4));
    await settings.settle();
    expect(settings.text("wiz-ready-line")).toBe(
      "My brain is not all here yet. Its download waits for you below.",
    );
    expect(settings.text("wiz-dl-toggle")).toBe("Go on");

    disk.here.add("standard");
    settings.push("settings:download-progress", single("standard", "ready", 1));
    await settings.settle();
    expect(settings.text("wiz-ready-line")).toMatch(/^I am ready\./);
  }, 60_000);

  it("can be talked to with the small brain, and is ready once the better one took over", async () => {
    const disk: Disk = { free: 50 * GB, here: new Set(["small"]) };
    const settings = await open(disk, { install: "new", brain: "small" });
    await toLastStep(settings);
    await betterOneAt(settings, "stage1-ready-stage2-downloading", "downloading", 0.3);
    expect(settings.text("wiz-ready-line")).toBe(
      "You can talk to me already. My better brain is still on its way.",
    );

    disk.here.add("standard");
    await settings.config.update({ brain: "standard" });
    await betterOneAt(settings, "complete", "ready", 1);
    expect(settings.text("wiz-ready-line")).toBe(
      "I am ready. Try one of these, or just say hello.",
    );
  }, 60_000);
});

describe("Settings: a brain that is on its way", () => {
  it("offers no second download of a brain that is coming, and says it is here once it is", async () => {
    const disk: Disk = { free: 50 * GB, here: new Set() };
    const asked: string[] = [];
    const settings = await open(disk, { brain: "small", toCome: "standard", asked });
    expect(tagOf(settings, "small")).toBe("2.7 GB download");

    disk.here.add("small");
    await betterOneAt(settings, "stage1-ready-stage2-downloading", "downloading", 0.28);
    expect(tagOf(settings, "standard")).toBe("Downloading 28 %");
    settings.click(card(settings, "standard"));
    await settings.settle();
    expect(settings.isShown("brain-get")).toBe(false);
    expect(settings.text("brain-choice-note")).toBe(
      "It is on its way. She changes over to it by herself as soon as it is here.",
    );
    expect(asked).toEqual([]);

    // Both are here: the page, left open all the while, reads the disk again.
    disk.here.add("standard");
    await settings.config.update({ brain: "standard" });
    await betterOneAt(settings, "complete", "ready", 1);
    expect(tagOf(settings, "small")).toBe("On this PC");
    expect(settings.isShown("brain-offer")).toBe(false);
    expect(settings.input("brain-get").disabled).toBe(false);
  }, 60_000);

  it("goes on with a download that waits, from the card it belongs to", async () => {
    const settings = await open(
      { free: 50 * GB, here: new Set(["small"]) },
      { brain: "small", toCome: "standard" },
    );
    await betterOneAt(settings, "paused", "paused", 0.28);
    expect(tagOf(settings, "standard")).toBe("Paused at 28 %");
    settings.click(card(settings, "standard"));
    await settings.settle();
    expect(settings.text("brain-get")).toBe("Go on");
    // Refused here, so that nothing is fetched: which download is asked for is what counts.
    settings.failNext("onboarding:two-stage-resume", "Not in this test.");
    settings.click("brain-get");
    await settings.settle();
    expect(settings.calls("onboarding:two-stage-resume")).toHaveLength(1);
    expect(settings.calls("settings:download-brain")).toEqual([]);
  }, 60_000);

  it("says that she stays with the brain he chose since, and offers the one on its way", async () => {
    const disk: Disk = { free: 50 * GB, here: new Set(["small", "standard"]) };
    const settings = await open(disk, { brain: "small", toCome: "large" });
    await betterOneAt(settings, "stage1-ready-stage2-downloading", "downloading", 0.2, "large");
    settings.click(card(settings, "standard"));
    await settings.settle();
    expect(settings.config.value.brain).toBe("standard");

    settings.click(card(settings, "large"));
    await settings.settle();
    expect(settings.text("brain-choice-note")).toBe(
      "It is on its way. She stays with the brain she uses now.",
    );
    expect(settings.text("brain-get")).toBe("Use it when it is here");
  }, 60_000);

  it("goes on with one he had turned away from as the brain he chooses now", async () => {
    const asked: string[] = [];
    const settings = await open(
      { free: 50 * GB, here: new Set(["small"]) },
      { brain: "small", asked },
    );
    settings.push("settings:download-progress", single("standard", "paused", 0.13));
    await settings.settle();
    settings.click(card(settings, "standard"));
    await settings.settle();
    expect(settings.text("brain-choice-note")).toMatch(
      /^Paused at 13 %, .* What is here is kept\.$/,
    );
    expect(settings.text("brain-get")).toBe("Go on");
    settings.click("brain-get");
    await settings.settle();
    expect(asked).toEqual(["start standard"]);
    expect(settings.config.value.brain).toBe("standard");
    settings.push("settings:download-progress", single("standard", "downloading", 0.2));
    await settings.settle();
    expect(settings.text("brain-choice-note")).toBe(
      "It is on its way. She changes over to it by herself as soon as it is here.",
    );
  }, 60_000);

  it("says what the small one is for while it comes before the better one", async () => {
    const settings = await open({ free: 50 * GB, here: new Set() }, { toCome: "standard" });
    settings.push("onboarding:two-stage-progress", {
      ...new TwoStageOnboardingManager({ modelsDir: "/models" }).getSnapshot(),
      state: "stage1-downloading",
      stage1: part(1, "small", "downloading", 0.5),
      stage2: part(2, "standard", "idle"),
    } satisfies TwoStageOnboardingSnapshot);
    await settings.settle();
    settings.click(card(settings, "small"));
    await settings.settle();
    expect(settings.text("brain-choice-note")).toBe(
      "It is on its way. She uses it until the better one is here.",
    );
    expect(settings.isShown("brain-get")).toBe(false);
  }, 60_000);

  it("says in everyday words that a download was stopped", async () => {
    const settings = await open({ free: 50 * GB, here: new Set() }, { brain: "standard" });
    settings.push("settings:download-progress", {
      ...single("standard", "error", 0.13),
      error: "This operation was aborted",
    });
    await settings.settle();
    expect(settings.text("banner-dl-stats")).toBe(
      "It stopped at 13 %, 0.7 GB of 5.7 GB. It was stopped before it was finished. (This operation was aborted)",
    );
  }, 60_000);

  it("shows and controls the download that runs, not one that waits behind it", async () => {
    const asked: string[] = [];
    const settings = await open(
      { free: 50 * GB, here: new Set(["small"]) },
      { brain: "small", asked },
    );
    await betterOneAt(settings, "paused", "paused", 0.28);
    expect(settings.text("banner-dl-stats")).toMatch(/^Paused at 28 %/);

    settings.push("settings:download-progress", single("large", "downloading", 0.1));
    await settings.settle();
    expect(settings.text("banner-dl-stats")).toMatch(/^10 %/);
    expect(tagOf(settings, "large")).toBe("Downloading 10 %");
    expect(settings.text("banner-dl-toggle")).toBe("Pause");
    settings.click("banner-dl-toggle");
    await settings.settle();
    expect(asked).toEqual(["pause"]);
    expect(settings.calls("onboarding:two-stage-resume")).toEqual([]);

    // The one that runs is the two-part one: the engine's, which waits, stays out of the way.
    settings.push("settings:download-progress", single("large", "paused", 0.1));
    await betterOneAt(settings, "stage1-ready-stage2-downloading", "downloading", 0.5);
    expect(settings.text("banner-dl-stats")).toMatch(/^50 %/);
    expect(tagOf(settings, "standard")).toBe("Downloading 50 %");
  }, 60_000);

  it("offers the brain she is set to use when it is not on this PC", async () => {
    const asked: string[] = [];
    const settings = await open({ free: 50 * GB, here: new Set() }, { brain: "large", asked });
    expect(settings.text("brain-choice-note")).toMatch(/^This brain is not on this PC yet\./);
    settings.click("brain-get");
    await settings.settle();
    expect(asked).toEqual(["start large"]);
  }, 60_000);
});
