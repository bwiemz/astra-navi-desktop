// Astra Navi Desktop — Quint Formal State Machine Specification:
// UpdateFloorStore (Anti-Rollback Monotonicity & Ed25519 Signature/Digest Gate).
//
// Models `src/core/signedRuntimeManifest.ts` & `src/core/signedUpdater.ts`:
// - Tracks `floorVersion` (monotonically non-decreasing security epoch/version floor)
//   and `prevFloorVersion` (prior state value for step monotonicity verification).
// - Any candidate release MUST have valid Ed25519 signature, matching SHA-256 digest,
//   and `candidateVersion >= floorVersion` (strictly rejecting downgrade/rollback!).
// - Rejected updates never modify `floorVersion`.

module update_floor_store {
  var floorVersion: int
  var prevFloorVersion: int
  var lastAccepted: bool
  var lastCandidateVersion: int
  var lastSigValid: bool
  var lastHashValid: bool

  action init = all {
    floorVersion' = 100,
    prevFloorVersion' = 100,
    lastAccepted' = false,
    lastCandidateVersion' = 100,
    lastSigValid' = true,
    lastHashValid' = true,
  }

  action evaluateUpdate(
    candidateVersion: int,
    sigValid: bool,
    hashValid: bool
  ): bool = {
    val accepted = sigValid and hashValid and (candidateVersion >= floorVersion)
    val nextFloor = if (accepted) candidateVersion else floorVersion
    all {
      prevFloorVersion' = floorVersion,
      floorVersion' = nextFloor,
      lastAccepted' = accepted,
      lastCandidateVersion' = candidateVersion,
      lastSigValid' = sigValid,
      lastHashValid' = hashValid,
    }
  }

  action step = any {
    evaluateUpdate(floorVersion - 1, true, true),
    evaluateUpdate(floorVersion - 10, true, true),
    evaluateUpdate(floorVersion, true, true),
    evaluateUpdate(floorVersion + 1, true, true),
    evaluateUpdate(floorVersion + 5, true, false),
    evaluateUpdate(floorVersion + 5, false, true),
    evaluateUpdate(floorVersion + 5, false, false),
  }

  // Anti-Rollback & Cryptographic Admission Invariants
  val monotonicNonDecreasingFloor =
    floorVersion >= prevFloorVersion

  val floorNeverBelowInitial =
    floorVersion >= 100

  val rollbackAlwaysRejected =
    (lastCandidateVersion < prevFloorVersion) implies not(lastAccepted)

  val unsignedOrTamperedAlwaysRejected =
    (not(lastSigValid) or not(lastHashValid)) implies not(lastAccepted)

  val safetyInvariant = all {
    monotonicNonDecreasingFloor,
    floorNeverBelowInitial,
    rollbackAlwaysRejected,
    unsignedOrTamperedAlwaysRejected,
  }

  run rollbackBlockedAfterUpgradeTest = {
    init
      .then(evaluateUpdate(105, true, true))
      .then(all {
        assert(lastAccepted and floorVersion == 105),
        floorVersion' = floorVersion,
        prevFloorVersion' = prevFloorVersion,
        lastAccepted' = lastAccepted,
        lastCandidateVersion' = lastCandidateVersion,
        lastSigValid' = lastSigValid,
        lastHashValid' = lastHashValid,
      })
      .then(evaluateUpdate(104, true, true))
      .then(all {
        assert(not(lastAccepted)),
        assert(floorVersion == 105),
        assert(safetyInvariant),
        floorVersion' = floorVersion,
        prevFloorVersion' = prevFloorVersion,
        lastAccepted' = lastAccepted,
        lastCandidateVersion' = lastCandidateVersion,
        lastSigValid' = lastSigValid,
        lastHashValid' = lastHashValid,
      })
  }
}
