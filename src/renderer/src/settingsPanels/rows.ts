import type { PanelNode } from "./domBuilder.ts";

/**
 * The parts a settings page is built from: a row (its name and one line on the left, the
 * control on the right), a switch, a small choice, a fold. The search index reads the same
 * nodes (`settings/searchIndex.ts`), so a row written here can be found.
 */

type Attributes = Readonly<Record<string, string>>;

export function el(
  tag: string,
  attributes?: Attributes | null,
  ...children: readonly PanelNode[]
): PanelNode {
  return [tag, attributes ?? null, children];
}

/** The line under a setting's name. With an id it is written by the page's script. */
export function help(text: string, attributes: Attributes = {}): PanelNode {
  return el("span", { ...attributes, class: "why" }, ...(text ? [text] : []));
}

/** A line that says how something went, read out when it changes. */
export function status(id: string, text = ""): PanelNode {
  return help(text, { id, role: "status", "aria-live": "polite" });
}

interface RowOptions {
  readonly help?: string | PanelNode;
  readonly id?: string;
  readonly hidden?: boolean;
  /** Further lines under the first, such as a status line. */
  readonly after?: readonly PanelNode[];
}

function rowAttributes(className: string, options: RowOptions): Attributes {
  return {
    ...(options.id ? { id: options.id } : {}),
    class: className,
    ...(options.hidden ? { hidden: "" } : {}),
  };
}

const helpNodes = (options: RowOptions): PanelNode[] => [
  ...(typeof options.help === "string"
    ? [help(options.help)]
    : options.help
      ? [options.help]
      : []),
  ...(options.after ?? []),
];

/** One field with its name: the whole row is its label. */
export function field(name: string, control: PanelNode, options: RowOptions = {}): PanelNode {
  return el(
    "label",
    rowAttributes("row setting", options),
    el("span", { class: "what" }, name),
    control,
    ...helpNodes(options),
  );
}

/** A row that holds a button, a list or several fields, each with a name of its own. */
export function row(
  name: string,
  controls: readonly PanelNode[],
  options: RowOptions = {},
): PanelNode {
  return el(
    "div",
    rowAttributes(controls.length === 1 ? "row setting" : "row", options),
    el("span", { class: "what" }, ...(name ? [name] : [])),
    ...controls,
    ...helpNodes(options),
  );
}

/** A list under its name, as wide as the page. */
export function list(name: string, id: string, options: RowOptions = {}): PanelNode {
  return el(
    "div",
    rowAttributes("row", options),
    el("span", { class: "what", id: `${id}-name` }, name),
    ...helpNodes(options),
    el("ul", { id, class: "devices", "aria-labelledby": `${id}-name` }),
  );
}

/** On or off. */
export function toggle(
  id: string,
  name: string,
  options: RowOptions & { readonly care?: boolean } = {},
): PanelNode {
  return el(
    "label",
    rowAttributes(options.care ? "row setting switch warn" : "row setting switch", options),
    el("span", { class: "what" }, name),
    el("input", { id, type: "checkbox" }),
    ...helpNodes(options),
  );
}

export function text(id: string, attributes: Attributes = {}): PanelNode {
  return el("input", { id, type: "text", autocomplete: "off", ...attributes });
}

export function select(
  id: string,
  options: readonly (readonly [value: string, label: string])[] = [],
  attributes: Attributes = {},
): PanelNode {
  return el(
    "select",
    { id, ...attributes },
    ...options.map(([value, label]) => el("option", { value }, label)),
  );
}

export function button(id: string, label: string, className = "quiet"): PanelNode {
  return el("button", { id, type: "button", ...(className ? { class: className } : {}) }, label);
}

/**
 * A choice of two to four short words, all of them in sight. The group carries the setting's
 * id; `settings/segments.ts` reads and sets it.
 */
export function segments(
  id: string,
  name: string,
  choices: readonly (readonly [value: string, label: string])[],
  options: RowOptions = {},
): PanelNode {
  return el(
    "div",
    rowAttributes("row setting setting-tight", options),
    el("span", { class: "what", id: `${id}-name` }, name),
    el(
      "span",
      { id, class: "segments", role: "radiogroup", "aria-labelledby": `${id}-name` },
      ...choices.map(([value, label]) =>
        el("label", null, el("input", { type: "radio", name: id, value }), label),
      ),
    ),
    ...helpNodes(options),
  );
}

/** Settings few people need: folded away under a word that says what is in it. */
export function fold(id: string | null, summary: string, ...nodes: readonly PanelNode[]): PanelNode {
  return el(
    "details",
    { ...(id ? { id } : {}), class: "fold" },
    el("summary", null, summary),
    el("div", { class: "fold-in" }, ...nodes),
  );
}

export function actions(...buttons: readonly PanelNode[]): PanelNode {
  return el("div", { class: "backup-actions" }, ...buttons);
}
