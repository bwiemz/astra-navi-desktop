import type {
  AutobiographicalMemoryBridgeView,
  ConformalStatusBridgeView,
  InnerThoughtsStatusBridgeView,
  McpPinStatusBridgeView,
  PersonaSnapshotBridgeView,
  SdftStatusBridgeView,
  SettingsBridge,
  SettingsPatch,
  SettingsView,
  SkillEvolutionStatusBridgeView,
  StageNeuralAnimationTelemetry,
} from "../../../shared/settings.ts";

function isLoopbackNeuralUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export interface RoadmapV3PanelsHandle {
  syncView(view: SettingsView): void;
  refreshStatuses(): Promise<void>;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function makeCheckboxRow(
  id: string,
  labelText: string,
  whyText: string,
): { row: HTMLLabelElement; input: HTMLInputElement } {
  const row = el("label", "row switch");
  const input = el("input");
  input.type = "checkbox";
  input.id = id;
  const what = el("span", "what", labelText);
  const why = el("span", "why", whyText);
  row.append(input, what, why);
  return { row, input };
}

/**
 * Mounts Roadmap v3 interactive controls and live status views into Settings:
 * - Strict Verified Mode & Conformal Abstention (`H2.4`)
 * - Opt-in Overnight SDFT QLoRA toggle, gate status & 1-click atomic rollback (`H2.2`)
 * - Next-Gen Voice & 3D Embodied Stage opt-ins (`streamingCascade`, `omniAudioEar`,
 *   `talkerReasoner`, `oculesicsGaze`, `neuralFaceGesture`)
 * - Skill Evolution status + 1-click rollback & MCP Schema Pin lockfile status (`H2.1`)
 * - 4-Layer Autobiographical Memory, Persona Continuity Snapshot capture/verify &
 *   InnerThoughts proactivity buffer (`H1.4a` / `H2.1b`)
 */
export function mountRoadmapV3Panels(
  bridge: SettingsBridge,
  options: {
    save: (patch: SettingsPatch) => Promise<boolean>;
    onViewUpdated?: (view: SettingsView) => void;
    autoLoad?: boolean;
    /** The two places are on different pages; without this both are filled. */
    part?: "runtime" | "memory";
  },
): RoadmapV3PanelsHandle {
  const runtimeHost =
    options.part === "memory" ? null : document.getElementById("roadmap-v3-runtime-root");
  const memoryHost =
    options.part === "runtime" ? null : document.getElementById("autobiographical-memory-root");

  let strictToggle: HTMLInputElement | null = null;
  let probeToggle: HTMLInputElement | null = null;
  let conformalStatusEl: HTMLElement | null = null;
  let sdftToggle: HTMLInputElement | null = null;
  let sdftStatusEl: HTMLElement | null = null;
  let sdftRollbackBtn: HTMLButtonElement | null = null;
  let voiceCascadeToggle: HTMLInputElement | null = null;
  let voiceOmniToggle: HTMLInputElement | null = null;
  let voiceTalkerToggle: HTMLInputElement | null = null;
  let gazeToggle: HTMLInputElement | null = null;
  let neuralFaceToggle: HTMLInputElement | null = null;
  let audio2FaceEndpointInput: HTMLInputElement | null = null;
  let gestureLsmEndpointInput: HTMLInputElement | null = null;
  let neuralAnimationStatusEl: HTMLElement | null = null;
  let skillEvoStatusEl: HTMLElement | null = null;
  let skillRollbackSelect: HTMLSelectElement | null = null;
  let skillRollbackBtn: HTMLButtonElement | null = null;
  let skillResumeBtn: HTMLButtonElement | null = null;
  let mcpPinStatusEl: HTMLElement | null = null;

  let autobioStatusEl: HTMLElement | null = null;
  let autobioPreviewEl: HTMLElement | null = null;
  let personaStatusEl: HTMLElement | null = null;
  let innerThoughtsStatusEl: HTMLElement | null = null;
  let lastPersonaSnapshot: PersonaSnapshotBridgeView | null = null;

  if (runtimeHost) {
    const wrap = el("div", "mcp-group");
    wrap.append(el("h3", undefined, "Verification, Overnight SDFT, Voice Cascade & Embodiment"));

    // 1. Strict Verified Mode / Conformal Abstention
    const strictRow = makeCheckboxRow(
      "strictVerifiedMode-enabled",
      "Strict Verified Mode & Conformal Abstention",
      "Default off (0 overhead). When enabled, tracks token logprobs & conformal thresholds and abstains when factual support is weak.",
    );
    strictToggle = strictRow.input;
    strictToggle.addEventListener("change", () => {
      void options.save({ strictVerifiedMode: { enabled: strictRow.input.checked } });
    });

    const probeRow = makeCheckboxRow(
      "strictVerifiedMode-probe",
      "Enable loopback hidden-state probe (custom llama-server)",
      "Optional loopback Lookback-Lens / SEP probe; degrades cleanly on stock llama-server.",
    );
    probeToggle = probeRow.input;
    probeToggle.addEventListener("change", () => {
      void options.save({
        strictVerifiedMode: { enableHiddenStateProbe: probeRow.input.checked },
      });
    });

    conformalStatusEl = el("p", "why", "Conformal calibration: off (0 ms overhead).");
    conformalStatusEl.id = "conformal-calibration-status";

    // 2. Opt-in Overnight SDFT + 1-click atomic rollback
    const sdftRow = makeCheckboxRow(
      "sdft-enabled",
      "Opt-in Overnight SDFT QLoRA adaptation (local-only, >= 16 GB VRAM)",
      "Strictly off by default. Runs only when away, on AC power, cool GPU, no game active, and SA-4 taint-clean.",
    );
    sdftToggle = sdftRow.input;
    sdftToggle.addEventListener("change", () => {
      void options.save({ sdft: { enabled: sdftRow.input.checked } });
    });

    sdftStatusEl = el("p", "why", "SDFT epochs: none promoted (base model active).");
    sdftStatusEl.id = "sdft-epoch-status";

    const sdftActions = el("div", "backup-actions");
    const sdftCheckBtn = el("button", "quiet", "Check Overnight SDFT Gates");
    sdftCheckBtn.type = "button";
    sdftCheckBtn.id = "sdft-check-btn";
    sdftCheckBtn.addEventListener("click", () => {
      if (!bridge.roadmapV3) return;
      sdftCheckBtn.disabled = true;
      void bridge.roadmapV3
        .runSdftOvernight(true)
        .then((res) => {
          renderSdftStatus(res.status, res.detail);
        })
        .catch((err: unknown) => {
          if (sdftStatusEl) {
            sdftStatusEl.textContent = `SDFT check error: ${err instanceof Error ? err.message : String(err)}`;
          }
        })
        .finally(() => {
          sdftCheckBtn.disabled = false;
        });
    });

    sdftRollbackBtn = el("button", "danger", "1-Click Rollback SDFT Epoch");
    sdftRollbackBtn.type = "button";
    sdftRollbackBtn.id = "sdft-rollback-btn";
    sdftRollbackBtn.addEventListener("click", () => {
      if (!bridge.roadmapV3 || !sdftRollbackBtn) return;
      sdftRollbackBtn.disabled = true;
      void bridge.roadmapV3
        .rollbackSdftEpoch()
        .then((res) => {
          renderSdftStatus(res.status, res.detail);
        })
        .catch((err: unknown) => {
          if (sdftStatusEl) {
            sdftStatusEl.textContent = `SDFT rollback error: ${err instanceof Error ? err.message : String(err)}`;
          }
        })
        .finally(() => {
          if (sdftRollbackBtn) sdftRollbackBtn.disabled = false;
        });
    });
    sdftActions.append(sdftCheckBtn, sdftRollbackBtn);

    // 3. Streaming Voice / Omni Ear / Talker-Reasoner + Embodied Gaze / Neural Face-Gesture
    const voiceCascadeRow = makeCheckboxRow(
      "voice-streamingCascade",
      "Streaming Voice Cascade (Moonshine v2 + software AEC3 + read-only prefetch)",
      "Opt-in streaming ASR gate & speculative read-only prefetch; off by default.",
    );
    voiceCascadeToggle = voiceCascadeRow.input;
    voiceCascadeToggle.addEventListener("change", () => {
      void options.save({ voiceStreamingCascade: voiceCascadeRow.input.checked });
    });

    const voiceOmniRow = makeCheckboxRow(
      "voice-omniAudioEar",
      "Opt-in Local Omni Audio Ear (WhisperInject taint-guarded)",
      "Routes eligible local utterances through RAM-scrubbed omniAudioInput on supported local models; strictly off by default.",
    );
    voiceOmniToggle = voiceOmniRow.input;
    voiceOmniToggle.addEventListener("change", () => {
      void options.save({ voiceOmniAudioEar: voiceOmniRow.input.checked });
    });

    const voiceTalkerRow = makeCheckboxRow(
      "voice-talkerReasoner",
      "Opt-in Full-Duplex Talker-Reasoner spoken turns",
      "Decoupled low-latency spoken replies while preserving MCP10 & OutcomeLedger guards; off by default.",
    );
    voiceTalkerToggle = voiceTalkerRow.input;
    voiceTalkerToggle.addEventListener("change", () => {
      void options.save({ voiceTalkerReasoner: voiceTalkerRow.input.checked });
    });

    const gazeRow = makeCheckboxRow(
      "stage-oculesicsGaze",
      "Embodied Oculesics Gaze & Shared-Attention glances (0 MiB VRAM)",
      "Physiological micro-saccades, asymmetric blinks & geometry-only glances with 0 Hz idle GPU settle.",
    );
    gazeToggle = gazeRow.input;
    gazeToggle.addEventListener("change", () => {
      void options.save({ stageOculesicsGaze: gazeRow.input.checked });
    });

    const neuralFaceRow = makeCheckboxRow(
      "stage-neuralFaceGesture",
      "Opt-in Neural Face & Co-Speech Gesture adapters (Audio2Face-3D / DiffSHEG)",
      "Default off (0-VRAM heuristic visemes & poses). Auto-yields on Game Mode or low VRAM.",
    );
    neuralFaceToggle = neuralFaceRow.input;
    neuralFaceToggle.addEventListener("change", () => {
      void options.save({ stageNeuralFaceGesture: neuralFaceRow.input.checked }).then(() => {
        void refreshNeuralStatus();
      });
    });

    const a2fEndpointRow = el("label", "row");
    const a2fWhat = el("span", "what", "Audio2Face-3D loopback endpoint (optional)");
    audio2FaceEndpointInput = el("input");
    audio2FaceEndpointInput.type = "url";
    audio2FaceEndpointInput.id = "stage-audio2face-endpoint";
    audio2FaceEndpointInput.placeholder = "http://127.0.0.1:8123/infer";
    const a2fWhy = el(
      "span",
      "why",
      "Strictly loopback-only (127.0.0.1, ::1, localhost). Leave blank for local audio-dsp-arkit52 fallback.",
    );
    audio2FaceEndpointInput.addEventListener("change", () => {
      const val = audio2FaceEndpointInput?.value.trim() ?? "";
      if (!isLoopbackNeuralUrl(val)) {
        if (neuralAnimationStatusEl) {
          neuralAnimationStatusEl.textContent =
            "Neural Animation: Audio2Face-3D endpoint rejected (loopback http/https only: 127.0.0.1, ::1, localhost).";
        }
        return;
      }
      void options.save({ stageAudio2FaceEndpoint: val }).then(() => {
        void refreshNeuralStatus();
      });
    });
    a2fEndpointRow.append(a2fWhat, audio2FaceEndpointInput, a2fWhy);

    const gestureEndpointRow = el("label", "row");
    const gestureWhat = el("span", "what", "GestureLSM / DiffSHEG loopback endpoint (optional)");
    gestureLsmEndpointInput = el("input");
    gestureLsmEndpointInput.type = "url";
    gestureLsmEndpointInput.id = "stage-gesturelsm-endpoint";
    gestureLsmEndpointInput.placeholder = "http://127.0.0.1:8124/gesture";
    const gestureWhy = el(
      "span",
      "why",
      "Strictly loopback-only (127.0.0.1, ::1, localhost). Leave blank for local prosody-smplx-stream fallback.",
    );
    gestureLsmEndpointInput.addEventListener("change", () => {
      const val = gestureLsmEndpointInput?.value.trim() ?? "";
      if (!isLoopbackNeuralUrl(val)) {
        if (neuralAnimationStatusEl) {
          neuralAnimationStatusEl.textContent =
            "Neural Animation: GestureLSM endpoint rejected (loopback http/https only: 127.0.0.1, ::1, localhost).";
        }
        return;
      }
      void options.save({ stageGestureLsmEndpoint: val }).then(() => {
        void refreshNeuralStatus();
      });
    });
    gestureEndpointRow.append(gestureWhat, gestureLsmEndpointInput, gestureWhy);

    neuralAnimationStatusEl = el(
      "p",
      "why",
      "Neural Animation: heuristic-zero-vram (0 face frames · 0 gesture frames).",
    );
    neuralAnimationStatusEl.id = "stage-neural-animation-status";

    // 4. Skill Evolution & MCP Schema Pin Lockfile
    skillEvoStatusEl = el("p", "why", "Skill Evolution: loading…");
    skillEvoStatusEl.id = "skill-evolution-status";
    const skillActions = el("div", "backup-actions");
    skillRollbackSelect = el("select");
    skillRollbackSelect.id = "skill-evolution-select";
    skillRollbackSelect.setAttribute("aria-label", "Skill to take back");
    skillRollbackSelect.hidden = true;
    skillRollbackSelect.addEventListener("change", () => {
      if (skillRollbackBtn) {
        skillRollbackBtn.disabled = !(skillRollbackSelect?.value.trim() ?? "");
      }
    });
    skillRollbackBtn = el("button", "quiet", "Rollback Selected Skill");
    skillRollbackBtn.type = "button";
    skillRollbackBtn.id = "skill-evolution-rollback-btn";
    skillRollbackBtn.disabled = true;
    skillRollbackBtn.addEventListener("click", () => {
      const skillId = skillRollbackSelect?.value.trim() ?? "";
      if (!skillId || !bridge.roadmapV3 || !skillRollbackBtn) return;
      skillRollbackBtn.disabled = true;
      void bridge.roadmapV3
        .rollbackSkillEvolution(skillId)
        .then((res) => {
          renderSkillEvolutionStatus(res.status, res.reason);
        })
        .catch((err: unknown) => {
          if (skillEvoStatusEl) {
            skillEvoStatusEl.textContent = `Skill rollback failed: ${err instanceof Error ? err.message : String(err)}`;
          }
        })
        .finally(() => {
          if (skillRollbackBtn) skillRollbackBtn.disabled = !skillRollbackSelect?.value;
        });
    });

    skillResumeBtn = el("button", "quiet", "Resume Auto-Synthesis");
    skillResumeBtn.type = "button";
    skillResumeBtn.id = "skill-evolution-resume-btn";
    skillResumeBtn.hidden = true;
    skillResumeBtn.addEventListener("click", () => {
      if (!bridge.roadmapV3 || !skillResumeBtn) return;
      const btn = skillResumeBtn;
      btn.disabled = true;
      void bridge.roadmapV3
        .resumeSkillEvolution()
        .then((res) => renderSkillEvolutionStatus(res.status))
        .catch((err: unknown) => {
          if (skillEvoStatusEl) {
            skillEvoStatusEl.textContent = `Could not resume auto-synthesis: ${err instanceof Error ? err.message : String(err)}`;
          }
        })
        .finally(() => {
          btn.disabled = false;
        });
    });
    skillActions.append(skillRollbackSelect, skillRollbackBtn, skillResumeBtn);

    mcpPinStatusEl = el("p", "why", "MCP Schema Pin Lockfile: checking…");
    mcpPinStatusEl.id = "mcp-pin-lockfile-status";

    const refreshBtn = el("button", "quiet", "Refresh Runtime Status");
    refreshBtn.type = "button";
    refreshBtn.id = "roadmap-v3-refresh-btn";
    refreshBtn.addEventListener("click", () => {
      void refreshStatuses();
    });

    wrap.append(
      strictRow.row,
      probeRow.row,
      conformalStatusEl,
      sdftRow.row,
      sdftStatusEl,
      sdftActions,
      voiceCascadeRow.row,
      voiceOmniRow.row,
      voiceTalkerRow.row,
      gazeRow.row,
      neuralFaceRow.row,
      a2fEndpointRow,
      gestureEndpointRow,
      neuralAnimationStatusEl,
      skillEvoStatusEl,
      skillActions,
      mcpPinStatusEl,
      refreshBtn,
    );
    runtimeHost.replaceChildren(wrap);
  }

  if (memoryHost) {
    const wrap = el("div", "mcp-group");
    wrap.append(
      el("h3", undefined, "4-Layer Autobiographical Memory, Persona Continuity & InnerThoughts"),
    );

    autobioStatusEl = el("p", "why", "4-Layer Memory: click Refresh to inspect layers.");
    autobioStatusEl.id = "autobiographical-memory-status";
    autobioPreviewEl = el("pre", "why");
    autobioPreviewEl.id = "autobiographical-memory-preview";
    autobioPreviewEl.hidden = true;

    const memActions = el("div", "backup-actions");
    const viewAutobioBtn = el("button", "quiet", "Inspect 4-Layer Memory");
    viewAutobioBtn.type = "button";
    viewAutobioBtn.id = "autobiographical-view-btn";
    viewAutobioBtn.addEventListener("click", () => {
      if (!bridge.roadmapV3) return;
      void bridge.roadmapV3
        .getAutobiographicalView()
        .then((v) => renderAutobiographicalView(v))
        .catch((err: unknown) => {
          if (autobioStatusEl) {
            autobioStatusEl.textContent = `Could not inspect memory layers: ${err instanceof Error ? err.message : String(err)}`;
          }
        });
    });

    const exportAutobioBtn = el("button", "quiet", "Export 4-Layer Markdown");
    exportAutobioBtn.type = "button";
    exportAutobioBtn.id = "autobiographical-export-btn";
    exportAutobioBtn.addEventListener("click", () => {
      if (!bridge.roadmapV3) return;
      void bridge.roadmapV3
        .exportAutobiographicalMemory("markdown")
        .then((res) => {
          if (!res.ok) {
            if (autobioStatusEl) autobioStatusEl.textContent = res.error ?? "Export failed.";
            return;
          }
          if (autobioPreviewEl) {
            autobioPreviewEl.textContent = res.content.slice(0, 3000);
            autobioPreviewEl.hidden = false;
          }
          if (autobioStatusEl && res.counts) {
            autobioStatusEl.textContent = `Exported 4-layer Markdown (Episodic ${res.counts.episodic} · Pattern ${res.counts.pattern} · Semantic ${res.counts.semantic} · State-Responsive ${res.counts.stateResponsive}).`;
          }
        })
        .catch((err: unknown) => {
          if (autobioStatusEl) {
            autobioStatusEl.textContent = `Export error: ${err instanceof Error ? err.message : String(err)}`;
          }
        });
    });

    const capturePersonaBtn = el("button", "quiet", "Capture Persona Snapshot");
    capturePersonaBtn.type = "button";
    capturePersonaBtn.id = "persona-snapshot-capture-btn";
    capturePersonaBtn.addEventListener("click", () => {
      if (!bridge.roadmapV3) return;
      void bridge.roadmapV3
        .capturePersonaSnapshot()
        .then((snap) => {
          lastPersonaSnapshot = snap;
          if (personaStatusEl) {
            personaStatusEl.textContent = `Persona snapshot captured · SHA-256 ${snap.snapshotHashSha256.slice(0, 16)}… (${snap.capturedAt})`;
          }
        })
        .catch((err: unknown) => {
          if (personaStatusEl) {
            personaStatusEl.textContent = `Persona capture failed: ${err instanceof Error ? err.message : String(err)}`;
          }
        });
    });

    const verifyPersonaBtn = el("button", "quiet", "Verify Persona Snapshot");
    verifyPersonaBtn.type = "button";
    verifyPersonaBtn.id = "persona-snapshot-verify-btn";
    verifyPersonaBtn.addEventListener("click", () => {
      const api = bridge.roadmapV3;
      if (!api) return;
      void (async () => {
        const snap = lastPersonaSnapshot ?? (await api.capturePersonaSnapshot());
        lastPersonaSnapshot = snap;
        const verified = await api.verifyPersonaSnapshot(snap.snapshot);
        if (personaStatusEl) {
          personaStatusEl.textContent = verified.ok
            ? `Verified OK: ${verified.reason}`
            : `Verification failed: ${verified.reason}`;
        }
      })().catch((err: unknown) => {
        if (personaStatusEl) {
          personaStatusEl.textContent = `Verification error: ${err instanceof Error ? err.message : String(err)}`;
        }
      });
    });

    memActions.append(viewAutobioBtn, exportAutobioBtn, capturePersonaBtn, verifyPersonaBtn);

    personaStatusEl = el(
      "p",
      "why",
      "Persona & Voice Continuity Snapshot: not captured yet in this window.",
    );
    personaStatusEl.id = "persona-snapshot-status";

    innerThoughtsStatusEl = el("p", "why", "InnerThoughts proactivity buffer: idle (RAM-only).");
    innerThoughtsStatusEl.id = "inner-thoughts-status";

    wrap.append(
      autobioStatusEl,
      memActions,
      personaStatusEl,
      innerThoughtsStatusEl,
      autobioPreviewEl,
    );
    memoryHost.replaceChildren(wrap);
  }

  function renderConformalStatus(status: ConformalStatusBridgeView): void {
    if (!conformalStatusEl) return;
    if (!status.enabled) {
      conformalStatusEl.textContent = `Conformal abstention: off (alpha=${status.conformalAlpha.toFixed(2)}, ${status.profiles.length} calibrated profile(s)).`;
      return;
    }
    const probeLabel = status.enableHiddenStateProbe ? "hidden-state probe on" : "logprobs-only";
    conformalStatusEl.textContent = `Strict Verified Mode ACTIVE (alpha=${status.conformalAlpha.toFixed(2)}, ${probeLabel}, ${status.profiles.length} profile(s)).`;
  }

  function renderSdftStatus(status: SdftStatusBridgeView, note?: string): void {
    if (!sdftStatusEl) return;
    const activePart = status.activeEpochId
      ? `Active epoch ${status.activeEpochId} (${status.activeAdapterVerified ? "Ed25519 + SHA-256 verified" : "adapter missing"})`
      : "Base model active (no promoted epoch)";
    const gatePart = status.lastCheck ? ` · Last gate: ${status.lastCheck.reason}` : "";
    const notePart = note ? ` · ${note}` : "";
    sdftStatusEl.textContent = `SDFT (${status.enabled ? "opt-in ON" : "off"}): ${activePart} · ${status.epochCount} epoch(s)${gatePart}${notePart}`;
  }

  function renderSkillEvolutionStatus(status: SkillEvolutionStatusBridgeView, note?: string): void {
    if (!skillEvoStatusEl) return;
    if (!status.available) {
      skillEvoStatusEl.textContent = "Skill Evolution: waiting for daemon connection.";
      return;
    }
    const pausedPart = status.autoSynthesisPaused
      ? ` · PAUSED (${status.pauseReason ?? "kill-criterion"})`
      : "";
    const notePart = note ? ` · ${note}` : "";
    skillEvoStatusEl.textContent = `Skill Evolution: ${status.activeSkills} active skill(s), ${status.generationCount} Ed25519-signed generation(s)${pausedPart}${notePart}`;

    if (skillResumeBtn) {
      skillResumeBtn.hidden = !status.autoSynthesisPaused;
    }
    if (skillRollbackSelect && skillRollbackBtn) {
      const uniqueIds = [...new Map(status.generations.map((g) => [g.skillId, g])).values()];
      skillRollbackSelect.replaceChildren(
        ...uniqueIds.map((g) => {
          const opt = el("option", undefined, `${g.slug} (gen #${g.generation})`);
          opt.value = g.skillId;
          return opt;
        }),
      );
      skillRollbackSelect.hidden = uniqueIds.length === 0;
      skillRollbackBtn.disabled = uniqueIds.length === 0;
    }
  }

  function renderMcpPinStatus(status: McpPinStatusBridgeView): void {
    if (!mcpPinStatusEl) return;
    const drifted = status.servers.filter((s) => s.hasPendingDrift);
    const driftNote =
      drifted.length > 0
        ? ` · ${drifted.length} server(s) halted on schema drift (${drifted.map((d) => d.serverId).join(", ")})`
        : " · 0 drift violations";
    mcpPinStatusEl.textContent = `MCP Schema Pin Lockfile (${status.lockfileMode}): ${status.pinnedServerCount} pinned server(s), ${status.pinnedToolCount} pinned tool(s)${driftNote}.`;
  }

  function renderAutobiographicalView(view: AutobiographicalMemoryBridgeView): void {
    if (!autobioStatusEl) return;
    autobioStatusEl.textContent = `4-Layer Memory (${view.schema}): Episodic ${view.counts.episodic} · Pattern ${view.counts.pattern} · Semantic ${view.counts.semantic} · State-Responsive ${view.counts.stateResponsive}${view.personaHashSha256 ? ` · Persona SHA-256 ${view.personaHashSha256.slice(0, 12)}…` : ""}`;
    if (autobioPreviewEl) {
      autobioPreviewEl.textContent = view.markdownPreview;
      autobioPreviewEl.hidden = !view.markdownPreview;
    }
  }

  function renderInnerThoughtsStatus(status: InnerThoughtsStatusBridgeView): void {
    if (!innerThoughtsStatusEl) return;
    if (!status.available) {
      innerThoughtsStatusEl.textContent =
        "InnerThoughts proactivity buffer: quiet (RAM-only, 0 disk writes).";
      return;
    }
    innerThoughtsStatusEl.textContent = `InnerThoughts (RAM-only): ${status.thoughtCount} recent covert thought(s), ${status.pendingBreakpointCount} queued for breakpoint.`;
  }

  function renderNeuralAnimationStatus(status: StageNeuralAnimationTelemetry): void {
    if (!neuralAnimationStatusEl) return;
    const gpuLabel = status.gpuName
      ? `${status.gpuName} (${status.gpuVramGb.toFixed(1)} GB VRAM)`
      : `${status.gpuVramGb.toFixed(1)} GB VRAM`;
    const stateLabel = !status.enabled
      ? "off"
      : status.eligible
        ? "eligible"
        : "fallback";
    const reasonSuffix = !status.eligible && status.reason ? ` · ${status.reason}` : "";
    neuralAnimationStatusEl.textContent =
      `Neural Animation (${stateLabel} · ${gpuLabel}): ` +
      `Face ${status.faceProvider} (${status.faceFramesProcessed} frames) · ` +
      `Gesture ${status.gestureProvider} (${status.gestureFramesProcessed} frames)` +
      reasonSuffix;
  }

  async function refreshNeuralStatus(): Promise<void> {
    const status = await bridge.roadmapV3?.getNeuralAnimationStatus?.().catch(() => null);
    if (status) renderNeuralAnimationStatus(status);
  }

  async function refreshStatuses(): Promise<void> {
    if (!bridge.roadmapV3) return;
    const api = bridge.roadmapV3;
    const [conformal, sdft, skillEvo, mcpPins, innerThoughts, neuralStatus] = await Promise.all([
      api.getConformalStatus().catch(() => null),
      api.getSdftStatus().catch(() => null),
      api.getSkillEvolutionStatus().catch(() => null),
      api.getMcpPinStatus().catch(() => null),
      api.getInnerThoughtsStatus(10).catch(() => null),
      api.getNeuralAnimationStatus?.().catch(() => null) ?? Promise.resolve(null),
    ]);
    if (conformal) renderConformalStatus(conformal);
    if (sdft) renderSdftStatus(sdft);
    if (skillEvo) renderSkillEvolutionStatus(skillEvo);
    if (mcpPins) renderMcpPinStatus(mcpPins);
    if (innerThoughts) renderInnerThoughtsStatus(innerThoughts);
    if (neuralStatus) renderNeuralAnimationStatus(neuralStatus);
  }

  function syncView(view: SettingsView): void {
    if (strictToggle) strictToggle.checked = view.strictVerifiedMode?.enabled === true;
    if (probeToggle) probeToggle.checked = view.strictVerifiedMode?.enableHiddenStateProbe === true;
    if (sdftToggle) sdftToggle.checked = view.sdft?.enabled === true;
    if (voiceCascadeToggle) voiceCascadeToggle.checked = view.voiceStreamingCascade === true;
    if (voiceOmniToggle) voiceOmniToggle.checked = view.voiceOmniAudioEar === true;
    if (voiceTalkerToggle) voiceTalkerToggle.checked = view.voiceTalkerReasoner === true;
    if (gazeToggle) gazeToggle.checked = view.stageOculesicsGaze !== false;
    if (neuralFaceToggle) neuralFaceToggle.checked = view.stageNeuralFaceGesture === true;
    if (audio2FaceEndpointInput && document.activeElement !== audio2FaceEndpointInput) {
      audio2FaceEndpointInput.value = view.stageAudio2FaceEndpoint ?? "";
    }
    if (gestureLsmEndpointInput && document.activeElement !== gestureLsmEndpointInput) {
      gestureLsmEndpointInput.value = view.stageGestureLsmEndpoint ?? "";
    }
    if (view.stageNeuralAnimationStatus) {
      renderNeuralAnimationStatus(view.stageNeuralAnimationStatus);
    }
  }

  bridge.onNeuralAnimationStatus?.((status) => {
    renderNeuralAnimationStatus(status);
  });

  if (options.autoLoad !== false && bridge.roadmapV3) {
    void refreshStatuses();
  }

  return { syncView, refreshStatuses };
}
