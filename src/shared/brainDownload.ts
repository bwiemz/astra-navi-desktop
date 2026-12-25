import { ACTION_WORDS, machineTextWords, type FailureWords } from "./plainWords.ts";

/**
 * The download of her brain as its one owner (`core/engine/brainDownloads.ts`) knows it. The
 * set-up, the brain page, the companion window and the command line all show this, and no page
 * works it out for itself.
 */
export interface ModelDownloadStatusView {
  /** "idle": nothing was asked for, or he gave it up. "error": it stopped, and `error` says why. */
  state: "idle" | "downloading" | "paused" | "verifying" | "ready" | "error";
  /** The brain on its way, by the name it is chosen by: "auto", "small", "standard", … */
  tier: string;
  label: string;
  received: number;
  total: number;
  bytesPerSec: number;
  etaSeconds: number | null;
  freeDiskBytes: number | null;
  requiredBytes: number;
  error: string | null;
  /** Another brain is here and answers him until this one takes over. */
  talksAlready?: boolean;
  /** The better brain that is fetched right after this one. */
  followedBy?: string | null;
  /** The brains that arrived since the app was started. */
  arrived?: readonly string[];
  /** The brain she is set to use now. It changes by itself once the one she waited for is here. */
  uses?: string;
}

/** Told by the daemon to every attached page and program, each time the download gets on. */
export const BRAIN_DOWNLOAD_EVENT = "model:brain:progress";

/** What can be asked about the download: over the daemon's socket each is `model.brain.<name>`. */
export const BRAIN_DOWNLOAD_ACTIONS = ["status", "download", "pause", "resume", "cancel"] as const;
export type BrainDownloadAction = (typeof BRAIN_DOWNLOAD_ACTIONS)[number];

/** What goes with "download": which brain, and whether the small one comes first. */
export interface BrainDownloadRequest {
  tier?: string;
  sooner?: boolean;
}

/** Nothing was asked for, and nothing is known: also what stands while her engine is not up. */
export const NO_BRAIN_DOWNLOAD: ModelDownloadStatusView = {
  state: "idle",
  tier: "",
  label: "",
  received: 0,
  total: 0,
  bytesPerSec: 0,
  etaSeconds: null,
  freeDiskBytes: null,
  requiredBytes: 0,
  error: null,
};

/** Whole percent, and 100 only when all of it is here. */
export function percentHere({ received, total }: { received: number; total: number }): number {
  if (total <= 0) return 0;
  return Math.min(received >= total ? 100 : 99, Math.round((received / total) * 100));
}

export function gigabytes(bytes: number): string {
  const gb = bytes / 1e9;
  return `${gb >= 10 ? Math.round(gb) : gb.toFixed(1)} GB`;
}

/** Why it stopped by itself, in one sentence. */
export function whyItStopped(download: ModelDownloadStatusView): string {
  const { error, freeDiskBytes: free, requiredBytes } = download;
  if (free !== null && free < requiredBytes) {
    return `Not enough space: ${gigabytes(free)} free, it needs ${gigabytes(requiredBytes)}.`;
  }
  return machineTextWords(error ?? "")?.sentence ?? (error || "It goes on where it stopped.");
}

/** What her own window shows of it, while it is under way or waits for him. */
export interface ComingBrain {
  label: string;
  /** From 0 to 1. */
  progress: number | null;
  /** Nothing comes in until he goes on: he paused it, or it stopped by itself. */
  halted?: "paused" | "stopped";
  /** Another brain answers him meanwhile. */
  talksAlready?: boolean;
}

export function comingBrain(download: ModelDownloadStatusView): ComingBrain | null {
  const { state, label, received, total, talksAlready } = download;
  if (state === "idle" || state === "ready") return null;
  return {
    label,
    progress: total > 0 ? received / total : null,
    ...(state === "paused" ? { halted: "paused" } : state === "error" ? { halted: "stopped" } : {}),
    ...(talksAlready ? { talksAlready } : {}),
  };
}

/** The button that goes on with a download that waits. */
export const GO_ON_WITH_DOWNLOAD = "Go on with the download";

/**
 * What a message gets while no brain is on this PC: how far hers is, and the one thing that
 * helps. The download itself is only ever started by him.
 */
export function brainNotHereWords(download: ModelDownloadStatusView): FailureWords {
  const share = `${percentHere(download)} %`;
  switch (download.state) {
    case "downloading":
      return {
        name: "Her brain is on its way",
        sentence: `Her brain is still on its way: ${share} is here.`,
        suggestion: "Try again when all of it is here.",
        button: ACTION_WORDS.tryAgain,
      };
    case "verifying":
      return {
        name: "Her brain is on its way",
        sentence: "Her brain is here and is being checked.",
        suggestion: "Try again in a moment.",
        button: ACTION_WORDS.tryAgain,
      };
    case "paused":
      return {
        name: "The download is paused",
        sentence: `Her brain is not all here yet: its download is paused at ${share}.`,
        suggestion: "Go on with it. What is here is kept.",
        button: GO_ON_WITH_DOWNLOAD,
      };
    case "error":
      return {
        name: "The download stopped",
        sentence: `Her brain is not all here yet: its download stopped at ${share}.`,
        suggestion: "Go on with it. It takes up where it stopped.",
        button: GO_ON_WITH_DOWNLOAD,
      };
    default:
      return {
        name: "No brain yet",
        sentence: "Her brain is not on this PC yet, so she cannot answer.",
        suggestion: "Choose one in her settings. It is downloaded once.",
        button: "Choose a brain",
      };
  }
}
