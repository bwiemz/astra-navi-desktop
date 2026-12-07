import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname } from "node:path";
import { renameReplacing, syncFolder, tempPathBeside, writeFlushedFile } from "./durableFile.ts";

/**
 * Pure-Node.js RFC 5280 self-signed X.509 v3 ECDSA (P-256 / SHA-256) certificate generator.
 * Used as a zero-dependency fallback when `openssl` is not installed (for example on fresh Windows 11).
 */

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derWrap(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSeq(...items: Buffer[]): Buffer {
  return derWrap(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derWrap(0x31, Buffer.concat(items));
}

function derOid(oid: string): Buffer {
  const parts = oid.split(".").map((p) => Number(p));
  if (parts.length < 2 || parts.some((p) => !Number.isInteger(p) || p < 0)) {
    throw new Error(`Invalid OID: ${oid}`);
  }
  const out: number[] = [(parts[0] ?? 0) * 40 + (parts[1] ?? 0)];
  for (let i = 2; i < parts.length; i += 1) {
    let v = parts[i] ?? 0;
    if (v === 0) {
      out.push(0);
      continue;
    }
    const enc: number[] = [];
    while (v > 0) {
      enc.unshift(v & 0x7f);
      v = Math.floor(v / 128);
    }
    for (let j = 0; j < enc.length - 1; j += 1) {
      enc[j] = (enc[j] ?? 0) | 0x80;
    }
    out.push(...enc);
  }
  return derWrap(0x06, Buffer.from(out));
}

function derInteger(bytes: Buffer): Buffer {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0 && ((bytes[start + 1] ?? 0) & 0x80) === 0) {
    start += 1;
  }
  const sliced = bytes.subarray(start);
  const needsZero = ((sliced[0] ?? 0) & 0x80) !== 0;
  return derWrap(0x02, needsZero ? Buffer.concat([Buffer.from([0x00]), sliced]) : sliced);
}

function derUtf8String(text: string): Buffer {
  return derWrap(0x0c, Buffer.from(text, "utf8"));
}

function derOctetString(content: Buffer): Buffer {
  return derWrap(0x04, content);
}

function derBitString(content: Buffer, unusedBits = 0): Buffer {
  return derWrap(0x03, Buffer.concat([Buffer.from([unusedBits]), content]));
}

function derTime(date: Date): Buffer {
  const y = date.getUTCFullYear();
  const pad2 = (n: number): string => String(n).padStart(2, "0");
  const rest =
    pad2(date.getUTCMonth() + 1) +
    pad2(date.getUTCDate()) +
    pad2(date.getUTCHours()) +
    pad2(date.getUTCMinutes()) +
    pad2(date.getUTCSeconds()) +
    "Z";
  if (y >= 1950 && y <= 2049) {
    return derWrap(0x17, Buffer.from(`${pad2(y % 100)}${rest}`, "ascii"));
  }
  return derWrap(0x18, Buffer.from(`${String(y).padStart(4, "0")}${rest}`, "ascii"));
}

function parseIpv4Bytes(ip: string): Buffer | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return Buffer.from(nums);
}

function parseIpv6Bytes(raw: string): Buffer | null {
  const ip = raw.replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  if (!ip) return null;
  const halves = ip.split("::");
  if (halves.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i] ?? "";
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Bytes(tok);
        if (!v4) return null;
        groups.push(((v4[0] ?? 0) << 8) | (v4[1] ?? 0), ((v4[2] ?? 0) << 8) | (v4[3] ?? 0));
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(tok)) return null;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  const left = parseGroups(halves[0] ?? "");
  const right = halves.length === 2 ? parseGroups(halves[1] ?? "") : [];
  if (!left || !right) return null;

  let groups: number[];
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }

  const out = Buffer.alloc(16);
  for (let i = 0; i < 8; i += 1) {
    out.writeUInt16BE(groups[i] ?? 0, i * 2);
  }
  return out;
}

function derExtension(oid: string, valueDer: Buffer, critical = false): Buffer {
  return critical
    ? derSeq(derOid(oid), Buffer.from([0x01, 0x01, 0xff]), derOctetString(valueDer))
    : derSeq(derOid(oid), derOctetString(valueDer));
}

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString("base64");
  const lines: string[] = [`-----BEGIN ${label}-----`];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  lines.push(`-----END ${label}-----\n`);
  return lines.join("\n");
}

export interface SelfSignedCertOptions {
  commonName?: string;
  ipAddresses?: readonly string[];
  dnsNames?: readonly string[];
  days?: number;
}

export interface GeneratedCertPem {
  keyPem: string;
  certPem: string;
}

/** Generates a self-signed P-256 ECDSA X.509 v3 certificate + PKCS#8 private key in PEM format. */
export function generateSelfSignedCertPem(options: SelfSignedCertOptions = {}): GeneratedCertPem {
  const commonName = options.commonName?.trim() || "Astra Navi station";
  const days = Math.max(1, Math.min(3650, Math.round(options.days ?? 3650)));

  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const spkiDer = publicKey.export({ type: "spki", format: "der" });

  // ecdsa-with-SHA256 (1.2.840.10045.4.3.2), no parameters per RFC 5758 §3.2
  const sigAlg = derSeq(derOid("1.2.840.10045.4.3.2"));

  // Positive 16-byte random serial number
  const serialBytes = randomBytes(16);
  serialBytes[0] = (serialBytes[0] ?? 1) & 0x7f;
  if (serialBytes[0] === 0) serialBytes[0] = 1;

  // Subject & Issuer: CN=<commonName>
  const nameDer = derSeq(derSet(derSeq(derOid("2.5.4.3"), derUtf8String(commonName))));

  // Validity window: start 5 minutes earlier for minor clock skew
  const now = Date.now();
  const notBefore = new Date(now - 5 * 60_000);
  const notAfter = new Date(now + days * 86_400_000);
  const validityDer = derSeq(derTime(notBefore), derTime(notAfter));

  // Extensions
  const extensions: Buffer[] = [
    // BasicConstraints: CA:TRUE (matches openssl req -x509 self-signed behavior)
    derExtension("2.5.29.19", derSeq(Buffer.from([0x01, 0x01, 0xff])), true),
    // KeyUsage: digitalSignature (bit 0) | keyEncipherment (bit 2) | keyCertSign (bit 5) = 0xA4
    derExtension("2.5.29.15", derBitString(Buffer.from([0xa4]), 2), true),
    // ExtendedKeyUsage: serverAuth + clientAuth
    derExtension(
      "2.5.29.37",
      derSeq(derOid("1.3.6.1.5.5.7.3.1"), derOid("1.3.6.1.5.5.7.3.2")),
      false,
    ),
  ];

  // SubjectAlternativeName (IPs + DNS names)
  const sanEntries: Buffer[] = [];
  const uniqueIps = [...new Set([...(options.ipAddresses ?? []), "127.0.0.1"])];
  for (const rawIp of uniqueIps) {
    const cleaned = rawIp.trim().replace(/^\[|\]$/g, "");
    const family = isIP(cleaned);
    if (family === 4) {
      const b = parseIpv4Bytes(cleaned);
      if (b) sanEntries.push(derWrap(0x87, b));
    } else if (family === 6) {
      const b = parseIpv6Bytes(cleaned);
      if (b) sanEntries.push(derWrap(0x87, b));
    }
  }
  const uniqueDns = [...new Set((options.dnsNames ?? []).map((d) => d.trim()).filter(Boolean))];
  for (const dns of uniqueDns) {
    sanEntries.push(derWrap(0x82, Buffer.from(dns, "ascii")));
  }
  if (sanEntries.length > 0) {
    extensions.push(derExtension("2.5.29.17", derSeq(...sanEntries), false));
  }

  const tbsCert = derSeq(
    derWrap(0xa0, derInteger(Buffer.from([2]))), // version v3 (2)
    derInteger(serialBytes),
    sigAlg,
    nameDer,
    validityDer,
    nameDer,
    Buffer.from(spkiDer),
    derWrap(0xa3, derSeq(...extensions)),
  );

  const signatureDer = sign("sha256", tbsCert, privateKey);
  const fullCertDer = derSeq(tbsCert, sigAlg, derBitString(signatureDer, 0));

  return {
    keyPem,
    certPem: toPem("CERTIFICATE", fullCertDer),
  };
}

/**
 * Atomically writes a generated self-signed certificate and `0o600` private key to disk.
 *
 * Both are written and flushed first, each to a new file beside its own (made exclusively,
 * never through a link: a fixed `<file>.<pid>.new` was written through one put there), and
 * only then put in place, the key first: a pair that could not be written whole replaces
 * neither. Each rename is tried again while Windows refuses it because something has the file
 * open, as her other durable files are. A certificate whose rename is still refused after that,
 * once the key's went through, leaves the new key beside the old certificate, as before, and the
 * refusal is thrown.
 */
export async function writeSelfSignedCertFiles(
  keyFile: string,
  certFile: string,
  options: SelfSignedCertOptions = {},
): Promise<GeneratedCertPem> {
  const generated = generateSelfSignedCertPem(options);
  await mkdir(dirname(keyFile), { recursive: true, mode: 0o700 });
  await mkdir(dirname(certFile), { recursive: true, mode: 0o700 });
  const tmpKey = tempPathBeside(keyFile);
  const tmpCert = tempPathBeside(certFile);
  try {
    await writeFlushedFile(tmpKey, generated.keyPem, 0o600);
    await writeFlushedFile(tmpCert, generated.certPem, 0o644);
    await renameReplacing(tmpKey, keyFile);
    await renameReplacing(tmpCert, certFile);
    await syncFolder(dirname(keyFile));
    if (dirname(certFile) !== dirname(keyFile)) await syncFolder(dirname(certFile));
  } finally {
    await rm(tmpKey, { force: true }).catch(() => undefined);
    await rm(tmpCert, { force: true }).catch(() => undefined);
  }
  return generated;
}
