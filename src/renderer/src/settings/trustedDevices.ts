import type { SettingsView } from "../../../shared/settings.ts";
import type {
  CompanionPairedDeviceSummary,
  TrustLedgerPlatformKind,
  TrustLedgerTransport,
} from "./tailscaleMeshWizard.ts";

function inferStationDevicePlatform(name: string): TrustLedgerPlatformKind {
  const lower = name.toLowerCase();
  if (lower.includes("wear") || lower.includes("watch")) return "watch";
  if (lower.includes("iphone") || lower.includes("ipad") || lower.includes("ios")) return "ios";
  if (lower.includes("android") || lower.includes("pixel") || lower.includes("galaxy")) {
    return "android";
  }
  return "phone";
}

function inferEndpointTransport(endpoint: string): TrustLedgerTransport {
  const lower = endpoint.toLowerCase();
  if (lower.includes("127.0.0.1") || lower.includes("localhost") || lower.includes("[::1]")) {
    return "loopback";
  }
  if (/https?:\/\/100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(lower)) return "tailscale";
  return "lan";
}

/** Every device and machine that may talk to her, for the list of what to trust. */
export function buildTrustLedgerDevices(view: SettingsView): CompanionPairedDeviceSummary[] {
  const out: CompanionPairedDeviceSummary[] = [];
  const seen = new Set<string>();
  const stationHasTailscale = view.station.addresses.some((addr) =>
    /100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addr),
  );
  for (const dev of view.station.devices) {
    if (!dev.id || seen.has(dev.id)) continue;
    seen.add(dev.id);
    out.push({
      id: dev.id,
      name: dev.name,
      platform: inferStationDevicePlatform(dev.name),
      transport: stationHasTailscale ? "tailscale" : "lan",
      certSha256: view.station.fingerprint,
      certPinned: Boolean(view.station.fingerprint),
      lastSeenAt: dev.lastSeenAt ?? dev.pairedAt,
    });
  }
  for (const peer of view.sync?.peers ?? []) {
    if (!peer.nodeId || seen.has(peer.nodeId)) continue;
    seen.add(peer.nodeId);
    out.push({
      id: peer.nodeId,
      name: peer.label || peer.nodeId,
      platform: "laptop",
      role: "sync-peer",
      transport: inferEndpointTransport(peer.endpoint),
      certSha256: peer.fingerprint,
      certPinned: Boolean(peer.fingerprint),
      lastSeenAt: peer.lastSyncedAt ?? peer.pairedAt,
    });
  }
  return out;
}
