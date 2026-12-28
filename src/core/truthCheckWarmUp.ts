import { setTimeout as delay } from "node:timers/promises";
import {
  classifyUserPushback,
  DARK_PATTERN_RULES,
  PUSHBACK_RULES,
} from "./evidenceStancePolicy.ts";
import { REPLY_VIOLATION_RULES } from "./flourishingRules.ts";
import { CpuSpanVerifier } from "./runtimeTruth.ts";
import * as entities from "./runtimeTruth/claimEntities.ts";
import * as extractor from "./runtimeTruth/claimExtractor.ts";
import * as claims from "./runtimeTruth/claimPatterns.ts";
import * as clauses from "./runtimeTruth/clauseSplitter.ts";
import * as devices from "./runtimeTruth/deviceActionWords.ts";
import { createStreamPreEmitSentenceGate } from "./streamTruthGate.ts";

/**
 * V8 compiles a pattern when it is first used and once more at its second use, apart for text
 * with letters beyond Latin (a curly quote, a dash, Japanese). For the patterns every sentence
 * of hers is checked with, that is most of a second, in which nothing else is answered.
 */
const PLAIN = "It is one of the nicest towns there";
const WIDE = "It’s one of the nicest towns there — 本当に";

/** How long it works before it lets others work as long. */
const SLICE_MS = 8;

const patternsIn = (module: object): RegExp[] =>
  Object.values(module)
    .flat()
    .filter((value) => value instanceof RegExp);

/** Every pattern large enough to matter, for one use at a time. */
export const checkPatterns = (): RegExp[] => [
  ...[claims, clauses, extractor, entities, devices].flatMap(patternsIn),
  ...PUSHBACK_RULES.map((rule) => rule.re),
  ...[...DARK_PATTERN_RULES, ...REPLY_VIOLATION_RULES].map((rule) => rule.pattern),
];

function* uses(): Generator<void> {
  for (const pattern of checkPatterns()) {
    for (const text of [PLAIN, PLAIN, WIDE, WIDE]) {
      // Unlike `test`, it leaves alone where a global pattern stands.
      text.search(pattern);
      yield;
    }
  }
  // What is left of them, in the order they are used.
  const mayBeSaid = createStreamPreEmitSentenceGate({
    preFlushVerifier: new CpuSpanVerifier(),
    hasAsyncVerifier: false,
    hasTurnEvidence: true,
    priorReadReceipts: [],
    customCharOverride: undefined,
    speakThird: true,
    getReplyContext: () => "",
    spoken: false,
    offeredToolCount: 1,
    compactGreeting: false,
    maxSpokenProseSentences: 1,
    getSpokenSentencesEmitted: () => 0,
    addSpokenSentencesEmitted: () => undefined,
  });
  for (const text of [PLAIN, PLAIN, WIDE, WIDE]) {
    classifyUserPushback(text);
    yield;
    mayBeSaid(text);
    yield;
  }
}

let done: Promise<void> | null = null;

/** Gets the checks on what she says ready, a few milliseconds at a time. Once is enough. */
export function getTruthChecksReady(): Promise<void> {
  done ??= (async () => {
    await delay(1, undefined, { ref: false });
    const each = uses();
    let began = performance.now();
    while (!each.next().done) {
      const worked = performance.now() - began;
      if (worked < SLICE_MS) continue;
      await delay(worked, undefined, { ref: false });
      began = performance.now();
    }
  })();
  return done;
}
