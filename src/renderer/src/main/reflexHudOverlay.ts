import type { AichanBridge } from "../../../shared/ipc.ts";
import type { ReflexHudOverlayPayload } from "../../../shared/v75RealtimeReflexIpc.ts";

/**
 * Phase v7.5 Stage Real-Time Reflex HUD Latency Overlay (`src/renderer/src/main/reflexHudOverlay.ts`).
 *
 * A small plate beside her, only while she can move the mouse and the keys by herself:
 * - what she may do now: an active `ExplicitUserIntentLease`, or nothing (`ANTICHEAT_HID_LOCKED`,
 *   emergency stop)
 * - how fast she reacts; the System-0 / System-1 cadence and P2A percentiles are in its title
 * - the button that stops her at once
 *
 * Strictly uses `document.createElement` & `textContent` (zero unsafe HTML sinks).
 */
export interface ReflexHudOverlayHandle {
  update(payload: ReflexHudOverlayPayload): void;
  dispose(): void;
}

const STOP = "Stop now";
const STOPPED = "Stopped. She leaves the mouse and the keys alone.";

export function mountReflexHudOverlay(
  bridge: Pick<AichanBridge, "reflexHud">,
  doc: Document = document,
): ReflexHudOverlayHandle | null {
  const host = doc.getElementById("reflex-hud-overlay");
  if (!host) return null;

  const badge = doc.createElement("span");
  badge.id = "reflex-hud-status-badge";
  badge.className = "reflex-hud-badge";
  badge.textContent = "Quick reactions are ready";

  const metrics = doc.createElement("span");
  metrics.id = "reflex-hud-metrics";
  metrics.className = "reflex-hud-metrics";

  const estopBtn = doc.createElement("button");
  estopBtn.id = "reflex-hud-estop-btn";
  estopBtn.type = "button";
  estopBtn.className = "reflex-hud-estop";
  estopBtn.textContent = STOP;

  host.replaceChildren(badge, metrics, estopBtn);

  const update = (payload: ReflexHudOverlayPayload): void => {
    const shouldShow =
      payload.visible &&
      (payload.estopActive ||
        payload.antiCheatHidLocked ||
        payload.intentLeaseActive ||
        payload.p2aP50Ms > 0);
    host.hidden = !shouldShow;
    host.dataset["reflexState"] = payload.estopActive
      ? "estop"
      : payload.antiCheatHidLocked
        ? "anticheat-locked"
        : payload.intentLeaseActive
          ? "lease-active"
          : "idle";

    if (payload.estopActive) {
      badge.textContent = STOPPED;
    } else if (payload.antiCheatHidLocked) {
      badge.textContent = "Off while a protected game runs";
    } else if (payload.intentLeaseActive) {
      const app = payload.intentTargetApp ? ` in ${payload.intentTargetApp}` : "";
      badge.textContent = `She may use the mouse and the keys${app}`;
    } else {
      badge.textContent = "Quick reactions are ready";
    }

    const p50 = payload.p2aP50Ms > 0 ? payload.p2aP50Ms.toFixed(1) : "--";
    const p95 = payload.p2aP95Ms > 0 ? payload.p2aP95Ms.toFixed(1) : "--";
    const p99 = payload.p2aP99Ms > 0 ? payload.p2aP99Ms.toFixed(1) : "--";
    metrics.textContent = payload.p2aP50Ms > 0 ? `reacts in ${Math.round(payload.p2aP50Ms)} ms` : "";
    metrics.title = `${payload.waylandTakeoverTier} · S0 ${payload.s0CadenceHz}Hz · S1 ${payload.s1CadenceHz}Hz · P2A ${p50}/${p95}/${p99}ms`;
  };

  let estopPending = false;
  const onEstopClick = (): void => {
    const estop = bridge.reflexHud?.estop;
    if (!estop || estopPending) return;
    estopPending = true;
    estopBtn.disabled = true;
    estopBtn.textContent = "Stopping…";
    void Promise.resolve(estop("stage_hud_estop_click"))
      .then((res) => {
        if (!res || res.ok !== true) {
          badge.textContent = `That did not stop her: ${res?.message ?? "unknown error"}`;
          host.dataset["reflexState"] = "estop-error";
          host.hidden = false;
        } else {
          badge.textContent = STOPPED;
          host.dataset["reflexState"] = "estop";
          host.hidden = false;
        }
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        badge.textContent = `That did not stop her: ${msg}`;
        host.dataset["reflexState"] = "estop-error";
        host.hidden = false;
      })
      .finally(() => {
        estopPending = false;
        estopBtn.disabled = false;
        estopBtn.textContent = STOP;
      });
  };
  estopBtn.addEventListener("click", onEstopClick);

  const unsubscribe = bridge.reflexHud?.onTelemetry(update) ?? null;

  return {
    update,
    dispose: () => {
      estopBtn.removeEventListener("click", onEstopClick);
      unsubscribe?.();
      host.hidden = true;
    },
  };
}
