/**
 * Gives the keyboard to the first of these that is on show. When what had it goes away it would
 * fall to the page itself, and he would start over from its top.
 */
export function giveFocus(...wanted: readonly (Element | null | undefined)[]): void {
  for (const each of wanted) {
    if (!(each instanceof HTMLElement) || each === document.body) continue;
    if (!each.isConnected || each.checkVisibility?.() === false) continue;
    each.focus();
    return;
  }
}

const TAB_STOPS = "button, input, select, textarea, a[href], [tabindex]";

/** Tab stays in what is open: past the last of it comes the first, and the other way round. */
export function keepTabIn(host: HTMLElement, event: KeyboardEvent): void {
  if (event.key !== "Tab" || host.hidden) return;
  const stops = [...host.querySelectorAll<HTMLElement>(TAB_STOPS)].filter(
    (each) => !each.matches(":disabled, [tabindex='-1']") && each.checkVisibility?.() !== false,
  );
  const focused = host.ownerDocument.activeElement;
  const next = event.shiftKey ? stops.at(-1) : stops[0];
  const edge = event.shiftKey ? stops[0] : stops.at(-1);
  if (!next || (host.contains(focused) && focused !== edge)) return;
  event.preventDefault();
  next.focus();
}
