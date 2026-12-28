import type {
  LiveSubtitlesStatus,
  PerchStatus,
  WebcamPresenceStatus,
} from "../../../shared/ipc.ts";
import type { SettingsView } from "../../../shared/settings.ts";

/**
 * The lines under the webcam, hologram, window sitting and subtitle switches. The app sends
 * their state by itself; a line is on a page that may not have been opened yet, and is then
 * written from the view when that page is.
 */

let view: SettingsView | null = null;

/** Nothing is looked at or listened to: the switch says so, the line is empty. */
const OFF = ["", "off", false] as const;

function write(id: string, text: string, state: string, failed: boolean): void {
  const line = document.getElementById(id);
  if (!line) return;
  line.textContent = text;
  line.dataset["state"] = state;
  line.classList.toggle("failed", failed);
}

function drawSubtitles(status: LiveSubtitlesStatus | undefined): void {
  if (!status || !view?.liveSubtitles?.enabled) {
    write("liveSubtitles-status", ...OFF);
    return;
  }
  const failed =
    status.state === "model-missing" || status.state === "unavailable" || status.state === "error";
  write("liveSubtitles-status", status.detail, status.state, failed);
}

function drawPerch(status: PerchStatus | undefined): void {
  if (!status || !view?.windowPerching) {
    write("windowPerching-status", ...OFF);
    return;
  }
  write("windowPerching-status", status.detail, status.state, status.state === "unsupported");
}

function drawWebcam(status: WebcamPresenceStatus | undefined): void {
  if (!status || !view) return;
  const failed =
    status.state === "unavailable" || status.state === "denied" || status.state === "error";
  if (view.webcamPresence) {
    write("webcamPresence-status", status.detail, status.state, failed);
  } else if (view.hologramMode && status.state !== "off") {
    write(
      "webcamPresence-status",
      `In use for the hologram. ${status.detail}`,
      status.state,
      failed,
    );
  } else {
    write("webcamPresence-status", ...OFF);
  }
  if (view.hologramMode) write("hologramMode-status", status.detail, status.state, failed);
  else write("hologramMode-status", ...OFF);
}

export function showLiveStatus(now: SettingsView): void {
  view = now;
  drawSubtitles(now.liveSubtitlesStatus);
  drawPerch(now.windowPerchingStatus);
  drawWebcam(now.webcamPresenceStatus);
}

/** What the app sent is kept with the view, for a page that is opened after it. */
export function onWebcam(status: WebcamPresenceStatus): void {
  if (view) view = { ...view, webcamPresenceStatus: status };
  drawWebcam(status);
}

export function onPerch(status: PerchStatus): void {
  if (view) view = { ...view, windowPerchingStatus: status };
  drawPerch(status);
}

export function onSubtitles(status: LiveSubtitlesStatus): void {
  if (view) view = { ...view, liveSubtitlesStatus: status };
  drawSubtitles(status);
}

/** Draws the lines of a page that was just opened. */
export function drawLiveStatus(): void {
  if (view) showLiveStatus(view);
}
