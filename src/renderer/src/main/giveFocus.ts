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
