import type {
  AichanBridge,
  Senses,
  WebcamPauseReason,
  WebcamPresenceStatus,
} from "../../../shared/ipc.ts";
import { HologramWebcamDriver, type WebcamWorkerPortLike } from "../hologramWebcam.ts";
import type { Stage } from "../stage.ts";

export function webcamPauseMessage(reason: Exclude<WebcamPauseReason, null>): string {
  switch (reason) {
    case "hands-off":
      return "Paused while Hands-Off is active (camera released).";
    case "screen-locked":
      return "Paused while the screen is locked or suspended (camera released).";
    case "game-mode":
      return "Paused during Game Mode (camera released).";
    case "hidden":
      return "Paused while the avatar window is hidden (camera released).";
  }
}

export interface WebcamPresenceDeps {
  bridge: AichanBridge;
  getStage: () => Stage | null;
  getSenses: () => Senses | null;
  getWebcamPausedReason: () => WebcamPauseReason;
  isStageVisible: () => boolean;
  isDocHidden: () => boolean;
  isStageUnloading: () => boolean;
  isWebcamPresenceEnabled: () => boolean;
  isHologramModeEnabled: () => boolean;
  isWebcamResourcePressure: () => boolean;
}

export interface WebcamPresenceManager {
  effectivePauseReason(): WebcamPauseReason;
  isCameraPipelineDesired(): boolean;
  reportStatus(status: WebcamPresenceStatus): void;
  sync(): void;
  disposeDriver(): void;
}

export function createWebcamPresenceManager(deps: WebcamPresenceDeps): WebcamPresenceManager {
  let hologramWebcamDriver: HologramWebcamDriver | null = null;
  let lastReportedWebcamKey = "";
  let webcamActiveDesired = false;

  function ensureHologramWebcamDriver(): HologramWebcamDriver {
    if (!hologramWebcamDriver) {
      hologramWebcamDriver = new HologramWebcamDriver({
        createWorker: (): WebcamWorkerPortLike => {
          const w = new Worker(new URL("../webcamFaceWorker.ts", import.meta.url), {
            type: "module",
          });
          let onMessageHandler: WebcamWorkerPortLike["onmessage"] = null;
          let onErrorHandler: WebcamWorkerPortLike["onerror"] = null;
          return {
            postMessage: (message, transfer) =>
              transfer ? w.postMessage(message, transfer) : w.postMessage(message),
            get onmessage() {
              return onMessageHandler;
            },
            set onmessage(fn) {
              onMessageHandler = fn;
              w.onmessage = fn ? (ev) => fn({ data: ev.data }) : null;
            },
            get onerror() {
              return onErrorHandler;
            },
            set onerror(fn) {
              onErrorHandler = fn;
              w.onerror = fn ? (ev) => fn(ev) : null;
            },
            terminate: () => w.terminate(),
          };
        },
        onnxConsentGranted: false,
      });
    }
    return hologramWebcamDriver;
  }

  function reportStatus(status: WebcamPresenceStatus): void {
    const key = `${status.enabled}|${status.state}|${status.present}|${status.pauseReason ?? ""}|${status.detail}`;
    if (key === lastReportedWebcamKey) return;
    lastReportedWebcamKey = key;
    deps.bridge.reportWebcamStatus?.(status);
  }

  function effectivePauseReason(): WebcamPauseReason {
    if (deps.getSenses()?.handsOff) return "hands-off";
    const reason = deps.getWebcamPausedReason();
    if (reason) return reason;
    if (!deps.isStageVisible() || deps.isDocHidden()) return "hidden";
    return null;
  }

  function isCameraPipelineDesired(): boolean {
    return deps.isWebcamPresenceEnabled() || deps.isHologramModeEnabled();
  }

  function sync(): void {
    if (deps.isStageUnloading()) return;
    const cameraDesired = isCameraPipelineDesired();
    const pauseReason = effectivePauseReason();
    const shouldRun = cameraDesired && pauseReason === null;
    const stage = deps.getStage();
    if (!stage) {
      if (cameraDesired) {
        reportStatus({
          enabled: true,
          state: pauseReason ? "paused" : "unavailable",
          detail: pauseReason ? webcamPauseMessage(pauseReason) : "3D stage is unavailable.",
          present: false,
          pauseReason,
        });
      } else if (lastReportedWebcamKey !== "") {
        reportStatus({
          enabled: false,
          state: "off",
          detail: "Off (RAM-only — zero frames written to disk or uploaded).",
          present: false,
          pauseReason: null,
        });
      }
      return;
    }

    const hologramModeEnabled = deps.isHologramModeEnabled();
    stage.setHologramModeEnabled(hologramModeEnabled && pauseReason === null);
    if (
      hologramModeEnabled &&
      typeof Worker === "function" &&
      typeof stage.getHologramWebcamDriver === "function" &&
      typeof stage.attachHologramWebcamDriver === "function" &&
      !stage.getHologramWebcamDriver()
    ) {
      stage.attachHologramWebcamDriver(ensureHologramWebcamDriver());
    }
    if (hologramWebcamDriver) {
      void hologramWebcamDriver
        .setGuardState({
          handsOff: Boolean(deps.getSenses()?.handsOff),
          gameMode: pauseReason === "game-mode",
          screenLocked: pauseReason === "screen-locked",
          hidden: !deps.isStageVisible() || deps.isDocHidden(),
          resourcePressure: deps.isWebcamResourcePressure(),
        })
        .catch(() => undefined);
    }

    if (shouldRun) {
      if (!webcamActiveDesired) {
        webcamActiveDesired = true;
        void stage.setWebcamPresenceEnabled(true);
      }
      return;
    }

    const currentStageStatus = stage.getWebcamPresenceStatus();
    const wasActive = webcamActiveDesired || currentStageStatus.state !== "off";
    webcamActiveDesired = false;

    if (cameraDesired && pauseReason !== null) {
      const pauseDetail = webcamPauseMessage(pauseReason);
      if (
        wasActive ||
        currentStageStatus.state !== "paused" ||
        currentStageStatus.pauseReason !== pauseReason
      ) {
        void stage.setWebcamPresenceEnabled(false, { pauseReason, pauseDetail });
      }
      reportStatus({
        enabled: true,
        state: "paused",
        detail: pauseDetail,
        present: false,
        pauseReason,
      });
    } else {
      if (wasActive) {
        void stage.setWebcamPresenceEnabled(false);
      }
      if (!cameraDesired && (wasActive || lastReportedWebcamKey !== "")) {
        reportStatus({
          enabled: false,
          state: "off",
          detail: "Off (RAM-only — zero frames written to disk or uploaded).",
          present: false,
          pauseReason: null,
        });
      }
    }
  }

  function disposeDriver(): void {
    webcamActiveDesired = false;
    const closingDriver = hologramWebcamDriver;
    hologramWebcamDriver = null;
    void closingDriver?.dispose().catch(() => undefined);
  }

  return {
    effectivePauseReason,
    isCameraPipelineDesired,
    reportStatus,
    sync,
    disposeDriver,
  };
}
