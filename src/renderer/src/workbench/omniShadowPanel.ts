import type {
  OmniShadowActionResult,
  OmniShadowEngineProfileId,
  OmniShadowSnapshotView,
  OmniShadowWorkbenchBridge,
} from "../../../shared/v92OmniShadowIpc.ts";
import { el } from "./dom.ts";

/**
 * Pure-DOM Workbench *Omni & Shadow-State* panel
 * (`src/renderer/src/workbench/omniShadowPanel.ts`).
 *
 * Built strictly with `document.createElement` + `textContent` (zero unsafe DOM HTML sinks).
 * Displays:
 * 1. Dual-Head Native Omni partition telemetry: head mode (`thinker_talker_split_fallback` vs
 *    `native_dual_head_omni`), active `<|tool_call|>` watermark barrier state, `< 200 ms`
 *    backchannel latency, GBNF JSON validity rate, premature-audio blocks (`0` leaks), and
 *    `AMBIENT_AUDIO_UNTRUSTED` taint rejections.
 * 2. Next-gen execution engine status (`mamba3-mimo-optin`, `titans-shadow-optin`,
 *    `huginn-looped-optin` vs honest fallback to `speculative-ar-default`).
 * 3. IFC-isolated fast-weight shadow-state SHA-256 integrity, rollback history, encrypted
 *    `fast-weight-shadow.enc` storage status, and 1-click **Rollback Shadow** / **Zeroize State**
 *    / **Run Live Omni & Shadow Check** controls.
 */

export interface OmniShadowPanelDeps {
  readonly omniShadow: OmniShadowWorkbenchBridge;
  setStatus(msg: string): void;
  refresh(): Promise<void>;
}

const ENGINE_OPTIONS: readonly { readonly id: OmniShadowEngineProfileId; readonly label: string }[] = [
  { id: "speculative-ar-default", label: "Speculative AR (default)" },
  { id: "lumine2-streaming", label: "Lumine 2 streaming (opt-in)" },
  { id: "rwkv7-o1-recurrent", label: "RWKV-7 O(1)-VRAM recurrent (opt-in)" },
  { id: "block-diffusion-optin", label: "Block-diffusion (gated)" },
  { id: "mamba3-mimo-optin", label: "Mamba-3 MIMO SSM (opt-in)" },
  { id: "titans-shadow-optin", label: "Titans / TTT-E2E Shadow-State (opt-in)" },
  { id: "huginn-looped-optin", label: "Huginn Adaptive Looped Depth (opt-in)" },
];

function badge(text: string, ok: boolean | null, id?: string): HTMLSpanElement {
  const cls =
    ok === true
      ? "wb-badge wb-badge-ok"
      : ok === false
        ? "wb-badge wb-badge-warn"
        : "wb-badge";
  const node = el("span", cls, text);
  if (id) node.id = id;
  return node;
}

function button(id: string, text: string, cls = "btn-secondary"): HTMLButtonElement {
  const b = el("button", cls, text);
  b.id = id;
  b.type = "button";
  return b;
}

export function renderWorkbenchOmniShadowPanel(
  container: HTMLElement,
  snapshot: OmniShadowSnapshotView,
  deps: OmniShadowPanelDeps,
): void {
  container.replaceChildren();
  const root = el("div", "wb-stack");
  root.id = "omni-shadow-root";

  const act = (fn: () => Promise<OmniShadowActionResult>) => async () => {
    try {
      const res = await fn();
      deps.setStatus(res.message);
      renderWorkbenchOmniShadowPanel(container, res.snapshot, deps);
    } catch (error) {
      deps.setStatus(error instanceof Error ? error.message : String(error));
      await deps.refresh();
    }
  };

  if (snapshot.vaultLocked) {
    const banner = el(
      "div",
      "wb-card",
      "Encrypted vault is locked. Fast-weight SHA-256 state, shadow rollback history, and Omni partition audit events are redacted fail-closed until unlocked.",
    );
    banner.id = "os-locked-banner";
    root.append(banner);
  }

  // 1. Dual-Head Native Omni Taint Partition Card
  const omniCard = el("div", "wb-card");
  omniCard.id = "os-omni-card";
  omniCard.append(el("h2", undefined, "Dual-Head Native Omni Taint Partition (<|tool_call|> Watermark)"));

  const omniBadges = el("div", "wb-row");
  omniBadges.append(
    badge(
      snapshot.omni.nativeDualHeadGraduated
        ? "Head Mode: Native Dual-Head Omni"
        : "Head Mode: Thinker-Talker Split Fallback",
      snapshot.omni.nativeDualHeadGraduated ? true : null,
      "os-head-mode-badge",
    ),
    badge(
      `Barrier: ${snapshot.omni.activeBarrierState}`,
      snapshot.omni.activeBarrierState === "blocked" ? false : true,
      "os-barrier-state-badge",
    ),
    badge(
      `Premature Audio Blocked: ${snapshot.omni.prematureAudioBlockedCount} · Leaks: ${snapshot.omni.prematureAudioLeakedCount}`,
      true,
      "os-premature-audio-badge",
    ),
    badge(
      `Ambient Taint Rejections: ${snapshot.omni.ambientToolEscalationsBlockedCount} (${snapshot.omni.ambientAudioTaintTaggedCount} tagged)`,
      true,
      "os-ambient-taint-badge",
    ),
  );
  omniCard.append(omniBadges);

  const gbnfText =
    snapshot.omni.gbnfValidityRate !== null
      ? `${(snapshot.omni.gbnfValidityRate * 100).toFixed(1)}% (${snapshot.omni.gbnfValidCount}/${snapshot.omni.gbnfValidatedCount})`
      : "No tool calls validated yet";
  const backchannelText = snapshot.omni.hasSamples
    ? `p50=${snapshot.omni.backchannelP50Ms ?? 0} ms, p95=${snapshot.omni.backchannelP95Ms ?? 0} ms (${snapshot.omni.backchannelCount} cues, target < ${snapshot.omni.backchannelTargetMs} ms)`
    : `No backchannel samples yet (target < ${snapshot.omni.backchannelTargetMs} ms)`;

  const omniStats = el(
    "p",
    undefined,
    `Backchannel Head: ${backchannelText} · GBNF Tool Validity: ${gbnfText} · Watermarks Committed: ${snapshot.omni.policyWatermarksCommittedCount} · Denied: ${snapshot.omni.policyWatermarksDeniedCount}`,
  );
  omniStats.id = "os-omni-stats-line";
  omniCard.append(omniStats);

  if (snapshot.omni.fallbackReason) {
    const fb = el("p", "wb-muted", snapshot.omni.fallbackReason);
    fb.id = "os-omni-fallback-line";
    omniCard.append(fb);
  }

  const actionsRow = el("div", "wb-row");
  const selfTestBtn = button("os-selftest-btn", "Run Live Omni & Shadow Check", "btn-primary");
  const rollbackBtn = button("os-rollback-btn", "Rollback Shadow");
  const zeroizeBtn = button("os-zeroize-btn", "Zeroize State");
  if (snapshot.vaultLocked) {
    selfTestBtn.disabled = true;
    rollbackBtn.disabled = true;
    zeroizeBtn.disabled = true;
  }
  selfTestBtn.addEventListener("click", () => {
    void act(() => deps.omniShadow.runSelfTest())();
  });
  rollbackBtn.addEventListener("click", () => {
    void act(() => deps.omniShadow.rollbackShadow("Workbench 1-click Rollback Shadow"))();
  });
  zeroizeBtn.addEventListener("click", () => {
    void act(() => deps.omniShadow.zeroizeState("Workbench 1-click Zeroize State"))();
  });
  actionsRow.append(selfTestBtn, rollbackBtn, zeroizeBtn);
  omniCard.append(actionsRow);

  const summaryLine = el(
    "p",
    "wb-muted",
    snapshot.lastSelfTestSummary ??
      "Tool calls enforce a mandatory <|tool_call|> text-head barrier + vHarness/TAP watermark before acoustic audio releases; AMBIENT_AUDIO_UNTRUSTED audio can never invoke tools.",
  );
  summaryLine.id = "os-selftest-line";
  omniCard.append(summaryLine);
  root.append(omniCard);

  // 2. Execution Engine & Next-Gen Architecture Profiles Card
  const engCard = el("div", "wb-card");
  engCard.id = "os-engine-card";
  engCard.append(el("h3", undefined, "Next-Gen Execution Engine Profiles (Mamba-3 / Titans / Huginn)"));

  const engBadges = el("div", "wb-row");
  engBadges.append(
    badge(`Active Engine: ${snapshot.engine.activeProfile}`, true, "os-active-engine-badge"),
    badge(
      snapshot.engine.fallbackOccurred
        ? `Honest Fallback from ${snapshot.engine.requestedProfile}`
        : `Requested: ${snapshot.engine.requestedProfile}`,
      snapshot.engine.fallbackOccurred ? false : true,
      "os-engine-fallback-badge",
    ),
  );
  engCard.append(engBadges);

  const engControls = el("div", "wb-row");
  const profileSelect = el("select");
  profileSelect.id = "os-engine-profile-select";
  profileSelect.setAttribute("aria-label", "Execution engine profile");
  for (const optDef of ENGINE_OPTIONS) {
    const opt = el("option", undefined, optDef.label);
    opt.value = optDef.id;
    if (optDef.id === snapshot.engine.requestedProfile) opt.selected = true;
    profileSelect.append(opt);
  }
  profileSelect.disabled = snapshot.vaultLocked;
  profileSelect.addEventListener("change", () => {
    void act(() =>
      deps.omniShadow.selectEngineProfile(profileSelect.value as OmniShadowEngineProfileId),
    )();
  });
  engControls.append(el("label", "wb-muted", "Profile:"), profileSelect);
  engCard.append(engControls);

  if (snapshot.engine.fallbackReason) {
    const engFb = el("p", "wb-muted", snapshot.engine.fallbackReason);
    engFb.id = "os-engine-fallback-reason";
    engCard.append(engFb);
  }

  const nextGenList = el("ul", "wb-list");
  nextGenList.id = "os-nextgen-profiles-list";
  for (const p of snapshot.engine.nextGenProfiles) {
    const li = el("li", "wb-list-item");
    const row = el("div", "wb-row");
    row.append(
      badge(p.active ? "Active" : p.selectable ? "Selectable" : "Fallback", p.selectable ? true : null),
      el("strong", undefined, p.label),
      el("span", "wb-muted", p.reason),
    );
    li.append(row);
    nextGenList.append(li);
  }
  engCard.append(nextGenList);
  root.append(engCard);

  // 3. IFC-Isolated Fast-Weight Shadow-State Integrity & Rollback Card
  const shadowCard = el("div", "wb-card");
  shadowCard.id = "os-shadow-card";
  shadowCard.append(
    el("h3", undefined, "IFC-Isolated Fast-Weight (Titans / TTT-E2E) Shadow-State Integrity"),
  );

  const shadowBadges = el("div", "wb-row");
  const shaDisplay = snapshot.shadowState.baseSha256
    ? `${snapshot.shadowState.baseSha256.slice(0, 16)}…`
    : "redacted (locked)";
  shadowBadges.append(
    badge(`Base SHA-256: ${shaDisplay}`, snapshot.vaultLocked ? null : true, "os-base-sha-badge"),
    badge(
      `Surviving Poisoned Bytes: ${snapshot.shadowState.totalSurvivingPoisonedBytes}`,
      true,
      "os-poison-bytes-badge",
    ),
    badge(
      snapshot.shadowState.persisted
        ? `${snapshot.shadowState.sealedFile} (${snapshot.shadowState.sealedBytes} B sealed)`
        : `${snapshot.shadowState.sealedFile} (0 cold-boot writes)`,
      true,
      "os-shadow-storage-badge",
    ),
    badge(
      `State Epoch: ${snapshot.shadowState.stateEpoch} · Erasure Epoch: ${snapshot.shadowState.erasureEpoch}`,
      true,
      "os-shadow-epoch-badge",
    ),
  );
  shadowCard.append(shadowBadges);

  const shadowStats = el(
    "p",
    undefined,
    `Tensor Size: ${snapshot.shadowState.tensorByteLength} B · Active Shadows: ${snapshot.shadowState.activeShadowTurnCount} · Isolated Untrusted Turns: ${snapshot.shadowState.totalShadowTurnsIsolated} · Rollbacks: ${snapshot.shadowState.totalRollbacks} (Taint Auto: ${snapshot.shadowState.totalTaintAutoRollbacks}) · Poisoned Bytes Discarded: ${snapshot.shadowState.totalMutatedBytesDiscarded} · Last Zeroized: ${snapshot.shadowState.lastZeroizedBytes} B`,
  );
  shadowStats.id = "os-shadow-stats-line";
  shadowCard.append(shadowStats);

  const rbList = el("ul", "wb-list");
  rbList.id = "os-rollback-history-list";
  if (snapshot.shadowState.rollbackHistory.length === 0) {
    rbList.append(
      el(
        "li",
        "wb-muted",
        "No shadow fast-weight rollbacks recorded yet. Untrusted MCP/web/vision/ambient turns isolate and roll back byte-identically here.",
      ),
    );
  } else {
    for (const ev of snapshot.shadowState.rollbackHistory.slice(0, 15)) {
      const li = el("li", "wb-list-item");
      const top = el("div", "wb-row");
      top.append(
        badge(
          ev.byteIdenticalVerified ? "Byte-Identical OK" : "Mismatch",
          ev.byteIdenticalVerified,
        ),
        el("strong", undefined, `${ev.turnId} (${ev.provenance})`),
        el(
          "span",
          "wb-muted",
          `discarded=${ev.mutatedBytesDiscarded} B · surviving=${ev.survivingPoisonedBytes} B · ${ev.rollbackLatencyMs} ms`,
        ),
      );
      const detail = el(
        "div",
        "wb-muted",
        `pre=${ev.preSha256.slice(0, 12)}… == post=${ev.postSha256.slice(0, 12)}… (poison=${ev.shadowPoisonedSha256.slice(0, 12)}…) · ${ev.reason}`,
      );
      li.append(top, detail);
      rbList.append(li);
    }
  }
  shadowCard.append(rbList);
  root.append(shadowCard);

  // 4. Dual-Head Partition Audit Trail Card
  const auditCard = el("div", "wb-card");
  auditCard.id = "os-audit-card";
  auditCard.append(el("h3", undefined, "Dual-Head Partition & Watermark Audit Log"));
  const auditList = el("ul", "wb-list");
  auditList.id = "os-audit-events-list";
  if (snapshot.omni.recentEvents.length === 0) {
    auditList.append(el("li", "wb-muted", "No dual-head omni partition events recorded yet."));
  } else {
    for (const ev of snapshot.omni.recentEvents.slice(0, 15)) {
      const li = el("li", "wb-list-item");
      const top = el("div", "wb-row");
      const ok =
        ev.kind === "backchannel_emitted" || ev.kind === "policy_watermark_committed"
          ? true
          : ev.kind === "tool_barrier_opened"
            ? null
            : false;
      top.append(
        badge(ev.kind, ok),
        el("strong", undefined, `${ev.turnId}${ev.toolName ? ` · ${ev.toolName}` : ""}`),
        el(
          "span",
          "wb-muted",
          `${ev.provenanceTag ?? "no-audio"}${ev.latencyMs !== null ? ` · ${ev.latencyMs} ms` : ""}`,
        ),
      );
      li.append(top, el("div", "wb-muted", ev.detail));
      auditList.append(li);
    }
  }
  auditCard.append(auditList);
  root.append(auditCard);

  container.append(root);
}
