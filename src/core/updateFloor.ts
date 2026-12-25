import { z } from "zod";
import { compareRuntimeSemver, parseRuntimeSemver } from "./runtimeSemver.ts";

/**
 * Rules of the sealed anti-rollback floor (`update-floor.enc`). Pure logic only:
 * `UpdateFloorStore` in `signedRuntimeManifest.ts` seals and loads the state.
 *
 * - **Version:** a release older than the app that runs is refused. `minInstalledVersion` names
 *   that app and nothing else; looking at a newer release never raises it.
 * - **Order of releases:** `rootSequenceNumber` is signed by the offline release key, so a lower
 *   number than one already seen is a rollback.
 *   - A **stable** release is compared with every stable one seen. A beta that was seen or
 *     withdrawn says nothing about the stable line.
 *   - A **pre-release** is compared with every release seen that has the same or a higher version,
 *     and with the newest one published. A release that was seen without knowing that it is the
 *     newest does not hold back a higher version: a patch for the stable line can be signed after
 *     a beta that is still the newest release.
 * - **Freshness:** the online timestamp key renews releases every week, so an old release can
 *   carry higher freshness numbers than a newer one that was signed before that renewal. They
 *   are compared only between copies of the same root-signed manifest.
 */

/** Newest signed manifest of one release that this app has verified. */
export interface SeenRelease {
  version: string;
  /** Absent in floors of builds that did not store it. */
  rootSequenceNumber?: number | undefined;
  /**
   * `rootSequenceNumber` can belong to an earlier release: older builds kept the number of the
   * first release they saw. The number of this release then lies between the two sequence numbers.
   */
  rootIsLowerBound?: boolean | undefined;
  sequenceNumber: number;
  issuedAt: string;
}

export interface UpdateFloorState {
  version: 1;
  /** Freshness sequence of the newest release seen, comparable only within its root sequence. */
  sequenceNumber: number;
  /** Root-signed `sequenceNumber` of the newest release seen (distinct from the online one). */
  rootSequenceNumber?: number | undefined;
  rootIsLowerBound?: boolean | undefined;
  /**
   * Version of the release the two numbers above belong to. Absent in floors written by builds
   * that kept it in `minInstalledVersion`; their root number is a lower bound.
   */
  releaseVersion?: string | undefined;
  /**
   * Releases seen, offered or not. One is dropped when another of its kind (stable or pre-release)
   * has a higher version and was signed later, since it no longer refuses anything of its own.
   * Absent in floors of earlier builds.
   */
  seenReleases?: SeenRelease[] | undefined;
  minInstalledVersion: string;
  lastManifestIssuedAt: string;
  updatedAt: string;
}

const SemverSchema = z
  .string()
  .refine((v) => parseRuntimeSemver(v) !== null, "must be valid SemVer");

const SeenReleaseSchema = z.object({
  version: SemverSchema,
  rootSequenceNumber: z.number().int().min(1).optional(),
  rootIsLowerBound: z.boolean().optional(),
  sequenceNumber: z.number().int().min(1),
  issuedAt: z.string().min(1).max(64),
});

export const UpdateFloorStateSchema = z.object({
  version: z.literal(1),
  sequenceNumber: z.number().int().min(1),
  rootSequenceNumber: z.number().int().min(1).optional(),
  rootIsLowerBound: z.boolean().optional(),
  releaseVersion: SemverSchema.optional(),
  seenReleases: z.array(SeenReleaseSchema).optional(),
  minInstalledVersion: SemverSchema,
  lastManifestIssuedAt: z.string().min(1).max(64),
  updatedAt: z.string().min(1).max(64),
});

/** Written while no installed version is known; it refuses nothing. */
const NO_INSTALLED_VERSION = "0.0.0";

/** Stands for "no release yet" in the fields that every floor has to hold. */
const NOTHING_SEEN: SeenRelease = {
  version: "0.0.0",
  sequenceNumber: 1,
  issuedAt: "1970-01-01T00:00:00.000Z",
};

function isPrereleaseSemver(version: string): boolean {
  return (parseRuntimeSemver(version)?.prerelease.length ?? 0) > 0;
}

function newestPublishedSeen(floor: UpdateFloorState): SeenRelease | null {
  if (floor.releaseVersion === NOTHING_SEEN.version) return null;
  return {
    version: floor.releaseVersion ?? floor.minInstalledVersion,
    rootSequenceNumber: floor.rootSequenceNumber,
    ...(floor.releaseVersion === undefined || floor.rootIsLowerBound ? { rootIsLowerBound: true } : {}),
    sequenceNumber: floor.sequenceNumber,
    issuedAt: floor.lastManifestIssuedAt,
  };
}

function releasesSeen(floor: UpdateFloorState): SeenRelease[] {
  if (floor.seenReleases) return floor.seenReleases;
  const newest = newestPublishedSeen(floor);
  return newest ? [newest] : [];
}

/** The releases seen that `version` must not be older than. */
function releasesToCompare(floor: UpdateFloorState, version: string): SeenRelease[] {
  const seen = releasesSeen(floor);
  if (!isPrereleaseSemver(version)) return seen.filter((s) => !isPrereleaseSemver(s.version));
  const newest = newestPublishedSeen(floor);
  const notBelow = seen.filter((s) => compareRuntimeSemver(s.version, version) >= 0);
  return newest ? [newest, ...notBelow] : notBelow;
}

function hasExactRoot(seen: SeenRelease): boolean {
  return seen.rootSequenceNumber !== undefined && !seen.rootIsLowerBound;
}

/** A release below the running version can no longer be offered, so it bounds nothing. */
function isBehindRunning(seen: SeenRelease, runningVersion: string | undefined): boolean {
  return runningVersion !== undefined && compareRuntimeSemver(seen.version, runningVersion) < 0;
}

export interface UpdateRollback {
  code: "VERSION_ROLLBACK" | "SEQUENCE_ROLLBACK" | "TIMESTAMP_ROLLBACK";
  reason: string;
  /** The release seen before that shows the candidate to be older. */
  seenVersion?: string;
}

interface UpdateCandidate {
  version: string;
  rootSequenceNumber: number;
  freshness?: { sequenceNumber: number; issuedAt: string };
}

function findRollbackAgainst(seen: SeenRelease, candidate: UpdateCandidate): UpdateRollback | null {
  const seenRoot = seen.rootSequenceNumber ?? 0;
  if (candidate.rootSequenceNumber < seenRoot) {
    return {
      code: "SEQUENCE_ROLLBACK",
      reason: `Refused TUF root-manifest rollback: base sequenceNumber ${candidate.rootSequenceNumber} is below sealed root floor ${seenRoot}.`,
      seenVersion: seen.version,
    };
  }

  let { freshness } = candidate;
  if (!hasExactRoot(seen)) {
    const order = compareRuntimeSemver(candidate.version, seen.version);
    if (order > 0 && candidate.rootSequenceNumber > seenRoot) return null;
    // Anyone can serve an older release with this week's freshness numbers, so a lower version has
    // to show by its root number that it was signed later.
    if (order < 0) freshness = undefined;
  } else if (candidate.rootSequenceNumber > seenRoot || !freshness) {
    return null;
  }

  const sequenceNumber = freshness?.sequenceNumber ?? candidate.rootSequenceNumber;
  if (sequenceNumber < seen.sequenceNumber) {
    return {
      code: "SEQUENCE_ROLLBACK",
      reason: `Refused TUF rollback: manifest sequenceNumber ${sequenceNumber} is below sealed floor ${seen.sequenceNumber}.`,
      seenVersion: seen.version,
    };
  }
  const issuedMs = Date.parse(freshness?.issuedAt ?? "");
  const seenIssuedMs = Date.parse(seen.issuedAt);
  if (Number.isFinite(issuedMs) && Number.isFinite(seenIssuedMs) && issuedMs < seenIssuedMs) {
    return {
      code: "TIMESTAMP_ROLLBACK",
      reason: `Refused TUF rollback: manifest issuedAt (${freshness?.issuedAt ?? ""}) precedes sealed floor (${seen.issuedAt}).`,
      seenVersion: seen.version,
    };
  }
  return null;
}

/**
 * Says why `candidate` would take this install back, or `null` when it would not.
 * `runningVersion` is the app that runs; without it the recorded installed version stands in.
 * `freshness` is left out for signed files that carry no renewable timestamp.
 */
export function findUpdateRollback(
  floor: UpdateFloorState,
  candidate: UpdateCandidate,
  runningVersion?: string,
): UpdateRollback | null {
  const minVersion = runningVersion ?? floor.minInstalledVersion;
  if (compareRuntimeSemver(candidate.version, minVersion) < 0) {
    return {
      code: "VERSION_ROLLBACK",
      reason: `Refused TUF rollback: appVersion v${candidate.version} is below installed v${minVersion}.`,
    };
  }
  for (const seen of releasesToCompare(floor, candidate.version)) {
    if (isBehindRunning(seen, runningVersion)) continue;
    const rollback = findRollbackAgainst(seen, candidate);
    if (rollback) return rollback;
  }
  return null;
}

function newerOf(
  seen: SeenRelease | null,
  next: SeenRelease,
  runningVersion: string | undefined,
): SeenRelease {
  if (!seen || isBehindRunning(seen, runningVersion)) return next;
  const nextRoot = next.rootSequenceNumber ?? 0;
  const seenRoot = seen.rootSequenceNumber ?? 0;
  // The root number of `seen` is no higher than its freshness number.
  const mayBeOlder =
    !hasExactRoot(seen) &&
    compareRuntimeSemver(next.version, seen.version) < 0 &&
    nextRoot <= seen.sequenceNumber;
  if (nextRoot < seenRoot || mayBeOlder) return seen;
  if (nextRoot > seenRoot) return next;
  return {
    ...next,
    sequenceNumber: Math.max(seen.sequenceNumber, next.sequenceNumber),
    issuedAt: Date.parse(seen.issuedAt) > Date.parse(next.issuedAt) ? seen.issuedAt : next.issuedAt,
  };
}

/** `next` has a higher version than `seen`, is of the same kind and was signed later. */
function supersedes(next: SeenRelease, seen: SeenRelease): boolean {
  const seenRoot = (hasExactRoot(seen) ? seen.rootSequenceNumber : undefined) ?? seen.sequenceNumber;
  return (
    isPrereleaseSemver(next.version) === isPrereleaseSemver(seen.version) &&
    compareRuntimeSemver(next.version, seen.version) > 0 &&
    (next.rootSequenceNumber ?? 0) >= seenRoot
  );
}

function withRelease(seen: SeenRelease[], release: SeenRelease): SeenRelease[] {
  const isSame = (s: SeenRelease): boolean => compareRuntimeSemver(s.version, release.version) === 0;
  const updated = newerOf(seen.find(isSame) ?? null, release, undefined);
  const all = [updated, ...seen.filter((s) => !isSame(s))];
  return all.filter((s) => !all.some((other) => supersedes(other, s)));
}

/**
 * The floor after a verified `release`. What was seen only moves forward; `installedVersion` is
 * taken as given, since a person may put an older app back by hand.
 *
 * `notNewest` marks a release that is not known to be the newest one published. It is only added
 * to the releases seen, so that a pre-release of a higher version is still accepted, even one
 * signed earlier.
 */
export function advanceUpdateFloor(
  floor: UpdateFloorState | null,
  release: SeenRelease,
  options: { installedVersion?: string; notNewest?: boolean } = {},
): Omit<UpdateFloorState, "updatedAt"> {
  const { installedVersion } = options;
  const newestSeen = floor && newestPublishedSeen(floor);
  const newest = options.notNewest
    ? (newestSeen ?? NOTHING_SEEN)
    : newerOf(newestSeen, release, installedVersion);
  return {
    version: 1,
    sequenceNumber: newest.sequenceNumber,
    ...(newest.rootSequenceNumber !== undefined
      ? { rootSequenceNumber: newest.rootSequenceNumber }
      : {}),
    ...(newest.rootIsLowerBound ? { rootIsLowerBound: true } : {}),
    releaseVersion: newest.version,
    seenReleases: withRelease(floor ? releasesSeen(floor) : [], release),
    minInstalledVersion: installedVersion ?? floor?.minInstalledVersion ?? NO_INSTALLED_VERSION,
    lastManifestIssuedAt: newest.issuedAt,
  };
}
