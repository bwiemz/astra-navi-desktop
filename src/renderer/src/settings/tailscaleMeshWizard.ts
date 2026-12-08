import type { QrMatrix } from "../../../core/qrCode.ts";
import {
  TAILSCALE_MESH_WIZARD_ROOT_ID,
  type PrivateMeshDiscoveryResult,
  type PrivateMeshKind,
  type TailscaleMeshWizardApi,
} from "../../../shared/tailscaleMesh.ts";

/**
 * Standalone, strictly text-only DOM (`textContent` / `createElementNS` only, zero HTML sinks)
 * Guided Tailscale / WireGuard Private Mesh Setup Wizard + Multi-Device Companion Parity Matrix
 * targeting `#tailscale-mesh-wizard-root`.
 *
 * Keeps full backward compatibility with `TailscaleMeshWizardApi` so `settings.ts` needs zero edits.
 */

export interface WizardDomElement {
  className: string;
  textContent: string | null;
  hidden: boolean;
  disabled?: boolean;
  type?: string;
  value?: string;
  placeholder?: string;
  dataset: Record<string, string | undefined>;
  setAttribute(name: string, value: string): void;
  appendChild(node: WizardDomElement): WizardDomElement;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface WizardDomDocument {
  createElement(tag: string): WizardDomElement;
  createElementNS(ns: string, tag: string): WizardDomElement;
  getElementById?(id: string): WizardDomElement | null;
}

export interface TailscaleMeshWizardHandle {
  refresh(): Promise<void>;
  unmount(): void;
}

export type MeshQrEccLevel = "L" | "M";

export interface MeshQrMatrix extends QrMatrix {
  eccLevel: MeshQrEccLevel;
  mask: number;
}

export interface CompanionParityPlatformSpec {
  readonly id: "android" | "wear-os" | "ios" | "watchos" | "station-pwa";
  readonly name: string;
  readonly status: "Active";
  readonly transportSummary: string;
  readonly capabilities: readonly string[];
}

export interface CompanionPairedDeviceSummary {
  readonly id?: string;
  readonly name: string;
  readonly role?: string;
  readonly lastSeenAt?: string | null;
  readonly certPinned?: boolean;
}

/** Optional backward-compatible extension of `TailscaleMeshWizardApi`. */
export interface ExtendedTailscaleMeshWizardApi extends TailscaleMeshWizardApi {
  listDevices?(): Promise<readonly CompanionPairedDeviceSummary[]>;
}

/**
 * All 5 companion platforms displayed in the Control Center Devices tab parity strip.
 */
export const COMPANION_PARITY_PLATFORMS: readonly CompanionParityPlatformSpec[] = [
  {
    id: "android",
    name: "Android",
    status: "Active",
    transportSummary: "Pinned LAN + Tailscale/WireGuard",
    capabilities: [
      "TLS Pinning (64-hex)",
      "Biometric Step-Up <= 5m",
      "/api/handoff Continuity",
      "Hybrid Recovery Approvals",
      "Offline SmolLM2-135M",
    ],
  },
  {
    id: "wear-os",
    name: "Wear OS",
    status: "Active",
    transportSummary: "Phone-relayed & pinned mesh",
    capabilities: [
      "TLS Pinning (64-hex)",
      "Biometric Step-Up <= 5m",
      "/api/handoff Continuity",
      "Hybrid Recovery Approvals",
      "Wrist Approvals & PTT",
    ],
  },
  {
    id: "ios",
    name: "iOS",
    status: "Active",
    transportSummary: "Pinned LAN + Tailscale/WireGuard",
    capabilities: [
      "TLS Pinning (64-hex)",
      "Biometric Step-Up <= 5m",
      "/api/handoff Continuity",
      "Hybrid Recovery Approvals",
      "ANCS Notifications",
    ],
  },
  {
    id: "watchos",
    name: "watchOS",
    status: "Active",
    transportSummary: "Companion relay & pinned mesh",
    capabilities: [
      "TLS Pinning (64-hex)",
      "Biometric Step-Up <= 5m",
      "/api/handoff Continuity",
      "Hybrid Recovery Approvals",
      "Wrist Glance & Handoff",
    ],
  },
  {
    id: "station-pwa",
    name: "Station PWA",
    status: "Active",
    transportSummary: "CSP-hardened HTTPS + Dual SSE",
    capabilities: [
      "TLS Pinning (64-hex)",
      "Biometric Step-Up <= 5m",
      "/api/handoff Continuity",
      "Hybrid Recovery Approvals",
      "Live SSE Catch-Up & Mesh Card",
    ],
  },
];

// ---------- Pure-TypeScript ISO/IEC 18004 QR Code Matrix Generator (Byte mode, V1-10, ECC L/M) ----------

interface QrVersionSpec {
  readonly version: number;
  readonly eccLevel: MeshQrEccLevel;
  readonly totalCodewords: number;
  readonly dataCodewords: number;
  readonly eccPerBlock: number;
  readonly group1Blocks: number;
  readonly group1Data: number;
  readonly group2Blocks: number;
  readonly group2Data: number;
  readonly alignmentCenters: readonly number[];
}

// ISO/IEC 18004 Table 7, Table 9, and Table E.1 (Versions 1-10, ECC Levels L & M)
const ALIGNMENT_CENTERS: readonly (readonly number[])[] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

const QR_SPECS_L: readonly QrVersionSpec[] = [
  { version: 1, eccLevel: "L", totalCodewords: 26, dataCodewords: 19, eccPerBlock: 7, group1Blocks: 1, group1Data: 19, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[1] ?? [] },
  { version: 2, eccLevel: "L", totalCodewords: 44, dataCodewords: 34, eccPerBlock: 10, group1Blocks: 1, group1Data: 34, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[2] ?? [] },
  { version: 3, eccLevel: "L", totalCodewords: 70, dataCodewords: 55, eccPerBlock: 15, group1Blocks: 1, group1Data: 55, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[3] ?? [] },
  { version: 4, eccLevel: "L", totalCodewords: 100, dataCodewords: 80, eccPerBlock: 20, group1Blocks: 1, group1Data: 80, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[4] ?? [] },
  { version: 5, eccLevel: "L", totalCodewords: 134, dataCodewords: 108, eccPerBlock: 26, group1Blocks: 1, group1Data: 108, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[5] ?? [] },
  { version: 6, eccLevel: "L", totalCodewords: 172, dataCodewords: 136, eccPerBlock: 18, group1Blocks: 2, group1Data: 68, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[6] ?? [] },
  { version: 7, eccLevel: "L", totalCodewords: 196, dataCodewords: 156, eccPerBlock: 20, group1Blocks: 2, group1Data: 78, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[7] ?? [] },
  { version: 8, eccLevel: "L", totalCodewords: 242, dataCodewords: 194, eccPerBlock: 24, group1Blocks: 2, group1Data: 97, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[8] ?? [] },
  { version: 9, eccLevel: "L", totalCodewords: 292, dataCodewords: 232, eccPerBlock: 30, group1Blocks: 2, group1Data: 116, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[9] ?? [] },
  { version: 10, eccLevel: "L", totalCodewords: 346, dataCodewords: 274, eccPerBlock: 18, group1Blocks: 2, group1Data: 68, group2Blocks: 2, group2Data: 69, alignmentCenters: ALIGNMENT_CENTERS[10] ?? [] },
];

const QR_SPECS_M: readonly QrVersionSpec[] = [
  { version: 1, eccLevel: "M", totalCodewords: 26, dataCodewords: 16, eccPerBlock: 10, group1Blocks: 1, group1Data: 16, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[1] ?? [] },
  { version: 2, eccLevel: "M", totalCodewords: 44, dataCodewords: 28, eccPerBlock: 16, group1Blocks: 1, group1Data: 28, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[2] ?? [] },
  { version: 3, eccLevel: "M", totalCodewords: 70, dataCodewords: 44, eccPerBlock: 26, group1Blocks: 1, group1Data: 44, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[3] ?? [] },
  { version: 4, eccLevel: "M", totalCodewords: 100, dataCodewords: 64, eccPerBlock: 18, group1Blocks: 2, group1Data: 32, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[4] ?? [] },
  { version: 5, eccLevel: "M", totalCodewords: 134, dataCodewords: 86, eccPerBlock: 24, group1Blocks: 2, group1Data: 43, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[5] ?? [] },
  { version: 6, eccLevel: "M", totalCodewords: 172, dataCodewords: 108, eccPerBlock: 16, group1Blocks: 4, group1Data: 27, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[6] ?? [] },
  { version: 7, eccLevel: "M", totalCodewords: 196, dataCodewords: 124, eccPerBlock: 18, group1Blocks: 4, group1Data: 31, group2Blocks: 0, group2Data: 0, alignmentCenters: ALIGNMENT_CENTERS[7] ?? [] },
  { version: 8, eccLevel: "M", totalCodewords: 242, dataCodewords: 154, eccPerBlock: 22, group1Blocks: 2, group1Data: 38, group2Blocks: 2, group2Data: 39, alignmentCenters: ALIGNMENT_CENTERS[8] ?? [] },
  { version: 9, eccLevel: "M", totalCodewords: 292, dataCodewords: 182, eccPerBlock: 22, group1Blocks: 3, group1Data: 36, group2Blocks: 2, group2Data: 37, alignmentCenters: ALIGNMENT_CENTERS[9] ?? [] },
  { version: 10, eccLevel: "M", totalCodewords: 346, dataCodewords: 216, eccPerBlock: 26, group1Blocks: 4, group1Data: 43, group2Blocks: 1, group2Data: 44, alignmentCenters: ALIGNMENT_CENTERS[10] ?? [] },
];

const QR_GF_EXP = new Uint8Array(512);
const QR_GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    QR_GF_EXP[i] = x;
    QR_GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    QR_GF_EXP[i] = QR_GF_EXP[i - 255] ?? 0;
  }
})();

function qrGfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return QR_GF_EXP[((QR_GF_LOG[a] ?? 0) + (QR_GF_LOG[b] ?? 0)) % 255] ?? 0;
}

function qrRsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = QR_GF_EXP[i] ?? 1;
    for (let j = 0; j < poly.length; j += 1) {
      const term = poly[j] ?? 0;
      next[j] = (next[j] ?? 0) ^ term;
      next[j + 1] = (next[j + 1] ?? 0) ^ qrGfMul(term, factor);
    }
    poly = next;
  }
  return poly;
}

function qrRsRemainder(data: Uint8Array, eccLen: number): Uint8Array {
  const gen = qrRsGeneratorPoly(eccLen);
  const work = new Uint8Array(data.length + eccLen);
  work.set(data, 0);
  for (let i = 0; i < data.length; i += 1) {
    const coef = work[i] ?? 0;
    if (coef === 0) continue;
    for (let j = 0; j < gen.length; j += 1) {
      work[i + j] = (work[i + j] ?? 0) ^ qrGfMul(gen[j] ?? 0, coef);
    }
  }
  return work.slice(data.length);
}

function qrPushBits(bits: number[], value: number, count: number): void {
  for (let i = count - 1; i >= 0; i -= 1) {
    bits.push((value >>> i) & 1);
  }
}

function pickQrVersionSpec(byteLength: number, preferredEcc: MeshQrEccLevel): QrVersionSpec {
  const tryTable = (table: readonly QrVersionSpec[]): QrVersionSpec | null => {
    for (const spec of table) {
      const countBits = spec.version <= 9 ? 8 : 16;
      const neededBits = 4 + countBits + byteLength * 8;
      if (neededBits <= spec.dataCodewords * 8) return spec;
    }
    return null;
  };
  if (preferredEcc === "M") {
    const mSpec = tryTable(QR_SPECS_M);
    if (mSpec) return mSpec;
    const lFallback = tryTable(QR_SPECS_L);
    if (lFallback) return lFallback;
  } else {
    const lSpec = tryTable(QR_SPECS_L);
    if (lSpec) return lSpec;
  }
  throw new Error(`QR payload too long (${byteLength} bytes; max 271 bytes at Version 10-L).`);
}

function buildQrCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = [];
  qrPushBits(bits, 0b0100, 4); // ISO/IEC 18004 Byte mode indicator
  qrPushBits(bits, bytes.length, spec.version <= 9 ? 8 : 16);
  for (const b of bytes) qrPushBits(bits, b, 8);

  const maxBits = spec.dataCodewords * 8;
  const terminator = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < terminator; i += 1) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);

  const dataBytes: number[] = [];
  for (let i = 0; i < bits.length; i += 8) {
    let val = 0;
    for (let b = 0; b < 8; b += 1) val = (val << 1) | (bits[i + b] ?? 0);
    dataBytes.push(val);
  }
  const padBytes = [0xec, 0x11] as const;
  let padIdx = 0;
  while (dataBytes.length < spec.dataCodewords) {
    dataBytes.push(padBytes[padIdx % 2] ?? 0xec);
    padIdx += 1;
  }

  const blocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let cursor = 0;
  for (let i = 0; i < spec.group1Blocks; i += 1) {
    const slice = Uint8Array.from(dataBytes.slice(cursor, cursor + spec.group1Data));
    cursor += spec.group1Data;
    blocks.push(slice);
    eccBlocks.push(qrRsRemainder(slice, spec.eccPerBlock));
  }
  for (let i = 0; i < spec.group2Blocks; i += 1) {
    const slice = Uint8Array.from(dataBytes.slice(cursor, cursor + spec.group2Data));
    cursor += spec.group2Data;
    blocks.push(slice);
    eccBlocks.push(qrRsRemainder(slice, spec.eccPerBlock));
  }

  const result = new Uint8Array(spec.totalCodewords);
  let out = 0;
  const maxDataLen = Math.max(spec.group1Data, spec.group2Data);
  for (let col = 0; col < maxDataLen; col += 1) {
    for (const blk of blocks) {
      if (col < blk.length) {
        result[out] = blk[col] ?? 0;
        out += 1;
      }
    }
  }
  for (let col = 0; col < spec.eccPerBlock; col += 1) {
    for (const ecc of eccBlocks) {
      result[out] = ecc[col] ?? 0;
      out += 1;
    }
  }
  return result;
}

function qrSetCell<T>(grid: T[][], r: number, c: number, val: T): void {
  const row = grid[r];
  if (row && c >= 0 && c < row.length) row[c] = val;
}

function qrGetCell<T>(grid: readonly T[][], r: number, c: number): T | undefined {
  return grid[r]?.[c];
}

function qrDrawFinder(grid: (boolean | null)[][], row: number, col: number): void {
  for (let r = -1; r <= 7; r += 1) {
    for (let c = -1; c <= 7; c += 1) {
      const rr = row + r;
      const cc = col + c;
      if (rr < 0 || rr >= grid.length || cc < 0 || cc >= grid.length) continue;
      const inOuter = r === 0 || r === 6 || c === 0 || c === 6;
      const inInner = r >= 2 && r <= 4 && c >= 2 && c <= 4;
      const onSeparator = r === -1 || r === 7 || c === -1 || c === 7;
      qrSetCell(grid, rr, cc, !onSeparator && (inOuter || inInner));
    }
  }
}

function qrDrawAlignment(grid: (boolean | null)[][], row: number, col: number): void {
  for (let r = -2; r <= 2; r += 1) {
    for (let c = -2; c <= 2; c += 1) {
      const dark = Math.abs(r) === 2 || Math.abs(c) === 2 || (r === 0 && c === 0);
      qrSetCell(grid, row + r, col + c, dark);
    }
  }
}

function qrBchVersion(version: number): number {
  let d = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((d >>> i) & 1) d ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | (d & 0xfff);
}

function qrBchFormat(data5: number): number {
  let d = data5 << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((d >>> i) & 1) d ^= 0x537 << (i - 10);
  }
  return ((data5 << 10) | (d & 0x3ff)) ^ 0x5412;
}

function buildQrFunctionGrid(spec: QrVersionSpec): {
  modules: boolean[][];
  reserved: boolean[][];
  size: number;
} {
  const size = 17 + 4 * spec.version;
  const grid: (boolean | null)[][] = Array.from({ length: size }, () =>
    Array<boolean | null>(size).fill(null),
  );

  // Three 7x7 finder patterns + white separators
  qrDrawFinder(grid, 0, 0);
  qrDrawFinder(grid, 0, size - 7);
  qrDrawFinder(grid, size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0;
    if (qrGetCell(grid, 6, i) === null) qrSetCell(grid, 6, i, dark);
    if (qrGetCell(grid, i, 6) === null) qrSetCell(grid, i, 6, dark);
  }

  // Alignment patterns
  for (const r of spec.alignmentCenters) {
    for (const c of spec.alignmentCenters) {
      if (qrGetCell(grid, r, c) !== null) continue;
      qrDrawAlignment(grid, r, c);
    }
  }

  // Reserve format info strips + fixed dark module at (4*version + 9, 8)
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      if (qrGetCell(grid, 8, i) === null) qrSetCell(grid, 8, i, false);
      if (qrGetCell(grid, i, 8) === null) qrSetCell(grid, i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    if (qrGetCell(grid, 8, i) === null) qrSetCell(grid, 8, i, false);
    if (qrGetCell(grid, i, 8) === null) qrSetCell(grid, i, 8, false);
  }
  qrSetCell(grid, 4 * spec.version + 9, 8, true);

  // Version information blocks (Versions 7-10)
  if (spec.version >= 7) {
    const versionBits = qrBchVersion(spec.version);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((versionBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      qrSetCell(grid, a, b, bit);
      qrSetCell(grid, b, a, bit);
    }
  }

  const reserved = grid.map((row) => row.map((cell) => cell !== null));
  const modules = grid.map((row) => row.map((cell) => cell === true));
  return { modules, reserved, size };
}

function qrMaskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

/**
 * Places 15-bit BCH format string in exact ISO/IEC 18004 Figure 25 bit order:
 * bit 14 (MSB) at (8, 0) & (size - 1, 8), down to bit 0 (LSB) at (0, 8) & (8, size - 1).
 */
function qrWriteFormatBits(modules: boolean[][], eccLevel: MeshQrEccLevel, mask: number): void {
  const size = modules.length;
  const ecIndicator = eccLevel === "L" ? 0b01 : 0b00;
  const bits = qrBchFormat((ecIndicator << 3) | mask);

  // Copy 1: around top-left finder
  for (let i = 0; i <= 5; i += 1) qrSetCell(modules, i, 8, ((bits >>> i) & 1) === 1);
  qrSetCell(modules, 7, 8, ((bits >>> 6) & 1) === 1);
  qrSetCell(modules, 8, 8, ((bits >>> 7) & 1) === 1);
  qrSetCell(modules, 8, 7, ((bits >>> 8) & 1) === 1);
  for (let i = 9; i < 15; i += 1) qrSetCell(modules, 8, 14 - i, ((bits >>> i) & 1) === 1);

  // Copy 2: top-right & bottom-left finders
  for (let i = 0; i < 8; i += 1) qrSetCell(modules, 8, size - 1 - i, ((bits >>> i) & 1) === 1);
  for (let i = 8; i < 15; i += 1) qrSetCell(modules, size - 15 + i, 8, ((bits >>> i) & 1) === 1);
}

function qrPenaltyRule3Match(seq: readonly boolean[], start: number): boolean {
  // 10111010000 or 00001011101
  const a =
    seq[start] === true &&
    seq[start + 1] === false &&
    seq[start + 2] === true &&
    seq[start + 3] === true &&
    seq[start + 4] === true &&
    seq[start + 5] === false &&
    seq[start + 6] === true &&
    seq[start + 7] === false &&
    seq[start + 8] === false &&
    seq[start + 9] === false &&
    seq[start + 10] === false;
  if (a) return true;
  return (
    seq[start] === false &&
    seq[start + 1] === false &&
    seq[start + 2] === false &&
    seq[start + 3] === false &&
    seq[start + 4] === true &&
    seq[start + 5] === false &&
    seq[start + 6] === true &&
    seq[start + 7] === true &&
    seq[start + 8] === true &&
    seq[start + 9] === false &&
    seq[start + 10] === true
  );
}

function qrPenaltyScore(modules: boolean[][]): number {
  const n = modules.length;
  let score = 0;
  let darkCount = 0;

  for (let r = 0; r < n; r += 1) {
    let runH = 1;
    let runV = 1;
    const rowArr = modules[r] ?? [];
    const colArr: boolean[] = [];
    for (let c = 0; c < n; c += 1) {
      const cell = qrGetCell(modules, r, c) === true;
      if (cell) darkCount += 1;
      colArr.push(qrGetCell(modules, c, r) === true);

      if (c > 0) {
        if (cell === (qrGetCell(modules, r, c - 1) === true)) runH += 1;
        else {
          if (runH >= 5) score += runH - 2;
          runH = 1;
        }
        if ((qrGetCell(modules, c, r) === true) === (qrGetCell(modules, c - 1, r) === true)) {
          runV += 1;
        } else {
          if (runV >= 5) score += runV - 2;
          runV = 1;
        }
      }

      if (r < n - 1 && c < n - 1) {
        if (
          cell === (qrGetCell(modules, r, c + 1) === true) &&
          cell === (qrGetCell(modules, r + 1, c) === true) &&
          cell === (qrGetCell(modules, r + 1, c + 1) === true)
        ) {
          score += 3;
        }
      }
    }
    if (runH >= 5) score += runH - 2;
    if (runV >= 5) score += runV - 2;

    for (let i = 0; i <= n - 11; i += 1) {
      if (qrPenaltyRule3Match(rowArr, i)) score += 40;
      if (qrPenaltyRule3Match(colArr, i)) score += 40;
    }
  }

  const pct = Math.abs((darkCount * 100) / (n * n) - 50);
  score += Math.floor(pct / 5) * 10;
  return score;
}

/**
 * Pure-TypeScript ISO/IEC 18004 QR Code matrix generator (Byte mode, Versions 1-10,
 * Reed-Solomon ECC level L or M, optimal 8-mask selection).
 */
export function generateMeshQrMatrix(
  text: string,
  preferredEcc: MeshQrEccLevel = "M",
): MeshQrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = pickQrVersionSpec(bytes.length, preferredEcc);
  const codewords = buildQrCodewords(bytes, spec);
  const { modules: baseModules, reserved, size } = buildQrFunctionGrid(spec);

  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((size - 1 - right) >> 1) % 2 === 0;
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (qrGetCell(reserved, r, c)) continue;
        let bit = false;
        if (bitIdx < totalBits) {
          bit = (((codewords[bitIdx >> 3] ?? 0) >>> (7 - (bitIdx & 7))) & 1) === 1;
          bitIdx += 1;
        }
        qrSetCell(baseModules, r, c, bit);
      }
    }
  }

  let bestScore = Number.POSITIVE_INFINITY;
  let bestMask = 0;
  let bestModules = baseModules;
  for (let mask = 0; mask < 8; mask += 1) {
    const cand = baseModules.map((row, r) =>
      row.map((val, c) => (qrGetCell(reserved, r, c) ? val : qrMaskBit(mask, r, c) ? !val : val)),
    );
    qrWriteFormatBits(cand, spec.eccLevel, mask);
    const s = qrPenaltyScore(cand);
    if (s < bestScore) {
      bestScore = s;
      bestMask = mask;
      bestModules = cand;
    }
  }

  return {
    version: spec.version,
    size,
    modules: bestModules,
    eccLevel: spec.eccLevel,
    mask: bestMask,
  };
}

/**
 * Renders a QR matrix strictly via `document.createElementNS("http://www.w3.org/2000/svg", "svg" | "rect")`
 * (zero raw HTML sinks, zero external packages).
 */
export function renderMeshQrSvg(
  doc: WizardDomDocument,
  container: WizardDomElement,
  matrix: QrMatrix,
): WizardDomElement {
  const svgNs = "http://www.w3.org/2000/svg";
  const quiet = 4;
  const total = matrix.size + quiet * 2;
  const svg = doc.createElementNS(svgNs, "svg");
  svg.setAttribute("viewBox", `0 0 ${total} ${total}`);
  svg.setAttribute("width", "184");
  svg.setAttribute("height", "184");
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "QR code for certificate-pinned Private Mesh pairing");
  svg.setAttribute("data-qr-version", String(matrix.version));
  svg.setAttribute("data-qr-size", String(matrix.size));
  if ("eccLevel" in matrix && typeof (matrix as Partial<MeshQrMatrix>).eccLevel === "string") {
    svg.setAttribute("data-qr-ecc", String((matrix as MeshQrMatrix).eccLevel));
  }

  const bg = doc.createElementNS(svgNs, "rect");
  bg.setAttribute("x", "0");
  bg.setAttribute("y", "0");
  bg.setAttribute("width", String(total));
  bg.setAttribute("height", String(total));
  bg.setAttribute("fill", "#ffffff");
  bg.setAttribute("data-qr-bg", "1");
  svg.appendChild(bg);

  for (let r = 0; r < matrix.size; r += 1) {
    const row = matrix.modules[r];
    if (!row) continue;
    for (let c = 0; c < matrix.size; c += 1) {
      if (!row[c]) continue;
      const mod = doc.createElementNS(svgNs, "rect");
      mod.setAttribute("x", String(c + quiet));
      mod.setAttribute("y", String(r + quiet));
      mod.setAttribute("width", "1");
      mod.setAttribute("height", "1");
      mod.setAttribute("fill", "#11162a");
      mod.setAttribute("data-qr-module", "1");
      svg.appendChild(mod);
    }
  }

  container.textContent = "";
  container.appendChild(svg);
  return svg;
}

// ---------- Formatting & Masking Helpers ----------

export function formatMeshFingerprintBadge(fp: string | null): string {
  if (!fp) return "Not available (start Astra Station first)";
  const clean = fp.replaceAll(":", "").trim().toUpperCase();
  if (clean.length < 24) return `${clean} (SHA-256)`;
  return `${clean.slice(0, 12)}…${clean.slice(-12)} (64-hex SHA-256 pinned)`;
}

/** Masks the short-lived `token=` query parameter in a displayed `astranavi://pair-mesh` URI. */
export function maskMeshDeepLinkToken(deepLink: string): string {
  return deepLink.replace(/([?&]token=)[^&#]*/i, "$1••••••");
}

function getDoc(): WizardDomDocument | null {
  const doc = (globalThis as { document?: WizardDomDocument }).document;
  return doc ?? null;
}

function el(
  doc: WizardDomDocument,
  tag: string,
  className?: string,
  text?: string,
): WizardDomElement {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function appendAll(parent: WizardDomElement, children: readonly WizardDomElement[]): void {
  for (const child of children) parent.appendChild(child);
}

/**
 * Mounts the Multi-Device Parity Matrix + Guided Tailscale / WireGuard Private Mesh Setup Wizard
 * inside `container` (typically `#tailscale-mesh-wizard-root`). Safe against XSS: text-only DOM.
 */
export interface MountTailscaleMeshWizardOptions {
  /** Whether to immediately invoke `api.discover()` on mount. Defaults to `true`. */
  autoDiscover?: boolean;
  /** Optional live paired-device summaries to render in the Multi-Device Parity strip. */
  pairedDevices?: readonly CompanionPairedDeviceSummary[];
}

export function mountTailscaleMeshWizard(
  container: WizardDomElement | null,
  api: ExtendedTailscaleMeshWizardApi,
  docOverride?: WizardDomDocument,
  options?: MountTailscaleMeshWizardOptions,
): TailscaleMeshWizardHandle {
  const doc = docOverride ?? getDoc();
  if (!container || !doc) {
    return {
      refresh: async () => undefined,
      unmount: () => undefined,
    };
  }
  const autoDiscover = options?.autoDiscover !== false;

  let disposed = false;
  let lastDiscovery: PrivateMeshDiscoveryResult | null = null;
  let activeDeepLink = "";
  let activeCode = "";
  let activeFp = "";
  let activeExpiresAt = 0;
  let tokenRevealed = false;
  let expireTimer: ReturnType<typeof setTimeout> | null = null;

  const root = el(doc, "section", "mesh-wizard");
  root.setAttribute("aria-label", "Private Mesh Setup Wizard (Tailscale / WireGuard)");

  // ---- Multi-Device Companion Parity Matrix ----
  const paritySection = el(doc, "section", "cc-subpanel mesh-parity-section");
  paritySection.setAttribute("aria-label", "Multi-device companion parity status");
  const parityHeading = el(
    doc,
    "h3",
    "mesh-wizard-title",
    "Multi-Device Companion Parity (5 Platforms)",
  );
  const parityLead = el(
    doc,
    "p",
    "mesh-wizard-lead",
    "All five companion surfaces share mandatory 64-hex SHA-256 TLS pinning, <= 5m Biometric Step-Up, /api/handoff continuity, and Hybrid Recovery approvals.",
  );
  const pairedSummaryLine = el(
    doc,
    "p",
    "mesh-wizard-status mesh-paired-summary",
    "Paired devices: managed in Station Devices above.",
  );
  pairedSummaryLine.setAttribute("role", "status");
  const pairedList = el(doc, "ul", "cc-phase1-list mesh-paired-list");
  pairedList.hidden = true;

  const parityGrid = el(doc, "div", "mesh-parity-matrix");
  parityGrid.dataset["platforms"] = String(COMPANION_PARITY_PLATFORMS.length);
  for (const platform of COMPANION_PARITY_PLATFORMS) {
    const card = el(doc, "article", "machine-row mesh-parity-card");
    card.dataset["platform"] = platform.id;
    const headerRow = el(doc, "div", "mesh-wizard-actions mesh-parity-head");
    const nameEl = el(doc, "strong", "mesh-parity-name", platform.name);
    const statusBadge = el(
      doc,
      "span",
      "cc-phase1-finding-ok mesh-parity-status",
      `${platform.status} · ${platform.transportSummary}`,
    );
    appendAll(headerRow, [nameEl, statusBadge]);
    const capList = el(doc, "ul", "cc-phase1-list mesh-parity-caps");
    for (const cap of platform.capabilities) {
      capList.appendChild(el(doc, "li", "mesh-parity-cap", cap));
    }
    appendAll(card, [headerRow, capList]);
    parityGrid.appendChild(card);
  }
  appendAll(paritySection, [parityHeading, parityLead, pairedSummaryLine, pairedList, parityGrid]);

  // ---- Guided Tailscale / WireGuard Private Mesh Setup Wizard ----
  const heading = el(
    doc,
    "h3",
    "mesh-wizard-title",
    "Private Mesh Remote Access (Tailscale / WireGuard)",
  );
  const lead = el(
    doc,
    "p",
    "mesh-wizard-lead",
    "Reach Astra away from home over your private tailnet or WireGuard tunnel with mandatory 64-hex SHA-256 TLS certificate pinning. Raw 100.64.0.0/10 subnet trust is never enabled.",
  );

  const summaryBox = el(doc, "div", "mesh-wizard-summary");
  const statusLine = el(
    doc,
    "p",
    "mesh-wizard-status",
    autoDiscover
      ? "Checking local private mesh interfaces…"
      : 'Click "Scan mesh interfaces" to check local Tailscale / WireGuard interfaces.',
  );
  statusLine.setAttribute("role", "status");
  const fpLine = el(doc, "p", "mesh-wizard-fp", "Certificate pin: —");
  const ifaceList = el(doc, "ul", "mesh-wizard-ifaces");
  const guideList = el(doc, "ol", "mesh-wizard-guide");
  appendAll(summaryBox, [statusLine, fpLine, ifaceList, guideList]);

  const controls = el(doc, "div", "mesh-wizard-controls");
  const scanBtn = el(doc, "button", "quiet", "Scan mesh interfaces");
  scanBtn.type = "button";
  scanBtn.dataset["action"] = "scan";

  const meshLabel = el(doc, "label", "mesh-wizard-label", "Mesh type");
  const meshSelect = el(doc, "select", "mesh-wizard-select");
  meshSelect.setAttribute("aria-label", "Private mesh type");
  const optTs = el(doc, "option", undefined, "Tailscale (100.64.0.0/10 or *.ts.net)");
  optTs.value = "tailscale";
  const optWg = el(doc, "option", undefined, "WireGuard (private wg* tunnel IP)");
  optWg.value = "wireguard";
  appendAll(meshSelect, [optTs, optWg]);
  meshSelect.value = "tailscale";
  meshLabel.appendChild(meshSelect);

  const addrLabel = el(doc, "label", "mesh-wizard-label", "Station HTTPS mesh endpoint");
  const addrInput = el(doc, "input", "mesh-wizard-input");
  addrInput.type = "url";
  addrInput.value = "";
  addrInput.placeholder = "https://100.64.x.y:47821 or https://my-pc.tailnet.ts.net:47821";
  addrInput.setAttribute("aria-label", "Station HTTPS mesh endpoint");
  addrLabel.appendChild(addrInput);

  const btnRow = el(doc, "div", "mesh-wizard-actions");
  const validateBtn = el(doc, "button", "quiet", "Validate pinned endpoint");
  validateBtn.type = "button";
  validateBtn.dataset["action"] = "validate";
  const pairBtn = el(doc, "button", "primary", "Generate Pair Link");
  pairBtn.type = "button";
  pairBtn.dataset["action"] = "pair";
  appendAll(btnRow, [scanBtn, validateBtn, pairBtn]);

  const feedback = el(doc, "p", "mesh-wizard-feedback", "");
  feedback.setAttribute("role", "status");

  const pairingBox = el(doc, "div", "mesh-wizard-pairing");
  pairingBox.hidden = true;
  const qrHolder = el(doc, "div", "mesh-wizard-qr");
  const fpBadge = el(doc, "p", "mesh-wizard-fp mesh-wizard-fp-badge", "");
  fpBadge.dataset["role"] = "fingerprint-badge";
  const codeLine = el(doc, "p", "mesh-wizard-code", "");
  const linkPre = el(doc, "pre", "mesh-wizard-link", "");
  const pairActionRow = el(doc, "div", "mesh-wizard-actions");
  const copyLinkBtn = el(doc, "button", "quiet", "Copy Pair Link");
  copyLinkBtn.type = "button";
  copyLinkBtn.dataset["action"] = "copy-link";
  const toggleTokenBtn = el(doc, "button", "quiet", "Reveal Token");
  toggleTokenBtn.type = "button";
  toggleTokenBtn.dataset["action"] = "toggle-token";
  appendAll(pairActionRow, [copyLinkBtn, toggleTokenBtn]);
  appendAll(pairingBox, [qrHolder, fpBadge, codeLine, linkPre, pairActionRow]);

  appendAll(controls, [meshLabel, addrLabel, btnRow, feedback, pairingBox]);
  appendAll(root, [paritySection, heading, lead, summaryBox, controls]);

  container.textContent = "";
  container.appendChild(root);

  const renderPairedDevices = (devices: readonly CompanionPairedDeviceSummary[]): void => {
    if (disposed) return;
    pairedList.textContent = "";
    if (devices.length === 0) {
      pairedSummaryLine.textContent =
        "Paired devices: 0 currently paired · pair via LAN QR above or Private Mesh link below.";
      pairedList.hidden = true;
      return;
    }
    pairedSummaryLine.textContent = `Paired devices (${devices.length}):`;
    for (const dev of devices) {
      const rolePart = dev.role ? ` · ${dev.role}` : "";
      const pinPart = dev.certPinned ? " · device cert pinned" : "";
      const seenPart = dev.lastSeenAt ? ` · last seen ${dev.lastSeenAt}` : "";
      pairedList.appendChild(
        el(doc, "li", "cc-phase1-item-text", `${dev.name}${rolePart}${pinPart}${seenPart}`),
      );
    }
    pairedList.hidden = false;
  };

  if (options?.pairedDevices) {
    renderPairedDevices(options.pairedDevices);
  }

  const clearExpiryTimer = (): void => {
    if (expireTimer !== null) {
      clearTimeout(expireTimer);
      expireTimer = null;
    }
  };

  const clearPairingOutput = (): void => {
    clearExpiryTimer();
    activeDeepLink = "";
    activeCode = "";
    activeFp = "";
    activeExpiresAt = 0;
    tokenRevealed = false;
    qrHolder.textContent = "";
    fpBadge.textContent = "";
    codeLine.textContent = "";
    linkPre.textContent = "";
    copyLinkBtn.disabled = true;
    toggleTokenBtn.disabled = true;
    toggleTokenBtn.textContent = "Reveal Token";
    pairingBox.hidden = true;
  };

  const renderPairingDisplay = (): void => {
    if (!activeDeepLink) return;
    const until = new Date(activeExpiresAt).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
    const shownCode = tokenRevealed
      ? `${activeCode.slice(0, 3)} ${activeCode.slice(3)}`
      : "••• ••• (masked)";
    fpBadge.textContent = `TLS SHA-256 Pin: ${formatMeshFingerprintBadge(activeFp)}`;
    codeLine.textContent = `One-time code ${shownCode} · valid until ${until} · TLS pin ${activeFp.slice(0, 12)}…${activeFp.slice(-12)}`;
    linkPre.textContent = tokenRevealed ? activeDeepLink : maskMeshDeepLinkToken(activeDeepLink);
    toggleTokenBtn.textContent = tokenRevealed ? "Mask Token" : "Reveal Token";
  };

  const renderDiscovery = (info: PrivateMeshDiscoveryResult): void => {
    if (disposed) return;
    lastDiscovery = info;
    if (info.detected) {
      const tsState = info.tailscaleRunning
        ? "Tailscale running"
        : info.tailscaleInstalled
          ? `Tailscale installed (${info.tailscaleBackendState ?? "idle"})`
          : "Tailscale CLI not installed";
      statusLine.textContent = `Detected ${info.recommendedEndpoints.length} private mesh endpoint(s). ${tsState}.`;
    } else {
      statusLine.textContent =
        "No Tailscale (100.64.0.0/10) or WireGuard (wg*) interface detected yet.";
    }
    fpLine.textContent = `Certificate pin: ${formatMeshFingerprintBadge(info.certFingerprintSha256)}`;
    if (!options?.pairedDevices && typeof api.listDevices !== "function") {
      pairedSummaryLine.textContent = info.stationRunning
        ? `Station online on port ${info.stationPort ?? 47821} · 64-hex TLS pin ready · ${info.recommendedEndpoints.length} mesh endpoint(s) detected.`
        : "Station offline · start Station above to pair mobile and watch companions.";
    }

    ifaceList.textContent = "";
    for (const rec of info.recommendedEndpoints) {
      const li = el(doc, "li", "mesh-wizard-iface-item");
      const pick = el(doc, "button", "quiet", `Use ${rec.label}`);
      pick.type = "button";
      pick.addEventListener("click", () => {
        meshSelect.value = rec.mesh;
        addrInput.value = rec.addr;
        clearPairingOutput();
        feedback.textContent = `Selected ${rec.addr} (${rec.mesh}).`;
      });
      li.appendChild(pick);
      ifaceList.appendChild(li);
    }

    guideList.textContent = "";
    for (const step of info.guidanceSteps) {
      guideList.appendChild(el(doc, "li", undefined, step));
    }

    if (!(addrInput.value ?? "").trim() && info.recommendedEndpoints[0]) {
      meshSelect.value = info.recommendedEndpoints[0].mesh;
      addrInput.value = info.recommendedEndpoints[0].addr;
    }
  };

  const refresh = async (): Promise<void> => {
    if (disposed) return;
    scanBtn.disabled = true;
    statusLine.textContent = "Scanning local Tailscale / WireGuard interfaces…";
    try {
      const [info, devices] = await Promise.all([
        api.discover(),
        typeof api.listDevices === "function"
          ? api.listDevices().catch(() => null)
          : Promise.resolve(null),
      ]);
      renderDiscovery(info);
      if (devices) renderPairedDevices(devices);
    } catch (error) {
      if (!disposed) {
        statusLine.textContent =
          error instanceof Error ? error.message : "Could not inspect private mesh interfaces.";
      }
    } finally {
      if (!disposed) scanBtn.disabled = false;
    }
  };

  const onScanClick = (): void => {
    void refresh();
  };

  const onValidateClick = (): void => {
    const mesh: PrivateMeshKind = meshSelect.value === "wireguard" ? "wireguard" : "tailscale";
    const addr = (addrInput.value ?? "").trim();
    validateBtn.disabled = true;
    feedback.textContent = "Validating endpoint and TLS certificate pin…";
    const knownFp = lastDiscovery?.certFingerprintSha256?.trim() ?? "";
    void api
      .validate(
        knownFp
          ? { addr, mesh, certFingerprintSha256: knownFp }
          : { addr, mesh, useStationFingerprint: true },
      )
      .then((res) => {
        if (disposed) return;
        if (res.ok) {
          feedback.textContent = `Valid pinned ${res.mesh} endpoint: ${res.normalizedAddr} (SHA-256 ${res.certFingerprintSha256.slice(0, 12)}…${res.certFingerprintSha256.slice(-8)}).`;
        } else {
          feedback.textContent = `Blocked (${res.code}): ${res.reason}`;
        }
      })
      .catch((error: unknown) => {
        if (!disposed) {
          feedback.textContent =
            error instanceof Error ? error.message : "Validation failed.";
        }
      })
      .finally(() => {
        if (!disposed) validateBtn.disabled = false;
      });
  };

  const onPairClick = (): void => {
    const mesh: PrivateMeshKind = meshSelect.value === "wireguard" ? "wireguard" : "tailscale";
    const addr = (addrInput.value ?? "").trim();
    pairBtn.disabled = true;
    clearPairingOutput();
    feedback.textContent = "Generating certificate-pinned mesh pairing link…";
    void api
      .createPairing({ addr, mesh })
      .then((res) => {
        if (disposed) return;
        if (!res.ok) {
          feedback.textContent = `Cannot pair (${res.code}): ${res.reason}`;
          return;
        }
        let matrix: QrMatrix;
        try {
          matrix = generateMeshQrMatrix(res.deepLink, "M");
        } catch {
          matrix = res.qrMatrix;
        }
        renderMeshQrSvg(doc, qrHolder, matrix);
        activeDeepLink = res.deepLink;
        activeCode = res.code;
        activeFp = res.certFingerprintSha256;
        activeExpiresAt = res.expiresAt;
        tokenRevealed = false;
        copyLinkBtn.disabled = false;
        toggleTokenBtn.disabled = false;
        renderPairingDisplay();
        pairingBox.hidden = false;
        feedback.textContent = `Ready. Scan QR or copy the astranavi://pair-mesh link on your phone (${res.mesh}).`;

        const ttlMs = res.expiresAt - Date.now();
        if (ttlMs > 0) {
          expireTimer = setTimeout(() => {
            if (disposed) return;
            clearPairingOutput();
            feedback.textContent =
              "One-time mesh pairing link expired. Click Generate Pair Link for a new code.";
          }, ttlMs);
        }
      })
      .catch((error: unknown) => {
        if (!disposed) {
          feedback.textContent =
            error instanceof Error ? error.message : "Could not generate pairing link.";
        }
      })
      .finally(() => {
        if (!disposed) pairBtn.disabled = false;
      });
  };

  const onCopyLinkClick = (): void => {
    if (!activeDeepLink || (activeExpiresAt > 0 && Date.now() >= activeExpiresAt)) {
      clearPairingOutput();
      feedback.textContent = "One-time mesh pairing link expired. Generate a new link.";
      return;
    }
    const nav = (
      globalThis as { navigator?: { clipboard?: { writeText?(value: string): Promise<void> } } }
    ).navigator;
    if (nav?.clipboard && typeof nav.clipboard.writeText === "function") {
      void nav.clipboard
        .writeText(activeDeepLink)
        .then(() => {
          if (!disposed) {
            feedback.textContent = "Copied certificate-pinned astranavi://pair-mesh link.";
          }
        })
        .catch(() => {
          if (!disposed) {
            feedback.textContent =
              "Clipboard access unavailable — reveal token or scan the QR code directly.";
          }
        });
    } else {
      feedback.textContent =
        "Clipboard unavailable — reveal token or scan the QR code directly.";
    }
  };

  const onToggleTokenClick = (): void => {
    if (!activeDeepLink) return;
    tokenRevealed = !tokenRevealed;
    renderPairingDisplay();
  };

  const onFieldEdit = (): void => {
    clearPairingOutput();
    feedback.textContent = "";
  };

  meshSelect.addEventListener("change", onFieldEdit);
  addrInput.addEventListener("input", onFieldEdit);
  scanBtn.addEventListener("click", onScanClick);
  validateBtn.addEventListener("click", onValidateClick);
  pairBtn.addEventListener("click", onPairClick);
  copyLinkBtn.addEventListener("click", onCopyLinkClick);
  toggleTokenBtn.addEventListener("click", onToggleTokenClick);

  if (autoDiscover) {
    void refresh();
  } else if (typeof api.listDevices === "function") {
    void api
      .listDevices()
      .then((devices) => renderPairedDevices(devices))
      .catch(() => undefined);
  }

  return {
    refresh,
    unmount: () => {
      if (disposed) return;
      disposed = true;
      clearExpiryTimer();
      meshSelect.removeEventListener("change", onFieldEdit);
      addrInput.removeEventListener("input", onFieldEdit);
      scanBtn.removeEventListener("click", onScanClick);
      validateBtn.removeEventListener("click", onValidateClick);
      pairBtn.removeEventListener("click", onPairClick);
      copyLinkBtn.removeEventListener("click", onCopyLinkClick);
      toggleTokenBtn.removeEventListener("click", onToggleTokenClick);
      container.textContent = "";
    },
  };
}

/** Convenience helper targeting `#tailscale-mesh-wizard-root` by default. */
export function mountTailscaleMeshWizardById(
  api: ExtendedTailscaleMeshWizardApi,
  rootId = TAILSCALE_MESH_WIZARD_ROOT_ID,
  options?: MountTailscaleMeshWizardOptions,
): TailscaleMeshWizardHandle {
  const doc = getDoc();
  const container = doc?.getElementById ? doc.getElementById(rootId) : null;
  return mountTailscaleMeshWizard(container, api, doc ?? undefined, options);
}
