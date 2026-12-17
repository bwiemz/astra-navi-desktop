import type {
  A2aFleetMissionView,
  A2aFleetNodeView,
  A2aFleetSnapshot,
  A2aFleetStepView,
  A2aFleetWorkbenchBridge,
  SignedAaifAgentCard,
} from "../../../shared/v64A2aFleetIpc.ts";
import { el } from "./dom.ts";

/**
 * Live Workbench *Personal Fleet DAG* Panel (`src/renderer/src/workbench/fleetDagPanel.ts`).
 *
 * Displays:
 * - Enrolled personal fleet nodes with signed Ed25519 AAIF Agent Card verification status,
 *   pinned 64-hex TLS DER SHA-256 certificate fingerprints, GPU/VRAM telemetry, and skills/MCP tools.
 * - Live Mission DAG visualizer showing step states, dependency edges, target node, VRAM/cost
 *   metrics, verified SHA-256 artifact digests, 1-click Owner Approve / Deny controls for
 *   gated `write_or_destructive` remote edges, and Mission Abort/Cancel controls.
 *
 * Pure DOM construction (`document.createElement` / `textContent`), zero unsafe HTML sinks.
 */

function badgeClassForCardStatus(node: A2aFleetNodeView): string {
  if (node.cardVerified && !node.revoked) return "badge ok";
  if (node.cardStatus === "expired") return "badge warn";
  return "badge critical";
}

function cardStatusLabel(node: A2aFleetNodeView): string {
  if (node.revoked || node.cardStatus === "revoked") return "Revoked";
  switch (node.cardStatus) {
    case "verified":
      return "Signed Card Verified";
    case "expired":
      return "Card Expired";
    case "pin_mismatch":
      return "TLS Pin Mismatch";
    case "forged":
    default:
      return "Signature Invalid";
  }
}

function badgeClassForStepStatus(status: A2aFleetStepView["status"]): string {
  switch (status) {
    case "completed":
      return "badge ok";
    case "awaiting_owner_approval":
    case "running":
    case "ready":
      return "badge warn";
    case "failed":
    case "rejected":
    case "cancelled":
      return "badge critical";
    default:
      return "badge";
  }
}

function stepStatusLabel(status: A2aFleetStepView["status"]): string {
  switch (status) {
    case "awaiting_owner_approval":
      return "Awaiting Owner Approval";
    case "completed":
      return "Completed";
    case "running":
      return "Running";
    case "ready":
      return "Ready";
    case "failed":
      return "Failed";
    case "rejected":
      return "Denied";
    case "cancelled":
      return "Cancelled";
    default:
      return "Pending";
  }
}

function badgeClassForMissionStatus(status: A2aFleetMissionView["status"]): string {
  switch (status) {
    case "completed":
      return "badge ok";
    case "awaiting_owner_approval":
    case "running":
      return "badge warn";
    default:
      return "badge critical";
  }
}

export function renderWorkbenchFleetDagPanel(
  container: HTMLElement,
  snapshot: A2aFleetSnapshot,
  ops: {
    a2aFleet: A2aFleetWorkbenchBridge;
    setStatus(msg: string): void;
    refresh(): Promise<void>;
  },
): void {
  const wrap = el("div", "stack");
  wrap.id = "a2a-fleet-dag-root";

  // 1. Orchestrator Security & Fleet Status Banner
  const headerCard = el("div", "card stack");
  const topRow = el("div", "row-between");
  topRow.append(
    el("strong", undefined, "AAIF A2A + MCP Personal Fleet Orchestrator"),
    el("span", "badge ok", "Pinned mTLS + Ed25519 Signed Cards"),
  );
  headerCard.append(
    topRow,
    el(
      "p",
      "muted",
      "Verifies peer Ed25519 AAIF Agent Cards and pre-transmit 64-hex DER SHA-256 TLS pins before negotiating any task. Cross-node isolation hard-blocks owner_vault, raw conversation history, and credentials. Every write_or_destructive remote DAG edge halts fail-closed until verified local Owner confirmation or a non-replayed paired Phone/Watch CrossDeviceApprovalToken arrives.",
    ),
  );

  const metaBadges = el("div", "btn-row");
  metaBadges.append(
    el("span", "badge mono", `Local Node: ${snapshot.localNodeId}`),
    el("span", "badge", `Enrolled Nodes: ${snapshot.nodes.length}`),
    el("span", "badge", `Mission DAGs: ${snapshot.missions.length}`),
    el("span", "badge", `Station WS Clients: ${snapshot.stationConnectedClients}`),
  );
  if (snapshot.localCertSha256) {
    metaBadges.append(
      el("span", "badge mono", `Local TLS Pin: ${snapshot.localCertSha256.slice(0, 16)}…`),
    );
  }
  if (snapshot.handsOff) {
    metaBadges.append(el("span", "badge critical", "Hands-Off Active (Dispatch Blocked)"));
  }
  if (snapshot.vaultLocked) {
    metaBadges.append(el("span", "badge warn", "Vault Locked (Read-Only + Abort Only)"));
  }
  headerCard.append(metaBadges);
  wrap.append(headerCard);

  // 2. Enrolled Fleet Nodes & Signed Agent Card Enrollment
  const nodesCard = el("div", "card stack");
  nodesCard.append(
    el("h2", undefined, "Enrolled Fleet Nodes & Signed Agent Cards"),
    el(
      "p",
      "muted",
      "Only private LAN, loopback, or Tailscale HTTPS peers presenting a valid unexpired Ed25519 Agent Card and matching TLS DER SHA-256 pin may execute fleet tasks.",
    ),
  );

  const nodesList = el("div", "stack");
  nodesList.id = "a2a-fleet-nodes-list";

  if (snapshot.nodes.length === 0) {
    nodesList.append(
      el(
        "div",
        "muted",
        "No fleet nodes enrolled yet. Paste a peer's signed AAIF Agent Card JSON below to enroll.",
      ),
    );
  } else {
    for (const node of snapshot.nodes) {
      const row = el("div", "list-row stack");
      row.dataset["fleetNodeId"] = node.nodeId;

      const rowHead = el("div", "row-between");
      const titleGroup = el("div");
      titleGroup.append(
        el("strong", undefined, `${node.displayName} (${node.nodeId})`),
        el("div", "mono muted", node.endpoint),
      );
      const actionGroup = el("div", "btn-row");
      actionGroup.append(el("span", badgeClassForCardStatus(node), cardStatusLabel(node)));
      if (!node.revoked) {
        const revokeBtn = el("button", "btn-danger", "Revoke Peer");
        revokeBtn.type = "button";
        revokeBtn.dataset["a2aRevokeNode"] = node.nodeId;
        revokeBtn.disabled = snapshot.vaultLocked;
        revokeBtn.addEventListener("click", async () => {
          revokeBtn.disabled = true;
          try {
            const res = await ops.a2aFleet.revokeNode(node.nodeId);
            ops.setStatus(res.message);
            await ops.refresh();
          } catch (error) {
            ops.setStatus(error instanceof Error ? error.message : String(error));
          }
        });
        actionGroup.append(revokeBtn);
      }
      rowHead.append(titleGroup, actionGroup);
      row.append(rowHead);

      const telemetryRow = el("div", "btn-row");
      telemetryRow.append(
        el("span", "badge mono", `TLS Pin: ${node.pinnedCertSha256.slice(0, 16)}…`),
        el(
          "span",
          "badge",
          `VRAM: ${node.vramFreeMb}/${node.vramTotalMb} MiB${node.gpuModel ? ` (${node.gpuModel})` : ""}`,
        ),
        el("span", "badge", `Skills: ${node.skills.map((s) => s.id).join(", ") || "none"}`),
      );
      if (node.mcpTools.length > 0) {
        telemetryRow.append(el("span", "badge mono", `MCP: ${node.mcpTools.join(", ")}`));
      }
      row.append(telemetryRow);

      if (node.cardError) {
        row.append(el("div", "muted", `Verification detail: ${node.cardError}`));
      }
      nodesList.append(row);
    }
  }
  nodesCard.append(nodesList);

  const enrollForm = el("div", "stack");
  const cardInput = document.createElement("textarea");
  cardInput.id = "a2a-fleet-card-json";
  cardInput.rows = 3;
  cardInput.placeholder = '{"protocolVersion":"1.0","nodeId":"worker-1",...}';
  cardInput.setAttribute("aria-label", "Signed AAIF Agent Card JSON");
  const enrollRow = el("div", "toolbar");
  const enrollBtn = el("button", "btn-primary", "Verify & Enroll Signed Card");
  enrollBtn.id = "a2a-fleet-enroll-btn";
  enrollBtn.type = "button";
  enrollBtn.disabled = snapshot.handsOff || snapshot.vaultLocked;
  enrollBtn.addEventListener("click", async () => {
    const raw = cardInput.value.trim();
    if (!raw) {
      ops.setStatus("Paste a signed AAIF Agent Card JSON object first.");
      return;
    }
    let parsed: SignedAaifAgentCard;
    try {
      parsed = JSON.parse(raw) as SignedAaifAgentCard;
    } catch {
      ops.setStatus("Invalid JSON in Agent Card input.");
      return;
    }
    enrollBtn.disabled = true;
    try {
      const res = await ops.a2aFleet.enrollNode({ card: parsed });
      ops.setStatus(res.message);
      if (res.ok) cardInput.value = "";
      await ops.refresh();
    } catch (error) {
      ops.setStatus(error instanceof Error ? error.message : String(error));
    }
  });
  enrollRow.append(enrollBtn);
  enrollForm.append(cardInput, enrollRow);
  nodesCard.append(enrollForm);
  wrap.append(nodesCard);

  // 3. Live Mission DAG Visualizer
  const dagCard = el("div", "card stack");
  dagCard.append(
    el("h2", undefined, "Live Personal Fleet Mission DAGs"),
    el(
      "p",
      "muted",
      "Real-time step states, target nodes, VRAM/cost telemetry, verified SHA-256 artifact digests, 1-click Owner Approval for gated remote writes, and instant Abort with 0 orphan processes.",
    ),
  );

  const dagList = el("div", "stack");
  dagList.id = "a2a-fleet-dag-list";

  if (snapshot.missions.length === 0) {
    dagList.append(
      el("div", "muted", "No fleet Mission DAGs have been dispatched in this session yet."),
    );
  } else {
    for (const mission of snapshot.missions) {
      const mBox = el("div", "card stack");
      mBox.dataset["fleetMissionId"] = mission.missionId;

      const mHead = el("div", "row-between");
      const mTitle = el("div");
      mTitle.append(
        el("strong", undefined, mission.title),
        el(
          "div",
          "mono muted",
          `${mission.missionId} · ${mission.completedSteps}/${mission.totalSteps} steps · peak VRAM ${mission.totalVramPeakMb} MiB · $${mission.totalCostUsd.toFixed(4)}`,
        ),
      );
      const mActions = el("div", "btn-row");
      mActions.append(
        el("span", badgeClassForMissionStatus(mission.status), mission.status.toUpperCase()),
      );
      const active =
        mission.status === "running" || mission.status === "awaiting_owner_approval";
      if (active) {
        const abortBtn = el("button", "btn-danger", "Abort / Cancel");
        abortBtn.type = "button";
        abortBtn.dataset["a2aAbortMission"] = mission.missionId;
        abortBtn.addEventListener("click", async () => {
          abortBtn.disabled = true;
          try {
            const res = await ops.a2aFleet.abortMission(
              mission.missionId,
              "Owner clicked Abort in Workbench Personal Fleet DAG.",
            );
            ops.setStatus(res.message);
            await ops.refresh();
          } catch (error) {
            ops.setStatus(error instanceof Error ? error.message : String(error));
          }
        });
        mActions.append(abortBtn);
      }
      mHead.append(mTitle, mActions);
      mBox.append(mHead);

      if (mission.error) {
        mBox.append(el("div", "muted", `Mission note: ${mission.error}`));
      }

      for (const step of mission.steps) {
        const sRow = el("div", "list-row stack");
        sRow.dataset["fleetStepId"] = step.id;
        sRow.dataset["fleetStepStatus"] = step.status;

        const sTop = el("div", "row-between");
        const sInfo = el("div");
        const depLabel =
          step.dependsOn.length > 0 ? ` ← depends on [${step.dependsOn.join(", ")}]` : " (root)";
        sInfo.append(
          el("strong", undefined, `${step.id}: ${step.title}`),
          el("div", "mono muted", `Node: ${step.targetNodeId} · Skill: ${step.skill}${depLabel}`),
        );
        const sBadges = el("div", "btn-row");
        sBadges.append(
          el(
            "span",
            step.accessClass === "write_or_destructive" ? "badge warn" : "badge",
            step.accessClass === "write_or_destructive" ? "Write / Owner Gate" : "Read-Only",
          ),
          el("span", badgeClassForStepStatus(step.status), stepStatusLabel(step.status)),
        );
        sTop.append(sInfo, sBadges);
        sRow.append(sTop);

        const metrics = el("div", "btn-row");
        if (step.vramUsedMb !== undefined) {
          metrics.append(el("span", "badge", `VRAM: ${step.vramUsedMb} MiB`));
        }
        if (step.costUsd !== undefined) {
          metrics.append(el("span", "badge", `Cost: $${step.costUsd.toFixed(4)}`));
        }
        if (step.durationMs !== undefined) {
          metrics.append(el("span", "badge", `${step.durationMs} ms`));
        }
        if (step.approvedBy) {
          metrics.append(el("span", "badge ok", `Approved: ${step.approvedBy}`));
        }
        if (step.artifactSha256) {
          metrics.append(
            el(
              "span",
              "badge ok mono",
              `SHA-256: ${step.artifactSha256.slice(0, 16)}…${step.artifactName ? ` (${step.artifactName})` : ""}`,
            ),
          );
        }
        if (metrics.childElementCount > 0) {
          sRow.append(metrics);
        }

        if (step.outputSummary) {
          sRow.append(el("div", "muted", step.outputSummary));
        }
        if (step.error) {
          sRow.append(el("div", "muted", `Error: ${step.error}`));
        }

        if (step.status === "awaiting_owner_approval") {
          const gateRow = el("div", "toolbar");
          const approveBtn = el("button", "btn-primary", "Owner Approve Write Edge");
          approveBtn.type = "button";
          approveBtn.dataset["a2aApproveStep"] = step.id;
          approveBtn.dataset["a2aMissionId"] = mission.missionId;
          approveBtn.disabled = snapshot.handsOff || snapshot.vaultLocked;
          approveBtn.addEventListener("click", async () => {
            approveBtn.disabled = true;
            try {
              const res = await ops.a2aFleet.approveStep({
                missionId: mission.missionId,
                stepId: step.id,
                allow: true,
                ownerConfirmed: true,
                byEndpoint: "desktop",
              });
              ops.setStatus(res.message);
              await ops.refresh();
            } catch (error) {
              ops.setStatus(error instanceof Error ? error.message : String(error));
            }
          });

          const denyBtn = el("button", "btn-danger", "Deny");
          denyBtn.type = "button";
          denyBtn.dataset["a2aDenyStep"] = step.id;
          denyBtn.dataset["a2aMissionId"] = mission.missionId;
          denyBtn.disabled = snapshot.vaultLocked;
          denyBtn.addEventListener("click", async () => {
            denyBtn.disabled = true;
            try {
              const res = await ops.a2aFleet.approveStep({
                missionId: mission.missionId,
                stepId: step.id,
                allow: false,
                ownerConfirmed: true,
                byEndpoint: "desktop",
              });
              ops.setStatus(res.message);
              await ops.refresh();
            } catch (error) {
              ops.setStatus(error instanceof Error ? error.message : String(error));
            }
          });

          gateRow.append(approveBtn, denyBtn);
          sRow.append(gateRow);
        }

        mBox.append(sRow);
      }

      dagList.append(mBox);
    }
  }

  dagCard.append(dagList);
  wrap.append(dagCard);

  container.replaceChildren(wrap);
}
