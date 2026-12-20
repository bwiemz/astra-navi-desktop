import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EncryptedStore, type KeyringSecretBackend } from "../src/core/encryptedStore.ts";
import { McpLockfileStore, mcpLockfilePath } from "../src/core/mcpLockfile.ts";
import { OfflineCoordinator } from "../src/core/offlineCoordinator.ts";
import { historyFile, journalFile } from "../src/core/paths.ts";
import { exportProfileBackup, importProfileBackup } from "../src/core/profileBackup.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import { errorSignature } from "../src/core/stories.ts";
import { STORIES_SEALED_FILE, StoriesStore } from "../src/core/storiesStore.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";

const PROBE = { platform: "linux" as const, safeStorageAvailable: true, hasSecretService: true };
const PASSPHRASE = "sealed-state-backup-pass";
const AT = "2026-12-04T10:00:00.000Z";

/** Her other sealed state; a backup that leaves any of it out is not a complete profile. */
const SEALED_FILES = [
  "conversation.enc",
  "journal.enc",
  "compiled-skills.enc",
  "offline-outbox.enc",
  "mcp-tools.lock.enc",
] as const;

const CONVERSATION = [
  { type: "message", role: "user", content: "Remind me what we planned for the trip." },
  { type: "message", role: "assistant", content: "A train on Friday, back on Sunday." },
];
const JOURNAL = {
  version: 1,
  turns: [{ at: AT, said: "I prefer the window seat.", reply: "Noted: window seat.", did: [] }],
};
const SKILLS = {
  version: 1,
  skills: [
    {
      id: "skill-tidy-downloads",
      name: "Tidy downloads",
      slug: "tidy-downloads",
      description: "Lists the downloads folder so old files can be sorted.",
      params: [],
      steps: [{ tool: "list_files", argsTemplate: { path: "~/Downloads" }, capability: "fs.read" }],
      requiredCapabilities: ["fs.read"],
      status: "proposed",
      verifiedRuns: 0,
      createdAt: AT,
      updatedAt: AT,
      ratifiedAt: null,
      driftReason: null,
      sayings: ["tidy my downloads"],
    },
  ],
};

function memoryKeyring(): KeyringSecretBackend {
  const map = new Map<string, Buffer>();
  return {
    getSecret: (id) => {
      const v = map.get(id);
      return v ? Buffer.from(v) : null;
    },
    setSecret: (id, secret) => {
      map.set(id, Buffer.from(secret));
    },
  };
}

function encryptedStore(dataDir: string, keyring: KeyringSecretBackend): EncryptedStore {
  return new EncryptedStore({ dataDir, keyring, secretBackend: PROBE });
}

async function boot(dir: string, keyring: KeyringSecretBackend): Promise<AstraDaemon> {
  const daemon = new AstraDaemon({
    dataDirOverride: dir,
    startIpcServer: false,
    skipBackgroundTimers: true,
    keyring,
    secretBackend: PROBE,
  });
  await daemon.start();
  return daemon;
}

/**
 * Machine A: a daemon has set up its data folder; then the five files are sealed with A's key
 * through the same classes the daemon writes them with.
 */
async function setUpMachineA(dirA: string, keyringA: KeyringSecretBackend): Promise<void> {
  await (await boot(dirA, keyringA)).stop();
  const enc = encryptedStore(dirA, keyringA);
  await new SealedDocument(historyFile(dirA), enc).write(JSON.stringify(CONVERSATION));
  await new SealedDocument(journalFile(dirA), enc).write(JSON.stringify(JOURNAL));
  await new SealedDocument(join(dirA, "compiled-skills.json"), enc).write(JSON.stringify(SKILLS));
  const offline = new OfflineCoordinator({
    outboxFile: join(dirA, "offline-outbox.json"),
    encryptedStore: enc,
  });
  await offline.enqueueDeferredJob({
    kind: "remote_mcp",
    payload: { servers: ["notes-server"] },
    idempotencyKey: "remote_mcp:reconnect",
  });
  const lockfile = new McpLockfileStore({ filePath: mcpLockfilePath(dirA), encryptedStore: enc });
  await lockfile.load();
  await lockfile.approveServerTools("notes-server", [
    { name: "search_notes", description: "Searches notes.", inputSchema: { type: "object" } },
  ]);
  for (const name of SEALED_FILES) expect(existsSync(join(dirA, name))).toBe(true);
}

describe("Profile backup carries her conversation, journal, skills, outbox and MCP pins", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });

  it("restores them on another machine's keyring, where they open with its key", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-sealed-backup-"));
    dirs.push(root);
    const dirA = join(root, "machine-a");
    const dirB = join(root, "machine-b");
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    const keyringA = memoryKeyring();
    const keyringB = memoryKeyring();
    await setUpMachineA(dirA, keyringA);

    const archive = join(root, "profile.anprof");
    const summary = await exportProfileBackup(dirA, archive, {
      passphrase: PASSPHRASE,
      encryptedStore: encryptedStore(dirA, keyringA),
    });
    expect(summary.files.map((f) => f.name)).toEqual(expect.arrayContaining([...SEALED_FILES]));

    // Machine B: a different keyring; the archive is re-sealed for it on restore.
    const encB = encryptedStore(dirB, keyringB);
    encB.verifyKeyAccess();
    await importProfileBackup(archive, dirB, {
      passphrase: PASSPHRASE,
      targetEncryptedStore: encB,
    });
    for (const name of SEALED_FILES) expect(existsSync(join(dirB, name))).toBe(true);

    const b = await boot(dirB, keyringB);
    try {
      // Her daemon on B reads the journal, the skills and the outbox with B's key at start;
      // one that did not open would be set aside.
      expect(b.getLearner()?.waiting).toBe(1);
      expect(
        b
          .getCompiledSkills()
          ?.list()
          .map((s) => s.id),
      ).toEqual(["skill-tidy-downloads"]);
      const outbox = (await b.getOfflineCoordinator()?.listOutbox()) ?? [];
      expect(outbox.map((job) => [job.kind, job.payload])).toEqual([
        ["remote_mcp", { servers: ["notes-server"] }],
      ]);
    } finally {
      await b.stop();
    }

    // The conversation is read in on her first turn, and the pins when a server connects;
    // both open with B's key.
    const enc = encryptedStore(dirB, keyringB);
    expect(JSON.parse((await new SealedDocument(historyFile(dirB), enc).read()) ?? "null")).toEqual(
      CONVERSATION,
    );
    const lockfile = new McpLockfileStore({ filePath: mcpLockfilePath(dirB), encryptedStore: enc });
    await lockfile.load();
    expect(Object.keys(lockfile.getServerEntry("notes-server")?.tools ?? {})).toEqual([
      "search_notes",
    ]);
    // Nothing on B was written in the clear, and nothing was set aside as unopened.
    for (const name of [
      "conversation.json",
      "journal.json",
      "compiled-skills.json",
      "offline-outbox.json",
      "mcp-tools.lock.json",
    ]) {
      expect(existsSync(join(dirB, name))).toBe(false);
    }
    expect((await readdir(dirB)).filter((name) => name.includes(".unopened-"))).toEqual([]);
  }, 60_000);

  it("a backup carries stories.enc and a restore brings it back", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-sealed-backup-"));
    dirs.push(root);
    const dirA = join(root, "machine-a");
    const dirB = join(root, "machine-b");
    const project = join(root, "work", "ResonantHorizon");
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    const keyringA = memoryKeyring();
    const keyringB = memoryKeyring();
    await (await boot(dirA, keyringA)).stop();

    const storiesA = new StoriesStore(join(dirA, "stories.json"), {
      encryptedStore: encryptedStore(dirA, keyringA),
    });
    await storiesA.load();
    const item = {
      code: "C2065",
      file: "Inventory.cpp",
      text: "'FInventorySlot': undeclared identifier",
    };
    const signature = errorSignature(item) ?? "";
    const saved = await storiesA.add(
      {
        goal: "the ResonantHorizon Editor build",
        items: [item],
        redForMs: 40 * 60_000,
        failedRuns: 2,
        steps: [{ at: AT, outcome: "passed", branch: "feat/ui" }],
        evidence: {
          project: "ResonantHorizon",
          target: "Editor",
          branch: "feat/ui",
          run: "run-7",
          passedAt: AT,
        },
        match: { root: project, target: "Editor", signatures: [signature] },
      },
      { fix: "forward-declared FInventorySlot" },
    );
    if (!saved.ok) throw new Error(saved.reason);
    await storiesA.flush();
    expect(existsSync(join(dirA, STORIES_SEALED_FILE))).toBe(true);

    const archive = join(root, "profile.anprof");
    const summary = await exportProfileBackup(dirA, archive, {
      passphrase: PASSPHRASE,
      encryptedStore: encryptedStore(dirA, keyringA),
    });
    expect(summary.files.map((f) => f.name)).toContain(STORIES_SEALED_FILE);

    // Machine B: another keyring; the restore re-seals it with B's key.
    const encB = encryptedStore(dirB, keyringB);
    encB.verifyKeyAccess();
    const restored = await importProfileBackup(archive, dirB, {
      passphrase: PASSPHRASE,
      targetEncryptedStore: encB,
    });
    expect(restored.restoredFiles).toContain(STORIES_SEALED_FILE);

    const storiesB = new StoriesStore(join(dirB, "stories.json"), {
      encryptedStore: encryptedStore(dirB, keyringB),
    });
    await storiesB.load();
    expect(storiesB.canRead()).toBe(true);
    expect(storiesB.get(saved.id)?.fix).toBe("forward-declared FInventorySlot");
    expect(storiesB.match({ root: project, target: "Editor", signature })).toBe(saved.id);
    expect(existsSync(join(dirB, "stories.json"))).toBe(false);
    expect((await readdir(dirB)).filter((name) => name.includes(".unopened-"))).toEqual([]);
  }, 60_000);

  it("leaves out MCP tool pins that no longer open, says so, and still backs up the rest", async () => {
    const root = await mkdtemp(join(tmpdir(), "astra-sealed-backup-"));
    dirs.push(root);
    const dirA = join(root, "machine-a");
    const dirB = join(root, "machine-b");
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    const keyringA = memoryKeyring();
    const keyringB = memoryKeyring();
    await setUpMachineA(dirA, keyringA);

    // The pins on A are damaged: one character of their sealed text is changed. Her daemon
    // starts anyway (it refuses only pinned MCP tools until the pins are reset).
    const lockPath = join(dirA, "mcp-tools.lock.enc");
    const envelope = JSON.parse(await readFile(lockPath, "utf8")) as { ciphertext: string };
    const first = envelope.ciphertext[0] === "A" ? "B" : "A";
    envelope.ciphertext = first + envelope.ciphertext.slice(1);
    await writeFile(lockPath, JSON.stringify(envelope));

    const archive = join(root, "profile.anprof");
    const summary = await exportProfileBackup(dirA, archive, {
      passphrase: PASSPHRASE,
      encryptedStore: encryptedStore(dirA, keyringA),
    });
    const names = summary.files.map((f) => f.name);
    expect(names).not.toContain("mcp-tools.lock.enc");
    expect(names).toEqual(
      expect.arrayContaining(SEALED_FILES.filter((name) => name !== "mcp-tools.lock.enc")),
    );
    expect(summary.skipped).toEqual([
      { name: "mcp-tools.lock.enc", why: expect.stringContaining("astra mcp reset-pins --yes") },
    ]);

    const encB = encryptedStore(dirB, keyringB);
    encB.verifyKeyAccess();
    await importProfileBackup(archive, dirB, {
      passphrase: PASSPHRASE,
      targetEncryptedStore: encB,
    });
    expect(existsSync(join(dirB, "mcp-tools.lock.enc"))).toBe(false);
    const b = await boot(dirB, keyringB);
    try {
      expect(b.getLearner()?.waiting).toBe(1);
    } finally {
      await b.stop();
    }
  }, 60_000);
});
