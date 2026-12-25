import {
  NO_BRAIN_DOWNLOAD,
  percentHere,
  type ModelDownloadStatusView,
} from "../../../shared/brainDownload.ts";
import { bridge, element, ipcErrorText, problemWords } from "./dom.ts";
import { arrangeNotices } from "./notices.ts";

/**
 * The download of her brain, wherever it was started. The notice above every page, the set-up
 * and the brain page show the same line and the same buttons, all from what the app says about
 * it: nothing here works out a state of its own.
 */

export interface BrainDownload extends ModelDownloadStatusView {
  readonly percent: number;
  /** "34 %, 1.9 of 5.7 GB, about 6 minutes left" */
  readonly line: string;
  readonly arrived: readonly string[];
}

let status: ModelDownloadStatusView = NO_BRAIN_DOWNLOAD;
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

function lineOf(now: ModelDownloadStatusView): string {
  const share = `${percentHere(now)} %, ${gigabytes(now.received)} of ${gigabytes(now.total)}`;
  switch (now.state) {
    case "idle":
      return "";
    case "ready":
      return "It is here and checked.";
    case "verifying":
      return "It is here. She checks that nothing in it was changed.";
    case "paused":
      return `Paused at ${share}. What is here is kept.`;
    case "error": {
      const error = new Error(now.error ?? "");
      return `It stopped at ${share}. ${ipcErrorText(error, problemWords(error)?.sentence ?? "Try again: it goes on where it stopped.")}`;
    }
    default:
      return [share, timeLeft(now.etaSeconds)].filter(Boolean).join(", ");
  }
}

export function downloadNow(): BrainDownload {
  return {
    ...status,
    label: status.label || "her brain",
    percent: status.state === "ready" ? 100 : percentHere(status),
    line: lineOf(status),
    arrived: status.arrived ?? (status.state === "ready" ? [status.tier] : []),
  };
}

const waits = ({ state }: ModelDownloadStatusView): boolean =>
  state === "paused" || state === "error";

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
        ? "She can talk already. Another brain is on its way"
        : "Downloading her brain";
  }
}

function draw(): void {
  const now = downloadNow();
  const again = waits(now);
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
    element(`${part}-stop`).hidden = !again;
    const button = element<HTMLButtonElement>(`${part}-toggle`);
    button.hidden = now.state === "ready" || now.state === "verifying";
    button.textContent = now.state === "error" ? "Try again" : again ? "Go on" : "Pause";
  }
  arrangeNotices();
  for (const listener of listeners) listener(now);
}

export function showDownload(now: ModelDownloadStatusView): void {
  const before = downloadNow();
  const usedBefore = status.uses;
  status = now;
  draw();
  // A brain that arrived may be the one she uses from now on.
  const changedOver = usedBefore !== undefined && now.uses !== usedBefore;
  if (downloadNow().arrived.length > before.arrived.length || changedOver) readAgain();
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
  const asked = waits(status) ? bridge.resumeBrainDownload() : bridge.pauseBrainDownload();
  asked.then(showDownload).catch(sayWhy);
}

function giveUp(): void {
  bridge
    .cancelBrainDownload()
    .then((now) => {
      showDownload(now);
      readAgain();
    })
    .catch(sayWhy);
}

export function wireDownloads(reload: () => void): void {
  readAgain = reload;
  element<HTMLButtonElement>("wiz-dl-toggle").addEventListener("click", pauseOrGoOn);
  element<HTMLButtonElement>("banner-dl-toggle").addEventListener("click", pauseOrGoOn);
  element<HTMLButtonElement>("wiz-dl-stop").addEventListener("click", giveUp);
  element<HTMLButtonElement>("banner-dl-stop").addEventListener("click", giveUp);
  element<HTMLButtonElement>("banner-dl-preview").addEventListener("click", () =>
    bridge.previewAvatarWindow(),
  );
  bridge.onDownloadProgress(showDownload);
  bridge.downloadStatus().then(showDownload, sayWhy);
}

/** Fetches one brain, or a small one first so that she can talk while the other one comes. */
export async function fetchBrain(tier: string, smallFirst = false): Promise<void> {
  if (smallFirst && bridge.onboardingShipping) {
    await bridge.onboardingShipping.twoStageStart({ primaryTier: tier });
  } else await bridge.downloadBrain(tier);
  showDownload(await bridge.downloadStatus());
  // Which brain she waits for is new, whether or not another one answers meanwhile.
  readAgain();
}
