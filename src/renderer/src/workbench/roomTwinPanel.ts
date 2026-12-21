import type {
  RoomTwinActionResult,
  RoomTwinSnapshotView,
  RoomTwinWorkbenchBridge,
} from "../../../shared/v93RoomTwinIpc.ts";
import { el } from "./dom.ts";

/**
 * Pure-DOM Workbench *3D Room Twin & Stereo AR* panel
 * (`src/renderer/src/workbench/roomTwinPanel.ts`).
 *
 * Built strictly with `document.createElement` + `textContent` (zero unsafe DOM HTML sinks).
 * Surfaces:
 * 1. Local Encrypted 3D Room Digital Twin (`Clio` BSD-2-Clause + opt-in `SpatialLM-Qwen-0.5B`
 *    CC-BY-4.0, `room-digital-twin.enc`, Game-Mode auto-pause, `< 1.5 GB` VRAM / `< 2 GB` RAM
 *    `ResourceGovernor` telemetry, Zero-Raw-Video-Retention & `0` outbound network traffic).
 * 2. Tracked room zones, oriented 3D bounding boxes, live spatial recall query input
 *    (*"where did I leave my soldering iron?"*), and 1-click **Erase Room Twin** (7-surface erasure).
 * 3. FLAME-Free `ICT-FaceKit` (`MIT`) 9-band L2 ambient room-probe relighting (`< 2 ms` @ `60 FPS`,
 *    `0` FLAME/HOV-SG/MonoGS/RTG-SLAM/InsightFace SBOM hits).
 * 4. Tethered OpenXR Stereo AR (`XREAL Aura` ~70° FoV, `< 3 cm` 6DoF room-anchor drift,
 *    `X25519MLKEM768` pinned TLS, honest hardware attach state).
 */

export interface RoomTwinPanelDeps {
  readonly roomTwin: RoomTwinWorkbenchBridge;
  setStatus(msg: string): void;
  refresh(): Promise<void>;
}

export interface RoomTwinPanelUiState {
  recallQueryDraft: string;
  lastRecallMessage: string | null;
}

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

function formatMb(bytes: number): string {
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

export function renderWorkbenchRoomTwinPanel(
  container: HTMLElement,
  snapshot: RoomTwinSnapshotView,
  uiState: RoomTwinPanelUiState,
  deps: RoomTwinPanelDeps,
): void {
  container.replaceChildren();
  const root = el("div", "wb-stack");
  root.id = "room-twin-root";

  const act = (fn: () => Promise<RoomTwinActionResult>, updateRecall = false) => async () => {
    try {
      const res = await fn();
      if (updateRecall) uiState.lastRecallMessage = res.message;
      deps.setStatus(res.message);
      renderWorkbenchRoomTwinPanel(container, res.snapshot, uiState, deps);
    } catch (error) {
      deps.setStatus(error instanceof Error ? error.message : String(error));
      await deps.refresh();
    }
  };

  if (snapshot.vaultLocked) {
    const banner = el(
      "div",
      "wb-card",
      "Encrypted vault is locked. Tracked 3D room zones, spatial object coordinates, and recall history are redacted fail-closed until unlocked.",
    );
    banner.id = "rt-locked-banner";
    root.append(banner);
  }

  // 1. Room Digital Twin Privacy, Resource Caps & SBOM Card
  const twinCard = el("div", "wb-card");
  twinCard.id = "rt-twin-card";
  twinCard.append(
    el("h2", undefined, "Local Encrypted 3D Room Digital Twin (Clio BSD-2-Clause + SpatialLM-0.5B)"),
  );

  const badges = el("div", "wb-row");
  badges.append(
    badge(
      snapshot.twin.enabled ? "Room Twin: ON" : "Room Twin: OFF (default)",
      snapshot.twin.enabled ? true : null,
      "rt-enabled-badge",
    ),
    badge(
      snapshot.twin.gameModePaused
        ? `Game-Mode Auto-Pause: PAUSED (${snapshot.twin.gameModePausedDrops} skipped)`
        : "Game-Mode Auto-Pause: ARMED",
      snapshot.twin.gameModePaused ? false : true,
      "rt-gamemode-badge",
    ),
    badge(
      `VRAM ${formatMb(snapshot.twin.allocatedVramBytes)} / 1500 MB · RAM ${formatMb(snapshot.twin.allocatedRamBytes)} / 2000 MB`,
      snapshot.twin.allocatedVramBytes < snapshot.twin.configuredMaxVramBytes &&
        snapshot.twin.allocatedRamBytes < snapshot.twin.configuredMaxRamBytes,
      "rt-budget-badge",
    ),
    badge(
      snapshot.sbomGate.ok
        ? `SBOM Gate: 0 Banned Hits (${snapshot.sbomGate.pinnedCount}/${snapshot.sbomGate.checkedEntries} clean)`
        : `SBOM Violations: ${snapshot.sbomGate.bannedHits}`,
      snapshot.sbomGate.ok,
      "rt-sbom-badge",
    ),
    badge(
      snapshot.twin.sealedFileExists
        ? `${snapshot.twin.sealedFile} (${snapshot.twin.sealedBytes} B sealed)`
        : `${snapshot.twin.sealedFile} (0 cold-boot writes)`,
      !snapshot.twin.tamperLatched,
      "rt-storage-badge",
    ),
  );
  twinCard.append(badges);

  const privacyLine = el(
    "p",
    undefined,
    `Zero-Raw-Video-Retention: ${snapshot.twin.volatileBytesZeroized} volatile RAM B zeroized (${snapshot.twin.volatileFramesProcessed} frames, ${snapshot.twin.rawMediaRejections} raw-media rejections) · ` +
      `0 Outbound Network Traffic (${snapshot.twin.outboundNetworkBlocks} non-loopback blocked) · ` +
      `Tamper Latch: ${snapshot.twin.tamperLatched ? "LATCHED" : "clean"}`,
  );
  privacyLine.id = "rt-privacy-stats-line";
  twinCard.append(privacyLine);

  const controlsRow = el("div", "wb-row");
  const toggleBtn = button(
    "rt-toggle-enabled-btn",
    snapshot.twin.enabled ? "Disable Room Twin" : "Enable Room Twin",
    "btn-primary",
  );
  const spatialLmBtn = button(
    "rt-toggle-spatiallm-btn",
    snapshot.twin.spatialLmOptIn ? "Disable SpatialLM-0.5B (CC-BY-4.0)" : "Enable SpatialLM-0.5B (Opt-In)",
  );
  const diagBtn = button("rt-diagnostic-btn", "Run SBOM & Relighting Diagnostic");
  const eraseBtn = button("rt-erase-all-btn", "Erase Room Twin");
  if (snapshot.vaultLocked) {
    toggleBtn.disabled = true;
    spatialLmBtn.disabled = true;
    diagBtn.disabled = true;
    eraseBtn.disabled = true;
  }
  toggleBtn.addEventListener("click", () => {
    void act(() => deps.roomTwin.configure({ enabled: !snapshot.twin.enabled }))();
  });
  spatialLmBtn.addEventListener("click", () => {
    void act(() => deps.roomTwin.configure({ spatialLmOptIn: !snapshot.twin.spatialLmOptIn }))();
  });
  diagBtn.addEventListener("click", () => {
    void act(() => deps.roomTwin.runDiagnostic())();
  });
  eraseBtn.addEventListener("click", () => {
    void act(() =>
      deps.roomTwin.erase({
        wipeAll: true,
        reason: "Owner triggered 1-click Erase Room Twin from Workbench (7-surface erasure)",
      }),
    )();
  });
  controlsRow.append(toggleBtn, spatialLmBtn, diagBtn, eraseBtn);
  twinCard.append(controlsRow);

  const diagLine = el(
    "p",
    "wb-muted",
    snapshot.lastDiagnosticSummary ?? snapshot.sbomGate.detail,
  );
  diagLine.id = "rt-diagnostic-line";
  twinCard.append(diagLine);
  root.append(twinCard);

  // 2. Tracked Room Zones, 3D Objects & Live Spatial Recall Card
  const recallCard = el("div", "wb-card");
  recallCard.id = "rt-recall-card";
  recallCard.append(
    el("h3", undefined, `Tracked Room Zones & Spatial Recall (${snapshot.twin.objectCount} Objects)`),
  );

  const recallRow = el("div", "wb-row");
  const recallInput = el("input");
  recallInput.id = "rt-recall-query-input";
  recallInput.type = "text";
  recallInput.placeholder = "Where did I leave my soldering iron / AirPods / notebook?";
  recallInput.value = uiState.recallQueryDraft;
  recallInput.disabled = snapshot.vaultLocked;
  recallInput.setAttribute("aria-label", "Spatial recall query");
  recallInput.addEventListener("input", () => {
    uiState.recallQueryDraft = recallInput.value;
  });
  const recallBtn = button("rt-recall-query-btn", "Recall 3D Location");
  recallBtn.disabled = snapshot.vaultLocked;
  recallBtn.addEventListener("click", () => {
    const q = recallInput.value.trim();
    if (!q) {
      deps.setStatus("Enter an item question such as 'where did I leave my soldering iron?'.");
      return;
    }
    void act(() => deps.roomTwin.queryRecall(q), true)();
  });
  recallRow.append(recallInput, recallBtn);
  recallCard.append(recallRow);

  const recallOutput = el(
    "p",
    "wb-muted",
    uiState.lastRecallMessage ??
      (snapshot.twin.lastRecallQuery
        ? `Last spatial recall: "${snapshot.twin.lastRecallQuery}" (${snapshot.twin.lastRecallHitCount} hit(s))`
        : "Brain automatically injects matching local 3D Room Twin locations on spatial recall questions (0 bytes added to default prompts)."),
  );
  recallOutput.id = "rt-recall-output-line";
  recallCard.append(recallOutput);

  const zonesLine = el(
    "p",
    "wb-muted",
    snapshot.vaultLocked
      ? "Room zones redacted while locked."
      : snapshot.twin.roomZones.length > 0
        ? `Zones: ${snapshot.twin.roomZones.map((z) => `${z.roomZone} (${z.objectCount}, avg conf ${(z.meanConfidence * 100).toFixed(0)}%)`).join(" · ")}`
        : "No room zones tracked yet.",
  );
  zonesLine.id = "rt-zones-summary-line";
  recallCard.append(zonesLine);

  const objList = el("ul", "wb-list");
  objList.id = "rt-objects-list";
  if (snapshot.objects.length === 0) {
    objList.append(
      el(
        "li",
        "wb-muted",
        snapshot.vaultLocked
          ? "Tracked 3D object records are redacted while the vault is locked."
          : "0 3D semantic objects indexed in room-digital-twin.enc.",
      ),
    );
  } else {
    for (const obj of snapshot.objects.slice(0, 20)) {
      const li = el("li", "wb-list-item");
      const top = el("div", "wb-row");
      top.append(
        badge(obj.roomZone, true),
        el("strong", undefined, obj.objectLabel),
        el(
          "span",
          "wb-muted",
          `(${obj.center[0].toFixed(2)}m, ${obj.center[1].toFixed(2)}m, ${obj.center[2].toFixed(2)}m) · conf ${(obj.confidence * 100).toFixed(0)}% · ${obj.engineSource}`,
        ),
      );
      li.append(top);
      objList.append(li);
    }
  }
  recallCard.append(objList);
  root.append(recallCard);

  // 3. FLAME-Free ICT-FaceKit L2 Ambient Relighting Card
  const relightCard = el("div", "wb-card");
  relightCard.id = "rt-relighting-card";
  relightCard.append(
    el("h3", undefined, "FLAME-Free ICT-FaceKit (MIT) L2 Ambient Room-Probe Relighting"),
  );
  const rel = snapshot.relighting;
  const relBadges = el("div", "wb-row");
  relBadges.append(
    badge(`${rel.assetFamily} (${rel.spdxLicense}) · 0 FLAME Hashes`, true, "rt-relight-license-badge"),
    badge(
      rel.hasSamples && rel.p95FrameMs !== null
        ? `L2 9-Band SH: p95 ${rel.p95FrameMs.toFixed(3)} ms (< ${rel.frameBudgetMs} ms @ ${rel.targetFps} FPS)`
        : `L2 9-Band SH Ready (< ${rel.frameBudgetMs} ms @ ${rel.targetFps} FPS)`,
      rel.p95FrameMs === null ? null : rel.p95FrameMs < rel.frameBudgetMs,
      "rt-relight-latency-badge",
    ),
    badge("100% Custom-Mod Compatible (VRM 1.0 / MMD / GLB)", true, "rt-relight-mod-badge"),
  );
  relightCard.append(relBadges);
  relightCard.append(
    el(
      "p",
      "wb-muted",
      `Frames Computed: ${rel.framesComputed} · Last: ${rel.lastFrameMs !== null ? `${rel.lastFrameMs.toFixed(3)} ms` : "none"} · Volatile Probe Bytes Zeroized: ${rel.volatileProbeBytesZeroized} B`,
    ),
  );
  root.append(relightCard);

  // 4. Tethered OpenXR Stereo AR (XREAL Aura) Card
  const arCard = el("div", "wb-card");
  arCard.id = "rt-stereo-ar-card";
  arCard.append(
    el("h3", undefined, "Tethered OpenXR Stereo AR (XREAL Aura ~70° FoV · 6DoF Room Anchor)"),
  );
  const ar = snapshot.stereoAr;
  const arBadges = el("div", "wb-row");
  arBadges.append(
    badge(
      ar.hardwareAttached
        ? `${ar.profile.deviceName} Attached (${ar.stereo.stereoRenderHz} Hz)`
        : "No XREAL Aura Attached (Host Ready)",
      ar.hardwareAttached ? true : null,
      "rt-ar-hardware-badge",
    ),
    badge(
      `6DoF Drift: ${(ar.anchor.currentDriftMeters * 100).toFixed(2)} cm (max ${(ar.anchor.maxObservedDriftMeters * 100).toFixed(2)} cm < 3.0 cm)`,
      ar.anchor.driftWithin3Cm,
      "rt-ar-drift-badge",
    ),
    badge(
      `Transport: ${ar.transportTlsGroup} Pinned TLS · ${ar.profile.diagonalFovDeg}° FoV`,
      true,
      "rt-ar-tls-badge",
    ),
  );
  arCard.append(arBadges);
  arCard.append(
    el(
      "p",
      "wb-muted",
      `Anchor: ${ar.anchor.anchorId} (${ar.anchor.locked ? "locked" : "idle"}) · Relocalizations: ${ar.anchor.relocalizationCount} · Projected 3D Object Pins: ${ar.visiblePinCount}/${ar.projectedPinCount} in FoV`,
    ),
  );
  root.append(arCard);

  container.append(root);
}
