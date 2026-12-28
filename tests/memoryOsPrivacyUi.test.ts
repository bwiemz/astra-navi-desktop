import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Window,
  type Document,
  type HTMLButtonElement,
  type HTMLElement,
  type HTMLInputElement,
} from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { ErasureReceiptStore } from "../src/core/erasureCascade.ts";
import { MemoryOsStore } from "../src/core/memoryOs.ts";
import { describeUncheckedCopies } from "../src/shared/erasureSurfaceSummary.ts";
import { damageSealedFile } from "./helpers/sealedAside.ts";
import type {
  AnlifeBundleBridge,
  ErasureCascadeBridge,
  ExclusionsBridge,
  MemoryOsBridge,
} from "../src/shared/v6MountedIpc.ts";

const domBuilderMod = (await import(
  join(process.cwd(), "src/renderer/src/settingsPanels/domBuilder.ts")
)) as {
  mountPanelSlot(doc: Document, slotId: string, nodes: readonly unknown[]): void;
};
const panelNodesMod = (await import(
  join(process.cwd(), "src/renderer/src/settingsPanels/memoryOsPrivacyPanel.ts")
)) as {
  MEMORY_OS_PRIVACY_NODES: readonly unknown[];
};
const panelCtrlMod = (await import(
  join(process.cwd(), "src/renderer/src/settings/memoryOsPrivacyPanel.ts")
)) as {
  mountMemoryOsPrivacyPanel(
    bridge: {
      memoryOs?: MemoryOsBridge;
      erasureCascade?: ErasureCascadeBridge;
      anlifeBundle?: AnlifeBundleBridge;
      exclusions?: ExclusionsBridge;
    },
    options?: { doc?: Document; autoLoad?: boolean },
  ): { refreshAll(): Promise<void> } | null;
};
const { mountPanelSlot } = domBuilderMod;
const { MEMORY_OS_PRIVACY_NODES } = panelNodesMod;
const { mountMemoryOsPrivacyPanel } = panelCtrlMod;

const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    },
  },
  dialog: {
    showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: undefined })),
    showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
  },
}));

const { MEMORY_OS_PRIVACY_IPC_CHANNELS, registerMemoryOsPrivacyIpc } = await import(
  "../src/main/settingsHandlers/memoryOsPrivacyIpc.ts"
);

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  ipcHandlers.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("Memory OS 6-Tier, 7-Surface Erasure & .anlife Settings IPC + UI", () => {
  it("enforces assertSettingsWindow & assertDataUnlocked, runs 7-surface erasure (0/7 residual), and round-trips .anlife", async () => {
    const dataDir = makeTmp("astra-memos-data-");
    const exportDir = makeTmp("astra-memos-export-");
    const encryptedStore = new EncryptedStore({
      dataDir,
      key: randomBytes(32),
    });
    const memoryOs = new MemoryOsStore({ encryptedStore });
    const receiptStore = new ErasureReceiptStore({ encryptedStore });

    // Seed all 6 tiers including a compartment vault entry and a canary fact to erase
    await memoryOs.upsertCoreFact({ key: "captain.editor", value: "Neovim", pinned: true });
    await memoryOs.upsertCoreFact({
      key: "canary.secret_project",
      value: "CANARY_V6_ERASE_ME_9941",
    });
    await memoryOs.addScratchpadItem({ text: "Working scratch note" });
    await memoryOs.recordEpisodicFact({
      entity: "captain",
      attribute: "current_focus",
      value: "v6.0 desktop mount",
    });
    await memoryOs.addSemanticNote({
      title: "Architecture Note",
      content: "Keep preloads self-contained CJS",
      tags: ["electron"],
    });
    await memoryOs.recordProceduralSkill({
      name: "Run Verify",
      triggerPattern: "verify build",
      steps: ["npm run typecheck", "npm run build"],
      verified: true,
    });
    await memoryOs.indexResourceArtifact({
      uriOrPath: "file:///docs/CLAIMS.md",
      title: "CLAIMS.md",
      kind: "doc",
      summary: "Project claim verification matrix",
    });
    await memoryOs.createCompartment("medical", "Private Health");
    await memoryOs.storeCompartmentSecret({
      compartmentId: "medical",
      label: "Allergy note",
      payload: { secret: "DO_NOT_LEAK_VAULT_PAYLOAD" },
    });

    let locked = false;
    const trustedEvent = { sender: { id: 100 } };
    const untrustedEvent = { sender: { id: 999 } };

    registerMemoryOsPrivacyIpc({
      assertSettingsWindow: (ev) => {
        if ((ev as { sender?: { id?: number } }).sender?.id !== 100) {
          throw new Error("Settings window only.");
        }
      },
      assertDataUnlocked: (label) => {
        if (locked) throw new Error(`Locked before ${label}`);
      },
      config: {
        value: { language: "en" } as never,
        update: vi.fn(async () => undefined as never),
      },
      getMemoryOs: () => memoryOs,
      getErasureReceiptStore: () => receiptStore,
      getEncryptedStore: () => encryptedStore,
      getDataDir: () => dataDir,
    });

    const invoke = (ch: string, ev: unknown, arg?: unknown) => {
      const fn = ipcHandlers.get(ch);
      if (!fn) throw new Error(`Missing handler for ${ch}`);
      return fn(ev, arg) as Promise<unknown>;
    };

    // 1. Untrusted sender is rejected on EVERY channel
    for (const ch of Object.values(MEMORY_OS_PRIVACY_IPC_CHANNELS)) {
      await expect(invoke(ch, untrustedEvent, {})).rejects.toThrow(/Settings window only/);
    }

    // 2. Locked vault is rejected cleanly
    locked = true;
    await expect(
      invoke(MEMORY_OS_PRIVACY_IPC_CHANNELS.memoryOsSnapshot, trustedEvent, {}),
    ).rejects.toThrow(/Locked/);
    locked = false;

    // 3. Snapshot returns all 6 tiers cleanly WITHOUT leaking decrypted vault payload
    const snap = (await invoke(
      MEMORY_OS_PRIVACY_IPC_CHANNELS.memoryOsSnapshot,
      trustedEvent,
      { limit: 20 },
    )) as Awaited<ReturnType<MemoryOsBridge["snapshot"]>>;
    expect(snap.stats.coreFactCount).toBe(2);
    expect(snap.stats.scratchpadCount).toBe(1);
    expect(snap.stats.episodicTotalCount).toBe(1);
    expect(snap.stats.semanticNoteCount).toBe(1);
    expect(snap.stats.proceduralSkillCount).toBe(1);
    expect(snap.stats.resourceArtifactCount).toBe(1);
    expect(snap.stats.activeCompartmentCount).toBe(1);
    expect(snap.stats.vaultEntryCount).toBe(1);
    expect(JSON.stringify(snap)).not.toContain("DO_NOT_LEAK_VAULT_PAYLOAD");

    // 4. 7-Surface erasure purges canary with 0/7 surfaces residual & SHA-256 verified receipt
    const erasureRes = (await invoke(
      MEMORY_OS_PRIVACY_IPC_CHANNELS.erasureCascadeRun,
      trustedEvent,
      {
        matchTokens: ["CANARY_V6_ERASE_ME_9941"],
        reason: "Automated v6.0 7-surface erasure proof",
      },
    )) as Awaited<ReturnType<ErasureCascadeBridge["run"]>>;
    expect(erasureRes.ok).toBe(true);
    if (erasureRes.ok) {
      expect(erasureRes.verified).toBe(true);
      expect(erasureRes.residualSurfaces).toBe(0);
      expect(erasureRes.totalSurfaces).toBe(7);
      expect(erasureRes.receipt.receiptHash).toMatch(/^[0-9a-f]{64}$/);
    }

    const receipts = (await invoke(
      MEMORY_OS_PRIVACY_IPC_CHANNELS.erasureReceiptsList,
      trustedEvent,
    )) as Awaited<ReturnType<ErasureCascadeBridge["listReceipts"]>>;
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.verified).toBe(true);

    // 5. .anlife export inside dataDir is refused fail-closed
    const badExport = (await invoke(MEMORY_OS_PRIVACY_IPC_CHANNELS.anlifeExport, trustedEvent, {
      passphrase: "portable-bundle-passphrase-123",
      outputPath: join(dataDir, "bad-inside-datadir.anlife"),
    })) as Awaited<ReturnType<AnlifeBundleBridge["exportBundle"]>>;
    expect(badExport.ok).toBe(false);
    if (!badExport.ok) {
      expect(badExport.error).toContain("data folder");
    }

    // 6. .anlife export + import round-trip outside dataDir succeeds and keeps erased canary gone
    const bundlePath = join(exportDir, "astra-v6-test.anlife");
    const exported = (await invoke(MEMORY_OS_PRIVACY_IPC_CHANNELS.anlifeExport, trustedEvent, {
      passphrase: "portable-bundle-passphrase-123",
      outputPath: bundlePath,
    })) as Awaited<ReturnType<AnlifeBundleBridge["exportBundle"]>>;
    expect(exported.ok).toBe(true);
    if (exported.ok) {
      expect(exported.summary.schema).toBe("astra.companion.v2");
      expect(exported.summary.counts.coreFacts).toBe(1);
      expect(exported.summary.manifestSha256).toMatch(/^[0-9a-f]{64}$/);
    }

    const imported = (await invoke(MEMORY_OS_PRIVACY_IPC_CHANNELS.anlifeImport, trustedEvent, {
      passphrase: "portable-bundle-passphrase-123",
      inputPath: bundlePath,
    })) as Awaited<ReturnType<AnlifeBundleBridge["importBundle"]>>;
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(imported.summary.importedStats.coreFactCount).toBe(1);
      expect(imported.summary.antiResurrectionDigestsCount).toBeGreaterThan(0);
    }

    // 7. Mount real Settings DOM panel in Happy-DOM and exercise clicks end-to-end
    const win = new Window();
    const doc = win.document;
    const slot = doc.createElement("div");
    slot.id = "slot-memory-os-privacy";
    doc.body.appendChild(slot);
    mountPanelSlot(doc, "slot-memory-os-privacy", MEMORY_OS_PRIVACY_NODES);

    const bridge = {
      memoryOs: {
        snapshot: (opts?: { limit?: number; compartmentId?: string }) =>
          invoke(MEMORY_OS_PRIVACY_IPC_CHANNELS.memoryOsSnapshot, trustedEvent, opts) as ReturnType<
            MemoryOsBridge["snapshot"]
          >,
        queryTimeline: (opts?: Record<string, unknown>) =>
          invoke(
            MEMORY_OS_PRIVACY_IPC_CHANNELS.memoryOsQueryTimeline,
            trustedEvent,
            opts,
          ) as ReturnType<MemoryOsBridge["queryTimeline"]>,
        addFact: (input: Parameters<MemoryOsBridge["addFact"]>[0]) =>
          invoke(MEMORY_OS_PRIVACY_IPC_CHANNELS.memoryOsAddFact, trustedEvent, input) as ReturnType<
            MemoryOsBridge["addFact"]
          >,
      },
      erasureCascade: {
        preview: (input: Parameters<ErasureCascadeBridge["preview"]>[0]) =>
          invoke(
            MEMORY_OS_PRIVACY_IPC_CHANNELS.erasureCascadePreview,
            trustedEvent,
            input,
          ) as ReturnType<ErasureCascadeBridge["preview"]>,
        run: (input: Parameters<ErasureCascadeBridge["run"]>[0]) =>
          invoke(
            MEMORY_OS_PRIVACY_IPC_CHANNELS.erasureCascadeRun,
            trustedEvent,
            input,
          ) as ReturnType<ErasureCascadeBridge["run"]>,
        listReceipts: () =>
          invoke(
            MEMORY_OS_PRIVACY_IPC_CHANNELS.erasureReceiptsList,
            trustedEvent,
          ) as ReturnType<ErasureCascadeBridge["listReceipts"]>,
      },
      anlifeBundle: {
        exportBundle: (input: Parameters<AnlifeBundleBridge["exportBundle"]>[0]) =>
          invoke(MEMORY_OS_PRIVACY_IPC_CHANNELS.anlifeExport, trustedEvent, input) as ReturnType<
            AnlifeBundleBridge["exportBundle"]
          >,
        importBundle: (input: Parameters<AnlifeBundleBridge["importBundle"]>[0]) =>
          invoke(MEMORY_OS_PRIVACY_IPC_CHANNELS.anlifeImport, trustedEvent, input) as ReturnType<
            AnlifeBundleBridge["importBundle"]
          >,
      },
    };

    const panel = mountMemoryOsPrivacyPanel(bridge, { doc, autoLoad: false });
    expect(panel).not.toBeNull();
    await panel?.refreshAll();

    expect(doc.getElementById("memos-count-tier1-core")?.textContent).toBe("2");
    expect(doc.getElementById("memos-count-tier6-vault")?.textContent).toBe("1");
    expect(doc.getElementById("erasure-receipt-list")?.textContent).toContain("SHA-256 Verified");

    const waitFor = async (check: () => boolean, label: string, timeoutMs = 15_000): Promise<void> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (check()) return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
    };

    // Add a fact via UI click
    (doc.getElementById("memos-add-key") as HTMLInputElement).value = "ui.canary";
    (doc.getElementById("memos-add-value") as HTMLInputElement).value = "UI_CANARY_TOKEN_771";
    (doc.getElementById("memos-add-submit") as HTMLButtonElement).click();
    await waitFor(
      () => Boolean(doc.getElementById("memos-add-feedback")?.textContent?.includes("Saved")),
      "memos-add-feedback Saved",
    );
    expect(doc.getElementById("memos-add-feedback")?.textContent).toContain("Saved");

    // Preview then cancel keeps the UI canary intact; confirming erases it.
    (doc.getElementById("erasure-target-query") as HTMLInputElement).value = "UI_CANARY_TOKEN_771";
    (doc.getElementById("erasure-run-btn") as HTMLButtonElement).click();
    await waitFor(
      () =>
        Boolean(
          doc.getElementById("erasure-preview-summary")?.textContent?.includes("1 Memory OS node(s)"),
        ),
      "erasure-preview-summary shows match count",
    );
    expect((doc.getElementById("erasure-preview-box") as HTMLElement).hidden).toBe(false);
    (doc.getElementById("erasure-cancel-btn") as HTMLButtonElement).click();
    expect(doc.getElementById("erasure-status-line")?.textContent).toContain("nothing was deleted");
    expect((doc.getElementById("erasure-preview-box") as HTMLElement).hidden).toBe(true);

    // Re-preview and confirm erasure
    (doc.getElementById("erasure-run-btn") as HTMLButtonElement).click();
    await waitFor(
      () => Boolean(doc.getElementById("erasure-preview-summary")?.textContent?.includes("Confirm")),
      "erasure-preview-summary ready for confirm",
    );
    (doc.getElementById("erasure-confirm-btn") as HTMLButtonElement).click();
    await waitFor(
      () =>
        Boolean(
          doc.getElementById("erasure-status-line")?.textContent?.includes("0/7 surfaces residual"),
        ),
      "erasure-status-line 0/7 residual",
    );
    expect(doc.getElementById("erasure-status-line")?.textContent).toContain(
      "0/7 surfaces residual",
    );
    expect(doc.getElementById("erasure-status-line")?.textContent).toContain("SHA-256 verified");

    // Export .anlife via UI click (scrypt KDF can exceed 150ms on slower CI CPUs — poll cleanly)
    const uiBundlePath = join(exportDir, "ui-roundtrip.anlife");
    (doc.getElementById("anlife-passphrase") as HTMLInputElement).value =
      "ui-passphrase-secure-99";
    (doc.getElementById("anlife-file-path") as HTMLInputElement).value = uiBundlePath;
    (doc.getElementById("anlife-export-btn") as HTMLButtonElement).click();
    await waitFor(
      () =>
        Boolean(
          doc.getElementById("anlife-status-line")?.textContent?.includes("Exported astra.companion.v2"),
        ),
      "anlife-status-line Exported",
    );
    expect(doc.getElementById("anlife-status-line")?.textContent).toContain("astra.companion.v2");

    // Import .anlife via UI click
    (doc.getElementById("anlife-import-btn") as HTMLButtonElement).click();
    await waitFor(
      () =>
        Boolean(
          doc.getElementById("anlife-status-line")?.textContent?.includes("Imported astra.companion.v2"),
        ),
      "anlife-status-line Imported",
    );
    expect(doc.getElementById("anlife-status-line")?.textContent).toContain("Imported");
  });

  it("shows the start of a long built-in list, and every site of the user's own rule", async () => {
    const doc = new Window().document;
    const slot = doc.createElement("div");
    slot.id = "slot-memory-os-privacy";
    doc.body.appendChild(slot);
    mountPanelSlot(doc, "slot-memory-os-privacy", MEMORY_OS_PRIVACY_NODES);
    const sites = Array.from({ length: 30 }, (_, i) => `site${i}.example`);
    const rule = { apps: [], urls: sites, paths: [], createdAt: "", locked: false, reason: "" };
    const rules = [
      { ...rule, id: "banks", locked: true },
      { ...rule, id: "own" },
    ];
    const answer = async () => ({ ok: true as const, rules });
    const exclusions: ExclusionsBridge = { list: answer, add: answer, remove: answer };
    const memoryOs = {} as MemoryOsBridge;
    const erasureCascade = {} as ErasureCascadeBridge;
    const anlifeBundle = {} as AnlifeBundleBridge;
    mountMemoryOsPrivacyPanel(
      { memoryOs, erasureCascade, anlifeBundle, exclusions },
      { doc, autoLoad: false },
    );
    // Adding a rule shows the list anew.
    (doc.getElementById("exclusion-url-input") as HTMLInputElement).value = "site0.example";
    (doc.getElementById("exclusion-add-btn") as HTMLButtonElement).click();
    await vi.waitFor(() => {
      expect(doc.querySelectorAll("#exclusion-rules-list li")).toHaveLength(2);
    });
    const [banks, own] = [...doc.querySelectorAll("#exclusion-rules-list li")];
    expect(banks?.textContent).toContain("site19.example and 10 more");
    expect(banks?.textContent).not.toContain("site20.example");
    expect(own?.textContent).toContain("site29.example");
  });

  it("says that a damaged copy could not be checked, and what deletes it, until it is gone", async () => {
    const dataDir = makeTmp("astra-memos-damaged-");
    const encryptedStore = new EncryptedStore({ dataDir, key: randomBytes(32) });
    const memoryOs = new MemoryOsStore({ encryptedStore });
    const receiptStore = new ErasureReceiptStore({ encryptedStore });
    await encryptedStore.writeEncrypted(
      "journal.enc",
      JSON.stringify({ version: 1, turns: [{ said: "Marten Holt is diabetic" }] }),
    );
    damageSealedFile(dataDir, "journal.enc");
    registerMemoryOsPrivacyIpc({
      config: {} as never,
      assertSettingsWindow: () => undefined,
      assertDataUnlocked: () => undefined,
      getDataDir: () => dataDir,
      getMemoryOs: () => memoryOs,
      getErasureReceiptStore: () => receiptStore,
      getEncryptedStore: () => encryptedStore,
    });
    const call = async (channel: string, input?: unknown): Promise<never> =>
      (await ipcHandlers.get(channel)?.({}, input)) as never;

    const doc = new Window().document;
    const slot = doc.createElement("div");
    slot.id = "slot-memory-os-privacy";
    doc.body.appendChild(slot);
    mountPanelSlot(doc, "slot-memory-os-privacy", MEMORY_OS_PRIVACY_NODES);
    let ran: Awaited<ReturnType<ErasureCascadeBridge["run"]>> | null = null;
    mountMemoryOsPrivacyPanel(
      {
        memoryOs: {
          snapshot: () => call(MEMORY_OS_PRIVACY_IPC_CHANNELS.memoryOsSnapshot),
          queryTimeline: () => call(MEMORY_OS_PRIVACY_IPC_CHANNELS.memoryOsQueryTimeline),
          addFact: () => Promise.reject(new Error("not used")),
        },
        erasureCascade: {
          preview: (input) => call(MEMORY_OS_PRIVACY_IPC_CHANNELS.erasureCascadePreview, input),
          run: async (input) =>
            (ran = await call(MEMORY_OS_PRIVACY_IPC_CHANNELS.erasureCascadeRun, input)),
          listReceipts: () => call(MEMORY_OS_PRIVACY_IPC_CHANNELS.erasureReceiptsList),
        },
        anlifeBundle: {
          exportBundle: () => Promise.reject(new Error("not used")),
          importBundle: () => Promise.reject(new Error("not used")),
        },
      },
      { doc, autoLoad: false },
    );
    const eraseHim = async (): Promise<string> => {
      const status = (): string => doc.getElementById("erasure-status-line")?.textContent ?? "";
      (doc.getElementById("erasure-target-query") as HTMLInputElement).value = "Marten Holt";
      (doc.getElementById("erasure-run-btn") as HTMLButtonElement).click();
      await vi.waitFor(() => expect(status()).toContain("Preview ready"), 15_000);
      (doc.getElementById("erasure-confirm-btn") as HTMLButtonElement).click();
      await vi.waitFor(() => expect(status()).toContain("Receipt"), 15_000);
      return status();
    };

    expect(await eraseHim()).toMatch(
      /^Erased, but not everything could be checked\. A damaged copy of the journal does not open and could not be checked\. "Forget all past conversations" deletes it\. \(Receipt /,
    );
    expect(ran).toMatchObject({
      complete: false,
      verified: true,
      incompleteSurfaces: [],
      receipt: {
        surfaces: {
          journal: { executed: true, purgedCount: 0, residualCount: 1, uncheckedCopies: 1 },
          liveConversation: { executed: true, purgedCount: 0, residualCount: 0 },
        },
      },
    });

    for (const name of readdirSync(dataDir)) {
      if (name.startsWith("journal.enc")) rmSync(join(dataDir, name));
    }
    expect(await eraseHim()).toContain("0/7 surfaces residual");
    expect(ran).toMatchObject({ complete: true });

    // A name that cannot be looked for is not said to be erased, neither before nor after.
    await memoryOs.upsertCoreFact({ key: "brother", value: "Bo rides a horse", pinned: false });
    (doc.getElementById("erasure-target-query") as HTMLInputElement).value = "Bo";
    (doc.getElementById("erasure-run-btn") as HTMLButtonElement).click();
    const status = (): string => doc.getElementById("erasure-status-line")?.textContent ?? "";
    await vi.waitFor(() => expect(status()).toContain("too short to look for"), 15_000);
    expect(status()).toContain('"Bo" is too short to look for, so nothing was erased.');
    expect((doc.getElementById("erasure-preview-box") as HTMLElement | null)?.hidden).toBe(true);
    expect(
      await call(MEMORY_OS_PRIVACY_IPC_CHANNELS.erasureCascadeRun, { matchTokens: ["Marten", "Bo"] }),
    ).toMatchObject({ ok: false, error: expect.stringContaining('"Bo" is too short') });

    // What only begins like the name is another word, and no reason to try again.
    await memoryOs.upsertCoreFact({ key: "work", value: "The Annual report is due", pinned: false });
    await memoryOs.upsertCoreFact({ key: "sister", value: "Ann rides a bike", pinned: false });
    expect(
      await call(MEMORY_OS_PRIVACY_IPC_CHANNELS.erasureCascadeRun, { matchTokens: ["Ann"] }),
    ).toMatchObject({ ok: true, complete: true, residualSurfaces: 0 });
    const kept = JSON.stringify(await memoryOs.getInspectionSnapshot({ limit: 25 }));
    expect(kept).toContain("Annual report");
    expect(kept).not.toContain("Ann rides");
  });
});

describe("what an erase says of damaged copies it could not look through", () => {
  const unchecked = (uncheckedCopies: number) => ({ executed: true, uncheckedCopies });

  it("names where they are, and how to delete them", () => {
    expect(describeUncheckedCopies({ companionState: unchecked(1), journal: { executed: true } })).toBe(
      'A damaged copy of the companion state does not open and could not be checked. "Forget all past conversations" deletes it.',
    );
    expect(describeUncheckedCopies({ journal: unchecked(2), liveConversation: unchecked(1) })).toBe(
      '3 damaged copies (conversation history, journal) do not open and could not be checked. "Forget all past conversations" deletes them.',
    );
  });

  it("says nothing when there are none, whatever else was not erased", () => {
    for (const surfaces of [{}, { journal: { executed: true } }, { journal: { executed: false } }]) {
      expect(describeUncheckedCopies(surfaces)).toBeNull();
    }
  });
});
