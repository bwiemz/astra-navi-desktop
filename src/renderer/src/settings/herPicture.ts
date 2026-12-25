import type { SettingsView } from "../../../shared/settings.ts";

/** Still pictures of the bundled Astra Navi, under the licence of her model. */
const PICTURES = {
  face: new URL(
    "../../../../assets/models/ai-navigator-pictures/face-neutral.webp",
    import.meta.url,
  ),
  full: new URL(
    "../../../../assets/models/ai-navigator-pictures/full-happy.webp",
    import.meta.url,
  ),
} as const;

/** Shows her picture, or the star in its place while a character of the user's own is in use. */
export function showHerPicture(
  image: HTMLImageElement,
  view: SettingsView,
  which: keyof typeof PICTURES,
): void {
  const hers = view.character.bundledLook === true;
  image.hidden = !hers;
  if (hers && !image.src) image.src = PICTURES[which].href;
}
