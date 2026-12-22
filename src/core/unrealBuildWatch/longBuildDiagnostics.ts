import { basename } from "node:path";
import {
  formatPartialTargetSuccessSummary,
  type ProjectWatchLedger,
  type ProjectWatchUnresolvedFailure,
} from "../projectWatchLedger.ts";
import { withoutSecrets } from "../secrets.ts";
import {
  CLANG_ERROR_RE,
  LLD_LINK_ERROR_RE,
  MSVC_ERROR_RE,
  MSVC_LINK_ERROR_RE,
  SUMMARY_NOISE_RE,
  UHT_PREFIX_ERROR_RE,
  classifyErrorPath,
} from "./logParsing.ts";
import type {
  LongBuildCompanionUpdate,
  LongBuildErrorDiagnostic,
  LongBuildJumpTarget,
  LongBuildSnapshot,
  LongBuildStatus,
  LongBuildTool,
} from "./types.ts";

export const MAX_TRACKED_LONG_BUILDS = 8;
export const MAX_DIAGNOSTICS_PER_LONG_BUILD = 100;
export const MAX_LONG_BUILD_RAW_LINE_CHARS = 8_192;
export const MAX_LONG_BUILD_MESSAGE_CHARS = 300;
const MAX_LONG_BUILD_FILE_CHARS = 512;
const MAX_LONG_BUILD_CODE_CHARS = 64;
export const MAX_LONG_BUILD_STEP_CHARS = 120;
export const MAX_LONG_BUILD_PROJECT_CHARS = 100;

export interface InternalTrackedBuild {
  buildId: string;
  tool: LongBuildTool;
  projectName: string;
  workspace?: string;
  targetName?: string;
  branch?: string;
  commitSha?: string;
  buildRevision?: number;
  status: LongBuildStatus;
  progressPct: number;
  errorCount: number;
  warningCount: number;
  firstError: LongBuildErrorDiagnostic | null;
  firstErrorInProject: boolean;
  diagnostics: LongBuildErrorDiagnostic[];
  currentStep?: string;
  cancelReason?: string;
  startedAtMs: number;
  updatedAtMs: number;
  completedAtMs?: number;
  completedSteps: number;
  expectedSteps?: number;
  onCancel?: (reason: string) => void;
  jumpedToError: boolean;
  terminalEmitted: boolean;
}

const LONG_BUILD_TOOL_LABELS: Readonly<Record<LongBuildTool, string>> = {
  unreal: "Unreal Build",
  cmake: "CMake Build",
  ctest: "CTest",
  gradle: "Gradle Build",
  maven: "Maven Build",
  cargo: "Cargo Build",
  npm: "TypeScript/Vitest Build",
  pytest: "Pytest Suite",
};

export const FRACTION_PROGRESS_RE = /^\s*\[\s*(\d+)\s*\/\s*(\d+)\s*\]\s*(.*)$/;
export const PERCENT_PROGRESS_RE = /^\s*\[\s*(\d{1,3})%\s*\]\s*(.*)$/;
export const CTEST_PROGRESS_RE = /^\s*(\d+)\s*\/\s*(\d+)\s+Test\s+#\d+:\s*(.+)$/;
export const GRADLE_TASK_RE = /^>\s*Task\s+(:[^\s]+)(?:\s+([A-Z-]+))?$/;
export const MAVEN_MODULE_PROGRESS_RE = /^\[INFO\]\s+Building\s+(.+?)\s+\[(\d+)\/(\d+)\]\s*$/;
export const MAVEN_GOAL_RE = /^\[INFO\]\s+---\s+([^\s]+)\s+/;

// Kotlin / Gradle errors:
// `e: file:///proj/App.kt:42:12 Unresolved reference: foo`
// `e: /proj/App.kt: (42, 12): Unresolved reference: foo`
const KOTLIN_FILE_URI_ERROR_RE = /^e:\s*file:\/\/((?:\/?[A-Za-z]:)?[^:]+):(\d+):(\d+)\s+(.+)$/;
const KOTLIN_PATH_ERROR_RE =
  /^e:\s*(.+?\.(?:kt|kts|java)):(?:\s*\((\d+),\s*(\d+)\)|(\d+):(\d+))[:\s]+(.+)$/;

// Maven / javac errors:
// `[ERROR] /proj/src/Main.java:[42,12] cannot find symbol`
// `/proj/src/Main.java:42: error: cannot find symbol`
const MAVEN_JAVAC_ERROR_RE =
  /^(?:\[ERROR\]\s+)?(.+?\.(?:java|kt|scala|groovy)):(?:\[(\d+),(\d+)\]|(\d+)(?::(\d+))?)(?::\s*(?:error:\s*)?|\s+)(.+)$/;

// CMake error: `CMake Error at CMakeLists.txt:42 (target_link_libraries): ...`
const CMAKE_ERROR_RE = /^CMake Error at\s+(.+?):(\d+)\s*\(([^)]+)\)\s*:\s*(.*)$/;

// CTest failure: `3/12 Test #3: PhysicsBounds ....***Failed 0.14 sec`
const CTEST_FAIL_RE = /^\s*\d+\/\d+\s+Test\s+#\d+:\s*([^\s.]+).*?\*{3}Failed\b(.*)$/i;

export const LONG_BUILD_WARNING_RE =
  /(?:\bwarning(?:\s+[A-Z]+\d+)?\s*:|^w:\s|^\[WARNING\]|^CMake Warning\b)/i;

export const LONG_BUILD_RED_TERMINAL_RE =
  /(?:\bBUILD\s+FAILED\b|\bResult:\s*Failed\b|\bUnrealBuildTool\s+failed\b|\bOtherCompilationError\b|\bLive\s+coding\s+failed\b|\bCompilation\s+failed\b|\[INFO\]\s+BUILD\s+FAILURE\b|^FAILURE:\s+Build\s+failed\b|\bErrors\s+while\s+running\s+CTest\b|--\s*Configuring\s+incomplete,\s+errors\s+occurred)/i;

export const LONG_BUILD_GREEN_TERMINAL_RE =
  /(?:\bBUILD\s+SUCCESSFUL\b|\bResult:\s*Succeeded\b|\bLive\s+coding\s+succeeded\b|\[INFO\]\s+BUILD\s+SUCCESS\b|\b100%\s+tests\s+passed,\s+0\s+tests\s+failed\b)/i;

export function scrubBounded(raw: string, maxChars: number): string {
  return withoutSecrets(raw).replace(/\s+/g, " ").trim().slice(0, maxChars);
}

export function formatDurationShort(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.round(elapsedMs / 1_000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m${secs.toString().padStart(2, "0")}s`;
}

export function parseSingleLineDiagnostic(
  trimmed: string,
  workspace?: string,
): { diagnostic: LongBuildErrorDiagnostic; inProject: boolean } | null {
  if (SUMMARY_NOISE_RE.test(trimmed)) return null;

  const makeDiag = (
    rawFile: string,
    line: number,
    column: number | undefined,
    message: string,
    code?: string,
  ): { diagnostic: LongBuildErrorDiagnostic; inProject: boolean } => {
    const cleanFile = rawFile.trim();
    const pathInfo = cleanFile
      ? classifyErrorPath(cleanFile, workspace)
      : { file: "", inProject: false };
    const safeFile = scrubBounded(pathInfo.file, MAX_LONG_BUILD_FILE_CHARS);
    const safeRel = pathInfo.relativeFile
      ? scrubBounded(pathInfo.relativeFile, MAX_LONG_BUILD_FILE_CHARS)
      : undefined;
    const safeMsg = scrubBounded(message, MAX_LONG_BUILD_MESSAGE_CHARS) || "Build error";
    const safeCode = code ? scrubBounded(code, MAX_LONG_BUILD_CODE_CHARS) : undefined;
    return {
      diagnostic: {
        file: safeFile,
        ...(safeRel ? { relativeFile: safeRel } : {}),
        line: Math.max(1, Math.trunc(line)),
        ...(column !== undefined ? { column: Math.max(1, Math.trunc(column)) } : {}),
        ...(safeCode ? { code: safeCode } : {}),
        message: safeMsg,
      },
      inProject: pathInfo.inProject,
    };
  };

  // 1. UHT prefix style
  const uht = UHT_PREFIX_ERROR_RE.exec(trimmed);
  if (uht?.[1] && uht[2] && uht[4]) {
    return makeDiag(
      uht[1],
      Number.parseInt(uht[2], 10),
      uht[3] ? Number.parseInt(uht[3], 10) : 1,
      uht[4],
      "UHT",
    );
  }

  // 2. MSVC / UHT suffix style
  const msvc = MSVC_ERROR_RE.exec(trimmed);
  if (msvc?.[1] && msvc[2] && msvc[5]) {
    return makeDiag(
      msvc[1],
      Number.parseInt(msvc[2], 10),
      msvc[3] ? Number.parseInt(msvc[3], 10) : 1,
      msvc[5],
      msvc[4]?.trim(),
    );
  }

  // 3. Clang / GCC style
  const clang = CLANG_ERROR_RE.exec(trimmed);
  if (clang?.[1] && clang[2] && clang[4]) {
    const flagCode = /\[(-[A-Za-z0-9_=-]+)\]\s*$/.exec(clang[4])?.[1];
    return makeDiag(
      clang[1],
      Number.parseInt(clang[2], 10),
      clang[3] ? Number.parseInt(clang[3], 10) : 1,
      clang[4],
      flagCode,
    );
  }

  // 4. Kotlin / Gradle `e: file:///path.kt:line:col msg`
  const ktUri = KOTLIN_FILE_URI_ERROR_RE.exec(trimmed);
  if (ktUri?.[1] && ktUri[2] && ktUri[3] && ktUri[4]) {
    return makeDiag(
      ktUri[1],
      Number.parseInt(ktUri[2], 10),
      Number.parseInt(ktUri[3], 10),
      ktUri[4],
      "KOTLIN",
    );
  }

  const ktPath = KOTLIN_PATH_ERROR_RE.exec(trimmed);
  if (ktPath?.[1] && ktPath[6]) {
    const ln = ktPath[2] ?? ktPath[4] ?? "1";
    const col = ktPath[3] ?? ktPath[5] ?? "1";
    return makeDiag(
      ktPath[1],
      Number.parseInt(ln, 10),
      Number.parseInt(col, 10),
      ktPath[6],
      "KOTLIN",
    );
  }

  // 5. Maven / javac `[ERROR] /path/File.java:[42,12] msg`
  const mvn = MAVEN_JAVAC_ERROR_RE.exec(trimmed);
  if (mvn?.[1] && mvn[6]) {
    const ln = mvn[2] ?? mvn[4] ?? "1";
    const col = mvn[3] ?? mvn[5];
    if (trimmed.startsWith("[ERROR]") || /\berror:/i.test(trimmed)) {
      return makeDiag(
        mvn[1],
        Number.parseInt(ln, 10),
        col ? Number.parseInt(col, 10) : 1,
        mvn[6],
        "JAVAC",
      );
    }
  }

  // 6. CMake `CMake Error at CMakeLists.txt:42 (target_link_libraries): ...`
  const cmake = CMAKE_ERROR_RE.exec(trimmed);
  if (cmake?.[1] && cmake[2] && cmake[3]) {
    const msg = cmake[4]?.trim() || `CMake error in ${cmake[3]}`;
    return makeDiag(cmake[1], Number.parseInt(cmake[2], 10), 1, msg, "CMAKE");
  }

  // 7. CTest failure
  const ctest = CTEST_FAIL_RE.exec(trimmed);
  if (ctest?.[1]) {
    const detail = ctest[2]?.trim() ? ` (${ctest[2].trim()})` : "";
    return {
      diagnostic: {
        file: "",
        line: 1,
        code: "CTEST",
        message: scrubBounded(`Test ${ctest[1]} failed${detail}`, MAX_LONG_BUILD_MESSAGE_CHARS),
      },
      inProject: true,
    };
  }

  // 8. TypeScript / Vitest / Cargo / Python diagnostics
  const tsErr =
    /^(.+?\.[a-z]{1,5})(?:\((\d+),(\d+)\)|:(\d+):(\d+))\s*[-:]\s*error\s+(TS\d+):\s*(.+)$/i.exec(
      trimmed,
    );
  if (tsErr?.[1] && tsErr[7]) {
    const ln = Number.parseInt(tsErr[2] ?? tsErr[4] ?? "1", 10);
    const col = Number.parseInt(tsErr[3] ?? tsErr[5] ?? "1", 10);
    return makeDiag(tsErr[1], ln, col, tsErr[7], tsErr[6]);
  }
  const vitestLoc = /^❯\s+(.+?\.[a-z]{1,5}):(\d+):(\d+)(?:\s+(.+))?$/i.exec(trimmed);
  if (vitestLoc?.[1] && vitestLoc[2]) {
    return makeDiag(
      vitestLoc[1],
      Number.parseInt(vitestLoc[2], 10),
      Number.parseInt(vitestLoc[3] ?? "1", 10),
      vitestLoc[4] || "Vitest test failure",
      "VITEST",
    );
  }
  const pyShort = /^([^\s:]+\.py):(\d+):\s*([A-Za-z_]*Error(?::\s*.+)?|AssertionError.*)$/.exec(trimmed);
  if (pyShort?.[1] && pyShort[2] && pyShort[3]) {
    return makeDiag(pyShort[1], Number.parseInt(pyShort[2], 10), 1, pyShort[3], "PYTEST");
  }
  const cargoLoc = /^-->\s*(.+?\.rs):(\d+):(\d+)/.exec(trimmed);
  if (cargoLoc?.[1] && cargoLoc[2]) {
    return makeDiag(
      cargoLoc[1],
      Number.parseInt(cargoLoc[2], 10),
      Number.parseInt(cargoLoc[3] ?? "1", 10),
      "Rust compiler error",
      "CARGO",
    );
  }

  // 9. Linker errors
  const msvcLink = MSVC_LINK_ERROR_RE.exec(trimmed);
  if (msvcLink?.[1] && msvcLink[2] && msvcLink[3]) {
    return makeDiag(msvcLink[1], 1, 1, msvcLink[3], msvcLink[2]);
  }
  const lldLink = LLD_LINK_ERROR_RE.exec(trimmed);
  if (lldLink?.[1]) {
    return makeDiag("", 1, 1, lldLink[1], "LINK");
  }

  return null;
}

export function formatCompanionUpdateImpl(
  b: InternalTrackedBuild,
  snap: LongBuildSnapshot,
  projectWatchLedger: ProjectWatchLedger | undefined,
): LongBuildCompanionUpdate {
  const label = LONG_BUILD_TOOL_LABELS[b.tool];
  const errLoc = b.firstError?.file
    ? `${basename(b.firstError.file)}:${b.firstError.line}`
    : (b.firstError?.code ?? "");
  const errCountWord = b.errorCount === 1 ? "1 error" : `${b.errorCount} errors`;
  const durationStr = formatDurationShort(snap.elapsedMs);

  let cardTitle: string;
  let cardSummary: string;
  let watchLine: string;
  let inboxStatus: "running" | "failed" | "completed" | "stopped";
  let inboxProgress: string;

  let allClearSuppressed = false;
  let unresolvedSiblingFailures: ProjectWatchUnresolvedFailure[] = [];

  if (b.status === "cancelled") {
    const reasonPart = b.cancelReason ? ` (${b.cancelReason})` : "";
    cardTitle = `${label} cancelled${reasonPart}`;
    cardSummary = `${b.projectName}: build cancelled after ${durationStr}${reasonPart}.`;
    watchLine = `${label}: Cancelled`;
    inboxStatus = "stopped";
    inboxProgress = `Cancelled at ${b.progressPct}%`;
  } else if (b.status === "failed") {
    cardTitle =
      b.errorCount > 0 && errLoc
        ? `${label} failed: ${errCountWord} — ${errLoc}`
        : b.errorCount > 0
          ? `${label} failed: ${errCountWord}`
          : `${label} failed (${b.projectName})`;
    cardSummary = b.firstError
      ? `${b.projectName} (${durationStr}): ${errLoc ? `${errLoc} — ` : ""}${b.firstError.message}`
      : `${b.projectName} failed after ${durationStr}.`;
    watchLine = errLoc ? `${label} RED: ${errLoc}` : `${label} RED (${b.errorCount} err)`;
    inboxStatus = "failed";
    inboxProgress = `${b.progressPct}% (${errCountWord})`;
  } else if (b.status === "succeeded") {
    const targetName = b.targetName || (b.tool === "unreal" ? "Editor" : b.tool);
    if (projectWatchLedger && !projectWatchLedger.isLocked() && b.workspace) {
      unresolvedSiblingFailures = projectWatchLedger.getUnresolvedSiblingFailures({
        canonicalPath: b.workspace,
        excludeTargetName: targetName,
        ...(b.branch ? { branch: b.branch } : {}),
      });
    }
    if (unresolvedSiblingFailures.length > 0) {
      allClearSuppressed = true;
      const failingNames = unresolvedSiblingFailures.map((f) => f.targetName).join(", ");
      cardTitle = `${label} partial: ${targetName} succeeded (${failingNames} still failing)`;
      cardSummary = formatPartialTargetSuccessSummary(
        b.projectName,
        targetName,
        unresolvedSiblingFailures,
      );
      watchLine = `${label}: Partial (${failingNames} RED)`;
      inboxStatus = "completed";
      inboxProgress = `Partial (${failingNames} still failing)`;
    } else {
      cardTitle = `${label} succeeded: 100% (${b.projectName})`;
      cardSummary = `${b.projectName} built cleanly in ${durationStr} (${b.warningCount} warning${b.warningCount === 1 ? "" : "s"}).`;
      watchLine = `${label}: Green (${durationStr})`;
      inboxStatus = "completed";
      inboxProgress = "100%";
    }
  } else {
    if (b.errorCount > 0) {
      cardTitle = errLoc
        ? `${label}: ${b.progressPct}% (${errCountWord} — ${errLoc})`
        : `${label}: ${b.progressPct}% (${errCountWord})`;
      cardSummary = b.firstError
        ? `${b.projectName} (${durationStr}): ${b.firstError.message}`
        : `${b.projectName}: ${errCountWord} so far (${durationStr}).`;
      watchLine = errLoc
        ? `${label} ${b.progressPct}% (${b.errorCount} err: ${errLoc})`
        : `${label} ${b.progressPct}% (${b.errorCount} err)`;
    } else {
      cardTitle = `${label}: ${b.progressPct}% (${b.projectName})`;
      cardSummary = b.currentStep
        ? `${b.projectName} (${durationStr}): ${b.currentStep}`
        : `${b.projectName}: ${b.status === "queued" ? "queued" : "building"} (${durationStr}).`;
      watchLine = `${label}: ${b.progressPct}%`;
    }
    inboxStatus = "running";
    inboxProgress = `${b.progressPct}%`;
  }

  const jumpToError: LongBuildJumpTarget | undefined =
    (b.status === "failed" || b.errorCount > 0) && b.firstError && b.firstError.file
      ? {
          ...(b.workspace ? { workspace: b.workspace } : {}),
          file: b.firstError.file,
          line: b.firstError.line,
          column: b.firstError.column ?? 1,
        }
      : undefined;

  return {
    buildId: b.buildId,
    tool: b.tool,
    projectName: b.projectName,
    status: b.status,
    progressPct: b.progressPct,
    elapsedMs: snap.elapsedMs,
    errorCount: b.errorCount,
    warningCount: b.warningCount,
    firstError: snap.firstError,
    cardTitle: scrubBounded(cardTitle, 140),
    cardSummary: scrubBounded(cardSummary, 400),
    watchLine: scrubBounded(watchLine, 80),
    ...(allClearSuppressed ? { allClearSuppressed: true, unresolvedSiblingFailures } : {}),
    ...(jumpToError ? { jumpToError } : {}),
    inboxTask: {
      taskId: `build:${b.buildId}`,
      title: scrubBounded(cardTitle, 140),
      summary: scrubBounded(cardSummary, 400),
      status: inboxStatus,
      progress: inboxProgress,
    },
  };
}
