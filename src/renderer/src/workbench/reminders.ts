import {
  SNOOZE_CHOICES,
  type EverydayBridge,
  type EverydayResult,
  type OrderItem,
  type OrderList,
  type ReminderItem,
  type ReminderList,
  type SnoozeChoice,
} from "../../../shared/everyday.ts";
import {
  button,
  clockWords,
  confirmInPlace,
  el,
  emptyState,
  keepPlace,
  loadingState,
  onPress,
  pagedList,
  problemState,
  setChildren,
  midSentence,
  whenWords,
} from "./dom.ts";

/** The first half of the Automations page: what she will remind him of, and what she watches. */

export interface AutomationsHandlers {
  readonly everyday: Pick<
    EverydayBridge,
    "snoozeReminder" | "deleteReminder" | "setOrderPaused" | "deleteOrder"
  >;
  setStatus(message: string): void;
  /** Reads both lists again. */
  reload(): Promise<void>;
}

const SNOOZE_WORDS: Record<SnoozeChoice, string> = {
  "10m": "10 minutes later",
  "1h": "1 hour later",
  "1d": "A day later",
};

export interface AutomationLists {
  readonly root: HTMLElement;
  /** Null while a list has not been read yet. */
  update(reminders: ReminderList | null, orders: OrderList | null): void;
}

/** What she does in one sentence; the command in it, between backticks, is set as a command. */
function sentenceWithCommand(sentence: string): HTMLElement {
  const line = el("p");
  const [before, command, after, ...more] = sentence.split("`");
  if (command === undefined || after === undefined || more.length > 0) line.textContent = sentence;
  else line.append(before ?? "", el("code", "mono", command), after);
  return line;
}

/** "Every day at 18:00, next today, 18:10": a delay of one day does not move the others. */
function reminderWhen(item: ReminderItem): string {
  if (!item.daily) return whenWords(item.dueAt);
  const next = midSentence(whenWords(item.dueAt));
  // A background service of an older version does not say the usual time.
  return item.usualTime === undefined
    ? `Every day, next ${next}`
    : `Every day at ${clockWords(`2000-01-01T${item.usualTime}`)}, next ${next}`;
}

export function createAutomationLists(handlers: AutomationsHandlers): AutomationLists {
  const root = el("div", "automation-lists");
  const section = (title: string, words: string): HTMLElement => {
    const node = el("section", "group");
    node.append(el("h2", "", title), el("p", "sub", words));
    root.appendChild(node);
    const host = el("div");
    node.appendChild(host);
    return host;
  };
  const remindersHost = section("Coming reminders", "She tells you when the time comes.");
  const ordersHost = section(
    "Watching for you",
    "She takes a look every so often and tells you when it comes true. She only reads, and changes nothing. Each one ends by itself after a week at most.",
  );

  const act = async (work: Promise<EverydayResult>): Promise<void> => {
    try {
      handlers.setStatus((await work).message);
    } catch {
      handlers.setStatus("That did not get through. Try again.");
    }
    await handlers.reload();
  };

  const row = (title: string, sub: string, actions: HTMLElement): HTMLElement => {
    const node = el("article", "row");
    const words = el("div", "row-words");
    words.append(el("b", "", title), el("p", "sub", sub));
    node.append(words, actions);
    return node;
  };

  const reminderRow = (item: ReminderItem): HTMLElement => {
    const actions = el("div", "row-actions");
    for (const by of SNOOZE_CHOICES) {
      const later = button(SNOOZE_WORDS[by], "btn btn-plain");
      later.setAttribute("aria-label", `${SNOOZE_WORDS[by]}: ${item.text}`);
      onPress(later, () => act(handlers.everyday.snoozeReminder(item.id, by)));
      actions.appendChild(later);
    }
    const remove = button("Delete", "btn btn-danger");
    remove.setAttribute("aria-label", `Delete: ${item.text}`);
    actions.appendChild(remove);
    const node = row(
      item.text,
      reminderWhen(item),
      actions,
    );
    remove.addEventListener("click", () =>
      confirmInPlace(
        remove,
        node,
        {
          words: item.daily
            ? "Delete this reminder? She will not say it on any day."
            : "Delete this reminder? She will not say it.",
          yes: "Delete",
          about: item.text,
        },
        () => act(handlers.everyday.deleteReminder(item.id)),
      ),
    );
    return node;
  };

  const orderRow = (item: OrderItem): HTMLElement => {
    const actions = el("div", "row-actions");
    const pause = button(item.paused ? "Go on" : "Pause", item.paused ? "btn" : "btn btn-plain");
    pause.setAttribute("aria-label", `${item.paused ? "Go on" : "Pause"}: ${item.title}`);
    onPress(pause, () => act(handlers.everyday.setOrderPaused(item.id, !item.paused)));
    const remove = button("Delete", "btn btn-danger");
    remove.setAttribute("aria-label", `Delete: ${item.title}`);
    actions.append(pause, remove);
    const looked =
      item.lastCheckedAt === null
        ? "She has not looked yet"
        : `Last looked ${midSentence(whenWords(item.lastCheckedAt))}`;
    const node = row(
      item.title,
      `${item.paused ? "Paused" : looked}. Ends ${midSentence(whenWords(item.endsAt))}.`,
      actions,
    );
    node.classList.toggle("is-paused", item.paused);
    node.querySelector(".row-words b")?.after(sentenceWithCommand(item.sentence));
    remove.addEventListener("click", () =>
      confirmInPlace(
        remove,
        node,
        {
          words: "Stop watching this for good? To stop for a while, pause it.",
          yes: "Delete",
          about: item.title,
        },
        () => act(handlers.everyday.deleteOrder(item.id)),
      ),
    );
    return node;
  };

  let drawn = "";
  const update = (reminders: ReminderList | null, orders: OrderList | null): void => {
    const signature = JSON.stringify([reminders, orders]);
    if (signature === drawn) return;
    drawn = signature;
    keepPlace(root, () => {
      setChildren(remindersHost, [
        reminders === null
          ? loadingState()
          : !reminders.ok
            ? problemState(
                "Your reminders can't be read right now",
                "They are still there, and she still says them on time.",
                handlers.reload,
              )
            : pagedList(remindersHost, reminders.reminders, {
                key: (item) => item.id,
                draw: reminderRow,
                empty: () =>
                  emptyState(
                    "bell",
                    "No reminders",
                    'Tell her in the chat, for example "Remind me at six to call my mother".',
                  ),
              }),
      ]);
      setChildren(ordersHost, [
        orders === null
          ? loadingState()
          : !orders.ok
            ? problemState(
                "What she watches can't be read right now",
                "Nothing was changed. Try again in a moment.",
                handlers.reload,
              )
            : pagedList(ordersHost, orders.orders, {
                key: (item) => item.id,
                draw: orderRow,
                empty: () =>
                  emptyState(
                    "eye",
                    "She watches nothing right now",
                    'Tell her, for example "Tell me when my disk is nearly full", or make one below.',
                  ),
              }),
      ]);
    });
  };
  return { root, update };
}
