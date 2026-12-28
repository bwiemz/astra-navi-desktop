const SVG_NS = "http://www.w3.org/2000/svg";
/** The root's size at a text size of 100 %. */
const ROOT_PX = 16;

/**
 * An empty drawing of `width` by `height` that grows as a whole, its words and their boxes
 * alike, with the text size chosen in the settings.
 */
export function drawingOf(width: number, height: number, label: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("width", `${width / ROOT_PX}rem`);
  svg.setAttribute("height", `${height / ROOT_PX}rem`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", label);
  return svg;
}
