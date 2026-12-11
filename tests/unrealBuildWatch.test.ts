import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { IdeOpenLocationQuery, IdeOpenLocationResponse } from "../src/core/ideBridge.ts";
import { ProactiveTuningEngine, type ProactiveEmission } from "../src/core/proactiveTuning.ts";
import { SharedAttention } from "../src/core/sharedAttention.ts";
import {
  detectActiveUnrealProject,
  diagnoseRedBuild,
  parseUnrealBuildLog,
  watchNextBuild,
  type UnrealBuildWatcher,
  type UnrealWatchedBuildEvent,
} from "../src/core/unrealBuildWatch.ts";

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
