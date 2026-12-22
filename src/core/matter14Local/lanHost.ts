import { parseIpv6Groups } from "../workerMesh.ts";
import type { MatterLanHostValidation } from "./types.ts";

const SAFE_MDNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SAFE_ZONE_ID_RE = /^[A-Za-z0-9._-]{1,32}$/;
const STRICT_IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function stripTrailingDotsLinear(host: string): string {
  let end = host.length;
  while (end > 0 && host.charCodeAt(end - 1) === 0x2e /* '.' */) {
    end -= 1;
  }
  return end === host.length ? host : host.slice(0, end);
}

function isStrictMatterLanIpv4(addr: string): boolean {
  const m = STRICT_IPV4_RE.exec(addr);
  if (!m) return false;
  const parts = [m[1] ?? "", m[2] ?? "", m[3] ?? "", m[4] ?? ""];
  if (parts.some((p) => p.length > 1 && p.startsWith("0"))) return false;
  const octets = parts.map((p) => Number.parseInt(p, 10));
  if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
  const [a = -1, b = -1] = octets;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 127) return true;
  return false;
}

function formatEmbeddedIpv4(hi: number, lo: number): string {
  return `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
}

export function validateMatterLanHostImpl(rawHost: string): MatterLanHostValidation {
  if (typeof rawHost !== "string") {
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: "Matter host must be a string.",
    };
  }
  const trimmed = rawHost.trim();
  if (!trimmed || trimmed.length > 255) {
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: "Matter host is empty or too long.",
    };
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: "Matter host contains forbidden whitespace or control/non-ASCII characters.",
      };
    }
  }
  if (/[@/?#\\]/.test(trimmed)) {
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: "Matter host must not contain credentials, paths, queries, or slashes.",
    };
  }

  let unbracketed = trimmed;
  if (trimmed.startsWith("[")) {
    if (!trimmed.endsWith("]")) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: "Malformed IPv6 bracket notation.",
      };
    }
    unbracketed = trimmed.slice(1, -1);
  } else if (trimmed.includes("]")) {
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: "Malformed IPv6 bracket notation.",
    };
  }

  let addrPart = unbracketed;
  const pctIdx = unbracketed.indexOf("%");
  if (pctIdx !== -1) {
    const zone = unbracketed.slice(pctIdx + 1);
    if (!SAFE_ZONE_ID_RE.test(zone)) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: "Invalid IPv6 zone identifier.",
      };
    }
    addrPart = unbracketed.slice(0, pctIdx);
  }

  const clean = stripTrailingDotsLinear(addrPart).toLowerCase();
  if (!clean) {
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: "Empty Matter host after normalization.",
    };
  }

  if (STRICT_IPV4_RE.test(clean)) {
    if (!isStrictMatterLanIpv4(clean)) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: `Rejected non-LAN or metadata IPv4 address "${clean}" (allowed: 10/8, 172.16/12, 192.168/16, 127/8).`,
      };
    }
    return { ok: true, host: clean, kind: "ipv4-lan" };
  }

  if (clean.includes(":")) {
    const groups = parseIpv6Groups(clean);
    if (!groups) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: `Malformed IPv6 host "${clean}".`,
      };
    }
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
    const zero4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0;
    const zero5 = zero4 && g4 === 0;

    if (zero5 && g5 === 0 && g6 === 0 && g7 === 0) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: "Rejected unspecified IPv6 address ::.",
      };
    }
    if (zero5 && g5 === 0 && g6 === 0 && g7 === 1) {
      return { ok: true, host: "::1", kind: "ipv6-lan" };
    }
    if (zero5 && g5 === 0xffff) {
      const embedded = formatEmbeddedIpv4(g6, g7);
      if (isStrictMatterLanIpv4(embedded)) {
        return { ok: true, host: embedded, kind: "ipv4-lan" };
      }
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: `Rejected IPv4-mapped IPv6 non-LAN/metadata address "${clean}" (-> ${embedded}).`,
      };
    }
    if (
      (zero5 && g5 === 0) ||
      (zero4 && g4 === 0xffff && g5 === 0) ||
      g0 === 0x2002 ||
      (g0 === 0x0064 && g1 === 0xff9b)
    ) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: `Rejected IPv6 transition/embedded address "${clean}" (fail-closed SSRF defense).`,
      };
    }
    if ((g0 & 0xff00) === 0xff00) {
      return {
        ok: false,
        code: "MATTER_NON_LAN_HOST_BLOCKED",
        reason: `Rejected IPv6 multicast address "${clean}".`,
      };
    }
    if ((g0 & 0xffc0) === 0xfe80) {
      return {
        ok: true,
        host: pctIdx !== -1 ? `${clean}%${unbracketed.slice(pctIdx + 1)}` : clean,
        kind: "ipv6-lan",
      };
    }
    if ((g0 & 0xfe00) === 0xfc00) {
      return { ok: true, host: clean, kind: "ipv6-lan" };
    }
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: `Rejected public/non-LAN IPv6 address "${clean}".`,
    };
  }

  if (/^(?:0x[0-9a-f]+|\d+(?:\.\d+){0,2})$/i.test(clean)) {
    return {
      ok: false,
      code: "MATTER_NON_LAN_HOST_BLOCKED",
      reason: `Rejected non-canonical numeric IP literal "${clean}".`,
    };
  }

  if (pctIdx === -1 && clean.endsWith(".local")) {
    const labels = clean.split(".");
    if (
      labels.length >= 2 &&
      labels.length <= 6 &&
      labels.every((lbl) => SAFE_MDNS_LABEL_RE.test(lbl))
    ) {
      return { ok: true, host: clean, kind: "mdns-local" };
    }
  }

  return {
    ok: false,
    code: "MATTER_NON_LAN_HOST_BLOCKED",
    reason: `Rejected non-LAN Matter host "${clean}" (only private RFC1918/loopback, fe80::/10, fc00::/7, and *.local allowed).`,
  };
}
