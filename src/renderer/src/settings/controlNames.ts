/**
 * A field is called what its row says. Most rows are a `<label>` around their control; a row
 * with a button beside the field cannot be one (pressing its words would press the button), so
 * the field is pointed at the row's words instead, for a screen reader and for voice control.
 */

const NAMED = "[aria-label], [aria-labelledby], label *";

export function nameControls(root: HTMLElement): void {
  for (const control of root.querySelectorAll<HTMLElement>("input, select, textarea")) {
    if (!control.id || control.matches(NAMED)) continue;
    if (root.querySelector(`label[for="${control.id}"]`)) continue;
    const words = control.closest(".row")?.querySelector<HTMLElement>(".what");
    if (!words?.textContent?.trim()) continue;
    words.id ||= `${control.id}-name`;
    control.setAttribute("aria-labelledby", words.id);
  }
}
