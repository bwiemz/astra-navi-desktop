import type { PluginPermissionScope } from "../pluginSdk.ts";
import { constantTimeSha256Equal } from "../signedRuntimeManifest.ts";
import {
  dedupeSortedStrings,
  type WasmCapabilityLockEntry,
  type WasmRegistryEntry,
} from "./schemas.ts";
import type { WasmCapabilityDiff } from "./types.ts";

/**
 * MCP03 capability-diff lockfile helpers for `wasmRegistry`.
 */

/** Converts a verified `WasmRegistryEntry` into a canonical `WasmCapabilityLockEntry`. */
export function capabilityLockEntryFromRegistryEntry(
  entry: WasmRegistryEntry,
  approvedAt?: string,
): WasmCapabilityLockEntry {
  return {
    pluginId: entry.pluginId,
    version: entry.version,
    sha256: entry.sha256.toLowerCase(),
    publisherFingerprintSha256: entry.publisherFingerprintSha256.toLowerCase(),
    permissions: [...new Set(entry.permissions)].sort() as PluginPermissionScope[],
    allowedHosts: dedupeSortedStrings(entry.allowedHosts, (h) => h.trim().toLowerCase()),
    tools: dedupeSortedStrings(entry.tools),
    ...(approvedAt !== undefined ? { approvedAt } : {}),
  };
}

/**
 * MCP03 capability-diff comparator between a locked plugin entry and a candidate update.
 * Flags ANY newly requested permission, host, tool, or publisher-key change with
 * `requiresExplicitReapproval: true` — blocking silent privilege escalation on updates.
 */
export function diffPluginCapabilities(
  locked: WasmCapabilityLockEntry,
  candidate: WasmCapabilityLockEntry,
): WasmCapabilityDiff {
  if (locked.pluginId !== candidate.pluginId) {
    throw new Error(
      `Cannot diff capabilities across different plugins ("${locked.pluginId}" vs "${candidate.pluginId}").`,
    );
  }

  const lockedPerms = new Set<PluginPermissionScope>(locked.permissions);
  const candPerms = new Set<PluginPermissionScope>(candidate.permissions);
  const addedPermissions = [...candPerms].filter((p) => !lockedPerms.has(p)).sort();
  const removedPermissions = [...lockedPerms].filter((p) => !candPerms.has(p)).sort();

  const lockedHosts = new Set(dedupeSortedStrings(locked.allowedHosts, (h) => h.trim().toLowerCase()));
  const candHosts = new Set(dedupeSortedStrings(candidate.allowedHosts, (h) => h.trim().toLowerCase()));
  const addedHosts = [...candHosts].filter((h) => !lockedHosts.has(h)).sort();
  const removedHosts = [...lockedHosts].filter((h) => !candHosts.has(h)).sort();

  const lockedTools = new Set(dedupeSortedStrings(locked.tools));
  const candTools = new Set(dedupeSortedStrings(candidate.tools));
  const addedTools = [...candTools].filter((t) => !lockedTools.has(t)).sort();
  const removedTools = [...lockedTools].filter((t) => !candTools.has(t)).sort();

  const publisherChanged = !constantTimeSha256Equal(
    locked.publisherFingerprintSha256,
    candidate.publisherFingerprintSha256,
  );
  const versionChanged = locked.version !== candidate.version;
  const sha256Changed = !constantTimeSha256Equal(locked.sha256, candidate.sha256);

  const reasons: string[] = [];
  if (addedPermissions.length > 0) {
    reasons.push(`Added permissions: ${addedPermissions.join(", ")}`);
  }
  if (addedHosts.length > 0) {
    reasons.push(`Added allowedHosts: ${addedHosts.join(", ")}`);
  }
  if (addedTools.length > 0) {
    reasons.push(`Added tools: ${addedTools.join(", ")}`);
  }
  if (publisherChanged) {
    reasons.push("Publisher Ed25519 key fingerprint changed");
  }

  return {
    pluginId: locked.pluginId,
    requiresExplicitReapproval:
      addedPermissions.length > 0 ||
      addedHosts.length > 0 ||
      addedTools.length > 0 ||
      publisherChanged,
    addedPermissions,
    removedPermissions,
    addedHosts,
    removedHosts,
    addedTools,
    removedTools,
    publisherChanged,
    versionChanged,
    sha256Changed,
    reasons,
  };
}
