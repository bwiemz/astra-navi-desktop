import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it } from "vitest";
import { CostAuditLog } from "../src/core/costAudit.ts";
import { buildContextBucket } from "../src/core/episodic.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import { EmailConnector } from "../src/core/memoryConnectors/index.ts";
import { planMission } from "../src/core/missionPlan.ts";
import { HerStore } from "../src/core/store.ts";
import type { RoutineWatch } from "../src/core/routines.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import {
  createElectronSafeStorageKeyring,
  probeElectronSafeStorage,
  type ElectronSafeStorageLike,
} from "../src/main/safeStorageKeyring.ts";

/**
 * The end-to-end canary for "nothing she keeps is readable on disk": a real `AstraDaemon`
 * on a temporary data folder, real turns through her Brain (with a stand-in model), her
 * Learner's journal, the opt-in trace files, provider keys in the settings, remember and
 * forget through her tools, and the her.db tables the review named. Afterwards every
 * byte under the data folder (SQLite side files included) is searched for each canary.
 */

const tempDirs: string[] = [];
const closers: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  while (closers.length > 0) {
    const fn = closers.pop();
    if (fn) await Promise.resolve(fn()).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockSafeStorage(): ElectronSafeStorageLike {
  const prefix = Buffer.from("CANARY-SAFE:", "utf8");
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (plainText: string) =>
      Buffer.concat([prefix, Buffer.from(Buffer.from(plainText, "utf8").toString("hex"), "utf8")]),
    decryptString: (encrypted: Buffer) => {
      if (!encrypted.subarray(0, prefix.length).equals(prefix))
        throw new Error("Decryption failed");
      return Buffer.from(encrypted.subarray(prefix.length).toString("utf8"), "hex").toString(
        "utf8",
      );
    },
  };
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort();
}

interface Needle {
  label: string;
  bytes: Buffer;
}

function textNeedles(values: readonly string[]): Needle[] {
  const out: Needle[] = [];
  for (const value of values) {
    out.push({ label: value, bytes: Buffer.from(value, "utf8") });
    out.push({ label: `${value} (utf16le)`, bytes: Buffer.from(value, "utf16le") });
    // JSON escaping of a non-ASCII canary would hide it from a plain UTF-8 search.
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value)
      out.push({ label: `${value} (json)`, bytes: Buffer.from(escaped, "utf8") });
  }
  return out;
}

/** Every canary found anywhere under `dir`, as "file: canary". */
function findCanaries(dir: string, needles: readonly Needle[]): string[] {
  const hits: string[] = [];
  for (const file of listFiles(dir)) {
    const buf = readFileSync(file);
    const rel = file.slice(dir.length + 1);
    for (const needle of needles) {
      if (buf.includes(needle.bytes)) hits.push(`${rel}: ${needle.label}`);
    }
  }
  return hits;
}

function hex(algorithm: "sha1" | "sha256", text: string): string {
  return createHash(algorithm).update(text).digest("hex");
}

/** A vector whose bytes are distinctive enough to be searched for in the files. */
const CANARY_VECTOR = Float32Array.from([
  1234.5678, -8765.4321, 4242.4242, -1717.1717, 31337.31337, -2718.2818, 1414.2135, -3141.5927,
]);

interface Prompted {
  text: string;
  functions: Record<string, { handler(input: unknown): Promise<unknown> }>;
}

const SAID = "CanaryUserSaidKestrel4412";
const REPLY = "CanaryReplyMarmot5523";
const REMEMBERED = "Locker code is CanaryRememberHeron6634";
const FORGOTTEN = "CanaryForgetOtter7745 is a passing note";
const TOOL_CANARY = "mcp_CanaryToolNameYak8890";
const EPISODE_APP = "CanaryEpisodeAppWren";
// What a fact-changing episode names, as `subject.field` ("user.employer").
const EPISODE_ACTION_KEY = "user.CanaryActionKeyFinch";
const ORDER_TITLE = "CanaryOrderTitleLynx";
const ORDER_VALUE = "CanaryOrderValueMoose";
const ORDER_BASELINE = "CanaryOrderBaselineBison";
const ORDER_COMMAND = "cat /tmp/CanaryOrderCommandVole";
const GAME = "CanaryGameNameIbex";
// A file she reads: its name goes into the cost audit's summary, its text into a digest.
const SEEN_FILE = "CanarySeenFileStoat.txt";
const SEEN_TEXT = "The CanarySeenContentNewt is in this file.";
const AUDIT_TARGET = "CanaryAuditPeerGnu";
// Her lists: a reminder, an entry on her agenda, a mission, a habit she noticed, an outbox job.
const REMINDER = "CanaryReminderDentistOkapi";
const AGENDA_ENTRY = "CanaryAgendaBiopsyTapir";
const MISSION = "CanaryMissionTitleQuokka";
const ROUTINE = "CanaryRoutinePayslipNarwhal";
const OUTBOX_URL = "https://example.invalid/CanaryOutboxClinicDingo";
// An email an opted-in connector brought in.
const CONNECTOR_SUBJECT = "CanaryConnectorSubjectMink";
const CONNECTOR_BODY = "CanaryConnectorBodyLemur";
const SECRETS = {
  openai: "sk-CanaryOpenAiKey8856",
  anthropic: "sk-ant-CanaryAnthropicKey9967",
  gemini: "CanaryGeminiKey1078",
  inference: "CanaryInferenceKey2189",
  brave: "CanaryBraveKey3290",
  localApi: "CanaryLocalApiBearer4301",
  mcpServer: "CanaryMcpServerBearer4412",
  a2a: "CanaryA2aBearer4523",
  a2aKeyPem: "-----BEGIN PRIVATE KEY-----CanaryA2aKeyPem4634",
  wyoming: "CanaryWyomingToken4745",
  mcpHeader: "Bearer CanaryMcpHeaderToken5412",
  mcpEnv: "CanaryMcpEnvToken6523",
} as const;

describe("plaintext canary through a running AstraDaemon (CLM-11)", () => {
  it("keeps conversation, journal, traces, provider keys, her.db columns, hashes and vectors unreadable on disk", async () => {
    const root = await makeTempDir("astra-canary-daemon-");
    const dataDir = join(root, "data");
    const safeStorage = makeMockSafeStorage();
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: join(root, "workspace"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring: createElectronSafeStorageKeyring(safeStorage, join(root, "keystore"), {
        platform: "linux",
      }),
      secretBackend: probeElectronSafeStorage(safeStorage, "linux"),
    });
    closers.push(() => daemon.stop());
    await daemon.start();

    const brain = daemon.getBrain();
    const engine = daemon.getEngine();
    const recall = daemon.getRecall();
    const memory = daemon.getMemoryStore();
    const episodic = daemon.getEpisodicGraph();
    const actions = daemon.getActionLog();
    const orders = daemon.getStandingOrders();
    const games = daemon.getGameWatch();
    const config = daemon.getConfigStore();
    if (!brain || !engine || !recall || !memory || !episodic || !actions || !orders || !games) {
      throw new Error("The daemon did not start every service this test needs.");
    }

    // A stand-in for the embedding model, so nothing is downloaded and the vectors are known.
    (recall.embedder as { embed: (texts: readonly string[]) => Promise<Float32Array[]> }).embed = (
      texts,
    ) => Promise.resolve(texts.map(() => Float32Array.from(CANARY_VECTOR)));

    // A stand-in for the language model: the real engine object, with only the model swapped.
    let history: ChatHistoryItem[] = [];
    const script: { onPrompt(prompt: Prompted): Promise<string> } = {
      onPrompt: () => Promise.resolve("Fine."),
    };
    const session = {
      prompt: async (
        text: string,
        options: { functions: Prompted["functions"]; onTextChunk?(chunk: string): void },
      ): Promise<string> => {
        history.push({ type: "user", text });
        const reply = await script.onPrompt({ text, functions: options.functions });
        options.onTextChunk?.(reply);
        history.push({ type: "model", response: [reply] });
        return reply;
      },
      decide: () => Promise.resolve({ claimed: { value: 0 } }),
    };
    Object.assign(engine as unknown as Record<string, unknown>, {
      session: () => Promise.resolve(session),
      getHistory: () => history.slice(),
      setHistory: (items: ChatHistoryItem[]) => {
        history = items.filter((item) => item.type !== "system");
      },
      sideQuestion: () => Promise.resolve(null),
      brainInfo: () =>
        Promise.resolve({ label: "Standard 9B", fileName: null, onDisk: true, loaded: true }),
    } satisfies Partial<Record<keyof LocalEngine, unknown>>);

    // Opt-in traces, and every secret the settings can hold.
    await config.update({
      keepTraces: true,
      inference: { ...config.value.inference, apiKey: SECRETS.inference },
      search: { ...config.value.search, braveApiKey: SECRETS.brave },
      providers: {
        openai: { ...config.value.providers.openai, apiKey: SECRETS.openai },
        anthropic: { ...config.value.providers.anthropic, apiKey: SECRETS.anthropic },
        gemini: { ...config.value.providers.gemini, apiKey: SECRETS.gemini },
      },
      listeners: {
        ...config.value.listeners,
        localApi: { ...config.value.listeners.localApi, bearerToken: SECRETS.localApi },
        mcpServer: { ...config.value.listeners.mcpServer, bearerToken: SECRETS.mcpServer },
        a2a: {
          ...config.value.listeners.a2a,
          bearerToken: SECRETS.a2a,
          keyPem: SECRETS.a2aKeyPem,
        },
        wyoming: { ...config.value.listeners.wyoming, authToken: SECRETS.wyoming },
      },
      mcp: {
        servers: [
          {
            id: "canary-remote",
            transport: "http",
            enabled: false,
            url: "http://127.0.0.1:9/mcp",
            headers: { Authorization: SECRETS.mcpHeader },
            requireOAuth: false,
            readOnlyAutoAllow: false,
          },
          {
            id: "canary-local",
            transport: "stdio",
            enabled: false,
            command: "/usr/bin/true",
            env: { CANARY_TOKEN: SECRETS.mcpEnv },
            readOnlyAutoAllow: false,
          },
        ],
      },
    });

    // Turn 1: she is told something and saves two notes with her remember tool.
    script.onPrompt = async ({ functions }) => {
      await functions["remember"]?.handler({ kind: "fact", text: REMEMBERED });
      await functions["remember"]?.handler({ kind: "fact", text: FORGOTTEN });
      return `Here it is: ${REPLY}.`;
    };
    expect(brain.send(`Hello, ${SAID} here. Please remember my locker code.`)).toBe(true);
    await brain.whenIdle();
    const toForget = memory.search("CanaryForgetOtter7745", 5)[0];
    expect(toForget, "the remember tool saved the second note").toBeDefined();
    expect(memory.search("CanaryRememberHeron6634", 5)).toHaveLength(1);
    await recall.warm();

    // Turn 2: she forgets one of them with her forget tool.
    script.onPrompt = async ({ functions }) => {
      await functions["forget"]?.handler({ id: toForget?.id ?? "" });
      return `Forgotten, ${REPLY}.`;
    };
    expect(brain.send(`Forget the passing note please, ${SAID}.`)).toBe(true);
    await brain.whenIdle();
    expect(memory.search("CanaryForgetOtter7745", 5)).toHaveLength(0);

    // Turn 3: she reads a file, which the cost audit records as seen; a disclosure names a peer.
    const seenPath = join(root, "workspace", SEEN_FILE);
    await mkdir(join(root, "workspace"), { recursive: true });
    await writeFile(seenPath, SEEN_TEXT);
    // Her quarantined reader summarises what a file says with a session of its own.
    Object.assign(engine as unknown as Record<string, unknown>, {
      inMemory: () => Promise.resolve({}),
      apartLocalSession: () =>
        Promise.resolve({
          prompt: () =>
            Promise.resolve(
              JSON.stringify({
                summary: "It mentions the CanarySeenContentNewt.",
                keyPoints: [],
                containsSuspiciousInstructions: false,
              }),
            ),
          setChatHistory: () => undefined,
          getChatHistory: () => [],
          dispose: () => undefined,
        }),
    });
    let readBack = "";
    script.onPrompt = async ({ functions }) => {
      readBack = String(await functions["read_file"]?.handler({ path: seenPath }));
      return `Read it, ${REPLY}.`;
    };
    expect(brain.send(`Read ${SEEN_FILE} please.`)).toBe(true);
    await brain.whenIdle();
    expect(readBack).toContain("CanarySeenContentNewt");
    const costAudit = daemon.getSafetyHandle()?.costAudit;
    if (!costAudit) throw new Error("The daemon did not start its cost audit.");
    costAudit.record({
      taskId: "default",
      kind: "tool_disclosure",
      disclosedDataKinds: ["remote"],
      disclosedTargets: [AUDIT_TARGET],
    });
    expect(costAudit.query({ kind: "content_seen" }).map((e) => e.seenSummary)).toContain(
      `file:${SEEN_FILE}`,
    );

    // The her.db records the review named: an episode's app, an action's tool and outcome,
    // a standing order, a game played.
    const episodeId = episodic.recordEpisode({
      kind: "contextual_event",
      contextBucket: buildContextBucket({ mode: "coding", app: EPISODE_APP, hour: 10 }),
      activeApp: EPISODE_APP,
      mode: "coding",
      summary: "working",
      actionKey: EPISODE_ACTION_KEY,
    });
    episodic.recordReaction(episodeId, { kind: "acted", delayMs: 500 });
    actions.add({
      at: new Date().toISOString(),
      tool: TOOL_CANARY,
      detail: "checked",
      outcome: "done",
      asked: false,
      by: "her",
    });
    const orderDeps = (orders as unknown as { deps: Record<string, unknown> }).deps;
    orderDeps["read"] = () => Promise.resolve({ ok: true, text: ORDER_BASELINE });
    orderDeps["mayLook"] = () => Promise.resolve(true);
    await orders.add({
      id: "canary-order",
      title: ORDER_TITLE,
      check: {
        kind: "command",
        where: "here",
        whereName: "this PC",
        target: "",
        command: ORDER_COMMAND,
      },
      tellWhen: "contains",
      value: ORDER_VALUE,
      everyMinutes: 5,
      repeat: true,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
      baseline: null,
      held: null,
      lastCheckedAt: null,
      paused: false,
    });
    let seen: string | null = GAME;
    let clock = Date.now();
    const gameOptions = (games as unknown as { options: Record<string, unknown> }).options;
    gameOptions["look"] = () => Promise.resolve(seen);
    // A minute between looks, so the sitting has a length and is written down.
    gameOptions["now"] = () => new Date((clock += 60_000));
    await games.look();
    await games.look();
    expect(games.current()?.game).toBe(GAME);
    seen = null;
    await games.look();
    await games.look();
    expect(games.current()).toBeNull();
    expect(games.log().map((session) => session.game)).toEqual([GAME]);

    const tomorrow = new Date(Date.now() + 86_400_000);
    await daemon.getReminders()?.add(REMINDER, tomorrow);
    await daemon.getAgenda()?.add(AGENDA_ENTRY, tomorrow, null, false);
    // Not before tomorrow, so nothing in it runs during the test.
    const planned = planMission(
      {
        title: MISSION,
        notBefore: tomorrow.toISOString(),
        steps: [{ title: "Look", command: "true" }],
      },
      [],
      new Date(),
    );
    if ("problem" in planned) throw new Error(planned.problem);
    await daemon.getMissionBoard()?.add(planned.mission);
    await daemon.getMissionBoard()?.whenSaved();
    await (daemon as unknown as { routines: RoutineWatch }).routines.note(
      "canary-routine",
      ROUTINE,
      new Date().toISOString(),
    );
    await daemon.getOfflineCoordinator()?.enqueueDeferredJob({
      kind: "web_request",
      payload: { url: OUTBOX_URL },
    });

    // An email a connector brought in. Its id as the connector names it is a plain hash of the
    // file's path, its time and its text: on disk it would let a guess at those be confirmed.
    const emlPath = join(root, "connector-src", "canary.eml");
    await mkdir(join(root, "connector-src"), { recursive: true });
    await writeFile(
      emlPath,
      `From: canary@local.test\r\nSubject: ${CONNECTOR_SUBJECT}\r\nDate: Tue, 01 Dec 2026 10:00:00 +0000\r\n\r\nThe ${CONNECTOR_BODY} is here.`,
    );
    const rpc = (name: string, params: Record<string, unknown>): Promise<unknown> => {
      const handler = daemon.getRegisteredRpcHandler(name);
      if (!handler) throw new Error(`${name} is not registered`);
      return Promise.resolve(handler(params, { emitEvent: () => undefined }));
    };
    await rpc("connectors.enable", {
      kind: "email",
      scopePromptConfirmed: true,
      sources: [emlPath],
    });
    await rpc("connectors.ingest", { kind: "email" });
    const plainItemIds = (await new EmailConnector({ sources: [emlPath] }).ingest()).records.map(
      (record) => record.id,
    );
    expect(plainItemIds).toHaveLength(1);
    const found = (await rpc("connectors.search", { query: CONNECTOR_BODY })) as {
      results: { id: string }[];
    };
    expect(found.results.map((item) => item.id)).not.toContain(plainItemIds[0]);
    expect(found.results).toHaveLength(1);

    await daemon.getTraceFile().whenWritten();
    await daemon.getTrainingSink().whenWritten();
    await new Promise((r) => setTimeout(r, 50));

    const canaryText = [
      SAID,
      REPLY,
      "CanaryRememberHeron6634",
      "CanaryForgetOtter7745",
      TOOL_CANARY,
      EPISODE_APP,
      EPISODE_APP.toLowerCase(),
      EPISODE_ACTION_KEY,
      ORDER_TITLE,
      ORDER_VALUE,
      ORDER_BASELINE,
      "CanaryOrderCommandVole",
      GAME,
      "CanarySeenFileStoat",
      "CanarySeenContentNewt",
      AUDIT_TARGET,
      REMINDER,
      AGENDA_ENTRY,
      MISSION,
      ROUTINE,
      "CanaryOutboxClinicDingo",
      CONNECTOR_SUBJECT,
      CONNECTOR_BODY,
      ...plainItemIds,
      // The hash part alone, wherever it might be kept.
      ...plainItemIds.map((id) => id.slice(id.lastIndexOf("-") + 1)),
      ...Object.values(SECRETS),
      // Unsalted digests of what she noted would let a guess be confirmed.
      hex("sha1", REMEMBERED),
      hex("sha256", REMEMBERED),
      hex("sha1", FORGOTTEN),
      hex("sha256", SEEN_TEXT),
    ];
    const needles: Needle[] = [
      ...textNeedles(canaryText),
      {
        label: "raw embedding vector bytes",
        bytes: Buffer.from(
          CANARY_VECTOR.buffer,
          CANARY_VECTOR.byteOffset,
          CANARY_VECTOR.byteLength,
        ),
      },
    ];

    // While she runs.
    expect(findCanaries(dataDir, needles)).toEqual([]);

    // She still has everything, from the sealed copies.
    expect(config.value.providers.openai.apiKey).toBe(SECRETS.openai);
    expect(daemon.getLearner()?.waiting).toBeGreaterThan(0);

    await daemon.stop();
    // After she stops: the SQLite side files are folded in, nothing is left behind.
    expect(findCanaries(dataDir, needles)).toEqual([]);

    // And on the next start everything comes back from the sealed copies.
    const again = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: join(root, "workspace"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring: createElectronSafeStorageKeyring(safeStorage, join(root, "keystore"), {
        platform: "linux",
      }),
      secretBackend: probeElectronSafeStorage(safeStorage, "linux"),
    });
    closers.push(() => again.stop());
    await again.start();
    const cfg = again.getConfigStore().value;
    expect(cfg.providers.openai.apiKey).toBe(SECRETS.openai);
    expect(cfg.providers.anthropic.apiKey).toBe(SECRETS.anthropic);
    expect(cfg.providers.gemini.apiKey).toBe(SECRETS.gemini);
    expect(cfg.inference.apiKey).toBe(SECRETS.inference);
    expect(cfg.search.braveApiKey).toBe(SECRETS.brave);
    expect(cfg.listeners.localApi.bearerToken).toBe(SECRETS.localApi);
    expect(cfg.listeners.a2a.keyPem).toBe(SECRETS.a2aKeyPem);
    expect(cfg.mcp.servers.find((s) => s.id === "canary-remote")?.headers?.["Authorization"]).toBe(
      SECRETS.mcpHeader,
    );
    expect(cfg.mcp.servers.find((s) => s.id === "canary-local")?.env?.["CANARY_TOKEN"]).toBe(
      SECRETS.mcpEnv,
    );
    expect(again.getLearner()?.waiting).toBeGreaterThan(0);
    // With background timers off these are read in by hand, as their timers would.
    const againOrders = again.getStandingOrders();
    await againOrders?.start();
    againOrders?.dispose();
    expect(againOrders?.list().map((o) => o.title)).toEqual([ORDER_TITLE]);
    const againGames = again.getGameWatch() as unknown as { load(): Promise<void> } | null;
    await againGames?.load();
    expect(
      again
        .getGameWatch()
        ?.log()
        .map((s) => s.game),
    ).toEqual([GAME]);
    expect(again.getActionLog()?.query({ tool: TOOL_CANARY })).toHaveLength(1);
    expect(again.getActionLog()?.verifyChain().ok).toBe(true);
    const againAudit = again.getSafetyHandle()?.costAudit;
    const seenAgain = againAudit?.query({ kind: "content_seen" }) ?? [];
    expect(seenAgain.map((e) => e.seenSummary)).toContain(`file:${SEEN_FILE}`);
    // The digest of what she saw is keyed: equal texts still match, a guess cannot be checked.
    expect(seenAgain.find((e) => e.seenSummary === `file:${SEEN_FILE}`)?.seenContentHash).toMatch(
      /^hm1:[0-9a-f]{64}$/,
    );
    expect(againAudit?.query({ kind: "tool_disclosure" })[0]?.disclosedTargets).toEqual([
      AUDIT_TARGET,
    ]);
    expect(againAudit?.verifyChain().ok).toBe(true);
    // Her lists come back from their sealed copies (read in by hand, as their timers would).
    await again.getReminders()?.start();
    again.getReminders()?.stop();
    await again.getMissionBoard()?.load();
    expect(
      again
        .getReminders()
        ?.list()
        .map((r) => r.text),
    ).toEqual([REMINDER]);
    expect(
      again
        .getMissionBoard()
        ?.list()
        .map((m) => m.title),
    ).toEqual([MISSION]);
    const agendaAgain = await again
      .getAgenda()
      ?.between(new Date(), new Date(tomorrow.getTime() + 3_600_000));
    expect(agendaAgain?.items.map((item) => item.title)).toEqual([AGENDA_ENTRY]);
    expect(
      (await again.getOfflineCoordinator()?.listOutbox())?.map((job) => job.payload["url"]),
    ).toEqual([OUTBOX_URL]);
    // The email is found again under the same keyed id.
    expect(
      again
        .getConnectorManager()
        ?.search(CONNECTOR_BODY)
        .map((item) => item.id),
    ).toEqual(found.results.map((item) => item.id));
    const episode = again.getEpisodicGraph()?.getEpisode(episodeId);
    expect(episode?.activeApp).toBe(EPISODE_APP);
    expect(episode?.actionKey).toBe(EPISODE_ACTION_KEY);
    expect(episode?.contextBucket).toBe(
      buildContextBucket({ mode: "coding", app: EPISODE_APP, hour: 10 }),
    );
    expect(
      again
        .getEpisodicGraph()
        ?.listThresholds()
        .map((t) => t.contextBucket),
    ).toEqual([buildContextBucket({ mode: "coding", app: EPISODE_APP, hour: 10 })]);
    await again.stop();
    expect(findCanaries(dataDir, needles)).toEqual([]);
  });

  it("moves plaintext conversation, journal, traces and config keys written by an older version into sealed files, once", async () => {
    const root = await makeTempDir("astra-canary-daemon-legacy-");
    const dataDir = join(root, "data");
    const safeStorage = makeMockSafeStorage();
    await mkdir(dataDir, { recursive: true });
    const oldSaid = "LegacyConversationSaidCanary1191";
    const oldJournal = "LegacyJournalSaidCanary2292";
    const oldTrace = "LegacyTraceSaidCanary3393";
    const oldKey = "sk-LegacyOpenAiKeyCanary4494";
    await writeFile(
      join(dataDir, "conversation.json"),
      JSON.stringify([
        { type: "user", text: oldSaid },
        { type: "model", response: ["ok"] },
      ]),
    );
    await writeFile(
      join(dataDir, "journal.json"),
      JSON.stringify({
        version: 1,
        turns: [{ at: new Date().toISOString(), said: oldJournal, reply: "ok", did: [] }],
      }),
    );
    await writeFile(
      join(dataDir, "traces.jsonl"),
      `${JSON.stringify({ at: new Date().toISOString(), kind: "user", said: oldTrace })}\n`,
    );
    await writeFile(
      join(dataDir, "config.json"),
      JSON.stringify({ providers: { openai: { apiKey: oldKey } } }),
    );
    // The cost audit's plain copy, as an older version wrote it beside her.db.
    const oldSeen = "LegacyCostAuditSeenCanary5595";
    const oldAudit = new CostAuditLog({ file: join(dataDir, "cost-audit.jsonl") });
    oldAudit.record({
      taskId: "default",
      kind: "content_seen",
      seenSummary: `file:${oldSeen}.txt`,
      seenContentHash: hex("sha256", oldSeen),
    });
    await oldAudit.flush();

    const boot = (): AstraDaemon =>
      new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: join(root, "workspace"),
        startIpcServer: false,
        skipBackgroundTimers: true,
        keyring: createElectronSafeStorageKeyring(safeStorage, join(root, "keystore"), {
          platform: "linux",
        }),
        secretBackend: probeElectronSafeStorage(safeStorage, "linux"),
      });
    const daemon = boot();
    closers.push(() => daemon.stop());
    await daemon.start();

    // The old key still works, from the sealed copy.
    expect(daemon.getConfigStore().value.providers.openai.apiKey).toBe(oldKey);
    // The old journal is still waiting to be written up.
    expect(daemon.getLearner()?.waiting).toBe(1);
    // The old traces are still there for an export.
    const traces = await daemon.getTraceFile().readAll();
    expect(traces.map((t) => (t as { said?: string }).said)).toEqual([oldTrace]);
    // The old conversation comes back on her first turn.
    const engine = daemon.getEngine() as unknown as Record<string, unknown>;
    let restored: ChatHistoryItem[] = [];
    engine["setHistory"] = (items: ChatHistoryItem[]): void => {
      restored = items;
    };
    engine["getHistory"] = (): ChatHistoryItem[] => restored;
    engine["session"] = () =>
      Promise.resolve({
        prompt: () => Promise.resolve("ok"),
        decide: () => Promise.resolve({ claimed: { value: 0 } }),
      });
    daemon.getBrain()?.send("hi");
    await daemon.getBrain()?.whenIdle();
    expect(JSON.stringify(restored)).toContain(oldSaid);

    // The old cost audit is in her.db now, and still chained.
    const audit = daemon.getSafetyHandle()?.costAudit;
    expect(audit?.query({ kind: "content_seen" }).map((e) => e.seenSummary)).toEqual([
      `file:${oldSeen}.txt`,
    ]);
    expect(audit?.verifyChain().ok).toBe(true);

    for (const name of ["conversation.json", "journal.json", "traces.jsonl", "cost-audit.jsonl"]) {
      expect(existsSync(join(dataDir, name)), `${name} is gone`).toBe(false);
    }
    const needles = textNeedles([
      oldSaid,
      oldJournal,
      oldTrace,
      oldKey,
      oldSeen,
      hex("sha256", oldSeen),
    ]);
    expect(findCanaries(dataDir, needles)).toEqual([]);
    // The old turn and the new one.
    const waiting = daemon.getLearner()?.waiting;
    expect(waiting).toBe(2);
    await daemon.stop();
    expect(findCanaries(dataDir, needles)).toEqual([]);

    // A plaintext file that turns up again is never read once her data is sealed: it is left
    // where it is, untouched, and named among what was left behind.
    const injected = JSON.stringify({
      version: 1,
      turns: [
        { at: new Date().toISOString(), said: "InjectedLater", reply: "x", did: [] },
        { at: new Date().toISOString(), said: "InjectedLater2", reply: "x", did: [] },
        { at: new Date().toISOString(), said: "InjectedLater3", reply: "x", did: [] },
        { at: new Date().toISOString(), said: "InjectedLater4", reply: "x", did: [] },
        { at: new Date().toISOString(), said: "InjectedLater5", reply: "x", did: [] },
      ],
    });
    await writeFile(join(dataDir, "journal.json"), injected);
    const second = boot();
    closers.push(() => second.stop());
    await second.start();
    expect(second.getLearner()?.waiting).toBe(waiting);
    expect(second.getLegacyLeftBehind()).toContainEqual({
      path: "journal.json",
      why: "not-recognised",
    });
    await second.stop();
    expect(await readFile(join(dataDir, "journal.json"), "utf8")).toBe(injected);
  });
});

describe("plaintext canary: an older plaintext her.db, through AstraDaemon start (CLM-11)", () => {
  it("seals an older plaintext her.db when the daemon starts and vacuums away its deleted rows", async () => {
    const root = await makeTempDir("astra-canary-daemon-vacuum-");
    const dataDir = join(root, "data");
    await mkdir(dataDir, { recursive: true });
    const dbPath = join(dataDir, "her.db");
    const kept = "LegacyKeptTurnCanaryPelican7781";
    const deleted = "LegacyDeletedTurnCanaryHeron7782";

    // An older version's her.db: a plaintext turn, and turns deleted before deleting
    // overwrote what it removed, so their words are still in the file's free pages.
    new HerStore(dbPath).close();
    const old = new DatabaseSync(dbPath);
    old.exec("PRAGMA secure_delete = OFF");
    const insert = old.prepare("INSERT INTO turns (said, reply, meta) VALUES (?, ?, ?)");
    const when = (at: string): string => JSON.stringify({ at, outside: 0 });
    const keptAt = "2026-02-01T10:00:07Z";
    const deletedAt = "2026-01-01T00:00:07Z";
    for (let i = 0; i < 40; i += 1) insert.run(`${deleted}_${i}`, "ok", when(deletedAt));
    old.exec("DELETE FROM turns");
    const keptId = Number(insert.run(kept, "ok", when(keptAt)).lastInsertRowid);
    old.close();
    // What was said, and when: both are readable in such a file.
    const needles = textNeedles([kept, deleted, keptAt, deletedAt]);
    // Control: all of it is readable in the file before the daemon starts.
    expect(findCanaries(dataDir, needles)).toEqual([
      `her.db: ${kept}`,
      `her.db: ${deleted}`,
      `her.db: ${keptAt}`,
      `her.db: ${deletedAt}`,
    ]);

    const safeStorage = makeMockSafeStorage();
    const daemon = new AstraDaemon({
      dataDirOverride: dataDir,
      workspaceDirOverride: join(root, "workspace"),
      startIpcServer: false,
      skipBackgroundTimers: true,
      keyring: createElectronSafeStorageKeyring(safeStorage, join(root, "keystore"), {
        platform: "linux",
      }),
      secretBackend: probeElectronSafeStorage(safeStorage, "linux"),
    });
    closers.push(() => daemon.stop());
    await daemon.start();

    // The kept turn is still hers, sealed to its row; the deleted ones are gone from the file.
    const row = daemon
      .getStore()
      ?.one<{ said: string }>("SELECT said FROM turns WHERE id = ?", keptId);
    const encrypted = daemon.getEncryptedStore();
    if (!row || !encrypted) throw new Error("no her.db row or no encrypted store");
    expect(encrypted.openTurnField(row.said, keptId, "said")).toBe(kept);
    // She still knows when it was said, from the sealed row.
    expect(
      daemon
        .getArchive()
        ?.latest(5)
        .map((turn) => [turn.said, turn.at]),
    ).toEqual([[kept, keptAt]]);
    expect(findCanaries(dataDir, needles)).toEqual([]);
    await daemon.stop();
    expect(findCanaries(dataDir, needles)).toEqual([]);
  });
});
