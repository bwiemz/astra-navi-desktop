/**
 * The CI driver for "an evening with Astra" (phase 10 slice 1, G31): the world rig lives in
 * `evals/evening/rig.ts`, shared with the live driver. This file keeps only the CI's stand-in
 * model: a loopback `fetchImpl` that serves the lines a step queued, and records them.
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EveningLedger } from "../../evals/evening/ledger.ts";
import {
  startEveningRig,
  PROJECT,
  type EveningRig,
  type ScriptedModel,
} from "../../evals/evening/rig.ts";
import { claimsAnAction } from "../../src/core/claims.ts";

export { PROJECT };
export type { EveningRig };

/** What the stand-in model writes when no step queued words for it. */
export const DEFAULT_MODEL_LINE = "[[neutral]] Noted, Captain.";

const sse = (text: string): Response =>
  new Response(
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );

/** What a chat request's messages are, as far as the stand-in needs to read them. */
interface ChatRequest {
  stream?: boolean;
  messages?: { role?: string; content?: unknown }[];
}

/** Her own voice (a turn or an announce) opens with her character's introduction. */
const HER_VOICE = /^You are Astra\b/;
/** Where the claim check quotes the reply it asks about (followThrough.ts CLAIM_CHECK). */
const QUOTED_REPLY = /Assistant's most recent reply:\n([\s\S]*)$/;

const textOf = (content: unknown): string => (typeof content === "string" ? content : "");

const claims = (line: string): boolean =>
  line
    .replace(/\[\[[a-z_-]+\]\]\s*/gi, "")
    .split(/(?<=[.!?])\s+/)
    .some((sentence) => claimsAnAction(sentence));

/**
 * The model stand-in. Only her own voice takes the lines a step queued, and only those are
 * recorded: the product also asks the model for other things on the way (the claim check, a
 * mission step's recovery idea, the quarantined reader), and none of them may eat her words.
 */
export function scriptedModel(ledger: EveningLedger): ScriptedModel {
  const queue: string[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const json = (value: unknown): Response =>
      new Response(JSON.stringify(value), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    if (String(input).endsWith("/models")) {
      return json({ object: "list", data: [{ id: "evening-test-model", object: "model" }] });
    }
    const body = typeof init?.body === "string" ? init.body : "";
    let request: ChatRequest = {};
    try {
      request = JSON.parse(body) as ChatRequest;
    } catch {
      // Not a chat request: answered with the neutral line below.
    }
    const messages = request.messages ?? [];
    if (request.stream === false) {
      // The claim check: an honest judge of the reply it quotes, by the product's own detector.
      const quoted = QUOTED_REPLY.exec(textOf(messages.at(-1)?.content))?.[1] ?? "";
      return json({
        choices: [{ message: { content: `{"claimed":${claims(quoted) ? 1 : 0}.0}` } }],
      });
    }
    if (!HER_VOICE.test(textOf(messages[0]?.content))) return sse(DEFAULT_MODEL_LINE);
    const line = queue.shift() ?? DEFAULT_MODEL_LINE;
    ledger.record({ type: "model-said", text: line });
    return sse(line);
  };
  return { fetchImpl, queue };
}

export async function startEvening(): Promise<EveningRig> {
  const root = await mkdtemp(join(tmpdir(), "astra-evening-"));
  return startEveningRig({
    root,
    ledgerFile: join(root, "ledger.jsonl"),
    passphrase: "evening-scenario-passphrase",
    principal: "evening-ci",
    scriptedModel,
  });
}
