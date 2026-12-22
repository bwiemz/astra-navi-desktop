import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, watch, type FSWatcher } from "node:fs";
import { join, resolve } from "node:path";
import { isPathInsideWorkspace, resolveCanonicalPathSync, type IdeBridgeServer } from "./ideBridge.ts";
import {
  readGitHeadContextSync,
  resolveBuildLogBranchProvenance,
  type ProjectWatchLedger,
} from "./projectWatchLedger.ts";
import {
  diagnoseRedBuildImpl,
  type RedBuildDiagnosisBase,
} from "./unrealBuildWatch/diagnoseImpl.ts";
import {
  extractUnrealBuildTargetImpl,
  makeProjectInfo,
  parseUnrealBuildLogImpl,
  stripAnsi,
  stripUeLogPrefix,
} from "./unrealBuildWatch/logParsing.ts";
import {
  CTEST_PROGRESS_RE,
  FRACTION_PROGRESS_RE,
  GRADLE_TASK_RE,
  LONG_BUILD_GREEN_TERMINAL_RE,
  LONG_BUILD_RED_TERMINAL_RE,
  LONG_BUILD_WARNING_RE,
  MAVEN_GOAL_RE,
  MAVEN_MODULE_PROGRESS_RE,
  MAX_DIAGNOSTICS_PER_LONG_BUILD,
  MAX_LONG_BUILD_MESSAGE_CHARS,
  MAX_LONG_BUILD_PROJECT_CHARS,
  MAX_LONG_BUILD_RAW_LINE_CHARS,
  MAX_LONG_BUILD_STEP_CHARS,
  MAX_TRACKED_LONG_BUILDS,
  PERCENT_PROGRESS_RE,
  formatCompanionUpdateImpl,
  parseSingleLineDiagnostic,
  scrubBounded,
  type InternalTrackedBuild,
} from "./unrealBuildWatch/longBuildDiagnostics.ts";
import type {
  AsyncLongBuildTrackerOptions,
  DiagnoseRedBuildContext,
  LongBuildCompanionUpdate,
  LongBuildErrorDiagnostic,
  LongBuildSnapshot,
  LongBuildStatus,
  StartLongBuildInput,
  UnrealBuildParseResult,
  UnrealBuildStatus,
  UnrealProjectInfo,
  UnrealWatchedBuildEvent,
  WatchNextBuildOptions,
} from "./unrealBuildWatch/types.ts";
import {
  evaluateWatchedBuildLogImpl,
  snapshotWatcherBaselineImpl,
  type LogBaseline,
} from "./unrealBuildWatch/watcherCheck.ts";

/**
 * Unreal Engine Red-Build Diagnosis, Log Parser & Next-Build Watcher.
 *
 * Parses real Unreal Build Tool (UBT), Unreal Header Tool (UHT), MSVC, and Clang/GCC
 * build logs to isolate the first root-cause project source error (skipping trailing
 * UBT summary noise), navigates VS Code directly to `file:line:column` via the
 * workspace-contained `IdeBridgeServer.openLocation(...)`, updates `SharedAttention`,
 * and watches `Saved/Logs/` for the next build run routed through `ProactiveTuningEngine`.
 */

export type {
  AsyncLongBuildTrackerOptions,
  DetectUnrealProjectContext,
  DiagnoseRedBuildContext,
  LongBuildCompanionUpdate,
  LongBuildErrorDiagnostic,
  LongBuildJumpTarget,
  LongBuildSnapshot,
  LongBuildStatus,
  LongBuildTool,
  StartLongBuildInput,
  UnrealBuildError,
  UnrealBuildParseResult,
  UnrealBuildPhase,
  UnrealBuildStatus,
  UnrealProjectInfo,
  UnrealProjectResolution,
  UnrealWatchedBuildEvent,
  WatchNextBuildOptions,
} from "./unrealBuildWatch/types.ts";

export {
  MAX_UNREAL_LOG_TAIL_BYTES,
  detectActiveUnrealProject,
  extractLatestBuildSegment,
  findLatestUnrealBuildLog,
  readLogTail,
  resolveActiveUnrealProject,
} from "./unrealBuildWatch/logParsing.ts";

export {
  MAX_DIAGNOSTICS_PER_LONG_BUILD,
  MAX_LONG_BUILD_RAW_LINE_CHARS,
  MAX_TRACKED_LONG_BUILDS,
} from "./unrealBuildWatch/longBuildDiagnostics.ts";

export interface UnrealRedBuildDiagnosis extends RedBuildDiagnosisBase<UnrealBuildWatcher> {
  watcher?: UnrealBuildWatcher;
}

/**
 * Extracts a normalized Unreal build target name (`Editor`, `Server`, `Client`, `Game`, etc.)
 * from UBT/UHT build segment headers, explicit `Target:` lines, or optional log filename fallback.
 */
export function extractUnrealBuildTarget(logText: string, logFileName?: string): string | undefined {
  return extractUnrealBuildTargetImpl(logText, logFileName);
}

/**
 * Parses real Unreal Engine UBT / UHT / MSVC / Clang / Linker build output and isolates
 * the **first relevant root-cause error**, skipping trailing summary lines like
 * `ERROR: Failed to produce item` or `BUILD FAILED` and preferring project source files
 * over cascading engine headers.
 */
export function parseUnrealBuildLog(
  logText: string,
  options?: { projectDir?: string; logFileName?: string },
): UnrealBuildParseResult {
  return parseUnrealBuildLogImpl(logText, options);
}

// ---------- Next-Build Watcher (`Saved/Logs/` via `fs.watch` + polling fallback) ----------

export class UnrealBuildWatcher {
  private readonly project: UnrealProjectInfo;
  private readonly options: WatchNextBuildOptions;
  private readonly baselines = new Map<string, LogBaseline>();
  private readonly targetMonotonicState = new Map<
    string,
    { status: UnrealBuildStatus; logTimestampMs: number }
  >();
  private readonly pollIntervalMs: number;
  private fsWatcher: FSWatcher | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private checking = false;
  private activeCheck: Promise<UnrealWatchedBuildEvent[]> | null = null;
  private recheckRequested = false;
  private running = false;

  constructor(project: UnrealProjectInfo, options: WatchNextBuildOptions) {
    this.project = project;
    this.options = options;
    this.pollIntervalMs = Math.max(50, Math.round(options.pollIntervalMs ?? 250));
  }

  get active(): boolean {
    return this.running;
  }

  get projectInfo(): UnrealProjectInfo {
    return { ...this.project };
  }

  private listMatchingLogs(): string[] {
    if (!existsSync(this.project.logsDir)) return [];
    let entries;
    try {
      entries = readdirSync(this.project.logsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".log")) continue;
      if (this.options.logFileName && entry.name !== this.options.logFileName) continue;
      const full = join(this.project.logsDir, entry.name);
      if (!isPathInsideWorkspace(full, this.project.projectDir)) continue;
      out.push(full);
    }
    return out;
  }

  private async snapshotBaseline(): Promise<void> {
    await snapshotWatcherBaselineImpl({
      files: this.listMatchingLogs(),
      project: this.project,
      options: this.options,
      baselines: this.baselines,
      targetMonotonicState: this.targetMonotonicState,
    });
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    await this.snapshotBaseline();

    if (existsSync(this.project.logsDir)) {
      try {
        this.fsWatcher = watch(this.project.logsDir, () => {
          void this.checkNow();
        });
        this.fsWatcher.unref();
        this.fsWatcher.on("error", () => {
          // Close dead FSWatcher handle cleanly; polling fallback continues reliably.
          try {
            this.fsWatcher?.close();
          } catch {
            // ignore close error
          }
          this.fsWatcher = null;
        });
      } catch {
        // Polling fallback handles environments without inotify/FSEvents watches.
      }
    }

    this.pollTimer = setInterval(() => {
      void this.checkNow();
    }, this.pollIntervalMs);
    this.pollTimer.unref();
  }

  /**
   * Inspects `Saved/Logs/` immediately for any newly completed red/green build runs. Asked while
   * a check is under way, it has that check look again and waits for it: the builds are delivered
   * once through `onBuildDetected`, both calls return what that check found, and when it
   * settles every build written before it was asked has been delivered.
   */
  async checkNow(): Promise<UnrealWatchedBuildEvent[]> {
    if (!this.running) return [];
    if (this.checking && this.activeCheck) {
      this.recheckRequested = true;
      return await this.activeCheck;
    }
    this.checking = true;
    const run = this.runCheckLoop();
    this.activeCheck = run;
    try {
      return await run;
    } finally {
      if (this.activeCheck === run) {
        this.activeCheck = null;
      }
      this.checking = false;
    }
  }

  private async runCheckLoop(): Promise<UnrealWatchedBuildEvent[]> {
    const detected: UnrealWatchedBuildEvent[] = [];

    do {
      this.recheckRequested = false;
      for (const file of this.listMatchingLogs()) {
        if (!this.running) break;
        const event = await evaluateWatchedBuildLogImpl({
          file,
          project: this.project,
          options: this.options,
          baselines: this.baselines,
          targetMonotonicState: this.targetMonotonicState,
          isRunning: () => this.running,
        });
        if (!event) continue;
        detected.push(event);
        try {
          this.options.onBuildDetected?.(event);
        } catch {
          // Isolate observer errors so watcher state never wedges.
        }
      }
    } while (this.running && this.recheckRequested);

    return detected;
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.fsWatcher) {
      try {
        this.fsWatcher.close();
      } catch {
        // ignore close error
      }
      this.fsWatcher = null;
    }
  }

  dispose(): void {
    this.stop();
  }
}

/**
 * Starts watching an Unreal project's `Saved/Logs/` directory for the next build run
 * and routes completed green/red results through `ProactiveTuningEngine`.
 */
export async function watchNextBuild(options: WatchNextBuildOptions): Promise<UnrealBuildWatcher> {
  const project = makeProjectInfo(options.projectPath, "explicit");
  if (!project) {
    throw new Error(`Unreal project not found: "${options.projectPath}".`);
  }
  const watcher = new UnrealBuildWatcher(project, options);
  await watcher.start();
  return watcher;
}

// ---------- Flagship Red-Build Diagnosis ("what failed?" while Unreal Editor is open) ----------

/**
 * Executes Astra's flagship Unreal red-build workflow:
 * 1. Identifies the active `.uproject` from Shared Attention / IDE Bridge / workspace roots.
 * 2. Parses the latest build log in `Saved/Logs/` to find the first root-cause source error.
 * 3. Updates Shared Attention so the user sees the project + failing file:line (and can pin/correct).
 * 4. Navigates VS Code directly to `file:line:col` via workspace-contained `IdeBridgeServer.openLocation`.
 * 5. Starts `watchNextBuild(...)` so the next build run is evaluated through `ProactiveTuningEngine`.
 */
export async function diagnoseRedBuild(
  ctx: DiagnoseRedBuildContext,
): Promise<UnrealRedBuildDiagnosis> {
  return diagnoseRedBuildImpl(ctx, watchNextBuild);
}

// ---------- Async Long-Build Streaming Tracker (Unreal / CMake / CTest / Gradle / Maven) ----------

/**
 * In-memory streaming tracker for long-running (`> 25 s`) Unreal (`UnrealBuildTool`),
 * `cmake`, `ctest`, `gradle`, and `maven` builds that outlive `PluginSandbox`'s 30 s sync cap.
 *
 * Security & resource invariants:
 * - Strictly in-memory (`0` disk plaintext writes).
 * - Hard-bounded to `<= 8` tracked builds and `<= 100` diagnostics per build.
 * - All error messages, codes, steps, and cancel reasons scrubbed via `withoutSecrets`.
 * - Enforces immediate `handsOff` cancellation via `cancelAll(reason)`.
 */
export class AsyncLongBuildTracker {
  private readonly maxTrackedBuilds: number;
  private readonly maxDiagnosticsPerBuild: number;
  private readonly nowFn: () => number;
  private readonly onCompanionProgress: ((snapshot: LongBuildCompanionUpdate) => void) | undefined;
  private readonly ideBridge: Pick<IdeBridgeServer, "openLocation"> | undefined;
  private projectWatchLedger: ProjectWatchLedger | undefined;
  private readonly autoJumpOnRedBuild: boolean;
  private readonly builds = new Map<string, InternalTrackedBuild>();

  constructor(options: AsyncLongBuildTrackerOptions = {}) {
    this.maxTrackedBuilds = Math.max(
      1,
      Math.min(
        MAX_TRACKED_LONG_BUILDS,
        Math.trunc(options.maxTrackedBuilds ?? MAX_TRACKED_LONG_BUILDS),
      ),
    );
    this.maxDiagnosticsPerBuild = Math.max(
      1,
      Math.min(
        MAX_DIAGNOSTICS_PER_LONG_BUILD,
        Math.trunc(options.maxDiagnosticsPerBuild ?? MAX_DIAGNOSTICS_PER_LONG_BUILD),
      ),
    );
    this.nowFn = options.now ?? (() => Date.now());
    this.onCompanionProgress = options.onCompanionProgress;
    this.ideBridge = options.ideBridge;
    this.projectWatchLedger = options.projectWatchLedger;
    this.autoJumpOnRedBuild = options.autoJumpOnRedBuild ?? Boolean(options.ideBridge);
  }

  attachProjectWatchLedger(ledger: ProjectWatchLedger | undefined): void {
    this.projectWatchLedger = ledger;
  }

  private evictIfNeeded(): void {
    while (this.builds.size >= this.maxTrackedBuilds) {
      // Prefer evicting the oldest completed/cancelled build before an active build.
      let evictKey: string | undefined;
      for (const [id, b] of this.builds) {
        if (b.status === "succeeded" || b.status === "failed" || b.status === "cancelled") {
          evictKey = id;
          break;
        }
      }
      if (!evictKey) {
        evictKey = this.builds.keys().next().value;
      }
      if (!evictKey) break;
      this.builds.delete(evictKey);
    }
  }

  private toSnapshot(b: InternalTrackedBuild): LongBuildSnapshot {
    const endMs = b.completedAtMs ?? this.nowFn();
    return {
      buildId: b.buildId,
      tool: b.tool,
      projectName: b.projectName,
      ...(b.workspace ? { workspace: b.workspace } : {}),
      status: b.status,
      progressPct: b.progressPct,
      elapsedMs: Math.max(0, endMs - b.startedAtMs),
      errorCount: b.errorCount,
      warningCount: b.warningCount,
      firstError: b.firstError ? { ...b.firstError } : null,
      diagnostics: b.diagnostics.map((d) => ({ ...d })),
      ...(b.currentStep ? { currentStep: b.currentStep } : {}),
      ...(b.cancelReason ? { cancelReason: b.cancelReason } : {}),
      startedAtMs: b.startedAtMs,
      updatedAtMs: b.updatedAtMs,
      ...(b.completedAtMs !== undefined ? { completedAtMs: b.completedAtMs } : {}),
    };
  }

  private formatCompanionUpdate(b: InternalTrackedBuild): LongBuildCompanionUpdate {
    return formatCompanionUpdateImpl(b, this.toSnapshot(b), this.projectWatchLedger);
  }

  private emitUpdate(b: InternalTrackedBuild): LongBuildCompanionUpdate {
    if (
      b.status === "failed" &&
      this.projectWatchLedger &&
      !this.projectWatchLedger.isLocked() &&
      b.workspace
    ) {
      const targetName = b.targetName || (b.tool === "unreal" ? "Editor" : b.tool);
      const ledgerCheckoutTs = this.projectWatchLedger.getBranchCheckoutTimestampMs({
        canonicalPath: b.workspace,
      });
      const gitHead = readGitHeadContextSync(b.workspace);
      const knownCheckoutMs = Math.max(gitHead.checkoutTimestampMs ?? 0, ledgerCheckoutTs ?? 0);
      const provenance = resolveBuildLogBranchProvenance({
        projectDir: b.workspace,
        logTimestampMs: b.updatedAtMs,
        explicitBranch: b.branch,
        explicitCommitSha: b.commitSha,
        ...(ledgerCheckoutTs !== undefined ? { branchCheckoutTimestampMs: ledgerCheckoutTs } : {}),
        ...(knownCheckoutMs > 0 && b.startedAtMs > knownCheckoutMs
          ? { provenPostCheckout: true }
          : {}),
      });
      if (!b.branch && provenance.mismatchedWithHead) {
        b.terminalEmitted = true;
        return this.formatCompanionUpdate(b);
      }
      const branch = b.branch ?? provenance.branch ?? undefined;
      const check = this.projectWatchLedger.checkBuildAcceptanceSync({
        canonicalPath: b.workspace,
        displayName: b.projectName,
        targetName,
        status: "failed",
        ...(b.buildRevision !== undefined ? { buildRevision: b.buildRevision } : {}),
        logTimestampMs: b.updatedAtMs,
        ...(branch !== undefined ? { branch } : {}),
        branchAttribution: provenance.branchAttribution,
        historicalBranchMismatch: !b.branch && provenance.mismatchedWithHead,
      });
      if (!check.accepted) {
        // Stale older failure or out-of-branch build: NEVER reopen newer succeeded target or jump IDE!
        b.terminalEmitted = true;
        return this.formatCompanionUpdate(b);
      }
    }
    const update = this.formatCompanionUpdate(b);
    if (
      b.status === "failed" &&
      !b.jumpedToError &&
      this.autoJumpOnRedBuild &&
      this.ideBridge &&
      update.jumpToError?.file &&
      (!b.workspace || isPathInsideWorkspace(update.jumpToError.file, b.workspace))
    ) {
      b.jumpedToError = true;
      void this.ideBridge
        .openLocation({
          ...(b.workspace ? { workspace: b.workspace } : {}),
          file: update.jumpToError.file,
          line: update.jumpToError.line,
          column: update.jumpToError.column,
        })
        .catch(() => undefined);
    }
    if (b.status === "succeeded" || b.status === "failed" || b.status === "cancelled") {
      b.terminalEmitted = true;
      if (this.projectWatchLedger && !this.projectWatchLedger.isLocked() && b.workspace) {
        const targetName = b.targetName || (b.tool === "unreal" ? "Editor" : b.tool);
        const ledgerCheckoutTs = this.projectWatchLedger.getBranchCheckoutTimestampMs({
          canonicalPath: b.workspace,
        });
        const gitHead = readGitHeadContextSync(b.workspace);
        const knownCheckoutMs = Math.max(gitHead.checkoutTimestampMs ?? 0, ledgerCheckoutTs ?? 0);
        const provenance = resolveBuildLogBranchProvenance({
          projectDir: b.workspace,
          logTimestampMs: b.updatedAtMs,
          explicitBranch: b.branch,
          explicitCommitSha: b.commitSha,
          ...(ledgerCheckoutTs !== undefined ? { branchCheckoutTimestampMs: ledgerCheckoutTs } : {}),
          ...(knownCheckoutMs > 0 && b.startedAtMs > knownCheckoutMs
            ? { provenPostCheckout: true }
            : {}),
        });
        const branch = b.branch ?? provenance.branch ?? undefined;
        const commitSha = b.commitSha ?? provenance.commitSha ?? undefined;
        void this.projectWatchLedger
          .recordBuild({
            canonicalPath: b.workspace,
            displayName: b.projectName,
            targetName,
            status: b.status,
            ...(b.buildRevision !== undefined ? { buildRevision: b.buildRevision } : {}),
            logTimestampMs: b.updatedAtMs,
            ...(branch !== undefined ? { branch } : {}),
            ...(commitSha !== undefined ? { commitSha } : {}),
            branchAttribution: provenance.branchAttribution,
            historicalBranchMismatch: !b.branch && provenance.mismatchedWithHead,
            firstError: b.firstError
              ? {
                  file: b.firstError.relativeFile ?? b.firstError.file,
                  line: b.firstError.line,
                  ...(b.firstError.column !== undefined ? { column: b.firstError.column } : {}),
                  ...(b.firstError.code ? { code: b.firstError.code } : {}),
                  message: b.firstError.message,
                }
              : null,
            outcome: update.cardSummary,
          })
          .catch(() => undefined);
      }
    }
    try {
      this.onCompanionProgress?.(update);
    } catch {
      // Isolate companion callback failures so build tracking is never disrupted.
    }
    return update;
  }

  startBuild(input: StartLongBuildInput): LongBuildSnapshot {
    const buildId = input.buildId?.trim() || `build-${randomUUID().slice(0, 12)}`;
    if (!this.builds.has(buildId)) {
      this.evictIfNeeded();
    }
    const now = this.nowFn();
    const workspace = input.workspace?.trim()
      ? resolveCanonicalPathSync(resolve(input.workspace.trim())).path
      : undefined;

    const record: InternalTrackedBuild = {
      buildId,
      tool: input.tool,
      projectName: scrubBounded(input.projectName || input.tool, MAX_LONG_BUILD_PROJECT_CHARS),
      ...(workspace ? { workspace } : {}),
      ...(input.targetName?.trim() ? { targetName: input.targetName.trim().slice(0, 64) } : {}),
      ...(input.branch?.trim() ? { branch: input.branch.trim().slice(0, 120) } : {}),
      ...(input.commitSha?.trim() ? { commitSha: input.commitSha.trim().slice(0, 64) } : {}),
      ...(input.buildRevision !== undefined && Number.isFinite(input.buildRevision)
        ? { buildRevision: Math.trunc(input.buildRevision) }
        : {}),
      status: input.initialStatus ?? "building",
      progressPct: 0,
      errorCount: 0,
      warningCount: 0,
      firstError: null,
      firstErrorInProject: false,
      diagnostics: [],
      startedAtMs: now,
      updatedAtMs: now,
      completedSteps: 0,
      ...(input.expectedSteps && input.expectedSteps > 0
        ? { expectedSteps: Math.trunc(input.expectedSteps) }
        : {}),
      ...(input.onCancel ? { onCancel: input.onCancel } : {}),
      jumpedToError: false,
      terminalEmitted: false,
    };
    this.builds.set(buildId, record);
    this.emitUpdate(record);
    return this.toSnapshot(record);
  }

  ingestOutputLine(buildId: string, rawLine: string): LongBuildCompanionUpdate | null {
    const b = this.builds.get(buildId);
    if (!b) return null;
    if (b.status === "cancelled") return null;

    const boundedRaw =
      rawLine.length > MAX_LONG_BUILD_RAW_LINE_CHARS
        ? rawLine.slice(0, MAX_LONG_BUILD_RAW_LINE_CHARS)
        : rawLine;
    const clean = stripUeLogPrefix(stripAnsi(boundedRaw));
    if (!clean) return null;

    // Once a terminal completion has already been emitted, suppress redundant trailing summary
    // lines (e.g. `BUILD FAILED` after `Result: Failed`, or `Total execution time: ...`) so
    // desktop + phone receive exactly ONE terminal build completion.
    if (b.terminalEmitted) {
      if (b.status === "failed") {
        // Still record any late concrete diagnostic if we lacked a firstError, without re-emitting.
        const lateDiag = parseSingleLineDiagnostic(clean, b.workspace);
        if (lateDiag && !b.firstError) {
          b.errorCount += 1;
          if (b.diagnostics.length < this.maxDiagnosticsPerBuild) {
            b.diagnostics.push(lateDiag.diagnostic);
          }
          b.firstError = lateDiag.diagnostic;
          b.firstErrorInProject = lateDiag.inProject;
        }
        return null;
      }
      if (b.status === "succeeded") {
        // Allow fail-closed upgrade from succeeded -> failed only if a real error/red marker arrives.
        const lateDiag = parseSingleLineDiagnostic(clean, b.workspace);
        const lateRed = LONG_BUILD_RED_TERMINAL_RE.test(clean);
        if (!lateDiag && !lateRed) {
          return null;
        }
      }
    }

    const now = this.nowFn();
    b.updatedAtMs = now;
    if (b.status === "queued") {
      b.status = "building";
    }

    let changed = false;

    if (b.tool === "unreal" && !b.targetName) {
      const detectedTarget = extractUnrealBuildTarget(clean);
      if (detectedTarget) {
        b.targetName = detectedTarget.slice(0, 64);
      }
    }

    // 1. Progress extraction across UBT/Ninja, CMake, CTest, Gradle, Maven
    const frac = FRACTION_PROGRESS_RE.exec(clean);
    if (frac?.[1] && frac[2]) {
      const done = Number.parseInt(frac[1], 10);
      const total = Number.parseInt(frac[2], 10);
      if (total > 0) {
        const pct = Math.max(0, Math.min(99, Math.round((done / total) * 100)));
        if (pct >= b.progressPct) {
          b.progressPct = pct;
          changed = true;
        }
        const step = frac[3]?.trim();
        if (step) {
          b.currentStep = scrubBounded(step, MAX_LONG_BUILD_STEP_CHARS);
          changed = true;
        }
      }
    } else {
      const pctMatch = PERCENT_PROGRESS_RE.exec(clean);
      if (pctMatch?.[1]) {
        const pct = Math.max(0, Math.min(99, Number.parseInt(pctMatch[1], 10)));
        if (pct >= b.progressPct) {
          b.progressPct = pct;
          changed = true;
        }
        const step = pctMatch[2]?.trim();
        if (step) {
          b.currentStep = scrubBounded(step, MAX_LONG_BUILD_STEP_CHARS);
          changed = true;
        }
      } else {
        const ctestProg = CTEST_PROGRESS_RE.exec(clean);
        if (ctestProg?.[1] && ctestProg[2]) {
          const done = Number.parseInt(ctestProg[1], 10);
          const total = Number.parseInt(ctestProg[2], 10);
          if (total > 0) {
            b.progressPct = Math.max(b.progressPct, Math.min(99, Math.round((done / total) * 100)));
            b.currentStep = scrubBounded(ctestProg[3] ?? "", MAX_LONG_BUILD_STEP_CHARS);
            changed = true;
          }
        } else {
          const gradleTask = GRADLE_TASK_RE.exec(clean);
          if (gradleTask?.[1]) {
            b.completedSteps += 1;
            const pct = b.expectedSteps
              ? Math.min(99, Math.round((b.completedSteps / b.expectedSteps) * 100))
              : Math.min(95, Math.round((1 - Math.exp(-b.completedSteps / 6)) * 100));
            b.progressPct = Math.max(b.progressPct, pct);
            b.currentStep = scrubBounded(`Task ${gradleTask[1]}`, MAX_LONG_BUILD_STEP_CHARS);
            if (gradleTask[2] === "FAILED") {
              b.status = "failed";
              b.completedAtMs = now;
            }
            changed = true;
          } else {
            const mvnMod = MAVEN_MODULE_PROGRESS_RE.exec(clean);
            if (mvnMod?.[2] && mvnMod[3]) {
              const done = Number.parseInt(mvnMod[2], 10);
              const total = Number.parseInt(mvnMod[3], 10);
              if (total > 0) {
                b.progressPct = Math.max(
                  b.progressPct,
                  Math.min(99, Math.round((done / total) * 100)),
                );
                b.currentStep = scrubBounded(mvnMod[1] ?? "", MAX_LONG_BUILD_STEP_CHARS);
                changed = true;
              }
            } else {
              const mvnGoal = MAVEN_GOAL_RE.exec(clean);
              if (mvnGoal?.[1]) {
                b.completedSteps += 1;
                const pct = b.expectedSteps
                  ? Math.min(99, Math.round((b.completedSteps / b.expectedSteps) * 100))
                  : Math.min(95, Math.round((1 - Math.exp(-b.completedSteps / 5)) * 100));
                b.progressPct = Math.max(b.progressPct, pct);
                b.currentStep = scrubBounded(mvnGoal[1], MAX_LONG_BUILD_STEP_CHARS);
                changed = true;
              }
            }
          }
        }
      }
    }

    // 2. Warning detection
    if (LONG_BUILD_WARNING_RE.test(clean)) {
      b.warningCount += 1;
      changed = true;
    }

    // 3. Error diagnostic extraction (bounded to <= maxDiagnosticsPerBuild)
    const parsedDiag = parseSingleLineDiagnostic(clean, b.workspace);
    if (parsedDiag) {
      b.errorCount += 1;
      if (b.diagnostics.length < this.maxDiagnosticsPerBuild) {
        b.diagnostics.push(parsedDiag.diagnostic);
      }
      if (
        !b.firstError ||
        (!b.firstErrorInProject && parsedDiag.inProject && parsedDiag.diagnostic.file.length > 0)
      ) {
        b.firstError = parsedDiag.diagnostic;
        b.firstErrorInProject = parsedDiag.inProject;
      }
      changed = true;
    }

    // 4. Terminal build status markers (never flip failed -> succeeded)
    if (LONG_BUILD_RED_TERMINAL_RE.test(clean)) {
      b.status = "failed";
      b.completedAtMs = b.completedAtMs ?? now;
      changed = true;
    } else if (
      b.status !== "failed" &&
      b.errorCount === 0 &&
      LONG_BUILD_GREEN_TERMINAL_RE.test(clean)
    ) {
      b.status = "succeeded";
      b.progressPct = 100;
      b.completedAtMs = b.completedAtMs ?? now;
      changed = true;
    }

    if (!changed) return null;
    return this.emitUpdate(b);
  }

  ingestOutputChunk(buildId: string, chunk: string): LongBuildCompanionUpdate | null {
    let latest: LongBuildCompanionUpdate | null = null;
    for (const line of chunk.split(/\r?\n/)) {
      const update = this.ingestOutputLine(buildId, line);
      if (update) latest = update;
    }
    return latest;
  }

  finishBuild(
    buildId: string,
    outcome: { ok: boolean; exitCode?: number; summary?: string },
  ): LongBuildCompanionUpdate | null {
    const b = this.builds.get(buildId);
    if (!b || b.status === "cancelled") return null;
    const succeeded = outcome.ok && b.errorCount === 0 && b.status !== "failed";
    const nextStatus: LongBuildStatus = succeeded ? "succeeded" : "failed";
    // Strictly deduplicate: if streaming output already emitted this exact terminal status
    // (or finishBuild was invoked twice on process exit + close), emit ZERO duplicates!
    if (b.terminalEmitted && b.status === nextStatus) {
      return null;
    }
    const now = this.nowFn();
    b.updatedAtMs = now;
    b.completedAtMs = b.completedAtMs ?? now;
    b.status = nextStatus;
    if (succeeded) {
      b.progressPct = 100;
    }
    if (!succeeded && !b.firstError && outcome.summary) {
      const fallback: LongBuildErrorDiagnostic = {
        file: "",
        line: 1,
        code: b.tool.toUpperCase(),
        message: scrubBounded(outcome.summary, MAX_LONG_BUILD_MESSAGE_CHARS),
      };
      b.firstError = fallback;
      if (b.diagnostics.length < this.maxDiagnosticsPerBuild) {
        b.diagnostics.push(fallback);
      }
      if (b.errorCount === 0) b.errorCount = 1;
    }
    return this.emitUpdate(b);
  }

  cancelBuild(buildId: string, reason = "handsOff"): LongBuildCompanionUpdate | null {
    const b = this.builds.get(buildId);
    if (!b) return null;
    if (b.status !== "queued" && b.status !== "building") return null;
    const now = this.nowFn();
    const safeReason = scrubBounded(reason || "handsOff", 80);
    b.status = "cancelled";
    b.cancelReason = safeReason;
    b.updatedAtMs = now;
    b.completedAtMs = now;
    try {
      b.onCancel?.(safeReason);
    } catch {
      // Isolate cancel hook errors
    }
    return this.emitUpdate(b);
  }

  /**
   * Immediately cancels all active (`queued` / `building`) builds — e.g., when Astra enters
   * `handsOff` mode — invoking each build's `onCancel` callback and streaming updates.
   */
  cancelAll(reason = "handsOff"): LongBuildCompanionUpdate[] {
    const updates: LongBuildCompanionUpdate[] = [];
    for (const [buildId, b] of this.builds) {
      if (b.status === "queued" || b.status === "building") {
        const u = this.cancelBuild(buildId, reason);
        if (u) updates.push(u);
      }
    }
    return updates;
  }

  getBuild(buildId: string): LongBuildSnapshot | null {
    const b = this.builds.get(buildId);
    return b ? this.toSnapshot(b) : null;
  }

  listBuilds(): LongBuildSnapshot[] {
    return [...this.builds.values()].map((b) => this.toSnapshot(b));
  }
}
