import { element } from "./dom.ts";

/** Reads and sets a small choice (`settingsPanels/rows.ts` builds it as radio buttons). */

const choicesOf = (id: string): HTMLInputElement[] => [
  ...element(id).querySelectorAll<HTMLInputElement>("input"),
];

export function chooseSegment(id: string, value: string): void {
  for (const choice of choicesOf(id)) choice.checked = choice.value === value;
}

export function onSegment(id: string, chosen: (value: string) => void): void {
  for (const choice of choicesOf(id)) {
    choice.addEventListener("change", () => {
      if (choice.checked) chosen(choice.value);
    });
  }
}
