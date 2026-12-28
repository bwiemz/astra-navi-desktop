/** SemVer 2.0.0 parsing and ordering for signed release metadata. */
const SEMVER_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export interface ParsedRuntimeSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function parseRuntimeSemver(version: string): ParsedRuntimeSemver | null {
  const match = SEMVER_RE.exec(version.trim());
  if (!match) return null;
  const prerelease = match[4] ? match[4].split(".") : [];
  for (const id of prerelease) {
    if (/^\d+$/.test(id) && id.length > 1 && id.startsWith("0")) {
      return null;
    }
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

/** SemVer 2.0.0 comparison (prerelease-aware). Returns >0 if `a > b`, <0 if `a < b`, 0 if equal. */
export function compareRuntimeSemver(a: string, b: string): number {
  const pa = parseRuntimeSemver(a);
  const pb = parseRuntimeSemver(b);
  if (!pa || !pb) return 0;
  const coreDiff = pa.major - pb.major || pa.minor - pb.minor || pa.patch - pb.patch;
  if (coreDiff !== 0) return coreDiff;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i += 1) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) {
      const diff = Number(ai) - Number(bi);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      return aNum ? -1 : 1;
    } else if (ai !== bi) {
      return ai < bi ? -1 : 1;
    }
  }
  return 0;
}
