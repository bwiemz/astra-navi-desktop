/**
 * Her balloon in the conversation log: her words, then the caution her turn raised, if any, then
 * the time and Copy. The caution is set as text and belongs to this entry alone.
 */
export function herItem(
  words: HTMLElement,
  caution: string | null,
  meta: HTMLElement,
): HTMLLIElement {
  const her = document.createElement("li");
  her.className = "log-her";
  her.append(words);
  if (caution !== null) {
    const note = document.createElement("p");
    note.className = "caution";
    note.textContent = caution;
    her.append(note);
  }
  her.append(meta);
  return her;
}
