import { statSync } from "node:fs";
import { join } from "node:path";
import type { FourDeviceLeaseLedger } from "../continuity.ts";
import type { EncryptedStore } from "../encryptedStore.ts";
import { cancelDownstreamSteps, recomputeMissionStatus } from "./dag.ts";
import type {
  InternalEnrolledNode,
  InternalMissionState,
  InternalStepState,
  LocalFleetIdentity,
  PersistedA2aFleetState,
} from "./types.ts";

export function buildPersistedA2aFleetState(input: {
  readonly localIdentity: LocalFleetIdentity | null;
  readonly nodes: ReadonlyMap<string, InternalEnrolledNode>;
  readonly revokedCertPins: ReadonlySet<string>;
  readonly revokedPublicKeys: ReadonlySet<string>;
  readonly missions: ReadonlyMap<string, InternalMissionState>;
}): PersistedA2aFleetState {
  return {
    version: 1,
    localIdentity: input.localIdentity ? { ...input.localIdentity } : null,
    nodes: [...input.nodes.values()].map((entry) => ({
      ...entry,
      card: structuredClone(entry.card),
    })),
    revokedCertPins: [...input.revokedCertPins],
    revokedPublicKeys: [...input.revokedPublicKeys],
    missions: [...input.missions.values()].map((mission) => ({
      missionId: mission.missionId,
      title: mission.title,
      createdAtMs: mission.createdAtMs,
      updatedAtMs: mission.updatedAtMs,
      status: mission.status,
      stepOrder: [...mission.stepOrder],
      steps: [...mission.steps.values()].map((step) => structuredClone(step)),
      ...(mission.error ? { error: mission.error } : {}),
    })),
  };
}

export function missionHasActiveWork(mission: InternalMissionState): boolean {
  if (mission.runningPromises.size > 0) return true;
  if (mission.status === "running" || mission.status === "awaiting_owner_approval") return true;
  for (const step of mission.steps.values()) {
    if (
      step.status === "running" ||
      step.status === "ready" ||
      step.status === "awaiting_owner_approval"
    ) {
      return true;
    }
  }
  return false;
}

export function findMissionAndStepByApprovalId(
  maps: readonly ReadonlyMap<string, InternalMissionState>[],
  approvalId: string,
): { mission: InternalMissionState; step: InternalStepState } | null {
  for (const map of maps) {
    for (const mission of map.values()) {
      for (const step of mission.steps.values()) {
        if (step.approvalId === approvalId) {
          return { mission, step };
        }
      }
    }
  }
  return null;
}

export function probePersistedA2aFleetFileStatus(options: {
  readonly sealedFile: string;
  readonly dataDir?: string;
}): "missing" | "present" | "unavailable" | "unknown" {
  if (!options.dataDir) return "unknown";
  try {
    statSync(join(options.dataDir, options.sealedFile));
    return "present";
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return "missing";
    }
    return "unavailable";
  }
}

export async function readPersistedA2aFleetState(options: {
  readonly sealedFile: string;
  readonly dataDir?: string;
  readonly encryptedStore: EncryptedStore;
  readonly isVaultLocked?: () => boolean;
}): Promise<
  | { readonly kind: "missing" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "loaded"; readonly state: Partial<PersistedA2aFleetState> }
> {
  if (options.isVaultLocked?.()) return { kind: "unavailable" };
  const sealedPath = options.dataDir ? join(options.dataDir, options.sealedFile) : null;
  if (sealedPath) {
    try {
      statSync(sealedPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { kind: "missing" };
      }
      return { kind: "unavailable" };
    }
  }
  let raw: Buffer;
  try {
    raw = await options.encryptedStore.readEncrypted(options.sealedFile);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { kind: "missing" };
    }
    return { kind: "unavailable" };
  }
  try {
    const parsed = JSON.parse(raw.toString("utf8")) as Partial<PersistedA2aFleetState>;
    if (parsed.version !== 1) return { kind: "unavailable" };
    return { kind: "loaded", state: parsed };
  } catch {
    return { kind: "unavailable" };
  } finally {
    raw.fill(0);
  }
}

export function applyPersistedA2aFleetState(
  parsed: Partial<PersistedA2aFleetState>,
  target: {
    readonly setLocalIdentity: (identity: LocalFleetIdentity) => void;
    readonly nodes: Map<string, InternalEnrolledNode>;
    readonly revokedCertPins: Set<string>;
    readonly revokedPublicKeys: Set<string>;
    readonly missions: Map<string, InternalMissionState>;
    readonly activeInFlightMissions?: ReadonlyMap<string, InternalMissionState>;
    readonly leaseLedger: FourDeviceLeaseLedger | null;
    readonly nowMs: number;
  },
): void {
  if (parsed.localIdentity && typeof parsed.localIdentity.nodeId === "string") {
    target.setLocalIdentity({ ...parsed.localIdentity });
  }
  if (Array.isArray(parsed.revokedCertPins)) {
    for (const pin of parsed.revokedCertPins) {
      if (typeof pin === "string" && pin.trim()) target.revokedCertPins.add(pin.toLowerCase());
    }
  }
  if (Array.isArray(parsed.revokedPublicKeys)) {
    for (const key of parsed.revokedPublicKeys) {
      if (typeof key === "string" && key.trim()) target.revokedPublicKeys.add(key.trim());
    }
  }
  if (Array.isArray(parsed.nodes)) {
    for (const entry of parsed.nodes) {
      if (entry && entry.card && typeof entry.card.nodeId === "string") {
        target.nodes.set(entry.card.nodeId, {
          ...entry,
          card: structuredClone(entry.card),
        });
      }
    }
  }
  if (Array.isArray(parsed.missions)) {
    for (const saved of parsed.missions) {
      if (!saved || typeof saved.missionId !== "string" || !Array.isArray(saved.steps)) continue;
      const inFlight = target.activeInFlightMissions?.get(saved.missionId);
      if (inFlight) {
        target.missions.set(inFlight.missionId, inFlight);
        continue;
      }
      const stepsMap = new Map<string, InternalStepState>();
      for (const rawStep of saved.steps) {
        if (!rawStep?.input?.id) continue;
        stepsMap.set(rawStep.input.id, structuredClone(rawStep));
      }
      const mission: InternalMissionState = {
        missionId: saved.missionId,
        title: saved.title,
        createdAtMs: saved.createdAtMs,
        updatedAtMs: saved.updatedAtMs,
        status: saved.status,
        stepOrder: Array.isArray(saved.stepOrder) ? [...saved.stepOrder] : [...stepsMap.keys()],
        steps: stepsMap,
        abortController: new AbortController(),
        trackedSubprocesses: new Set(),
        runningPromises: new Set(),
        ...(saved.error ? { error: saved.error } : {}),
      };
      for (const step of mission.steps.values()) {
        if (step.status === "running" || step.status === "ready") {
          step.status = "failed";
          step.error = "Interrupted by daemon restart before completion.";
          step.finishedAtMs = target.nowMs;
          cancelDownstreamSteps(
            mission,
            step.input.id,
            "Cancelled because upstream step was interrupted by daemon restart.",
            target.leaseLedger,
            target.nowMs,
          );
        }
      }
      recomputeMissionStatus(mission, target.nowMs);
      target.missions.set(mission.missionId, mission);
    }
  }
}
