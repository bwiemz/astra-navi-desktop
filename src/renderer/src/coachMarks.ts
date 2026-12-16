import type { MarksOverlayRender } from "../../main/guidedCoachOverlay.ts";

type ShownMark = MarksOverlayRender["marks"][number];
type Box = ShownMark["rect"];
type Viewport = MarksOverlayRender["viewport"];

/** A label's size is fixed (coach.css fills it), so it is placed by arithmetic alone. */
const LABEL_HEIGHT = 24;
const LABEL_WIDTH = { exact: 30, approximate: 128 };
/** Between a label and its outline, and between two labels. */
const GAP = 4;

function overlap(a: Box, b: Box): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function sameBox(a: Box, b: Box): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/**
 * Where a mark's label goes: by its outline and on the screen, never over a label already placed
 * (R83), and over the text of either mark only when every place by the outline is.
 */
function labelBox(
  { rect, verified }: ShownMark,
  placed: readonly Box[],
  texts: readonly Box[],
  viewport: Viewport,
): Box {
  const width = verified ? LABEL_WIDTH.exact : LABEL_WIDTH.approximate;
  const at = (x: number, y: number): Box => ({
    x: Math.max(0, Math.min(x, viewport.width - width)),
    y,
    width,
    height: LABEL_HEIGHT,
  });
  const onScreen = ({ y }: Box): boolean => y >= 0 && y + LABEL_HEIGHT <= viewport.height;
  const above = at(rect.x, rect.y - LABEL_HEIGHT - GAP);
  const below = at(rect.x, rect.y + rect.height + GAP);
  const middle = rect.y + Math.round((rect.height - LABEL_HEIGHT) / 2);
  const beside = at(rect.x + rect.width + GAP, middle);
  const inside = at(rect.x + GAP + 2, rect.y + GAP + 2);
  // A window's frame is named inside it sooner than under it; a line of text, never if avoidable.
  const own = verified ? [above, below, beside, inside] : [above, inside, below, beside];
  // The same row, just past a label that is in the way: for a frame at once, so that two labels
  // of one window stand side by side. For a line of text only when its own places are taken, as
  // the row above it may be the other mark's line, and a label there would seem to name that.
  const past = (spot: Box): Box[] =>
    placed
      .filter((label) => overlap(spot, label))
      .flatMap((label) => [
        at(label.x + label.width + GAP, spot.y),
        at(label.x - width - GAP, spot.y),
      ]);
  const spots = verified
    ? [...own, ...own.flatMap(past)]
    : own.flatMap((spot) => [spot, ...past(spot)]);
  // With no room by the outline itself: straight under or over a label that took it.
  const stacked = placed.flatMap(({ y }) => [
    at(rect.x, y + LABEL_HEIGHT + GAP),
    at(rect.x, y - LABEL_HEIGHT - GAP),
  ]);
  const clear = [...spots, ...stacked].filter(
    (spot) => onScreen(spot) && !placed.some((label) => overlap(spot, label)),
  );
  return (
    clear.find((spot) => !texts.some((text) => overlap(spot, text))) ??
    clear[0] ??
    at(rect.x, Math.max(0, Math.min(rect.y, viewport.height - LABEL_HEIGHT)))
  );
}

function place(element: HTMLElement, { x, y, width, height }: Box): void {
  element.style.left = `${x}px`;
  element.style.top = `${y}px`;
  element.style.width = `${width}px`;
  element.style.height = `${height}px`;
}

/**
 * His marks' highlights on the overlay page ("these two", 8A): an outline and a label each, built
 * with DOM calls and `textContent` only. A box that could not be verified is its window's frame,
 * dashed and labelled "approximate" (coach.css). Two marks with the same box, as two unverified
 * ones in one window have, share one outline with both labels on it.
 */
export function renderMarksOverlay(render: MarksOverlayRender | null): void {
  const layer = document.getElementById("marks-layer");
  if (!layer) return;
  const marks = render?.marks ?? [];
  const viewport = render?.viewport ?? { width: 0, height: 0 };

  const distinct = marks.filter(
    ({ rect }, at) => marks.findIndex((other) => sameBox(other.rect, rect)) === at,
  );
  const outlines = distinct.map(({ rect }) => {
    const sharing = marks.filter((mark) => sameBox(mark.rect, rect));
    const outline = document.createElement("div");
    outline.className = "mark-outline";
    outline.dataset["labels"] = sharing.map(({ label }) => label).join(" ");
    outline.dataset["verified"] = String(sharing.every(({ verified }) => verified));
    outline.dataset["pulse"] = String(sharing.some(({ pulse }) => pulse));
    place(outline, rect);
    return outline;
  });

  const texts = marks.filter(({ verified }) => verified).map(({ rect }) => rect);
  const placed: Box[] = [];
  const labels = marks.map((mark) => {
    const box = labelBox(mark, placed, texts, viewport);
    placed.push(box);
    const tag = document.createElement("span");
    tag.className = "mark-outline-label";
    tag.dataset["for"] = mark.label;
    tag.textContent = mark.verified ? mark.label : `${mark.label} (approximate)`;
    place(tag, box);
    return tag;
  });
  layer.replaceChildren(...outlines, ...labels);
}
