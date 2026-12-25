import type { FasterRepliesChange, FasterRepliesView } from "../../../shared/fasterReplies.ts";
import { bridge, element, ipcErrorText } from "./dom.ts";
import { aboutSize } from "./helperModels.ts";

/**
 * "Faster replies" under her brain: whether the small model that writes ahead is in use, why not
 * when it is not, and the one button that fetches, stops or removes it. Nothing is downloaded
 * until that button, which names the size, is pressed.
 */

const LOOK_AGAIN_MS = 4000;
let refreshTimer = 0;
/** Only the newest answer is shown: an older one may come after it. */
let asked = 0;
/** What the button asks for as it is labelled now. */
let onPress: FasterRepliesChange | null = null;

function offer(view: FasterRepliesView): { label: string; do: FasterRepliesChange["do"] } | null {
  if (view.id === null) return null;
  const size = aboutSize(view.sizeMb ?? 0);
  switch (view.state) {
    case "offered":
      return view.blocked === null ? { label: `Download (${size})`, do: "allow" } : null;
    case "failed":
      return view.blocked === null ? { label: `Try again (${size})`, do: "allow" } : null;
    case "downloading":
      return { label: "Stop the download", do: "remove" };
    default:
      return view.onDisk ? { label: `Remove (${size})`, do: "remove" } : null;
  }
}

function render(view: FasterRepliesView | null): void {
  const row = element("faster-replies-row");
  row.hidden = !view;
  if (!view) return;
  row.dataset["state"] = view.state;
  const detail = element("faster-replies-detail");
  if (detail.textContent !== view.detail) detail.textContent = view.detail;
  const button = element<HTMLButtonElement>("faster-replies-change");
  const next = offer(view);
  button.hidden = next === null;
  button.disabled = false;
  button.textContent = next?.label ?? "";
  onPress = next && view.id !== null ? { do: next.do, id: view.id } : null;
}

function ask(change?: FasterRepliesChange): void {
  const mine = ++asked;
  window.clearTimeout(refreshTimer);
  bridge
    .fasterReplies(change)
    .then((view) => {
      if (mine !== asked) return;
      render(view ?? null);
      if (view?.state === "downloading") {
        refreshTimer = window.setTimeout(() => ask(), LOOK_AGAIN_MS);
      }
    })
    .catch((error: unknown) => {
      if (mine !== asked || !change) return;
      element("faster-replies-detail").textContent = ipcErrorText(error, "That did not work.");
      element<HTMLButtonElement>("faster-replies-change").disabled = false;
    });
}

export function wireFasterReplies(): void {
  const button = element<HTMLButtonElement>("faster-replies-change");
  button.addEventListener("click", () => {
    if (!onPress) return;
    button.disabled = true;
    ask(onPress);
  });
}

/** Asks where it stands and shows it. */
export function showFasterReplies(): void {
  ask();
}
