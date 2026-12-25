import { z } from "zod";
import { compareRuntimeSemver, parseRuntimeSemver } from "./runtimeSemver.ts";

/**
 * Rules of the sealed anti-rollback floor (`update-floor.enc`). Pure logic only:
 * `UpdateFloorStore` in `signedRuntimeManifest.ts` seals and loads the state.
 *
 * - **Version:** a release older than the app that runs is refused. `minInstalledVersion` names
 *   that app and nothing else; looking at a newer release never raises it.
 * - **Order of releases:** `rootSequenceNumber` is signed by the offline release key, so a lower
 *   number than one already seen is a rollback. A stable release is compared with stable ones
 *   only, because a beta that was seen or withdrawn says nothing about the stable line. A
 *   pre-release is compared with the newest release of any kind. A stable release takes that
 *   place only when it was the newest one published: a patch for the stable line can be signed
 *   after a beta that is still the newest release.
 * - **Freshness:** the online timestamp key renews releases every week, so an old release can
 *   carry higher freshness numbers than a newer one that was signed before that renewal. They
 *   are compared only between copies of the same root-signed manifest.
 */

/** Newest signed manifest of one release that this app has verified. */
export interface SeenRelease {
  version: string;
  rootSequenceNumber?: number | undefined;
  sequenceNumber: number;
  issuedAt: string;
}

export interface UpdateFloorState {
  version: 1;
  /** Freshness sequence of the newest release seen, comparable only within its root sequence. */
  sequenceNumber: number;
  /**
   * Root-signed `sequenceNumber` of the newest release seen (distinct from the online one).
   * Absent in floors of builds that did not store it; only `sequenceNumber` is known for them.
   */
  rootSequenceNumber?: number | undefined;
  /**
   * Version of the release the two numbers above belong to. Absent in floors written by builds
   * that kept it in `minInstalledVersion`; their `rootSequenceNumber` can name an earlier release.
   */
  releaseVersion?: string | undefined;
  /** The same three facts for the newest stable release seen. */
  stableRelease?: SeenRelease | undefined;
  minInstalledVersion: string;
  lastManifestIssuedAt: string;
  updatedAt: string;
}

const SemverSchema = z
  .string()
  .refine((v) => parseRuntimeSemver(v) !== null, "must be valid SemVer");

export const UpdateFloorStateSchema = z.object({
  version: z.literal(1),
  sequenceNumber: z.number().int().min(1),
  rootSequenceNumber: z.number().int().min(1).optional(),
  releaseVersion: SemverSchema.optional(),
  stableRelease: z
    .object({
      version: SemverSchema,
      rootSequenceNumber: z.number().int().min(1).optional(),
      sequenceNumber: z.number().int().min(1),
      issuedAt: z.string().min(1).max(64),
    })
    .optional(),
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

export function isPrereleaseSemver(version: string): boolean {
  return (parseRuntimeSemver(version)?.prerelease.length ?? 0) > 0;
}

function newestSeen(floor: UpdateFloorState): SeenRelease {
  return {
    version: floor.releaseVersion ?? floor.minInstalledVersion,
    rootSequenceNumber: floor.rootSequenceNumber,
    sequenceNumber: floor.sequenceNumber,
    issuedAt: floor.lastManifestIssuedAt,
  };
}

function newestStableSeen(floor: UpdateFloorState): SeenRelease | null {
  if (floor.stableRelease) return floor.stableRelease;
  const newest = newestSeen(floor);
  return isPrereleaseSemver(newest.version) ? null : newest;
}

/** The release that `version` is compared with, or `null` when none was seen on its line. */
export function seenBefore(floor: UpdateFloorState, version: string): SeenRelease | null {
  return isPrereleaseSemver(version) ? newestSeen(floor) : newestStableSeen(floor);
}

/** A release below the running version can no longer be offered, so it bounds nothing. */
function isBehindRunning(seen: SeenRelease, runningVersion: string | undefined): boolean {
  return runningVersion !== undefined && compareRuntimeSemver(seen.version, runningVersion) < 0;
}

export interface UpdateRollback {
  code: "VERSION_ROLLBACK" | "SEQUENCE_ROLLBACK" | "TIMESTAMP_ROLLBACK";
  reason: string;
}

/**
 * Says why `candidate` would take this install back, or `null` when it would not.
 * `runningVersion` is the app that runs; without it the recorded installed version stands in.
 * `freshness` is left out for signed files that carry no renewable timestamp.
 */
export function findUpdateRollback(
  floor: UpdateFloorState,
  candidate: {
    version: string;
    rootSequenceNumber: number;
    freshness?: { sequenceNumber: number; issuedAt: string };
  },
  runningVersion?: string,
): UpdateRollback | null {
  const minVersion = runningVersion ?? floor.minInstalledVersion;
  if (compareRuntimeSemver(candidate.version, minVersion) < 0) {
    return {
      code: "VERSION_ROLLBACK",
      reason: `Refused TUF rollback: appVersion v${candidate.version} is below installed v${minVersion}.`,
    };
  }

  const seen = seenBefore(floor, candidate.version);
  if (!seen || isBehindRunning(seen, runningVersion)) return null;

  const seenRoot = seen.rootSequenceNumber ?? 0;
  if (candidate.rootSequenceNumber < seenRoot) {
    return {
      code: "SEQUENCE_ROLLBACK",
      reason: `Refused TUF root-manifest rollback: base sequenceNumber ${candidate.rootSequenceNumber} is below sealed root floor ${seenRoot}.`,
    };
  }
  const rootIsExact = floor.releaseVersion !== undefined && seen.rootSequenceNumber !== undefined;
  if (
    candidate.rootSequenceNumber > seenRoot &&
    (rootIsExact || compareRuntimeSemver(candidate.version, seen.version) > 0)
  ) {
    return null;
  }

  const sequenceNumber = candidate.freshness?.sequenceNumber ?? candidate.rootSequenceNumber;
  if (!candidate.freshness && rootIsExact) return null;
  if (sequenceNumber < seen.sequenceNumber) {
    return {
      code: "SEQUENCE_ROLLBACK",
      reason: `Refused TUF rollback: manifest sequenceNumber ${sequenceNumber} is below sealed floor ${seen.sequenceNumber}.`,
    };
  }
  const issuedMs = Date.parse(candidate.freshness?.issuedAt ?? "");
  const seenIssuedMs = Date.parse(seen.issuedAt);
  if (Number.isFinite(issuedMs) && Number.isFinite(seenIssuedMs) && issuedMs < seenIssuedMs) {
    return {
      code: "TIMESTAMP_ROLLBACK",
      reason: `Refused TUF rollback: manifest issuedAt (${candidate.freshness?.issuedAt ?? ""}) precedes sealed floor (${seen.issuedAt}).`,
    };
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
  const seenRoot = seen.rootSequenceNumber;
  if (seenRoot === undefined) {
    // Its freshness number is no lower than its unknown root number.
    const isNewer =
      compareRuntimeSemver(next.version, seen.version) >= 0 || nextRoot > seen.sequenceNumber;
    return isNewer ? next : seen;
  }
  if (nextRoot !== seenRoot) return nextRoot > seenRoot ? next : seen;
  return {
    ...next,
    sequenceNumber: Math.max(seen.sequenceNumber, next.sequenceNumber),
    issuedAt: Date.parse(seen.issuedAt) > Date.parse(next.issuedAt) ? seen.issuedAt : next.issuedAt,
  };
}

/**
 * The floor after a verified `release`. What was seen only moves forward; `installedVersion` is
 * taken as given, since a person may put an older app back by hand.
 *
 * `notNewest` marks a release that is not known to be the newest one published. It bounds the
 * stable line only, so that a newer pre-release is still accepted, even one signed earlier.
 */
export function advanceUpdateFloor(
  floor: UpdateFloorState | null,
  release: SeenRelease,
  options: { installedVersion?: string; notNewest?: boolean } = {},
): Omit<UpdateFloorState, "updatedAt"> {
  const { installedVersion } = options;
  const seen = floor ? newestSeen(floor) : null;
  const newest = options.notNewest
    ? (seen ?? NOTHING_SEEN)
    : newerOf(seen, release, installedVersion);
  const seenStable = floor ? newestStableSeen(floor) : null;
  const stable = isPrereleaseSemver(release.version)
    ? seenStable
    : newerOf(seenStable, release, installedVersion);
  return {
    version: 1,
    sequenceNumber: newest.sequenceNumber,
    ...(newest.rootSequenceNumber !== undefined
      ? { rootSequenceNumber: newest.rootSequenceNumber }
      : {}),
    releaseVersion: newest.version,
    ...(stable ? { stableRelease: stable } : {}),
    minInstalledVersion: installedVersion ?? floor?.minInstalledVersion ?? NO_INSTALLED_VERSION,
    lastManifestIssuedAt: newest.issuedAt,
  };
}
