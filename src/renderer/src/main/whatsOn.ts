import type { Senses } from "../../../shared/ipc.ts";
import { giveFocus } from "./giveFocus.ts";

/** A sign beside her that is only there while what it stands for is on. */
interface Sign {
  kind: string;
  name: string;
  shows(now: Senses, isAsleep: boolean): boolean;
  says(now: Senses, asleepFor: string | null): string;
  icon: string;
}

const SIGNS: readonly Sign[] = [
  {
    kind: "hands-off",
    name: "Hands off",
    shows: (now) => now.handsOff,
    says: () => "She talks and looks things up, and changes nothing.",
    icon: '<path d="M8 11V6.5a1.5 1.5 0 0 1 3 0V10m0-4.5a1.5 1.5 0 0 1 3 0V10m0-3a1.5 1.5 0 0 1 3 0v6c0 4-2.5 7-6 7-2.6 0-4.3-1.4-5.6-4L4 13.5c-.6-1.2.9-2.4 2-1.4l2 1.9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/><path d="M4 4l16 16" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/>',
  },
  {
    kind: "watching",
    name: "She sees which window you use",
    shows: (now) => now.watching,
    // src/core/watch.ts: of private, secret and full-screen windows only the program.
    says: () =>
      "She follows its name, and reads small ones, like messages, now and then. None of it is saved.",
    icon: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><circle cx="12" cy="12" r="3" fill="currentColor"/>',
  },
  {
    kind: "hearing-pc",
    name: "She hears what your PC plays",
    shows: (now) => now.hearingPc,
    says: () => "She remembers the last minute and a half of it.",
    icon: '<path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="currentColor"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.6 7.6 0 0 1 0 11" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
  },
  {
    kind: "live-subtitles",
    name: "Subtitles",
    shows: (now) => now.liveSubtitles === true,
    says: () => "What your PC plays, written along. Nothing of it is saved.",
    icon: '<rect x="2.5" y="5" width="19" height="14" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M10 10.2a2.2 2.2 0 1 0 0 3.6M16.5 10.2a2.2 2.2 0 1 0 0 3.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  },
  {
    kind: "webcam-presence",
    name: "Your camera is on",
    shows: (now) => now.webcamPresence === true && now.hologramMode !== true,
    says: () => "She looks where your head is. No picture is saved or sent.",
    icon: '<path d="M3.5 7.5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1.8l3.5-2.1a.8.8 0 0 1 1.2.7v8.2a.8.8 0 0 1-1.2.7L16.5 14.7v1.8a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/>',
  },
  {
    kind: "hologram-mode",
    name: "Your camera is on, for the 3D view",
    shows: (now) => now.hologramMode === true,
    says: () => "She turns with your head. No picture is saved or sent.",
    icon: '<path d="M12 3L4 7.5v9L12 21l8-4.5v-9L12 3z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M4 7.5L12 12l8-4.5M12 12v9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>',
  },
  {
    kind: "window-perching",
    name: "She sits on your windows",
    shows: (now) => now.windowPerching === true,
    says: () => "She moves out of the way of your pointer.",
    icon: '<rect x="3" y="7" width="18" height="13" rx="2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M3 11h18M9 7V4.5a1.5 1.5 0 0 1 3 0V7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>',
  },
  {
    kind: "station",
    name: "Your other devices can reach her",
    shows: (now) => now.station.open,
    says: (now) =>
      now.station.paired === 0
        ? "None is connected yet."
        : now.station.paired === 1
          ? "One device is connected to her."
          : `${now.station.paired} devices are connected to her.`,
    icon: '<rect x="7" y="3" width="10" height="18" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.9"/><path d="M10.5 17.5h3" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
  },
  {
    kind: "waiting-for-name",
    name: "The microphone is on",
    shows: (now) => now.waitingForName,
    says: () => "She waits for her name, and listens after that.",
    icon: '<path d="M7.5 20c2.2 1.4 4.6.3 5.2-2.2.5-2 2.8-2.8 3.6-5A6.2 6.2 0 1 0 4.8 10" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/><path d="M8.2 10a2.8 2.8 0 0 1 5.6 0c0 1.2-1.3 1.5-1.8 2.6" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>',
  },
  {
    kind: "do-not-disturb",
    name: "Do not disturb",
    shows: (now) => now.doNotDisturb,
    says: () => "She only speaks first about things you asked to be told.",
    icon: '<path d="M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z" fill="currentColor"/>',
  },
  {
    kind: "asleep",
    name: "Asleep",
    shows: (_now, isAsleep) => isAsleep,
    says: (_now, forGame) =>
      forGame
        ? `Resting: she gave the graphics card back to ${forGame}. She wakes when you speak to her.`
        : "Her brain is put away to free the graphics card. She wakes when you speak to her.",
    icon: '<path d="M5 7h6l-6 7h6M13.5 12h5l-5 6h5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>',
  },
];

export interface WhatsOnDeps {
  signs: HTMLElement;
  panel: HTMLElement;
  list: HTMLElement;
  settings: HTMLButtonElement;
  openSettings: () => void;
  /** Takes the focus when the sign that had it is gone, and no other is left. */
  focusAfter: HTMLElement;
}

export interface WhatsOn {
  render(now: Senses | null, asleep: boolean, asleepFor: string | null): void;
}

/** The signs, and the list that says in words what each of them means. */
export function createWhatsOn(deps: WhatsOnDeps): WhatsOn {
  const { signs, panel, list } = deps;
  const buttons = new Map<string, HTMLButtonElement>();
  /** The sign that opened the list. */
  let openedBy: HTMLElement | null = null;

  function drawing(sign: Sign): SVGSVGElement {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("width", "16");
    svg.setAttribute("height", "16");
    svg.setAttribute("aria-hidden", "true");
    // The drawings are fixed ones written above; nothing from outside goes into them.
    svg.innerHTML = sign.icon;
    return svg;
  }

  function setOpen(open: boolean): void {
    const hadFocus = panel.contains(document.activeElement);
    panel.hidden = !open;
    for (const button of signs.children) button.setAttribute("aria-expanded", String(open));
    if (!open && hadFocus) giveFocus(openedBy, signs.firstElementChild, deps.focusAfter);
  }

  function signButton(sign: Sign): HTMLButtonElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "badge";
    button.dataset["kind"] = sign.kind;
    button.title = sign.name;
    button.setAttribute("aria-label", sign.name);
    button.setAttribute("aria-controls", panel.id);
    button.append(drawing(sign));
    button.addEventListener("click", () => {
      openedBy = button;
      setOpen(panel.hidden !== false);
    });
    return button;
  }

  /** How many devices are connected, on the sign for them. */
  function setCount(button: HTMLButtonElement, many: number): void {
    let count = button.querySelector(".badge-count");
    if (many === 0) {
      count?.remove();
      return;
    }
    if (!count) {
      count = document.createElement("span");
      count.className = "badge-count";
      button.append(count);
    }
    count.textContent = String(many);
  }

  document.addEventListener("click", (event) => {
    const target = event.target as Node | null;
    if (panel.hidden || !target || panel.contains(target) || signs.contains(target)) return;
    setOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || panel.hidden) return;
    event.stopPropagation(); // one press closes this, and nothing behind it
    setOpen(false);
  });
  deps.settings.addEventListener("click", () => {
    setOpen(false);
    deps.openSettings();
  });

  function render(now: Senses | null, asleep: boolean, asleepFor: string | null): void {
    const shown = now === null ? [] : SIGNS.filter((sign) => sign.shows(now, asleep));
    const wasOpen = !panel.hidden && shown.length > 0;
    const hadFocus = signs.contains(document.activeElement);
    // A sign that stays is left alone: taken out and put back, it would lose the focus.
    for (const [kind, button] of buttons) {
      if (shown.some((sign) => sign.kind === kind)) continue;
      button.remove();
      buttons.delete(kind);
    }
    shown.forEach((sign, at) => {
      const button = buttons.get(sign.kind) ?? signButton(sign);
      buttons.set(sign.kind, button);
      if (sign.kind === "station") setCount(button, now?.station.paired ?? 0);
      const there = signs.children.item(at);
      if (there !== button) signs.insertBefore(button, there);
    });
    list.replaceChildren(
      ...shown.map((sign) => {
        const line = document.createElement("li");
        const name = document.createElement("b");
        name.textContent = sign.name;
        const words = document.createElement("span");
        words.textContent = now === null ? "" : sign.says(now, asleepFor);
        line.append(drawing(sign), name, words);
        return line;
      }),
    );
    setOpen(wasOpen);
    if (hadFocus && !signs.contains(document.activeElement)) {
      giveFocus(signs.firstElementChild, deps.focusAfter);
    }
  }

  return { render };
}
