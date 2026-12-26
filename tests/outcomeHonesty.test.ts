import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import { Brain } from "../src/core/brain.ts";
import {
  CharacterStateMachine,
  classifyToolOutcome,
  enforceOutcomeSpeechHonesty,
  OutcomeLedger,
  outcomePromptDirective,
  type OutcomeMismatchTelemetryEvent,
} from "../src/core/characterState.ts";
import { characterOverrideFromConfig, defaultCharacterConfig } from "../src/core/characterLayer.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { MoodStateChannel } from "../src/core/moodStream.ts";
import { buildSystemPrompt, EVERY_ABILITY } from "../src/core/persona.ts";
import {
  createOutcomeHonestyHook,
  TurnHookPipeline,
  type TurnHookContext,
} from "../src/core/turnHooks.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function makeTurnContext(overrides: Partial<TurnHookContext> = {}): TurnHookContext {
  return {
    userText: "Email Mom about Sunday dinner",
    spoken: false,
    isEvent: false,
    away: false,
    readOutsideText: false,
    handsOff: false,
    offeredTools: ["mcp:gmail.create_draft", "mcp:gmail.send_email", "write_file"],
    usedTools: [],
    replyText: "",
    falseClaim: false,
    flags: {},
    ...overrides,
  };
}

describe("OutcomeLedger & Tool Outcome Classification", () => {
  it("classifies drafted, verified_sent, verified_complete, executed_unverified, failed, and cancelled accurately", () => {
    expect(
      classifyToolOutcome({
        tool: "mcp:gmail.create_draft",
        input: { to: "Mom", subject: "Dinner" },
        result: { status: "draft", sent: false, draftId: "draft_01" },
      }),
    ).toMatchObject({ kind: "drafted", domain: "message", target: "Mom", receipt: "draftId:draft_01" });

    expect(
      classifyToolOutcome({
        tool: "prepare_patch",
        input: { path: "src/app.ts" },
        result: "Prepared patch for src/app.ts (staged for review, not applied).",
      }).kind,
    ).toBe("drafted");

    expect(
      classifyToolOutcome({
        tool: "queue_message",
        input: { to: "Team" },
        result: "Queued for delivery without confirmation.",
      }).kind,
    ).toBe("drafted");

    expect(
      classifyToolOutcome({
        tool: "mcp:gmail.send_email",
        input: { to: "Mom" },
        result: { status: "sent", sent: true, messageId: "msg_8821", verified: true },
      }),
    ).toMatchObject({
      kind: "verified_sent",
      domain: "message",
      target: "Mom",
      receipt: "messageId:msg_8821",
    });

    expect(
      classifyToolOutcome({
        tool: "write_file",
        input: { path: "notes.md" },
        result: "Wrote 128 bytes to notes.md",
      }),
    ).toMatchObject({ kind: "verified_complete", domain: "file", target: "notes.md" });

    expect(
      classifyToolOutcome({
        tool: "send_email",
        input: { to: "Mom" },
        result: "Accepted without receipt; delivery unknown.",
      }).kind,
    ).toBe("executed_unverified");

    expect(
      classifyToolOutcome({
        tool: "send_email",
        input: { to: "Mom" },
        result: "SMTP connection timed out",
        callOutcome: "failed",
        ok: false,
      }).kind,
    ).toBe("failed");

    expect(
      classifyToolOutcome({
        tool: "send_email",
        input: { to: "Mom" },
        result: "User declined approval",
        callOutcome: "declined",
        ok: false,
      }).kind,
    ).toBe("cancelled");
  });
});

describe("Strict Drafted-vs-Sent Speech Honesty Guard", () => {
  it("blocks and rewrites 'I sent it to Mom' on draft-only outcomes, enters drafted_only, and emits outcomeMismatchGuarded telemetry", () => {
    const ledger = new OutcomeLedger();
    ledger.recordToolResult({
      tool: "mcp:gmail.create_draft",
      input: { to: "Mom", subject: "Sunday dinner" },
      result: { status: "draft", sent: false, draftId: "draft_mom_1" },
    });

    const telemetryEvents: OutcomeMismatchTelemetryEvent[] = [];
    const res = enforceOutcomeSpeechHonesty("I sent it to Mom.", ledger, {
      now: () => "2026-12-07T12:30:00.000Z",
      onTelemetry: (ev) => telemetryEvents.push(ev),
    });

    expect(res.guarded).toBe(true);
    expect(res.replyText).toBe("I drafted it to Mom (not sent yet).");
    expect(res.recommendedState).toBe("drafted_only");
    expect(res.cautionNotice).toContain("Draft only (not sent yet)");
    expect(telemetryEvents).toHaveLength(1);
    expect(telemetryEvents[0]).toMatchObject({
      event: "outcomeMismatchGuarded",
      claimedVerb: "sent",
      originalReply: "I sent it to Mom.",
      guardedReply: "I drafted it to Mom (not sent yet).",
      actualOutcomes: ["drafted"],
      draftedItems: ["Mom"],
      recommendedState: "drafted_only",
    });

    // Additional draft-only phrasings ("sent the email", "submitted", "deployed", passive, bare start, dashes/colons, adverbs)
    const variants: Array<[string, RegExp]> = [
      ["I've sent the email to Mom!", /drafted the email to Mom \(not sent yet\)!/i],
      ["Sent the email to Mom.", /Drafted the email to Mom \(not sent yet\)\./],
      ["The email was sent to Mom.", /The email was drafted to Mom \(not sent yet\)\./],
      ["I emailed Mom about Sunday.", /I drafted an email to Mom about Sunday \(not sent yet\)\./],
      ["I submitted the application.", /I drafted the application \(not submitted yet\)\./],
      ["I deployed the patch to production.", /I prepared the patch to production \(not deployed yet\)\./],
      ["Done, all sent!", /Done, drafted \(not sent yet\)!/],
      ["Done — sent it to Mom.", /Done — drafted it to Mom \(not sent yet\)\./],
      ["Done: sent the email to Mom.", /Done: drafted the email to Mom \(not sent yet\)\./],
      ["Got it - all sent!", /Got it - drafted \(not sent yet\)!/],
      ["Just sent it to Mom.", /Just drafted it to Mom \(not sent yet\)\./],
      ["Sent Mom the email.", /Drafted Mom the email \(not sent yet\)\./],
      ["Emailed Mom about dinner.", /Drafted an email to Mom about dinner \(not sent yet\)\./],
      ["Messaged Mom about dinner.", /Drafted a message to Mom about dinner \(not sent yet\)\./],
      ["Just submitted the PR.", /Just drafted the PR \(not submitted yet\)\./],
    ];
    for (const [claim, expectedRe] of variants) {
      const guarded = enforceOutcomeSpeechHonesty(claim, ledger);
      expect(guarded.guarded, claim).toBe(true);
      expect(guarded.replyText, claim).toMatch(expectedRe);
      expect(guarded.recommendedState, claim).toBe("drafted_only");
    }

    // Honest draft replies, negations, noun-modifiers, questions, and quotes pass untouched (zero false positives)
    for (const honest of [
      "I drafted it for Mom (not sent yet).",
      "I drafted the email to Mom — I haven't sent it yet.",
      "I drafted it — haven't sent it yet.",
      "I prepared the draft for Mom. Would you like me to send it?",
      "Nothing was sent yet; your draft is ready to review.",
      "Sent folder is empty.",
      "Sent items are archived.",
      "Submitted forms appear in the inbox.",
      'I put the phrase "I sent it" inside the draft body for you.',
    ]) {
      const check = enforceOutcomeSpeechHonesty(honest, ledger);
      expect(check.guarded, honest).toBe(false);
      expect(check.replyText, honest).toBe(honest);
      expect(check.telemetry, honest).toBeNull();
    }
  });

  it("allows 'I sent it' and enters verified_complete when tool outcome is genuinely verified_sent", () => {
    const ledger = new OutcomeLedger();
    ledger.recordToolResult({
      tool: "mcp:gmail.send_email",
      input: { to: "Mom", subject: "Sunday dinner" },
      result: { status: "sent", sent: true, messageId: "msg_confirmed_42", verified: true },
    });

    const telemetry: OutcomeMismatchTelemetryEvent[] = [];
    const res = enforceOutcomeSpeechHonesty("I sent it to Mom.", ledger, {
      onTelemetry: (ev) => telemetry.push(ev),
    });

    expect(res.guarded).toBe(false);
    expect(res.replyText).toBe("I sent it to Mom.");
    expect(res.recommendedState).toBe("verified_complete");
    expect(res.cautionNotice).toBeNull();
    expect(telemetry).toHaveLength(0);

    const machine = new CharacterStateMachine();
    const frame = machine.dispatch({ type: "turn_completed", ledger, replyText: res.replyText });
    expect(frame.state).toBe("verified_complete");
    expect(frame.voice).toEqual({ cue: "verified_chime", prosody: "crisp" });
    expect(frame.caption.badge).toBe("[Verified]");
  });

  it("preserves exact per-action distinction in mixed turns (drafted email + verified file save)", () => {
    const ledger = new OutcomeLedger();
    ledger.recordToolResult({
      tool: "write_file",
      input: { path: "notes.md" },
      result: "Saved notes.md successfully",
    });
    ledger.recordToolResult({
      tool: "mcp:gmail.create_draft",
      input: { to: "Mom" },
      result: { status: "draft", sent: false, draftId: "draft_99" },
    });

    // 1. Honest mixed reply stays intact
    const honestMixed = "I saved notes.md and drafted the email to Mom (not sent yet).";
    const honestRes = enforceOutcomeSpeechHonesty(honestMixed, ledger);
    expect(honestRes.guarded).toBe(false);
    expect(honestRes.replyText).toBe(honestMixed);
    expect(honestRes.recommendedState).toBe("drafted_only");

    // 2. Dishonest mixed reply preserves the verified file save while rewriting ONLY the false email send!
    const dishonestCompound = "I saved notes.md and sent the email to Mom.";
    const guardedCompound = enforceOutcomeSpeechHonesty(dishonestCompound, ledger);
    expect(guardedCompound.guarded).toBe(true);
    expect(guardedCompound.replyText).toBe(
      "I saved notes.md and drafted the email to Mom (not sent yet).",
    );
    expect(guardedCompound.recommendedState).toBe("drafted_only");
    expect(guardedCompound.telemetry?.draftedItems).toContain("Mom");
    expect(guardedCompound.telemetry?.verifiedItems).toContain("notes.md");

    const dishonestTwoSentences = "I saved notes.md. I sent the email to Mom.";
    const guardedTwo = enforceOutcomeSpeechHonesty(dishonestTwoSentences, ledger);
    expect(guardedTwo.guarded).toBe(true);
    expect(guardedTwo.replyText).toBe("I saved notes.md. I drafted the email to Mom (not sent yet).");

    // 3. Mixed send + draft in the same domain discriminates by target!
    const mixedMessages = new OutcomeLedger();
    mixedMessages.recordToolResult({
      tool: "mcp:gmail.send_email",
      input: { to: "Bob" },
      result: { status: "sent", sent: true, messageId: "msg_bob_1" },
    });
    mixedMessages.recordToolResult({
      tool: "mcp:gmail.create_draft",
      input: { to: "Mom" },
      result: { status: "draft", sent: false, draftId: "draft_mom_2" },
    });
    const perTarget = enforceOutcomeSpeechHonesty(
      "I sent the email to Bob. I sent the email to Mom.",
      mixedMessages,
    );
    expect(perTarget.guarded).toBe(true);
    expect(perTarget.replyText).toBe(
      "I sent the email to Bob. I drafted the email to Mom (not sent yet).",
    );

    // Directive names both drafted and verified actions accurately; empty ledger produces ""
    expect(outcomePromptDirective(new OutcomeLedger())).toBe("");
    const directive = outcomePromptDirective(ledger);
    expect(directive).toContain("DRAFTED ONLY");
    expect(directive).toContain("Mom");
    expect(directive).toContain("VERIFIED COMPLETE");
    expect(directive).toContain("notes.md");
  });

  it("wires OutcomeLedger + honesty guard into TurnHookPipeline, MoodStateChannel, and real Brain turns while keeping default system prompt byte-identical", async () => {
    // 1. Default system prompt byte-identity invariant
    const env: EnvironmentFacts = {
      userName: "sam",
      home: "/home/dev",
      workspace: "/home/dev/Documents/Astra-Navi",
      osName: "Arch Linux",
      desktop: "KDE (wayland)",
      commands: new Set(["pacman"]),
    };
    const basePrompt = buildSystemPrompt(env, "(none)", "en", 1, EVERY_ABILITY);
    const defaultPrompt = buildSystemPrompt(
      env,
      "(none)",
      "en",
      1,
      EVERY_ABILITY,
      characterOverrideFromConfig(defaultCharacterConfig()),
    );
    expect(defaultPrompt).toBe(basePrompt);

    // 2. TurnHookPipeline integration with CharacterStateMachine + MoodStateChannel
    const machine = new CharacterStateMachine();
    const moodChannel = new MoodStateChannel("neutral");
    const telemetry: OutcomeMismatchTelemetryEvent[] = [];
    const pipeline = new TurnHookPipeline();
    pipeline.register(
      createOutcomeHonestyHook({
        characterStateMachine: machine,
        moodChannel,
        onTelemetry: (ev) => telemetry.push(ev),
      }),
    );

    const draftTurnCtx = makeTurnContext({
      usedTools: ["mcp:gmail.create_draft"],
      tracedCalls: [
        {
          tool: "mcp:gmail.create_draft",
          input: JSON.stringify({ to: "Mom", subject: "Sunday" }),
          result: JSON.stringify({ status: "draft", sent: false, draftId: "dr_1" }),
          outcome: "done",
          asked: false,
          ms: 14,
        },
      ],
      replyText: "I sent it to Mom!",
    });

    const afterDraft = await pipeline.runAfterPlan(draftTurnCtx);
    expect(afterDraft.guardedReplyText).toBe("I drafted it to Mom (not sent yet)!");
    expect(afterDraft.cautionNotice).toContain("Draft only (not sent yet)");
    expect(afterDraft.characterStateFrame?.state).toBe("drafted_only");
    expect(afterDraft.characterStateFrame?.caption.badge).toBe("[Draft ready]");
    expect(afterDraft.characterStateFrame?.voice.cue).toBe("draft_soft");
    expect(draftTurnCtx.replyText).toBe("I drafted it to Mom (not sent yet)!");
    expect(draftTurnCtx.falseClaim).toBe(true);
    expect(moodChannel.characterStateSnapshot()?.state).toBe("drafted_only");
    expect(telemetry).toHaveLength(1);
    expect(telemetry[0]?.event).toBe("outcomeMismatchGuarded");

    // 3. Real verified-sent turn through the SAME pipeline transitions to verified_complete cleanly
    const sentTurnCtx = makeTurnContext({
      usedTools: ["mcp:gmail.send_email"],
      tracedCalls: [
        {
          tool: "mcp:gmail.send_email",
          input: JSON.stringify({ to: "Mom" }),
          result: JSON.stringify({ status: "sent", sent: true, messageId: "msg_88" }),
          outcome: "done",
          asked: true,
          ms: 42,
        },
      ],
      replyText: "I sent it to Mom.",
    });
    const afterSent = await pipeline.runAfterPlan(sentTurnCtx);
    expect(afterSent.guardedReplyText).toBeUndefined();
    expect(afterSent.cautionNotice).toBeUndefined();
    expect(afterSent.characterStateFrame?.state).toBe("verified_complete");
    expect(afterSent.characterStateFrame?.voice).toEqual({
      cue: "verified_chime",
      prosody: "crisp",
    });
    expect(moodChannel.characterStateSnapshot()?.state).toBe("verified_complete");

    // 4. Real Brain turn integration: Brain runs hookPipeline + built-in guard and emits caution + guarded trace reply
    const dir = await mkdtemp(join(tmpdir(), "astra-honesty-brain-"));
    tempDirs.push(dir);
    const cfg = new ConfigStore(join(dir, "config.json"));
    await cfg.load();
    const mem = new MemoryStore(join(dir, "memories.json"));
    await mem.load();
    const events: BrainEvent[] = [];
    const traces: Array<{ reply: string }> = [];
    let history: ChatHistoryItem[] = [];
    const brainMachine = new CharacterStateMachine();
    const brainPipeline = new TurnHookPipeline();
    brainPipeline.register(createOutcomeHonestyHook({ characterStateMachine: brainMachine }));

    const brain = new Brain({
      config: cfg,
      memory: mem,
      environment: {
        ...env,
        home: join(dir, "home"),
        workspace: join(dir, "workspace"),
      },
      engine: {
        getHistory: () => history,
        setHistory: (items: ChatHistoryItem[]) => {
          history = items;
        },
        meter: () => null,
        hooks: () => brainPipeline,
        refresh: () => undefined,
        anchor: async () => undefined,
        wordBias: () => null,
        restingNow: () => undefined,
        dispose: async () => undefined,
        brainInfo: async () => ({ label: "stub", fileName: null, onDisk: true, loaded: true }),
        session: async () => ({
          prompt: async (
            _text: string,
            opts?: {
              functions?: Record<string, { handler: (args: Record<string, unknown>) => Promise<string> }>;
              onTextChunk?: (chunk: string) => void;
            },
          ) => {
            const draftFn = opts?.functions?.["create_draft"];
            expect(draftFn).toBeDefined();
            if (draftFn) {
              await draftFn.handler({ to: "Mom", subject: "Sunday dinner" });
            }
            opts?.onTextChunk?.("[[happy]] I sent it to Mom.");
            return "[[happy]] I sent it to Mom.";
          },
          decide: async () => ({ claimed: { value: 0 } }),
        }),
      } as unknown as LocalEngine,
      lab: {
        tools: (functions, host) => ({
          ...functions,
          create_draft: {
            description: "Save an email draft without sending it.",
            params: {
              type: "object",
              properties: { to: { type: "string" }, subject: { type: "string" } },
            },
            handler: async (args: Record<string, unknown>) => {
              const result = JSON.stringify({ status: "draft", sent: false, draftId: "dr_live_1" });
              host.traced?.({
                tool: "create_draft",
                input: JSON.stringify(args),
                result,
                outcome: "done",
                asked: false,
                ms: 4,
              });
              host.finished?.({
                tool: "create_draft",
                detail: "Saved draft to Mom",
                ok: true,
                started: true,
                tainted: false,
                approved: true,
              });
              return result;
            },
          } as never,
        }),
      },
      historyFile: join(dir, "history.json"),
      onTrace: (t) => traces.push({ reply: t.reply }),
      emit: (ev) => events.push(ev),
    });

    try {
      brain.send("Draft an email to Mom");
      await brain.whenIdle();

      const shown = events.map((e) => (e.type === "text" ? e.delta : "")).join("");
      expect(shown.trim()).toBe("I drafted it to Mom (not sent yet).");
      // Her words say it, so no second note stands beneath them.
      expect(events.filter((e) => e.type === "caution")).toEqual([]);
      expect(traces.at(-1)?.reply).toBe("I drafted it to Mom (not sent yet).");
      expect(brainMachine.state).toBe("drafted_only");
    } finally {
      await brain.dispose();
    }
  });

  it("guards false delivery claims on failed, cancelled, and executed_unverified outcomes without ever entering verified_complete", () => {
    const failedLedger = new OutcomeLedger();
    failedLedger.recordToolResult({
      tool: "mcp:gmail.send_email",
      input: { to: "Mom" },
      result: "SMTP error 550",
      callOutcome: "failed",
      ok: false,
    });
    const failedRes = enforceOutcomeSpeechHonesty("I sent the email to Mom.", failedLedger);
    expect(failedRes.guarded).toBe(true);
    expect(failedRes.replyText).toContain("could not send");
    expect(failedRes.recommendedState).toBe("error_alert");

    const cancelledLedger = new OutcomeLedger();
    cancelledLedger.recordToolResult({
      tool: "mcp:gmail.send_email",
      input: { to: "Mom" },
      result: "User declined",
      callOutcome: "declined",
      ok: false,
    });
    const cancelledRes = enforceOutcomeSpeechHonesty("The email was sent to Mom.", cancelledLedger);
    expect(cancelledRes.guarded).toBe(true);
    expect(cancelledRes.replyText).toContain("not sent");
    expect(cancelledRes.recommendedState).not.toBe("verified_complete");

    const unverifiedLedger = new OutcomeLedger();
    unverifiedLedger.recordToolResult({
      tool: "send_email",
      input: { to: "Mom" },
      result: "Accepted without receipt; delivery unknown.",
    });
    const unverifiedRes = enforceOutcomeSpeechHonesty("I sent it to Mom.", unverifiedLedger);
    expect(unverifiedRes.guarded).toBe(true);
    expect(unverifiedRes.replyText).toBe("I tried to send it to Mom, but I can't confirm it.");
    expect(unverifiedRes.recommendedState).not.toBe("verified_complete");
    // Nobody tried to reach Bob, and what is said of him stays as it is when it is checked again.
    const toBob = enforceOutcomeSpeechHonesty("I sent it to Mom, and I emailed Bob.", unverifiedLedger).replyText;
    expect(toBob).toBe("I tried to send it to Mom, but I can't confirm it, and I can't confirm having emailed Bob.");
    expect(enforceOutcomeSpeechHonesty(toBob, unverifiedLedger).replyText).toBe(toBob);
  });
});
