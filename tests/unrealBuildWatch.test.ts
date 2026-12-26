import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, rm, unlink, utimes, writeFile } from "node:fs/promises";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  inferBuildJobKind,
  parseBuildLogOutput,
  UniversalBuildWatcher,
} from "../src/core/buildWatcher.ts";
import {
  resolveCanonicalPathSync,
  type IdeOpenLocationQuery,
  type IdeOpenLocationResponse,
} from "../src/core/ideBridge.ts";
import type { Initiative, ShipEvent } from "../src/core/initiative.ts";
import type { Mission } from "../src/core/missions.ts";
import { ProactiveTuningEngine, type ProactiveEmission } from "../src/core/proactiveTuning.ts";
import {
  ProjectWatchLedger,
  resolveBuildLogBranchProvenance,
} from "../src/core/projectWatchLedger.ts";
import { SharedAttention } from "../src/core/sharedAttention.ts";
import {
  AsyncLongBuildTracker,
  detectActiveUnrealProject,
  diagnoseRedBuild,
  extractUnrealBuildTarget,
  parseUnrealBuildLog,
  resolveActiveUnrealProject,
  watchNextBuild,
  type LongBuildCompanionUpdate,
  type UnrealBuildWatcher,
  type UnrealWatchedBuildEvent,
} from "../src/core/unrealBuildWatch.ts";
import { AstraDaemon } from "../src/daemon/runtime.ts";
import { trustedOn, trustStation } from "./helpers/stationTrust.ts";
import { testLimit } from "./helpers/testLimit.ts";

// Keep Station silent on mDNS during daemon/phone build-watch tests.
vi.mock("../src/core/mdns.ts", () => ({
  startMdnsAdvertiser: () => Promise.resolve({ close: () => Promise.resolve() }),
}));

const cleanups: Array<() => Promise<void>> = [];
const execFileAsync = promisify(execFile);

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

describe("Unreal Build Log Parser & Red-Build Diagnosis", () => {
  it("extracts first root-cause Clang project error while skipping engine headers and trailing UBT summary noise", async () => {
    const projDir = await makeTempDir("astra-ue-clang-");
    const cppPath = join(projDir, "Source", "ResonantTest", "PlayerHealth.cpp");
    await mkdir(join(projDir, "Source", "ResonantTest"), { recursive: true });
    await writeFile(cppPath, "// placeholder\n", "utf8");

    const logText = [
      "Running UnrealBuildTool: dotnet Engine/Binaries/DotNET/UnrealBuildTool/UnrealBuildTool.dll ResonantTestEditor Linux Development",
      "Building ResonantTestEditor...",
      "[1/4] Compile [x64] EngineHelper.cpp",
      "/opt/UnrealEngine/Engine/Source/Runtime/Core/Public/Templates/UnrealTemplate.h:88:12: error: static_assert failed due to cascading type error",
      "[2/4] Compile [x64] PlayerHealth.cpp",
      `${cppPath}:14:9: error: use of undeclared identifier 'MaxShield'`,
      `${cppPath}:22:5: error: expected ';' after expression`,
      "2 errors generated.",
      "ERROR: Failed to produce item: Binaries/Linux/libUnrealEditor-ResonantTest.so",
      "Result: Failed (OtherCompilationError)",
      "Total execution time: 4.18 seconds",
      "BUILD FAILED",
    ].join("\n");

    const parsed = parseUnrealBuildLog(logText, { projectDir: projDir });
    expect(parsed.status).toBe("red");
    // Prefers first project source error over engine header and NEVER picks trailing UBT summary noise
    expect(parsed.firstError?.file).toBe(cppPath);
    expect(parsed.firstError?.relativeFile).toBe("Source/ResonantTest/PlayerHealth.cpp");
    expect(parsed.firstError?.line).toBe(14);
    expect(parsed.firstError?.column).toBe(9);
    expect(parsed.firstError?.phase).toBe("Compile");
    expect(parsed.firstError?.message).toContain("MaxShield");
    expect(parsed.errors).toHaveLength(3);
  });

  it("parses MSVC errors, UHT reflection errors, linker errors, and multi-build appended logs", () => {
    // 1. MSVC error format
    const msvcLog = [
      "Building MyGameEditor...",
      `C:\\Projects\\MyGame\\Source\\MyGame\\PlayerHealth.cpp(42,15): error C2065: 'HealthMax': undeclared identifier`,
      "ERROR: Failed to produce item: C:\\Projects\\MyGame\\Binaries\\Win64\\UnrealEditor-MyGame.dll",
    ].join("\n");
    const msvcParsed = parseUnrealBuildLog(msvcLog);
    expect(msvcParsed.status).toBe("red");
    expect(msvcParsed.firstError?.line).toBe(42);
    expect(msvcParsed.firstError?.column).toBe(15);
    expect(msvcParsed.firstError?.code).toBe("C2065");
    expect(msvcParsed.firstError?.phase).toBe("Compile");
    expect(msvcParsed.firstError?.relativeFile).toBe("Source/MyGame/PlayerHealth.cpp");

    // 2. UHT header reflection error
    const uhtLog = [
      "Building MyGameEditor...",
      "Parsing headers for MyGameEditor",
      "Running Internal UnrealHeaderTool MyGame.uproject",
      "Source/MyGame/PlayerHealth.h(18): Error: Unrecognized type 'FMissingShieldStruct' - type must be a UCLASS, USTRUCT, UENUM, or global delegate",
      "Error: Failed to generate code for MyGameEditor - error code: OtherCompilationError",
    ].join("\n");
    const uhtParsed = parseUnrealBuildLog(uhtLog);
    expect(uhtParsed.status).toBe("red");
    expect(uhtParsed.firstError?.phase).toBe("UHT");
    expect(uhtParsed.firstError?.line).toBe(18);
    expect(uhtParsed.firstError?.message).toContain("FMissingShieldStruct");

    // 3. Linker error
    const linkLog = [
      "Building MyGameEditor...",
      "[3/3] Linking UnrealEditor-MyGame.dll",
      `PlayerHealth.cpp.obj : error LNK2019: unresolved external symbol "public: void __cdecl UPlayerHealth::ResetShield(void)"`,
      "BUILD FAILED",
    ].join("\n");
    const linkParsed = parseUnrealBuildLog(linkLog);
    expect(linkParsed.status).toBe("red");
    expect(linkParsed.firstError?.phase).toBe("Link");
    expect(linkParsed.firstError?.code).toBe("LNK2019");

    // 4. Appended green build after an earlier red build -> latest build segment is green!
    const appendedGreen = [
      msvcLog,
      "",
      "Building MyGameEditor...",
      "[1/2] Compile [x64] PlayerHealth.cpp",
      "[2/2] Link [x64] UnrealEditor-MyGame.dll",
      "Result: Succeeded",
      "Total execution time: 2.04 seconds",
    ].join("\n");
    const greenParsed = parseUnrealBuildLog(appendedGreen);
    expect(greenParsed.status).toBe("green");
    expect(greenParsed.firstError).toBeNull();

    // 5. `Building 4 actions with 16 processes...` MUST NOT overwrite detected canonical targets,
    //    and `-Target=` / log filename fallbacks resolve Server/Editor cleanly.
    expect(
      extractUnrealBuildTarget(
        "Building OrionGameServer...\nBuilding 4 actions with 16 processes...\nResult: Failed",
      ),
    ).toBe("Server");
    expect(
      extractUnrealBuildTarget(
        "UnrealBuildTool -Target=OrionGameEditor Win64 Development\nBuilding 8 actions with 16 processes...",
      ),
    ).toBe("Editor");
    expect(extractUnrealBuildTarget("Result: Succeeded\nTotal execution time: 1.1s", "UBT-Server.log")).toBe(
      "Server",
    );
  });

  it("diagnoses a red build from SharedAttention, navigates IDE to file:line:col, and watches next builds with proactive rules", async () => {
    const ws = await makeTempDir("astra-ue-diagnose-");
    const projPath = join(ws, "ResonantTest.uproject");
    const srcDir = join(ws, "Source", "ResonantTest");
    const logsDir = join(ws, "Saved", "Logs");
    await mkdir(srcDir, { recursive: true });
    await mkdir(logsDir, { recursive: true });

    const cppPath = join(srcDir, "PlayerHealth.cpp");
    await writeFile(projPath, JSON.stringify({ FileVersion: 3, EngineAssociation: "5.5" }), "utf8");
    await writeFile(
      cppPath,
      Array.from({ length: 20 }, (_, i) => `// line ${i + 1}`).join("\n") + "\n",
      "utf8",
    );

    const logFile = join(logsDir, "ResonantTest.log");
    await writeFile(
      logFile,
      [
        "Building ResonantTestEditor...",
        "[1/2] Compile [x64] PlayerHealth.cpp",
        `${cppPath}:14:9: error: use of undeclared identifier 'MaxShield'`,
        "ERROR: Failed to produce item: Binaries/Linux/libUnrealEditor-ResonantTest.so",
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
      "utf8",
    );

    const sharedAttention = new SharedAttention({ allowedWorkspaces: [ws] });
    sharedAttention.observeActiveWindow({
      app: "UnrealEditor",
      title: "ResonantTest - Unreal Editor",
    });

    const detected = detectActiveUnrealProject({
      sharedAttention,
      allowedWorkspaces: [ws],
    });
    expect(detected?.projectPath).toBe(projPath);

    const openCalls: IdeOpenLocationQuery[] = [];
    const fakeBridge = {
      listWorkspaces: () => [ws],
      openLocation: async (q: IdeOpenLocationQuery): Promise<IdeOpenLocationResponse> => {
        openCalls.push(q);
        return {
          ok: true,
          file: q.file,
          line: q.line,
          column: q.column ?? 1,
          source: "ide",
          clientId: "mock-vscode",
        };
      },
    };

    const emitted: ProactiveEmission[] = [];
    const watchedEvents: UnrealWatchedBuildEvent[] = [];
    const proactive = new ProactiveTuningEngine({ onEmit: (e) => emitted.push(e) });

    const diag = await diagnoseRedBuild({
      utterance: "what failed?",
      sharedAttention,
      ideBridge: fakeBridge,
      proactiveEngine: proactive,
      allowedWorkspaces: [ws],
      watchNext: true,
      pollIntervalMs: 80,
      onNextBuild: (ev) => watchedEvents.push(ev),
    });
    const watcher: UnrealBuildWatcher | undefined = diag.watcher;
    cleanups.push(async () => watcher?.stop());

    expect(diag.ok).toBe(true);
    expect(diag.status).toBe("red");
    expect(diag.project?.projectPath).toBe(projPath);
    expect(diag.firstError?.file).toBe(cppPath);
    expect(diag.firstError?.line).toBe(14);
    expect(diag.firstError?.column).toBe(9);
    expect(openCalls).toHaveLength(1);
    expect(openCalls[0]).toMatchObject({ workspace: ws, file: cppPath, line: 14, column: 9 });
    expect(sharedAttention.resolveDeicticThis("this").summary).toContain("PlayerHealth.cpp:14");
    expect(watcher?.active).toBe(true);

    // Tune: "only when it happens twice"
    proactive.tuneProactivityFromSpeech("only when it happens twice", "build_result");

    // Append 1st new red build -> suppressed (streak 1/2)
    await appendFile(
      logFile,
      [
        "Building ResonantTestEditor...",
        `${cppPath}:14:9: error: use of undeclared identifier 'MaxShield'`,
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
      "utf8",
    );
    await watcher?.checkNow();
    await vi.waitFor(() => expect(watchedEvents).toHaveLength(1), { timeout: 2_000 });
    expect(watchedEvents[0]?.evaluation?.action).toBe("suppress_streak");
    expect(emitted).toHaveLength(0);

    // Append trailing summary noise for the SAME build run -> MUST NOT double-fire
    await appendFile(logFile, "Total execution time: 2.11 seconds\n", "utf8");
    await watcher?.checkNow();
    expect(watchedEvents).toHaveLength(1);

    // Append 2nd consecutive red build -> fires with explicit reason!
    await appendFile(
      logFile,
      [
        "Building ResonantTestEditor...",
        `${cppPath}:14:9: error: use of undeclared identifier 'MaxShield'`,
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
      "utf8",
    );
    await watcher?.checkNow();
    await vi.waitFor(() => expect(watchedEvents).toHaveLength(2), { timeout: 2_000 });
    expect(watchedEvents[1]?.evaluation?.action).toBe("emit");
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.reason).toMatch(/2nd time in a row/i);

    // Tune hold + phone, enter game match, append green build -> held -> end game -> phone recap!
    proactive.tuneProactivityFromSpeech("hold those until I'm done");
    proactive.tuneProactivityFromSpeech("tell me on my phone");
    proactive.beginGameMatch("Resonant Arena");

    await appendFile(
      logFile,
      [
        "Building ResonantTestEditor...",
        "[1/1] Compile [x64] PlayerHealth.cpp",
        "Result: Succeeded",
        "Total execution time: 1.85 seconds",
        "",
      ].join("\n"),
      "utf8",
    );
    await watcher?.checkNow();
    await vi.waitFor(() => expect(watchedEvents).toHaveLength(3), { timeout: 2_000 });
    expect(watchedEvents[2]?.parseResult.status).toBe("green");
    expect(watchedEvents[2]?.evaluation?.action).toBe("hold_busy");
    expect(emitted).toHaveLength(1);

    const recap = proactive.endGameMatch();
    expect(recap?.category).toBe("post_activity_recap");
    expect(recap?.delivery).toBe("phone");
    expect(recap?.reason).toMatch(/Resonant Arena/);
    expect(recap?.items?.[0]?.title).toContain("ResonantTest build succeeded");
    expect(emitted).toHaveLength(2);
  });

  it("watchNextBuild rejects nonexistent .uproject paths", async () => {
    await expect(watchNextBuild({ projectPath: "/nonexistent/Fake.uproject" })).rejects.toThrow(
      /Unreal project not found/i,
    );
  });

  it("tail-caps Saved/Logs/*.log reads (> 2 MiB) and still diagnoses the latest trailing build error", async () => {
    const projectDir = await makeTempDir("astra-ue-huge-log-");
    const uprojectPath = join(projectDir, "ResonantTest.uproject");
    const logsDir = join(projectDir, "Saved", "Logs");
    const cppPath = join(projectDir, "Source", "ResonantTest", "PlayerHealth.cpp");
    await mkdir(logsDir, { recursive: true });
    await mkdir(join(projectDir, "Source", "ResonantTest"), { recursive: true });
    await writeFile(uprojectPath, '{"FileVersion": 3}\n', "utf8");
    await writeFile(cppPath, "// placeholder\n", "utf8");

    const hugeLog = join(logsDir, "HugeBuild.log");
    // Prefix with > 2.2 MiB of old log noise followed by a fresh red build at the tail.
    const paddingLine = "LogTemp: Display: " + "x".repeat(200) + "\n";
    const padding = paddingLine.repeat(11_000); // ~2.4 MiB
    const tailBuild = [
      "Building ResonantTestEditor...",
      `${cppPath}:14:9: error: use of undeclared identifier 'MaxShield'`,
      "Result: Failed (OtherCompilationError)",
      "Total execution time: 3.01 seconds",
      "",
    ].join("\n");
    await writeFile(hugeLog, padding + tailBuild, "utf8");

    const diag = await diagnoseRedBuild({
      projectPath: uprojectPath,
      allowedWorkspaces: [projectDir],
    });
    expect(diag.ok).toBe(true);
    expect(diag.status).toBe("red");
    expect(diag.firstError?.line).toBe(14);
    expect(diag.firstError?.message).toContain("MaxShield");
  });
});

function canon(p: string): string {
  return resolveCanonicalPathSync(p).path;
}

/** Two `Orbit` projects (as two worktrees), each with a red build log naming its own file. */
async function makeTwoOrbits(prefix: string): Promise<{
  ws: string;
  mainDir: string;
  expDir: string;
  mainProj: string;
  expProj: string;
  mainCpp: string;
}> {
  const ws = await makeTempDir(prefix);
  const made: string[] = [];
  for (const branch of ["main", "experimental"]) {
    const dir = join(ws, branch);
    const src = join(dir, "Source", "Orbit");
    await mkdir(src, { recursive: true });
    await mkdir(join(dir, "Saved", "Logs"), { recursive: true });
    await writeFile(join(dir, "Orbit.uproject"), "{}", "utf8");
    const cpp = join(src, "Thruster.cpp");
    await writeFile(cpp, Array.from({ length: 12 }, () => "// line").join("\n") + "\n", "utf8");
    await writeFile(
      join(dir, "Saved", "Logs", "Orbit.log"),
      [
        "Building OrbitEditor...",
        `${cpp}:7:3: error: use of undeclared identifier 'Fuel'`,
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
      "utf8",
    );
    made.push(dir);
  }
  const [mainDir = "", expDir = ""] = made.map(canon);
  return {
    ws: canon(ws),
    mainDir,
    expDir,
    mainProj: join(mainDir, "Orbit.uproject"),
    expProj: join(expDir, "Orbit.uproject"),
    mainCpp: join(mainDir, "Source", "Orbit", "Thruster.cpp"),
  };
}

function recordingBridge(workspaces: readonly string[]): {
  bridge: {
    listWorkspaces: () => string[];
    openLocation: (q: IdeOpenLocationQuery) => Promise<IdeOpenLocationResponse>;
  };
  opened: IdeOpenLocationQuery[];
} {
  const opened: IdeOpenLocationQuery[] = [];
  return {
    opened,
    bridge: {
      listWorkspaces: () => [...workspaces],
      openLocation: async (q) => {
        opened.push(q);
        return { ok: true, file: q.file, line: q.line, column: q.column ?? 1, source: "ide" };
      },
    },
  };
}

describe("Unreal project detection with two projects of the same name", () => {
  it("the fallback scan reports both instead of picking the first match", async () => {
    const { ws, mainProj, expProj } = await makeTwoOrbits("astra-ue-two-orbits-scan-");
    expect(detectActiveUnrealProject({ allowedWorkspaces: [ws] })).toBeNull();
    const res = resolveActiveUnrealProject({ allowedWorkspaces: [ws] });
    expect(res.status).toBe("ambiguous");
    if (res.status !== "ambiguous") return;
    expect(res.ambiguity.choices.map((c) => c.projectPath)).toEqual([expProj, mainProj]);
    expect(res.ambiguity.question).toBe("Which Orbit: experimental or main?");

    // With Shared Attention but no focus signal: still both, never the first discovered.
    const sharedAttention = new SharedAttention({ allowedWorkspaces: [ws] });
    const viaAttention = resolveActiveUnrealProject({ sharedAttention, allowedWorkspaces: [ws] });
    expect(viaAttention.status).toBe("ambiguous");
    expect(sharedAttention.getState().ambiguity?.choices).toHaveLength(2);
  });

  it("an IDE workspace holding only one of them decides", async () => {
    const { ws, expDir, expProj } = await makeTwoOrbits("astra-ue-two-orbits-ide-");
    const { bridge } = recordingBridge([expDir]);
    expect(
      detectActiveUnrealProject({ ideBridge: bridge, allowedWorkspaces: [ws] })?.projectPath,
    ).toBe(expProj);
    const sharedAttention = new SharedAttention({ allowedWorkspaces: [ws] });
    sharedAttention.observeActiveWindow({ app: "UnrealEditor", title: "Orbit - Unreal Editor" });
    expect(
      detectActiveUnrealProject({ sharedAttention, ideBridge: bridge, allowedWorkspaces: [ws] })
        ?.projectPath,
    ).toBe(expProj);
  });

  it("a request bound to one workspace decides", async () => {
    const { ws, expDir, expProj } = await makeTwoOrbits("astra-ue-two-orbits-ws-");
    const sharedAttention = new SharedAttention({ allowedWorkspaces: [ws] });
    sharedAttention.observeActiveWindow({ app: "UnrealEditor", title: "Orbit - Unreal Editor" });
    expect(
      detectActiveUnrealProject({ sharedAttention, allowedWorkspaces: [expDir] })?.projectPath,
    ).toBe(expProj);
  });

  it("'what failed?' asks which one and acts on nothing; the answer is kept for the next turn", async () => {
    const { ws, mainProj, mainCpp } = await makeTwoOrbits("astra-ue-two-orbits-diag-");
    const sharedAttention = new SharedAttention({ allowedWorkspaces: [ws] });
    sharedAttention.observeActiveWindow({ app: "UnrealEditor", title: "Orbit - Unreal Editor" });
    const { bridge, opened } = recordingBridge([ws]);
    const watched: UnrealWatchedBuildEvent[] = [];
    const base = {
      sharedAttention,
      ideBridge: bridge,
      allowedWorkspaces: [ws],
      watchNext: true,
      pollIntervalMs: 60_000,
      onNextBuild: (ev: UnrealWatchedBuildEvent) => watched.push(ev),
    };

    const first = await diagnoseRedBuild({ ...base, utterance: "what failed?" });
    cleanups.push(async () => first.watcher?.stop());
    expect(first.ok).toBe(false);
    expect(first.reason).toBe("ambiguous_project");
    expect(first.project).toBeNull();
    expect(first.watcher).toBeUndefined();
    expect(first.summary).toBe("Which Orbit: experimental or main?");
    expect(first.ambiguity?.choices.map((c) => c.label)).toEqual(["experimental", "main"]);
    expect(opened).toHaveLength(0);
    expect(sharedAttention.getState().current?.projectPath).toBeUndefined();

    // The answer resolves and acts on the chosen project only.
    const second = await diagnoseRedBuild({ ...base, utterance: "main" });
    cleanups.push(async () => second.watcher?.stop());
    expect(second.project?.projectPath).toBe(mainProj);
    expect(second.status).toBe("red");
    expect(opened).toEqual([expect.objectContaining({ file: mainCpp, line: 7, column: 3 })]);
    expect(second.watcher?.active).toBe(true);

    // The next turn keeps that choice without asking again.
    sharedAttention.observeActiveWindow({ app: "UnrealEditor", title: "Orbit - Unreal Editor" });
    const third = await diagnoseRedBuild({ ...base, utterance: "what failed?", watchNext: false });
    expect(third.reason).toBeUndefined();
    expect(third.project?.projectPath).toBe(mainProj);
    expect(sharedAttention.getState().ambiguity).toBeNull();
  });

  it("a build finishing on one of them does not answer a pending question", async () => {
    const { ws, mainProj, mainDir } = await makeTwoOrbits("astra-ue-two-orbits-watch-");
    const sharedAttention = new SharedAttention({ allowedWorkspaces: [ws] });
    const events: UnrealWatchedBuildEvent[] = [];
    const watcher = await watchNextBuild({
      projectPath: mainProj,
      sharedAttention,
      pollIntervalMs: 60_000,
      onBuildDetected: (ev) => events.push(ev),
    });
    cleanups.push(async () => watcher.stop());

    sharedAttention.observeActiveWindow({ app: "UnrealEditor", title: "Orbit - Unreal Editor" });
    expect(sharedAttention.getState().ambiguity?.choices).toHaveLength(2);

    await appendFile(
      join(mainDir, "Saved", "Logs", "Orbit.log"),
      [
        "Building OrbitEditor...",
        `${mainDir}/Source/Orbit/Thruster.cpp:9:1: error: expected ';'`,
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
      "utf8",
    );
    await watcher.checkNow();
    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 2_000 });
    expect(events[0]?.parseResult.status).toBe("red");
    expect(sharedAttention.getState().ambiguity?.choices).toHaveLength(2);
    expect(sharedAttention.getState().current?.projectPath).toBeUndefined();
    expect(detectActiveUnrealProject({ sharedAttention, allowedWorkspaces: [ws] })).toBeNull();
  });

  it("differently named projects with no focus signal are not chosen by scan order either", async () => {
    const ws = await makeTempDir("astra-ue-two-names-");
    for (const name of ["Alpha", "Beta"]) {
      await mkdir(join(ws, name), { recursive: true });
      await writeFile(join(ws, name, `${name}.uproject`), "{}", "utf8");
    }
    const res = resolveActiveUnrealProject({ allowedWorkspaces: [ws] });
    expect(res.status).toBe("ambiguous");
    if (res.status !== "ambiguous") return;
    expect(res.ambiguity.question).toBe("Which project: Alpha or Beta?");

    // The project the user last focused still wins, as before.
    const sharedAttention = new SharedAttention({ allowedWorkspaces: [ws] });
    sharedAttention.observeActiveWindow({ app: "UnrealEditor", title: "Beta - Unreal Editor" });
    sharedAttention.observeActiveWindow({ app: "Terminal", title: "bash" });
    expect(
      detectActiveUnrealProject({ sharedAttention, allowedWorkspaces: [ws] })?.projectPath,
    ).toBe(canon(join(ws, "Beta", "Beta.uproject")));
  });
});

describe("UnrealBuildWatcher.checkNow", () => {
  it("waits for a check already under way, so every build found so far was delivered", async () => {
    const ws = await makeTempDir("astra-ue-check-now-");
    const projectPath = join(ws, "Orbit.uproject");
    const logFile = join(ws, "Saved", "Logs", "Orbit.log");
    await mkdir(join(ws, "Saved", "Logs"), { recursive: true });
    await writeFile(projectPath, "{}\n", "utf8");
    await writeFile(logFile, "Log file open\n", "utf8");
    const events: UnrealWatchedBuildEvent[] = [];
    const watcher = await watchNextBuild({
      projectPath,
      pollIntervalMs: 60_000,
      onBuildDetected: (event) => events.push(event),
    });
    cleanups.push(async () => watcher.stop());

    await appendFile(
      logFile,
      [
        "Building OrbitEditor...",
        `${ws}/Source/Orbit/Foo.cpp:3:1: error: expected ';'`,
        "Result: Failed (OtherCompilationError)",
        "",
      ].join("\n"),
      "utf8",
    );
    const first = watcher.checkNow();
    // Asked while the first check is still reading the log.
    await watcher.checkNow();
    expect(events.map((e) => e.parseResult.status)).toEqual(["red"]);
    await first;
    expect(events).toHaveLength(1);
  });
});

function freeBuildWatchPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const probe = createServer();
    probe.once("error", rejectPort);
    probe.listen(0, "127.0.0.1", () => {
      const bound = probe.address();
      const port = typeof bound === "object" && bound ? bound.port : 0;
      probe.close(() => resolvePort(port));
    });
  });
}

function httpsJsonBuildWatch(
  port: number,
  path: string,
  options: { method?: string; token?: string; session?: string; body?: unknown } = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  return new Promise((resolveReq, rejectReq) => {
    const req = httpsRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        ...trustedOn(port),
        agent: false,
        headers: {
          ...(payload !== undefined
            ? {
                "Content-Type": "application/json",
                "Content-Length": Buffer.byteLength(payload, "utf8"),
              }
            : {}),
          ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
          ...(options.session ? { "X-Session": options.session } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            // ignore non-JSON
          }
          resolveReq({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", rejectReq);
    req.end(payload);
  });
}

function openPhoneBuildSse(
  port: number,
  token: string,
  session: string,
): { events: Record<string, unknown>[]; ready: Promise<void>; close: () => void } {
  const events: Record<string, unknown>[] = [];
  let resolveReady: (() => void) | null = null;
  const ready = new Promise<void>((r) => {
    resolveReady = r;
  });
  const req = httpsRequest(
    {
      host: "127.0.0.1",
      port,
      path: "/events",
      method: "GET",
      ...trustedOn(port),
      agent: false,
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Session": session,
      },
    },
    (res) => {
      res.on("error", () => undefined);
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf("\n\n");
        while (idx !== -1) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of frame.split("\n")) {
            if (line.startsWith("data: ")) {
              try {
                const parsed = JSON.parse(line.slice(6)) as Record<string, unknown>;
                events.push(parsed);
                if (parsed["type"] === "hello") {
                  resolveReady?.();
                  resolveReady = null;
                }
              } catch {
                // ignore malformed line
              }
            }
          }
          idx = buf.indexOf("\n\n");
        }
      });
    },
  );
  req.on("error", () => undefined);
  req.end();
  return { events, ready, close: () => req.destroy() };
}

function stubDaemonDesktopProbes(daemon: AstraDaemon): void {
  const adapter = daemon.getPlatformAdapter() as unknown as {
    windowManager?: { layout: () => Promise<unknown> };
    gameDetector?: { activeFullscreenGame: () => Promise<unknown> };
    audioLoopback?: { listStreams: () => Promise<unknown> };
  } | null;
  if (!adapter) return;
  if (adapter.windowManager) {
    adapter.windowManager.layout = () => Promise.resolve({ width: 1920, height: 1080, windows: [] });
  }
  if (adapter.gameDetector) {
    adapter.gameDetector.activeFullscreenGame = () => Promise.resolve(null);
  }
  if (adapter.audioLoopback) {
    adapter.audioLoopback.listStreams = () => Promise.resolve([]);
  }
}

describe("P1-5 Build-Monitoring Regression Suite", () => {
  it("parses first relevant root-cause error across Unreal, TypeScript, Vitest, Cargo, CMake, and Python/Pytest", () => {
    const ueOut = [
      "Building ResonantHorizonEditor...",
      "/opt/UnrealEngine/Engine/Source/Runtime/Core/Public/Templates/SharedPointer.h:88:12: error: cascading template error",
      "Source/ResonantHorizon/Combat/PlayerHealth.cpp(42,15): error C2065: 'MaxShield': undeclared identifier",
      "ERROR: Failed to produce item: Binaries/Win64/UnrealEditor-ResonantHorizon.dll",
      "BUILD FAILED",
    ].join("\n");
    expect(inferBuildJobKind("UnrealBuildTool ResonantHorizonEditor")).toBe("unreal");
    expect(parseBuildLogOutput(ueOut, "unreal", 1).firstError).toMatchObject({
      file: "Source/ResonantHorizon/Combat/PlayerHealth.cpp",
      line: 42,
      column: 15,
      code: "C2065",
    });

    const tscParen = parseBuildLogOutput(
      "src/core/router.ts(18,7): error TS2322: Type 'number' is not assignable to type 'string'.\n",
      "npm",
      2,
    );
    expect(tscParen.firstError).toMatchObject({
      file: "src/core/router.ts",
      line: 18,
      column: 7,
      code: "TS2322",
    });
    const tscColon = parseBuildLogOutput(
      "src/core/router.ts:27:11 - error TS2345: Argument of type 'null' is not assignable.\n",
      "npm",
      2,
    );
    expect(tscColon.firstError).toMatchObject({
      file: "src/core/router.ts",
      line: 27,
      column: 11,
      code: "TS2345",
    });

    const vitestLog = [
      " FAIL  tests/unrealBuildWatch.test.ts > suite > verifies single completion",
      "AssertionError: expected 2 to be 1",
      " ❯ tests/unrealBuildWatch.test.ts:142:21",
    ].join("\n");
    expect(parseBuildLogOutput(vitestLog, "npm", 1).firstError).toMatchObject({
      file: "tests/unrealBuildWatch.test.ts",
      line: 142,
      column: 21,
    });

    const cargoLog = [
      "   Compiling astra-host v0.2.0",
      "error[E0308]: mismatched types",
      "  --> src/sandbox.rs:94:18",
      "error: aborting due to 1 previous error",
    ].join("\n");
    expect(parseBuildLogOutput(cargoLog, "cargo", 101).firstError).toMatchObject({
      file: "src/sandbox.rs",
      line: 94,
      column: 18,
      code: "E0308",
    });

    const cmakeLog = [
      "-- Configuring project CoreEngine",
      "CMake Error at CMakeLists.txt:42 (target_link_libraries):",
      "  Cannot specify link libraries for target 'Engine' which is not built.",
      "-- Configuring incomplete, errors occurred!",
    ].join("\n");
    expect(parseBuildLogOutput(cmakeLog, "generic", 1).firstError).toMatchObject({
      file: "CMakeLists.txt",
      line: 42,
      code: "CMAKE",
    });

    const pyTraceback = [
      "Traceback (most recent call last):",
      '  File "train/lora.py", line 183, in load_dataset',
      "    raise ValueError('empty SDFT dataset')",
      "ValueError: empty SDFT dataset",
    ].join("\n");
    expect(parseBuildLogOutput(pyTraceback, "pytest", 1).firstError).toMatchObject({
      file: "train/lora.py",
      line: 183,
    });
    expect(parseBuildLogOutput(pyTraceback, "pytest", 1).firstError?.message).toContain("ValueError");

    const pytestShort = "tests/test_sync.py:77: AssertionError: expected 200";
    expect(parseBuildLogOutput(pytestShort, "pytest", 1).firstError).toMatchObject({
      file: "tests/test_sync.py",
      line: 77,
    });
  });

  it("deduplicates terminal build completions in AsyncLongBuildTracker across streaming markers and repeated finishBuild calls", () => {
    const updates: LongBuildCompanionUpdate[] = [];
    const tracker = new AsyncLongBuildTracker({
      onCompanionProgress: (u) => updates.push(u),
    });

    tracker.startBuild({ buildId: "dedup-ok", tool: "unreal", projectName: "Orbit" });
    tracker.ingestOutputLine("dedup-ok", "[1/2] Compile Player.cpp");
    tracker.ingestOutputLine("dedup-ok", "[2/2] Link OrbitEditor");
    const term1 = tracker.ingestOutputLine("dedup-ok", "Result: Succeeded");
    const term2 = tracker.ingestOutputLine("dedup-ok", "Total execution time: 3.21 seconds");
    const fin1 = tracker.finishBuild("dedup-ok", { ok: true, exitCode: 0 });
    const fin2 = tracker.finishBuild("dedup-ok", { ok: true, exitCode: 0 });

    expect(term1?.status).toBe("succeeded");
    expect(term2).toBeNull();
    expect(fin1).toBeNull();
    expect(fin2).toBeNull();
    expect(updates.filter((u) => u.buildId === "dedup-ok" && u.status === "succeeded")).toHaveLength(1);

    tracker.startBuild({ buildId: "dedup-red", tool: "npm", projectName: "WebApp" });
    tracker.ingestOutputLine("dedup-red", "src/app.ts(12,5): error TS2322: Type mismatch");
    const red1 = tracker.ingestOutputLine("dedup-red", "Result: Failed");
    const red2 = tracker.ingestOutputLine("dedup-red", "BUILD FAILED");
    const redFin = tracker.finishBuild("dedup-red", { ok: false, exitCode: 1 });
    expect(red1?.status).toBe("failed");
    expect(red1?.firstError).toMatchObject({ line: 12, column: 5, code: "TS2322" });
    expect(red2).toBeNull();
    expect(redFin).toBeNull();
    expect(updates.filter((u) => u.buildId === "dedup-red" && u.status === "failed")).toHaveLength(1);

    tracker.startBuild({ buildId: "false-green", tool: "cmake", projectName: "Core" });
    tracker.ingestOutputLine("false-green", "BUILD SUCCESSFUL");
    const failClosed = tracker.finishBuild("false-green", {
      ok: false,
      exitCode: 2,
      summary: "Post-build packaging step exited with code 2",
    });
    expect(failClosed?.status).toBe("failed");
    expect(tracker.getBuild("false-green")?.status).toBe("failed");
  });

  it(
    "streams tracked build to paired Phone SSE with EXACTLY ONE completed frame and ONE verified outcome, and reconciles orphaned running builds cleanly across daemon restart",
    async () => {
      const root = await makeTempDir("astra-bw-phone-restart-");
      const dataDir = join(root, "data");
      const wsDir = join(root, "ws");
      await mkdir(wsDir, { recursive: true });
      const pass = "build-watch-continuity-passphrase";

      const daemon1 = new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: wsDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: pass,
      });
      await daemon1.start();
      let daemon1Stopped = false;
      cleanups.push(async () => {
        if (!daemon1Stopped) await daemon1.stop();
      });

      const port = await freeBuildWatchPort();
      await daemon1.getConfigStore().update({
        devices: { ...daemon1.getConfigStore().value.devices, stationPort: port },
      });
      const reach = daemon1.getReach();
      if (!reach) throw new Error("Expected daemon Reach");
      await reach.setStation(true);
      const station = reach.station;
      if (!station) throw new Error("Expected running Station");
      await trustStation(station);
      await station.setAccount("captain", "correct-horse-battery-staple");
      const { code } = station.beginPairing();
      const paired = await httpsJsonBuildWatch(port, "/pair", {
        method: "POST",
        body: { code, name: "Owner Phone" },
      });
      const token = String(paired.json["token"] ?? "");
      const signed = await httpsJsonBuildWatch(port, "/sign-in", {
        method: "POST",
        token,
        body: { username: "captain", password: "correct-horse-battery-staple" },
      });
      const session = String(signed.json["session"] ?? "");

      const sse = openPhoneBuildSse(port, token, session);
      cleanups.push(async () => sse.close());
      await sse.ready;

      const tracker = daemon1.getLongBuildTracker();
      tracker.startBuild({
        buildId: "ue-phone-1",
        tool: "unreal",
        projectName: "ResonantHorizon",
        workspace: wsDir,
      });
      tracker.ingestOutputLine("ue-phone-1", "[1/2] Compile Player.cpp");
      tracker.ingestOutputLine("ue-phone-1", "Result: Succeeded");
      tracker.ingestOutputLine("ue-phone-1", "Total execution time: 2.04 seconds");
      tracker.finishBuild("ue-phone-1", { ok: true, exitCode: 0 });
      tracker.finishBuild("ue-phone-1", { ok: true, exitCode: 0 });

      await daemon1.getAmbientContinuity().flushBuildInboxSync();
      await daemon1.getMissionInbox()?.flush();
      await new Promise((r) => setTimeout(r, 80));

      const completedFrames = sse.events.filter((ev) => {
        if (ev["type"] !== "mission-inbox") return false;
        const inbox = ev["inbox"] as { items?: Array<{ taskId?: string; status?: string }> } | undefined;
        return inbox?.items?.some((i) => i.taskId === "build:ue-phone-1" && i.status === "completed");
      });
      expect(completedFrames).toHaveLength(1);

      const desktopItem = daemon1
        .getMissionInbox()
        ?.snapshot()
        .items.find((i) => i.taskId === "build:ue-phone-1");
      expect(desktopItem?.status).toBe("completed");
      expect(desktopItem?.verifiedOutcomes).toHaveLength(1);
      expect(desktopItem?.verifiedOutcomes[0]?.id).toBe("build-verified:ue-phone-1");

      const phoneInbox = await httpsJsonBuildWatch(port, "/api/mission/inbox", { token, session });
      expect(phoneInbox.status).toBe(200);
      const phoneSnap = (phoneInbox.json["inbox"] ?? phoneInbox.json) as {
        items?: Array<{ taskId?: string; status?: string; verifiedOutcomes?: Array<{ id?: string }> }>;
      };
      const phoneItem = phoneSnap?.items?.find((i) => i.taskId === "build:ue-phone-1");
      expect(phoneItem?.status).toBe("completed");
      expect(phoneItem?.verifiedOutcomes).toHaveLength(1);
      expect(phoneItem?.verifiedOutcomes?.[0]?.id).toBe("build-verified:ue-phone-1");

      await daemon1.getMissionInbox()?.upsertTask({
        taskId: "build:crashed-build",
        title: "CMake Build: 35% (CoreLib)",
        summary: "Building CoreLib",
        status: "running",
        progress: "35%",
        source: "mission",
      });
      await daemon1.getMissionInbox()?.flush();
      sse.close();
      await daemon1.stop();
      daemon1Stopped = true;

      const daemon2 = new AstraDaemon({
        dataDirOverride: dataDir,
        workspaceDirOverride: wsDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: pass,
      });
      await daemon2.start();
      cleanups.push(() => daemon2.stop());

      const snapAfterRestart = daemon2.getMissionInbox()?.snapshot();
      const crashedItem = snapAfterRestart?.items.find((i) => i.taskId === "build:crashed-build");
      expect(crashedItem?.status).toBe("stopped");
      expect(crashedItem?.progress).toContain("Interrupted by daemon restart");
      expect(crashedItem?.verifiedOutcomes).toHaveLength(0);

      const survivedCompleted = snapAfterRestart?.items.find((i) => i.taskId === "build:ue-phone-1");
      expect(survivedCompleted?.status).toBe("completed");
      expect(survivedCompleted?.verifiedOutcomes).toHaveLength(1);
    },
    testLimit(30_000),
  );

  it(
    "emits exactly ONE Initiative notification on MissionControl completion (no double-raise) and deduplicates repeated mission IDs",
    async () => {
      const root = await makeTempDir("astra-bw-mission-single-");
      const daemon = new AstraDaemon({
        dataDirOverride: join(root, "data"),
        workspaceDirOverride: join(root, "ws"),
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: "mission-single-pass",
      });
      await daemon.start();
      stubDaemonDesktopProbes(daemon);
      cleanups.push(() => daemon.stop());

      const initiative = daemon.getInitiative();
      const missions = daemon.getMissions();
      const fabric = daemon.getCalmProactivityFabric();
      if (!initiative || !missions || !fabric) {
        throw new Error("Expected initiative, missions, and calmFabric");
      }

      const raisedEvents: ShipEvent[] = [];
      const origRaise = initiative.raise.bind(initiative);
      initiative.raise = (ev: ShipEvent) => {
        raisedEvents.push(ev);
        return origRaise(ev);
      };

      const started = missions.start(
        "Cargo build check",
        `"${process.execPath}" -e "console.log('error[E0308]: mismatched types\\n  --> src/lib.rs:9:4'); process.exit(1)"`,
      );
      await missions.waitForMission(started.id);

      const missionEvents = raisedEvents.filter((e) => e.kind === "mission");
      expect(missionEvents).toHaveLength(1);
      expect(missionEvents[0]?.outsideText).toBe(true);
      expect(missionEvents[0]?.plain).toContain("lib.rs:9:4");

      const finishedMission: Mission = {
        ...started,
        state: "failed",
        finishedAt: new Date().toISOString(),
        output: "error[E0308]: mismatched types\n  --> src/lib.rs:9:4",
      };
      const dupRes = fabric.buildWatcher.observeMission(finishedMission);
      expect(dupRes.ignored).toBe(true);
      expect(dupRes.reason).toBe("duplicate-mission-id");
    },
    testLimit(30_000),
  );

  it(
    "detects freshly overwritten Unreal build logs at line 0, suppresses trailing appends, resists deleted pinned logs, and tears down cleanly on Hands-Off",
    async () => {
      const root = await makeTempDir("astra-bw-overwrite-handsoff-");
      const projDir = join(root, "OrbitProj");
      const srcDir = join(projDir, "Source", "OrbitProj");
      const logsDir = join(projDir, "Saved", "Logs");
      await mkdir(srcDir, { recursive: true });
      await mkdir(logsDir, { recursive: true });

      const projPath = join(projDir, "OrbitProj.uproject");
      const cppPath = join(srcDir, "Thruster.cpp");
      const logFile = join(logsDir, "OrbitProj.log");
      await writeFile(projPath, '{"FileVersion": 3}\n', "utf8");
      await writeFile(cppPath, "// Thruster\n", "utf8");
      await writeFile(
        logFile,
        [
          "Building OrbitProjEditor...",
          `${cppPath}:10:5: error: use of undeclared identifier 'Alpha'`,
          "Result: Failed (OtherCompilationError)",
          "",
        ].join("\n"),
        "utf8",
      );

      const events: UnrealWatchedBuildEvent[] = [];
      const watcher = await watchNextBuild({
        projectPath: projPath,
        pollIntervalMs: 60_000,
        onBuildDetected: (ev) => events.push(ev),
      });
      cleanups.push(async () => watcher.stop());

      await appendFile(logFile, "Total execution time: 1.99 seconds\n", "utf8");
      await watcher.checkNow();
      expect(events).toHaveLength(0);

      await writeFile(
        logFile,
        [
          "Building OrbitProjEditor...",
          `${cppPath}:22:9: error: use of undeclared identifier 'BetaShieldMaxCapacityOverride'`,
          "Result: Failed (OtherCompilationError)",
          "Total execution time: 2.55 seconds",
          "",
        ].join("\n"),
        "utf8",
      );
      await watcher.checkNow();
      expect(events).toHaveLength(1);
      expect(events[0]?.parseResult.firstError?.line).toBe(22);
      expect(events[0]?.parseResult.firstError?.message).toContain("BetaShieldMaxCapacityOverride");

      watcher.stop();
      expect(watcher.active).toBe(false);
      await appendFile(logFile, "Building OrbitProjEditor...\nResult: Succeeded\n", "utf8");
      await watcher.checkNow();
      expect(events).toHaveLength(1);

      const pinnedLog = join(projDir, "cargo.log");
      await writeFile(pinnedLog, "Finished dev [unoptimized] target(s) in 0.9s\n", "utf8");
      const raised: ShipEvent[] = [];
      const fakeInit = {
        raise: (ev: ShipEvent) => {
          raised.push(ev);
          return true;
        },
      } as unknown as Initiative;

      const uWatcher1 = new UniversalBuildWatcher({
        initiative: fakeInit,
        allowedWorkspaces: [projDir],
      });
      uWatcher1.pinJob({
        id: "cargo-pinned",
        label: "Cargo Watch",
        kind: "cargo",
        logFile: pinnedLog,
        notifyOnInitialGreen: true,
      });
      expect(uWatcher1.startPolling("cargo-pinned", 5_000)).toBe(true);
      expect(uWatcher1.activePollTimerCount()).toBe(1);

      const firstPoll = await uWatcher1.pollPinnedLog("cargo-pinned");
      expect(firstPoll.ignored).toBe(false);
      expect(raised).toHaveLength(1);

      const snapshot = uWatcher1.exportSnapshot();
      uWatcher1.dispose();
      expect(uWatcher1.activePollTimerCount()).toBe(0);

      const uWatcher2 = new UniversalBuildWatcher({
        initiative: fakeInit,
        allowedWorkspaces: [projDir],
      });
      uWatcher2.hydrateSnapshot(snapshot);
      const afterRestartPoll = await uWatcher2.pollPinnedLog("cargo-pinned");
      expect(afterRestartPoll.ignored).toBe(true);
      expect(afterRestartPoll.reason).toBe("unchanged");
      expect(raised).toHaveLength(1);

      await unlink(pinnedLog);
      const missingRes = await uWatcher2.pollPinnedLog("cargo-pinned");
      expect(missingRes.ignored).toBe(true);
      expect(missingRes.reason).toBe("log-unreadable");
      uWatcher2.dispose();

      const daemon = new AstraDaemon({
        dataDirOverride: join(root, "daemon-data"),
        workspaceDirOverride: projDir,
        startIpcServer: false,
        skipBackgroundTimers: true,
        encryptionPassphrase: "handsoff-buildwatch-pass",
      });
      await daemon.start();
      stubDaemonDesktopProbes(daemon);
      cleanups.push(() => daemon.stop());

      await writeFile(
        logFile,
        [
          "Building OrbitProjEditor...",
          `${cppPath}:10:5: error: use of undeclared identifier 'Gamma'`,
          "Result: Failed (OtherCompilationError)",
          "",
        ].join("\n"),
        "utf8",
      );
      const diag = await daemon.diagnoseUnrealRedBuild({
        projectPath: projPath,
        watchNext: true,
        pollIntervalMs: 50,
      });
      expect(diag.watcher?.active).toBe(true);

      const daemonBuildWatcher = daemon.getCalmProactivityFabric()?.buildWatcher;
      if (!daemonBuildWatcher) throw new Error("Expected calmFabric.buildWatcher");
      const resumedLog = join(projDir, "resumed-cargo.log");
      await writeFile(resumedLog, "Finished dev [unoptimized] target(s) in 0.4s\n", "utf8");
      daemonBuildWatcher.pinJob({
        id: "handsoff-resume-job",
        label: "HandsOff Resume Cargo",
        kind: "cargo",
        logFile: resumedLog,
        notifyOnInitialGreen: true,
      });
      expect(daemonBuildWatcher.startPolling("handsoff-resume-job", 5_000)).toBe(true);
      expect(daemonBuildWatcher.activePollTimerCount()).toBe(1);

      await daemon.setHandsOff(true);
      expect(diag.watcher?.active).toBe(false);
      expect(daemonBuildWatcher.isPaused()).toBe(true);
      expect(daemonBuildWatcher.activePollTimerCount()).toBe(0);
      expect(daemonBuildWatcher.startPolling("handsoff-resume-job", 5_000)).toBe(false);
      expect((await daemonBuildWatcher.pollPinnedLog("handsoff-resume-job")).reason).toBe(
        "watcher-paused",
      );
      expect(
        daemonBuildWatcher.observeMission({
          id: "m-paused-1",
          title: "Paused Cargo",
          command: "cargo build",
          state: "failed",
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          output: "error[E0308]: mismatched types\n  --> src/main.rs:5:2",
        }).reason,
      ).toBe("watcher-paused");

      // Toggling Hands-Off back OFF resumes buildWatcher cleanly without daemon restart!
      await daemon.setHandsOff(false);
      expect(daemonBuildWatcher.isPaused()).toBe(false);
      expect(daemonBuildWatcher.startPolling("handsoff-resume-job", 5_000)).toBe(true);
      expect(daemonBuildWatcher.activePollTimerCount()).toBe(1);
      const resumedPoll = await daemonBuildWatcher.pollPinnedLog("handsoff-resume-job");
      expect(resumedPoll.ignored).toBe(false);
      const resumedMission = daemonBuildWatcher.observeMission({
        id: "m-resumed-1",
        title: "Resumed Cargo",
        command: "cargo build",
        state: "failed",
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        output: "error[E0308]: mismatched types\n  --> src/main.rs:8:4",
      });
      expect(resumedMission.ignored).toBe(false);
      expect(resumedMission.event?.firstError?.line).toBe(8);
      daemonBuildWatcher.stopPolling("handsoff-resume-job");
    },
    testLimit(30_000),
  );

  it("resolves offline branch provenance cleanly without reflog (historical_mismatch) and enforces standalone monotonic + AsyncLongBuildTracker partial-success guards", async () => {
    const root = await makeTempDir("astra-p1-3-unit-");
    const projDir = join(root, "OrionGame");
    const logsDir = join(projDir, "Saved", "Logs");
    await mkdir(logsDir, { recursive: true });
    await mkdir(join(projDir, ".git", "refs", "heads"), { recursive: true });
    await writeFile(join(projDir, "OrionGame.uproject"), '{"FileVersion":3}', "utf8");
    await writeFile(join(projDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    await writeFile(join(projDir, ".git", "refs", "heads", "main"), "a".repeat(40) + "\n", "utf8");

    // 1. No `.git/logs/HEAD` reflog AND `.git/HEAD` updated AFTER the log -> `historical_mismatch`, NEVER `"main"`!
    const nowSec = Math.floor(Date.now() / 1000);
    await utimes(join(projDir, ".git", "HEAD"), nowSec, nowSec);
    const provenanceNoReflog = resolveBuildLogBranchProvenance({
      projectDir: projDir,
      logText: "Building OrionGameServer...\nResult: Failed\n",
      logTimestampMs: (nowSec - 60) * 1000,
    });
    expect(provenanceNoReflog.branch).toBeNull();
    expect(provenanceNoReflog.currentHeadBranch).toBe("main");
    expect(provenanceNoReflog.branchAttribution).toBe("historical_mismatch");
    expect(provenanceNoReflog.mismatchedWithHead).toBe(true);

    // 2. AsyncLongBuildTracker suppresses all-clear on Editor success while Server is failing in ProjectWatchLedger
    //    AND refuses to reopen newer succeeded Server build with an older failed revision!
    const ledger = new ProjectWatchLedger(join(root, "ledger.json"));
    await ledger.recordBuild({
      canonicalPath: projDir,
      displayName: "OrionGame",
      targetName: "Server",
      status: "failed",
      buildRevision: 5,
      logTimestampMs: (nowSec + 10) * 1000,
      branch: "main",
      firstError: {
        file: "Source/OrionGame/Server/Replication.cpp",
        line: 91,
        message: "undeclared identifier 'NetTick'",
      },
    });
    const trackerUpdates: LongBuildCompanionUpdate[] = [];
    const tracker = new AsyncLongBuildTracker({
      projectWatchLedger: ledger,
      now: () => (nowSec + 20) * 1000,
      onCompanionProgress: (u) => trackerUpdates.push(u),
    });
    tracker.startBuild({
      buildId: "ed-1",
      tool: "unreal",
      projectName: "OrionGame",
      workspace: projDir,
      targetName: "Editor",
      branch: "main",
    });
    const editorDone = tracker.finishBuild("ed-1", { ok: true, exitCode: 0 });
    expect(editorDone?.allClearSuppressed).toBe(true);
    expect(editorDone?.cardTitle).toMatch(/partial: Editor succeeded \(Server still failing\)/i);
    expect(editorDone?.cardSummary).toMatch(/Editor succeeded; Server still failing at .*Replication\.cpp:91/i);
    expect(editorDone?.watchLine).toMatch(/Partial \(Server RED\)/i);

    // Server succeeds at rev 6 -> then late rev 4 failure in AsyncLongBuildTracker MUST NOT emit a reopening failure!
    await ledger.recordBuild({
      canonicalPath: projDir,
      displayName: "OrionGame",
      targetName: "Server",
      status: "succeeded",
      buildRevision: 6,
      logTimestampMs: (nowSec + 30) * 1000,
      branch: "main",
    });
    const updatesBeforeStale = trackerUpdates.length;
    tracker.startBuild({
      buildId: "srv-stale",
      tool: "unreal",
      projectName: "OrionGame",
      workspace: projDir,
      targetName: "Server",
      branch: "main",
      buildRevision: 4,
    });
    const updatesAfterStart = trackerUpdates.length;
    expect(updatesAfterStart).toBe(updatesBeforeStale + 1);
    tracker.finishBuild("srv-stale", { ok: false, exitCode: 1, summary: "stale server failure" });
    // Rejected by ledger monotonicity -> NO reopening failure emitted to companion!
    expect(trackerUpdates.length).toBe(updatesAfterStart);
    await ledger.flush();
    expect(ledger.getSelectedProject()?.targets["Server"]?.status).toBe("succeeded");

    // 3. UniversalBuildWatcher records honest `"rejected"` when notifier declines, NEVER `"delivered"`.
    const watcherEvents: Array<{ status?: string; delivered?: boolean; allClearSuppressed?: boolean }> = [];
    const uni = new UniversalBuildWatcher({
      projectWatchLedger: ledger,
      allowedWorkspaces: [projDir],
      notify: () => ({ status: "rejected", delivered: false, reason: "user denied notification permission" }),
      onEvent: (ev) =>
        watcherEvents.push({
          status: ev.notificationDeliveryStatus,
          delivered: ev.delivered,
          allClearSuppressed: ev.allClearSuppressed,
        }),
    });
    uni.pinJob({
      id: "uni-server-job",
      label: "OrionGame",
      kind: "unreal",
      workspaceDir: projDir,
      targetName: "Server",
      branch: "main",
    });
    const res = uni.recordExitResult("uni-server-job", {
      exitCode: 1,
      output: "Source/OrionGame/Server/Net.cpp(12): error C2065: 'BadVar': undeclared",
      buildRevision: 7,
      logTimestampMs: (nowSec + 40) * 1000,
      branch: "main",
    });
    expect(res.ignored).toBe(false);
    expect(watcherEvents[0]?.status).toBe("rejected");
    expect(watcherEvents[0]?.delivered).toBe(false);

    // 4. Standalone UnrealBuildWatcher (without ledger): older failed log NEVER reopens newer green log!
    const greenLog = join(logsDir, "UBT-Server-New.log");
    await writeFile(greenLog, "Building OrionGameServer...\nResult: Succeeded\n", "utf8");
    await utimes(greenLog, nowSec + 50, nowSec + 50);
    const standaloneEvents: UnrealWatchedBuildEvent[] = [];
    const standaloneWatcher = await watchNextBuild({
      projectPath: join(projDir, "OrionGame.uproject"),
      pollIntervalMs: 60_000,
      branch: "main",
      onBuildDetected: (ev) => standaloneEvents.push(ev),
    });
    cleanups.push(async () => standaloneWatcher.stop());

    const olderFailedLog = join(logsDir, "UBT-Server-Old.log");
    await writeFile(
      olderFailedLog,
      "Building OrionGameServer...\nSource/OrionGame/Server/Old.cpp(4): error C2065: 'Old': undeclared\nResult: Failed\n",
      "utf8",
    );
    await utimes(olderFailedLog, nowSec + 20, nowSec + 20);
    await standaloneWatcher.checkNow();
    expect(standaloneEvents).toEqual([]);

    // 5. Real `git init` + `git checkout -b` reflog verification: offline failure on `feature/broken`
    //    written before real `git checkout -b main` MUST attribute to `feature/broken`, NEVER `main`!
    const realGitRepo = await makeTempDir("astra-p1-3-real-git-");
    const realLogsDir = join(realGitRepo, "Saved", "Logs");
    await mkdir(realLogsDir, { recursive: true });
    await writeFile(join(realGitRepo, "OrionReal.uproject"), '{"FileVersion":3}', "utf8");
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Dev",
      GIT_AUTHOR_EMAIL: "dev@example.invalid",
      GIT_COMMITTER_NAME: "Test Dev",
      GIT_COMMITTER_EMAIL: "dev@example.invalid",
    };
    await execFileAsync("git", ["init", "-b", "feature/broken"], { cwd: realGitRepo, env: gitEnv });
    await execFileAsync("git", ["add", "OrionReal.uproject"], { cwd: realGitRepo, env: gitEnv });
    await execFileAsync("git", ["commit", "-m", "initial"], { cwd: realGitRepo, env: gitEnv });
    const realLog = join(realLogsDir, "UBT-Server.log");
    await writeFile(
      realLog,
      "Building OrionRealServer...\nSource/OrionReal/Server/Net.cpp:42:5: error: undeclared 'X'\nResult: Failed\n",
      "utf8",
    );
    const oldSec = Math.floor(Date.now() / 1000) - 30;
    await utimes(realLog, oldSec, oldSec);
    await execFileAsync("git", ["checkout", "-b", "main"], { cwd: realGitRepo, env: gitEnv });

    const realProv = resolveBuildLogBranchProvenance({
      projectDir: realGitRepo,
      logTimestampMs: oldSec * 1000,
    });
    expect(realProv.branch).toBe("feature/broken");
    expect(realProv.currentHeadBranch).toBe("main");
    expect(realProv.branchAttribution).toBe("git_reflog");
    expect(realProv.mismatchedWithHead).toBe(true);
  }, testLimit(30_000));

  it(
    "never records delivered:true for proactiveEngine-only watchers without a notifier or before an async rejecting notify settles",
    async () => {
      const root = await makeTempDir("astra-p1-3-delivery-honesty-");
      const projDir = join(root, "OrionHonest");
      const logsDir = join(projDir, "Saved", "Logs");
      await mkdir(logsDir, { recursive: true });
      await mkdir(join(projDir, ".git", "refs", "heads"), { recursive: true });
      await writeFile(join(projDir, "OrionHonest.uproject"), '{"FileVersion":3}', "utf8");
      await writeFile(join(projDir, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
      await writeFile(join(projDir, ".git", "refs", "heads", "main"), "b".repeat(40) + "\n", "utf8");
      const nowSec = Math.floor(Date.now() / 1000);
      await utimes(join(projDir, ".git", "HEAD"), nowSec - 60, nowSec - 60);

      const ledger = new ProjectWatchLedger(join(root, "data"));
      await ledger.selectProject({
        canonicalPath: projDir,
        displayName: "OrionHonest",
        branch: "main",
      });

      // 1. UniversalBuildWatcher with proactiveEngine ONLY (no initiative, no notify) -> NOT delivered!
      const uniEventsNoNotifier: Array<{
        raised: boolean;
        status?: string;
        delivered?: boolean;
      }> = [];
      const uniNoNotifier = new UniversalBuildWatcher({
        proactiveEngine: new ProactiveTuningEngine(),
        projectWatchLedger: ledger,
        allowedWorkspaces: [projDir],
        onEvent: (ev) =>
          uniEventsNoNotifier.push({
            raised: ev.raised,
            status: ev.notificationDeliveryStatus,
            delivered: ev.delivered,
          }),
      });
      uniNoNotifier.pinJob({
        id: "uni-no-notifier",
        label: "OrionHonest",
        kind: "unreal",
        workspaceDir: projDir,
        targetName: "Server",
        branch: "main",
      });
      uniNoNotifier.recordExitResult("uni-no-notifier", {
        exitCode: 1,
        output: "Source/OrionHonest/Server/Net.cpp(10): error C2065: 'X': undeclared",
        buildRevision: 1,
        logTimestampMs: nowSec * 1000,
        branch: "main",
      });
      await new Promise((r) => setTimeout(r, 30));
      await ledger.flush();
      expect(uniEventsNoNotifier).toHaveLength(1);
      expect(uniEventsNoNotifier[0]?.raised).toBe(false);
      expect(uniEventsNoNotifier[0]?.status).toBe("not_attempted");
      expect(uniEventsNoNotifier[0]?.delivered).toBe(false);
      expect(ledger.getSelectedProject()?.targets["Server"]?.notificationDeliveryStatus).not.toBe(
        "delivered",
      );
      expect(ledger.getSelectedProject()?.targets["Server"]?.notificationDelivered).not.toBe(true);

      // 2. UnrealBuildWatcher with proactiveEngine ONLY (no notify) -> NOT delivered, ledger stays non-delivered!
      const unrealEvents: UnrealWatchedBuildEvent[] = [];
      const uWatcher = await watchNextBuild({
        projectPath: join(projDir, "OrionHonest.uproject"),
        pollIntervalMs: 60_000,
        branch: "main",
        proactiveEngine: new ProactiveTuningEngine(),
        projectWatchLedger: ledger,
        onBuildDetected: (ev) => unrealEvents.push(ev),
      });
      cleanups.push(async () => uWatcher.stop());

      const editorLog = join(logsDir, "UBT-Editor-ProactiveOnly.log");
      await writeFile(
        editorLog,
        "Building OrionHonestEditor...\nSource/OrionHonest/Editor/UI.cpp(18): error C2065: 'Y': undeclared\nResult: Failed\n",
        "utf8",
      );
      await utimes(editorLog, nowSec + 5, nowSec + 5);
      await uWatcher.checkNow();
      await ledger.flush();
      expect(unrealEvents).toHaveLength(1);
      expect(unrealEvents[0]?.notificationDeliveryStatus).toBe("not_attempted");
      expect(unrealEvents[0]?.delivered).toBe(false);
      expect(ledger.getSelectedProject()?.targets["Editor"]?.notificationDeliveryStatus).not.toBe(
        "delivered",
      );
      expect(ledger.getSelectedProject()?.targets["Editor"]?.notificationDelivered).not.toBe(true);

      // 3. UniversalBuildWatcher with proactiveEngine + async rejecting notify -> NEVER emits delivered:true synchronously,
      //    and settles honestly in ProjectWatchLedger as rejected / delivered:false!
      let resolveRejectNotify!: (v: {
        delivered: boolean;
        status: "rejected";
        reason: string;
      }) => void;
      const asyncNotifyPromise = new Promise<{
        delivered: boolean;
        status: "rejected";
        reason: string;
      }>((resolveFn) => {
        resolveRejectNotify = resolveFn;
      });
      const asyncEvents: Array<{ status?: string; delivered?: boolean }> = [];
      const uniAsyncReject = new UniversalBuildWatcher({
        proactiveEngine: new ProactiveTuningEngine(),
        projectWatchLedger: ledger,
        allowedWorkspaces: [projDir],
        notify: () => asyncNotifyPromise,
        onEvent: (ev) =>
          asyncEvents.push({
            status: ev.notificationDeliveryStatus,
            delivered: ev.delivered,
          }),
      });
      uniAsyncReject.pinJob({
        id: "uni-async-reject",
        label: "OrionHonest",
        kind: "unreal",
        workspaceDir: projDir,
        targetName: "Client",
        branch: "main",
      });
      uniAsyncReject.recordExitResult("uni-async-reject", {
        exitCode: 1,
        output: "Source/OrionHonest/Client/Hud.cpp(22): error C2065: 'Z': undeclared",
        buildRevision: 2,
        logTimestampMs: (nowSec + 10) * 1000,
        branch: "main",
      });
      // Immediately upon emit (BEFORE async notify settles): MUST NOT claim delivered!
      expect(asyncEvents).toHaveLength(1);
      expect(asyncEvents[0]?.delivered).toBe(false);
      expect(asyncEvents[0]?.status).toBe("not_attempted");

      // Now settle the async notifier with permission_denied rejection -> ledger records honest "rejected"!
      resolveRejectNotify({ delivered: false, status: "rejected", reason: "permission_denied" });
      await vi.waitFor(
        async () => {
          await ledger.flush();
          const clientTarget = ledger.getSelectedProject()?.targets["Client"];
          expect(clientTarget?.notificationDeliveryStatus).toBe("rejected");
          expect(clientTarget?.notificationDelivered).toBe(false);
        },
        { timeout: 5_000 },
      );

      // 4. Async throwing `notify` (even alongside an Initiative) MUST NEVER emit delivered:true synchronously
      //    and MUST settle into ledger as `"rejected"` / `notificationDelivered: false`.
      const throwEvents: Array<{ status?: string; delivered?: boolean }> = [];
      const uniAsyncThrow = new UniversalBuildWatcher({
        initiative: { raise: () => true } as unknown as Initiative,
        projectWatchLedger: ledger,
        allowedWorkspaces: [projDir],
        notify: () => Promise.reject(new Error("EPERM: notification permission refused")),
        onEvent: (ev) =>
          throwEvents.push({
            status: ev.notificationDeliveryStatus,
            delivered: ev.delivered,
          }),
      });
      uniAsyncThrow.pinJob({
        id: "uni-async-throw",
        label: "OrionHonest",
        kind: "unreal",
        workspaceDir: projDir,
        targetName: "LinuxServer",
        branch: "main",
      });
      uniAsyncThrow.recordExitResult("uni-async-throw", {
        exitCode: 1,
        output: "Source/OrionHonest/Server/Net.cpp(99): error C2065: 'Q': undeclared",
        buildRevision: 3,
        logTimestampMs: (nowSec + 15) * 1000,
        branch: "main",
      });
      expect(throwEvents).toHaveLength(1);
      expect(throwEvents[0]?.delivered).toBe(false);
      expect(throwEvents[0]?.status).toBe("not_attempted");
      await vi.waitFor(
        async () => {
          await ledger.flush();
          const linuxTarget = ledger.getSelectedProject()?.targets["LinuxServer"];
          expect(linuxTarget?.notificationDeliveryStatus).toBe("rejected");
          expect(linuxTarget?.notificationDelivered).toBe(false);
        },
        { timeout: 5_000 },
      );
    },
    testLimit(30_000),
  );

  it(
    "Audit #4b: real git checkout -b with identical checkout & log timestamps never assigns old failure to the new branch",
    async () => {
      const repoDir = await makeTempDir("astra-audit4b-real-git-tie-");
      const logsDir = join(repoDir, "Saved", "Logs");
      await mkdir(logsDir, { recursive: true });
      const uproject = join(repoDir, "OrionReal.uproject");
      await writeFile(uproject, '{"FileVersion":3}', "utf8");
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: "Test Dev",
        GIT_AUTHOR_EMAIL: "dev@example.invalid",
        GIT_COMMITTER_NAME: "Test Dev",
        GIT_COMMITTER_EMAIL: "dev@example.invalid",
      };
      await execFileAsync("git", ["init", "-b", "main"], { cwd: repoDir, env: gitEnv });
      await execFileAsync("git", ["add", "OrionReal.uproject"], { cwd: repoDir, env: gitEnv });
      await execFileAsync("git", ["commit", "-m", "initial"], { cwd: repoDir, env: gitEnv });

      const failLog = join(logsDir, "UBT-Server.log");
      await writeFile(
        failLog,
        "Building OrionRealServer...\nSource/OrionReal/Server/Net.cpp:42:5: error: undeclared 'MainErr'\nResult: Failed\n",
        "utf8",
      );
      await execFileAsync("git", ["checkout", "-b", "feat/new-branch"], { cwd: repoDir, env: gitEnv });

      // Force identical timestamp between `.git/HEAD` and the old `main` failure log (exact ms tie!)
      const headStat = statSync(join(repoDir, ".git", "HEAD"));
      const exactCheckoutDate = new Date(Math.trunc(headStat.mtimeMs));
      await utimes(join(repoDir, ".git", "HEAD"), exactCheckoutDate, exactCheckoutDate);
      await utimes(failLog, exactCheckoutDate, exactCheckoutDate);

      const provTie = resolveBuildLogBranchProvenance({
        projectDir: repoDir,
        logTimestampMs: Math.trunc(statSync(failLog).mtimeMs),
      });
      expect(provTie.branch).toBe("main");
      expect(provTie.currentHeadBranch).toBe("feat/new-branch");
      expect(provTie.branchAttribution).toBe("git_reflog");
      expect(provTie.mismatchedWithHead).toBe(true);

      const ledger = new ProjectWatchLedger(join(repoDir, "ledger.json"));
      const diagTie = await diagnoseRedBuild({
        projectPath: uproject,
        logPath: failLog,
        projectWatchLedger: ledger,
        watchNext: false,
      });
      expect(diagTie.ok).toBe(false);
      expect(diagTie.branchMismatched).toBe(true);
      expect(diagTie.branch).toBe("main");
      expect(diagTie.currentHeadBranch).toBe("feat/new-branch");
      expect(diagTie.reason).toBe("historical_branch_mismatch");

      // Genuine post-checkout log (`logMtimeMs > checkoutMs`) IS attributed cleanly to `feat/new-branch`!
      const afterDate = new Date(Math.trunc(headStat.mtimeMs) + 2_000);
      await utimes(failLog, afterDate, afterDate);
      const diagAfter = await diagnoseRedBuild({
        projectPath: uproject,
        logPath: failLog,
        projectWatchLedger: ledger,
        watchNext: false,
      });
      expect(diagAfter.ok).toBe(true);
      expect(diagAfter.status).toBe("red");
      expect(diagAfter.branch).toBe("feat/new-branch");
      expect(diagAfter.branchAttribution).toBe("current_head");
      expect(diagAfter.branchMismatched).toBe(false);
    },
    testLimit(30_000),
  );
});
