/**
 * "These two" (8A, R64): his marks A and B never reach a model off this PC. A model call that
 * leaves it gets one line saying they stay here, in the block's place.
 *
 * Each test drives a real `AstraDaemon` whose OpenAI provider has its real address. The injected
 * fetch hands every request to a recording server on 127.0.0.1 (`helpers/recordingCloud.ts`), so
 * what is asserted is what would have left the machine. The local model is a recording stand-in,
 * so no test loads llama.cpp or touches a graphics card, and the marks are handed to the brain
 * as the wiring would: nothing reads his screen.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import {
  offMachineConsentKey,
  type ChatSessionLike,
  type ChatSessionPromptOptions,
} from "../src/core/openaiBackend.ts";
import {
  MARKS_KEPT_OFF,
  markedPairBlock,
  marksStub,
  type MarkedTurn,
} from "../src/core/theseTwo/markedPrompt.ts";
import type { Mark } from "../src/core/theseTwo/types.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { startRecordingCloud, type RecordingCloud } from "./helpers/recordingCloud.ts";

const OPENAI_KEY = "sk-test-configured-for-api-openai-0123456789";

const OPENAI_TARGET = offMachineConsentKey({
  provider: "openai",
  scope: "remote-internet",
  host: "api.openai.com",
});

/** Text only his marks hold. */
const CANARY = "CanaryAmmoPool7f3a";

function mark(label: "A" | "B", text: string): Mark {
  return {
    label,
    route: "atspi",
    source: "Konsole",
    text,
    takenAt: Date.UTC(2026, 11, 15, 16, 4, 33),
    windowRect: null,
    textRect: null,
    anchor: null,
    stale: null,
  };
}

const HELD: MarkedTurn = {
  block: markedPairBlock(
    [
      mark("A", `if (Ammo == 0) { UE_LOG(LogShooter, Warning, TEXT(${CANARY})); }`),
      mark("B", `LogShooter: Warning: ${CANARY}`),
    ],
    [{ tag: "for", text: `A and B share ${CANARY}` }],
  ),
  stub: marksStub(["A", "B"]),
  evidence: [{ tag: "for", text: `A and B share ${CANARY}` }],
};

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

/** The local model's stand-in: it keeps what it was given and gives one reply. */
class LocalStandIn implements ChatSessionLike {
  private history: ChatHistoryItem[];
  private readonly prompts: string[];
  constructor(prompts: string[], systemPrompt: string) {
    this.prompts = prompts;
    this.history = [{ type: "system", text: systemPrompt }];
  }
  getChatHistory(): ChatHistoryItem[] {
    return [...this.history];
  }
  setChatHistory(items: ChatHistoryItem[]): void {
    this.history = [...items];
  }
  prompt(text: string, options?: ChatSessionPromptOptions): Promise<string> {
    this.prompts.push(text);
    const reply = "[[neutral]] Here is a start, Captain.";
    options?.onTextChunk?.(reply);
    this.history.push({ type: "user", text }, { type: "model", response: [reply] });
    return Promise.resolve(reply);
  }
  decide(): Promise<{ claimed: { value: number } }> {
    return Promise.resolve({ claimed: { value: 0 } });
  }
  dispose(): void {
    // nothing held
  }
}

interface Rig {
  daemon: AstraDaemon;
  cloud: RecordingCloud;
  /** What the local stand-in was given. */
  localPrompts: string[];
}

/** A daemon with OpenAI set up, bound to it or not, holding his two marks (or none). */
async function holdingMarks(options: { bindToOpenAi: boolean; marks?: boolean }): Promise<Rig> {
  const cloud = await startRecordingCloud();
  cleanups.push(() => cloud.close());
  const dir = await mkdtemp(join(tmpdir(), "astra-these-two-off-pc-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    fetchImpl: cloud.fetchImpl,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());

  const store = daemon.getConfigStore();
  await store.update({
    providers: {
      ...store.value.providers,
      openai: {
        enabled: true,
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-4.1",
        apiKey: OPENAI_KEY,
      },
    },
    routing: {
      ...store.value.routing,
      bindings: options.bindToOpenAi
        ? { default: { provider: "openai" as const, modelId: "gpt-4.1" } }
        : {},
    },
  });
  daemon.syncRoutingAndOfflineFromConfig();

  const localPrompts: string[] = [];
  const engine = daemon.getEngine() as unknown as {
    nativeLocalSession: (systemPrompt: string) => Promise<ChatSessionLike>;
    isDownloaded: () => Promise<boolean>;
    hasLocalModelSync: () => boolean;
  };
  engine.nativeLocalSession = (systemPrompt: string) =>
    Promise.resolve(new LocalStandIn(localPrompts, systemPrompt));
  // The stand-in is the local model, so it is "here": the router may keep a turn on it.
  engine.isDownloaded = () => Promise.resolve(true);
  engine.hasLocalModelSync = () => true;

  // His two marks, as the wiring hands them to his turn.
  const wiring = daemon as unknown as {
    theseTwo: { marksForTurn: () => Promise<MarkedTurn | null> };
  };
  wiring.theseTwo.marksForTurn = () => Promise.resolve(options.marks === false ? null : HELD);
  return { daemon, cloud, localPrompts };
}

/** The conversation as the engine keeps it after the turn. */
function keptOf(daemon: AstraDaemon): string {
  return JSON.stringify(daemon.getEngine()?.getHistory() ?? []);
}

/** Each request to the cloud whose body holds `part`. */
function bodiesWith(cloud: RecordingCloud, part: string): string[] {
  return cloud
    .modelRequests()
    .filter((r) => r.body.includes(part))
    .map((r) => `${r.method} ${r.originalUrl}`);
}

describe("his marks never reach a model off this PC", () => {
  it("a turn bound to a cloud model sends it no marks, only the line that they stay here", async () => {
    const { daemon, cloud, localPrompts } = await holdingMarks({ bindToOpenAi: true });

    await daemon.sendChat({ taskId: "default", text: "Are these two linked?", cloudConsent: true });

    expect(cloud.escapes()).toEqual([]);
    expect(cloud.modelRequests().length).toBeGreaterThan(0);
    expect(bodiesWith(cloud, "marked_pair")).toEqual([]);
    expect(bodiesWith(cloud, CANARY)).toEqual([]);
    expect(bodiesWith(cloud, MARKS_KEPT_OFF).length).toBeGreaterThan(0);
    expect(localPrompts).toEqual([]);
    expect(keptOf(daemon)).toContain(HELD.stub);
    expect(keptOf(daemon)).not.toContain(MARKS_KEPT_OFF);
  });

  /** The same daemon on the model on this PC, whose turns escalate to OpenAI, consented. */
  async function escalating(marks: boolean): Promise<Rig> {
    const rig = await holdingMarks({ bindToOpenAi: false, marks });
    const router = rig.daemon.getModelRouter();
    if (!router) throw new Error("no model router");
    router.setCascadeConfig({ enabled: true }, { provider: "openai", modelId: "gpt-4.1" });
    rig.daemon.grantOffMachineSessionConsent(OPENAI_TARGET);
    return rig;
  }

  const PLAN = "Plan the fix for these two and then the test, step by step.";

  it("a cascade off this PC after the call here carried the marks is refused, and her answer stands", async () => {
    const { daemon, cloud, localPrompts } = await escalating(true);

    const answer = await daemon.sendChat({ taskId: "default", text: PLAN });

    // The model on this PC had them; nothing at all went to the cloud.
    expect(localPrompts[0]).toContain(HELD.block);
    expect(cloud.escapes()).toEqual([]);
    expect(cloud.requests()).toEqual([]);
    expect(answer.reply).toContain("Here is a start, Captain.");
    expect(keptOf(daemon)).not.toContain(CANARY);
  });

  it("the same cascade with no marks held still goes to the cloud (control)", async () => {
    const { daemon, cloud, localPrompts } = await escalating(false);

    await daemon.sendChat({ taskId: "default", text: PLAN });

    expect(localPrompts[0]).not.toContain("marked_pair");
    expect(bodiesWith(cloud, "Plan the fix").length).toBeGreaterThan(0);
  });
});
