import type { AudioRuntimeTierId } from "../../../core/audioRuntimeTiers.ts";
import type { GpuQuantProfile } from "../../../core/gpuQuantSupport.ts";
import type { SettingsBridge } from "../../../shared/settings.ts";
import type {
  ComputeSentinelStatusView,
  ExecutionEngineActionResult,
  ExecutionEngineBridge,
  ExecutionEngineProfileIdView,
  ExecutionEngineStatusView,
} from "../../../shared/v62ComputeAudioIpc.ts";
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

  const engine = api.executionEngine ? mountExecutionEngineSection(api.executionEngine) : null;

  if (options?.autoLoad !== false) {
    void refresh();
    void engine?.refresh();
  }

  return {
    refresh: async () => {
      await refresh();
      await engine?.refresh();
    },
  };
}

const PROFILE_LABELS: Readonly<Record<string, string>> = {
  "speculative-ar-default": "Speculative AR (default)",
  "lumine2-streaming": "Lumine 2 streaming",
  "rwkv7-o1-recurrent": "RWKV-7 O(1)-VRAM recurrent",
  "block-diffusion-optin": "Block-diffusion (gated)",
  "mamba3-mimo-optin": "Mamba-3 MIMO SSM (opt-in)",
  "titans-shadow-optin": "Titans / TTT-E2E Shadow-State (opt-in)",
  "huginn-looped-optin": "Huginn Adaptive Looped Depth (opt-in)",
};

function listItem(title: string, detail: string, ok?: boolean): HTMLLIElement {
  const li = document.createElement("li");
  const strong = document.createElement("strong");
  strong.textContent = title;
  const meta = document.createElement("span");
  meta.className = "why";
  meta.textContent = ` · ${detail}`;
  li.append(strong, meta);
  if (ok !== undefined) li.dataset["ok"] = ok ? "true" : "false";
  return li;
}

/**
 * Phase v8.2 Track 1 *Compute → Execution Engine* controller: live capability probe, gated
 * profile selection with fallback reason, Lumine 2 / Second Thought telemetry, and RWKV-7
 * encrypted snapshot status/clear. Safe DOM only (`createElement` + `textContent`).
 */
export function mountExecutionEngineSection(api: ExecutionEngineBridge): { refresh(): Promise<void> } | null {
  const root = document.getElementById("execution-engine-root");
  if (!root) return null;
  const activeBadge = document.getElementById("ee-active-badge");
  const fallbackBadge = document.getElementById("ee-fallback-badge");
  const select = document.getElementById("ee-profile-select") as HTMLSelectElement | null;
  const probeBtn = document.getElementById("ee-probe-btn");
  const applyBtn = document.getElementById("ee-apply-btn");
  const statusLine = document.getElementById("ee-status-line");
  const capsList = document.getElementById("ee-caps-list");
  const gatesList = document.getElementById("ee-gates-list");
  const lumineLine = document.getElementById("ee-lumine-line");
  const stToggle = document.getElementById("ee-second-thought-toggle") as HTMLInputElement | null;
  const stSelfTestBtn = document.getElementById("ee-second-thought-selftest-btn");
  const stLine = document.getElementById("ee-second-thought-line");
  const rwkvClearBtn = document.getElementById("ee-rwkv-clear-btn");
  const rwkvLine = document.getElementById("ee-rwkv-line");
  const rwkvList = document.getElementById("ee-rwkv-snapshots-list");
  const auditList = document.getElementById("ee-audit-list");

  const render = (v: ExecutionEngineStatusView, note?: { text: string; error?: boolean }): void => {
    if (activeBadge) {
      activeBadge.textContent = `Active: ${PROFILE_LABELS[v.activeProfile] ?? v.activeProfile}`;
      activeBadge.dataset["activeProfile"] = v.activeProfile;
    }
    if (fallbackBadge) {
      fallbackBadge.textContent = v.fallbackOccurred
        ? `Fallback from ${PROFILE_LABELS[v.requestedProfile] ?? v.requestedProfile}`
        : "No fallback";
      fallbackBadge.dataset["fallback"] = v.fallbackOccurred ? "true" : "false";
      fallbackBadge.classList.toggle("mcp-badge-off", v.fallbackOccurred);
    }
    if (select && document.activeElement !== select) select.value = v.requestedProfile;
    if (statusLine) {
      const c = v.capabilities;
      statusLine.textContent = note
        ? note.text
        : v.vaultLocked
          ? "Vault locked: unlock to probe or change the execution engine."
          : v.fallbackReason ??
            (c.probed ? `Probed ${c.versionLine ?? "llama-server"}.` : "Not probed yet (zero subprocesses until you click Probe).");
      statusLine.classList.toggle("failed", Boolean(note?.error));
    }
    if (capsList) {
      const c = v.capabilities;
      capsList.replaceChildren(
        listItem("Probe", c.probed ? `${c.versionLine ?? "llama-server"}` : "not probed", c.probed),
        listItem("Block-diffusion", `${c.supportsBlockDiffusion ? "supported" : "absent"} — ${c.blockDiffusionReason}`, c.supportsBlockDiffusion),
        listItem("RWKV-7", `${c.supportsRwkv7 ? "verified" : "absent"} — ${c.rwkv7Reason}`, c.supportsRwkv7),
        listItem("Mamba-3 MIMO", `${c.supportsMamba3Mimo ? "supported" : "absent"} — ${c.mamba3Reason ?? "not probed"}`, c.supportsMamba3Mimo),
        listItem("Titans / TTT-E2E Shadow", `${c.supportsTitansFastWeight ? "supported" : "absent"} — ${c.titansReason ?? "not probed"}`, c.supportsTitansFastWeight),
        listItem("Huginn Looped", `${c.supportsHuginnLooped ? "supported" : "absent"} — ${c.huginnReason ?? "not probed"}`, c.supportsHuginnLooped),
        listItem("FP8 KV", c.supportsFp8Kv ? "advertised" : `absent (q8_0 fallback; KV types: ${c.kvCacheTypes.join(", ") || "unknown"})`, c.supportsFp8Kv),
        listItem("MTP (draft-mtp)", c.supportsMtp ? "advertised" : "absent", c.supportsMtp),
        listItem("AOT warmup (--warmup)", c.supportsAotWarmup ? "advertised" : "absent", c.supportsAotWarmup),
        listItem("GBNF grammar", c.supportsGbnf ? "advertised" : "absent", c.supportsGbnf),
      );
      capsList.dataset["blockDiffusion"] = String(c.supportsBlockDiffusion);
      capsList.dataset["rwkv7"] = String(c.supportsRwkv7);
      capsList.dataset["probed"] = String(c.probed);
    }
    if (gatesList) {
      gatesList.replaceChildren(
        ...v.gates.map((g) => listItem(PROFILE_LABELS[g.profile] ?? g.profile, `${g.selectable ? "selectable" : "gated"} — ${g.reason}`, g.selectable)),
      );
    }
    if (lumineLine) {
      const a = v.lumine.aotWarmup;
      const rt = v.runtime;
      const validity = v.lumine.lastShortlistValidity;
      const warmedText = rt?.aotWarmupExecuted
        ? `done (${rt.aotWarmupMs ?? 0} ms)`
        : a.warmed
          ? `done (${a.lastWarmupMs ?? 0} ms)`
          : "idle";
      const overridesText =
        rt && rt.launchArgOverrides.length > 0
          ? rt.launchArgOverrides.join(" ")
          : v.launchPlan.args.join(" ") || "(defaults)";
      const rtLabel = rt ? ` · runtime ${PROFILE_LABELS[rt.activeRuntimeProfile] ?? rt.activeRuntimeProfile}` : "";
      lumineLine.textContent = `Lumine 2: AOT warmup ${warmedText} · ${v.lumine.actionVocabSize} action vocab · shortlist GBNF validity ${validity === null ? "not measured" : `${(validity * 100).toFixed(1)}%`} · launch ${overridesText}${rtLabel}.`;
    }
    const st = v.secondThought;
    if (stToggle) stToggle.checked = st.enabled;
    if (stLine && !note) {
      const hits = v.runtime ? Math.max(st.hits, v.runtime.secondThoughtHits) : st.hits;
      stLine.textContent = `Second Thought ${st.enabled ? "on" : "off"} · ${hits} hits / ${st.misses} misses · ${st.blockedSideEffects} writes refused · ${st.committedSideEffects} committed side effects.`;
    }
    const r = v.rwkv.snapshots;
    if (rwkvLine) {
      rwkvLine.textContent = `${r.snapshotCount} snapshots in ${r.sealedFile} · ${r.plaintextBytesOnDisk} plaintext bytes on disk · O(1) state invariant ${v.rwkv.constantStateInvariant ? "holds" : "violated"}.`;
      rwkvLine.dataset["snapshotCount"] = String(r.snapshotCount);
    }
    if (rwkvList) {
      rwkvList.replaceChildren(
        ...r.snapshots.map((m) => listItem(m.label, `${m.tokenCount} tokens · state ${m.stateBytes} B · ${m.modelId}`)),
      );
    }
    if (auditList) {
      auditList.replaceChildren(
        ...v.weightAudit.map((e) => listItem(e.id, `${e.status} · ${e.spdxLicense} · ${e.runnableOnMainlineLlamaServer ? "mainline llama-server arch" : "no mainline llama-server runtime"}`, e.status === "verified")),
      );
    }
  };

  const handle = (p: Promise<ExecutionEngineActionResult>, okText: (r: ExecutionEngineActionResult) => string, errText: string): void => {
    void p
      .then((res) => {
        render(res.status, res.ok ? { text: okText(res) } : { text: res.error ?? errText, error: true });
        stamp(res.ok ? okText(res) : (res.error ?? errText), !res.ok);
      })
      .catch((error: unknown) => {
        const msg = ipcErrorText(error, errText);
        if (statusLine) {
          statusLine.textContent = msg;
          statusLine.classList.add("failed");
        }
        stamp(msg, true);
      });
  };

  select?.addEventListener("change", () => {
    if (!statusLine) return;
    const chosen = PROFILE_LABELS[select.value] ?? select.value;
    statusLine.textContent = `Selected ${chosen}. Click Apply Engine Profile to evaluate gates and save.`;
    statusLine.classList.remove("failed");
  });
  probeBtn?.addEventListener("click", () => {
    if (statusLine) statusLine.textContent = "Probing installed llama-server…";
    handle(api.probe(), (r) => `Probe complete: ${r.status.capabilities.versionLine ?? "llama-server"} · active ${PROFILE_LABELS[r.status.activeProfile] ?? r.status.activeProfile}.`, "llama-server probe failed.");
  });
  applyBtn?.addEventListener("click", () => {
    const profile = (select?.value ?? "speculative-ar-default") as ExecutionEngineProfileIdView;
    handle(
      api.select(profile),
      (r) => (r.status.fallbackOccurred ? r.status.fallbackReason ?? "Fell back to speculative AR." : `Execution engine active: ${PROFILE_LABELS[r.status.activeProfile] ?? r.status.activeProfile}.`),
      "Could not apply execution engine profile.",
    );
  });
  stToggle?.addEventListener("change", () => {
    handle(api.setSecondThought({ enabled: stToggle.checked }), (r) => `Second Thought ${r.status.secondThought.enabled ? "enabled" : "disabled"}.`, "Could not update Second Thought.");
  });
  stSelfTestBtn?.addEventListener("click", () => {
    void api
      .setSecondThought({ selfTest: true })
      .then((res) => {
        render(res.status);
        const t = res.selfTest;
        const text = t
          ? `Self-test: hit ${t.hitCommitted ? "committed" : "missed"} · mismatch ${t.mismatchAborted ? "aborted" : "NOT aborted"} · ${t.blockedSideEffects} writes refused · ${t.readOnlyToolCalls} read-only calls · ${t.committedSideEffects} committed side effects.`
          : (res.error ?? "Self-test unavailable.");
        if (stLine) {
          stLine.textContent = text;
          stLine.classList.toggle("failed", !res.ok);
        }
        stamp(text, !res.ok);
      })
      .catch((error: unknown) => stamp(ipcErrorText(error, "Second Thought self-test failed."), true));
  });
  rwkvClearBtn?.addEventListener("click", () => {
    handle(api.clearRwkvSnapshots(), (r) => (r.removed ? "Encrypted RWKV-7 snapshots cleared." : "No RWKV-7 snapshots to clear."), "Could not clear RWKV-7 snapshots.");
  });

  const refresh = async (): Promise<void> => {
    try {
      render(await api.status());
    } catch (error) {
      if (statusLine) statusLine.textContent = ipcErrorText(error, "Could not load Execution Engine status.");
    }
  };
  return { refresh };
}
