/**
 * The names of what she holds for later on disk (G44), apart from the code that keeps it, so that
 * wipes, exports and key changes can name the file without importing her core.
 */

/** The plain name `SealedDocument` is given; with her store it is kept as `HELD_FOR_LATER_FILE`. */
export const HELD_FOR_LATER_PLAIN = "held-for-later.json";

/** The sealed document in her data folder. */
export const HELD_FOR_LATER_FILE = "held-for-later.enc";

/** A copy that did not open, kept aside by `SealedDocument` at the next write. */
const SET_ASIDE = /^held-for-later\.enc\.unopened-[0-9a-f]+$/;

/** True for a kept-aside copy of the held-for-later document (`held-for-later.enc.unopened-<hex>`). */
export function isHeldForLaterSetAside(name: string): boolean {
  return SET_ASIDE.test(name);
}
