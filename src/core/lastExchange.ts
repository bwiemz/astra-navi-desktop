import type { WireContextMessage } from "./contextFit.ts";
import { FOLDED_ARCHIVE_HEADER, READING_TOOLS } from "./contextFolding.ts";

const SET_ASIDE = "[set aside to fit the context window]";
const READ_AGAIN = "[set aside to fit the context window; for anything not said below, read it again]";
/** In place of what a call gave. It is never longer than that was. */
export const inPlaceOf = (result: string, tool: string): string => {
  const note = READING_TOOLS.has(tool) ? READ_AGAIN : SET_ASIDE;
  return result.length > note.length ? note : result;
};

const FINDINGS = "\nFindings:\n";
const END = "\n</folded_branch>";
/** Without what the finished steps gave that were folded into his message (`contextFolding.ts`); their tools and files stay. */
function withoutFindings(text: string): string {
  const parts = text.split(FOLDED_ARCHIVE_HEADER);
  return parts
    .map((part, at) => {
      const from = at === 0 ? -1 : part.indexOf(FINDINGS);
      const to = from === -1 ? -1 : part.indexOf(END, from);
      if (to === -1) return part;
      const tools = /^Tools: (.*)$/m.exec(part.slice(0, from))?.[1]?.split(", ") ?? [];
      const found = part.slice(from + FINDINGS.length, to);
      return `${part.slice(0, from + FINDINGS.length)}${inPlaceOf(found, tools.find((tool) => READING_TOOLS.has(tool)) ?? "")}${part.slice(to)}`;
    })
    .join(FOLDED_ARCHIVE_HEADER);
}

const textOf = ({ content }: WireContextMessage): string => (typeof content === "string" ? content : "");

/**
 * An exchange in fewer words, for the one that his next question goes on from: "How much is that
 * together?" is on what she just answered, and the text she read for it can go. What he asked, what
 * she answered and her calls stay. Without a call she would take it that she can answer the next
 * question without a look, too.
 *
 * `all` has every call and `last` only the newest. Undefined where she used no tool or said nothing.
 */
export function shortExchange<T extends WireContextMessage>(exchange: readonly T[]): { readonly all: T[]; readonly last?: T[] } | undefined {
  const [his, ...hers] = exchange;
  const said = hers.filter(({ role }) => role === "assistant").map((message) => textOf(message).trim()).filter(Boolean);
  if (his?.role !== "user" || said.length === 0) return undefined;
  const calls = hers.flatMap((message) => message.tool_calls ?? []);
  const nameOf = (id: string | undefined): string => calls.find((call) => call.id === id)?.function.name ?? "";
  const asked = typeof his.content === "string" ? { ...his, content: withoutFindings(his.content) } : his;
  const short = hers.map((message) =>
    message.role === "tool" ? { ...message, content: inPlaceOf(textOf(message), nameOf(message.tool_call_id)) } : message,
  );
  const result = short.findLast(({ role }) => role === "tool");
  const call = calls.find(({ id }) => id === result?.tool_call_id);
  if (!result || !call) return textOf(asked) === textOf(his) ? undefined : { all: [asked, ...short] };
  const called = { role: "assistant", content: null, tool_calls: [call] } as unknown as T;
  return { all: [asked, ...short], last: [asked, called, result, { role: "assistant", content: said.join("\n\n") } as T] };
}
