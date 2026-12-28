/** The drawings in the page's own sprite (`index.html`), by name. */
export type IconName =
  | "x"
  | "chat"
  | "copy"
  | "check"
  | "dots"
  | "touches"
  | "undo"
  | "sent"
  | "cloud"
  | "warn";

const SVG = "http://www.w3.org/2000/svg";

/** One of the page's drawings. It says nothing by itself: the words are beside it. */
export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG, "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}
