import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatHistoryItem } from "node-llama-cpp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Brain } from "../src/core/brain.ts";
import { CompanionStateStore } from "../src/core/companionState.ts";
import { ConfigStore } from "../src/core/config.ts";
import {
  hitTestFromLayout,
  parseAtspiWindowsJson,
  parseHyprlandClientsJson,
} from "../src/core/desktop.ts";
import { createDesktopTools } from "../src/core/desktopTools.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import type { LocalEngine } from "../src/core/engine.ts";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { Learner } from "../src/core/learner.ts";
import { MemoryStore } from "../src/core/memory.ts";
import {
  checkCommandAgainstConstraints,
  checkFileMutationAgainstConstraints,
  extractMissionConstraints,
} from "../src/core/missionConstraints.ts";
import { ExclusionBlockedError, toolVerdict, type PolicyContext } from "../src/core/permissions.ts";
import { SealedDocument } from "../src/core/sealedFile.ts";
import type { ShadowIfcTracker } from "../src/core/shadowIfc.ts";
import type { ToolHost } from "../src/core/agentTools.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeToolHost(workspace: string, exclusionPolicy?: ExclusionPolicy): ToolHost {
  return {
    policy: () => ({ workspace, home: workspace, exclusionPolicy }),
    memory: undefined as never,
    exclusionPolicy,
    learnAddresses: () => undefined,
    noteOutsideText: () => undefined,
    noteChange: () => undefined,
    ask: async () => true,
    activity: () => undefined,
    ran: () => undefined,
    step: () => 0,
    signal: () => new AbortController().signal,
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(
        () => undefined,
      );
    }
  }
});

describe("Wave 2 hardening: exclusions, erasure hidden notes & busy journal, Hyprland/GNOME workspaces, goal constraints & helper taint", () => {
  it("2.1: blocks git log -p, deep/large/mid-wildcard exclusions, and all excluded-site CLI/connector shapes without false-blocking ordinary work", async () => {
    const ws = await makeTempDir("astra-w2-excl-");
    mkdirSync(join(ws, "taxes"), { recursive: true });
    mkdirSync(join(ws, "app"), { recursive: true });
    writeFileSync(join(ws, "taxes", "return.txt"), "secret\n", "utf8");
    writeFileSync(join(ws, "app", "index.ts"), "// TODO: cleanup\n", "utf8");
    // Git has the folder, in a commit and changed since: without a repository it shows nothing.
    for (const args of [
      ["init", "-q"],
      ["add", "."],
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "first"],
    ]) {
      execFileSync("git", args, { cwd: ws, stdio: "ignore" });
    }
    writeFileSync(join(ws, "taxes", "return.txt"), "secret two\n", "utf8");

    const basePolicy = new ExclusionPolicy({
      home: ws,
      workspace: ws,
      paths: ["taxes/**"],
    });
    const ctx: PolicyContext = { home: ws, workspace: ws, exclusionPolicy: basePolicy };

    // 1. `git log -p` (and `git show`, `git diff`) MUST be refused and name the excluded pattern (not workspace root).
    try {
      await toolVerdict("run_command", { command: "git log -p" }, ctx);
      expect.unreachable("Expected git log -p to throw ExclusionBlockedError");
    } catch (err) {
      expect(err).toBeInstanceOf(ExclusionBlockedError);
      const blocked = err as ExclusionBlockedError;
      expect(blocked.target).toBe("taxes/**");
      expect(blocked.message).toContain("taxes/**");
    }
    await expect(toolVerdict("run_command", { command: "git diff" }, ctx)).rejects.toThrow(
      ExclusionBlockedError,
    );
    await expect(toolVerdict("run_command", { command: "git show HEAD" }, ctx)).rejects.toThrow(
      ExclusionBlockedError,
    );

    // 2. Ordinary work MUST NOT be refused when `taxes/**` lives inside the workspace.
    for (const cmd of [
      "git log | rg fix",
      "npm test 2>&1 | rg fail",
      "du -sh .",
      "cd app && grep -rn TODO .",
    ]) {
      const verdict = await toolVerdict("run_command", { command: cmd }, ctx);
      expect(["allow", "ask"], `command wrongly refused: ${cmd}`).toContain(verdict.decision);
    }

    // 3. Deep `**/taxes/**` (>5 levels deep) MUST be blocked.
    const deepWs = await makeTempDir("astra-w2-deep-");
    const deepTaxes = join(deepWs, "a", "b", "c", "d", "e", "f", "g", "taxes");
    mkdirSync(deepTaxes, { recursive: true });
    writeFileSync(join(deepTaxes, "2026.txt"), "deep secret\n", "utf8");
    const deepPolicy = new ExclusionPolicy({ home: deepWs, workspace: deepWs, paths: ["**/taxes/**"] });
    await expect(
      toolVerdict(
        "run_command",
        { command: "grep -r secret ." },
        { home: deepWs, workspace: deepWs, exclusionPolicy: deepPolicy },
      ),
    ).rejects.toThrow(ExclusionBlockedError);

    // 4. `**/2026.txt` inside a directory with >500 entries MUST be blocked.
    const bigWs = await makeTempDir("astra-w2-big-");
    mkdirSync(join(bigWs, "z-last"), { recursive: true });
    for (let i = 0; i < 550; i += 1) {
      writeFileSync(join(bigWs, `file-${String(i).padStart(4, "0")}.txt`), "ok\n", "utf8");
    }
    writeFileSync(join(bigWs, "z-last", "2026.txt"), "tax file\n", "utf8");
    const bigPolicy = new ExclusionPolicy({ home: bigWs, workspace: bigWs, paths: ["**/2026.txt"] });
    await expect(
      toolVerdict(
        "run_command",
        { command: "rg secret ." },
        { home: bigWs, workspace: bigWs, exclusionPolicy: bigPolicy },
      ),
    ).rejects.toThrow(ExclusionBlockedError);

    // 5. Mid-path wildcard `~/clients/*/private/**` MUST block `grep -r secret ~/clients/acme`.
    const midHome = await makeTempDir("astra-w2-mid-");
    mkdirSync(join(midHome, "clients", "acme", "private"), { recursive: true });
    mkdirSync(join(midHome, "clients", "public-only"), { recursive: true });
    writeFileSync(join(midHome, "clients", "acme", "private", "doc.txt"), "secret\n", "utf8");
    writeFileSync(join(midHome, "clients", "public-only", "readme.txt"), "hello\n", "utf8");
    const midPolicy = new ExclusionPolicy({
      home: midHome,
      workspace: midHome,
      paths: ["~/clients/*/private/**"],
    });
    const midCtx: PolicyContext = { home: midHome, workspace: midHome, exclusionPolicy: midPolicy };
    await expect(
      toolVerdict("run_command", { command: "grep -r secret ~/clients/acme" }, midCtx),
    ).rejects.toThrow(ExclusionBlockedError);
    // Unrelated client folder without private/ is NOT false-refused.
    const benignClient = await toolVerdict(
      "run_command",
      { command: "grep -r hello ~/clients/public-only" },
      midCtx,
    );
    expect(["allow", "ask"]).toContain(benignClient.decision);

    // 6. Excluded sites via browsers, openers, curl.exe, git clone, shell vars, and connector page_url MUST refuse (ExclusionBlockedError).
    for (const cmd of [
      "google-chrome-stable https://www.paypal.com/myaccount",
      "microsoft-edge https://www.paypal.com/myaccount",
      "gio open https://www.paypal.com/myaccount",
      "curl.exe https://www.paypal.com/myaccount",
      "git clone https://www.paypal.com/org/repo.git",
      "U=https://www.paypal.com/myaccount; curl $U",
      'export U="https://www.paypal.com/myaccount" && curl "$U"',
    ]) {
      await expect(
        toolVerdict("run_command", { command: cmd }, ctx),
        `expected ExclusionBlockedError for: ${cmd}`,
      ).rejects.toThrow(ExclusionBlockedError);
    }

    await expect(
      toolVerdict("mcp:browser.open", { page_url: "https://www.paypal.com/myaccount" }, ctx),
    ).rejects.toThrow(ExclusionBlockedError);
  });

  it("2.2: erases hidden [rapport] topic copies from disk and model history, and reports busy journal.enc honestly", async () => {
    const dir = await makeTempDir("astra-w2-erase-");
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "w2-erase-passphrase" });
    const config = new ConfigStore(join(dir, "config.json"));
    const memory = new MemoryStore(join(dir, "memory.json"), undefined, { encryptedStore: enc });
    const companion = new CompanionStateStore(join(dir, "companion-state.json"), {
      encryptedStore: enc,
    });
    await companion.load();
    await companion.update({
      recentTopic: "Marten Holt is diabetic",
      readOutsideText: false,
      turnOfferedMcp: false,
      visualTaint: false,
    });

    const rapportLine = companion.formatRapportAside({ consumeJoke: false }).line;
    expect(rapportLine).toContain("Marten Holt is diabetic");

    // Seed real conversation history containing Turn 1 ("Marten Holt is diabetic") and Turn 2
    // ("How long to boil an egg?") with the hidden `[rapport]` prior-topic note attached.
    let liveHistory: ChatHistoryItem[] = [
      { type: "system", text: "You are Astra." },
      { type: "user", text: "[ship's clock] Tuesday 09:00\nMarten Holt is diabetic" },
      { type: "model", response: ["Understood, noted."] },
      {
        type: "user",
        text: `[ship's clock] Tuesday 09:05\n${rapportLine}\nHow long should I boil an egg?`,
      },
      { type: "model", response: ["About six to ten minutes."] },
    ];
    const engine = {
      getHistory: () => structuredClone(liveHistory),
      setHistory: (items: ChatHistoryItem[]) => {
        liveHistory = structuredClone(items);
      },
      refresh: () => undefined,
      isSessionLocalOnly: () => false,
    } as unknown as LocalEngine;

    const historyFile = join(dir, "conversation.json");
    const brain = new Brain({
      config,
      memory,
      environment: {
        userName: "owner",
        home: dir,
        workspace: dir,
        osName: "Linux",
        desktop: "kde",
        commands: new Set(),
      },
      engine,
      historyFile,
      encryptedStore: enc,
      emit: () => undefined,
    });
    await brain.saveHistory();
    await (brain as unknown as { saveChain: Promise<void> }).saveChain;

    // Erase "Marten Holt" across conversation + companion state.
    const convRes = await brain.purgeConversationForErasure(["Marten Holt"]);
    const compRes = await companion.purgeForErasure(["Marten Holt"]);
    expect(convRes.executed).toBe(true);
    expect(convRes.residualCount).toBe(0);
    expect(compRes.executed).toBe(true);
    expect(compRes.residualCount).toBe(0);

    // ZERO occurrences left in what the model sees (liveHistory), while Turn 2 itself survives cleanly!
    const liveStr = JSON.stringify(liveHistory);
    expect(liveStr).not.toContain("Marten");
    expect(liveStr).not.toContain("diabetic");
    expect(liveStr).toContain("boil an egg");

    // ZERO occurrences left on disk in conversation.enc!
    const convDoc = new SealedDocument(historyFile, enc, "conversation.enc");
    const diskConv = await convDoc.read();
    expect(diskConv ?? "").not.toContain("Marten");
    expect(diskConv ?? "").not.toContain("diabetic");
    expect(diskConv ?? "").toContain("boil an egg");

    // Part B: If journal.enc is busy at startup, Learner.purgeJournalForErasure MUST report executed:false (NOT done!)
    const journalFile = join(dir, "journal.json");
    const seedJournal = new SealedDocument(journalFile, enc, "journal.enc");
    await seedJournal.write(
      JSON.stringify({
        version: 1,
        turns: [
          {
            at: "2026-12-23T10:00:00.000Z",
            said: "Marten Holt is diabetic",
            reply: "Got it.",
            did: [],
          },
        ],
      }),
    );

    let journalLocked = true;
    const origRead = SealedDocument.prototype.read;
    vi.spyOn(SealedDocument.prototype, "read").mockImplementation(async function (this: SealedDocument) {
      if (this.sealedName === "journal.enc" && journalLocked) {
        const err = Object.assign(new Error("EBUSY: busy"), { code: "EBUSY" });
        (this as unknown as { transientReadFailed: boolean }).transientReadFailed = true;
        throw err;
      }
      return origRead.call(this);
    });

    const learner = new Learner({
      journalFile,
      encryptedStore: enc,
      memory,
      recall: { relevant: async () => [], closest: async () => null } as never,
      ask: async () => null,
      quietMs: 60_000,
    });
    await learner.load();

    // While journal.enc is still busy, erase MUST NOT report done!
    const lockedRes = await learner.purgeJournalForErasure(["Marten Holt"]);
    expect(lockedRes.executed).toBe(false);
    expect(lockedRes.residualCount).toBeGreaterThan(0);

    // Once the lock clears, re-running erase purges the on-disk journal cleanly and confirms 0 residual.
    journalLocked = false;
    const unlockedRes = await learner.purgeJournalForErasure(["Marten Holt"]);
    expect(unlockedRes.executed).toBe(true);
    expect(unlockedRes.purgedCount).toBeGreaterThanOrEqual(1);
    expect(unlockedRes.residualCount).toBe(0);
    const afterJournal = await seedJournal.read();
    expect(afterJournal ?? "").not.toContain("Marten");
    await learner.dispose();
  });

  it("2.3: ignores off-workspace Hyprland windows for masks and clicks and resolves GNOME/unreliable-order clicks without list-order flips", async () => {
    const ws = await makeTempDir("astra-w2-ws-");

    // Hyprland: Code on workspace 1 (active), KeePassXC on workspace 2 (hidden/other workspace!).
    const hyprLayout = parseHyprlandClientsJson(
      JSON.stringify([
        {
          address: "0x2001",
          at: [0, 0],
          size: [1920, 1080],
          class: "Code",
          title: "app.ts - Visual Studio Code",
          pid: 101,
          workspace: { id: 1, name: "1" },
          focusHistoryID: 0,
          mapped: true,
          floating: false,
        },
        {
          address: "0x2002",
          at: [300, 200],
          size: [700, 500],
          class: "org.keepassxc.KeePassXC",
          title: "passwords.kdbx",
          pid: 102,
          workspace: { id: 2, name: "2" },
          focusHistoryID: 1,
          mapped: true,
          floating: true,
        },
      ]),
      JSON.stringify([
        {
          x: 0,
          y: 0,
          width: 1920,
          height: 1080,
          activeWorkspace: { id: 1, name: "1" },
          specialWorkspace: { id: 0, name: "" },
        },
      ]),
      "0x2001",
    );

    // Off-workspace KeePassXC stays in the list as not showing, so it can still be named.
    expect(hyprLayout.windows.map((w) => w.id)).toEqual(["0x2001", "0x2002"]);
    expect(hyprLayout.windows[1]).toMatchObject({ minimized: true, otherWorkspace: true });
    expect(hitTestFromLayout(hyprLayout, 500, 400)?.id).toBe("0x2001");

    // Screen look on workspace 1 MUST NOT mask KeePassXC from workspace 2!
    const somSpy = vi.fn(async () => ({ text: "app.ts", description: "", marks: [] }));
    const tools = createDesktopTools(makeToolHost(ws), {
      sight: { lookAtWindowWithSom: somSpy, lookAtScreen: vi.fn() } as never,
      ownApps: ["astra-navi"],
      scriptDir: ws,
      adapter: {
        windowManager: { layout: async () => hyprLayout, list: async () => hyprLayout.windows },
        accessibilityTree: { controls: async () => ({ controls: [], text: [] }) },
      } as never,
    });
    await tools["look_at_screen"]?.handler?.({} as never);
    const somArg = (somSpy.mock.calls as unknown[][])[0]?.[0] as { maskRects?: unknown[] };
    expect(somArg.maskRects).toBeUndefined();

    // GNOME AT-SPI2: background terminal listed BEFORE active Code (stackingOrderReliable: false) ->
    // click MUST hit active Code regardless of list order!
    const gnomeLayout = parseAtspiWindowsJson(
      JSON.stringify({
        width: 1920,
        height: 1080,
        windows: [
          {
            id: "atspi:10:0",
            title: "Terminal",
            app: "gnome-terminal",
            active: false,
            minimized: false,
            pid: 10,
            fullScreen: false,
            dialog: false,
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
          },
          {
            id: "atspi:20:0",
            title: "app.ts - Code",
            app: "Code",
            active: true,
            minimized: false,
            pid: 20,
            fullScreen: false,
            dialog: false,
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
          },
        ],
      }),
    );
    expect(hitTestFromLayout(gnomeLayout, 500, 400)?.id).toBe("atspi:20:0");

    // Same-workspace private window on GNOME still fails closed when covering the click spot.
    const gnomeWithPrivate = parseAtspiWindowsJson(
      JSON.stringify({
        width: 1920,
        height: 1080,
        windows: [
          {
            id: "atspi:20:0",
            title: "app.ts - Code",
            app: "Code",
            active: true,
            minimized: false,
            pid: 20,
            fullScreen: false,
            dialog: false,
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
          },
          {
            id: "atspi:30:0",
            title: "vault.kdbx",
            app: "KeePassXC",
            active: false,
            minimized: false,
            pid: 30,
            fullScreen: false,
            dialog: false,
            x: 200,
            y: 200,
            width: 600,
            height: 400,
          },
        ],
      }),
    );
    expect(hitTestFromLayout(gnomeWithPrivate, 400, 350)?.app).toBe("KeePassXC");
  });

  it("2.4: handles shell loops/subshells, npm install -w / npm version patch, verify offline-only mode, and preservation phrasing", () => {
    // 1. Loop + subshell bodies blocked across test, network, and package.json rules.
    const noTests = extractMissionConstraints("Do not run tests");
    expect(
      checkCommandAgainstConstraints("for d in a b; do (cd $d; npm test); done", noTests).allowed,
    ).toBe(false);

    const noNet = extractMissionConstraints("Offline-only: inspect repository");
    expect(
      checkCommandAgainstConstraints(
        "for d in a b; do (cd $d; curl https://example.com); done",
        noNet,
      ).allowed,
    ).toBe(false);

    const noEditPkg = extractMissionConstraints("Do not edit package.json");
    expect(
      checkCommandAgainstConstraints(
        "for d in a b; do (cd $d; npm install lodash); done",
        noEditPkg,
      ).allowed,
    ).toBe(false);

    // 2. `-w` names a workspace to npm and the workspace root to pnpm, so only pnpm adds `lodash`
    //    here; `npm version patch` writes package.json, and plain `npm version` prints.
    expect(checkCommandAgainstConstraints("npm install -w lodash", noEditPkg).allowed).toBe(true);
    expect(checkCommandAgainstConstraints("pnpm add -w lodash", noEditPkg).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("npm version patch", noEditPkg).allowed).toBe(false);
    expect(checkCommandAgainstConstraints("npm version", noEditPkg).allowed).toBe(true);

    // 3. "Verify offline-only mode works after npm install" allows `npm install`.
    const verifyOfflineMode = extractMissionConstraints(
      "Verify offline-only mode works after npm install",
    );
    expect(verifyOfflineMode.forbidNetwork).toBe(false);
    expect(checkCommandAgainstConstraints("npm install", verifyOfflineMode).allowed).toBe(true);

    // 4. "Make sure no changes are lost, then update notes.md" allows updating notes.md.
    const preserveChanges = extractMissionConstraints(
      "Make sure no changes are lost, then update notes.md",
    );
    expect(preserveChanges.forbidAllWrites).toBe(false);
    expect(checkFileMutationAgainstConstraints("notes.md", "edit", preserveChanges).allowed).toBe(true);
  });

  it("3.4: persists helper web-read taint across restart so ls and cat continue asking after restart", async () => {
    const dir = await makeTempDir("astra-w2-helper-taint-");
    const enc = new EncryptedStore({ dataDir: dir, passphrase: "w2-helper-taint-pass" });
    const config = new ConfigStore(join(dir, "config.json"));
    const memory = new MemoryStore(join(dir, "memory.json"), undefined, { encryptedStore: enc });
    const historyFile = join(dir, "conversation.json");

    let liveHistory: ChatHistoryItem[] = [
      { type: "system", text: "You are Astra." },
      { type: "user", text: "Have a helper summarize https://example.com" },
      { type: "model", response: ["The helper read the page and summarized it."] },
    ];
    const makeEngine = (): LocalEngine =>
      ({
        getHistory: () => structuredClone(liveHistory),
        setHistory: (items: ChatHistoryItem[]) => {
          liveHistory = structuredClone(items);
        },
        prependRecoveredLocalHistory: (items: readonly ChatHistoryItem[]) => {
          liveHistory = [...items, ...liveHistory];
          return true;
        },
        isSessionLocalOnly: () => false,
      }) as unknown as LocalEngine;

    const brain1 = new Brain({
      config,
      memory,
      environment: {
        userName: "owner",
        home: dir,
        workspace: dir,
        osName: "Linux",
        desktop: "kde",
        commands: new Set(),
      },
      engine: makeEngine(),
      historyFile,
      encryptedStore: enc,
      emit: () => undefined,
    });

    // Helper read a web page -> upward sub-worker taint propagation.
    brain1.noteSubWorkerTaint({ tainted: true, readOutsideText: true }, "scout-web");
    expect((brain1 as unknown as { readOutsideText: boolean }).readOutsideText).toBe(true);
    expect((brain1 as unknown as { externalOutsideText: boolean }).externalOutsideText).toBe(true);
    await brain1.saveHistory();
    await (brain1 as unknown as { saveChain: Promise<void> }).saveChain;

    // Restart into a brand-new Brain loading conversation.enc from disk.
    liveHistory = [];
    const brain2 = new Brain({
      config,
      memory,
      environment: {
        userName: "owner",
        home: dir,
        workspace: dir,
        osName: "Linux",
        desktop: "kde",
        commands: new Set(),
      },
      engine: makeEngine(),
      historyFile,
      encryptedStore: enc,
      emit: () => undefined,
    });
    await brain2.loadSavedConversationOnce();

    expect((brain2 as unknown as { readOutsideText: boolean }).readOutsideText).toBe(true);
    expect((brain2 as unknown as { externalOutsideText: boolean }).externalOutsideText).toBe(true);

    const shadowIfc = (brain2 as unknown as { shadowIfc: ShadowIfcTracker }).shadowIfc;
    const policy: PolicyContext = {
      workspace: dir,
      home: dir,
      privateDirs: [],
      readOutsideText: (brain2 as unknown as { readOutsideText: boolean }).readOutsideText,
      onlyLocalReadOnlyOutsideText: !(brain2 as unknown as { externalOutsideText: boolean })
        .externalOutsideText,
      shadowIfc,
      ifcEnforcementMode: "enforced",
    };

    expect((await toolVerdict("run_command", { command: "ls" }, policy)).decision).toBe("ask");
    expect((await toolVerdict("run_command", { command: "cat README.md" }, policy)).decision).toBe(
      "ask",
    );
  });
});
