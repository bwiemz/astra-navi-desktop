import { join } from "node:path";
import { app, shell } from "electron";
import { checkBootstrapStatus } from "../../core/bootstrap.ts";
import type { CommunityPublisherKeyring } from "../../core/communityPublisherKeys.ts";
import type { ConfigStore } from "../../core/config.ts";
import type { CrashpadSummary } from "../../core/crashSummary.ts";
import { writeExportFile } from "../../core/exportFiles.ts";
import { dataDir, supportBundlesDir } from "../../core/paths.ts";
import type { SelfCheckResult } from "../../core/selfCheck.ts";
import {
  buildRedactedSupportBundle,
  collectConfigRedactionLists,
  formatSupportBundleJson,
  type ConfigRedactionSource,
} from "../../core/supportBundle.ts";
import type { HardwareRecommendationView, SupportBundleResultView } from "../../shared/settings.ts";

/** The settings controller's deps that the support bundle export reads (a subset of its own). */
export interface SupportBundleDeps {
  config: Pick<ConfigStore, "value">;
  runSelfCheck?(): Promise<SelfCheckResult>;
  desktopSessionNotice?(): string | null;
  recentErrors?(): readonly string[];
  redactionConfigExtras?(): Pick<
    ConfigRedactionSource,
    "ideBridge" | "wasmPlugins" | "station" | "publisherKeys"
  >;
  communityKeyStore?(): CommunityPublisherKeyring | null;
  crashpadSummaries?(): Promise<readonly CrashpadSummary[]> | readonly CrashpadSummary[];
}

/**
 * The support bundle export, moved out of `settingsIpc.ts` unchanged (sync 28) so that file stays
 * under its line ceiling. The settings controller passes its deps and the two helpers it reads.
 */
export interface SupportBundleExportContext {
  deps: SupportBundleDeps;
  /** The controller's hardware probe (cached unless `force`). */
  probeHardware(force: boolean): Promise<HardwareRecommendationView>;
  /** The Station sign-in name, if one is set, so the bundle can redact it. */
  stationUsername(): string | null;
}

/** Writes a redacted support bundle to her exports folder and shows it there. */
export async function exportSupportBundle(
  ctx: SupportBundleExportContext,
): Promise<SupportBundleResultView> {
  const { deps } = ctx;
  const { config } = deps;
  const [selfRes, hwRes, bootRes, crashpadRes] = await Promise.allSettled([
    deps.runSelfCheck ? deps.runSelfCheck() : Promise.resolve(null),
    ctx.probeHardware(false),
    checkBootstrapStatus(),
    deps.crashpadSummaries ? Promise.resolve(deps.crashpadSummaries()) : Promise.resolve([]),
  ]);

  const redaction = collectConfigRedactionLists(
    {
      ...config.value,
      ...(deps.redactionConfigExtras?.() ?? {}),
    },
    {
      stationUsername: ctx.stationUsername(),
    },
  );

  const enabledTier10Flags = Object.entries(config.value.tier10)
    .filter(([, enabled]) => enabled)
    .map(([key]) => key);

  const bundle = buildRedactedSupportBundle({
    appVersion: app.getVersion(),
    // There is one edition, the free one; the field keeps the bundle format stable.
    edition: "community",
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.versions.node,
    electronVersion: process.versions.electron,
    desktopSessionNotice: deps.desktopSessionNotice?.() ?? null,
    selfCheck: selfRes.status === "fulfilled" ? selfRes.value : null,
    hardware: hwRes.status === "fulfilled" ? hwRes.value : null,
    bootstrapStatus: bootRes.status === "fulfilled" ? bootRes.value : null,
    recentErrors: deps.recentErrors?.() ?? [],
    settingsSummary: {
      brain: config.value.brain,
      language: config.value.language,
      voiceEngine: config.value.voice.engine,
      speak: config.value.voice.speak,
      handsOff: config.value.handsOff,
      lookWithoutAsking: config.value.sight.withoutAsking,
      yieldToGames: config.value.yieldToGames,
      quietInGames: config.value.quietInGames,
      fittingTools: config.value.fittingTools,
      keepTraces: config.value.keepTraces,
      advancedSettings: config.value.advancedSettings,
      stationOpen: config.value.devices.station,
      enabledTier10Flags,
    },
    credentialLiterals: redaction.credentials,
    mcpEnvLiterals: redaction.mcpCredentials,
    extraSecretLiterals: redaction.identifiers,
    ...(deps.communityKeyStore?.() ? { communityKeys: deps.communityKeyStore() ?? undefined } : {}),
    ...(crashpadRes.status === "fulfilled" && crashpadRes.value.length > 0
      ? { crashpadSummaries: crashpadRes.value }
      : {}),
  });

  const json = formatSupportBundleJson(bundle);
  // Readable on purpose, so in her exports folder: never in the data folder.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const filePath = join(supportBundlesDir(), `astra-navi-support-${stamp}.json`);
  await writeExportFile(filePath, json, { dataDir: dataDir() });
  try {
    shell.showItemInFolder(filePath);
  } catch {
    // Headless / sandboxed environments may lack a file manager portal.
  }
  return {
    path: filePath,
    bytes: Buffer.byteLength(json, "utf8"),
    redactions: bundle.redactionsApplied,
  };
}
