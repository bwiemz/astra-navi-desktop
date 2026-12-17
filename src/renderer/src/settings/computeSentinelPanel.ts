import type { AudioRuntimeTierId } from "../../../core/audioRuntimeTiers.ts";
import type { GpuQuantProfile } from "../../../core/gpuQuantSupport.ts";
import type { SettingsBridge } from "../../../shared/settings.ts";
import type { ComputeSentinelStatusView } from "../../../shared/v62ComputeAudioIpc.ts";
import { ipcErrorText, stamp } from "./dom.ts";

export interface ComputeSentinelPanelHandle {
  refresh(): Promise<void>;
}

/**
 * Interactive Settings controller for the *Compute & Sentinel* panel (Phase v6.2 Track 1).
 * Bridges `computeAudioIpc` channels cleanly through `window.aichanSettings.computeAudio`
 * using strictly safe DOM APIs (`document.createElement` & `textContent`).
 */
export function mountComputeSentinelPanel(
  bridge: Pick<SettingsBridge, "computeAudio">,
  options?: { autoLoad?: boolean },
): ComputeSentinelPanelHandle | null {
  const root = document.getElementById("compute-sentinel-panel");
  const api = bridge.computeAudio;
  if (!root || !api) return null;

  const sentinelBackendBadge = document.getElementById("cs-sentinel-backend-badge");
  const sentinelVramBadge = document.getElementById("cs-sentinel-vram-badge");
  const sentinelKillSwitch = document.getElementById(
    "cs-sentinel-kill-switch",
  ) as HTMLInputElement | null;
  const sentinelStatusEl = document.getElementById("cs-sentinel-status");
  const sentinelBackendsList = document.getElementById("cs-sentinel-backends-list");

  const quantBadge = document.getElementById("cs-quant-badge");
  const quantProfileSelect = document.getElementById(
    "cs-quant-profile",
  ) as HTMLSelectElement | null;
  const quantOptInCheckbox = document.getElementById(
    "cs-quant-optin",
  ) as HTMLInputElement | null;
  const quantProbeBtn = document.getElementById(
    "cs-quant-probe-btn",
  ) as HTMLButtonElement | null;
  const quantApplyBtn = document.getElementById(
    "cs-quant-apply-btn",
  ) as HTMLButtonElement | null;
  const quantStatusEl = document.getElementById("cs-quant-status");

  const audioActiveBadge = document.getElementById("cs-audio-active-badge");
  const audioTierSelect = document.getElementById("cs-audio-tier") as HTMLSelectElement | null;
  const audioEndpointInput = document.getElementById(
    "cs-audio-endpoint",
  ) as HTMLInputElement | null;
  const audioConsentCcBy40 = document.getElementById(
    "cs-audio-consent-ccby40",
  ) as HTMLInputElement | null;
  const audioConsentNvidia = document.getElementById(
    "cs-audio-consent-nvidia",
  ) as HTMLInputElement | null;
  const audioApplyBtn = document.getElementById(
    "cs-audio-apply-btn",
  ) as HTMLButtonElement | null;
  const audioStatusEl = document.getElementById("cs-audio-status");
  const audioCatalogList = document.getElementById("cs-audio-catalog-list");

  let currentStatus: ComputeSentinelStatusView | null = null;

  const renderStatus = (view: ComputeSentinelStatusView, note?: { text: string; error?: boolean }): void => {
    currentStatus = view;

    // 1. Sentinel section
    const s = view.sentinel;
    if (sentinelBackendBadge) {
      sentinelBackendBadge.textContent = s.killSwitchEngaged
        ? `Backend: ${s.activeHardwareClass} (${s.activeBackend}) · HALTED`
        : `Backend: ${s.activeHardwareClass} (${s.activeBackend})`;
      sentinelBackendBadge.classList.toggle("mcp-badge-on", !s.killSwitchEngaged);
      sentinelBackendBadge.classList.toggle("mcp-badge-off", s.killSwitchEngaged);
    }
    if (sentinelVramBadge) {
      sentinelVramBadge.textContent = s.vramBadgeText;
      sentinelVramBadge.dataset["vramBytes"] = String(s.vramBytesAllocated);
    }
    if (sentinelKillSwitch) {
      sentinelKillSwitch.checked = s.killSwitchEngaged;
    }
    if (sentinelStatusEl) {
      sentinelStatusEl.textContent = s.killSwitchEngaged
        ? `Sentinel Kill Switch ENGAGED (${s.killSwitchReason ?? "manual user stop"}) · ${s.vramBadgeText}.`
        : `Sentinel active on ${s.activeHardwareClass} (${s.activeBackend}) · ${s.vramBadgeText} · 0 MB bundled installer overhead.`;
      sentinelStatusEl.classList.toggle("failed", s.killSwitchTripped);
    }
    if (sentinelBackendsList) {
      sentinelBackendsList.replaceChildren(
        ...s.supportedBackends.map((backend) => {
          const li = document.createElement("li");
          const strong = document.createElement("strong");
          strong.textContent = backend.label;
          const meta = document.createElement("span");
          meta.className = "why";
          meta.textContent = ` · ${backend.license} · 0 MiB VRAM · 0 MB installer bloat · ${backend.platforms.join("/")}`;
          li.append(strong, meta);
          return li;
        }),
      );
    }

    // 2. Blackwell sm_120a Quant section
    const q = view.quant;
    if (quantBadge) {
      const smTag = q.sm120aBinaryVerified
        ? `sm_120a (${q.sm120aSliceCount} cubins)`
        : q.probed
          ? "no sm_120a"
          : "unprobed";
      quantBadge.textContent = `Effective: ${q.effectiveQuant} · ${smTag}`;
      quantBadge.dataset["effectiveQuant"] = q.effectiveQuant;
      quantBadge.classList.toggle("mcp-badge-on", q.effectiveQuant === "Q4_K_M" || !q.fallbackOccurred);
      quantBadge.classList.toggle("mcp-badge-off", q.fallbackOccurred);
    }
    if (quantProfileSelect) {
      quantProfileSelect.value = q.preferredQuant;
    }
    if (quantOptInCheckbox) {
      quantOptInCheckbox.checked = q.experimentalFp4OptIn;
    }
    if (quantStatusEl) {
      const gpuLabel = q.gpuName ? `${q.gpuName} · ` : "";
      quantStatusEl.textContent = `${gpuLabel}${q.reason}`;
      quantStatusEl.classList.toggle("failed", q.fallbackOccurred && q.preferredQuant !== "Q4_K_M");
    }

    // 3. 3-Tier Audio & BYO License Consent section
    const a = view.audio.snapshot;
    if (audioActiveBadge) {
      audioActiveBadge.textContent = `Tier ${a.activeDescriptor.tierLevel}: ${a.activeDescriptor.label} (${a.activeDescriptor.spdxLicense})`;
      audioActiveBadge.dataset["activeTier"] = a.activeTier;
    }
    if (audioTierSelect) {
      audioTierSelect.value = a.activeTier;
    }
    if (audioConsentCcBy40) {
      audioConsentCcBy40.checked = a.consents.ccBy40Accepted;
    }
    if (audioConsentNvidia) {
      audioConsentNvidia.checked = a.consents.nvidiaOpenModelAccepted;
    }
    if (audioStatusEl) {
      const statusText = note ? note.text : a.lastDecisionReason;
      audioStatusEl.textContent = statusText;
      audioStatusEl.classList.toggle("failed", Boolean(note?.error));
    }
    if (audioCatalogList) {
      const retiredLine = document.createElement("li");
      const retiredStrong = document.createElement("strong");
      retiredStrong.textContent = "Local simulated block-diffusion retired:";
      const retiredMeta = document.createElement("span");
      retiredMeta.className = "why";
      retiredMeta.textContent =
        " Zero local bundled dLLM; SGLang LLaDA 2.0 is opt-in BYO Enterprise LAN only.";
      retiredLine.append(retiredStrong, retiredMeta);

      const tierItems = a.catalog.map((desc) => {
        const li = document.createElement("li");
        const strong = document.createElement("strong");
        strong.textContent = `Tier ${desc.tierLevel} — ${desc.label}`;
        const meta = document.createElement("span");
        meta.className = "why";
        const activeMark = desc.id === a.activeTier ? " [ACTIVE]" : "";
        const osText = desc.linuxOrWsl2Only ? "Linux/WSL2 only" : "Cross-OS";
        meta.textContent = `${activeMark} · ${desc.spdxLicense} · ${osText} · ${desc.notes}`;
        li.append(strong, meta);
        return li;
      });
      audioCatalogList.replaceChildren(...tierItems, retiredLine);
    }
  };

  const refresh = async (): Promise<void> => {
    try {
      const view = await api.status();
      renderStatus(view);
    } catch (error) {
      const msg = ipcErrorText(error, "Could not load Compute & Sentinel status.");
      if (sentinelStatusEl) sentinelStatusEl.textContent = msg;
    }
  };

  sentinelKillSwitch?.addEventListener("change", () => {
    const engaged = sentinelKillSwitch.checked;
    void api
      .setSentinelKillSwitch(
        engaged,
        engaged ? "User engaged Settings Compute & Sentinel Kill Switch." : undefined,
      )
      .then((res) => {
        renderStatus(res.status);
        stamp(engaged ? "Sentinel Kill Switch engaged (0 MiB VRAM)." : "Sentinel resumed (0 MiB VRAM).");
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Could not update Sentinel Kill Switch."), true);
      });
  });

  const applyQuant = (): void => {
    const preferred = (quantProfileSelect?.value ?? "Q4_K_M") as GpuQuantProfile;
    const optIn = quantOptInCheckbox?.checked === true;
    void api
      .setQuantPreference({ preferredQuant: preferred, experimentalFp4OptIn: optIn })
      .then((res) => {
        renderStatus(res.status);
        if (!res.ok && res.error) {
          stamp(res.error, true);
        } else {
          stamp(`Quant profile effective: ${res.status.quant.effectiveQuant}.`);
        }
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Could not apply quantization policy."), true);
      });
  };

  quantProfileSelect?.addEventListener("change", applyQuant);
  quantOptInCheckbox?.addEventListener("change", applyQuant);
  quantApplyBtn?.addEventListener("click", applyQuant);

  quantProbeBtn?.addEventListener("click", () => {
    if (quantStatusEl) quantStatusEl.textContent = "Probing local GPU & Blackwell sm_120a binaries…";
    void api
      .probeHardware()
      .then((res) => {
        renderStatus(res.status);
        if (!res.ok && res.error) {
          stamp(res.error, true);
        } else {
          stamp(`Hardware probe complete (${res.status.quant.effectiveQuant} active).`);
        }
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Hardware probe failed."), true);
      });
  });

  audioConsentCcBy40?.addEventListener("change", () => {
    const accepted = audioConsentCcBy40.checked;
    void api
      .setByoLicenseConsent({ license: "CC-BY-4.0", accepted })
      .then((res) => {
        renderStatus(res.status, {
          text: accepted
            ? "CC-BY-4.0 weights consent recorded (Linux/WSL2 required for Kyutai Unmute/Moshi)."
            : "CC-BY-4.0 weights consent revoked.",
        });
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Could not update CC-BY-4.0 consent."), true);
      });
  });

  audioConsentNvidia?.addEventListener("change", () => {
    const accepted = audioConsentNvidia.checked;
    void api
      .setByoLicenseConsent({ license: "NVIDIA-Open-Model-License", accepted })
      .then((res) => {
        renderStatus(res.status, {
          text: accepted
            ? "NVIDIA Open Model License consent recorded for BYO Audio2Face-3D-v3.0."
            : "NVIDIA Open Model License consent revoked.",
        });
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Could not update NVIDIA Open Model License consent."), true);
      });
  });

  audioTierSelect?.addEventListener("change", () => {
    if (!currentStatus || !audioStatusEl) return;
    const chosen = audioTierSelect.value as AudioRuntimeTierId;
    const desc = currentStatus.audio.snapshot.catalog.find((d) => d.id === chosen);
    if (desc) {
      audioStatusEl.textContent = `Selected Tier ${desc.tierLevel}: ${desc.label} (${desc.spdxLicense}). Click Apply Audio Runtime to activate.`;
      audioStatusEl.classList.remove("failed");
    }
  });

  audioEndpointInput?.addEventListener("change", () => {
    if (!audioStatusEl) return;
    const raw = audioEndpointInput.value.trim();
    if (raw.length > 0) {
      audioStatusEl.textContent = `Endpoint staged (${raw}). Click Apply Audio Runtime to validate and save.`;
      audioStatusEl.classList.remove("failed");
    }
  });

  audioApplyBtn?.addEventListener("click", () => {
    const tierId = (audioTierSelect?.value ?? "apache2_mit_default") as AudioRuntimeTierId;
    const endpointUrl = audioEndpointInput?.value.trim() || undefined;
    void api
      .selectAudioTier({
        tierId,
        ...(endpointUrl ? { endpointUrl } : {}),
      })
      .then((res) => {
        if (!res.ok) {
          renderStatus(res.status, {
            text: res.error ?? "Audio runtime tier request was rejected.",
            error: true,
          });
          stamp(res.error ?? "Audio runtime tier rejected.", true);
        } else {
          renderStatus(res.status);
          stamp(`Audio runtime active: ${res.status.audio.snapshot.activeDescriptor.label}.`);
        }
      })
      .catch((error: unknown) => {
        stamp(ipcErrorText(error, "Could not apply audio runtime tier."), true);
      });
  });

  if (options?.autoLoad !== false) {
    void refresh();
  }

  return { refresh };
}
