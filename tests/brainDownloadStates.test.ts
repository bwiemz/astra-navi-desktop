import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { LocalEngine } from "../src/core/engine.ts";
import type { SettingsController } from "../src/main/settingsIpc.ts";
import type { SettingsBridge } from "../src/shared/settings.ts";
import {
  brainChooser,
  engineAtStart,
  serveBrains,
  type BrainFileServer,
} from "./helpers/brainFileServer.ts";
import { GAMING_PC } from "./helpers/gamingPcHardware.ts";
import { openSettingsPage, type SettingsPage } from "./helpers/rendererHarness.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/** llama.cpp takes any file at once, and a conversation knows which file would answer in it. */
vi.mock("node-llama-cpp", () => {
  let loaded = "";
  class LlamaChatSession {
    readonly answersWith = loaded;
    readonly chatWrapper = null;
    private history: unknown[] = [];
    getChatHistory = (): unknown[] => [...this.history];
    setChatHistory = (items: unknown[]): void => {
      this.history = [...items];
    };
    dispose = (): void => undefined;
    /** A reply is not written in these tests: that one could be is what they look at. */
    private readonly noReply = (): Promise<never> => Promise.reject(new Error("no reply here"));
    promptWithMeta = this.noReply;
    decide = this.noReply;
  }
  const llama = {
    gpu: "cuda",
    getVramState: () => Promise.resolve({ total: 16e9, used: 1e9, free: 15e9, unifiedSize: 0 }),
    loadModel: ({ modelPath }: { modelPath: string }) => {
      loaded = modelPath;
      return Promise.resolve({
        flashAttentionSupported: true,
        createContext: () =>
          Promise.resolve({ getSequence: () => ({}), dispose: () => Promise.resolve() }),
        dispose: () => Promise.resolve(),
      });
    },
    dispose: () => Promise.resolve(),
  };
  return {
    getLlama: () => Promise.resolve(llama),
    LlamaChatSession,
    QwenChatWrapper: vi.fn(),
    InsufficientMemoryError: class extends Error {},
  };
});

/**
 * The download of her brain as a table of states: every sequence of three events, on the real
 * engine, the real handlers and the real settings page, with files from this computer. After
 * each event: how many files grow, what the page says, and what a message gets.
 *
 * This PC suits the middle brain, which "auto" stands for. The other one he may want is the
 * small one.
 */

const EVENTS = [
  "Download",
  "Pause",
  "Go on",
  "Cancel",
  "other brain",
  "message",
  "restart",
  "connection lost",
  "finished",
] as const;
type Event = (typeof EVENTS)[number];
type Tier = "auto" | "small";

/** What has to be true. Everything the page and she say follows from it. */
interface State {
  readonly here: readonly Tier[];
  readonly uses: Tier;
  /** The brain he asked for, the one she used when he did, and how its download stands. */
  readonly wish: {
    readonly tier: Tier;
    readonly meanwhile: Tier;
    /** A small brain comes first. */
    readonly sooner: boolean;
    readonly is: "downloading" | "paused" | "stopped";
  } | null;
}

const comingNow = ({ here, wish }: State): Tier | null =>
  wish && (wish.sooner && !here.includes("small") ? "small" : wish.tier);

/** The table: what each event makes of a state. */
function after(state: State, event: Event, sooner: boolean): State {
  const { here, uses, wish } = state;
  const stands = (is: "downloading" | "paused" | "stopped"): State => ({
    ...state,
    wish: wish && { ...wish, is },
  });
  const wants = (tier: Tier): State => {
    if (here.includes(tier)) return { ...state, uses: tier };
    const both = tier === "auto" && sooner && !here.includes("small");
    // Asked for alone, it is a wish of its own, also when it was on its way before another one.
    const isSame = wish?.tier === tier;
    return {
      ...state,
      wish: { tier, meanwhile: uses, sooner: isSame ? wish.sooner : both, is: "downloading" },
    };
  };
  switch (event) {
    case "Download":
      return wants("auto");
    case "other brain":
      return wants("small");
    case "Pause":
      return wish?.is === "downloading" ? stands("paused") : state;
    case "Go on":
      return stands("downloading");
    case "Cancel":
      return { ...state, wish: null };
    case "message":
      return state;
    case "restart":
      return stands("paused");
    case "connection lost":
      return wish?.is === "downloading" ? stands("stopped") : state;
    case "finished": {
      const tier = comingNow(state);
      if (!wish || !tier || wish.is !== "downloading") return state;
      // He may have picked another brain since: then she stays with that one.
      const holds = wish.meanwhile === uses;
      return {
        here: [...here, tier],
        uses: holds ? tier : uses,
        wish: tier === wish.tier ? null : { ...wish, meanwhile: holds ? tier : wish.meanwhile },
      };
    }
  }
}

interface Seen {
  growing: number;
  /** The notice above every page: its title and its two buttons. */
  notice: string;
  line: string;
  answer: string;
}

const FILE: Record<Tier, "standard" | "small"> = { auto: "standard", small: "small" };

/** What has to be seen in a state. */
function whatIsSeen(state: State): Seen {
  const { here, uses, wish } = state;
  const answers = here.includes(uses) ? uses : here[0];
  const canAnswer = answers !== undefined;
  const is = wish?.is ?? "none";
  return {
    growing: is === "downloading" ? 1 : 0,
    notice: {
      none: "",
      downloading: `${canAnswer ? "She can talk already. Another brain is on its way" : "Downloading her brain"} [Pause]`,
      paused: "Download paused [Go on] [Cancel]",
      stopped: "Download stopped [Try again] [Cancel]",
    }[is],
    line: { none: "", downloading: "N %", paused: "Paused at N %", stopped: "It stopped at N %" }[is],
    answer: canAnswer
      ? `answers with ${FILE[answers]}`
      : {
          none: "Her brain is not on this PC yet, so she cannot answer. [Choose a brain]",
          downloading: "Her brain is still on its way: N % is here. [Try again]",
          paused:
            "Her brain is not all here yet: its download is paused at N %. [Go on with the download]",
          stopped:
            "Her brain is not all here yet: its download stopped at N %. [Go on with the download]",
        }[is],
  };
}

let page: SettingsPage;
let controller: SettingsController;
let server: BrainFileServer;
let modelsDir = "";
let engine: LocalEngine;
let failureWords: (error: unknown) => { sentence: string; button: string };

async function startApp(): Promise<void> {
  engine = await engineAtStart({
    config: page.config,
    modelsDir,
    onDownload: (now) => controller.sendDownloadProgress(now),
  });
  controller.sendDownloadProgress(engine.downloadState());
}

async function newInstall(here: readonly Tier[], uses: Tier): Promise<void> {
  await rm(modelsDir, { recursive: true, force: true });
  await mkdir(modelsDir, { recursive: true });
  const { BRAIN_MODELS } = await import("../src/core/models.ts");
  for (const tier of here) {
    const id = FILE[tier];
    await writeFile(join(modelsDir, BRAIN_MODELS[id].fileName), server.bytesOf(id));
  }
  await page.config.update({ brain: uses, brainOnItsWay: null });
  await startApp();
}

/** A button of the notice when it is there; the same wish from the command line when it is not. */
async function press(label: string, action: "pause" | "resume" | "cancel"): Promise<void> {
  const button = ["banner-dl-toggle", "banner-dl-stop"].find(
    (id) => page.isShown(id) && page.text(id) === label,
  );
  if (button) page.click(button);
  else {
    const { askBrainDownload } = await import("../src/core/engine/brainDownloads.ts");
    await askBrainDownload(engine, action);
  }
}

/** As the brain page: one that is here is chosen, one that is not is downloaded. */
async function want(tier: Tier, sooner: boolean): Promise<void> {
  const { aichanSettings: bridge } = page.window as unknown as { aichanSettings: SettingsBridge };
  const { alreadyDownloaded } = await bridge.checkDiskSpace(tier);
  if (alreadyDownloaded) await bridge.save({ brain: tier });
  else if (sooner) await bridge.onboardingShipping?.twoStageStart({ primaryTier: tier });
  else await bridge.downloadBrain(tier);
}

async function happen(event: Event, sooner: boolean): Promise<void> {
  switch (event) {
    case "Download":
      return want("auto", sooner);
    case "other brain":
      return want("small", false);
    case "Pause":
      return press("Pause", "pause");
    case "Go on":
      return press(page.text("banner-dl-toggle") === "Try again" ? "Try again" : "Go on", "resume");
    case "Cancel":
      return press("Cancel", "cancel");
    case "message":
      return void (await answer());
    case "restart":
      await engine.dispose();
      return startApp();
    case "connection lost":
      return server.cut();
    case "finished":
      return server.finish();
  }
}

/** What a message gets, which has to be at once. */
async function answer(): Promise<string> {
  let late: NodeJS.Timeout | undefined;
  const waiting = new Promise<string>((resolve) => {
    late = setTimeout(() => resolve("nothing for a second"), 1000);
  });
  const said = engine.session("You are Astra.").then(
    (session) => {
      const path = (session as unknown as { answersWith: string }).answersWith;
      return `answers with ${/9B/.test(path) ? "standard" : /4B/.test(path) ? "small" : path}`;
    },
    (error: unknown) => {
      const { sentence, button } = failureWords(error);
      return `${sentence} [${button}]`;
    },
  );
  const first = await Promise.race([said, waiting]);
  clearTimeout(late);
  return first;
}

async function partSizes(): Promise<Map<string, number>> {
  const names = (await readdir(modelsDir)).filter((name) => name.endsWith(".part"));
  const sizes = await Promise.all(
    names.map(async (name) => {
      // One that is finished meanwhile has its own name by now.
      const file = await stat(join(modelsDir, name)).catch(() => null);
      return [name, file?.size ?? 0] as const;
    }),
  );
  return new Map(sizes);
}

/**
 * Sends a little more of what is asked for, and counts the files that take it. As many as have to
 * grow get the time that a busy disk needs for it.
 */
async function growing(expected: number): Promise<number> {
  const before = await partSizes();
  const deadline = Date.now() + 500;
  server.trickle();
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 8));
    const now = await partSizes();
    const grown = [...now].filter(([name, size]) => size > (before.get(name) ?? 0)).length;
    if (grown >= expected || Date.now() >= deadline) return grown;
  }
}

const plain = (text: string): string => text.replace(/\b\d+ %/, "N %");

async function look(expected: Seen): Promise<Seen> {
  await page.settle();
  const files = await growing(expected.growing);
  const isShown = page.isShown("download-banner");
  const buttons = ["banner-dl-toggle", "banner-dl-stop"]
    .filter((id) => isShown && page.isShown(id))
    .map((id) => ` [${page.text(id)}]`);
  return {
    growing: files,
    notice: isShown ? `${page.text("banner-dl-title")}${buttons.join("")}` : "",
    line: isShown ? (/^(?:[A-Z][a-z ]+ at )?N %/.exec(plain(page.text("banner-dl-stats")))?.[0] ?? page.text("banner-dl-stats")) : "",
    answer: plain(await answer()),
  };
}

const same = (one: Seen, other: Seen): boolean => JSON.stringify(one) === JSON.stringify(other);

/** What is seen once it stands as it should, or after the time in which it had to. */
async function seenOnce(expected: Seen): Promise<Seen> {
  // Seen in milliseconds, and on a busy computer in seconds. Only what is wrong takes all of it.
  const deadline = Date.now() + 10_000;
  let seen = await look(expected);
  while (!same(seen, expected) && Date.now() < deadline) seen = await look(expected);
  return seen;
}

/** Goes through one sequence, and says where it first was not as the table has it. */
async function firstWrong(
  start: State,
  events: readonly Event[],
  sooner: boolean,
): Promise<string | null> {
  await newInstall(start.here, start.uses);
  let state = start;
  try {
    for (const [at, event] of events.entries()) {
      state = after(state, event, sooner);
      await happen(event, sooner);
      const expected = whatIsSeen(state);
      const seen = await seenOnce(expected);
      if (!same(seen, expected)) {
        return `${events.slice(0, at + 1).join(", ")}: ${JSON.stringify(seen)} instead of ${JSON.stringify(expected)}`;
      }
    }
    // And it stays so: nothing begins by itself a moment later.
    const expected = whatIsSeen(state);
    const seen = await look(expected);
    return same(seen, expected) ? null : `${events.join(", ")}, then by itself: ${JSON.stringify(seen)}`;
  } finally {
    server.cut();
    await engine.dispose();
  }
}

beforeAll(async () => {
  page = await openSettingsPage({
    hardwareProfile: GAMING_PC,
    deps: ({ config }) => ({
      engine: () => engine,
      chooseBrain: brainChooser(config, () => engine),
    }),
    beforeLoad: (context) => {
      controller = context.controller;
    },
  });
  modelsDir = join(page.dataDir, "table-models");
  server = await serveBrains(await import("../src/core/models.ts"));
  ({ failureWords } = await import("../src/core/failureWords.ts"));
}, 60_000);

afterAll(async () => {
  await server?.close();
  await page?.close();
}, 60_000);

/** Every sequence of `length` events. */
const sequencesOf = (length: number): Event[][] =>
  length === 0
    ? [[]]
    : sequencesOf(length - 1).flatMap((sequence) => EVENTS.map((event) => [...sequence, event]));

async function allWrong(
  start: State,
  sequences: readonly (readonly Event[])[],
  sooner: boolean,
): Promise<string[]> {
  const wrong: string[] = [];
  for (const sequence of sequences) {
    const found = await firstWrong(start, sequence, sooner);
    if (found) wrong.push(found);
  }
  return wrong;
}

describe("her brain has one download, which runs only when he asks for it", () => {
  it.each(EVENTS)(
    "whatever comes after: %s",
    async (first) => {
      const sequences = sequencesOf(2).map((rest) => [first, ...rest]);
      expect(sequences).toHaveLength(81);
      expect(await allWrong({ here: [], uses: "auto", wish: null }, sequences, false)).toEqual([]);
      expect(page.refusedRequests).toEqual([]);
    },
    180_000,
  );

  /**
   * Nothing is on its way at the start, so only these two events change anything there: after any
   * other one, a sequence goes on as the shorter one without it.
   */
  const FIRST = ["Download", "other brain"] as const;

  it.each(FIRST)("also while the small brain answers already: %s", async (first) => {
    const start: State = { here: ["small"], uses: "small", wish: null };
    const sequences = sequencesOf(2).map((rest) => [first, ...rest]);
    expect(await allWrong(start, sequences, false)).toEqual([]);
  }, 180_000);

  it.each(FIRST)("also when a small brain comes before the better one: %s", async (first) => {
    const start: State = { here: [], uses: "auto", wish: null };
    const sequences = sequencesOf(2).map((rest) => [first, ...rest]);
    expect(await allWrong(start, sequences, true)).toEqual([]);
  }, 180_000);

  it("also after an event that finds nothing on its way", async () => {
    const start: State = { here: ["small"], uses: "small", wish: null };
    expect(await allWrong(start, sequencesOf(2), false)).toEqual([]);
    expect(await allWrong({ ...start, here: [], uses: "auto" }, sequencesOf(2), true)).toEqual([]);
  }, 180_000);
});
