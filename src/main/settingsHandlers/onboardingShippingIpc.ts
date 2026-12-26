import { totalmem } from "node:os";
import { app, ipcMain, shell } from "electron";
import { checkBootstrapStatus } from "../../core/bootstrap.ts";
import {
  buildUnifiedBetaReportPreview,
  saveUnifiedBetaReport,
  type UnifiedBetaReportPreview,
} from "../../core/betaReport.ts";
import { brainToCome } from "../../core/config.ts";
import { assessHardwareFit, type HardwareFitAssessment } from "../../core/hardwareFit.ts";
import {
  buildExplicitLocalServerBindPatch,
  discoverLocalInferenceServers,
  type LocalServerDiscoveryResult,
  type LocalServerKind,
} from "../../core/localServerDiscovery.ts";
import { BRAIN_MODELS, findCatalogEntry } from "../../core/models.ts";
import { dataDir, modelsDir, supportBundlesDir } from "../../core/paths.ts";
import { collectConfigRedactionLists } from "../../core/supportBundle.ts";
import {
  resolveStage2PrimaryArtifact,
  TwoStageOnboardingManager,
  type StartTwoStageWarmupInput,
  type TwoStageOnboardingSnapshot,
} from "../../core/twoStageOnboarding.ts";
import type { AiReportCategory } from "../../core/aiReport.ts";
import type { HardwareRecommendationView, SettingsView } from "../../shared/settings.ts";
import type {
  BetaReportGithubOpenResult,
  BetaReportPreviewRequest,
  BetaReportSaveResult,
  BindLocalServerRequest,
  BindLocalServerResult,
  TwoStageWarmupStartRequest,
} from "../../shared/v61OnboardingShippingIpc.ts";
import { openSanitizedExternalUrl } from "../desktopIpc.ts";
import type { SettingsIpcDeps } from "../settingsIpc.ts";

/**
 * Settings IPC handlers for Phase v6.1 Track 2:
 *   - Hardware-Fit Badge (`onboarding:hardware-fit`)
 *   - Strictly Loopback (`127.0.0.1`) Local Server Auto-Discovery (`onboarding:discover-local-servers`)
 *     & explicit user-click bind (`onboarding:bind-local-server`)
 *   - Two-Stage `< 90s` Instant-Warmup Pipeline (`onboarding:two-stage-*`)
 *   - Unified "Review & Share Beta Report" Drawer (`beta-report:preview` / `save` / `open-github-issue`)
 *
 * Security & Cold-Boot Invariants:
 *   - Every `ipcMain.handle` calls `assertSettingsWindow(event)`.
 *   - Mutating handlers call `assertDataUnlocked(...)`.
 *   - ZERO network calls and ZERO disk writes at registration time (`CLM-60`).
 */

export const ONBOARDING_SHIPPING_IPC_CHANNELS = {
  hardwareFit: "onboarding:hardware-fit",
  discoverLocalServers: "onboarding:discover-local-servers",
  bindLocalServer: "onboarding:bind-local-server",
  twoStageStatus: "onboarding:two-stage-status",
  twoStageStart: "onboarding:two-stage-start",
  twoStagePause: "onboarding:two-stage-pause",
  twoStageResume: "onboarding:two-stage-resume",
  twoStageCancel: "onboarding:two-stage-cancel",
  twoStageProgress: "onboarding:two-stage-progress",
  betaReportPreview: "beta-report:preview",
  betaReportSave: "beta-report:save",
  betaReportOpenGithub: "beta-report:open-github-issue",
} as const;

export interface OnboardingShippingIpcDeps {
  readonly deps: SettingsIpcDeps;
  readonly assertSettingsWindow: (
    event: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent,
  ) => void;
  readonly assertDataUnlocked: (actionLabel: string) => void;
  readonly settingsView: () => SettingsView;
  readonly probeHardware: (force: boolean) => Promise<HardwareRecommendationView>;
  readonly stationUsername: () => string | null;
  readonly sendToSettingsWindow: (channel: string, payload: unknown) => void;
  readonly discoverFetch?: typeof fetch;
  readonly twoStageManager?: TwoStageOnboardingManager;
}

const VALID_SERVER_KINDS = new Set<LocalServerKind>(["ollama", "lm-studio", "llama-server"]);
const VALID_REPORT_CATEGORIES = new Set<AiReportCategory>([
  "inaccurate",
  "harmful-or-unsafe",
  "out-of-character",
  "prompt-injection",
  "other",
]);

const GIB = 1024 ** 3;

/** What the rest of Settings asks of the two-part download. */
export interface TwoPartDownload {
  /**
   * Before a brain is downloaded on its own: `true` when this download is fetching that brain
   * already, and goes on with it. Any other brain takes its place, as only one is downloaded at
   * a time; what is here of the old one is kept.
   */
  joinOrMakeWay(tier: string): Promise<boolean>;
}

/** Started, and neither finished nor given up. */
const UNFINISHED: ReadonlySet<TwoStageOnboardingSnapshot["state"]> = new Set([
  "stage1-downloading",
  "stage1-ready-stage2-downloading",
  "queued-hotswap",
  "paused",
  "error",
]);

export function registerOnboardingShippingIpc(ctx: OnboardingShippingIpcDeps): TwoPartDownload {
  const {
    deps,
    assertSettingsWindow,
    assertDataUnlocked,
    settingsView,
    probeHardware,
    stationUsername,
    sendToSettingsWindow,
  } = ctx;

  let latestDiscoveryReachable = false;
  let latestBetaReportPreview: UnifiedBetaReportPreview | null = null;

  const twoStageManager =
    ctx.twoStageManager ??
    new TwoStageOnboardingManager({
      modelsDir: modelsDir(),
      onProgress: (snapshot) => {
        sendToSettingsWindow(ONBOARDING_SHIPPING_IPC_CHANNELS.twoStageProgress, snapshot);
      },
      onActivateModel: async ({ stage, id }) => {
        // Choosing a brain cuts off what she is saying: the larger one waits for the end of it.
        if (stage === 2) await deps.whenBrainIdle?.();
        const asked = askedFor();
        // He gave it up or chose another brain since: this one is on the disk, and that is all.
        if (!asked) {
          if (stage === 2) await forget();
          return;
        }
        const brain = stage === 2 ? asked.tier : id;
        deps.chooseBrain(brain);
        await deps.config.update({
          brain,
          brainOnItsWay: stage === 2 ? null : { tier: asked.tier, meanwhile: id },
        });
      },
    });

  const askedFor = (): ReturnType<typeof brainToCome> => brainToCome(deps.config.value);

  const forget = async (): Promise<void> => {
    if (deps.config.value.brainOnItsWay) await deps.config.update({ brainOnItsWay: null });
  };

  /** The first of the two is a brain she can work with, not only one that answers. */
  const twoPartsFor = async (tier: string): Promise<StartTwoStageWarmupInput> => {
    let totalVramBytes: number | null = null;
    try {
      totalVramBytes = Math.round((await probeHardware(false)).totalVramGb * GIB);
    } catch {
      // Without it, "auto" stands for the brain that runs everywhere.
    }
    return {
      stage1Artifact: resolveStage2PrimaryArtifact("small", null),
      stage2Artifact: resolveStage2PrimaryArtifact(tier, totalVramBytes),
      primaryTier: tier,
      totalVramBytes,
    };
  };

  /** What was unfinished when the app was closed is offered again, and waits for his yes. */
  const takeUpWhatWasLeft = async (): Promise<void> => {
    const asked = askedFor();
    if (!asked || twoStageManager.getSnapshot().state !== "idle") return;
    const parts = await twoPartsFor(asked.tier);
    await twoStageManager.restore(parts, asked.meanwhile === parts.stage1Artifact?.id);
  };

  // 1. Visual Hardware-Fit Badge (strictly local math, zero network)
  ipcMain.handle(
    ONBOARDING_SHIPPING_IPC_CHANNELS.hardwareFit,
    async (event, rawTier?: unknown): Promise<HardwareFitAssessment> => {
      assertSettingsWindow(event);
      const tier = typeof rawTier === "string" && rawTier.trim() ? rawTier.trim() : "auto";
      let hw: HardwareRecommendationView | null = null;
      try {
        hw = await probeHardware(false);
      } catch {
        // Fallback to system RAM when hardware probe fails.
      }
      const totalVramBytes = hw ? Math.round(hw.totalVramGb * GIB) : 0;
      const freeVramBytes = hw ? Math.round(hw.freeVramGb * GIB) : 0;
      const systemRamBytes = hw ? Math.round(hw.systemRamGb * GIB) : totalmem();
      return assessHardwareFit({
        totalVramBytes,
        freeVramBytes,
        systemRamBytes,
        gpuName: hw?.gpuName ?? null,
        modelTier: tier,
        localServerReachable: latestDiscoveryReachable,
      });
    },
  );

  // 2. Strictly Loopback (`127.0.0.1`) Read-Only Local Server Auto-Discovery (user-triggered ONLY!)
  ipcMain.handle(
    ONBOARDING_SHIPPING_IPC_CHANNELS.discoverLocalServers,
    async (event): Promise<LocalServerDiscoveryResult> => {
      assertSettingsWindow(event);
      const result = await discoverLocalInferenceServers({
        ...(ctx.discoverFetch ? { fetchImpl: ctx.discoverFetch } : {}),
      });
      latestDiscoveryReachable = result.reachableCount > 0;
      return result;
    },
  );

  // 3. Explicit User-Click Local Server Bind (refuses non-127.0.0.1 or missing explicit click)
  ipcMain.handle(
    ONBOARDING_SHIPPING_IPC_CHANNELS.bindLocalServer,
    async (event, rawReq: unknown): Promise<BindLocalServerResult> => {
      assertSettingsWindow(event);
      assertDataUnlocked("bind a local inference server");
      if (!rawReq || typeof rawReq !== "object") {
        return { ok: false, error: "Invalid local server bind request." };
      }
      const req = rawReq as Partial<BindLocalServerRequest>;
      if (!req.serverKind || !VALID_SERVER_KINDS.has(req.serverKind)) {
        return { ok: false, error: "Unsupported local server preset." };
      }
      try {
        const patch = buildExplicitLocalServerBindPatch({
          serverKind: req.serverKind,
          baseUrl: String(req.baseUrl ?? ""),
          model: String(req.model ?? ""),
          explicitUserClick: req.explicitUserClick === true,
        });
        await deps.config.update({
          inference: {
            ...deps.config.value.inference,
            provider: patch.inference.provider,
            preset: patch.inference.preset,
            baseUrl: patch.inference.baseUrl,
            model: patch.inference.model,
          },
          brainOnItsWay: null,
        });
        await deps.onInferenceChanged?.();
        const twoStage = twoStageManager.markLocalServerBound({
          serverId: patch.inference.preset,
          label: patch.inference.preset,
          baseUrl: patch.inference.baseUrl,
          model: patch.inference.model,
        });
        return {
          ok: true,
          boundServer: {
            serverKind: patch.inference.preset,
            baseUrl: patch.inference.baseUrl,
            model: patch.inference.model,
          },
          view: settingsView(),
          twoStage,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  // 4. Two-Stage Instant-Warmup Pipeline Controls (zero cold-boot network; explicit start ONLY)
  ipcMain.handle(
    ONBOARDING_SHIPPING_IPC_CHANNELS.twoStageStatus,
    async (event): Promise<TwoStageOnboardingSnapshot> => {
      assertSettingsWindow(event);
      await takeUpWhatWasLeft();
      return twoStageManager.getSnapshot();
    },
  );

  ipcMain.handle(
    ONBOARDING_SHIPPING_IPC_CHANNELS.twoStageStart,
    async (event, rawReq?: unknown): Promise<TwoStageOnboardingSnapshot> => {
      assertSettingsWindow(event);
      assertDataUnlocked("start two-stage model warmup");
      const req = (rawReq && typeof rawReq === "object"
        ? rawReq
        : {}) as Partial<TwoStageWarmupStartRequest>;
      const tier = typeof req.primaryTier === "string" ? req.primaryTier : "auto";
      if (
        tier !== "auto" &&
        !Object.hasOwn(BRAIN_MODELS, tier) &&
        findCatalogEntry(tier) === null
      ) {
        throw new Error("Choose a valid brain tier.");
      }
      const parts = await twoPartsFor(tier);
      await deps.config.update({ brainOnItsWay: { tier, meanwhile: deps.config.value.brain } });
      // Fire background pipeline without blocking IPC response forever; emit live snapshots.
      void twoStageManager.start(parts).catch(() => undefined);
      return twoStageManager.getSnapshot();
    },
  );

  ipcMain.handle(
    ONBOARDING_SHIPPING_IPC_CHANNELS.twoStagePause,
    (event): TwoStageOnboardingSnapshot => {
      assertSettingsWindow(event);
      return twoStageManager.pause();
    },
  );

  ipcMain.handle(
    ONBOARDING_SHIPPING_IPC_CHANNELS.twoStageResume,
    (event): TwoStageOnboardingSnapshot => {
      assertSettingsWindow(event);
      assertDataUnlocked("resume two-stage model warmup");
      void twoStageManager.resume().catch(() => undefined);
      return twoStageManager.getSnapshot();
    },
  );

  ipcMain.handle(
    ONBOARDING_SHIPPING_IPC_CHANNELS.twoStageCancel,
    async (event): Promise<TwoStageOnboardingSnapshot> => {
      assertSettingsWindow(event);
      const given = twoStageManager.cancel();
      await forget();
      return given;
    },
  );

  // 5. Unified "Review & Share Beta Report" Drawer (read-only preview -> explicit save / GitHub link)
  ipcMain.handle(
    ONBOARDING_SHIPPING_IPC_CHANNELS.betaReportPreview,
    async (event, rawReq?: unknown): Promise<UnifiedBetaReportPreview> => {
      assertSettingsWindow(event);
      const req = (rawReq && typeof rawReq === "object"
        ? rawReq
        : {}) as Partial<BetaReportPreviewRequest>;
      const category: AiReportCategory =
        req.category && VALID_REPORT_CATEGORIES.has(req.category) ? req.category : "other";
      const note = typeof req.note === "string" ? req.note.slice(0, 2_000) : "";

      // Strictly offline diagnostics collection: never run outbound web probes (e.g. Wikipedia
      // connectivity checks) when generating a local Review & Share Beta Report preview.
      const [hwRes, bootRes, crashpadRes] = await Promise.allSettled([
        probeHardware(false),
        checkBootstrapStatus(),
        deps.crashpadSummaries ? Promise.resolve(deps.crashpadSummaries()) : Promise.resolve([]),
      ]);

      const redaction = collectConfigRedactionLists(
        {
          ...deps.config.value,
          ...(deps.redactionConfigExtras?.() ?? {}),
        },
        { stationUsername: stationUsername() },
      );

      const enabledTier10Flags = Object.entries(deps.config.value.tier10)
        .filter(([, enabled]) => enabled)
        .map(([key]) => key);

      const latestTrace = deps.traces.list()[0];
      const replyExcerpt =
        req.includeAiExcerpt === true && latestTrace && !latestTrace.withheld
          ? latestTrace.reply
          : undefined;
      const userPromptExcerpt =
        req.includeAiExcerpt === true && latestTrace && !latestTrace.withheld
          ? latestTrace.said
          : undefined;

      const replaySnapshots =
        req.includeReplay === false
          ? undefined
          : deps.traces.list().map((trace, idx) => ({
              version: 1 as const,
              id: `trace-${idx + 1}`,
              recordedAt: trace.at,
              prompt: trace.said,
              offeredTools: [...trace.offered],
              trace,
              verdicts: [],
            }));

      const preview = buildUnifiedBetaReportPreview({
        appVersion: app.getVersion(),
        category,
        note,
        includeAiExcerpt: req.includeAiExcerpt === true,
        ...(replyExcerpt ? { replyExcerpt } : {}),
        ...(userPromptExcerpt ? { userPromptExcerpt } : {}),
        brainLabel: deps.config.value.brain || "auto",
        inferenceScope:
          deps.config.value.inference.provider === "openai-compatible"
            ? "openai-compatible"
            : "local-gguf",
        includeSupportBundle: req.includeSupportBundle !== false,
        supportBundleInput: {
          appVersion: app.getVersion(),
          edition: "community",
          platform: process.platform,
          arch: process.arch,
          nodeVersion: process.versions.node,
          electronVersion: process.versions.electron,
          desktopSessionNotice: deps.desktopSessionNotice?.() ?? null,
          selfCheck: null,
          hardware: hwRes.status === "fulfilled" ? hwRes.value : null,
          bootstrapStatus: bootRes.status === "fulfilled" ? bootRes.value : null,
          recentErrors: deps.recentErrors?.() ?? [],
          settingsSummary: {
            brain: deps.config.value.brain,
            language: deps.config.value.language,
            voiceEngine: deps.config.value.voice.engine,
            speak: deps.config.value.voice.speak,
            handsOff: deps.config.value.handsOff,
            lookWithoutAsking: deps.config.value.sight.withoutAsking,
            yieldToGames: deps.config.value.yieldToGames,
            quietInGames: deps.config.value.quietInGames,
            fittingTools: deps.config.value.fittingTools,
            keepTraces: deps.config.value.keepTraces,
            advancedSettings: deps.config.value.advancedSettings,
            stationOpen: deps.config.value.devices.station,
            enabledTier10Flags,
          },
          credentialLiterals: redaction.credentials,
          mcpEnvLiterals: redaction.mcpCredentials,
          extraSecretLiterals: redaction.identifiers,
          ...(deps.communityKeyStore?.()
            ? { communityKeys: deps.communityKeyStore() ?? undefined }
            : {}),
        },
        includeCrashpad: req.includeCrashpad !== false,
        crashpadSummaries: crashpadRes.status === "fulfilled" ? crashpadRes.value : [],
        includeReplay: req.includeReplay !== false,
        ...(replaySnapshots ? { replaySnapshots } : {}),
        credentialLiterals: redaction.credentials,
        mcpEnvLiterals: redaction.mcpCredentials,
        extraSecrets: redaction.identifiers,
      });

      latestBetaReportPreview = preview;
      return preview;
    },
  );

  ipcMain.handle(
    ONBOARDING_SHIPPING_IPC_CHANNELS.betaReportSave,
    async (event, rawDigest: unknown): Promise<BetaReportSaveResult> => {
      assertSettingsWindow(event);
      if (!latestBetaReportPreview) {
        return {
          ok: false,
          error: "Build and review a scrubbed Beta Report preview before saving locally.",
        };
      }
      const expectedDigest = typeof rawDigest === "string" ? rawDigest.trim() : "";
      try {
        const saved = await saveUnifiedBetaReport(supportBundlesDir(), latestBetaReportPreview, {
          expectedDigest,
          dataDir: deps.dataDir?.() || dataDir(),
        });
        try {
          shell.showItemInFolder(saved.path);
        } catch {
          // Headless or sandboxed environments may lack a file manager portal.
        }
        return {
          ok: true,
          path: saved.path,
          bytes: saved.bytes,
          previewDigest: saved.previewDigest,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle(
    ONBOARDING_SHIPPING_IPC_CHANNELS.betaReportOpenGithub,
    async (event, rawDigest: unknown): Promise<BetaReportGithubOpenResult> => {
      assertSettingsWindow(event);
      if (!latestBetaReportPreview) {
        return {
          ok: false,
          error: "Build and review a scrubbed Beta Report preview before opening GitHub Issues.",
        };
      }
      const expectedDigest = typeof rawDigest === "string" ? rawDigest.trim() : "";
      if (expectedDigest.toLowerCase() !== latestBetaReportPreview.previewDigest.toLowerCase()) {
        return {
          ok: false,
          error: "Beta report preview digest mismatch: refresh preview before opening GitHub.",
        };
      }
      if (!latestBetaReportPreview.piiAudit.passed) {
        return {
          ok: false,
          error: `Refused opening GitHub issue because PII audit failed: ${latestBetaReportPreview.piiAudit.findings.join("; ")}`,
        };
      }
      const url = latestBetaReportPreview.githubIssueUrl;
      if (!url.startsWith("https://github.com/")) {
        return { ok: false, error: "Refused non-GitHub issue URL." };
      }
      try {
        const opened = await openSanitizedExternalUrl(url);
        if (!opened) {
          return { ok: false, error: "Refused unsafe external GitHub issue URL." };
        }
      } catch {
        // Headless CI / tests may not have an external browser opener.
      }
      return {
        ok: true,
        url,
        truncated: latestBetaReportPreview.githubIssueTruncated,
      };
    },
  );

  return {
    async joinOrMakeWay(tier) {
      const now = twoStageManager.getSnapshot();
      if (!UNFINISHED.has(now.state)) return false;
      const wanted = tier === "auto" ? (await twoPartsFor(tier)).stage2Artifact?.id : tier;
      const isToCome = (part: typeof now.stage1): boolean =>
        part !== null && part.phase !== "ready" && part.artifact.id === wanted;
      const better = isToCome(now.stage2);
      // The small one on its way to the better one is used as soon as it is here, but only while
      // he still waits for the two. After another choice of his it is asked for alone.
      if (better || (isToCome(now.stage1) && askedFor() !== null)) {
        // Asked for again, so she changes over to it whatever he chose in the meantime.
        if (better) {
          await deps.config.update({
            brainOnItsWay: { tier, meanwhile: deps.config.value.brain },
          });
        }
        void twoStageManager.resume().catch(() => undefined);
        return true;
      }
      twoStageManager.cancel();
      await forget();
      return false;
    },
  };
}
