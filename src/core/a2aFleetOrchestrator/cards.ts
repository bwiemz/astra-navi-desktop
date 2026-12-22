import {
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
  X509Certificate,
} from "node:crypto";
import type {
  AaifAgentSkillDescriptor,
  SignedAaifAgentCard,
} from "../../shared/v64A2aFleetIpc.ts";
import { containsCredentialOrSecret } from "../a2aAgentCard.ts";
import { OWNER_ONLY_TOOLS } from "../household.ts";
import { certDerSha256, fingerprintsEqual } from "../lanOffload.ts";
import { canonicalJsonBytes } from "../pluginSdk.ts";
import { withoutSecrets } from "../secrets.ts";
import { generateSelfSignedCertPem } from "../selfSignedCert.ts";
import { isStrictTailscaleIp, normalizeCertFingerprintSha256 } from "../tailscaleMesh.ts";
import { isPrivateLanHost } from "../workerMesh.ts";
import {
  CLOUD_METADATA_HOSTS,
  isTailscaleDnsName,
  MAX_FLEET_CARD_SKEW_MS,
  MCP_TOOL_RE,
  NODE_ID_RE,
  normalizeHostName,
  SKILL_ID_RE,
  stripTrailingSlashesLinear,
} from "./constants.ts";
import type {
  LocalFleetIdentity,
  SignedCardVerificationResult,
  UnsignedAaifAgentCard,
} from "./types.ts";

/**
 * Validates that a fleet peer endpoint is strictly `https://` on loopback, RFC 1918 LAN,
 * IPv6 ULA, or Tailscale (`100.64.0.0/10` / `*.ts.net`), hard-rejecting public WAN IPs,
 * cloud metadata addresses, wildcards, plain HTTP, and embedded credentials.
 */
export function isAllowedFleetEndpointUrlImpl(
  rawUrl: unknown,
):
  | {
      readonly ok: true;
      readonly url: URL;
      readonly hostname: string;
      readonly port: number;
      readonly normalizedUrl: string;
    }
  | { readonly ok: false; readonly reason: string } {
  if (typeof rawUrl !== "string") {
    return { ok: false, reason: "Fleet peer endpoint must be an https:// URL string." };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 256) {
    return { ok: false, reason: "Fleet peer endpoint is empty or exceeds 256 characters." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: `Invalid fleet peer URL "${trimmed}".` };
  }
  if (parsed.protocol !== "https:") {
    return {
      ok: false,
      reason: `Refused non-HTTPS fleet peer endpoint "${trimmed}": pinned mTLS requires https://.`,
    };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "Refused fleet peer endpoint with embedded credentials." };
  }
  const host = normalizeHostName(parsed.hostname);
  if (!host || host === "0.0.0.0" || host === "::" || host.startsWith("::ffff:")) {
    return { ok: false, reason: `Refused wildcard or invalid fleet peer host "${parsed.hostname}".` };
  }
  if (CLOUD_METADATA_HOSTS.has(host) || host.startsWith("169.254.")) {
    return {
      ok: false,
      reason: `Refused cloud metadata or link-local fleet peer host "${host}".`,
    };
  }
  const allowedHost =
    isPrivateLanHost(host) || isStrictTailscaleIp(host) || isTailscaleDnsName(host);
  if (!allowedHost) {
    return {
      ok: false,
      reason: `Refused public/WAN fleet peer host "${host}": only loopback, RFC 1918 LAN, IPv6 ULA, or Tailscale hosts are permitted.`,
    };
  }
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 443;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: `Invalid fleet peer port in "${trimmed}".` };
  }
  const cleanOrigin = stripTrailingSlashesLinear(parsed.origin);
  return { ok: true, url: parsed, hostname: host, port, normalizedUrl: cleanOrigin };
}

function cardCanonicalPayload(card: UnsignedAaifAgentCard): Buffer {
  return canonicalJsonBytes({
    protocolVersion: card.protocolVersion,
    nodeId: card.nodeId,
    displayName: card.displayName,
    endpoint: card.endpoint,
    pinnedCertSha256: card.pinnedCertSha256.toLowerCase(),
    signingPublicKeyPem: card.signingPublicKeyPem.trim(),
    capabilities: card.capabilities.map((cap) => ({
      id: cap.id,
      name: cap.name,
      description: cap.description,
      accessClass: cap.accessClass,
      ...(cap.mcpTool === true ? { mcpTool: true } : {}),
    })),
    mcpTools: [...card.mcpTools],
    vramTotalMb: Math.max(0, Math.trunc(card.vramTotalMb)),
    vramFreeMb: Math.max(0, Math.trunc(card.vramFreeMb)),
    ...(card.gpuModel ? { gpuModel: card.gpuModel } : {}),
    issuedAt: card.issuedAt,
    expiresAt: card.expiresAt,
  });
}

/** Signs an AAIF v1.0 Agent Card using this node's Ed25519 private key PEM. */
export function signAaifAgentCardImpl(
  unsigned: UnsignedAaifAgentCard,
  privateKeyPem: string,
): SignedAaifAgentCard {
  const endpointCheck = isAllowedFleetEndpointUrlImpl(unsigned.endpoint);
  if (!endpointCheck.ok) {
    throw new Error(endpointCheck.reason);
  }
  const normalizedPin = normalizeCertFingerprintSha256(unsigned.pinnedCertSha256)?.toLowerCase();
  if (!normalizedPin) {
    throw new Error("Signed AAIF Agent Card requires a 64-hex DER SHA-256 pinnedCertSha256.");
  }
  const normalized: UnsignedAaifAgentCard = {
    protocolVersion: "1.0",
    nodeId: unsigned.nodeId.trim(),
    displayName: withoutSecrets(unsigned.displayName).trim().slice(0, 80),
    endpoint: endpointCheck.normalizedUrl,
    pinnedCertSha256: normalizedPin,
    signingPublicKeyPem: unsigned.signingPublicKeyPem.trim(),
    capabilities: unsigned.capabilities.map((c) => ({
      id: c.id.trim(),
      name: withoutSecrets(c.name).trim().slice(0, 80),
      description: withoutSecrets(c.description).trim().slice(0, 240),
      accessClass: c.accessClass === "write_or_destructive" ? "write_or_destructive" : "read_only",
      ...(c.mcpTool === true ? { mcpTool: true } : {}),
    })),
    mcpTools: unsigned.mcpTools.map((t) => t.trim()).filter((t) => t.length > 0),
    vramTotalMb: Math.max(0, Math.trunc(unsigned.vramTotalMb)),
    vramFreeMb: Math.max(0, Math.trunc(unsigned.vramFreeMb)),
    ...(unsigned.gpuModel ? { gpuModel: withoutSecrets(unsigned.gpuModel).trim().slice(0, 80) } : {}),
    issuedAt: unsigned.issuedAt,
    expiresAt: unsigned.expiresAt,
  };
  const signature = cryptoSign(null, cardCanonicalPayload(normalized), privateKeyPem).toString(
    "base64",
  );
  return { ...normalized, signature };
}

/**
 * Verifies a peer's cryptographically signed Ed25519 AAIF Agent Card fail-closed.
 */
export function verifySignedAaifAgentCardImpl(
  rawCard: unknown,
  options: {
    readonly expectedCertSha256?: string;
    readonly expectedNodeId?: string;
    readonly nowMs?: number;
  } = {},
): SignedCardVerificationResult {
  if (typeof rawCard !== "object" || rawCard === null || Array.isArray(rawCard)) {
    return { ok: false, status: "forged", reason: "Agent Card must be a JSON object." };
  }
  const c = rawCard as Partial<SignedAaifAgentCard>;
  if (c.protocolVersion !== "1.0") {
    return { ok: false, status: "forged", reason: 'Agent Card protocolVersion must be "1.0".' };
  }
  const nodeId = typeof c.nodeId === "string" ? c.nodeId.trim() : "";
  if (!NODE_ID_RE.test(nodeId)) {
    return { ok: false, status: "forged", reason: "Agent Card has an invalid nodeId." };
  }
  if (options.expectedNodeId && nodeId !== options.expectedNodeId) {
    return {
      ok: false,
      status: "forged",
      reason: `Agent Card nodeId "${nodeId}" does not match expected peer "${options.expectedNodeId}".`,
    };
  }
  const displayName = typeof c.displayName === "string" ? c.displayName.trim() : "";
  if (!displayName || displayName.length > 80) {
    return { ok: false, status: "forged", reason: "Agent Card displayName is invalid." };
  }
  const endpointCheck = isAllowedFleetEndpointUrlImpl(c.endpoint);
  if (!endpointCheck.ok) {
    return { ok: false, status: "forged", reason: endpointCheck.reason };
  }
  const pin = normalizeCertFingerprintSha256(c.pinnedCertSha256 ?? "")?.toLowerCase();
  if (!pin) {
    return {
      ok: false,
      status: "pin_mismatch",
      reason: "Agent Card pinnedCertSha256 must be a valid 64-hex DER SHA-256 fingerprint.",
    };
  }
  if (options.expectedCertSha256) {
    const expectedPin = normalizeCertFingerprintSha256(options.expectedCertSha256)?.toLowerCase();
    if (!expectedPin || !fingerprintsEqual(pin, expectedPin)) {
      return {
        ok: false,
        status: "pin_mismatch",
        reason: `Agent Card pinnedCertSha256 (${pin.slice(0, 12)}…) disagrees with TLS peer DER SHA-256 (${expectedPin?.slice(0, 12) ?? "invalid"}…).`,
      };
    }
  }

  const pubKeyPem =
    typeof c.signingPublicKeyPem === "string" ? c.signingPublicKeyPem.trim() : "";
  let pubKeyType: string | undefined;
  try {
    pubKeyType = createPublicKey(pubKeyPem).asymmetricKeyType;
  } catch {
    pubKeyType = undefined;
  }
  if (pubKeyType !== "ed25519") {
    return {
      ok: false,
      status: "forged",
      reason: "Agent Card signingPublicKeyPem must be a valid Ed25519 SPKI public key.",
    };
  }

  if (!Array.isArray(c.capabilities) || c.capabilities.length === 0 || c.capabilities.length > 32) {
    return {
      ok: false,
      status: "forged",
      reason: "Agent Card capabilities must list between 1 and 32 skills.",
    };
  }
  const normalizedCaps: AaifAgentSkillDescriptor[] = [];
  for (const cap of c.capabilities) {
    if (typeof cap !== "object" || cap === null) {
      return { ok: false, status: "forged", reason: "Malformed capability entry in Agent Card." };
    }
    const id = typeof cap.id === "string" ? cap.id.trim() : "";
    const name = typeof cap.name === "string" ? cap.name.trim() : "";
    const description = typeof cap.description === "string" ? cap.description.trim() : "";
    if (!SKILL_ID_RE.test(id) || !name || name.length > 80 || !description || description.length > 240) {
      return { ok: false, status: "forged", reason: `Invalid skill descriptor "${id}" in Agent Card.` };
    }
    if (OWNER_ONLY_TOOLS.has(id)) {
      return {
        ok: false,
        status: "forged",
        reason: `Agent Card must never advertise owner-only tool "${id}".`,
      };
    }
    if (cap.accessClass !== "read_only" && cap.accessClass !== "write_or_destructive") {
      return {
        ok: false,
        status: "forged",
        reason: `Skill "${id}" has invalid accessClass.`,
      };
    }
    normalizedCaps.push({
      id,
      name,
      description,
      accessClass: cap.accessClass,
      ...(cap.mcpTool === true ? { mcpTool: true } : {}),
    });
  }

  if (!Array.isArray(c.mcpTools) || c.mcpTools.length > 64) {
    return { ok: false, status: "forged", reason: "Agent Card mcpTools must be an array of at most 64 tools." };
  }
  const normalizedMcpTools: string[] = [];
  for (const t of c.mcpTools) {
    if (typeof t !== "string" || !MCP_TOOL_RE.test(t.trim())) {
      return {
        ok: false,
        status: "forged",
        reason: `Invalid MCP tool name "${String(t)}" in Agent Card (expected mcp:<server>.<tool>).`,
      };
    }
    normalizedMcpTools.push(t.trim());
  }

  const vramTotalMb =
    typeof c.vramTotalMb === "number" && Number.isFinite(c.vramTotalMb) && c.vramTotalMb >= 0
      ? Math.trunc(c.vramTotalMb)
      : -1;
  const vramFreeMb =
    typeof c.vramFreeMb === "number" && Number.isFinite(c.vramFreeMb) && c.vramFreeMb >= 0
      ? Math.trunc(c.vramFreeMb)
      : -1;
  if (vramTotalMb < 0 || vramFreeMb < 0) {
    return { ok: false, status: "forged", reason: "Agent Card VRAM telemetry must be non-negative." };
  }

  const issuedMs = typeof c.issuedAt === "string" ? Date.parse(c.issuedAt) : Number.NaN;
  const expiresMs = typeof c.expiresAt === "string" ? Date.parse(c.expiresAt) : Number.NaN;
  const nowMs = options.nowMs ?? Date.now();
  if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs) || expiresMs <= issuedMs) {
    return { ok: false, status: "forged", reason: "Agent Card issuedAt/expiresAt timestamps are invalid." };
  }
  if (issuedMs > nowMs + MAX_FLEET_CARD_SKEW_MS) {
    return { ok: false, status: "forged", reason: "Agent Card issuedAt is too far in the future." };
  }
  if (expiresMs <= nowMs) {
    return { ok: false, status: "expired", reason: `Agent Card for "${nodeId}" expired at ${c.expiresAt}.` };
  }

  const sigStr = typeof c.signature === "string" ? c.signature.trim() : "";
  if (!sigStr || sigStr.length > 256) {
    return { ok: false, status: "forged", reason: "Agent Card is missing its Ed25519 signature." };
  }

  if (containsCredentialOrSecret(JSON.stringify(c))) {
    return {
      ok: false,
      status: "forged",
      reason: "Agent Card metadata must never contain credentials or secret tokens.",
    };
  }

  const unsigned: UnsignedAaifAgentCard = {
    protocolVersion: "1.0",
    nodeId,
    displayName,
    endpoint: endpointCheck.normalizedUrl,
    pinnedCertSha256: pin,
    signingPublicKeyPem: pubKeyPem,
    capabilities: normalizedCaps,
    mcpTools: normalizedMcpTools,
    vramTotalMb,
    vramFreeMb,
    ...(typeof c.gpuModel === "string" && c.gpuModel.trim() ? { gpuModel: c.gpuModel.trim() } : {}),
    issuedAt: c.issuedAt as string,
    expiresAt: c.expiresAt as string,
  };

  let sigBytes: Buffer;
  try {
    sigBytes = Buffer.from(sigStr, "base64");
  } catch {
    return { ok: false, status: "forged", reason: "Agent Card signature is not valid base64." };
  }

  let validSig: boolean;
  try {
    validSig = cryptoVerify(null, cardCanonicalPayload(unsigned), pubKeyPem, sigBytes);
  } catch {
    validSig = false;
  }
  if (!validSig) {
    return {
      ok: false,
      status: "forged",
      reason: `Agent Card Ed25519 signature verification failed for "${nodeId}".`,
    };
  }

  return {
    ok: true,
    status: "verified",
    reason: `Verified signed AAIF Agent Card for "${nodeId}".`,
    card: { ...unsigned, signature: sigStr },
  };
}

export function generateEphemeralLocalIdentity(
  displayName = "Astra Desktop Orchestrator",
): LocalFleetIdentity {
  const signing = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const nodeId = `astra-fleet-${randomBytes(5).toString("hex")}`;
  const tls = generateSelfSignedCertPem({
    commonName: nodeId,
    ipAddresses: ["127.0.0.1"],
    dnsNames: ["localhost"],
    days: 365,
  });
  const certSha256 = certDerSha256(new X509Certificate(tls.certPem).raw).toLowerCase();
  return {
    nodeId,
    displayName,
    signingPublicKeyPem: signing.publicKey,
    signingPrivateKeyPem: signing.privateKey,
    tlsKeyPem: tls.keyPem,
    tlsCertPem: tls.certPem,
    certSha256,
  };
}
