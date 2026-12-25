import type {
  CompiledSkillInspectorItem,
  PolicyConflictGraph,
  ReplayInspectResult,
  ReplayTurnView,
} from "../../../shared/missionControl.ts";
import { button, el, onPress, pagedList } from "../workbench/dom.ts";

export interface PolicyReplayHandlers {
  onVerifyPolicies(): Promise<PolicyConflictGraph>;
  onSkillAction(id: string, action: "ratify" | "revoke"): Promise<unknown>;
  onRunReplay(bundlePath?: string): Promise<ReplayInspectResult>;
}

function buildPolicyGraphSvg(graph: PolicyConflictGraph): HTMLElement {
  const wrap = el("div", "dag-svg");
  const svgNs = "http://www.w3.org/2000/svg";
  const rowH = 38;
  const height = Math.max(120, graph.nodes.length * rowH + 24);
  const svg = document.createElementNS(svgNs, "svg");
  // Drawn in its own units and sized in rem: the whole picture grows with his text size.
  svg.setAttribute("viewBox", `0 0 750 ${height}`);
  svg.setAttribute("width", `${750 / 16}rem`);
  svg.setAttribute("height", `${height / 16}rem`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "Policy conflict graph");

  const positions = new Map<string, { x: number; y: number }>();
  const leftNodes = graph.nodes.filter((n) => n.kind === "config");
  const midNodes = graph.nodes.filter((n) => n.kind === "order" || n.kind === "skill" || n.kind === "watch");
  const rightNodes = graph.nodes.filter((n) => n.kind === "finding");

  const placeColumn = (nodes: typeof graph.nodes, x: number): void => {
    nodes.forEach((n, idx) => {
      positions.set(n.id, { x, y: 20 + idx * rowH });
    });
  };
  placeColumn(leftNodes, 12);
  placeColumn(midNodes, 260);
  placeColumn(rightNodes, 520);

  for (const edge of graph.edges) {
    const a = positions.get(edge.from);
    const b = positions.get(edge.to);
    if (!a || !b) continue;
    const line = document.createElementNS(svgNs, "line");
    line.setAttribute("x1", String(a.x + 220));
    line.setAttribute("y1", String(a.y + 13));
    line.setAttribute("x2", String(b.x));
    line.setAttribute("y2", String(b.y + 13));
    line.setAttribute("class", `dag-edge ${edge.relation}`);
    svg.appendChild(line);
  }

  for (const node of graph.nodes) {
    const pos = positions.get(node.id);
    if (!pos) continue;
    const rect = document.createElementNS(svgNs, "rect");
    rect.setAttribute("x", String(pos.x));
    rect.setAttribute("y", String(pos.y));
    rect.setAttribute("width", "220");
    rect.setAttribute("height", "26");
    rect.setAttribute("rx", "6");
    rect.setAttribute("class", `dag-node ${node.severity ?? ""}`);
    svg.appendChild(rect);

    const text = document.createElementNS(svgNs, "text");
    text.setAttribute("x", String(pos.x + 8));
    text.setAttribute("y", String(pos.y + 18));
    text.setAttribute("class", "dag-title");
    text.setAttribute("font-size", "13");
    text.textContent = node.label.slice(0, 26);
    svg.appendChild(text);
  }

  wrap.appendChild(svg);
  return wrap;
}

export function renderPolicyReplayPanel(
  container: HTMLElement,
  policyGraph: PolicyConflictGraph,
  skills: readonly CompiledSkillInspectorItem[],
  turns: readonly ReplayTurnView[],
  handlers: PolicyReplayHandlers,
): void {
  container.replaceChildren();

  // 1. Policy audit + conflict graph
  const policyCard = el("div", "card");
  const pHead = el("div", "card-header");
  const pInfo = el("div");
  pInfo.appendChild(el("h2", "card-title", "Do her rules fit together?"));
  pInfo.appendChild(
    el(
      "p",
      "muted",
      `Serious: ${policyGraph.counts.critical} · Warnings: ${policyGraph.counts.warning} · Notes: ${policyGraph.counts.info}`,
    ),
  );
  pHead.appendChild(pInfo);

  const pActions = el("div", "btn-row");
  pActions.appendChild(
    el(
      "span",
      `badge ${policyGraph.ok ? "ok" : "critical"}`,
      policyGraph.ok ? "They fit together" : "Two rules contradict each other",
    ),
  );
  const verifyBtn = button("Check again");
  onPress(verifyBtn, () => handlers.onVerifyPolicies());
  pActions.appendChild(verifyBtn);
  pHead.appendChild(pActions);
  policyCard.appendChild(pHead);
  policyCard.appendChild(buildPolicyGraphSvg(policyGraph));

  for (const f of policyGraph.findings) {
    const row = el("div", "list-row");
    const top = el("div", "list-row-top");
    top.appendChild(el("strong", "", `${f.code} — ${f.subject}`));
    top.appendChild(el("span", `badge ${f.severity}`, f.severity));
    row.appendChild(top);
    row.appendChild(el("div", "", f.message));
    row.appendChild(el("div", "muted", `What helps: ${f.remediation}`));
    policyCard.appendChild(row);
  }
  container.appendChild(policyCard);

  // 2. Compiled skills
  const skillCard = el("div", "card");
  const skillHead = el("div", "list-row-top");
  skillHead.appendChild(el("h2", "card-title", `Compiled Skills (${skills.length})`));
  skillHead.appendChild(el("span", "badge warn", "Ratification-Gated"));
  skillCard.appendChild(skillHead);
  skillCard.appendChild(
    el(
      "p",
      "muted",
      "Compiled skills stay blocked while proposed or untrusted. Once explicitly ratified, active skills expose skill:<slug> tools to live chat with per-step approval.",
    ),
  );
  if (skills.length === 0) {
    skillCard.appendChild(el("p", "muted", "No compiled skills registered."));
  } else {
    for (const skill of skills) {
      const row = el("div", "list-row");
      const top = el("div", "list-row-top");
      top.appendChild(el("strong", "", `${skill.name} (${skill.slug})`));
      const right = el("div", "btn-row");
      right.appendChild(el("span", `badge ${skill.status}`, skill.status));
      if (skill.status === "proposed") {
        const ratifyBtn = button("Allow this skill");
        onPress(ratifyBtn, () => handlers.onSkillAction(skill.id, "ratify"));
        right.appendChild(ratifyBtn);
      }
      if (skill.status !== "revoked") {
        const revokeBtn = button("Switch it off", "btn btn-danger");
        onPress(revokeBtn, () => handlers.onSkillAction(skill.id, "revoke"));
        right.appendChild(revokeBtn);
      }
      top.appendChild(right);
      row.appendChild(top);
      row.appendChild(
        el(
          "div",
          "muted",
          `${skill.stepCount} step(s) · capabilities: ${skill.requiredCapabilities.join(", ") || "none"}`,
        ),
      );
      if (skill.driftReason) row.appendChild(el("div", "muted", `Note: ${skill.driftReason}`));
      skillCard.appendChild(row);
    }
  }
  container.appendChild(skillCard);

  // 3. Replay & Turn Debugger
  const replayCard = el("div", "card");
  const rHead = el("div", "card-header");
  rHead.appendChild(
    el("h2", "card-title", `Recent turns against today's rules (${turns.length})`),
  );
  const replayBtn = button("Check them against the rules");
  const replayOut = el("div", "muted", "Checks whether each tool call of the last turns would be answered the same way by the rules of now. Her brain is not asked.");
  onPress(replayBtn, () =>
    handlers.onRunReplay().then((res) => {
        replayOut.replaceChildren();
        replayOut.appendChild(el("div", "", res.message));
        if (res.report && res.report.diffs.length > 0) {
          for (const d of res.report.diffs) {
            replayOut.appendChild(
              el(
                "div",
                "badge critical",
                `Drift [${d.snapshotId} #${d.callIndex}] ${d.tool}: ${d.expectedDecision} -> ${d.actualDecision}`,
              ),
            );
          }
        }
    }),
  );
  rHead.appendChild(replayBtn);
  replayCard.appendChild(rHead);
  replayCard.appendChild(replayOut);

  const drawTurn = (turn: ReplayTurnView): HTMLElement => {
    const row = el("div", "list-row");
    const top = el("div", "list-row-top");
    top.appendChild(el("strong", "", turn.said || "(nothing said)"));
    top.appendChild(el("span", "badge", `${turn.brain} · ${turn.offered.length} tools`));
    row.appendChild(top);
    for (const c of turn.calls) {
      row.appendChild(
        el(
          "div",
          "muted",
          `  -> ${c.tool} [${c.outcome}${c.gate ? ` / gate=${c.gate}` : ""}] (${c.ms} ms)`,
        ),
      );
    }
    if (turn.replyPreview) {
      row.appendChild(el("div", "muted", `Reply: ${turn.replyPreview}`));
    }
    return row;
  };
  replayCard.appendChild(pagedList(container, turns, { key: (turn) => turn.id, draw: drawTurn, size: 20 }));
  container.appendChild(replayCard);
}
