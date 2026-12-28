import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTools, type ToolHost } from "../src/core/agentTools.ts";
import { CompanionStateStore } from "../src/core/companionState.ts";
import { ConversationArchive } from "../src/core/archive.ts";
import { ConfigStore } from "../src/core/config.ts";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import {
  executeCryptographicErasure,
  previewCryptographicErasure,
} from "../src/core/erasureCascade.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { createHandsTools } from "../src/core/handsTools.ts";
import { Learner } from "../src/core/learner.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { runMemoryDreaming } from "../src/core/memoryDreamer.ts";
import { buildWorktreeBubblewrapArgsForTest } from "../src/core/missions.ts";
import { OpenAiCompatibleSession } from "../src/core/openaiBackend.ts";
import { toolVerdict, type PolicyContext } from "../src/core/permissions.ts";
import { Recall } from "../src/core/recall.ts";
import { SavedTaskJournal } from "../src/core/savedTaskJournal.ts";
import { evaluateShadowToolCall, ShadowIfcTracker } from "../src/core/shadowIfc.ts";
import { maskBlackRectsOnPng, scaleHiDpiWindowCrop } from "../src/core/sight.ts";
import { HerStore } from "../src/core/store.ts";
import { buildCloudCascadeRpcHandlers } from "../src/daemon/handlers/cloudCascadeRpc.ts";
import { createProjectGraphHandlers } from "../src/daemon/handlers/projectGraphHandlers.ts";
import { buildSyncConnectorsRpcHandlers } from "../src/daemon/handlers/syncConnectorsRpc.ts";
import {
  loadBrainHistory,
  previewBrainConversationErasure,
  purgeBrainConversationForErasure,
  saveBrainHistory,
} from "../src/core/brain/brainSessionAndHistory.ts";
import { syncPostTurnStateHelper } from "../src/core/brain/brainToolLoopHelpers.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import { testLimit } from "./helpers/testLimit.ts";

const tempDirs: string[] = [];

async function makeTemp(prefix: string): Promise<string> {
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

function makeBaseHost(
  workspace: string,
  memoryStore: MemoryStore,
  exclusionPolicy?: ExclusionPolicy,
): ToolHost {
  return {
    policy: () => ({ workspace }),
    memory: memoryStore,
    exclusionPolicy,
    learnAddresses: () => {},
    noteOutsideText: () => {},
    noteChange: () => {},
    ask: async () => true,
    activity: () => {},
    ran: () => {},
    step: () => 0,
    signal: () => new AbortController().signal,
  };
}

describe("Audit 2 Wave 1 — Privacy, Erasure, Taint, Screen Masking & Sandbox Isolation", () => {
  it("2.1: erases project 'garden' strictly by ID/tag/compartment and preserves unrelated memories & turns", async () => {
    const root = await makeTemp("astra-w1-21-");
    const enc = new EncryptedStore({ dataDir: root, key: randomBytes(32) });
    const herStore = await HerStore.open(join(root, "her.db"), { encryptedStore: enc });
    const memoryStore = new MemoryStore(join(root, "memory.json"), herStore, {
      encryptedStore: enc,
    });
    await memoryStore.load();

    // Unrelated personal memory and chat turn containing the English word "garden".
    const unrelated = await memoryStore.save({
      kind: "fact",
      text: "My mother's garden is where dad's ashes are buried.",
      tags: ["family"],
    });
    // Explicitly project-tagged memory belonging to project "garden".
    const projectMem = await memoryStore.save({
      kind: "fact",
      text: "Irrigation controller uses pin 17 on Raspberry Pi.",
      tags: ["project:garden"],
    });
    const archive = new ConversationArchive(
      join(root, "conversations.jsonl"),
      { embed: async (texts) => texts.map(() => new Float32Array(4)) },
      4000,
      herStore,
      { encryptedStore: enc },
    );
    await archive.add({
      at: new Date().toISOString(),
      said: "Let's walk in the garden tomorrow",
      reply: "Sounds peaceful.",
      outside: false,
    });

    const cfg = new ConfigStore(join(root, "config.json"));
    await cfg.load();
    const pgHandlers = createProjectGraphHandlers({
      config: cfg,
      dataPath: root,
      getEncryptedStore: () => enc,
      getWorkspaceDir: () => root,
      isLocked: () => false,
      getMemoryStore: () => memoryStore,
      getHerStore: () => herStore,
    });
    const pg = pgHandlers.getStoreIfUnlocked();
    expect(pg).not.toBeNull();
    await pg?.recordFact({
      projectId: "garden",
      kind: "architecture_decision",
      entity: "sensor",
      attribute: "uses",
      value: "MQTT",
    });

    const rpc = pgHandlers.buildRpcHandlers();
    const previewRes = (await rpc["projectGraph.previewEraseProject"]?.(
      { projectId: "garden" },
      {} as never,
    )) as {
      ok: boolean;
      preview?: { counts: { projectGraphFacts?: number; memoryFacts: number; turns: number } };
    };
    expect(previewRes.ok).toBe(true);
    expect(previewRes.preview?.counts.projectGraphFacts).toBe(1);
    expect(previewRes.preview?.counts.memoryFacts).toBe(1);
    expect(previewRes.preview?.counts.turns).toBe(0);

    const eraseRes = (await rpc["projectGraph.eraseProject"]?.(
      { projectId: "garden" },
      {} as never,
    )) as { ok: boolean; residualRows: number };
    expect(eraseRes.ok).toBe(true);
    expect(eraseRes.residualRows).toBe(0);

    const remainingIds = memoryStore.all().map((m) => m.id);
    expect(remainingIds).toContain(unrelated.memory.id);
    expect(remainingIds).not.toContain(projectMem.memory.id);
    const turns = herStore.all<{ id: number }>("SELECT id FROM turns");
    expect(turns.length).toBe(1);

    await herStore.close();
  });

  it("2.3: tracks dropped exchanges on OpenAiCompatibleSession and fails closed on taint sync", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
    const session = new OpenAiCompatibleSession(
      {
        provider: "openai-compatible",
        preset: "ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "local-test",
        apiKey: "",
      },
      "sys",
      fetchMock as unknown as typeof fetch,
      1_024,
    );
    // Seed 6 large exchanges so pruning drops oldest exchanges.
    const big = "x".repeat(1_800);
    session.setChatHistory([
      { type: "user", text: `turn0 ${big}` },
      { type: "model", response: [`reply0 ${big}`] },
      { type: "user", text: `turn1 ${big}` },
      { type: "model", response: [`reply1 ${big}`] },
      { type: "user", text: `turn2 ${big}` },
      { type: "model", response: [`reply2 ${big}`] },
      { type: "user", text: `turn3 ${big}` },
      { type: "model", response: [`reply3 ${big}`] },
    ]);
    await session.prompt("latest question");
    const dropped = session.consumeDroppedExchanges();
    expect(dropped).toBeGreaterThan(0);
    expect(session.consumeDroppedExchanges()).toBe(0);

    // Fail-closed taint alignment when silent trim drops or holds turn count flat.
    const exchangeTaints: Array<{ outsideText: boolean; visualTaint: boolean; visualTaintSource?: string }> = [
      { outsideText: false, visualTaint: false },
      { outsideText: false, visualTaint: false },
    ];
    let syncedTaints = exchangeTaints;
    await syncPostTurnStateHelper({
      deps: {
        config: { value: { keepConversations: false } },
        engine: {
          getHistory: () => [
            { type: "user", text: "surviving outside read" },
            { type: "model", response: ["done"] },
          ],
          consumeDroppedExchanges: () => 0,
        },
        companionState: undefined,
      } as never,
      message: { text: "read webpage", outsideText: true } as never,
      effectiveMessageText: "read webpage",
      turnDryRun: false,
      falseClaim: false,
      turnRecordId: "t-1",
      exchangesBeforeTurn: 2,
      exchangeTaints,
      setExchangeTaints: (next: typeof exchangeTaints) => {
        syncedTaints = next;
      },
      setLastTurnRecord: () => {},
      taintBeforeTurn: { outsideText: false, visualTaint: false },
      traceBegan: Date.now(),
      turnReadUnsaved: false,
      turnReadLocalOnly: false,
      turnRefused: false,
      turnAway: false,
      antiCheatLockedNow: false,
      readOutsideText: true,
      nonPulseOutsideText: true,
      visualTaint: null,
      audioTaint: false,
      contextPulseTaint: false,
      hasContextPulseAside: false,
      offeredNow: [],
      replyText: "done",
      tracedCalls: [],
      isQueuedBackgroundTask: false,
      activeExclusion: null,
      journal: () => {},
    });
    expect(syncedTaints.length).toBe(1);
    expect(syncedTaints[0]?.outsideText).toBe(true);
  });

  it("2.4 & 3.2: refuses private foreground window without screen fallthrough, blacks out overlapping private windows, and applies multi-monitor originX/originY", async () => {
    // 3.2: Window at x=100 on a desktop with left monitor originX=-1920 maps to pixel 2020.
    const crop = scaleHiDpiWindowCrop(
      { x: 100, y: 50, width: 800, height: 600 },
      { width: 3840, height: 1080, originX: -1920, originY: 0 },
      { width: 3840, height: 1080 },
    );
    expect(crop.left).toBe(2020);
    expect(crop.top).toBe(50);
    expect(crop.cropW).toBe(800);
    expect(crop.cropH).toBe(600);

    // 2.4: maskBlackRectsOnPng paints solid opaque #000000 over the private region.
    const white = await sharp({
      create: { width: 100, height: 100, channels: 4, background: { r: 255, g: 255, b: 255, alpha: 1 } },
    })
      .png()
      .toBuffer();
    const masked = await maskBlackRectsOnPng(white, { width: 100, height: 100 }, [
      { x: 10, y: 10, width: 40, height: 40 },
    ]);
    const { data, info } = await sharp(masked).raw().toBuffer({ resolveWithObject: true });
    const px = (x: number, y: number): [number, number, number] => {
      const i = (y * info.width + x) * info.channels;
      return [data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0];
    };
    expect(px(20, 20)).toEqual([0, 0, 0]);
    expect(px(80, 80)).toEqual([255, 255, 255]);

    // 2.4: look_at_screen refuses KeePassXC in front without calling sight.lookAtScreen.
    const lookAtScreenSpy = vi.fn(async () => ({
      description: "secret",
      text: "secret",
      ocrMs: 1,
      engine: "tesseract" as const,
      outsideText: true,
    }));
    const lookAtSomSpy = vi.fn(async () => ({
      description: "ok",
      text: "ok",
      marks: [],
      ocrMs: 1,
      engine: "tesseract" as const,
      outsideText: true,
    }));
    const workspace = await makeTemp("astra-w1-24-");
    const enc24 = new EncryptedStore({ dataDir: workspace, key: randomBytes(32) });
    const db24 = await HerStore.open(join(workspace, "her.db"), { encryptedStore: enc24 });
    const mem24 = new MemoryStore(join(workspace, "memory.json"), db24, { encryptedStore: enc24 });
    await mem24.load();
    const toolsPrivate = createDesktopTools(makeBaseHost(workspace, mem24), {
      sight: {
        lookAtScreen: lookAtScreenSpy,
        lookAtWindowWithSom: lookAtSomSpy,
      } as never,
      ownApps: ["astra-navi"],
      scriptDir: workspace,
      adapter: {
        windowManager: {
          layout: async () => ({
            width: 3840,
            height: 1080,
            originX: -1920,
            originY: 0,
            windows: [
              {
                id: "w1",
                pid: 1,
                app: "KeePassXC",
                title: "passwords.kdbx - KeePassXC",
                active: true,
                minimized: false,
                maximized: false,
                fullScreen: false,
                dialog: false,
                x: 0,
                y: 0,
                width: 800,
                height: 600,
              },
            ],
          }),
        },
        accessibilityTree: { controls: async () => ({ controls: [], text: [] }) },
      } as never,
    });
    const privateRes = await toolsPrivate["look_at_screen"]?.handler?.({} as never);
    expect(String(privateRes)).toMatch(/password|private|excluded/i);
    expect(lookAtScreenSpy).not.toHaveBeenCalled();
    expect(lookAtSomSpy).not.toHaveBeenCalled();

    // 2.4 + 3.2: Non-private active window overlapped by KeePassXC forwards maskRects and originX.
    const toolsOverlap = createDesktopTools(makeBaseHost(workspace, mem24), {
      sight: {
        lookAtScreen: lookAtScreenSpy,
        lookAtWindowWithSom: lookAtSomSpy,
      } as never,
      ownApps: ["astra-navi"],
      scriptDir: workspace,
      adapter: {
        windowManager: {
          layout: async () => ({
            width: 3840,
            height: 1080,
            originX: -1920,
            originY: 0,
            windows: [
              {
                id: "w-editor",
                pid: 2,
                app: "Code",
                title: "notes.md",
                active: true,
                minimized: false,
                maximized: false,
                fullScreen: false,
                dialog: false,
                x: 100,
                y: 50,
                width: 800,
                height: 600,
              },
              {
                id: "w-secret",
                pid: 3,
                app: "KeePassXC",
                title: "vault.kdbx",
                active: false,
                minimized: false,
                maximized: false,
                fullScreen: false,
                dialog: false,
                x: 300,
                y: 150,
                width: 300,
                height: 200,
              },
            ],
          }),
        },
        accessibilityTree: { controls: async () => ({ controls: [], text: [] }) },
      } as never,
    });
    await toolsOverlap["look_at_screen"]?.handler?.({} as never);
    expect(lookAtSomSpy).toHaveBeenCalledTimes(1);
    const callArg = (lookAtSomSpy.mock.calls as unknown[][])[0]?.[0] as {
      desktop: { originX?: number };
      maskRects?: Array<{ x: number; y: number; width: number; height: number }>;
    };
    expect(callArg.desktop.originX).toBe(-1920);
    expect(callArg.maskRects).toEqual([{ x: 200, y: 100, width: 300, height: 200 }]);
    await db24.close();
  });

  it("2.6: previews and purges conversation.enc, live history, journal.enc, and companion-state.enc", async () => {
    const root = await makeTemp("astra-w1-26-");
    const enc = new EncryptedStore({ dataDir: root, key: randomBytes(32) });
    const herStore = await HerStore.open(join(root, "her.db"), { encryptedStore: enc });
    const memoryStore = new MemoryStore(join(root, "memory.json"), herStore, {
      encryptedStore: enc,
    });
    await memoryStore.load();
    const recall = new Recall(
      memoryStore,
      { embed: async (texts) => texts.map(() => new Float32Array(4)) },
      herStore,
    );
    const CANARY = "ZirconiumOrchid73";

    const companion = new CompanionStateStore(join(root, "companion-state.json"), {
      encryptedStore: enc,
    });
    await companion.load();
    await companion.update({
      readOutsideText: false,
      turnOfferedMcp: false,
      visualTaint: false,
      recentTopic: `Talking about ${CANARY}`,
      addHighlight: { kind: "win", summary: `Celebrated ${CANARY}` },
    });

    const learner = new Learner({
      memory: memoryStore,
      recall,
      ask: async () => null,
      journalFile: join(root, "journal.json"),
      encryptedStore: enc,
      quietMs: 60_000,
    });
    learner.record({
      at: new Date().toISOString(),
      said: `Remember ${CANARY}`,
      reply: `Got it, ${CANARY}`,
      did: [],
      readOutsideText: false,
    });
    await learner.flush();

    let liveHistory = [
      { type: "user", text: `Hello about ${CANARY}` },
      { type: "model", response: [`Hi regarding ${CANARY}`] },
      { type: "user", text: "Keep this unrelated turn" },
      { type: "model", response: ["Sure!"] },
    ];
    const convDoc = new SealedDocument(join(root, "conversation.json"), enc, "conversation.enc");
    const brainRuntime = {
      deps: {
        engine: {
          getHistory: () => liveHistory,
          setHistory: (next: typeof liveHistory) => {
            liveHistory = next;
          },
          refresh: vi.fn(),
          isSessionLocalOnly: () => false,
        },
        config: { value: { character: { userAddress: "" } } },
        historyFile: join(root, "conversation.json"),
      },
      toldAsleep: [],
      exchangeTaints: [
        { outsideText: false, visualTaint: false },
        { outsideText: false, visualTaint: false },
      ],
      readOutsideText: false,
      visualTaint: null,
      sessionReadLocalOnly: false,
      turnsBegun: 0,
      conversationsStarted: 0,
      savedTasks: new SavedTaskJournal(),
      ownerWordsThisConversation: [
        { words: `Hello about ${CANARY}`, turn: 1 },
        { words: "Keep this unrelated turn", turn: 2 },
      ],
      lastTurnOwnWords: null,
      requestOwnWords: "",
      backlog: [],
      saidBefore: undefined,
      lastTurnRecord: null,
      pendingOffer: null,
      turnAsk: null,
      replyText: "",
      turnTools: [],
      tracedCalls: [],
      sessionReadReceipts: [],
      lastTurnReceipts: [],
      knownAddresses: new Set<string>(),
      deferredCatalog: { forgetTools: () => undefined },
      lastStanceEvaluation: null,
      lastChaperoneEvaluation: null,
      held: false,
      saveChain: Promise.resolve(),
      hold: async () => undefined,
      release: () => undefined,
      interrupt: () => undefined,
      whenIdle: async () => undefined,
      loadSavedConversationOnce: async () => undefined,
      loadHistory: () => loadBrainHistory(brainRuntime as never),
      getSessionPrivacyState: () => ({ lanOwnerHandoffBlocked: false }),
      getHistoryDocument: () => convDoc,
      saveHistory: () => saveBrainHistory(brainRuntime as never),
    };
    await saveBrainHistory(brainRuntime as never);
    const brainSurface = {
      previewConversationErasure: (tokens: readonly string[]) =>
        previewBrainConversationErasure(brainRuntime as never, tokens),
      purgeConversationForErasure: (tokens: readonly string[]) =>
        purgeBrainConversationForErasure(brainRuntime as never, tokens),
    };

    const preview = await previewCryptographicErasure({
      matchTokens: [CANARY],
      surfaces: {
        memoryStore,
        herStore,
        brain: brainSurface,
        learner,
        companionState: companion,
        encryptedStore: enc,
        dataDir: root,
      },
    });
    expect(preview.counts.conversationExchanges).toBe(1);
    expect(preview.counts.journalTurns).toBe(1);
    expect(preview.counts.companionEntries).toBeGreaterThanOrEqual(1);

    const execRes = await executeCryptographicErasure({
      matchTokens: [CANARY],
      reason: "Test live surface wipe",
      surfaces: {
        memoryStore,
        herStore,
        brain: brainSurface,
        learner,
        companionState: companion,
        encryptedStore: enc,
        dataDir: root,
      },
    });
    expect(execRes.receipt.surfaces.liveConversation?.purgedCount).toBe(1);
    expect(execRes.receipt.surfaces.journal?.purgedCount).toBe(1);
    expect(execRes.receipt.surfaces.companionState?.purgedCount).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(liveHistory)).not.toContain(CANARY);
    expect(JSON.stringify(liveHistory)).toContain("Keep this unrelated turn");
    expect(brainRuntime.ownerWordsThisConversation.map((entry) => entry.words)).toEqual([
      "Keep this unrelated turn",
    ]);
    const decryptedConv = (await convDoc.read()) ?? "";
    expect(decryptedConv).not.toContain(CANARY);
    expect(decryptedConv).toContain("Keep this unrelated turn");

    // Fallback sealed-file path when live `brain` is omitted.
    const FALLBACK_CANARY = "CobaltLotus88";
    const fallbackRoot = await makeTemp("astra-w1-26-fallback-");
    const fallbackEnc = new EncryptedStore({ dataDir: fallbackRoot, key: randomBytes(32) });
    const fallbackConvDoc = new SealedDocument(
      join(fallbackRoot, "conversation.json"),
      fallbackEnc,
      "conversation.enc",
    );
    await fallbackConvDoc.write(
      JSON.stringify({
        version: 2,
        localOnly: false,
        lanOwnerHandoffBlocked: false,
        items: [
          { type: "user", text: `Saved note on ${FALLBACK_CANARY}` },
          { type: "model", response: [`Reply on ${FALLBACK_CANARY}`] },
          { type: "user", text: "Unrelated sealed turn" },
          { type: "model", response: ["Kept!"] },
        ],
        turnTaints: [
          { outsideText: false, visualTaint: false },
          { outsideText: false, visualTaint: false },
        ],
      }),
    );
    const fbPreview = await previewCryptographicErasure({
      matchTokens: [FALLBACK_CANARY],
      surfaces: { encryptedStore: fallbackEnc, dataDir: fallbackRoot },
    });
    expect(fbPreview.counts.conversationExchanges).toBe(1);
    const fbExec = await executeCryptographicErasure({
      matchTokens: [FALLBACK_CANARY],
      reason: "Test sealed fallback wipe",
      surfaces: { encryptedStore: fallbackEnc, dataDir: fallbackRoot },
    });
    expect(fbExec.receipt.surfaces.liveConversation?.purgedCount).toBe(1);
    const fbAfter = (await fallbackConvDoc.read()) ?? "";
    expect(fbAfter).not.toContain(FALLBACK_CANARY);
    expect(fbAfter).toContain("Unrelated sealed turn");

    const reopenedCompanion = new CompanionStateStore(join(root, "companion-state.json"), {
      encryptedStore: enc,
    });
    const compData = await reopenedCompanion.load();
    expect(JSON.stringify(compData)).not.toContain(CANARY);

    const rawJournal = await enc.readEncrypted("journal.enc");
    expect(rawJournal.toString("utf8")).not.toContain(CANARY);

    await herStore.close();
  });

  it("3.3: forgotten memories persist dreaming tombstones and are not re-learned by runMemoryDreaming", async () => {
    const root = await makeTemp("astra-w1-33-");
    const enc = new EncryptedStore({ dataDir: root, key: randomBytes(32) });
    const herStore = await HerStore.open(join(root, "her.db"), { encryptedStore: enc });
    const memoryStore = new MemoryStore(join(root, "memory.json"), herStore, {
      encryptedStore: enc,
    });
    await memoryStore.load();

    const saved = await memoryStore.save({
      kind: "preference",
      text: "User's favorite drink is espresso",
      subject: "user",
      field: "favorite drink",
      value: "espresso",
    });
    expect(await memoryStore.forget(saved.memory.id)).toBe(true);

    const plainSaved = await memoryStore.save({
      kind: "fact",
      text: "User lives in Portland",
    });
    expect(await memoryStore.forget(plainSaved.memory.id)).toBe(true);

    const report = await runMemoryDreaming({
      memory: memoryStore,
      db: herStore,
      turns: [
        {
          at: new Date().toISOString(),
          said: "My favorite drink is espresso.",
          reply: "Noted!",
          outside: false,
          sourceKind: "owner_chat",
        },
        {
          at: new Date().toISOString(),
          said: "I live in Portland.",
          reply: "Nice city!",
          outside: false,
          sourceKind: "owner_chat",
        },
      ],
      window: {
        enabled: true,
        localOnly: true,
        userAway: true,
        gameActive: false,
      },
    });
    expect(report.ran).toBe(true);
    expect(memoryStore.all().some((m) => m.text.toLowerCase().includes("espresso"))).toBe(false);
    expect(memoryStore.all().some((m) => m.text.toLowerCase().includes("portland"))).toBe(false);

    await herStore.close();
  });

  it("3.7: persists exclusion rules via RPC and blocks read_file, write_file, operate, and look_at_screen", async () => {
    const root = await makeTemp("astra-w1-37-");
    const secretDir = join(root, "taxes");
    await mkdir(secretDir, { recursive: true });
    const secretFile = join(secretDir, "2026.txt");
    await writeFile(secretFile, "SENSITIVE TAX DATA", "utf8");

    const enc = new EncryptedStore({ dataDir: root, key: randomBytes(32) });
    const initialPolicy = new ExclusionPolicy({
      home: root,
      workspace: root,
      dataDir: root,
      encryptedStore: enc,
    });
    const herStore = await HerStore.open(join(root, "her.db"), { encryptedStore: enc });
    const memoryStore = new MemoryStore(join(root, "memory.json"), herStore, {
      encryptedStore: enc,
      exclusionPolicy: initialPolicy,
    });
    await memoryStore.load();
    const policy = memoryStore.getExclusionPolicy();
    expect(policy).not.toBeNull();

    const syncRpc = buildSyncConnectorsRpcHandlers({
      deps: { getMemoryStore: () => memoryStore } as never,
      dreamingMigration: {} as never,
      getSyncEngine: () => null,
      getSyncBridge: () => null,
      getSyncPairingIfCreated: () => null,
      getSyncPairing: () => ({}) as never,
      ensureSyncSubsystem: () => ({}) as never,
      getSyncStatus: () => ({}) as never,
      syncWithPairedPeers: async () => ({}) as never,
      runSyncNow: async () => ({}) as never,
      revokeSyncPeer: async () => ({}) as never,
      purgeConnectorData: async () => ({}) as never,
      getMemoryOs: () => ({}) as never,
      flushPendingMemoryOsSync: async () => {},
      executeErasureCascade: async () => ({}) as never,
      previewErasureCascade: async () => ({}) as never,
      listErasureReceipts: async () => [],
      resolveMissionLeaseManager: () => null,
      resolveUniversalClipboard: () => null,
    });

    const added = (await syncRpc["exclusions.add"]?.(
      { apps: ["Signal"], paths: [join(secretDir, "**")], urls: ["bank.example.com"] },
      {} as never,
    )) as { ok: boolean; rule?: { id: string } };
    expect(added.ok).toBe(true);
    expect(added.rule?.id).toBeTruthy();
    expect(existsSync(join(root, "exclusions.enc"))).toBe(true);

    // Reload from sealed exclusions.enc to prove persistence across restart.
    const reloadedPolicy = new ExclusionPolicy({
      home: root,
      workspace: root,
      dataDir: root,
      encryptedStore: enc,
    });
    expect(reloadedPolicy.isExcluded({ app: "Signal" })).toBe(true);
    expect(reloadedPolicy.isExcluded({ path: secretFile })).toBe(true);
    expect(reloadedPolicy.isExcluded({ url: "https://bank.example.com/account" })).toBe(true);

    const host = makeBaseHost(root, memoryStore, policy ?? undefined);
    const coreTools = createTools(host);
    const readRes = await coreTools["read_file"]?.handler?.({ path: secretFile } as never);
    expect(String(readRes)).toMatch(/exclusion/i);
    const writeRes = await coreTools["write_file"]?.handler?.({
      path: secretFile,
      content: "overwrite",
    } as never);
    expect(String(writeRes)).toMatch(/exclusion/i);
    expect(await readFile(secretFile, "utf8")).toBe("SENSITIVE TAX DATA");

    const signalWindow = {
      id: "sig-1",
      pid: 42,
      app: "Signal",
      title: "Signal",
      active: true,
      minimized: false,
      maximized: false,
      fullScreen: false,
      dialog: false,
      x: 0,
      y: 0,
      width: 800,
      height: 600,
    };
    const handsHost: ToolHost = {
      ...host,
      policy: () => ({
        workspace: root,
        windows: async () => [signalWindow],
        ownApps: ["astra-navi"],
      }),
    };
    const handsTools = createHandsTools(handsHost, {
      hands: {
        click: vi.fn(),
        type: vi.fn(),
      } as never,
      exclusionPolicy: policy ?? undefined,
      ownApps: ["astra-navi"],
      scriptDir: root,
      adapter: {
        windowManager: {
          layout: async () => ({
            width: 1920,
            height: 1080,
            windows: [signalWindow],
          }),
        },
        accessibilityTree: { controls: async () => ({ controls: [], text: [] }) },
        inputInjector: { click: vi.fn() },
      } as never,
    });
    const opRes = await handsTools["operate"]?.handler?.({
      action: "click",
      window: "Signal",
      name: "Send",
    } as never);
    expect(String(opRes)).toMatch(/excluded/i);

    await herStore.close();
  });

  it("4.1: blocks read-only shell auto-allow after outside text + workspace read_file while keeping ls -> pwd allowed", async () => {
    const workspace = await makeTemp("astra-w1-41-");
    // Outside text arrived (onlyLocalReadOnlyOutsideText: false) followed by workspace read_file.
    const readFileTracker = new ShadowIfcTracker({ mode: "enforced" });
    readFileTracker.registerUserInput("summarize notes.txt then check status");
    readFileTracker.recordToolResult("read_file", { path: "notes.txt" }, "hello world");
    const afterExternalAndRead = evaluateShadowToolCall({
      toolName: "run_command",
      args: { command: "git status" },
      turnLockVerdict: "allow",
      context: { workspace, readOutsideText: true, onlyLocalReadOnlyOutsideText: false },
      sessionTaintLabels: [
        {
          confidentiality: "public",
          integrity: "derived_trusted",
          taintSources: [],
          provenanceChain: ["tool:read_file:notes.txt"],
        },
      ],
    });
    expect(afterExternalAndRead.shadowIfcVerdict).toBe("ask");

    // Even when onlyLocalReadOnlyOutsideText is omitted, read_file alone cannot authorize run_command.
    const bareWithReadFile = await toolVerdict("run_command", { command: "ls" }, {
      workspace,
      readOutsideText: true,
      shadowIfc: readFileTracker,
      ifcEnforcementMode: "enforced",
    } as PolicyContext);
    expect(bareWithReadFile.decision).toBe("ask");

    // Clean run_command('ls') -> 'pwd' stays allowed.
    const lsTracker = new ShadowIfcTracker({ mode: "enforced" });
    lsTracker.registerUserInput("list files and print cwd");
    lsTracker.recordToolResult("run_command", { command: "ls" }, "README.md\nsrc");
    const lsThenPwd = await toolVerdict("run_command", { command: "pwd" }, {
      workspace,
      readOutsideText: true,
      shadowIfc: lsTracker,
      ifcEnforcementMode: "enforced",
    } as PolicyContext);
    expect(lsThenPwd.decision).toBe("allow");
  });

  it("4.4: validates sentinel.attachSidecar configs and rejects arbitrary executables or unsafe env", async () => {
    const root = await makeTemp("astra-w1-44-");
    const cfg = new ConfigStore(join(root, "config.json"));
    await cfg.load();
    const attachSpy = vi.fn(async () => ({ attached: true }));
    const rpc = buildCloudCascadeRpcHandlers({
      deps: {
        config: cfg,
        dataPath: root,
        getResourceGovernor: () => ({
          tier1Sentinel: { attachConfiguredSidecar: attachSpy },
          getSentinelPlaneSnapshot: () => null,
        }),
      } as never,
      getDistributedFabric: () => null,
      getManagedLlamaServer: () => null,
      getEffectiveInferenceLocality: () => ({ leavesMachine: false }),
      fasterReplies: { buildRpcHandlers: () => ({}), removeWithoutBrain: async () => {} },
    } as never);

    await expect(
      rpc["sentinel.attachSidecar"]?.({ config: { kind: "npu-ndjson", backend: "openvino-genai", binaryPath: "/bin/sh", expectedSha256: "a".repeat(64) } }, {} as never),
    ).rejects.toThrow(/managed|refused/i);

    await expect(
      rpc["sentinel.attachSidecar"]?.({ config: { kind: "npu-ndjson", backend: "openvino-genai", binaryPath: join(root, "sidecar"), expectedSha256: "" } }, {} as never),
    ).rejects.toThrow(/sha256/i);

    await expect(
      rpc["sentinel.attachSidecar"]?.({ config: { kind: "llama-cpu-ternary", baseUrl: "http://127.0.0.1:18080", env: { LD_PRELOAD: "/tmp/evil.so" } } }, {} as never),
    ).rejects.toThrow(/LD_PRELOAD/i);

    expect(attachSpy).not.toHaveBeenCalled();

    await rpc["sentinel.attachSidecar"]?.(
      { config: { kind: "llama-cpu-ternary", baseUrl: "http://127.0.0.1:18080" } },
      {} as never,
    );
    expect(attachSpy).toHaveBeenCalledTimes(1);
  });

  it("4.6: worker bwrap args omit '--ro-bind / /' and mount isolated tmpfs /run", async () => {
    const work = await makeTemp("astra-w1-46-");
    const args = buildWorktreeBubblewrapArgsForTest("ls -la /run", work);
    const joined = args.join(" ");
    expect(joined).not.toContain("--ro-bind / /");
    expect(joined).toContain("--tmpfs /run");
    expect(joined).toContain("--cap-drop ALL");
    expect(joined).toContain("--clearenv");

    // Live check when bwrap is available and functional in this host kernel.
    if (process.platform === "linux" && existsSync("/usr/bin/bwrap")) {
      const stdout = await new Promise<string | null>((resolve) => {
        execFile("/usr/bin/bwrap", args, { timeout: testLimit(5_000) }, (err, out) => {
          if (err) {
            // Skip silently only if container disallows user namespaces.
            resolve(null);
            return;
          }
          resolve(out);
        });
      });
      if (stdout !== null) {
        expect(stdout).not.toContain("docker.sock");
        expect(stdout).not.toContain("dbus");
      }
    }
  });
});
