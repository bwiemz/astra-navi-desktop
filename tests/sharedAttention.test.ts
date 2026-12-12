import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { resolveCanonicalPathSync } from "../src/core/ideBridge.ts";
import {
  buildProjectAmbiguity,
  discoverUnrealProjectsInRoots,
  parseUnrealEditorWindowTitle,
  PROJECT_QUESTION_LIFETIME_MS,
  SharedAttention,
  type SharedAttentionOptions,
} from "../src/core/sharedAttention.ts";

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

/**
 * Shared Attention keeping its state in a file under the test's folder. A pin, a correction and an
 * unpin each start a save nobody waits for, so a test can end with one under way; its folder is
 * removed only once that save is done. Removed under it, the save failed on a Windows PC (its
 * beside file went before the rename), and here the removal fails instead.
 */
function savingAttention(options: SharedAttentionOptions): SharedAttention {
  const attn = new SharedAttention(options);
  cleanups.push(() => attn.whenSaved());
  return attn;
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
    expect(
      parseUnrealEditorWindowTitle("UnrealEditor", "Map01 - MyGame (64-bit/SM6) - Unreal Editor"),
    ).toBe("MyGame");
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
    const attn = savingAttention({ allowedWorkspaces: [ws], stateFilePath: stateFile });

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
    const reloaded = savingAttention({ allowedWorkspaces: [ws], stateFilePath: stateFile });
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

  it("whenSaved settles once the save a pin started is written, without saving again", async () => {
    const ws = await makeTempDir("astra-shared-attn-saved-");
    const proj = join(ws, "Comet.uproject");
    await writeFile(proj, "{}", "utf8");
    const stateFile = join(ws, "prefs", "shared-attention.json");
    const attn = savingAttention({ allowedWorkspaces: [ws], stateFilePath: stateFile });
    await attn.whenSaved();
    expect(existsSync(stateFile)).toBe(false);

    expect(attn.resolveDeicticThis("pin this").pinned).toBe(true);
    await attn.whenSaved();
    expect(existsSync(stateFile)).toBe(true);
    const reloaded = savingAttention({ allowedWorkspaces: [ws], stateFilePath: stateFile });
    await reloaded.load();
    expect(reloaded.getState().pinnedTarget?.projectPath).toBe(canon(proj));
  });
});

/** Two `Orbit` projects under different parents (`main/`, `experimental/`), like two worktrees. */
async function makeSameNameProjects(
  prefix: string,
  secondFileName = "Orbit.uproject",
): Promise<{ ws: string; mainDir: string; expDir: string; mainProj: string; expProj: string }> {
  const ws = await makeTempDir(prefix);
  const mainDir = join(ws, "main");
  const expDir = join(ws, "experimental");
  await mkdir(join(mainDir, "Source", "Orbit"), { recursive: true });
  await mkdir(join(expDir, "Source", "Orbit"), { recursive: true });
  const mainProj = join(mainDir, "Orbit.uproject");
  const expProj = join(expDir, secondFileName);
  await writeFile(mainProj, "{}", "utf8");
  await writeFile(expProj, "{}", "utf8");
  return {
    ws: canon(ws),
    mainDir: canon(mainDir),
    expDir: canon(expDir),
    mainProj: canon(mainProj),
    expProj: canon(expProj),
  };
}

function canon(p: string): string {
  return resolveCanonicalPathSync(p).path;
}

const ORBIT_TITLE = { app: "UnrealEditor", title: "Orbit - Unreal Editor", windowId: "win-orbit" };

describe("SharedAttention with two projects of the same name", () => {
  it("keeps both in discovery and in the known-project list", async () => {
    const { ws, mainProj, expProj } = await makeSameNameProjects("astra-same-name-known-");
    expect(discoverUnrealProjectsInRoots([ws])).toEqual([expProj, mainProj]);
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    expect([...attn.listKnownUnrealProjects()].sort()).toEqual([expProj, mainProj]);
  });

  it("asks which one when only the window title names it, and never picks the first match", async () => {
    const { ws, mainProj, expProj } = await makeSameNameProjects("astra-same-name-title-");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });

    const seen = attn.observeActiveWindow(ORBIT_TITLE);
    expect(seen?.kind).toBe("unreal_project");
    expect(seen?.projectPath).toBeUndefined();

    const state = attn.getState();
    expect(state.current?.projectPath).toBeUndefined();
    expect(state.ambiguity?.projectName).toBe("Orbit");
    expect(state.ambiguity?.choices.map((c) => c.projectPath)).toEqual([expProj, mainProj]);
    expect(state.ambiguity?.choices.map((c) => c.label)).toEqual(["experimental", "main"]);
    expect(state.ambiguity?.question).toBe("Which Orbit: experimental or main?");

    expect(attn.findProjectByName("Orbit")).toBeNull();
    const byName = attn.resolveProjectByName("Orbit");
    expect(byName.status).toBe("ambiguous");

    const res = attn.resolveDeicticThis("what failed in this project?");
    expect(res.resolved).toBe(false);
    expect(res.target).toBeNull();
    expect(res.ambiguity?.choices).toHaveLength(2);
    expect(res.summary).toBe("Which Orbit: experimental or main?");

    // A correction naming only the shared name is just as ambiguous.
    const corr = attn.correctTarget("Orbit");
    expect(corr.ok).toBe(false);
    expect(corr.ambiguity?.choices).toHaveLength(2);
    expect(attn.getState().pinnedTarget).toBeNull();
  });

  it("groups names case-insensitively", async () => {
    const { ws, mainProj, expProj } = await makeSameNameProjects(
      "astra-same-name-case-",
      "orbit.uproject",
    );
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    attn.observeActiveWindow(ORBIT_TITLE);
    expect(attn.getState().ambiguity?.choices.map((c) => c.projectPath)).toEqual([
      expProj,
      mainProj,
    ]);
    expect(attn.findProjectByName("ORBIT")).toBeNull();
  });

  it("turns the user's answer into a pin that the next turn, a fresh window event, and a restart keep", async () => {
    const { ws, mainProj } = await makeSameNameProjects("astra-same-name-pin-");
    const stateFile = join(ws, "prefs", "shared-attention.json");
    const attn = savingAttention({ allowedWorkspaces: [ws], stateFilePath: stateFile });
    attn.observeActiveWindow(ORBIT_TITLE);
    expect(attn.resolveDeicticThis("what failed?").resolved).toBe(false);

    const answer = attn.resolveDeicticThis("main");
    expect(answer.resolved).toBe(true);
    expect(answer.intent).toBe("correct");
    expect(answer.pinned).toBe(true);
    expect(answer.target?.projectPath).toBe(mainProj);
    expect(attn.getState().ambiguity).toBeNull();

    // Second turn: the same question is answered from the pin, without asking again.
    const next = attn.resolveDeicticThis("what failed in this project?");
    expect(next.resolved).toBe(true);
    expect(next.target?.projectPath).toBe(mainProj);

    // The same ambiguous window title again binds to the pinned project.
    const again = attn.observeActiveWindow(ORBIT_TITLE);
    expect(again?.projectPath).toBe(mainProj);
    expect(attn.getState().ambiguity).toBeNull();
    expect(attn.resolveProjectByName("Orbit")).toMatchObject({
      status: "resolved",
      projectPath: mainProj,
      via: "pin",
    });

    await attn.save();
    const reloaded = savingAttention({ allowedWorkspaces: [ws], stateFilePath: stateFile });
    await reloaded.load();
    expect(reloaded.observeActiveWindow(ORBIT_TITLE)?.projectPath).toBe(mainProj);
    expect(reloaded.getState().ambiguity).toBeNull();

    // Unpinning gives the choice back: the title alone is ambiguous again.
    attn.resolveDeicticThis("unpin");
    attn.observeActiveWindow(ORBIT_TITLE);
    expect(attn.getState().ambiguity?.choices).toHaveLength(2);
  });

  it("accepts a correction naming the choice ('use experimental')", async () => {
    const { ws, expProj } = await makeSameNameProjects("astra-same-name-correct-");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    attn.observeActiveWindow(ORBIT_TITLE);
    const res = attn.resolveDeicticThis("use experimental");
    expect(res.resolved).toBe(true);
    expect(res.target?.projectPath).toBe(expProj);
    expect(res.pinned).toBe(true);
  });

  it("takes a spoken answer with filler and punctuation ('The experimental one!')", async () => {
    const { ws, expProj } = await makeSameNameProjects("astra-same-name-spoken-");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    attn.observeActiveWindow(ORBIT_TITLE);
    const res = attn.resolveDeicticThis("The experimental one!");
    expect(res.intent).toBe("correct");
    expect(res.target?.projectPath).toBe(expProj);
  });

  it("does not take a word that is not one of the choices as an answer", async () => {
    const { ws } = await makeSameNameProjects("astra-same-name-wrong-answer-");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    attn.observeActiveWindow(ORBIT_TITLE);
    const res = attn.resolveDeicticThis("staging");
    expect(res.resolved).toBe(false);
    expect(attn.getState().pinnedTarget).toBeNull();
    expect(attn.getState().ambiguity?.choices).toHaveLength(2);
  });

  it("resolves through a verified IDE association: the IDE cursor's enclosing project", async () => {
    const { ws, expDir, expProj } = await makeSameNameProjects("astra-same-name-ide-");
    const cppFile = join(expDir, "Source", "Orbit", "Thruster.cpp");
    await writeFile(cppFile, "int Thrust = 1;\n", "utf8");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });

    attn.observeIdeCursor({
      file: cppFile,
      languageId: "cpp",
      line: 1,
      column: 5,
      lineText: "int Thrust = 1;",
      selection: "",
      symbol: null,
    });
    const seen = attn.observeActiveWindow(ORBIT_TITLE);
    expect(seen?.projectPath).toBe(expProj);
    expect(attn.getState().ambiguity).toBeNull();
    expect(attn.resolveProjectByName("Orbit")).toMatchObject({ status: "resolved", via: "ide" });
  });

  it("resolves through the IDE bridge's open folder, and clears a pending question when it does", async () => {
    const { ws, mainDir, mainProj } = await makeSameNameProjects("astra-same-name-bridge-");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    attn.observeActiveWindow(ORBIT_TITLE);
    expect(attn.getState().ambiguity).not.toBeNull();

    await attn.syncFromIdeBridge({
      listWorkspaces: () => [mainDir],
      getCursorContext: async () => ({ ok: false, cursor: null, source: "none" }),
    });
    expect(attn.getState().ambiguity).toBeNull();
    expect(attn.observeActiveWindow(ORBIT_TITLE)?.projectPath).toBe(mainProj);
  });

  it("an IDE folder that holds both projects does not decide", async () => {
    const { ws } = await makeSameNameProjects("astra-same-name-bridge-both-");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    await attn.syncFromIdeBridge({
      listWorkspaces: () => [ws],
      getCursorContext: async () => ({ ok: false, cursor: null, source: "none" }),
    });
    attn.observeActiveWindow(ORBIT_TITLE);
    expect(attn.getState().ambiguity?.choices).toHaveLength(2);
  });

  it("resolves a unique match inside the request's workspace", async () => {
    const { ws, mainDir, mainProj } = await makeSameNameProjects("astra-same-name-ws-");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    expect(attn.resolveProjectByName("Orbit", { workspaces: [mainDir] })).toMatchObject({
      status: "resolved",
      projectPath: mainProj,
      via: "workspace",
    });
    expect(attn.resolveProjectByName("Orbit", { withinRoots: [mainDir] })).toMatchObject({
      status: "resolved",
      projectPath: mainProj,
      via: "only_match",
    });
    expect(attn.resolveProjectByName("Orbit", { workspaces: [ws] }).status).toBe("ambiguous");
  });

  it("labels same-name projects by the folder that tells them apart", async () => {
    const ws = await makeTempDir("astra-same-name-labels-");
    const a = join(ws, "main", "Orbit", "Orbit.uproject");
    const b = join(ws, "experimental", "Orbit", "Orbit.uproject");
    await mkdir(join(ws, "main", "Orbit"), { recursive: true });
    await mkdir(join(ws, "experimental", "Orbit"), { recursive: true });
    await writeFile(a, "{}", "utf8");
    await writeFile(b, "{}", "utf8");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    attn.observeActiveWindow(ORBIT_TITLE);
    expect(attn.getState().ambiguity?.choices.map((c) => c.label)).toEqual([
      "experimental",
      "main",
    ]);
  });

  it("will not pin the ambiguous window as 'this'; it asks instead", async () => {
    const { ws } = await makeSameNameProjects("astra-same-name-pin-cmd-");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    attn.observeActiveWindow(ORBIT_TITLE);
    const res = attn.resolveDeicticThis("pin this");
    expect(res.intent).toBe("pin");
    expect(res.resolved).toBe(false);
    expect(res.pinned).toBe(false);
    expect(res.ambiguity?.choices).toHaveLength(2);
    expect(attn.getState().pinnedTarget).toBeNull();
  });

  it("a pin restored from a name-only target is settled before use, not taken as is", async () => {
    const { ws } = await makeSameNameProjects("astra-same-name-old-pin-");
    const stateFile = join(ws, "prefs", "shared-attention.json");
    await mkdir(join(ws, "prefs"), { recursive: true });
    await writeFile(
      stateFile,
      JSON.stringify({
        version: 1,
        pinnedTarget: {
          id: "unreal:name:orbit",
          kind: "unreal_project",
          label: "Orbit.uproject",
          app: "Unreal Editor",
          projectName: "Orbit",
          source: "active_window",
          capturedAt: "2026-12-01T00:00:00.000Z",
          pinned: true,
        },
        preferredProjects: [],
        updatedAt: "2026-12-01T00:00:00.000Z",
      }),
      "utf8",
    );
    const attn = savingAttention({ allowedWorkspaces: [ws], stateFilePath: stateFile });
    await attn.load();
    const res = attn.resolveDeicticThis("what failed?");
    expect(res.resolved).toBe(false);
    expect(res.ambiguity?.choices).toHaveLength(2);
  });

  it("ends the pending question when the user corrects to a different project", async () => {
    const { ws } = await makeSameNameProjects("astra-same-name-elsewhere-");
    const comet = join(ws, "Comet", "Comet.uproject");
    await mkdir(join(ws, "Comet"), { recursive: true });
    await writeFile(comet, "{}", "utf8");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    attn.observeActiveWindow(ORBIT_TITLE);
    expect(attn.getState().ambiguity).not.toBeNull();
    const res = attn.correctTarget("Comet.uproject");
    expect(res.ok).toBe(true);
    expect(res.target?.projectPath).toBe(canon(comet));
    expect(attn.getState().ambiguity).toBeNull();
  });

  it("builds short labels and a short spoken question", () => {
    const mixed = buildProjectAmbiguity([
      "/w/main/Orbit.uproject",
      "/w/Alpha/Alpha.uproject",
      "/w/experimental/Orbit.uproject",
    ]);
    expect(mixed.projectName).toBe("project");
    expect(mixed.choices.map((c) => c.label)).toEqual([
      "Alpha",
      "Orbit (experimental)",
      "Orbit (main)",
    ]);
    expect(mixed.question).toBe("Which project: Alpha, Orbit (experimental) or Orbit (main)?");

    // Same parent folder name in two places: the next folder up tells them apart.
    const deeper = buildProjectAmbiguity(["/a/main/Orbit.uproject", "/b/main/Orbit.uproject"]);
    expect(deeper.choices.map((c) => c.label)).toEqual(["a", "b"]);

    const many = buildProjectAmbiguity(
      ["one", "two", "three", "four"].map((d) => `/w/${d}/Orbit.uproject`),
      "orbit",
    );
    expect(many.projectName).toBe("orbit");
    expect(many.choices).toHaveLength(4);
    expect(many.question).toBe("Which orbit? I found 4; the list is on screen.");
  });

  it("her own earlier diagnosis is not an IDE association: after unpin the title asks again", async () => {
    const { ws, mainProj } = await makeSameNameProjects("astra-same-name-own-context-");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    attn.observeActiveWindow(ORBIT_TITLE);
    attn.resolveDeicticThis("main");
    // What a diagnosis of the chosen project records (project + failing file).
    attn.setUnrealBuildContext({
      projectPath: mainProj,
      file: "Source/Orbit/Thruster.cpp",
      line: 3,
    });
    attn.resolveDeicticThis("unpin");
    expect(attn.observeActiveWindow(ORBIT_TITLE)?.projectPath).toBeUndefined();
    expect(attn.getState().ambiguity?.choices).toHaveLength(2);
  });

  it("an IDE cursor stops deciding once the IDE bridge reports no cursor", async () => {
    const { ws, expDir, expProj } = await makeSameNameProjects("astra-same-name-ide-gone-");
    const cppFile = join(expDir, "Source", "Orbit", "Thruster.cpp");
    await writeFile(cppFile, "int Thrust = 1;\n", "utf8");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    attn.observeIdeCursor({
      file: cppFile,
      languageId: "cpp",
      line: 1,
      column: 5,
      lineText: "int Thrust = 1;",
      selection: "",
      symbol: null,
    });
    expect(attn.observeActiveWindow(ORBIT_TITLE)?.projectPath).toBe(expProj);

    await attn.syncFromIdeBridge({
      listWorkspaces: () => [],
      getCursorContext: async () => ({ ok: false, cursor: null, source: "none" }),
    });
    expect(attn.observeActiveWindow(ORBIT_TITLE)?.projectPath).toBeUndefined();
    expect(attn.getState().ambiguity?.choices).toHaveLength(2);
  });

  it("a background build update leaves a pending question and the focus alone", async () => {
    const { ws, mainProj } = await makeSameNameProjects("astra-same-name-background-");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    attn.observeActiveWindow(ORBIT_TITLE);
    attn.setUnrealBuildContext(
      { projectPath: mainProj, file: "Source/Orbit/Thruster.cpp", line: 3 },
      { background: true },
    );
    expect(attn.getState().ambiguity?.choices).toHaveLength(2);
    expect(attn.getState().current?.projectPath).toBeUndefined();
    expect(attn.resolveDeicticThis("what failed?").resolved).toBe(false);
  });

  it("'pin this' with nothing focused does not pin the first discovered project", async () => {
    const { ws } = await makeSameNameProjects("astra-same-name-pin-nothing-");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    const res = attn.resolveDeicticThis("pin this");
    expect(res.pinned).toBe(false);
    expect(res.ambiguity?.choices).toHaveLength(2);
    expect(attn.getState().pinnedTarget).toBeNull();

    // With a single project, the same command pins it as before.
    const single = await makeTempDir("astra-single-project-pin-");
    await writeFile(join(single, "Comet.uproject"), "{}", "utf8");
    const one = new SharedAttention({ allowedWorkspaces: [single] });
    expect(one.resolveDeicticThis("pin this").target?.projectPath).toBe(
      canon(join(single, "Comet.uproject")),
    );
  });

  it("a bare answer after the question has expired is not taken as an answer", async () => {
    const { ws } = await makeSameNameProjects("astra-same-name-expired-");
    const stateFile = join(ws, "prefs", "shared-attention.json");
    let nowMs = Date.parse("2026-12-11T10:00:00.000Z");
    const attn = savingAttention({
      allowedWorkspaces: [ws],
      stateFilePath: stateFile,
      now: () => new Date(nowMs),
    });
    attn.observeActiveWindow(ORBIT_TITLE);
    expect(attn.getState().ambiguity).not.toBeNull();

    nowMs += PROJECT_QUESTION_LIFETIME_MS + 1_000;
    expect(attn.getState().ambiguity).toBeNull();
    const late = attn.resolveDeicticThis("main");
    expect(late.intent).not.toBe("correct");
    expect(late.pinned).toBe(false);
    expect(attn.getState().pinnedTarget).toBeNull();
    await attn.save();
    expect(existsSync(stateFile)).toBe(true);
    const reloaded = savingAttention({ allowedWorkspaces: [ws], stateFilePath: stateFile });
    await reloaded.load();
    expect(reloaded.getState().pinnedTarget).toBeNull();
  });

  it("a question recorded by the build watcher expires the same way", async () => {
    const { ws, mainProj, expProj } = await makeSameNameProjects("astra-same-name-expired-rec-");
    let nowMs = Date.parse("2026-12-11T10:00:00.000Z");
    const attn = new SharedAttention({ allowedWorkspaces: [ws], now: () => new Date(nowMs) });
    attn.recordProjectAmbiguity(buildProjectAmbiguity([mainProj, expProj], "Orbit"));
    expect(attn.getState().ambiguity?.choices).toHaveLength(2);

    nowMs += PROJECT_QUESTION_LIFETIME_MS + 1_000;
    attn.observeActiveWindow({ app: "Terminal", title: "bash" });
    attn.resolveDeicticThis("main");
    expect(attn.getState().pinnedTarget).toBeNull();
    expect(attn.getState().ambiguity).toBeNull();
  });

  it("a bare answer within the question's lifetime still pins", async () => {
    const { ws, mainProj } = await makeSameNameProjects("astra-same-name-in-time-");
    let nowMs = Date.parse("2026-12-11T10:00:00.000Z");
    const attn = new SharedAttention({ allowedWorkspaces: [ws], now: () => new Date(nowMs) });
    attn.observeActiveWindow(ORBIT_TITLE);
    // The user looks elsewhere for a while, then answers.
    attn.observeActiveWindow({ app: "Terminal", title: "bash" });
    nowMs += PROJECT_QUESTION_LIFETIME_MS - 1_000;
    const answer = attn.resolveDeicticThis("main");
    expect(answer.intent).toBe("correct");
    expect(answer.pinned).toBe(true);
    expect(answer.target?.projectPath).toBe(mainProj);
  });

  it("focus moving to a project that resolves unambiguously ends the question", async () => {
    const { ws } = await makeSameNameProjects("astra-same-name-moved-on-");
    const comet = join(ws, "Comet", "Comet.uproject");
    await mkdir(join(ws, "Comet"), { recursive: true });
    await writeFile(comet, "{}", "utf8");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });
    attn.observeActiveWindow(ORBIT_TITLE);
    expect(attn.getState().ambiguity).not.toBeNull();

    const seen = attn.observeActiveWindow({ app: "UnrealEditor", title: "Comet - Unreal Editor" });
    expect(seen?.projectPath).toBe(canon(comet));
    expect(attn.getState().ambiguity).toBeNull();
    attn.resolveDeicticThis("main");
    expect(attn.getState().pinnedTarget).toBeNull();
  });

  it("leaves a single-project setup exactly as before: no question, bound by title", async () => {
    const ws = await makeTempDir("astra-single-project-");
    const proj = join(ws, "main", "Orbit.uproject");
    await mkdir(join(ws, "main"), { recursive: true });
    await writeFile(proj, "{}", "utf8");
    const attn = new SharedAttention({ allowedWorkspaces: [ws] });

    expect(attn.observeActiveWindow(ORBIT_TITLE)?.projectPath).toBe(canon(proj));
    expect(attn.getState().ambiguity).toBeNull();
    expect(attn.findProjectByName("Orbit")).toBe(canon(proj));
    const res = attn.resolveDeicticThis("what failed in this project?");
    expect(res.resolved).toBe(true);
    expect(res.ambiguity).toBeUndefined();
    expect(res.target?.projectPath).toBe(canon(proj));
  });
});
