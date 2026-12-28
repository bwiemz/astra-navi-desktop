export type DistributionChannel = "standalone" | "steam" | "itch" | "flatpak";

export interface UpdateCheckResult {
  status: "disabled" | "up-to-date" | "update-available" | "error";
  channel: DistributionChannel;
  currentVersion: string;
  latestVersion?: string;
  releaseUrl?: string;
  reason?: string;
  /** Plain sentences to show next to the result, such as a newer release that was passed over. */
  notices?: string[];
}

/**
 * Detects how this build is distributed so store-managed packages (Steam, itch.io,
 * Flatpak) do not prompt users with standalone GitHub Releases update nags.
 */
export function detectDistributionChannel(
  env?: Record<string, string | undefined>,
  exists?: (path: string) => boolean,
): DistributionChannel {
  const source =
    env ??
    (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ??
    {};
  const explicit = source["ASTRA_NAVI_DISTRIBUTION"]?.trim().toLowerCase();
  if (
    explicit === "steam" ||
    explicit === "itch" ||
    explicit === "flatpak" ||
    explicit === "standalone"
  ) {
    return explicit;
  }
  if (source["FLATPAK_ID"] || exists?.("/.flatpak-info")) {
    return "flatpak";
  }
  if (source["SteamAppId"] || source["STEAM_COMPAT_APP_ID"] || source["SteamGameId"]) {
    return "steam";
  }
  if (source["BUTLER_INSTALL"] || source["ITCHIO_API_KEY"] || source["WHARF_CHANNEL"]) {
    return "itch";
  }
  return "standalone";
}

export function shouldCheckGithubUpdates(
  env?: Record<string, string | undefined>,
  exists?: (path: string) => boolean,
): boolean {
  return detectDistributionChannel(env, exists) === "standalone";
}
