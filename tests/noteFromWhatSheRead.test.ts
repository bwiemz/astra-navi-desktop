import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { brainOnServer } from "./helpers/brainOnServer.ts";

/**
 * On a real computer she read a bill, said "Ich merke mir das für dich" and called nothing. Sent
 * back to do it, she called `remember` with the amount and the date, and that was refused as "not
 * grounded in the current turn": the bill had been read in her first go.
 */

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

let calls = 0;
const says = (content: string): Record<string, unknown> => ({ message: { content }, finish_reason: "stop" });
const uses = (name: string, params: object): Record<string, unknown> => ({
  message: { content: null, tool_calls: [{ id: `c${(calls += 1)}`, type: "function", function: { name, arguments: JSON.stringify(params) } }] },
  finish_reason: "tool_calls",
});

/** What came of her calls of `remember`, after she read `text`. */
async function kept(text: string, note: string): Promise<{ results: string[]; notes: string[] }> {
  const dir = await mkdtemp(join(homedir(), "astra-note-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "bill.txt");
  await writeFile(path, text);
  const steps = [
    uses("read_file", { path }),
    says("Der neue Abschlag beträgt 85,00 € und gilt ab dem 02.01.2027. Ich merke mir das für dich."),
    uses("remember", { kind: "fact", text: note }),
    says("Erledigt, Captain."),
  ];
  let at = 0;
  const emit = (event: { type: string; request?: { id: string } }): void => {
    if (event.type === "permission" && event.request) here.brain.answerPermission(event.request.id, "allow");
  };
  const here = await brainOnServer({ deps: { emit } as never, server: { answer: () => steps[at++] ?? says("There is no step left.") } });
  cleanups.push(here.close);
  await here.say(`Lies bitte ${path}. Wie hoch ist der neue Abschlag, und ab wann gilt er? Merk dir das bitte, mit dem Datum.`);
  const { deps } = here.brain as unknown as { deps: { engine: { getHistory: () => unknown[] }; memory: { all: () => { text: string }[] } } };
  const items = deps.engine.getHistory() as { type: string; response?: (string | { name?: string; result?: unknown })[] }[];
  const results = items.flatMap((item) => (item.response ?? []).flatMap((part) => (typeof part === "object" && part.name === "remember" ? [String(part.result)] : [])));
  return { results, notes: deps.memory.all().map((one) => one.text) };
}

const BILL = "Ihr neuer monatlicher Abschlag beträgt 85,00 €. Er gilt erstmals ab dem 02.01.2027.";
const NOTE = "Stromrechnung: neuer monatlicher Abschlag 85,00 € ab 02.01.2027";

describe("a note of her second go", () => {
  it("may have the figures of what she read in the first", async () => {
    const { results, notes } = await kept(BILL, NOTE);
    expect(results).toHaveLength(1);
    expect(results[0]).toContain("Saved");
    expect(notes).toEqual([NOTE]);
  });

  it("may have them from the end of a longer text", async () => {
    const { notes } = await kept(`${"Sehr geehrte Kundin, sehr geehrter Kunde. ".repeat(120)}\n${BILL}`, NOTE);
    expect(notes).toEqual([NOTE]);
  });

  it("is still refused with a figure that nobody gave her", async () => {
    const { results, notes } = await kept(BILL, NOTE.replace("85,00", "97,50"));
    expect(results[0]).toContain("unverified numbers");
    expect(notes).toEqual([]);
  });
});
