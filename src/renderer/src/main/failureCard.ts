import { FAILURE_WORDS, REFUSAL_WORDS, type FailureWords } from "../../../shared/plainWords.ts";

export interface FailureCardDeps {
  card: HTMLElement;
  button: HTMLButtonElement;
  details: HTMLDetailsElement;
  exactText: HTMLElement;
  /** Puts the plain sentence where her answer would stand. */
  setReply(text: string, isError: boolean): void;
  openSettings(): void;
  /** Starts a new conversation and opens the box for the first message of it. */
  startOver(): void;
  /** A message is coming: her brain is started for it. */
  wakeHer(): void;
  say(text: string): void;
}

/** An answer that failed: one plain sentence, the button that helps, the exact text folded away. */
export interface FailureCard {
  show(words: FailureWords, detail: string, act: (() => void) | null): void;
  /** What the button does that `words` name; `asked` is what she could not answer. */
  helpFor(words: FailureWords, asked: string | null): () => void;
  /** Nothing of his is left for her to answer: the button may be pressed again. */
  mayTryAgain(): void;
}

export function createFailureCard(deps: FailureCardDeps): FailureCard {
  const { card, button, details, exactText } = deps;

  const mayTryAgain = (): void => button.removeAttribute("aria-disabled");

  return {
    show(words, detail, act) {
      deps.setReply(
        words.suggestion ? `${words.sentence}\n\n${words.suggestion}` : words.sentence,
        true,
      );
      button.textContent = words.button;
      button.hidden = act === null;
      mayTryAgain();
      button.onclick = (event) => {
        // The second press of a double click means no second go.
        if (event.detail <= 1 && button.getAttribute("aria-disabled") !== "true") act?.();
      };
      exactText.textContent = detail;
      details.hidden = detail === "";
      details.open = false;
      card.hidden = act === null && detail === "";
    },
    helpFor(words, asked) {
      switch (words.button) {
        case FAILURE_WORDS["too-slow"].button:
          return deps.openSettings;
        case REFUSAL_WORDS["too-long"].button:
          return deps.startOver;
        default:
          return () => {
            // With nothing asked it was her brain that did not start.
            if (asked === null) {
              deps.wakeHer();
              return;
            }
            // Asked once; the button is back when she answers with nothing, or fails again.
            button.setAttribute("aria-disabled", "true");
            deps.say(asked);
          };
      }
    },
    mayTryAgain,
  };
}
