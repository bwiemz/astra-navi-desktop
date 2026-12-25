import type { SettingsPatch, SettingsView } from "../../../shared/settings.ts";
import { bridge, element, ipcErrorText, stamp } from "./dom.ts";

/** How she reads the screen: the projector beside her brain, or a server of your own. */

function formatMiB(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export function showVision(view: SettingsView): void {
  const vision = view.vision;
  element<HTMLInputElement>("nativeVision").checked = vision.nativeVision;

  const groundingTierEl = document.getElementById("groundingTier") as HTMLSelectElement | null;
  if (groundingTierEl && document.activeElement !== groundingTierEl) {
    groundingTierEl.value = vision.groundingTier ?? "brain-mmproj-2pass";
  }

  const serverPath = element<HTMLInputElement>("llamaServerPath");
  if (document.activeElement !== serverPath) serverPath.value = vision.llamaServerPath;

  const endpoint = element<HTMLInputElement>("visionEndpoint");
  if (document.activeElement !== endpoint) endpoint.value = vision.visionEndpoint;

  const badge = element("vision-badge");
  if (!vision.nativeVision) {
    badge.textContent = "Disabled (Florence-2 fallback)";
    badge.className = "mcp-badge mcp-badge-off";
  } else if (vision.available) {
    badge.textContent =
      vision.mode === "loopback-endpoint"
        ? "Ready · Loopback endpoint"
        : "Ready · Managed llama-server";
    badge.className = "mcp-badge mcp-badge-ok";
  } else {
    badge.textContent = "Fallback · Florence-2 + OCR";
    badge.className = "mcp-badge mcp-badge-off";
  }

  element("vision-status").textContent = vision.reason;

  const dlBtn = element<HTMLButtonElement>("vision-download-mmproj");
  const wantsUpgrade =
    vision.nativeVision &&
    vision.upgradeAvailable === true &&
    vision.upgradeLabel !== null &&
    vision.upgradeLabel !== undefined &&
    vision.mode !== "loopback-endpoint";
  const canDownloadMmproj =
    vision.nativeVision &&
    vision.mode !== "loopback-endpoint" &&
    (wantsUpgrade || (!vision.mmprojReady && vision.mmprojFileName !== null));
  dlBtn.hidden = !canDownloadMmproj;
  if (wantsUpgrade && vision.upgradeLabel) {
    const sizeText =
      vision.upgradeBytes !== null && vision.upgradeBytes !== undefined
        ? ` (${formatMiB(vision.upgradeBytes)})`
        : "";
    dlBtn.textContent = `Switch to ${vision.upgradeLabel}${sizeText}`;
  } else if (canDownloadMmproj && vision.mmprojFileName) {
    const sizeText =
      vision.mmprojSizeBytes !== null ? ` (${formatMiB(vision.mmprojSizeBytes)})` : "";
    dlBtn.textContent = `Download ${vision.mmprojFileName}${sizeText}`;
  }
}

export function wireVision(
  onView: (fresh: SettingsView) => void,
  save: (patch: SettingsPatch) => Promise<boolean>,
): void {
  element<HTMLInputElement>("nativeVision").addEventListener("change", (event) => {
    void save({ nativeVision: (event.target as HTMLInputElement).checked });
  });
  const groundingTierSelect = document.getElementById("groundingTier") as HTMLSelectElement | null;
  groundingTierSelect?.addEventListener("change", (event) => {
    const tier = (event.target as HTMLSelectElement).value as
      | "brain-mmproj-2pass"
      | "gta1-7b"
      | "ui-tars-1.5-7b";
    void save({ groundingTier: tier });
  });
  element<HTMLInputElement>("llamaServerPath").addEventListener("change", (event) => {
    void save({ llamaServerPath: (event.target as HTMLInputElement).value.trim() });
  });
  element<HTMLInputElement>("visionEndpoint").addEventListener("change", (event) => {
    void save({ visionEndpoint: (event.target as HTMLInputElement).value.trim() });
  });

  const dlMmprojBtn = element<HTMLButtonElement>("vision-download-mmproj");
  dlMmprojBtn.addEventListener("click", () => {
    dlMmprojBtn.disabled = true;
    element("vision-status").textContent = "Downloading vision projector (mmproj)…";
    void bridge
      .downloadVisionMmproj()
      .then((res) => {
        onView(res.view);
        if (res.ok) {
          stamp("Vision projector ready");
        } else {
          element("vision-status").textContent = res.error;
          stamp("Download failed", true);
        }
      })
      .catch((error: unknown) => {
        element("vision-status").textContent = ipcErrorText(error, "Could not download vision projector.");
        stamp("Download failed", true);
      })
      .finally(() => {
        dlMmprojBtn.disabled = false;
      });
  });
}
