/** The search in the head of the conversation: it leaves only the exchanges with those words. */
export interface LogSearch {
  close(): void;
}

export interface LogSearchDeps {
  toggle: HTMLButtonElement;
  bar: HTMLElement;
  input: HTMLInputElement;
  result: HTMLElement;
  list: HTMLElement;
}

/** An exchange is what he said, the steps she took and her answer; a day's line leads its own. */
export function createLogSearch({ toggle, bar, input, result, list }: LogSearchDeps): LogSearch {
  /** What was written in it, without the buttons beside it. */
  function wordsOf(item: Element): string {
    const said = item.classList.contains("log-said") ? item : item.querySelector(".reply");
    return (said?.textContent ?? "").toLocaleLowerCase();
  }

  function apply(): void {
    const wanted = input.value.trim().toLocaleLowerCase();
    const items = [...list.children];
    let found = 0;
    let day: Element | null = null;
    let exchange: Element[] = [];
    const settle = (): void => {
      if (exchange.length === 0) return;
      const fits = wanted === "" || exchange.some((item) => wordsOf(item).includes(wanted));
      for (const item of exchange) item.classList.toggle("log-find-off", !fits);
      if (fits) {
        found += 1;
        day?.classList.remove("log-find-off");
      }
      exchange = [];
    };
    for (const item of items) {
      if (item.classList.contains("log-older")) continue;
      if (item.classList.contains("log-day")) {
        settle();
        day = item;
        item.classList.toggle("log-find-off", wanted !== "");
        continue;
      }
      if (item.classList.contains("log-said")) settle();
      exchange.push(item);
    }
    settle();
    // It looks through what is in the list, and says so while there is more to load.
    const isAll = list.querySelector(":scope > .log-older") === null;
    if (wanted === "") result.textContent = "";
    else if (isAll) result.textContent = found === 0 ? "Nothing found here." : `${found} found`;
    else {
      const many = found === 0 ? "Nothing" : String(found);
      result.textContent = `${many} found in what is shown. Show older messages to look further back.`;
    }
  }

  const newRows = new MutationObserver(apply);

  function setOpen(open: boolean): void {
    if (bar.hidden === !open) return;
    bar.hidden = !open;
    toggle.setAttribute("aria-expanded", String(open));
    if (open) {
      newRows.observe(list, { childList: true });
      input.focus();
      return;
    }
    newRows.disconnect();
    input.value = "";
    apply();
  }

  toggle.addEventListener("click", () => setOpen(bar.hidden !== false));
  input.addEventListener("input", apply);
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation(); // it closes the search, not the conversation
    setOpen(false);
    toggle.focus();
  });

  return { close: () => setOpen(false) };
}
