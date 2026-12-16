import type { MarksOverlayRender } from "../../main/guidedCoachOverlay.ts";

/**
 * His marks' highlights on the overlay page ("these two", 8A): an outline and a label each, built
 * with DOM calls and `textContent` only. A box that could not be verified is its window's frame,
 * dashed and labelled "approximate" (coach.css).
 */
export function renderMarksOverlay(render: MarksOverlayRender | null): void {
  const layer = document.getElementById("marks-layer");
  if (!layer) return;
  layer.replaceChildren(
    ...(render?.marks ?? []).map(({ label, rect, verified, pulse }) => {
      const outline = document.createElement("div");
      outline.className = "mark-outline";
      outline.dataset["label"] = label;
      outline.dataset["verified"] = String(verified);
      outline.dataset["pulse"] = String(pulse);
      // At the top of the screen there is no room above the box for its label.
      outline.dataset["labelInside"] = String(rect.y < 28);
      outline.style.left = `${rect.x}px`;
      outline.style.top = `${rect.y}px`;
      outline.style.width = `${rect.width}px`;
      outline.style.height = `${rect.height}px`;
      const tag = document.createElement("span");
      tag.className = "mark-outline-label";
      tag.textContent = verified ? label : `${label} (approximate)`;
      outline.append(tag);
      return outline;
    }),
  );
}
