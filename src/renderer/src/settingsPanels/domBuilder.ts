export type PanelNode =
  | string
  | readonly [
      tag: string,
      attrs?: Readonly<Record<string, string>> | null,
      children?: readonly PanelNode[],
    ];

function applyAttributes(
  el: HTMLElement,
  tag: string,
  attrs?: Readonly<Record<string, string>> | null,
): void {
  if (attrs) {
    for (const [name, value] of Object.entries(attrs)) {
      el.setAttribute(name, value);
      if (name === "hidden") {
        el.hidden = true;
      } else if (name === "type" && (tag === "input" || tag === "button")) {
        (el as HTMLInputElement | HTMLButtonElement).type = value;
      } else if (
        name === "value" &&
        (tag === "input" || tag === "option" || tag === "textarea" || tag === "button")
      ) {
        (el as HTMLInputElement).value = value;
      } else if (name === "placeholder" && (tag === "input" || tag === "textarea")) {
        (el as HTMLInputElement).placeholder = value;
      } else if (name === "checked" && tag === "input") {
        (el as HTMLInputElement).checked = true;
      } else if (
        name === "disabled" &&
        (tag === "input" || tag === "button" || tag === "select" || tag === "textarea" || tag === "option")
      ) {
        (el as HTMLInputElement).disabled = true;
      } else if (name === "open" && tag === "details") {
        (el as HTMLDetailsElement).open = true;
      } else if (name === "selected" && tag === "option") {
        (el as HTMLOptionElement).selected = true;
      } else if (name === "href" && tag === "a") {
        (el as HTMLAnchorElement).href = value;
      }
    }
  } else if (tag === "button") {
    (el as HTMLButtonElement).type = "submit";
  }
  if (tag === "button" && (!attrs || !("type" in attrs))) {
    (el as HTMLButtonElement).type = "submit";
  }
}

export function buildPanelNode(doc: Document, node: PanelNode): HTMLElement | string {
  if (typeof node === "string") return node;
  const [tag, attrs, children] = node;
  const el = doc.createElement(tag);
  applyAttributes(el, tag, attrs);
  if (children && children.length > 0) {
    const built: (HTMLElement | string)[] = [];
    for (const child of children) {
      built.push(buildPanelNode(doc, child));
    }
    el.append(...built);
  }
  if (tag === "select") {
    const selectEl = el as HTMLSelectElement;
    const opts = Array.from(selectEl.options ?? []);
    const chosen = opts.find((opt) => opt.hasAttribute("selected")) ?? opts[0];
    if (chosen) {
      selectEl.value = chosen.getAttribute("value") ?? chosen.value ?? "";
    }
  }
  return el;
}

export function mountPanelSlot(
  doc: Document,
  slotId: string,
  nodes: readonly PanelNode[],
): void {
  const slot = doc.getElementById(slotId);
  if (!slot || slot.getAttribute("data-panel-mounted") === "true") return;
  const built = nodes.map((node) => buildPanelNode(doc, node));
  slot.replaceChildren(...built);
  slot.setAttribute("data-panel-mounted", "true");
}
