import { giveFocus } from "./giveFocus.ts";

/**
 * What stands at the front of her window, over everything else, whatever its size and mode: her
 * question, or what a connected app asks. Never both: the one that came first stays until it is
 * answered, and the other waits for it. style.css reads it from `data-front`.
 */
export type Front = "question" | "dialog" | null;

export interface FrontOfWindow {
  /** What is at the front now. */
  now(): Front;
  /** Works it out again; true when it changed. */
  sync(): boolean;
  /** How high her plates are in her question; 0 while none is in it. */
  questionPlatesHeight(): number;
}

export interface FrontOfWindowDeps {
  /** Everything her window shows. */
  box: HTMLElement;
  /** What a connected app asks. */
  dialog: HTMLElement;
  /** Her question is up, in her balloon or in the conversation. */
  isQuestionShown: () => boolean;
  /** At the top of the question, and of the dialog: where her plates stand while it is up. */
  questionPlates: HTMLElement;
  dialogPlates: HTMLElement;
  /**
   * The plates that float beside her else, each with something he must know or can stop. At the
   * front they stand in the card, in its flow: there none can lie over the words or the answers.
   */
  plates: readonly HTMLElement[];
  /** The plate at her feet, whose Stop stays in reach of the pointer while the dialog is up. */
  statusPill: HTMLElement;
}

export function createFrontOfWindow(deps: FrontOfWindowDeps): FrontOfWindow {
  const { box, dialog, plates, statusPill } = deps;
  /** Marks the place each plate was taken from. */
  const homes = new Map<HTMLElement, Comment>();
  const behind: HTMLElement[] = [];
  let front: Front = null;

  function whatIsUp(): Front {
    const asks = deps.isQuestionShown();
    if (dialog.hidden) return asks ? "question" : null;
    return asks && front === "question" ? "question" : "dialog";
  }

  function movePlates(to: HTMLElement | null): void {
    const focused = document.activeElement;
    for (const plate of plates) {
      if (to === null) {
        homes.get(plate)?.replaceWith(plate);
        homes.delete(plate);
        continue;
      }
      if (!homes.has(plate)) {
        const home = document.createComment(plate.id);
        plate.before(home);
        homes.set(plate, home);
      }
      to.append(plate);
    }
    // What is moved loses the focus.
    if (plates.some((plate) => plate.contains(focused))) giveFocus(focused);
  }

  /** Only the dialog takes a key or a click then, and her Stop. What is said aloud still is. */
  function makeInert(parent: Element): void {
    for (const child of parent.children) {
      if (child === dialog || child === statusPill || child.classList.contains("visually-hidden")) continue;
      if (child.contains(statusPill)) makeInert(child);
      else if (child instanceof HTMLElement && !child.inert) {
        child.inert = true;
        behind.push(child);
      }
    }
  }

  return {
    now: () => front,
    questionPlatesHeight: () => (front === "question" ? deps.questionPlates.offsetHeight : 0),
    sync: () => {
      const next = whatIsUp();
      if (next === front) return false;
      front = next;
      for (const each of behind.splice(0)) each.inert = false;
      if (front === null) delete document.body.dataset["front"];
      else document.body.dataset["front"] = front;
      movePlates(
        front === "question" ? deps.questionPlates : front === "dialog" ? deps.dialogPlates : null,
      );
      if (front === "dialog") makeInert(box);
      return true;
    },
  };
}
