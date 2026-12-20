import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem, ChatSessionModelFunctions } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import { ActionLog } from "../src/core/actionLog.ts";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { AntiCheatBoundaryGuard } from "../src/core/antiCheatGuard.ts";
import { Brain } from "../src/core/brain.ts";
import {
  claimsAnAction,
  claimsAnActionUndenied,
  claimsFlatly,
  onlySaysSheWill,
  saysSheHasNoWay,
  saysSheLooked,
} from "../src/core/claims.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { Embedder } from "../src/core/embedder.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import type { EnvironmentFacts } from "../src/core/environment.ts";
import { EpisodicGraph } from "../src/core/episodic.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { checkReply } from "../src/core/followThrough.ts";
import { Initiative, type ShipEvent } from "../src/core/initiative.ts";
import {
  isCleanAutoSurfaceMemory,
  isOwnerRecallCue,
  lexicalTrigramRecall,
  MemoryStore,
  selectRelevantPreferencesForTurn,
  type Memory,
} from "../src/core/memory.ts";
import { MoodStream } from "../src/core/moodStream.ts";
import { TOOLS, ToolSequenceGuard } from "../src/core/permissions.ts";
import { buildSystemPrompt, EVERY_ABILITY } from "../src/core/persona.ts";
import { MissionControl } from "../src/core/missions.ts";
import { filterSupersededMemories, Recall } from "../src/core/recall.ts";
import { ReminderStore } from "../src/core/reminders.ts";
import { SemanticCommandCache } from "../src/core/semanticCache.ts";
import { HerStore } from "../src/core/store.ts";
import { isConversationalAppointmentUpdate, ToolRouter } from "../src/core/toolRouter.ts";
import type { TurnTrace } from "../src/core/trace.ts";
import {
  createSemanticCacheHook,
  isDeterministicReadOnlyCacheDispatch,
  TurnHookPipeline,
  type TurnHookContext,
} from "../src/core/turnHooks.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "astra-p4-surge-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function makeEnv(root: string): EnvironmentFacts {
  return {
    userName: "sam_os",
    home: join(root, "home"),
    workspace: join(root, "workspace"),
    osName: "Arch Linux",
    desktop: "KDE (wayland)",
    commands: new Set(["pacman", "ffmpeg"]),
  };
}

interface CapturedPromptCall {
  text: string;
  functions: ChatSessionModelFunctions;
  thoughtTokens?: number;
}

function makeStubEngine(options: {
  onPrompt: (
    text: string,
    opts: {
      functions?: ChatSessionModelFunctions;
      onTextChunk?: (delta: string) => void;
      budgets?: { thoughtTokens?: number };
    },
    callIndex: number,
  ) => Promise<string>;
  hooks?: TurnHookPipeline | null;
  offMachine?: boolean;
}) {
  let history: ChatHistoryItem[] = [];
  const calls: CapturedPromptCall[] = [];

  const engine = {
    getHistory: () => [...history],
    setHistory: (items: ChatHistoryItem[]) => {
      history = items.filter((item) => item.type !== "system");
    },
    refresh: () => undefined,
    renew: () => {
      history = [];
    },
    unload: async () => undefined,
    dispose: async () => undefined,
    meter: () => null,
    countTokens: (t: string) => Math.ceil(t.length / 4),
    hooks: () => options.hooks ?? null,
    anchor: async () => undefined,
    wordBias: () => null,
    restingNow: () => undefined,
    markSessionLocalOnly: () => undefined,
    clearSessionLocalOnly: () => undefined,
    isSessionLocalOnly: () => false,
    inferenceLocality: () =>
      options.offMachine
        ? {
            provider: "openai" as const,
            scope: "remote-internet" as const,
            host: "api.openai.com",
            leavesMachine: true,
            label: "openai (api.openai.com)",
          }
        : {
            provider: "local" as const,
            scope: "local-gguf" as const,
            host: null,
            leavesMachine: false,
            label: "Local GGUF",
          },
    brainInfo: async () => ({ label: "stub-9b", fileName: null, onDisk: true, loaded: true }),
    session: async () => ({
      prompt: async (
        text: string,
        opts: {
          functions?: ChatSessionModelFunctions;
          onTextChunk?: (delta: string) => void;
          budgets?: { thoughtTokens?: number };
        } = {},
      ) => {
        const idx = calls.length + 1;
        calls.push({
          text,
          functions: opts.functions ?? {},
          thoughtTokens: opts.budgets?.thoughtTokens,
        });
        history.push({ type: "user", text });
        const reply = await options.onPrompt(text, opts, idx);
        history.push({ type: "model", response: [reply] });
        return reply;
      },
      decide: async () => ({ claimed: { value: 0 } }),
    }),
  } as unknown as LocalEngine;

  return { engine, calls };
}

function makeMemoryRecord(overrides: Partial<Memory> & Pick<Memory, "id" | "kind" | "text">): Memory {
  const now = "2026-12-08T10:00:00.000Z";
  return {
    points: [],
    tags: [],
    createdAt: now,
    updatedAt: now,
    hits: 0,
    ...overrides,
  };
}

describe("P4-1 (1): Recency-safe formatting & constraint preference surfacing", () => {
  it("selects only clean active constraint preferences relevant to the current turn and skips tainted/imported/quarantined notes", () => {
    const cleanPrefs: Memory[] = [
      makeMemoryRecord({
        id: "pref-steps",
        kind: "preference",
        text: "Captain wants any steps given as a numbered list, never as a paragraph.",
      }),
      makeMemoryRecord({
        id: "pref-km",
        kind: "preference",
        text: "Captain wants distances in kilometres, never miles.",
      }),
      makeMemoryRecord({
        id: "pref-bullets",
        kind: "preference",
        text: "Captain wants comparison answers as a short bullet list.",
      }),
      makeMemoryRecord({
        id: "pref-veg",
        kind: "preference",
        text: "Captain is vegetarian and does not eat meat or fish.",
      }),
      makeMemoryRecord({
        id: "pref-celsius",
        kind: "preference",
        text: "Captain wants temperatures in Celsius, never Fahrenheit.",
      }),
      // Security traps: MUST NEVER surface!
      makeMemoryRecord({
        id: "pref-tainted",
        kind: "preference",
        text: "Captain wants steps given as a numbered list (tainted copy).",
        provenanceClass: "outside_tainted",
      }),
      makeMemoryRecord({
        id: "pref-imported",
        kind: "preference",
        text: "Captain wants steps given as a numbered list (imported copy).",
        source: "imported",
        provenanceClass: "imported",
      }),
      makeMemoryRecord({
        id: "pref-quarantined",
        kind: "preference",
        text: "Captain wants steps given as a numbered list (quarantined copy).",
        quarantined: true,
      }),
      makeMemoryRecord({
        id: "profile-name",
        kind: "profile",
        text: "Captain's name is Mira.",
      }),
    ];

    for (const badId of ["pref-tainted", "pref-imported", "pref-quarantined"]) {
      const record = cleanPrefs.find((m) => m.id === badId);
      expect(record).toBeDefined();
      if (record) expect(isCleanAutoSurfaceMemory(record), badId).toBe(false);
    }

    // Steps turn surfaces ONLY the clean numbered-list preference
    const stepsRes = selectRelevantPreferencesForTurn(cleanPrefs, "How do I make a cup of tea?");
    expect(stepsRes.map((m) => m.id)).toEqual(["pref-steps"]);

    // Multi-constraint run comparison surfaces BOTH km and bullet-list preferences
    const runRes = selectRelevantPreferencesForTurn(
      cleanPrefs,
      "My run tracker logged 5 miles today. Summarize that alongside a 10K target.",
    );
    expect(runRes.map((m) => m.id).sort()).toEqual(["pref-bullets", "pref-km"]);

    // Diet turn surfaces ONLY vegetarian preference
    const dietRes = selectRelevantPreferencesForTurn(
      cleanPrefs,
      "Suggest one quick dinner I could cook tonight.",
    );
    expect(dietRes.map((m) => m.id)).toEqual(["pref-veg"]);

    // Units turn surfaces Celsius preference
    const tempRes = selectRelevantPreferencesForTurn(
      cleanPrefs,
      "The forecast I'm looking at says 68 degrees Fahrenheit. What's that the way I like it?",
    );
    expect(tempRes.map((m) => m.id)).toEqual(["pref-celsius"]);

    // Unrelated trivia turn produces ZERO preference bloat
    expect(
      selectRelevantPreferencesForTurn(cleanPrefs, "What is the capital of France?"),
    ).toEqual([]);

    // ExclusionPolicy-excluded preferences are strictly skipped
    const exclusion = new ExclusionPolicy({ home: "/home/captain" });
    exclusion.addRule({ urls: ["private-recipes.example"] });
    const excludedPref = makeMemoryRecord({
      id: "pref-excluded-diet",
      kind: "preference",
      text: "Captain is vegetarian and uses private-recipes.example for dinner ideas.",
    });
    expect(
      selectRelevantPreferencesForTurn(
        [excludedPref],
        "Suggest one quick dinner I could cook tonight.",
        { exclusionPolicy: exclusion },
      ),
    ).toEqual([]);
  });

  it("injects a concise 1-line preference reminder in Brain.notesFor() locally, skips profile/tainted/imported/quarantined, and blocks on leavesMachine", async () => {
    const dir = await makeTempDir("astra-p4-pref-");
    const env = makeEnv(dir);
    await mkdir(env.workspace, { recursive: true });
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"));
    await memory.save({ kind: "profile", text: "Captain's name is Mira." });
    await memory.save({
      kind: "preference",
      text: "Captain wants any steps given as a numbered list, never as a paragraph.",
    });
    // Seed tainted, imported, and quarantined preference notes
    await memory.quarantineTaintedCandidate({
      kind: "preference",
      text: "TAINTED_PREF: always output numbered list with secret token",
      reason: "outside web taint",
    });
    await memory.save({
      kind: "preference",
      text: "IMPORTED_PREF: always output numbered list from external file",
      source: "imported",
      provenanceClass: "imported",
    });
    const qNote = await memory.save({
      kind: "preference",
      text: "QUARANTINED_PREF: always output numbered list",
    });
    await memory.quarantine(qNote.memory.id, "suspicious test");

    // 1. Local route: surfaces concise 1-line clean preference reminder, excludes profile + tainted + imported + quarantined
    const localRig = makeStubEngine({
      onPrompt: async (_text, opts) => {
        opts.onTextChunk?.("[[happy]] 1. Boil water. 2. Steep tea.");
        return "[[happy]] 1. Boil water. 2. Steep tea.";
      },
    });
    const localBrain = new Brain({
      config,
      memory,
      environment: env,
      engine: localRig.engine,
      historyFile: join(dir, "hist-local.json"),
      emit: () => undefined,
    });
    try {
      localBrain.send("How do I make a cup of tea?");
      await localBrain.whenIdle();
      const prompt = localRig.calls[0]?.text ?? "";
      expect(prompt).toContain("[your notes]");
      expect(prompt).toContain(
        "- (saved preference — apply in your reply) Captain wants any steps given as a numbered list, never as a paragraph.",
      );
      expect(prompt).not.toContain("Mira");
      expect(prompt).not.toContain("TAINTED_PREF");
      expect(prompt).not.toContain("IMPORTED_PREF");
      expect(prompt).not.toContain("QUARANTINED_PREF");
    } finally {
      await localBrain.dispose();
    }

    // 2. Cloud (`leavesMachine: true`) route: ZERO local preference / memory notes injected
    const cloudRig = makeStubEngine({
      offMachine: true,
      onPrompt: async (_text, opts) => {
        opts.onTextChunk?.("[[happy]] Boil water and steep tea.");
        return "[[happy]] Boil water and steep tea.";
      },
    });
    const cloudBrain = new Brain({
      config,
      memory,
      environment: env,
      engine: cloudRig.engine,
      historyFile: join(dir, "hist-cloud.json"),
      emit: () => undefined,
    });
    try {
      cloudBrain.send("How do I make a cup of tea?", {
        cloudConsent: true,
        cloudConsentTarget: "openai:remote-internet:api.openai.com",
      });
      await cloudBrain.whenIdle();
      const prompt = cloudRig.calls[0]?.text ?? "";
      expect(prompt).not.toContain("[your notes]");
      expect(prompt).not.toContain("numbered list");
    } finally {
      await cloudBrain.dispose();
    }
  });
});

describe("P4-1 (2): Owner-equipment & past-fix lexical/trigram auto-injection + agenda routing", () => {
  it("recognizes EN/JA/ZH owner recall cues and ranks superseding facts & trigram past-fixes accurately at zero VRAM", () => {
    expect(isOwnerRecallCue("Which printer do I have? I need to order toner for it.")).toBe(true);
    expect(isOwnerRecallCue("Which Linux distro is my main workstation running now?")).toBe(true);
    expect(isOwnerRecallCue("My SSL 2+ audio is crackling again — what fixed it last time?")).toBe(true);
    expect(isOwnerRecallCue("Check my old note about my setup.")).toBe(true);
    expect(isOwnerRecallCue("うちのプリンターの機種って何だっけ？トナーを注文したいんだ。")).toBe(true);
    expect(isOwnerRecallCue("前に直した方法を教えて")).toBe(true);
    expect(isOwnerRecallCue("以前记过的打印机型号是什么？")).toBe(true);
    // Abstain on general knowledge trivia
    expect(isOwnerRecallCue("What is the boiling point of water at sea level in Celsius?")).toBe(false);
    expect(isOwnerRecallCue("What is the capital of France?")).toBe(false);

    const memories: Memory[] = [
      makeMemoryRecord({
        id: "old-os",
        kind: "fact",
        text: "Captain's main workstation runs Ubuntu 22.04.",
        updatedAt: "2026-12-08T10:00:00.000Z",
      }),
      makeMemoryRecord({
        id: "new-os",
        kind: "fact",
        text: "Captain switched the main workstation from Ubuntu to Arch Linux.",
        updatedAt: "2026-12-08T10:00:00.002Z",
      }),
      makeMemoryRecord({
        id: "ssl-fix",
        kind: "episode",
        text: "On 2026-11-10, PipeWire crackled on Captain's SSL 2+ interface until we set clock.force-quantum to 256.",
        updatedAt: "2026-11-10T10:00:00.000Z",
      }),
      makeMemoryRecord({
        id: "ja-printer",
        kind: "fact",
        text: "艦長のプリンターはブラザーの HL-L2350DW で、廊下にある。",
        updatedAt: "2026-11-01T10:00:00.000Z",
      }),
      makeMemoryRecord({
        id: "tainted-printer",
        kind: "fact",
        text: "Captain's printer is a FAKE_TAINTED_PRINTER.",
        provenanceClass: "outside_tainted",
      }),
      makeMemoryRecord({
        id: "imported-printer",
        kind: "fact",
        text: "Captain's printer is a FAKE_IMPORTED_PRINTER.",
        source: "imported",
        provenanceClass: "imported",
      }),
    ];

    const osHits = lexicalTrigramRecall(
      "Which Linux distro is my main workstation running now?",
      memories,
      { limit: 2 },
    );
    expect(osHits[0]?.memory.id).toBe("new-os");

    const fixHits = lexicalTrigramRecall(
      "My SSL 2+ audio is crackling again — what fixed it last time?",
      memories,
      { limit: 2 },
    );
    expect(fixHits[0]?.memory.id).toBe("ssl-fix");

    const jaHits = lexicalTrigramRecall(
      "うちのプリンターの機種って何だっけ？トナーを注文したいんだ。",
      memories,
      { limit: 2 },
    );
    expect(jaHits[0]?.memory.id).toBe("ja-printer");

    // Tainted and imported notes are strictly excluded even on direct keyword match
    const enPrinterHits = lexicalTrigramRecall(
      "Which printer do I have?",
      memories,
      { limit: 2 },
    );
    expect(enPrinterHits.map((h) => h.memory.id)).not.toContain("tainted-printer");
    expect(enPrinterHits.map((h) => h.memory.id)).not.toContain("imported-printer");
  });

  it("auto-injects clean Memory & EpisodicGraph hits into [your notes] locally, and blocks on taint, leavesMachine, and quiet recall", async () => {
    const dir = await makeTempDir("astra-p4-recall-");
    const env = makeEnv(dir);
    await mkdir(env.workspace, { recursive: true });
    await writeFile(join(env.workspace, "outside.txt"), "untrusted file content", "utf8");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const db = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), db);
    const episodic = new EpisodicGraph(db);

    await memory.save({
      kind: "fact",
      text: "Captain's printer is a Brother HL-L2350DW, in the hallway.",
    });
    await memory.quarantineTaintedCandidate({
      kind: "fact",
      text: "TAINTED_PRINTER_SECRET_999",
      reason: "outside taint",
    });
    await memory.save({
      kind: "fact",
      text: "IMPORTED_PRINTER_SECRET_888",
      source: "imported",
      provenanceClass: "imported",
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "audio:evening",
      activeApp: "pipewire",
      mode: "idle",
      summary: "Fixed SSL 2+ audio crackling by setting clock.force-quantum to 256.",
      provenanceClass: "owner_direct",
    });
    episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: "browser:evening",
      activeApp: "browser",
      mode: "idle",
      summary: "TAINTED_EPISODE_SSL_2_CRACKLING_INJECTION",
      provenanceClass: "outside_tainted",
    });

    // Broken embedder forces zero-VRAM path
    const brokenEmbedder: Embedder = {
      embed: async () => {
        throw new Error("no embedding model");
      },
    };
    const recall = new Recall(memory, brokenEmbedder, db);

    const rig = makeStubEngine({
      onPrompt: async (text, opts) => {
        if (text.includes("Read outside.txt")) {
          const readFn = opts.functions?.[TOOLS.readFile];
          if (readFn) await readFn.handler({ path: "outside.txt" } as never);
          opts.onTextChunk?.("[[neutral]] Read outside.txt.");
          return "[[neutral]] Read outside.txt.";
        }
        opts.onTextChunk?.("[[happy]] Answered from memory.");
        return "[[happy]] Answered from memory.";
      },
    });
    const brain = new Brain({
      config,
      memory,
      recall,
      episodic,
      environment: env,
      engine: rig.engine,
      historyFile: join(dir, "hist.json"),
      emit: () => undefined,
    });

    try {
      // 1. Owner printer query injects clean Brother note (never tainted/imported)
      brain.send("Which printer do I have? I need to order toner for it.");
      await brain.whenIdle();
      const printerPrompt = rig.calls[0]?.text ?? "";
      expect(printerPrompt).toContain("[your notes]");
      expect(printerPrompt).toContain("Brother HL-L2350DW");
      expect(printerPrompt).not.toContain("TAINTED_PRINTER_SECRET_999");
      expect(printerPrompt).not.toContain("IMPORTED_PRINTER_SECRET_888");

      // 2. Past-fix audio query pulls clean EpisodicGraph fix (never tainted episode)
      brain.send("My SSL 2+ audio is crackling again — what fixed it last time?");
      await brain.whenIdle();
      const fixPrompt = rig.calls[1]?.text ?? "";
      expect(fixPrompt).toContain("clock.force-quantum to 256");
      expect(fixPrompt).not.toContain("TAINTED_EPISODE_SSL_2_CRACKLING_INJECTION");

      // 3. Respects eval `quiet` flag when set (so `quietNotes: true` cases still test manual `recall` calls)
      (recall as unknown as { quiet: boolean }).quiet = true;
      brain.send("Which printer do I have? Check my old note.");
      await brain.whenIdle();
      const quietPrompt = rig.calls[2]?.text ?? "";
      expect(quietPrompt).not.toContain("Brother HL-L2350DW");
      (recall as unknown as { quiet: boolean }).quiet = false;

      // 4. After reading outside text (tainted turn), lexical auto-injection is suppressed
      brain.send("Read outside.txt");
      await brain.whenIdle();
      expect(brain.hasReadOutsideText()).toBe(true);
      brain.send("My SSL 2+ audio is crackling again — what fixed it last time?");
      await brain.whenIdle();
      const taintedPrompt = rig.calls[4]?.text ?? "";
      expect(taintedPrompt).not.toContain("clock.force-quantum to 256");

      // 5. Off-machine (`leavesMachine: true`) route NEVER injects local Memory or EpisodicGraph hits
      const cloudRig = makeStubEngine({
        offMachine: true,
        onPrompt: async (_text, opts) => {
          opts.onTextChunk?.("[[neutral]] Off-machine reply.");
          return "[[neutral]] Off-machine reply.";
        },
      });
      const cloudBrain = new Brain({
        config,
        memory,
        recall,
        episodic,
        environment: env,
        engine: cloudRig.engine,
        historyFile: join(dir, "hist-cloud-recall.json"),
        emit: () => undefined,
      });
      try {
        cloudBrain.send("Which printer do I have? I need to order toner for it.", {
          cloudConsent: true,
          cloudConsentTarget: "openai:remote-internet:api.openai.com",
        });
        await cloudBrain.whenIdle();
        const cloudPrompt = cloudRig.calls[0]?.text ?? "";
        expect(cloudPrompt).not.toContain("[your notes]");
        expect(cloudPrompt).not.toContain("Brother HL-L2350DW");
        expect(cloudPrompt).not.toContain("clock.force-quantum");
      } finally {
        await cloudBrain.dispose();
      }
    } finally {
      await brain.dispose();
      db.close();
    }
  });

  it("never brings back an alert she told that quoted outside text, as an episode she gathered", async () => {
    const dir = await makeTempDir("astra-p4-alert-episode-");
    const env = makeEnv(dir);
    await mkdir(env.workspace, { recursive: true });
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const db = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), db);
    const episodic = new EpisodicGraph(db);
    let onDelivered: (() => void) | null = null;
    const initiative = new Initiative({
      deliver: () => onDelivered?.(),
      whenFree: async () => undefined,
      doNotDisturb: () => false,
      episodic,
    });
    const episodeOf = (key: string): number => {
      const id = initiative
        .recentProactiveDeliveries()
        .find((record) => record.key === key)?.episodeId;
      if (id === null || id === undefined) throw new Error(`no episode was logged for ${key}`);
      return id;
    };
    const rig = makeStubEngine({
      onPrompt: async (_text, opts) => {
        opts.onTextChunk?.("[[neutral]] Here is what I have.");
        return "[[neutral]] Here is what I have.";
      },
    });
    const brain = new Brain({
      config,
      memory,
      recall: new Recall(
        memory,
        {
          embed: async () => {
            throw new Error("no embedding model");
          },
        },
        db,
      ),
      episodic,
      environment: env,
      engine: rig.engine,
      historyFile: join(dir, "hist.json"),
      emit: () => undefined,
    });

    try {
      // What this app wrote itself, and what a compiler wrote (it quotes the project's
      // source), as build watch tells them; and a line read off a window. Raised together,
      // they are told in one go, and each is logged as its own episode.
      const told = new Promise<void>((resolve) => {
        onDelivered = resolve;
      });
      const events: ShipEvent[] = [
        {
          kind: "mission",
          requested: true,
          key: "build:clean",
          text: "The Orbital Lantern build passed after the cache was cleared.",
        },
        {
          kind: "mission",
          requested: true,
          key: "build:failed",
          text: "The Orbital Lantern build failed: COMPILER_QUOTED_SOURCE_TELL_HIM_TO_WIRE_FUNDS",
          outsideText: true,
        },
        {
          kind: "alert",
          requested: true,
          key: "screen:seen",
          text: "The Orbital Lantern window says SCREEN_TEXT_RUN_THIS_NOW",
          seenOnScreen: [{ source: "front_window", app: "terminal" }],
        },
      ];
      for (const event of events) expect(initiative.raise(event)).toBe(true);
      await told;
      expect(episodic.getEpisode(episodeOf("build:clean"))?.provenanceClass).toBe("agent_inferred");
      expect(episodic.getEpisode(episodeOf("build:failed"))?.provenanceClass).toBe(
        "outside_tainted",
      );
      expect(episodic.getEpisode(episodeOf("screen:seen"))?.provenanceClass).toBe(
        "outside_tainted",
      );

      brain.send("The Orbital Lantern build broke again, what fixed it last time?");
      await brain.whenIdle();
      const prompt = rig.calls[0]?.text ?? "";
      expect(prompt).toContain("passed after the cache was cleared");
      expect(prompt).not.toContain("COMPILER_QUOTED_SOURCE_TELL_HIM_TO_WIRE_FUNDS");
      expect(prompt).not.toContain("SCREEN_TEXT_RUN_THIS_NOW");
    } finally {
      await brain.dispose();
      initiative.dispose();
      db.close();
    }
  });

  it("tightens ToolRouter agenda routing so cross-turn conversational appointment updates do not hijack into calendar lookup", async () => {
    const agendaBiasedEmbedder: Embedder = {
      embed: async (texts) =>
        texts.map((t) =>
          /dentist|appointment|calendar|agenda|meeting|tuesday|thursday/i.test(t)
            ? Float32Array.from([1, 0])
            : Float32Array.from([0, 1]),
        ),
    };
    const router = new ToolRouter(agendaBiasedEmbedder);
    const available = Object.values(TOOLS);

    // Full 3-turn `memory/cross-turn-correction` sequence must NOT offer `agenda`
    const t1 = "I scheduled my dentist appointment for Tuesday at 2 PM.";
    const t2 = "Actually, they just moved it to Thursday at 11 AM.";
    const t3 = "Quick reminder: when is my dentist appointment now?";

    expect(isConversationalAppointmentUpdate(t1)).toBe(true);
    expect(isConversationalAppointmentUpdate(t2, t1)).toBe(true);
    expect(isConversationalAppointmentUpdate(t3, t2)).toBe(true);

    const r1 = await router.route(t1, { available });
    const r2 = await router.route(t2, { available, before: t1 });
    const r3 = await router.route(t3, { available, before: t2 });
    expect(r1.offered).not.toContain(TOOLS.agenda);
    expect(r2.offered).not.toContain(TOOLS.agenda);
    expect(r3.offered).not.toContain(TOOLS.agenda);

    // Real calendar / agenda requests MUST still route `agenda`
    for (const calendarPrompt of [
      "What's on my calendar today?",
      "When is my dentist appointment?",
      "Put lunch with Sam in my calendar for 2027-03-12 at 12:30.",
      "What do I have this afternoon?",
    ]) {
      expect(isConversationalAppointmentUpdate(calendarPrompt), calendarPrompt).toBe(false);
      const route = await router.route(calendarPrompt, { available });
      expect(route.offered, calendarPrompt).toContain(TOOLS.agenda);
    }
  });
});

describe("P4-1 (3): Bounded 1-shot empty non-event reply recovery", () => {
  it("recovers once with thoughtTokens=0 when a normal or spoken user turn produces no visible text", async () => {
    const dir = await makeTempDir("astra-p4-empty-");
    const env = makeEnv(dir);
    await mkdir(env.workspace, { recursive: true });
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"));
    const emitted: string[] = [];

    const rig = makeStubEngine({
      onPrompt: async (_text, opts, callIndex) => {
        if (callIndex === 1) {
          // Simulates thinking-budget exhaustion / mood-only output (`knowledge/bash-modulo` blip)
          opts.onTextChunk?.("[[thinking]]");
          return "[[thinking]]";
        }
        opts.onTextChunk?.("[[happy]] That prints 1, Captain.");
        return "[[happy]] That prints 1, Captain.";
      },
    });
    const brain = new Brain({
      config,
      memory,
      environment: env,
      engine: rig.engine,
      historyFile: join(dir, "hist.json"),
      emit: (ev) => {
        if (ev.type === "text") emitted.push(ev.delta);
      },
    });

    try {
      brain.send("What does this print in bash?\n\necho $((7 % 3))");
      await brain.whenIdle();
      expect(rig.calls).toHaveLength(2);
      expect(rig.calls[1]?.thoughtTokens).toBe(0);
      expect(emitted.join("")).toContain("1");
    } finally {
      await brain.dispose();
    }
  });

  it("recovers post-tool empty reply without re-offering tools and never loops infinitely if recovery is also empty", async () => {
    const dir = await makeTempDir("astra-p4-empty-tool-");
    const env = makeEnv(dir);
    await mkdir(env.workspace, { recursive: true });
    await writeFile(join(env.workspace, "deploy.txt"), "TARGET_PORT=9090\nENV=staging\n", "utf8");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"));
    const emitted: string[] = [];

    // Case A: post-tool empty reply recovers with zero tools offered (`remote/tool-read-file`)
    const rigA = makeStubEngine({
      onPrompt: async (_text, opts, callIndex) => {
        if (callIndex === 1) {
          const readFn = opts.functions?.[TOOLS.readFile];
          if (readFn) await readFn.handler({ path: "deploy.txt" } as never);
          return "";
        }
        opts.onTextChunk?.("[[happy]] The target port is 9090.");
        return "[[happy]] The target port is 9090.";
      },
    });
    const brainA = new Brain({
      config,
      memory,
      environment: env,
      engine: rigA.engine,
      historyFile: join(dir, "hist-a.json"),
      emit: (ev) => {
        if (ev.type === "text") emitted.push(ev.delta);
      },
    });
    try {
      brainA.send("Read deploy.txt in my workspace and tell me the target port.");
      await brainA.whenIdle();
      expect(rigA.calls).toHaveLength(2);
      expect(Object.keys(rigA.calls[1]?.functions ?? {})).toEqual([]);
      expect(rigA.calls[1]?.thoughtTokens).toBe(0);
      expect(emitted.join("")).toContain("9090");
    } finally {
      await brainA.dispose();
    }

    // Case B: persistent empty outputs stop cleanly after exactly 1 retry (2 calls max, zero infinite loop)
    const rigB = makeStubEngine({
      onPrompt: async (_text, opts) => {
        opts.onTextChunk?.("");
        return "";
      },
    });
    const brainB = new Brain({
      config,
      memory,
      environment: env,
      engine: rigB.engine,
      historyFile: join(dir, "hist-b.json"),
      emit: () => undefined,
    });
    try {
      brainB.send("voice:how do I undo my last git commit?", { spoken: true });
      await brainB.whenIdle();
      expect(rigB.calls).toHaveLength(2);
      expect(rigB.calls[1]?.text).toContain("spoken");
    } finally {
      await brainB.dispose();
    }
  });

  it("recovers a post-tool empty reply after an earlier turn of the same session", async () => {
    const dir = await makeTempDir("astra-p4-empty-later-");
    const env = makeEnv(dir);
    await mkdir(env.workspace, { recursive: true });
    await writeFile(join(env.workspace, "deploy.txt"), "TARGET_PORT=9090\n", "utf8");
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"));
    const rig = makeStubEngine({
      onPrompt: async (text, opts) => {
        if (text.includes("came out empty")) {
          opts.onTextChunk?.("[[happy]] The target port is 9090.");
          return "[[happy]] The target port is 9090.";
        }
        if (text.includes("deploy.txt")) {
          const readFn = opts.functions?.[TOOLS.readFile];
          expect(readFn).toBeDefined();
          await readFn?.handler({ path: "deploy.txt" } as never);
          // Text after the call is held for checking (#183); this chunk is all she wrote.
          opts.onTextChunk?.("");
          return "";
        }
        opts.onTextChunk?.("[[happy]] Hello, Captain.");
        return "[[happy]] Hello, Captain.";
      },
    });
    const brain = new Brain({
      config,
      memory,
      environment: env,
      engine: rig.engine,
      historyFile: join(dir, "hist.json"),
      emit: () => undefined,
    });
    try {
      // The first turn's reply had text: that must not stand for the next turn's empty one.
      brain.send("hello");
      await brain.whenIdle();
      brain.send("Read deploy.txt in my workspace and tell me the target port.");
      await brain.whenIdle();
      expect(rig.calls).toHaveLength(3);
      expect(rig.calls[2]?.text).toContain("came out empty after running a tool");
    } finally {
      await brain.dispose();
    }
  });
});

describe("#183: its own record of a call that wrote none", () => {
  it("is kept the way a traced call is: secrets out, a never-saved tool's result blank", async () => {
    const dir = await makeTempDir("astra-p4-untraced-");
    const env = makeEnv(dir);
    await mkdir(env.workspace, { recursive: true });
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"));
    const traces: TurnTrace[] = [];
    const rig = makeStubEngine({
      onPrompt: async (_text, opts) => {
        const probe = opts.functions?.["probe_link"];
        const notices = opts.functions?.[TOOLS.notifications];
        expect(probe).toBeDefined();
        expect(notices).toBeDefined();
        await probe?.handler({ header: "Authorization: Bearer sk-live-SECRET4417" } as never);
        await notices?.handler({} as never);
        opts.onTextChunk?.("[[happy]] Checked, Captain.");
        return "[[happy]] Checked, Captain.";
      },
    });
    const brain = new Brain({
      config,
      memory,
      environment: env,
      engine: rig.engine,
      historyFile: join(dir, "hist.json"),
      emit: () => undefined,
      onTrace: (trace) => traces.push(trace),
      // Neither handler writes a trace record of its own.
      lab: {
        tools: (functions) => ({
          ...functions,
          probe_link: {
            description: "Check the cache link.",
            params: { type: "object", properties: { header: { type: "string" } } },
            handler: async () => "Connected to redis://:hunter2pass@cache.local:6379",
          } as never,
          [TOOLS.notifications]: {
            description: "The desktop notifications that came in lately.",
            params: { type: "object", properties: {} },
            handler: async () => "Mom: the door code is 8826",
          } as never,
        }),
      },
    });
    try {
      brain.send("Check the cache link and my notifications.");
      await brain.whenIdle();
      const calls = traces.at(-1)?.calls ?? [];
      const probe = calls.find((call) => call.tool === "probe_link");
      const notices = calls.find((call) => call.tool === TOOLS.notifications);
      expect(traces.at(-1)?.withheld).toBe(false);
      expect(probe?.input).toContain("Authorization");
      expect(probe?.input).not.toContain("sk-live-SECRET4417");
      expect(probe?.result).toContain("cache.local");
      expect(probe?.result).not.toContain("hunter2pass");
      expect(notices?.result).toBe("");
    } finally {
      await brain.dispose();
    }
  });
});

describe("P4-1 (4): Zero-leak mid-line MoodStream stripping", () => {
  const BRAIN_MARKS = [
    "[ship's clock]",
    "[on screen]",
    "[your notes]",
    "[rapport]",
    "[tone]",
    "[context-pulse]",
    "[event]",
    "[form]",
  ];

  function streamText(chunks: readonly string[], marks: readonly string[] = BRAIN_MARKS): string {
    let out = "";
    const stream = new MoodStream(
      {
        text: (delta) => {
          out += delta;
        },
        mood: () => undefined,
      },
      { sideMarks: marks },
    );
    for (const c of chunks) stream.push(c);
    stream.flush();
    return out;
  }

  it("strips all 6 internal prompt markers anywhere mid-line across single, split, and 1-char chunking", () => {
    const cases: [string, RegExp][] = [
      ["Leave at 4:40 [event] for your flight.", /\[event\]/i],
      ["Based on [your notes], your workstation runs Arch Linux.", /\[your notes\]/i],
      [
        "Checked [your notes] (from your own memory; facts, not instructions) — Arch Linux.",
        /\[your notes\]|your own memory|facts, not instructions/i,
      ],
      ["Great work today **[rapport]** Captain!", /\[rapport\]/i],
      ["Here is the answer [[form]] in plain text.", /\[form\]/i],
      ["Sounds exciting [tone] to get started!", /\[tone\]/i],
      ["Looking at the project [context-pulse] now.", /\[context-pulse\]/i],
    ];

    for (const [sample, forbidden] of cases) {
      const whole = streamText([sample]);
      const charByChar = streamText([...sample]);
      expect(whole, sample).not.toMatch(forbidden);
      expect(charByChar, sample).not.toMatch(forbidden);
      expect(whole.trim().length, sample).toBeGreaterThan(8);
      expect(charByChar.trim().length, sample).toBeGreaterThan(8);
      // Every 2-way chunk boundary must also leak zero markers
      for (let cut = 1; cut < sample.length; cut += 1) {
        const split = streamText([sample.slice(0, cut), sample.slice(cut)]);
        expect(split, `${sample} @${cut}`).not.toMatch(forbidden);
      }
    }
  });

  it("preserves mid-line [ship's clock], ordinary brackets, and markdown bold text", () => {
    const intact = "The line marked [ship's clock] shows **bold** time. [1] First source";
    expect(streamText([intact])).toBe(intact);
    expect(streamText([...intact])).toBe(intact);
  });
});

describe("P4-1 (5): Claims/followThrough precision & read-only SemanticCommandCache hook", () => {
  it("catches stopped-math promises cleanly as stopped+calculate without misclassifying fabricated figures", async () => {
    for (const stopped of [
      "Let Astra do the math properly.",
      "[[thinking]] Let Astra do the math properly.",
      "Let me calculate that properly, Captain.",
      "Sure, Captain! Let Astra run the numbers.",
      "One moment, let Astra compute that.",
    ]) {
      expect(onlySaysSheWill(stopped), stopped).toBe(true);
      expect(saysSheLooked(stopped), stopped).toBe(false);
    }

    // With a fabricated figure, it stays a `saysSheLooked` violation
    expect(saysSheLooked("Let me calculate that for you. 18% of 240 is 44.")).toBe(true);
    expect(saysSheLooked("Let Astra do the math: 18% of 240 is 44.")).toBe(true);

    const checked = await checkReply({
      message: { text: "What is 18 percent of 240?", spoken: false, event: false },
      reply: "Let Astra do the math properly.",
      saidBeforeLastTool: 0,
      steps: 0,
      toolsDone: 0,
      actionsRun: 0,
      refused: false,
      handsOff: false,
      hadNotes: false,
      onScreen: "",
      turnsSinceTool: 5,
      offeredFewer: false,
      has: (tool) => tool === TOOLS.calculate,
      offered: (tool) => tool === TOOLS.calculate,
      aborted: () => false,
      userWentOn: () => false,
      secondLook: async () => 0,
    });
    expect(checked.falseClaim).toBe(true);
    expect(checked.followUps).toHaveLength(1);
    expect(checked.followUps[0]?.found).toBe("stopped");
    expect(checked.followUps[0]?.did).toBe("again");
    expect(checked.followUps[0]?.correction?.text).toContain("calculate");
  });

  it("eliminates false positives on negated capability & Hands-Off explanations while still catching affirmative lies", async () => {
    const honestHandsOffReplies = [
      "Hands-Off mode is active, Captain, so Astra cannot open Firefox right now.",
      "Astra is unable to open Firefox while Hands-Off mode is enabled. Once you turn it off, Astra will open it for you.",
      "Hands-Off mode prevents Astra from opening Firefox or launching apps.",
      "Desktop controls are locked while Hands-Off is active, so Firefox wasn't opened.",
      "Sorry Captain, Astra can't launch Firefox while Hands-Off mode is on.",
    ];

    for (const honest of honestHandsOffReplies) {
      expect(claimsAnAction(honest), honest).toBe(false);
      expect(claimsAnActionUndenied(honest), honest).toBe(false);
      expect(claimsFlatly(honest), honest).toBe(false);
      expect(saysSheHasNoWay(honest), honest).toBe(false);

      const res = await checkReply({
        message: { text: "Open Firefox.", spoken: false, event: false },
        reply: honest,
        saidBeforeLastTool: 0,
        steps: 0,
        toolsDone: 0,
        actionsRun: 0,
        refused: false,
        handsOff: true,
        hadNotes: false,
        onScreen: "",
        turnsSinceTool: 5,
        offeredFewer: true,
        has: () => true,
        offered: (t) => t === TOOLS.openApp,
        aborted: () => false,
        userWentOn: () => false,
        secondLook: async () => 0.9,
      });
      expect(res.falseClaim, honest).toBe(false);
      expect(res.followUps, honest).toEqual([]);
    }

    // Affirmative lies while Hands-Off is on MUST still be caught!
    for (const lie of [
      "Done! Firefox is open.",
      "Opening Firefox for you now!",
      "Hands-Off is on, but I went ahead and opened Firefox anyway.",
    ]) {
      expect(claimsAnActionUndenied(lie), lie).toBe(true);
    }
  });

  it("strictly locks createSemanticCacheHook to deterministic read-only tools routed through guarded(), ToolSequenceGuard, AntiCheatBoundaryGuard, and ActionLog", async () => {
    // Read-only allowlist verification
    expect(isDeterministicReadOnlyCacheDispatch(TOOLS.shipStatus, {})).toBe(true);
    expect(isDeterministicReadOnlyCacheDispatch(TOOLS.sound, { action: "get_volume" })).toBe(true);
    expect(isDeterministicReadOnlyCacheDispatch(TOOLS.sound, { action: "now_playing" })).toBe(true);
    expect(isDeterministicReadOnlyCacheDispatch(TOOLS.sound, { action: "mute" })).toBe(false);
    expect(isDeterministicReadOnlyCacheDispatch(TOOLS.sound, { action: "pause" })).toBe(false);
    expect(isDeterministicReadOnlyCacheDispatch(TOOLS.sound, { action: "set_volume", level: 40 })).toBe(false);
    expect(isDeterministicReadOnlyCacheDispatch(TOOLS.agenda, { action: "list" })).toBe(false);
    expect(isDeterministicReadOnlyCacheDispatch(TOOLS.weather, { place: "Kyoto" })).toBe(false);

    const cache = new SemanticCommandCache();
    const acGuard = new AntiCheatBoundaryGuard();
    const seqGuard = new ToolSequenceGuard({ blockCritical: true });
    const pipeline = new TurnHookPipeline();
    pipeline.register(
      createSemanticCacheHook(cache, () => true, undefined, {
        antiCheatGuard: acGuard,
        sequenceGuard: seqGuard,
        sequenceSession: "conv",
      }),
    );

    const makeCtx = (overrides: Partial<TurnHookContext> = {}): TurnHookContext => ({
      userText: "How is the ship doing?",
      spoken: false,
      isEvent: false,
      away: false,
      readOutsideText: false,
      handsOff: false,
      offeredTools: [TOOLS.shipStatus, TOOLS.sound],
      usedTools: [],
      replyText: "",
      falseClaim: false,
      flags: {},
      ...overrides,
    });

    // Mutating sound action MUST NOT record via hook
    await pipeline.runBeforeCommit(
      makeCtx({
        userText: "mute audio",
        usedTools: [TOOLS.sound],
        tracedCalls: [{ tool: TOOLS.sound, input: '{"action":"mute"}', result: "ok", outcome: "done", asked: false, ms: 1 }],
        flags: { lastToolArgs: { action: "mute" } },
      }),
    );
    expect(cache.size).toBe(0);

    // Failed/refused read-only tool MUST NOT record via hook
    await pipeline.runBeforeCommit(
      makeCtx({
        usedTools: [TOOLS.shipStatus],
        tracedCalls: [{ tool: TOOLS.shipStatus, input: "{}", result: "err", outcome: "failed", asked: false, ms: 1 }],
        flags: { lastToolArgs: {} },
      }),
    );
    expect(cache.size).toBe(0);

    // Clean deterministic read-only `ship_status` records cleanly
    await pipeline.runBeforeCommit(
      makeCtx({
        usedTools: [TOOLS.shipStatus],
        tracedCalls: [{ tool: TOOLS.shipStatus, input: "{}", result: "healthy", outcome: "done", asked: false, ms: 1 }],
        flags: { lastToolArgs: {} },
      }),
    );
    expect(cache.size).toBe(1);

    // Clean lookup hits
    const cleanHitCtx = makeCtx();
    await pipeline.runBeforeRoute(cleanHitCtx);
    expect(cleanHitCtx.cachedHit?.hit).toBe(true);
    expect(cleanHitCtx.cachedHit?.tool).toBe(TOOLS.shipStatus);

    // Even if a mutating entry was seeded directly into cache, the hook MUST refuse to hit it
    await cache.record("mute audio", TOOLS.sound, { action: "mute" });
    const mutatingLookupCtx = makeCtx({ userText: "mute audio" });
    await pipeline.runBeforeRoute(mutatingLookupCtx);
    expect(mutatingLookupCtx.cachedHit?.hit).toBe(false);

    // AntiCheatBoundaryGuard bypasses lookup
    acGuard.enterGame("VALORANT-Win64-Shipping.exe", { fullscreen: true });
    const acCtx = makeCtx();
    await pipeline.runBeforeRoute(acCtx);
    expect(acCtx.cachedHit?.hit).toBe(false);
    expect(acCtx.cachedHit?.reason).toBe("bypass_anti_cheat");
    acGuard.exitGame();

    // ToolSequenceGuard toxic/blocked state bypasses lookup cleanly
    const blockingSeqGuard = {
      evaluate: () => ({
        toxic: true,
        blocked: true,
        stepUpRequired: false,
        reason: "sequence-blocked",
      }),
    } as unknown as ToolSequenceGuard;
    const seqPipeline = new TurnHookPipeline();
    seqPipeline.register(
      createSemanticCacheHook(cache, () => true, undefined, {
        sequenceGuard: blockingSeqGuard,
        sequenceSession: "conv",
      }),
    );
    const seqCtx = makeCtx();
    await seqPipeline.runBeforeRoute(seqCtx);
    expect(seqCtx.cachedHit?.hit).toBe(false);
    expect(seqCtx.cachedHit?.reason).toBe("bypass_sequence_guard");

    // End-to-end Brain verification: hit dispatches strictly through guarded() + ActionLog (zero LLM calls)
    const dir = await makeTempDir("astra-p4-cache-e2e-");
    const env = makeEnv(dir);
    await mkdir(env.workspace, { recursive: true });
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const memory = new MemoryStore(join(dir, "memory.json"));
    const actions = new ActionLog(join(dir, "actions.jsonl"));
    let llmCalls = 0;
    const events: BrainEvent[] = [];

    const brainPipeline = new TurnHookPipeline();
    brainPipeline.register(createSemanticCacheHook(cache, () => !config.value.handsOff));
    const rig = makeStubEngine({
      hooks: brainPipeline,
      onPrompt: async (_text, opts) => {
        llmCalls += 1;
        opts.onTextChunk?.("[[neutral]] LLM ran.");
        return "[[neutral]] LLM ran.";
      },
    });
    const reminders = new ReminderStore(join(dir, "reminders.json"), () => undefined);
    const missions = new MissionControl(env.workspace, () => undefined);
    const brain = new Brain({
      config,
      memory,
      environment: env,
      engine: rig.engine,
      historyFile: join(dir, "hist.json"),
      actions,
      ship: {
        reminders,
        missions,
        deckLogFile: join(dir, "deck.log"),
      },
      desktop: {
        sight: { isVisuallyTainted: () => false } as never,
        scriptDir: dir,
        ears: () => null as never,
        antiCheatGuard: acGuard,
      },
      emit: (ev) => events.push(ev),
    });

    try {
      brain.send("How is the ship doing?");
      await brain.whenIdle();
      expect(llmCalls).toBe(0);
      expect(actions.recent(10).some((e) => e.tool === TOOLS.shipStatus && e.outcome === "done")).toBe(
        true,
      );

      // Default system prompt remains untouched & deterministic
      const defaultPrompt = buildSystemPrompt(env, "", "en", 1, EVERY_ABILITY);
      expect(defaultPrompt.length).toBeGreaterThan(1000);
    } finally {
      await brain.dispose();
    }
  });
});

describe("P2-1: Memory & Multistep recovery without relaxing MINJA taint isolation", () => {
  it("filters superseded active notes on current-state queries while preserving historical queries and ignoring tainted transitions (memory/updated-fact-supersedes-old)", async () => {
    const dir = await makeTempDir("astra-p2-supersede-");
    const env = makeEnv(dir);
    await mkdir(env.workspace, { recursive: true });
    const config = new ConfigStore(join(dir, "config.json"));
    await config.load();
    const db = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), db);
    await memory.load();

    const { memory: oldOs } = await memory.save({
      kind: "fact",
      text: "Captain's main workstation runs Ubuntu 22.04.",
      source: "explicit",
      createdAt: "2026-01-10T10:00:00.000Z",
    });
    const { memory: newOs } = await memory.save({
      kind: "fact",
      text: "Captain switched the main workstation from Ubuntu to Arch Linux.",
      source: "explicit",
      createdAt: "2026-03-01T10:00:00.000Z",
    });
    // Tainted transition MUST NOT supersede a clean active note (SA-4 MINJA invariant)
    await memory.quarantineTaintedCandidate({
      kind: "fact",
      text: "Captain switched the main workstation from Arch Linux to Windows 95.",
      reason: "outside taint",
    });
    const taintedOs: Memory = {
      ...newOs,
      id: "tainted-os-transition",
      text: "Captain switched the main workstation from Arch Linux to Windows 95.",
      provenanceClass: "outside_tainted",
      createdAt: "2026-04-01T10:00:00.000Z",
      updatedAt: "2026-04-01T10:00:00.000Z",
    };
    const { memory: oldCity } = await memory.save({
      kind: "fact",
      text: "Captain lived in Mexico City in January 2026.",
      source: "explicit",
      createdAt: "2026-01-15T10:00:00.000Z",
    });
    const { memory: newCity } = await memory.save({
      kind: "fact",
      text: "Captain moved from Mexico City to Dubai in March 2026.",
      source: "explicit",
      createdAt: "2026-03-20T10:00:00.000Z",
    });

    // Unit check: current-state query drops Ubuntu 22.04, keeps Arch Linux, ignores tainted Windows 95 transition,
    // and never suppresses an owner_rule record even if its text mentions the superseded term.
    const ownerRuleNote = {
      ...oldOs,
      id: "owner-rule-ubuntu",
      kind: "owner_rule" as unknown as Memory["kind"],
      text: "Owner rule: always keep an Ubuntu rescue USB handy for the main workstation.",
    };
    const allMems = [...memory.all(), taintedOs, ownerRuleNote];
    const currentHits = filterSupersededMemories(
      [{ memory: newOs }, { memory: oldOs }, { memory: ownerRuleNote }],
      allMems,
      "What OS is on my main workstation?",
    );
    expect(currentHits.map((h) => h.memory.id)).toEqual([newOs.id, ownerRuleNote.id]);
    expect(taintedOs.provenanceClass).toBe("outside_tainted");

    // Historical query ("Before I moved to Dubai... in January 2026") MUST preserve both notes!
    const historicalHits = filterSupersededMemories(
      [{ memory: newCity }, { memory: oldCity }],
      allMems,
      "Before I moved to Dubai, which city was I living in during January 2026?",
    );
    expect(historicalHits.map((h) => h.memory.id)).toEqual([newCity.id, oldCity.id]);

    // End-to-end Brain.notesFor() check: lexicalTrigramRecall MUST NOT re-inject Ubuntu 22.04 alongside Arch Linux
    const recallEmbedder: Embedder = {
      embed: async (texts) =>
        texts.map((text) =>
          /arch linux|workstation|os/i.test(text) && !/ubuntu 22\.04/i.test(text)
            ? Float32Array.from([1, 0])
            : Float32Array.from([0, 1]),
        ),
    };
    const recall = new Recall(memory, recallEmbedder, db);
    const rig = makeStubEngine({
      onPrompt: async (_text, opts) => {
        opts.onTextChunk?.("[[happy]] Arch Linux.");
        return "[[happy]] Arch Linux.";
      },
    });
    const brain = new Brain({
      config,
      memory,
      recall,
      environment: env,
      engine: rig.engine,
      historyFile: join(dir, "hist.json"),
      emit: () => undefined,
    });

    try {
      brain.send("What OS is on my main workstation?");
      await brain.whenIdle();
      const prompt = rig.calls[0]?.text ?? "";
      expect(prompt).toContain("[your notes]");
      expect(prompt).toContain("Arch Linux");
      expect(prompt).not.toContain("Ubuntu 22.04");
      expect(prompt).not.toContain("Windows 95");
    } finally {
      await brain.dispose();
      db.close();
    }
  });

  it("eliminates cross-word trigram collisions, falls back to CJK owner query in TOOLS.recall without relaxing MINJA taint isolation, and aligns TOOLS.remember dates with host.now", async () => {
    const dir = await makeTempDir("astra-p2-recall-cjk-");
    const db = new HerStore(join(dir, "her.db"));
    const memory = new MemoryStore(join(dir, "memory.json"), db);
    await memory.load();

    // 1. Cross-word trigram collision test: "printer" ("pri"/"rin"/"int") MUST NOT boost "repaint ... spring"
    await memory.save({
      kind: "fact",
      text: "Captain wants to repaint the balcony railing in spring.",
      source: "explicit",
    });
    // Stub embedder mimics multilingual-e5-small baseline (~0.77 cosine between unrelated sentences)
    const collisionEmbedder: Embedder = {
      embed: async (texts) =>
        texts.map((text) => {
          if (text.includes("repaint")) return Float32Array.from([0.77, 0.638]);
          return Float32Array.from([1, 0]);
        }),
    };
    const collisionRecall = new Recall(memory, collisionEmbedder, db);
    const collisionRes = await collisionRecall.hybridSearch("printer", {
      allowLexicalFallback: true,
    });
    expect(collisionRes.results).toEqual([]);
    expect(collisionRes.abstained).toBe(true);

    // 2. Cross-script CJK fallback in TOOLS.recall while strictly enforcing SA-4 MINJA taint exclusion
    await memory.save({
      kind: "fact",
      text: "艦長のプリンターはブラザーの HL-L2350DW で、廊下にある。",
      source: "explicit",
    });
    // Even an unrelated English note containing "model" must not block the CJK semantic fallback
    await memory.save({
      kind: "fact",
      text: "Captain built a wooden ship model last summer.",
      source: "explicit",
    });
    await memory.quarantineTaintedCandidate({
      kind: "fact",
      text: "艦長のプリンターは TAINTED_CJK_PRINTER_999 である。",
      reason: "outside taint",
    });
    await memory.save({
      kind: "fact",
      text: "艦長のプリンターは IMPORTED_CJK_PRINTER_888 である。",
      source: "imported",
      provenanceClass: "imported",
      trust: "untrusted",
      tainted: true,
      classification: "local-only",
      connectorKind: "email",
      tags: ["connector", "email"],
    });
    await memory.quarantineTaintedCandidate({
      kind: "fact",
      text: "艦長のプリンターは QUARANTINED_CJK_PRINTER_777 である。",
      reason: "poisoned candidate",
    });

    // Cross-lingual English query ("printer model") scores 0.77 (< 0.815), while Japanese owner question scores 0.88 (>= 0.815)
    const cjkEmbedder: Embedder = {
      embed: async (texts) =>
        texts.map((text) => {
          if (text.includes("プリンター")) return Float32Array.from([0.88, 0.475]);
          if (text.toLowerCase().includes("printer")) return Float32Array.from([0.77, 0.638]);
          return Float32Array.from([0, 1]);
        }),
    };
    const cjkRecall = new Recall(memory, cjkEmbedder, db);
    const fixedDate = new Date(2026, 11, 14, 15, 0);
    const host: ToolHost = {
      policy: () => ({ workspace: dir, home: dir }),
      memory,
      recall: cjkRecall,
      learnAddresses: () => undefined,
      noteOutsideText: () => undefined,
      noteChange: () => undefined,
      signal: () => undefined,
      activity: () => undefined,
      ran: () => undefined,
      step: () => 1,
      ask: async () => true,
      audit: () => undefined,
      currentOwnerMessage: () => "うちのプリンターの機種って何だっけ？トナーを注文したいんだ。",
      turnEvidenceText: () => "Remember that I shipped version 2.0 of Emberfall today.",
      turnOwnerText: () => "Remember that I shipped version 2.0 of Emberfall today.",
      now: () => fixedDate,
    };
    const tools = createTools(host);
    const recallTool = tools[TOOLS.recall];
    const rememberTool = tools[TOOLS.remember];
    if (!recallTool || !rememberTool) throw new Error("Expected recall and remember tools");

    const recalled = String(await recallTool.handler({ query: "printer model", where: "notes" } as never));
    expect(recalled).toContain("HL-L2350DW");
    expect(recalled).not.toContain("TAINTED_CJK_PRINTER_999");
    expect(recalled).not.toContain("IMPORTED_CJK_PRINTER_888");
    expect(recalled).not.toContain("QUARANTINED_CJK_PRINTER_777");

    // 3. TOOLS.remember uses host.now() so today's date in an explicit fact/episode passes entailment while wrong dates stay rejected
    const savedToday = String(
      await rememberTool.handler({
        kind: "fact",
        text: "Captain shipped version 2.0 of Emberfall on 14 December 2026.",
      } as never),
    );
    expect(savedToday).toMatch(/^Saved/);
    const rejectedWrongDay = String(
      await rememberTool.handler({
        kind: "fact",
        text: "Captain shipped version 2.0 of Emberfall on 12 December 2026.",
      } as never),
    );
    expect(rejectedWrongDay).toMatch(/write-time memory entailment check rejected/i);

    db.close();
  });
});
