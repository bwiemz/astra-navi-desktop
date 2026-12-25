import type { PanelNode } from "./domBuilder.ts";
import { button, el, help, row, status } from "./rows.ts";

/** Set-up, first step, "More options": a program on this PC that has a brain already. */
export const ONBOARDING_V61_NODES: readonly PanelNode[] = [
  el(
    "div",
    { id: "wiz-v61-onboarding-panel", "data-panel": "onboarding-v61" },
    row(
      "Use Ollama, LM Studio or llama-server",
      [button("wiz-discover-local-btn", "Look for them")],
      {
        help: "Then nothing is downloaded.",
        after: [
          status(
            "wiz-discover-local-status",
            "Looks only on this PC. Nothing connects until you choose one.",
          ),
        ],
      },
    ),
    el("ul", {
      id: "wiz-local-servers-list",
      class: "machines",
      "aria-label": "Programs with a brain on this PC",
    }),
    row(
      "How well it fits",
      [
        el(
          "span",
          { id: "wiz-hw-fit-badge", class: "mcp-badge mcp-badge-off", role: "status", "aria-live": "polite" },
          "Looking",
        ),
      ],
      { after: [help("", { id: "wiz-hw-fit-detail", role: "status", "aria-live": "polite" })] },
    ),
  ),
];
