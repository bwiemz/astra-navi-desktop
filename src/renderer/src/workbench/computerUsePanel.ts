import type {
  ActionTransactionReceiptView,
  ComputerUseSnapshotView,
  ComputerUseWorkbenchBridge,
  GroundingTierIdView,
  GroundingTierOptionView,
} from "../../../shared/v72ComputerUseIpc.ts";

export interface ComputerUsePanelDeps {
  computerUse: ComputerUseWorkbenchBridge;
  setStatus(msg: string): void;
  refresh(): Promise<void>;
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

function renderTierCard(
  tier: GroundingTierOptionView,
  onSelect: (tierId: GroundingTierIdView) => void,
): HTMLElement {
  const card = el("div", "wb-card");
  card.dataset["groundingTier"] = tier.id;

  const head = el("div", "wb-card-head");
  const title = el("strong", undefined, tier.label);
  const licenseBadge = el("span", "wb-badge wb-badge-ok", `SPDX: ${tier.spdxLicense}`);
  const vramBadge = el(
    "span",
    "wb-badge",
    tier.extraVramGb === 0 ? "+0 GB VRAM (Default)" : `+${tier.extraVramGb.toFixed(1)} GB VRAM`,
  );
  const diskBadge = el(
    "span",
    tier.installedOnDisk ? "wb-badge wb-badge-ok" : "wb-badge wb-badge-warn",
    tier.installedOnDisk ? "Ready on disk" : "Opt-in download",
  );
  head.append(title, licenseBadge, vramBadge, diskBadge);

  const desc = el("p", "wb-muted", tier.description);
  const metaParts: string[] = [];
  if (tier.modelRepo && tier.modelRevision) {
    metaParts.push(`Model: ${tier.modelRepo}@${tier.modelRevision.slice(0, 10)}`);
  }
  if (tier.ggufRepo && tier.ggufRevision) {
    metaParts.push(`GGUF: ${tier.ggufRepo}@${tier.ggufRevision.slice(0, 10)}`);
  }
  const actions = el("div", "wb-inline-actions");
  const selectBtn = el(
    "button",
    tier.active ? "btn-primary" : "btn-secondary",
    tier.active ? "Active Tier" : "Select Tier",
  );
  selectBtn.type = "button";
  selectBtn.disabled = tier.active;
  selectBtn.dataset["selectTier"] = tier.id;
  selectBtn.addEventListener("click", () => onSelect(tier.id));
  actions.append(selectBtn);

  card.append(head, desc);
  if (metaParts.length > 0) {
    card.append(el("p", "wb-muted", metaParts.join(" · ")));
  }
  card.append(actions);
  return card;
}

function renderReceiptRow(receipt: ActionTransactionReceiptView): HTMLElement {
  const item = el("div", "wb-card");
  item.dataset["txId"] = receipt.id;
  item.dataset["txClassification"] = receipt.classification;

  const head = el("div", "wb-card-head");
  const name = el("strong", undefined, receipt.actionName);
  const statusPill = el(
    "span",
    receipt.ok ? "wb-badge wb-badge-ok" : "wb-badge wb-badge-warn",
    `${receipt.classification} · ${receipt.replanAction}`,
  );
  head.append(name, statusPill);
  if (receipt.visualTaintLatched) {
    head.append(el("span", "wb-badge wb-badge-warn", "visualTaint=true"));
  }
  if (receipt.cowRollback) {
    head.append(
      el(
        "span",
        receipt.cowRollback.verifiedByteIdentical ? "wb-badge wb-badge-ok" : "wb-badge wb-badge-warn",
        `CoW ${receipt.cowRollback.backend}: ${receipt.cowRollback.verifiedByteIdentical ? "byte-identical" : "unverified"}`,
      ),
    );
  }

  const metrics = el(
    "p",
    "wb-muted",
    `Pre-Act: ${receipt.preActLatencyMs.toFixed(2)} ms · Post-Act: ${receipt.postActLatencyMs.toFixed(2)} ms · HID clicks: ${receipt.hidInjectionsExecuted} · Attempts: ${receipt.attempts}`,
  );
  const summary = el("p", "wb-muted", receipt.summary);
  item.append(head, metrics, summary);
  return item;
}

/**
 * Pure DOM Workbench *Computer Use & Grounding* inspector (Phase v7.2 Track 1).
 * Built strictly via `document.createElement` and `textContent`.
 */
export function renderWorkbenchComputerUsePanel(
  container: HTMLElement,
  snapshot: ComputerUseSnapshotView,
  deps: ComputerUsePanelDeps,
): void {
  container.replaceChildren();

  // 1. Summary & Grounding Tier Selector Card
  const groundingCard = el("section", "wb-card");
  groundingCard.id = "computer-use-grounding-card";

  const gHead = el("div", "wb-card-head");
  gHead.append(
    el("h2", undefined, "2-Pass Native-DPI Visual Grounding & SPDX Pins"),
    el(
      "span",
      "wb-badge wb-badge-ok",
      `Pass 1 <= ${snapshot.groundingTelemetry.maxPass1EdgePx}px -> Pass 2 ${snapshot.groundingTelemetry.nativeDpiCropEdgePx}px/${snapshot.groundingTelemetry.wideCropEdgePx}px 1:1 DPI`,
    ),
    el(
      "span",
      "wb-badge wb-badge-ok",
      `Hard SPDX Bans: ${snapshot.spdxHardBanCount}`,
    ),
  );

  const tierRow = el("div", "wb-inline-actions");
  const tierLabel = el("label", "wb-muted", "Active Grounding Tier:");
  tierLabel.htmlFor = "computer-use-grounding-tier";
  const tierSelect = el("select");
  tierSelect.id = "computer-use-grounding-tier";
  tierSelect.setAttribute("aria-label", "Visual grounding tier");
  for (const tier of snapshot.groundingTiers) {
    const opt = document.createElement("option");
    opt.value = tier.id;
    opt.textContent = `${tier.label} (${tier.spdxLicense})`;
    opt.selected = tier.active;
    tierSelect.append(opt);
  }
  const applyTier = async (nextTier: GroundingTierIdView): Promise<void> => {
    tierSelect.disabled = true;
    try {
      const res = await deps.computerUse.setGroundingTier(nextTier);
      deps.setStatus(res.message);
      renderWorkbenchComputerUsePanel(container, res.snapshot, deps);
    } catch (error) {
      deps.setStatus(error instanceof Error ? error.message : String(error));
    } finally {
      tierSelect.disabled = false;
    }
  };
  tierSelect.addEventListener("change", () => {
    void applyTier(tierSelect.value as GroundingTierIdView);
  });
  tierRow.append(tierLabel, tierSelect);

  const tierGrid = el("div", "wb-stack");
  tierGrid.id = "computer-use-tier-list";
  for (const tier of snapshot.groundingTiers) {
    tierGrid.append(renderTierCard(tier, (id) => void applyTier(id)));
  }

  const bansNote = el(
    "p",
    "wb-muted",
    `Catalog Pin Gate Hard-Bans: ${snapshot.spdxHardBans.join(", ")}.`,
  );
  bansNote.id = "computer-use-spdx-bans";

  groundingCard.append(gHead, tierRow, tierGrid, bansNote);

  // 2. Native Rust Linux AT-SPI2 + Wayland ConnectToEIS / uinput Status Card
  const handsCard = el("section", "wb-card");
  handsCard.id = "computer-use-native-hands-card";

  const hHead = el("div", "wb-card-head");
  hHead.append(
    el("h2", undefined, "Native Linux Rust AT-SPI2 + Wayland ConnectToEIS"),
    el(
      "span",
      snapshot.nativeHands.nativeBinaryAvailable || snapshot.nativeHands.selectedBackend === "non-linux"
        ? "wb-badge wb-badge-ok"
        : "wb-badge wb-badge-warn",
      `Backend: ${snapshot.nativeHands.selectedBackend} (${snapshot.nativeHands.hidBackend})`,
    ),
  );

  const hMetrics = el("div", "wb-metrics");
  const mAtspi = el("div", "wb-metric");
  mAtspi.id = "computer-use-atspi-status";
  mAtspi.append(
    el("span", "wb-muted", "AT-SPI2 Direct D-Bus"),
    el("strong", undefined, snapshot.nativeHands.atspiDbusSupported ? "Enabled (Zero-Dep Rust)" : "Inactive"),
  );
  const mEis = el("div", "wb-metric");
  mEis.id = "computer-use-eis-status";
  mEis.append(
    el("span", "wb-muted", "Wayland ConnectToEIS"),
    el(
      "strong",
      undefined,
      snapshot.nativeHands.waylandEisAvailable
        ? "Ready (Portal EIS)"
        : snapshot.nativeHands.waylandEisSupported
          ? "Supported (Standby)"
          : "Unavailable",
    ),
  );
  const mUinput = el("div", "wb-metric");
  mUinput.id = "computer-use-uinput-status";
  mUinput.append(
    el("span", "wb-muted", "/dev/uinput Kernel HID"),
    el(
      "strong",
      undefined,
      snapshot.nativeHands.uinputWritable
        ? "Writable"
        : snapshot.nativeHands.uinputSupported
          ? "Supported (No rw perm)"
          : "Unavailable",
    ),
  );
  hMetrics.append(mAtspi, mEis, mUinput);

  const hSummary = el("p", "wb-muted", snapshot.nativeHands.summary);
  hSummary.id = "computer-use-native-hands-summary";

  const probeBtn = el("button", "btn-secondary", "Probe Native Hands");
  probeBtn.type = "button";
  probeBtn.id = "computer-use-probe-hands-btn";
  probeBtn.addEventListener("click", () => {
    probeBtn.disabled = true;
    void (async () => {
      try {
        const fresh = await deps.computerUse.probeNativeHands();
        deps.setStatus(`Probed native hands: ${fresh.nativeHands.hidBackend}`);
        renderWorkbenchComputerUsePanel(container, fresh, deps);
      } catch (error) {
        deps.setStatus(error instanceof Error ? error.message : String(error));
      } finally {
        probeBtn.disabled = false;
      }
    })();
  });
  handsCard.append(hHead, hMetrics, hSummary, probeBtn);

  // 3. Closed-Loop < 150 ms ActionTransaction & CoW Rollback History Card
  const txCard = el("section", "wb-card");
  txCard.id = "computer-use-action-tx-card";
  const tx = snapshot.actionTransaction;

  const txHead = el("div", "wb-card-head");
  txHead.append(
    el("h2", undefined, "Closed-Loop ActionTransaction & CoW Self-Healing"),
    el(
      "span",
      tx.p95PreActLatencyMs <= tx.preActBudgetMs ? "wb-badge wb-badge-ok" : "wb-badge wb-badge-warn",
      `Pre-Act p95: ${tx.p95PreActLatencyMs.toFixed(2)} / ${tx.preActBudgetMs} ms`,
    ),
    el(
      "span",
      tx.p95PostActLatencyMs <= tx.postActBudgetMs ? "wb-badge wb-badge-ok" : "wb-badge wb-badge-warn",
      `Post-Act p95: ${tx.p95PostActLatencyMs.toFixed(2)} / ${tx.postActBudgetMs} ms`,
    ),
  );

  const txMetrics = el("div", "wb-metrics");
  const mTotal = el("div", "wb-metric");
  mTotal.id = "computer-use-tx-totals";
  mTotal.append(
    el("span", "wb-muted", "Transactions"),
    el("strong", undefined, `${tx.totalTransactions} total (${tx.succeededCount} ok · ${tx.blockedPreActCount} pre-act blocked)`),
  );
  const mModals = el("div", "wb-metric");
  mModals.id = "computer-use-tx-modals";
  mModals.append(
    el("span", "wb-muted", "Fail-Closed Modal Pauses"),
    el("strong", undefined, `${tx.unexpectedModalPauses} paused · ${tx.bbonDisagreementsBlocked} bBoN blocked`),
  );
  const mCow = el("div", "wb-metric");
  mCow.id = "computer-use-tx-cow";
  mCow.append(
    el("span", "wb-muted", "CoW Rollbacks Verified"),
    el(
      "strong",
      undefined,
      `${tx.cowRollbacksVerifiedByteIdentical} / ${tx.cowRollbacksTriggered} byte-identical`,
    ),
  );
  txMetrics.append(mTotal, mModals, mCow);

  const selfTestBtn = el("button", "btn-primary", "Run Closed-Loop & CoW Self-Test");
  selfTestBtn.type = "button";
  selfTestBtn.id = "computer-use-run-selftest-btn";
  selfTestBtn.addEventListener("click", () => {
    selfTestBtn.disabled = true;
    void (async () => {
      try {
        const res = await deps.computerUse.runSelfTest();
        deps.setStatus(res.message);
        renderWorkbenchComputerUsePanel(container, res.snapshot, deps);
      } catch (error) {
        deps.setStatus(error instanceof Error ? error.message : String(error));
      } finally {
        selfTestBtn.disabled = false;
      }
    })();
  });

  const receiptsList = el("div", "wb-stack");
  receiptsList.id = "computer-use-tx-receipts";
  if (tx.recentReceipts.length === 0) {
    receiptsList.append(
      el(
        "p",
        "wb-muted",
        "No closed-loop ActionTransaction receipts recorded yet. Trigger a GUI action or run the self-test above.",
      ),
    );
  } else {
    for (const receipt of tx.recentReceipts) {
      receiptsList.append(renderReceiptRow(receipt));
    }
  }

  txCard.append(txHead, txMetrics, selfTestBtn, receiptsList);

  container.append(groundingCard, handsCard, txCard);
}
