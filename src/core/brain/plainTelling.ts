import { randomUUID } from "node:crypto";
import type { ChatHistoryItem } from "node-llama-cpp";
import { EVENT_MARK } from "../persona.ts";
import { readingFailed } from "../quarantinedReader.ts";
import { sanitizeVisualText } from "../riskRules.ts";
import { TOLD_FROM_OUTSIDE, type ToldInWords } from "../toldInWords.ts";
import { splitHistoryExchanges } from "./brainHelpers.ts";
import { exchangeTaintsOf } from "./brainForgetLastTurn.ts";
import type { BrainTurnRuntime } from "./brainTurnRuntime.ts";
import type { QueuedMessage } from "./brainTypes.ts";

/** Text from outside as she may have it: read and summed up in quarantine, on this PC only. */
export async function readFromOutside(
  brain: BrainTurnRuntime,
  content: string,
  { taskId, signal }: { taskId: string; signal: AbortSignal },
): Promise<string> {
  if (!brain.quarantinedReader) return content;
  // What it reads (a notification, a job's output) is local-only, and no consent to leave the
  // machine has been asked for yet.
  const read = await brain.quarantinedReader.summarizeUntrusted({
    source: "notice",
    sourceRef: "brain.announce",
    content,
    classification: "local-only",
    taskId,
    signal,
  });
  return read.ok
    ? read.summary
    : `[QUARANTINED_DATA source=notice ref=brain.announce] ${readingFailed(sanitizeVisualText(read.provenance.error ?? "rejected", 200) || "rejected")} The announcement is withheld.`;
}

/**
 * A turn that needs no model: he is told `message.text` as it is written, shown and spoken as a
 * reply she began herself, and it becomes part of her conversation, so that she knows what a
 * "yes, please" of his answers.
 */
export async function tellWrittenWords(
  brain: BrainTurnRuntime,
  message: QueuedMessage,
): Promise<void> {
  const { emit } = brain.deps;
  brain.turnActive = true;
  brain.turnsBegun += 1;
  brain.makingRoom?.abort();
  brain.currentMessage = message;
  emit({
    type: "status",
    state: "thinking",
    spoken: false,
    initiated: true,
    reply: randomUUID(),
  });
  emit({ type: "reply-start" });
  emit({ type: "text", delta: message.text });
  emit({ type: "reply-end" });
  for (const one of message.told ?? []) {
    if (one.outsideText) brain.savedTasks.noteEvent("text");
    if (one.seenOnScreen) brain.savedTasks.noteEvent("screen");
    brain.toldAsleep.push(one);
  }
  try {
    await brain.loadSavedConversationOnce();
    await recordTold(brain);
  } catch (error) {
    console.warn("[brain] what was told could not be put into the conversation:", error);
  } finally {
    brain.finishReply();
  }
}

/**
 * Puts what was told in the app's own words into her conversation, as the event and her reply to
 * it. What came from outside goes in only as read in quarantine, which takes her model: it waits
 * until `reading` is given, by a turn of hers that runs on this PC.
 */
export async function recordTold(
  brain: BrainTurnRuntime,
  reading?: { taskId: string; signal: AbortSignal },
): Promise<void> {
  const outside = brain.toldAsleep.filter((one) => one.outsideText && brain.quarantinedReader);
  const known = brain.toldAsleep.filter((one) => !outside.includes(one));
  brain.toldAsleep = outside;
  append(brain, known);
  if (!reading || outside.length === 0) return;
  const content = outside.map((one) => one.text).join("\n");
  const text = await readFromOutside(brain, content, reading);
  if (reading.signal.aborted) return;
  brain.toldAsleep = brain.toldAsleep.filter((one) => !outside.includes(one));
  append(brain, [{ text, words: TOLD_FROM_OUTSIDE }]);
}

function append(brain: BrainTurnRuntime, told: readonly ToldInWords[]): void {
  if (told.length === 0) return;
  const { engine } = brain.deps;
  const history = engine.getHistory();
  const taints = exchangeTaintsOf(brain, history).map((taint) => ({ ...taint }));
  const after = engine.appendLocalHistory(
    told.flatMap(({ text, words }): ChatHistoryItem[] => [
      { type: "user", text: `${EVENT_MARK} ${text}` },
      { type: "model", response: [words] },
    ]),
  );
  const visual = brain.visualTaint;
  taints.splice(
    splitHistoryExchanges(history.slice(0, after)).exchanges.length,
    0,
    ...told.map(() => ({
      outsideText: brain.readOutsideText,
      externalOutsideText: brain.externalOutsideText,
      visualTaint: visual !== null,
      ...(visual ? { visualTaintSource: visual.source } : {}),
    })),
  );
  brain.exchangeTaints = taints;
}
