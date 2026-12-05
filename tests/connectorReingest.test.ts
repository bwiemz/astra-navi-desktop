import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  BrowserHistoryConnector,
  ChatConnector,
  FilesConnector,
  MAX_EMAIL_BODY_CHARS,
  MemoryConnectorManager,
  type ConnectorIngestResult,
  type MemoryConnector,
  type MemoryConnectorRecord,
} from "../src/core/memoryConnectors/index.ts";
import { openMeta, sealMeta } from "../src/core/sealedColumns.ts";
import { HerStore } from "../src/core/store.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

/**
 * Taking a connector's sources in again replaces what was taken in before, item for item:
 * ids come from what an item is in its source, not from when it was read. A run takes in at
 * most a bounded number of new or changed items, passing over what is kept unchanged, and an
 * email's body is kept to a bounded length; the run's result says so.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups
      .pop()?.()
      .catch(() => undefined);
  }
});

async function tempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}

type Rpc = (name: string, params?: Record<string, unknown>) => Promise<unknown>;

async function startDaemon(root: string): Promise<{ daemon: AstraDaemon; rpc: Rpc }> {
  const daemon = new AstraDaemon({
    dataDirOverride: join(root, "data"),
    workspaceDirOverride: join(root, "workspace"),
    startIpcServer: false,
    skipBackgroundTimers: true,
  });
  await daemon.start();
  cleanups.push(() => daemon.stop());
  const rpc: Rpc = (name, params = {}) => {
    const handler = daemon.getRegisteredRpcHandler(name);
    if (!handler) throw new Error(`${name} is not registered`);
    return Promise.resolve(handler(params, { emitEvent: () => undefined }));
  };
  return { daemon, rpc };
}

function itemCount(daemon: AstraDaemon): number {
  const store = daemon.getStore();
  if (!store) throw new Error("expected her.db");
  return Number(store.one<{ n: number }>("SELECT count(*) AS n FROM connector_items")?.n ?? 0);
}

const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 15));

const eml = (headers: string, body: string): string => `${headers}\r\n\r\n${body}`;

describe("ingesting a connector's sources again", () => {
  it("replaces each item instead of adding a copy, and replaces an item whose source changed", async () => {
    const root = await tempRoot("astra-conn-again-");
    const src = join(root, "src");
    await mkdir(src, { recursive: true });
    const files = {
      files: join(src, "notes.md"),
      transcript: join(src, "standup.vtt"),
      email: join(src, "inbox.mbox"),
      chat: join(src, "team.jsonl"),
      browser: join(src, "history.json"),
      calendar: join(src, "work.ics"),
    };
    const write = async (version: "first" | "second"): Promise<void> => {
      const word = version === "first" ? "Marmoset" : "Ocelot";
      await writeFile(files.files, `# Garden plan\nPlant the ${word} beans in May.\n`);
      await writeFile(
        files.transcript,
        `WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nThe ${word} release is on track.\n`,
      );
      await writeFile(
        files.email,
        [
          "From sender@example.test Tue Dec  1 10:00:00 2026",
          eml(
            "From: sender@example.test\nSubject: Plan\nMessage-ID: <plan-1@example.test>\nDate: Tue, 01 Dec 2026 10:00:00 +0000",
            `The ${word} plan is on.`,
          ),
          "From other@example.test Tue Dec  1 11:00:00 2026",
          // No Message-ID and no Date: before, the time of reading went into its id.
          eml("From: other@example.test\nSubject: Lunch", "Lunch at noon."),
          "",
        ].join("\n"),
      );
      await writeFile(
        files.chat,
        [
          JSON.stringify({ sender: "Kai", channel: "#team", text: `Ship the ${word} build` }),
          JSON.stringify({ sender: "Rin", channel: "#team", text: "Sounds good" }),
          "",
        ].join("\n"),
      );
      await writeFile(
        files.browser,
        JSON.stringify([{ url: "https://docs.example.org/guide", title: `${word} guide` }]),
      );
      await writeFile(
        files.calendar,
        `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:review-1@example.test\r\nDTSTART:20261210T150000Z\r\nSUMMARY:${word} review\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`,
      );
    };
    await write("first");

    const { daemon, rpc } = await startDaemon(root);
    for (const [kind, path] of Object.entries(files)) {
      await rpc("connectors.enable", { kind, scopePromptConfirmed: true, sources: [path] });
    }
    const ingestAll = async (): Promise<ConnectorIngestResult[]> => {
      const results: ConnectorIngestResult[] = [];
      for (const kind of Object.keys(files)) {
        results.push((await rpc("connectors.ingest", { kind })) as ConnectorIngestResult);
      }
      return results;
    };

    const first = await ingestAll();
    expect(first.map((r) => r.errors)).toEqual(first.map(() => []));
    const kept = itemCount(daemon);
    expect(kept).toBe(8);

    // The same sources again: nothing is added, and nothing is written again.
    await pause();
    const again = await ingestAll();
    expect(itemCount(daemon)).toBe(kept);
    expect(again.map((r) => r.ingested)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(again.map((r) => r.unchanged)).toEqual([1, 1, 2, 2, 1, 1]);
    expect(again[0]?.notices).toContain("1 item was already kept unchanged.");

    // Changed sources: each changed item replaces the one it was.
    await write("second");
    await pause();
    const changed = await ingestAll();
    expect(itemCount(daemon)).toBe(kept);
    expect(changed.map((r) => r.ingested)).toEqual([1, 1, 1, 1, 1, 1]);
    const search = async (word: string): Promise<string[]> =>
      (
        (await rpc("connectors.search", { query: word, limit: 50 })) as {
          results: MemoryConnectorRecord[];
        }
      ).results.map((r) => r.sourceKind);
    expect((await search("Ocelot")).sort()).toEqual(
      ["browser", "calendar", "chat", "email", "files", "transcript"].sort(),
    );
    expect(await search("Marmoset")).toEqual([]);
  }, 60_000);

  it("keeps an email's body to a bounded length, marked, and says so", async () => {
    const root = await tempRoot("astra-conn-long-mail-");
    const path = join(root, "newsletter.eml");
    const body = `Quokka opening. ${"lorem ipsum dolor sit amet ".repeat(2_000)} Wombat closing.`;
    await writeFile(
      path,
      eml("From: news@example.test\nSubject: Weekly\nMessage-ID: <weekly-9@example.test>", body),
    );
    const { rpc } = await startDaemon(root);
    await rpc("connectors.enable", { kind: "email", scopePromptConfirmed: true, sources: [path] });

    const result = (await rpc("connectors.ingest", { kind: "email" })) as ConnectorIngestResult;
    expect(result.ingested).toBe(1);
    expect(result.truncated).toBe(1);
    expect(result.notices).toContain(
      `1 email was longer than ${MAX_EMAIL_BODY_CHARS.toLocaleString("en-US")} characters: each was cut there, marked as cut, and the rest was not kept.`,
    );
    const { results } = (await rpc("connectors.search", { query: "Quokka", limit: 5 })) as {
      results: MemoryConnectorRecord[];
    };
    const text = results[0]?.text ?? "";
    expect(text).toContain("Quokka opening.");
    expect(text).toMatch(/\[… the rest of this email, \d+ more characters, was not kept\]$/);
    expect(text.length).toBeLessThan(MAX_EMAIL_BODY_CHARS + 200);
    expect(text).not.toContain("Wombat");
  }, 60_000);
});

/** her.db with encryption on, her notes, and a manager over them. */
async function sealedManager(
  root: string,
  connectors: readonly MemoryConnector[],
  maxItemsPerRun?: number,
): Promise<{
  manager: MemoryConnectorManager;
  store: HerStore;
  memory: MemoryStore;
  enc: EncryptedStore;
}> {
  const dataDir = join(root, "data");
  const enc = new EncryptedStore({ dataDir, passphrase: "connector-reingest-pass" });
  const store = new HerStore(join(dataDir, "her.db"), { encryptedStore: enc });
  cleanups.push(() => {
    if (store.isOpen) store.close();
    return Promise.resolve();
  });
  const memory = new MemoryStore(join(dataDir, "memory.json"), store, { encryptedStore: enc });
  await memory.load();
  const manager = new MemoryConnectorManager({
    dataDir,
    memoryStore: memory,
    store,
    encryptedStore: enc,
    connectors,
    ...(maxItemsPerRun !== undefined ? { maxItemsPerRun } : {}),
  });
  return { manager, store, memory, enc };
}

const rows = (store: HerStore): number =>
  Number(store.one<{ n: number }>("SELECT count(*) AS n FROM connector_items")?.n ?? 0);

describe("a run's cap", () => {
  it("takes in at most the cap, says how many were left, and brings them in on the next run", async () => {
    const root = await tempRoot("astra-conn-cap-");
    const path = join(root, "chat.jsonl");
    await writeFile(
      path,
      [1, 2, 3, 4, 5]
        .map((n) => JSON.stringify({ id: `m${n}`, sender: "Kai", text: `Message number ${n}` }))
        .join("\n"),
    );
    const { manager, store } = await sealedManager(
      root,
      [new ChatConnector({ sources: [path] })],
      3,
    );

    const first = await manager.ingestAll();
    expect([first.ingested, first.leftOut, rows(store)]).toEqual([3, 2, 3]);
    expect(first.notices).toContain(
      "Stopped at 3 new or changed items, the most one run takes in: 2 more were not taken in this time. Run it again to bring in the next ones; what is already kept is passed over.",
    );
    const second = await manager.ingestAll();
    expect([second.ingested, second.unchanged, second.leftOut, rows(store)]).toEqual([2, 3, 0, 5]);
    const third = await manager.ingestAll();
    expect([third.ingested, third.unchanged, third.leftOut, rows(store)]).toEqual([0, 5, 0, 5]);
  });
});

/**
 * What an older version left after taking a connector's sources in `times` times: each item
 * once per time, under an id made from when it was read.
 */
function asOlderVersion(connector: MemoryConnector, times: number): MemoryConnector {
  return {
    kind: connector.kind,
    ingest: async (context) => {
      const result = await connector.ingest(context);
      return {
        ...result,
        records: Array.from({ length: times }, () =>
          result.records.map((record) => ({
            ...record,
            id: `conn-${record.sourceKind}-${randomBytes(6).toString("hex")}`,
          })),
        ).flat(),
      };
    },
  };
}

/** Each kept item's sealed `meta` as an older version wrote it: without this version's digest. */
function asWrittenByOlderVersion(store: HerStore, enc: EncryptedStore): void {
  for (const row of store.all<{ id: string; meta: string }>(
    "SELECT id, meta FROM connector_items",
  )) {
    const meta = { ...openMeta(enc, "connector_items", [row.id], row.meta) };
    delete meta["digest"];
    store.run(
      "UPDATE connector_items SET meta = ? WHERE id = ?",
      sealMeta(enc, "connector_items", [row.id], meta),
      row.id,
    );
  }
}

describe("copies an older version made", () => {
  it("are removed at the next ingest, except one a note was saved from", async () => {
    const root = await tempRoot("astra-conn-copies-");
    const notes = join(root, "notes.md");
    const chat = join(root, "chat.jsonl");
    const history = join(root, "history.json");
    const visit = (at: string): object => ({
      url: "https://docs.example.org/guide",
      title: "Guide",
      visitedAt: at,
    });
    await writeFile(notes, "Plant the beans in May.\n");
    await writeFile(
      history,
      JSON.stringify([visit("2026-11-01T09:00:00Z"), visit("2026-11-20T09:00:00Z")]),
    );
    await writeFile(
      chat,
      [
        JSON.stringify({ sender: "Kai", text: "Ship the build" }),
        JSON.stringify({ sender: "Rin", text: "Sounds good" }),
      ].join("\n"),
    );
    const files = new FilesConnector({ sources: [notes] });
    const messages = new ChatConnector({ sources: [chat] });
    const visits = new BrowserHistoryConnector({ sources: [history] });

    // An install an older version filled: the file and the chat taken in three times (each
    // read gave them new ids), the two visits once (they had times of their own).
    const older = await sealedManager(root, [
      asOlderVersion(files, 3),
      asOlderVersion(messages, 3),
      asOlderVersion(visits, 1),
    ]);
    await older.manager.ingestAll();
    asWrittenByOlderVersion(older.store, older.enc);
    expect(rows(older.store)).toBe(11);
    // The first row taken in (one of the three copies of the notes file): without an order,
    // SQLite may answer from the id index, and a row the ingest keeps anyway would be named.
    const noted =
      older.store.all<{ id: string }>("SELECT id FROM connector_items ORDER BY rowid LIMIT 1")[0]
        ?.id ?? "";
    await older.memory.save({
      kind: "fact",
      text: "The beans go in in May",
      source: "explicit",
      provenanceClass: "imported",
      trust: "untrusted",
      tainted: true,
      classification: "local-only",
      tags: ["local-only"],
      connectorItemIds: [noted],
    });
    older.store.close();
    // The export now holds only the later visit: the earlier one is not a copy of it.
    await writeFile(history, JSON.stringify([visit("2026-11-20T09:00:00Z")]));

    const now = await sealedManager(root, [files, messages, visits]);
    const result = await now.manager.ingestAll();
    // Each item once (1 + 2 + 1), the copy a note names, and the earlier visit: 6.
    expect(rows(now.store)).toBe(6);
    expect(now.store.one("SELECT id FROM connector_items WHERE id = ?", noted)).toBeDefined();
    expect(result.collapsed).toBe(9);
    expect(result.notices).toContain(
      "9 copies of items an earlier version had taken in more than once were removed.",
    );
    // Taken in again, nothing more is removed and nothing is added.
    const again = await now.manager.ingestAll();
    expect([again.ingested, again.collapsed, rows(now.store)]).toEqual([0, 0, 6]);
  });
});
