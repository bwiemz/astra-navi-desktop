import type { SettingsPatch, SettingsView } from "../../../shared/settings.ts";
import { bridge, element, ipcErrorText, stamp } from "./dom.ts";

/** Staying offline, noticing that the internet is gone, and what waited for it. */

export function showOffline(view: SettingsView): void {
  const { offline } = view;
  if (!offline) return;
  element<HTMLInputElement>("offlineForced").checked = offline.forced;
  element<HTMLInputElement>("offlineAutoDetect").checked = offline.autoDetect;
  const status = element("offline-status");
  status.classList.toggle("mcp-badge-ok", offline.online);
  status.classList.toggle("mcp-badge-off", !offline.online);
  const mode = offline.forced ? "Offline, as you chose" : offline.online ? "Online" : "Offline";
  status.textContent = `${mode}${offline.queuedJobs > 0 ? `, ${offline.queuedJobs} waiting` : ""}`;
  element<HTMLButtonElement>("offline-replay-btn").disabled = offline.queuedJobs === 0;
}

export function wireOffline(
  onView: (fresh: SettingsView) => void,
  save: (patch: SettingsPatch) => Promise<boolean>,
): void {
  const forced = element<HTMLInputElement>("offlineForced");
  forced.addEventListener("change", () => void save({ offline: { forced: forced.checked } }));
  const autoDetect = element<HTMLInputElement>("offlineAutoDetect");
  autoDetect.addEventListener(
    "change",
    () => void save({ offline: { autoDetect: autoDetect.checked } }),
  );

  const check = element<HTMLButtonElement>("offline-check-btn");
  check.addEventListener("click", () => {
    check.disabled = true;
    void bridge
      .checkConnectivity()
      .then((res) => {
        onView(res.view);
        stamp(
          !res.state.online
            ? "She is offline"
            : res.state.reachable === false
              ? "The internet did not answer. She still counts as online, because she may not notice it by herself."
              : "The internet answers",
          res.state.reachable === false,
        );
      })
      .catch((error: unknown) => stamp(ipcErrorText(error, "That could not be checked."), true))
      .finally(() => {
        check.disabled = false;
      });
  });

  const replay = element<HTMLButtonElement>("offline-replay-btn");
  replay.addEventListener("click", () => {
    replay.disabled = true;
    void bridge
      .replayOfflineOutbox()
      .then((res) => {
        onView(res.view);
        stamp(
          res.skippedOffline
            ? "She is offline: it still waits"
            : `Sent ${res.replayed}, ${res.remaining} still waiting`,
        );
      })
      .catch((error: unknown) => {
        replay.disabled = false;
        stamp(ipcErrorText(error, "That could not be sent."), true);
      });
  });
}
