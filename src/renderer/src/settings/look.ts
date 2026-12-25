import {
  APPEARANCES,
  pageLookAttributes,
  TEXT_SIZES,
  type PageLook,
} from "../../../shared/appearance.ts";
import type { SettingsPatch, SettingsView } from "../../../shared/settings.ts";
import { chooseSegment, onSegment } from "./segments.ts";

/** Dark or light, and how large the text is: tried on this page the moment it is chosen. */

function wear(look: PageLook): void {
  for (const [name, value] of Object.entries(pageLookAttributes(look))) {
    document.documentElement?.setAttribute(name, value);
  }
}

export function showLook(view: SettingsView): void {
  chooseSegment("appearance", view.appearance);
  chooseSegment("textSize", String(view.textSize));
}

/** `current` is the look that is saved: it comes back when a new one is refused. */
export function wireLook(
  save: (patch: SettingsPatch) => Promise<boolean>,
  current: () => SettingsView | null,
): void {
  const tryOn = async (next: Partial<PageLook>): Promise<void> => {
    const view = current();
    if (view) wear({ appearance: view.appearance, textSize: view.textSize, ...next });
    if ((await save(next)) || !view) return;
    const kept = current() ?? view;
    wear({ appearance: kept.appearance, textSize: kept.textSize });
  };
  onSegment("appearance", (value) => {
    const appearance = APPEARANCES.find((known) => known === value);
    if (appearance) void tryOn({ appearance });
  });
  onSegment("textSize", (value) => {
    const textSize = TEXT_SIZES.find((known) => String(known) === value);
    if (textSize) void tryOn({ textSize });
  });
}
