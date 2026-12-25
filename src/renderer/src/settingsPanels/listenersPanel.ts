import type { PanelNode } from "./domBuilder.ts";
import { el } from "./rows.ts";

/** Programs that may connect to her: a switch, an address, a port and a token for each. */

interface Listener {
  readonly id: "localapi" | "mcp" | "a2a" | "wyoming";
  readonly name: string;
  readonly short: string;
  /** How a screen reader names its address and port. */
  readonly spoken: string;
  readonly port: string;
  /** Only these two may listen beyond this PC, and only when that is allowed as well. */
  readonly lan?: { readonly name: string; readonly why: string };
}

const LISTENERS: readonly Listener[] = [
  {
    id: "localapi",
    name: "Local API (strictly read-only, loopback-only)",
    short: "Local API bind",
    spoken: "Local API",
    port: "47822",
  },
  {
    id: "mcp",
    name: "MCP Server (read-only, loopback-only)",
    short: "MCP bind",
    spoken: "MCP server",
    port: "47823",
  },
  {
    id: "a2a",
    name: "A2A Agent Transport (HTTPS / mTLS)",
    short: "A2A bind",
    spoken: "A2A transport",
    port: "47824",
    lan: {
      name: "Allow private LAN connections for A2A",
      why: "Required before binding A2A to a private LAN IP.",
    },
  },
  {
    id: "wyoming",
    name: "Wyoming Voice Bridge (authenticated TCP)",
    short: "Wyoming bind",
    spoken: "Wyoming voice bridge",
    port: "10700",
    lan: {
      name: "Allow private LAN connections for Wyoming",
      why: "Required before binding Wyoming to a private LAN IP.",
    },
  },
];

const nodesOf = ({ id, name, short, spoken, port, lan }: Listener): readonly PanelNode[] => [
  el(
    "label",
    { class: "row switch" },
    el("input", { id: `listener-${id}-enabled`, type: "checkbox" }),
    el("span", { class: "what" }, name),
    el("span", { id: `listener-${id}-status`, class: "why" }, "Off"),
  ),
  ...(lan
    ? [
        el(
          "label",
          { class: "row switch" },
          el("input", { id: `listener-${id}-lan`, type: "checkbox" }),
          el("span", { class: "what" }, lan.name),
          el("span", { class: "why" }, lan.why),
        ),
      ]
    : []),
  el(
    "div",
    { class: "row" },
    el("span", { class: "what" }, short),
    el("input", {
      id: `listener-${id}-host`,
      type: "text",
      maxlength: "120",
      value: "127.0.0.1",
      "aria-label": `${spoken} bind host`,
    }),
    el("input", {
      id: `listener-${id}-port`,
      type: "number",
      min: "0",
      max: "65535",
      value: port,
      "aria-label": `${spoken} bind port`,
    }),
    el("button", { id: `listener-${id}-gen`, type: "button" }, "Generate token"),
    el("button", { id: `listener-${id}-clear`, type: "button", class: "danger" }, "Clear token"),
  ),
];

export const LISTENERS_NODES: readonly PanelNode[] = LISTENERS.flatMap(nodesOf);
