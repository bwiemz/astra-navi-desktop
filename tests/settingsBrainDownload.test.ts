import type { HTMLInputElement } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import { BRAIN_MODELS } from "../src/core/models.ts";
import { NO_BRAIN_DOWNLOAD, type ModelDownloadStatusView } from "../src/shared/brainDownload.ts";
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
 * progress are given here; what is really fetched is tested in `brainDownloadStates.test.ts`.
 */

type Tier = "small" | "standard" | "large" | "xl";

let page: SettingsPage | null = null;

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

const idle: ModelDownloadStatusView = { ...NO_BRAIN_DOWNLOAD, tier: "auto" };

interface Disk {
  free: number;
  /** What a download that was given up left here, in bytes. */
  part?: number;
  readonly here: Set<string>;
}

/** An engine that knows this disk, takes notes, and downloads nothing. */
function engineOn(disk: Disk, config: ConfigStore, asked: string[] = []): LocalEngine {
  const engine: Pick<
    LocalEngine,
    | "checkDiskSpaceFor"
    | "downloadState"
    | "startBackgroundDownload"
    | "pauseDownload"
    | "resumeDownload"
    | "cancelDownload"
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
        ...(disk.part && !alreadyDownloaded ? { leftToFetch: requiredBytes - disk.part } : {}),
      });
    },
    downloadState: () => idle,
    startBackgroundDownload: async (tier) => {
      asked.push(`start ${String(tier)}`);
      await config.update({
        brainOnItsWay: { tier: String(tier), meanwhile: config.value.brain },
      });
      return idle;
    },
    pauseDownload: () => {
      asked.push("pause");
      return idle;
    },
    resumeDownload: () => {
      asked.push("resume");
      return Promise.resolve(idle);
    },
    cancelDownload: () => {
      asked.push("cancel");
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
      engine: () => engineOn(disk, config, asked),
      chooseBrain: (id) => void config.update({ brain: id }),
    }),
  });
  return page;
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

/** The better brain at `share`, while the small one, which came first, answers him already. */
async function betterOneAt(
  settings: SettingsPage,
  state: ModelDownloadStatusView["state"],
  share: number,
  id: Tier = "standard",
): Promise<void> {
  settings.push("settings:download-progress", {
    ...single(id, state, share),
    talksAlready: true,
    arrived: state === "ready" ? ["small", id] : ["small"],
    uses: settings.config.value.brain,
  } satisfies ModelDownloadStatusView);
  await settings.settle();
}

/** What the card says under its words, one after the other. */
const tagOf = (settings: SettingsPage, id: Tier): string =>
  [
    ...(settings
      .query(`#brain-choices input[value="${id}"]`)
      .closest(".choice")
      ?.querySelectorAll(".state > .tag") ?? []),
  ]
    .map((tag) => tag.textContent)
    .join(", ");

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

  it("says he can look around meanwhile only while something is downloaded, or will be", async () => {
    const disk: Disk = { free: 50 * GB, here: new Set() };
    const settings = await open(disk, { install: "new" });
    await settings.until(() => settings.text("wiz-disk-status") !== "", "the look at the disk");
    // The button would download it.
    expect(settings.isShown("wiz-look-line")).toBe(true);
    settings.push("settings:download-progress", single("standard", "downloading", 0.2));
    await settings.settle();
    expect(settings.isShown("wiz-look-line")).toBe(true);
    settings.push("settings:download-progress", single("standard", "paused", 0.2));
    await settings.settle();
    expect(settings.isShown("wiz-look-line")).toBe(false);
  }, 60_000);

  it("does not talk of a download when her brain is on the PC already", async () => {
    const disk: Disk = { free: 50 * GB, here: new Set(["standard"]) };
    const settings = await open(disk, { install: "new" });
    await settings.until(() => settings.text("wiz-disk-status") !== "", "the look at the disk");
    expect(settings.text("wiz-disk-status")).toBe("Nothing to download, 50 GB free");
    expect(settings.text("wiz-step-1")).not.toContain("while it downloads");
  }, 60_000);

  it("can be talked to with the small brain, and is ready once the better one took over", async () => {
    const disk: Disk = { free: 50 * GB, here: new Set(["small"]) };
    const settings = await open(disk, { install: "new", brain: "small" });
    await toLastStep(settings);
    await betterOneAt(settings, "downloading", 0.3);
    expect(settings.text("wiz-ready-line")).toBe(
      "You can talk to me already. My better brain is still on its way.",
    );

    disk.here.add("standard");
    await settings.config.update({ brain: "standard" });
    await betterOneAt(settings, "ready", 1);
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
    await betterOneAt(settings, "downloading", 0.28);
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
    await betterOneAt(settings, "ready", 1);
    expect(tagOf(settings, "small")).toBe("On this PC");
    expect(tagOf(settings, "standard")).toBe("Best for this PC, On this PC");
    expect(settings.isShown("brain-offer")).toBe(false);
    expect(settings.input("brain-get").disabled).toBe(false);
  }, 60_000);

  it("offers only what is still to come once he gave a download up half way", async () => {
    const disk: Disk = { free: 50 * GB, here: new Set() };
    const settings = await open(disk, { brain: "small", asked: [] });
    settings.click(card(settings, "small"));
    await settings.settle();
    expect(settings.text("brain-get")).toBe("Download 2.7 GB");

    settings.push("settings:download-progress", single("small", "downloading", 0.2));
    await settings.settle();
    disk.part = 0.54 * GB;
    settings.push("settings:download-progress", idle);
    await settings.settle();
    expect(settings.text("brain-get")).toBe("Download the other 2.2 GB");
    expect(settings.text("brain-choice-note")).toContain("2.2 GB of its 2.7 GB are still to come");
  }, 60_000);

  it("says of every brain that is here that it is, the chosen and the recommended one too", async () => {
    const here = new Set<Tier>(["small", "standard"]);
    const settings = await open({ free: 50 * GB, here }, { brain: "small", asked: [] });
    expect(card(settings, "small").checked).toBe(true);
    expect(tagOf(settings, "small")).toBe("On this PC");
    expect(tagOf(settings, "standard")).toBe("Best for this PC, On this PC");
    expect(tagOf(settings, "large")).not.toContain("On this PC");
  }, 60_000);

  it("goes on with a download that waits, from the card it belongs to", async () => {
    const asked: string[] = [];
    const settings = await open(
      { free: 50 * GB, here: new Set(["small"]) },
      { brain: "small", toCome: "standard", asked },
    );
    await betterOneAt(settings, "paused", 0.28);
    expect(tagOf(settings, "standard")).toBe("Paused at 28 %");
    settings.click(card(settings, "standard"));
    await settings.settle();
    expect(settings.text("brain-get")).toBe("Go on");
    settings.click("brain-get");
    await settings.settle();
    expect(asked).toEqual(["resume"]);
  }, 60_000);

  it("says that she stays with the brain he chose since, and offers the one on its way", async () => {
    const disk: Disk = { free: 50 * GB, here: new Set(["small", "standard"]) };
    const settings = await open(disk, { brain: "small", toCome: "large" });
    await betterOneAt(settings, "downloading", 0.2, "large");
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
    // She keeps the brain she has until this one is here: only then is it the one she uses.
    expect(settings.config.value.brain).toBe("small");
    settings.push("settings:download-progress", {
      ...single("standard", "downloading", 0.2),
      uses: "small",
    });
    await settings.settle();
    expect(settings.text("brain-choice-note")).toBe(
      "It is on its way. She changes over to it by herself as soon as it is here.",
    );
  }, 60_000);

  it("says what the small one is for while it comes before the better one", async () => {
    const settings = await open({ free: 50 * GB, here: new Set() }, { toCome: "standard" });
    settings.push("settings:download-progress", {
      ...single("small", "downloading", 0.5),
      followedBy: "standard",
    });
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
      "It stopped at 13 %, 0.7 GB of 5.7 GB. It was stopped before it was finished.",
    );
    // The machine's own words are for those who unfold them.
    const words = settings.query("#banner-dl-stats + .machine-words > p");
    expect(settings.isShown(words)).toBe(false);
    expect(words.textContent).toBe("This operation was aborted");
  }, 60_000);

  it("shows the brain that comes in, and the one asked for after it in its place", async () => {
    const asked: string[] = [];
    const settings = await open(
      { free: 50 * GB, here: new Set(["small"]) },
      { brain: "small", asked },
    );
    await betterOneAt(settings, "paused", 0.28);
    expect(settings.text("banner-dl-stats")).toMatch(/^Paused at 28 %/);
    expect(settings.isShown("banner-dl-stop")).toBe(true);

    await betterOneAt(settings, "downloading", 0.1, "large");
    expect(settings.text("banner-dl-stats")).toMatch(/^10 %/);
    expect(tagOf(settings, "large")).toBe("Downloading 10 %");
    expect(tagOf(settings, "standard")).toBe("Best for this PC");
    expect(settings.text("banner-dl-toggle")).toBe("Pause");
    expect(settings.isShown("banner-dl-stop")).toBe(false);
    settings.click("banner-dl-toggle");
    await settings.settle();
    expect(asked).toEqual(["pause"]);
  }, 60_000);

  it("offers the brain she is set to use when it is not on this PC", async () => {
    const asked: string[] = [];
    const settings = await open({ free: 50 * GB, here: new Set() }, { brain: "large", asked });
    expect(settings.text("brain-choice-note")).toMatch(/^This brain is not on this PC yet\./);
    settings.click("brain-get");
    await settings.settle();
    expect(asked).toEqual(["start large"]);
  }, 60_000);

  it("offers such a brain also when it has no card of its own", async () => {
    const asked: string[] = [];
    const settings = await open({ free: 90 * GB, here: new Set() }, { brain: "xl", asked });
    expect(settings.text("brain-choice-note")).toMatch(
      /^The brain you chose under Technical details is not on this PC yet\. It is \d+ GB,/,
    );
    settings.click("brain-get");
    await settings.settle();
    expect(asked).toEqual(["start xl"]);
  }, 60_000);

  it("is given up from the notice above every page, once it waits", async () => {
    const asked: string[] = [];
    const settings = await open({ free: 50 * GB, here: new Set() }, { asked });
    settings.push("settings:download-progress", single("standard", "paused", 0.4));
    await settings.settle();
    settings.click("banner-dl-stop");
    await settings.settle();
    expect(asked).toEqual(["cancel"]);
    expect(settings.isShown("download-banner")).toBe(false);
  }, 60_000);
});
