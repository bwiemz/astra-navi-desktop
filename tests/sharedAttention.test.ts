import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window, type HTMLButtonElement, type HTMLElement } from "happy-dom";
import { afterEach, describe, expect, it } from "vitest";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import {
  discoverUnrealProjectsInRoots,
  parseUnrealEditorWindowTitle,
  SharedAttention,
} from "../src/core/sharedAttention.ts";
import {
  createSharedAttentionStrip,
  type StripDocumentLike,
  type StripElementLike,
} from "../src/renderer/src/sharedAttentionStrip.ts";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe("SharedAttention (no-broad-screen-capture structured focus + pin/correct)", () => {
  it("recognizes Unreal Editor window titles and discovers matching .uproject files inside allowed workspaces", async () => {
    const ws = await makeTempDir("astra-shared-attn-");
    const projDir = join(ws, "MyGame");
    await mkdir(join(projDir, "Source", "MyGame"), { recursive: true });
    const uproject = join(projDir, "MyGame.uproject");
    const cppFile = join(projDir, "Source", "MyGame", "PlayerHealth.cpp");
    await writeFile(uproject, JSON.stringify({ FileVersion: 3 }), "utf8");
    await writeFile(cppFile, "void UPlayerHealth::TakeDamage() {}\n", "utf8");

    expect(parseUnrealEditorWindowTitle("UnrealEditor", "MyGame - Unreal Editor")).toBe("MyGame");
    expect(parseUnrealEditorWindowTitle("UnrealEditor", "Map01 - MyGame (64-bit/SM6) - Unreal Editor")).toBe("MyGame");
    expect(parseUnrealEditorWindowTitle("UnrealEditor", "Unreal Editor - MyGame")).toBe("MyGame");
    expect(discoverUnrealProjectsInRoots([ws])).toEqual([uproject]);

    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    attn.observeIdeCursor({
      file: cppFile,
      languageId: "cpp",
      line: 42,
      column: 9,
      lineText: "Health -= Damage;",
      selection: "",
      symbol: {
        name: "UPlayerHealth::TakeDamage",
        kind: "method",
        range: { startLine: 40, startColumn: 1, endLine: 48, endColumn: 2 },
      },
    });
    attn.observeActiveWindow({
      app: "UnrealEditor",
      title: "MyGame - Unreal Editor",
      windowId: "win-ue-1",
    });

    const resolved = attn.resolveDeicticThis("what failed in this project?");
    expect(resolved.resolved).toBe(true);
    expect(resolved.deictic).toBe(true);
    expect(resolved.target?.kind).toBe("unreal_project");
    expect(resolved.target?.projectPath).toBe(uproject);
    expect(resolved.summary).toContain("MyGame.uproject");
    expect(resolved.summary).toContain("Unreal Editor");
    expect(resolved.summary).toContain("Source/MyGame/PlayerHealth.cpp:42");
  });

  it("aggregates IDE selections, browser tabs, and generic windows while filtering out private/excluded items", async () => {
    const ws = await makeTempDir("astra-shared-attn-priv-");
    const srcFile = join(ws, "damage.ts");
    await writeFile(srcFile, "export const dmg = 42;\n", "utf8");

    const policy = new ExclusionPolicy({ home: ws, workspace: ws, dataDir: join(ws, "data") });
    const attn = new SharedAttention({
      allowedWorkspaces: [ws],
      exclusionPolicy: () => policy,
      ownPid: 99999,
    });

    // Own window ignored
    expect(attn.observeActiveWindow({ app: "astra-navi", title: "Astra", pid: 99999 })).toBeNull();
    // Password manager ignored
    expect(attn.observeActiveWindow({ app: "keepassxc", title: "Vault.kdbx" })).toBeNull();
    // Incognito browser tab ignored
    expect(
      attn.observeBrowserTab({
        title: "Secret Research",
        url: "https://example.org",
        incognito: true,
      }),
    ).toBeNull();
    // Banking URL ignored
    expect(
      attn.observeBrowserTab({
        title: "Chase Online Banking",
        url: "https://www.chase.com/accounts",
      }),
    ).toBeNull();
    // Secret .env file ignored
    expect(
      attn.observeIdeCursor({
        file: join(ws, ".env"),
        languageId: "dotenv",
        line: 1,
        column: 1,
        lineText: "API_KEY=secret",
        selection: "",
        symbol: null,
      }),
    ).toBeNull();
    expect(attn.getState().current).toBeNull();

    // Non-private browser tab works
    attn.observeBrowserTab({
      title: "Unreal Build Tool Reference",
      url: "https://dev.epicgames.com/documentation/ubt",
      app: "Firefox",
    });
    const tabRes = attn.resolveDeicticThis("summarize this tab");
    expect(tabRes.resolved).toBe(true);
    expect(tabRes.target?.kind).toBe("browser_tab");
    expect(tabRes.target?.url).toBe("https://dev.epicgames.com/documentation/ubt");

    // IDE selection works
    attn.observeIdeCursor({
      file: srcFile,
      languageId: "typescript",
      line: 1,
      column: 14,
      lineText: "export const dmg = 42;",
      selection: "dmg = 42",
      symbol: null,
    });
    const selRes = attn.resolveDeicticThis("explain this selection");
    expect(selRes.resolved).toBe(true);
    expect(selRes.target?.kind).toBe("ide_selection");
    expect(selRes.target?.selectionPreview).toBe("dmg = 42");
  });

  it("pins focus across alt-tabs, allows conversational correction before acting, and persists durably", async () => {
    const ws = await makeTempDir("astra-shared-attn-pin-");
    const projA = join(ws, "ResonantTest.uproject");
    const projB = join(ws, "MyGame.uproject");
    const cppFile = join(ws, "Source", "PlayerHealth.cpp");
    await mkdir(join(ws, "Source"), { recursive: true });
    await writeFile(projA, "{}", "utf8");
    await writeFile(projB, "{}", "utf8");
    await writeFile(cppFile, "int Health = 100;\n", "utf8");

    const stateFile = join(ws, "prefs", "shared-attention.json");
    const attn = new SharedAttention({ allowedWorkspaces: [ws], stateFilePath: stateFile });

    attn.observeActiveWindow({ app: "UnrealEditor", title: "ResonantTest - Unreal Editor" });
    attn.observeIdeCursor({
      file: cppFile,
      languageId: "cpp",
      line: 14,
      column: 5,
      lineText: "int Health = 100;",
      selection: "",
      symbol: null,
    });

    // Pin the IDE file
    const pinRes = attn.resolveDeicticThis("pin this");
    expect(pinRes.resolved).toBe(true);
    expect(pinRes.intent).toBe("pin");
    expect(pinRes.pinned).toBe(true);
    expect(pinRes.target?.file).toBe(cppFile);

    // Alt-tab to browser -> pinned target MUST stay locked!
    attn.observeBrowserTab({
      title: "Docs",
      url: "https://example.org/docs",
      app: "Firefox",
    });
    const stillPinned = attn.resolveDeicticThis("fix this error");
    expect(stillPinned.pinned).toBe(true);
    expect(stillPinned.target?.file).toBe(cppFile);
    expect(stillPinned.summary).toContain("[pinned]");

    // Conversational correction before acting: "no, look at MyGame.uproject"
    const corrRes = attn.resolveDeicticThis("no, look at MyGame.uproject");
    expect(corrRes.resolved).toBe(true);
    expect(corrRes.intent).toBe("correct");
    expect(corrRes.target?.kind).toBe("unreal_project");
    expect(corrRes.target?.projectPath).toBe(projB);
    expect(corrRes.pinned).toBe(true);

    // Verify durable persistence via writeFileDurably
    await attn.save();
    expect(existsSync(stateFile)).toBe(true);
    const reloaded = new SharedAttention({ allowedWorkspaces: [ws], stateFilePath: stateFile });
    await reloaded.load();
    expect(reloaded.getState().pinnedTarget?.projectPath).toBe(projB);

    // Unpin resumes live window tracking
    const unpinRes = attn.resolveDeicticThis("unpin");
    expect(unpinRes.intent).toBe("unpin");
    expect(unpinRes.pinned).toBe(false);
    attn.observeActiveWindow({ app: "Terminal", title: "bash" });
    expect(attn.getState().current?.app).toBe("Terminal");
    await attn.save();
  });

  it("renders SharedAttentionStrip with live Pin/Unpin and Switch/Correct buttons (zero innerHTML)", () => {
    const win = new Window();
    const doc = win.document as unknown as StripDocumentLike;
    const rawContainer = win.document.createElement("div");
    win.document.body.appendChild(rawContainer);
    const container = rawContainer as unknown as StripElementLike;

    const attn = new SharedAttention();
    attn.observeActiveWindow({ app: "UnrealEditor", title: "ResonantTest - Unreal Editor" });
    attn.observeBrowserTab({
      title: "UE5 Docs",
      url: "https://dev.epicgames.com",
      app: "Firefox",
    });

    const strip = createSharedAttentionStrip(
      container,
      {
        onPin: (id) => {
          attn.pinTarget(id);
          strip.update(attn.getState());
        },
        onUnpin: () => {
          attn.unpinTarget();
          strip.update(attn.getState());
        },
        onSelectCandidate: (id) => {
          attn.correctTarget(id, { pin: true });
          strip.update(attn.getState());
        },
      },
      doc,
    );

    strip.update(attn.getState());
    const root = win.document.querySelector(".shared-attention-strip") as HTMLElement;
    expect(root.dataset["kind"]).toBe("browser_tab");
    expect(root.dataset["pinned"]).toBe("false");

    // Click Pin
    const pinBtn = win.document.querySelector(".shared-attention-pin-btn") as HTMLButtonElement;
    pinBtn.click();
    expect(attn.getState().pinnedTarget?.kind).toBe("browser_tab");
    expect(root.dataset["pinned"]).toBe("true");
    expect(pinBtn.textContent).toBe("Unpin");

    // Open Switch picker and click Unreal project candidate
    const switchBtn = win.document.querySelector(".shared-attention-switch-btn") as HTMLButtonElement;
    switchBtn.click();
    const candidates = [...win.document.querySelectorAll(".shared-attention-candidate")] as HTMLButtonElement[];
    const ueBtn = candidates.find((b) => b.dataset["kind"] === "unreal_project");
    expect(ueBtn).toBeDefined();
    ueBtn?.click();

    expect(attn.getState().current?.kind).toBe("unreal_project");
    expect(root.dataset["kind"]).toBe("unreal_project");
    expect(root.dataset["pinned"]).toBe("true");

    strip.dispose();
    void win.close();
  });
});
