import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli/index.ts";
import { ConfigStore } from "../src/core/config.ts";
import type { SaveInput } from "../src/core/memory.ts";
import { offMachineConsentKey } from "../src/core/openaiBackend.ts";
import { TOOLS } from "../src/core/permissions.ts";
import type { PairingCodeInfo } from "../src/core/sync/syncPairing.ts";
import { DaemonIpcClient } from "../src/daemon/ipcServer.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import type { BrainEvent } from "../src/shared/ipc.ts";
import { startRecordingCloud } from "./helpers/recordingCloud.ts";
import { useScriptedLocalModel } from "./helpers/scriptedLocalModel.ts";
import { testLimit } from "./helpers/testLimit.ts";

/**
 * Connector data through the running daemon, as the app and the `astra` CLI use it: what a
 * session that read a connector may send off this computer, what `astra connectors forget`
 * removes, and which notes stay home when two paired devices sync.
 */

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0)
    await cleanups
      .pop()?.()
      .catch(() => undefined);
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const CANARY = "ConnectorDaemonCanary6620";
const OPENAI_TARGET = offMachineConsentKey({
  provider: "openai",
  scope: "remote-internet",
  host: "api.openai.com",
});

async function rpcOf(
  daemon: AstraDaemon,
  method: string,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  const handler = daemon.getRegisteredRpcHandler(method);
  if (!handler) throw new Error(`RPC ${method} is not registered`);
  return handler(params, { emitEvent: () => undefined });
}

/** An email connector turned on with its scope confirmed, reading one message. */
async function enableEmail(daemon: AstraDaemon, root: string): Promise<void> {
  const srcDir = join(root, "mail");
  await mkdir(srcDir, { recursive: true });
  const eml = join(srcDir, "rollout.eml");
  await writeFile(
    eml,
    `From: alice@local.test\r\nSubject: Rollout\r\n\r\nThe rollout code is ${CANARY}.`,
  );
  await rpcOf(daemon, "connectors.enable", {
    kind: "email",
    scopePromptConfirmed: true,
    sources: [eml],
  });
  await rpcOf(daemon, "connectors.ingest", { kind: "email" });
}

describe("connector data through the daemon", () => {
  it("keeps a session that searched a connector on this computer: a later cloud-bound turn with consent sends nothing", async () => {
    const cloud = await startRecordingCloud();
    cleanups.push(() => cloud.close());
    const root = await tempDir("astra-conn-cloud-");
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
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
          apiKey: "sk-test-connector-isolation-0123456789",
        },
      },
    });
    daemon.syncRoutingAndOfflineFromConfig();
    await enableEmail(daemon, root);
    const { toolResults } = useScriptedLocalModel(daemon, (text) =>
      /rollout/i.test(text)
        ? [{ name: TOOLS.searchConnectors, params: { query: "rollout code" } }]
        : [],
    );

    // On the local model, she looks the code up in the email connector.
    await daemon.sendChat({ taskId: "default", text: "Find the rollout code in my email." });
    expect(toolResults.some((r) => r.includes(CANARY))).toBe(true);
    expect(cloud.modelRequests()).toEqual([]);

    // Bound to a cloud model, with consent for it: the turn still stays here.
    await rpcOf(daemon, "model.bindTask", {
      taskId: "default",
      provider: "openai",
      modelId: "gpt-4.1",
    });
    daemon.grantOffMachineSessionConsent(OPENAI_TARGET);
    const reply = await daemon.sendChat({
      taskId: "default",
      text: "Now plan the rollout for me.",
      cloudConsent: true,
    });
    expect(reply.reply).toContain("LOCAL-REPLY");
    expect(cloud.modelRequests()).toEqual([]);
    expect(cloud.requests().filter((r) => r.body.includes(CANARY))).toEqual([]);
    const blocked =
      daemon.getBrain()?.getSafetyServices().costAudit?.query({ kind: "model_call_blocked" }) ?? [];
    expect(blocked.map((e) => e.provider)).toEqual(["openai"]);

    // Control: a new conversation that read nothing goes to the cloud model it is bound to.
    await rpcOf(daemon, "chat.new");
    daemon.grantOffMachineSessionConsent(OPENAI_TARGET);
    await daemon.sendChat({ taskId: "default", text: "Plan a picnic.", cloudConsent: true });
    expect(cloud.modelRequests().length).toBeGreaterThan(0);
    expect(cloud.requests().filter((r) => r.body.includes(CANARY))).toEqual([]);
  }, testLimit(30_000));

  it("astra connectors forget <item> removes the note saved from that item and leaves the owner's note", async () => {
    const root = await tempDir("astra-conn-forget-");
    const socketPath = join(root, "astra.sock");
    const tokenFile = join(root, "astra.token");
    const daemon = new AstraDaemon({
      dataDirOverride: join(root, "data"),
      socketPath,
      tokenFile,
      skipBackgroundTimers: true,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    await enableEmail(daemon, root);
    const memory = daemon.getMemoryStore();
    if (!memory) throw new Error("expected the daemon's memory");
    const { memory: owners } = await memory.save({
      kind: "fact",
      text: "The rollout is on Thursday",
      provenanceClass: "owner_direct",
    });
    const fromEmail = `Rollout code from my email: ${CANARY}`;
    useScriptedLocalModel(daemon, (text) =>
      /rollout code/i.test(text)
        ? [
            { name: TOOLS.searchConnectors, params: { query: "rollout code" } },
            { name: TOOLS.remember, params: { kind: "fact", text: fromEmail } },
          ]
        : [],
    );
    const onEvent = (event: string, params: unknown): void => {
      const ev = params as BrainEvent;
      if (event !== "brain:event" || ev.type !== "permission") return;
      void rpcOf(daemon, "permission.answer", { id: ev.request.id, decision: "allow" });
    };
    await daemon.sendChat(
      { taskId: "default", text: "Look up the rollout code in my email and remember it." },
      onEvent,
    );
    const saved = memory.allHistory().find((m) => m.text === fromEmail);
    const search = (await rpcOf(daemon, "connectors.search", { query: CANARY })) as {
      results: { id: string }[];
    };
    const itemId = search.results[0]?.id ?? "";
    expect(itemId).not.toBe("");
    expect(saved?.connectorItemIds).toEqual([itemId]);

    let out = "";
    const code = await runCli(["connectors", "forget", itemId, "--json"], {
      stdout: { write: (s: string) => ((out += s), true) },
      stderr: { write: (s: string) => ((out += s), true) },
      createClient: () => new DaemonIpcClient({ socketPath, tokenFile }),
    });
    expect(code, out).toBe(0);
    expect(JSON.parse(out)).toMatchObject({ itemIds: [itemId], memoryIds: [saved?.id] });
    expect(memory.get(saved?.id ?? "")).toBeUndefined();
    expect(
      ((await rpcOf(daemon, "connectors.search", { query: CANARY })) as { results: unknown[] })
        .results,
    ).toEqual([]);
    expect(memory.get(owners.id)?.text).toBe("The rollout is on Thursday");
  }, testLimit(30_000));

  it("between two paired daemons, each of untrusted, tainted, local-only, connector and screen-timeline keeps a note home on its own", async () => {
    const workspace = await tempDir("astra-conn-sync-ws-");
    const device = async (name: string): Promise<{ daemon: AstraDaemon; cfg: ConfigStore }> => {
      const dir = await tempDir(`astra-conn-sync-${name}-`);
      const cfg = new ConfigStore(join(dir, "config.json"));
      await cfg.load();
      const daemon = new AstraDaemon({
        dataDirOverride: dir,
        workspaceDirOverride: workspace,
        config: cfg,
        encryptionPassphrase: `conn-sync-${name}`,
        startIpcServer: false,
        skipBackgroundTimers: true,
      });
      await daemon.start();
      cleanups.push(() => daemon.stop());
      return { daemon, cfg };
    };
    const desk = await device("desk");
    const laptop = await device("laptop");
    await desk.cfg.update({
      listeners: {
        ...desk.cfg.value.listeners,
        sync: { enabled: true, lanOptIn: false, host: "127.0.0.1", port: 0 },
      },
    });
    await desk.daemon.syncListenersFromConfig();
    const begun = (await rpcOf(desk.daemon, "sync.pairBegin")) as PairingCodeInfo;
    await rpcOf(laptop.daemon, "sync.pairJoin", {
      endpoint: begun.endpoint,
      code: begun.code,
      label: "Desk",
    });

    const memory = desk.daemon.getMemoryStore();
    if (!memory) throw new Error("expected the desk's memory");
    const marks: [string, Partial<SaveInput>][] = [
      ["plain", {}],
      ["untrusted", { trust: "untrusted" }],
      ["tainted", { tainted: true }],
      ["local-only", { classification: "local-only" }],
      ["connector", { connectorKind: "email" }],
      ["connector tag", { tags: ["connector:chat"] }],
      ["screen timeline", { tags: ["screen_timeline"] }],
    ];
    const ids = new Map<string, string>();
    for (const [mark, extra] of marks) {
      const { memory: saved } = await memory.save({
        kind: "fact",
        text: `Sync isolation note marked ${mark}`,
        source: "explicit",
        ...extra,
      });
      ids.set(mark, saved.id);
    }

    const round = (await rpcOf(laptop.daemon, "sync.syncPeers")) as {
      syncedPeers: number;
      errors: string[];
    };
    expect(round.errors).toEqual([]);
    expect(round.syncedPeers).toBe(1);
    const arrived = (mark: string): boolean =>
      laptop.daemon.getMemoryStore()?.get(ids.get(mark) ?? "") !== undefined;
    expect(arrived("plain"), "the unmarked note syncs (control)").toBe(true);
    for (const [mark] of marks.slice(1)) {
      expect(arrived(mark), `a note marked ${mark} stays home`).toBe(false);
    }
  }, 60_000);
});
