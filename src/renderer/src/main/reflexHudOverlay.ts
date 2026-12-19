import type { AichanBridge } from "../../../shared/ipc.ts";
import type { ReflexHudOverlayPayload } from "../../../shared/v75RealtimeReflexIpc.ts";

/**
 * Phase v7.5 Stage Real-Time Reflex HUD Latency Overlay (`src/renderer/src/main/reflexHudOverlay.ts`).
 *
 * Renders a compact, click-safe telemetry overlay on the companion Stage window displaying:
 * - System-0 / System-1 cadence (Hz) and P2A p50 / p95 / p99 ms
 * - Active `ExplicitUserIntentLease` or `ANTICHEAT_HID_LOCKED` badge
 * - Fail-safe 1-click **E-Stop** button
 *
 * Strictly uses `document.createElement` & `textContent` (zero unsafe HTML sinks).
 */
export interface ReflexHudOverlayHandle {
  update(payload: ReflexHudOverlayPayload): void;
  dispose(): void;
}

export function mountReflexHudOverlay(
  bridge: Pick<AichanBridge, "reflexHud">,
  doc: Document = document,
): ReflexHudOverlayHandle | null {
  const host = doc.getElementById("reflex-hud-overlay");
  if (!host) return null;

  const badge = doc.createElement("span");
  badge.id = "reflex-hud-status-badge";
  badge.className = "reflex-hud-badge";
  badge.textContent = "Reflex Ready";

  const metrics = doc.createElement("span");
  metrics.id = "reflex-hud-metrics";
  metrics.className = "reflex-hud-metrics";
  metrics.textContent = "S0 0 Hz · P2A -- ms";

  const estopBtn = doc.createElement("button");
  estopBtn.id = "reflex-hud-estop-btn";
  estopBtn.type = "button";
  estopBtn.className = "reflex-hud-estop";
  estopBtn.textContent = "E-Stop";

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
      badge.textContent = "E-STOP ACTIVE";
    } else if (payload.antiCheatHidLocked) {
      badge.textContent = "ANTICHEAT_HID_LOCKED";
    } else if (payload.intentLeaseActive) {
      const app = payload.intentTargetApp ? ` · ${payload.intentTargetApp}` : "";
      badge.textContent = `Lease Active${app}`;
    } else {
      badge.textContent = `S0/S1 Ready (${payload.waylandTakeoverTier})`;
    }

    const p50 = payload.p2aP50Ms > 0 ? payload.p2aP50Ms.toFixed(1) : "--";
    const p95 = payload.p2aP95Ms > 0 ? payload.p2aP95Ms.toFixed(1) : "--";
    const p99 = payload.p2aP99Ms > 0 ? payload.p2aP99Ms.toFixed(1) : "--";
    metrics.textContent = `S0 ${payload.s0CadenceHz}Hz · S1 ${payload.s1CadenceHz}Hz · P2A ${p50}/${p95}/${p99}ms`;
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
          badge.textContent = `E-Stop failed: ${res?.message ?? "unknown error"}`;
          host.dataset["reflexState"] = "estop-error";
          host.hidden = false;
        } else {
          badge.textContent = "E-STOP ACTIVE";
          host.dataset["reflexState"] = "estop";
          host.hidden = false;
        }
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        badge.textContent = `E-Stop failed: ${msg}`;
        host.dataset["reflexState"] = "estop-error";
        host.hidden = false;
      })
      .finally(() => {
        estopPending = false;
        estopBtn.disabled = false;
        estopBtn.textContent = "E-Stop";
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
