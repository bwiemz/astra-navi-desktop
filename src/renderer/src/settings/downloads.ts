import type { TwoStageOnboardingSnapshot } from "../../../core/twoStageOnboarding.ts";
import type { ModelDownloadStatusView } from "../../../shared/settings.ts";
import { bridge, element, ipcErrorText, problemWords } from "./dom.ts";
import { arrangeNotices } from "./notices.ts";

/**
 * The download of her brain, wherever it was started: by the set-up or on the brain page, as
 * one file or as a small brain first and the larger one after it. The notice above every page,
 * the set-up and the brain page show the same line and the same button.
 */

type State = ModelDownloadStatusView["state"];

export interface BrainDownload {
  readonly state: State;
  /** Which brain is on its way: "small", "standard", … */
  readonly tier: string;
  readonly label: string;
  readonly percent: number;
  /** "34 %, 1.9 of 5.7 GB, about 6 minutes left" */
  readonly line: string;
  /** A small brain is in use while this larger one comes. */
  readonly talksAlready: boolean;
  /** The better brain that is fetched after this one, or null. */
  readonly followedBy: string | null;
  /** The brains that arrived since the app was started. */
  readonly arrived: readonly string[];
}

let single: ModelDownloadStatusView | null = null;
let twoSteps: TwoStageOnboardingSnapshot | null = null;
const listeners = new Set<(now: BrainDownload) => void>();
/** Reads the settings again: which brain she uses, and which one she will change over to. */
let readAgain: () => void = () => undefined;

export function gigabytes(bytes: number): string {
  const gb = bytes / 1e9;
  return `${gb >= 10 ? Math.round(gb) : gb.toFixed(1)} GB`;
}

/** Only from a speed that was measured during this download. */
function timeLeft(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 90) return "about a minute left";
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `about ${minutes} minutes left`;
  return `about ${Math.round(minutes / 60)} hours left`;
}

function lineOf(
  state: State,
  part: { received: number; total: number; eta: number | null; error: string | null },
): string {
  const percent = part.total > 0 ? Math.round((part.received / part.total) * 100) : 0;
  const share = `${percent} %, ${gigabytes(part.received)} of ${gigabytes(part.total)}`;
  switch (state) {
    case "idle":
      return "";
    case "ready":
      return "It is here and checked.";
    case "verifying":
      return "It is here. She checks that nothing in it was changed.";
    case "paused":
      return `Paused at ${share}. What is here is kept.`;
    case "error": {
      const error = new Error(part.error ?? "");
      return `It stopped at ${share}. ${ipcErrorText(error, problemWords(error)?.sentence ?? "Try again: it goes on where it stopped.")}`;
    }
    default:
      return [share, timeLeft(part.eta)].filter(Boolean).join(", ");
  }
}

const RUNNING: ReadonlySet<string> = new Set([
  "stage1-downloading",
  "stage1-ready-stage2-downloading",
  "queued-hotswap",
  "downloading",
  "verifying",
]);
const WAITING: ReadonlySet<string> = new Set(["paused", "error"]);

/** The two-part download is the one to show, unless it waits while a single one is running. */
const inTwoSteps = (): boolean =>
  twoSteps !== null &&
  (RUNNING.has(twoSteps.state) ||
    (WAITING.has(twoSteps.state) && !RUNNING.has(single?.state ?? "idle")));

function arrivedBrains(): string[] {
  const parts = [twoSteps?.stage1, twoSteps?.stage2]
    .filter((part) => part?.phase === "ready")
    .map((part) => part?.artifact.id ?? "");
  return single?.state === "ready" ? [...parts, single.tier] : parts;
}

/** The two-part download while there is one, else the engine's own. */
export function downloadNow(): BrainDownload {
  const arrived = arrivedBrains();
  if (twoSteps && inTwoSteps()) {
    const first = twoSteps.stage1?.phase !== "ready";
    const part = first ? twoSteps.stage1 : twoSteps.stage2;
    const state: State =
      twoSteps.state === "paused"
        ? "paused"
        : twoSteps.state === "error"
          ? "error"
          : twoSteps.state === "queued-hotswap" || part?.phase === "verifying"
            ? "verifying"
            : "downloading";
    const received = part?.receivedBytes ?? 0;
    const total = part?.totalBytes ?? 0;
    return {
      state,
      tier: part?.artifact.id ?? "small",
      label: part?.artifact.label ?? "her brain",
      percent: total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0,
      line: lineOf(state, { received, total, eta: part?.etaSeconds ?? null, error: twoSteps.error }),
      talksAlready: !first,
      followedBy: first ? (twoSteps.stage2?.artifact.id ?? null) : null,
      arrived,
    };
  }
  const better = twoSteps?.stage2;
  if ((single?.state ?? "idle") === "idle" && better?.phase === "ready") {
    return {
      state: "ready",
      tier: better.artifact.id,
      label: better.artifact.label,
      percent: 100,
      line: lineOf("ready", { received: 0, total: 0, eta: null, error: null }),
      talksAlready: false,
      followedBy: null,
      arrived,
    };
  }
  const state = single?.state ?? "idle";
  const received = single?.received ?? 0;
  const total = single?.total ?? 0;
  return {
    state,
    tier: single?.tier ?? "",
    label: single?.label || "her brain",
    percent:
      state === "ready"
        ? 100
        : total > 0
          ? Math.min(100, Math.round((received / total) * 100))
          : 0,
    line: lineOf(state, {
      received,
      total,
      eta: single?.etaSeconds ?? null,
      error: single?.error ?? null,
    }),
    talksAlready: false,
    followedBy: null,
    arrived,
  };
}

function titleOf(now: BrainDownload): string {
  switch (now.state) {
    case "paused":
      return "Download paused";
    case "error":
      return "Download stopped";
    case "ready":
      return "Her brain is here";
    default:
      return now.talksAlready
        ? "She can talk already. A better brain is on its way"
        : "Downloading her brain";
  }
}

function draw(): void {
  const now = downloadNow();
  const again = now.state === "paused" || now.state === "error";
  for (const [box, title, part] of [
    ["download-banner", "banner-dl-title", "banner-dl"],
    ["wiz-download-box", "wiz-dl-label", "wiz-dl"],
  ] as const) {
    element(box).hidden =
      now.state === "idle" || (now.state === "ready" && box === "download-banner");
    if (now.state === "idle") continue;
    element(title).textContent = titleOf(now);
    element<HTMLProgressElement>(`${part}-bar`).value = now.percent;
    element(`${part}-stats`).textContent = now.line;
    // Only the two-part download can be given up for good; the engine keeps its own.
    element(`${part}-stop`).hidden = !again || !inTwoSteps();
    const button = element<HTMLButtonElement>(`${part}-toggle`);
    button.hidden = now.state === "ready" || now.state === "verifying";
    button.textContent = now.state === "error" ? "Try again" : again ? "Go on" : "Pause";
  }
  arrangeNotices();
  for (const listener of listeners) listener(now);
}

/** Draws what is new. A brain that arrived may be the one she uses from now on. */
function note(change: () => void): void {
  const known = arrivedBrains().length;
  change();
  draw();
  if (arrivedBrains().length > known) readAgain();
}

export function showDownload(status: ModelDownloadStatusView): void {
  note(() => {
    single = status;
  });
}

export function showTwoSteps(snapshot: TwoStageOnboardingSnapshot): void {
  note(() => {
    twoSteps = snapshot;
  });
}

/** Tells the listener now, and each time the download gets on. */
export function onDownload(listener: (now: BrainDownload) => void): void {
  listeners.add(listener);
  listener(downloadNow());
}

/** Said beside both sets of buttons: either may have been the one pressed. */
function sayWhy(error: unknown): void {
  const why = ipcErrorText(error, "The download did not answer.");
  element("wiz-dl-stats").textContent = why;
  element("banner-dl-stats").textContent = why;
}

/** What the button beside the download does: pause it, go on, or try again. */
export function pauseOrGoOn(): void {
  const { state } = downloadNow();
  const again = state === "paused" || state === "error";
  const steps = bridge.onboardingShipping;
  const asked =
    inTwoSteps() && steps
      ? (again ? steps.twoStageResume() : steps.twoStagePause()).then(showTwoSteps)
      : (again ? bridge.resumeBrainDownload() : bridge.pauseBrainDownload()).then(showDownload);
  asked.catch(sayWhy);
}

function stopForGood(): void {
  bridge.onboardingShipping
    ?.twoStageCancel()
    .then((given) => {
      showTwoSteps(given);
      readAgain();
    })
    .catch(sayWhy);
}

export function wireDownloads(reload: () => void): void {
  readAgain = reload;
  element<HTMLButtonElement>("wiz-dl-toggle").addEventListener("click", pauseOrGoOn);
  element<HTMLButtonElement>("banner-dl-toggle").addEventListener("click", pauseOrGoOn);
  element<HTMLButtonElement>("wiz-dl-stop").addEventListener("click", stopForGood);
  element<HTMLButtonElement>("banner-dl-stop").addEventListener("click", stopForGood);
  element<HTMLButtonElement>("banner-dl-preview").addEventListener("click", () =>
    bridge.previewAvatarWindow(),
  );
  bridge.onDownloadProgress(showDownload);
  bridge.downloadStatus().then(showDownload, (error: unknown) => {
    element("wiz-dl-stats").textContent = ipcErrorText(error, "The download did not answer.");
  });
  const steps = bridge.onboardingShipping;
  if (steps) {
    steps.onTwoStageProgress(showTwoSteps);
    steps.twoStageStatus().then(showTwoSteps, () => undefined);
  }
}

/** Fetches one brain, or a small one first so that she can talk while the other one comes. */
export async function fetchBrain(
  tier: string,
  smallFirst = false,
): Promise<{ readonly view?: Awaited<ReturnType<typeof bridge.downloadBrain>> }> {
  const steps = bridge.onboardingShipping;
  if (smallFirst && steps) {
    showTwoSteps(await steps.twoStageStart({ primaryTier: tier }));
    readAgain();
    return {};
  }
  const view = await bridge.downloadBrain(tier);
  showDownload(await bridge.downloadStatus());
  return { view };
}
