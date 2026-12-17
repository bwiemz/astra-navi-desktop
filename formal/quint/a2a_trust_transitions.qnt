// Astra Navi Desktop — Quint Formal State Machine Specification:
// A2ATrustTransitions (Cross-Machine Peer Trust, Revocation & Nonce Replay Invariants).
//
// Models `src/core/a2aDaemon.ts` & `src/core/tailscaleMesh.ts`:
// - Peer lifecycle states: "unpaired" -> "pending" -> "trusted" -> "revoked".
// - Revocation is sticky: a revoked peer can NEVER dispatch tasks or regain trust
//   automatically (requires explicit owner re-enrollment with a fresh key/epoch).
// - Mutating A2A dispatch requires: peer == "trusted", valid Ed25519 signature,
//   unseen replay nonce, handsOff == false, and explicit owner approval for mutations.
// - Seen nonces form a monotonically growing set (`seenNonces`) rejecting replays.

module a2a_trust_transitions {
  var peerState: str
  var keyEpoch: int
  var seenNonces: Set[int]
  var handsOff: bool
  var lastDispatchAllowed: bool
  var lastDispatchWasReplay: bool
  var lastDispatchSigValid: bool
  var lastDispatchApproved: bool

  action init = all {
    peerState' = "unpaired",
    keyEpoch' = 0,
    seenNonces' = Set(),
    handsOff' = false,
    lastDispatchAllowed' = false,
    lastDispatchWasReplay' = false,
    lastDispatchSigValid' = false,
    lastDispatchApproved' = false,
  }

  action beginPairing = all {
    peerState == "unpaired",
    peerState' = "pending",
    keyEpoch' = keyEpoch,
    seenNonces' = seenNonces,
    handsOff' = handsOff,
    lastDispatchAllowed' = false,
    lastDispatchWasReplay' = false,
    lastDispatchSigValid' = false,
    lastDispatchApproved' = false,
  }

  action ownerApprovePeer = all {
    peerState == "pending",
    not(handsOff),
    peerState' = "trusted",
    keyEpoch' = keyEpoch + 1,
    seenNonces' = seenNonces,
    handsOff' = handsOff,
    lastDispatchAllowed' = false,
    lastDispatchWasReplay' = false,
    lastDispatchSigValid' = false,
    lastDispatchApproved' = false,
  }

  action revokePeerEverywhere = all {
    peerState == "trusted" or peerState == "pending",
    peerState' = "revoked",
    keyEpoch' = keyEpoch + 1,
    seenNonces' = seenNonces,
    handsOff' = handsOff,
    lastDispatchAllowed' = false,
    lastDispatchWasReplay' = false,
    lastDispatchSigValid' = false,
    lastDispatchApproved' = false,
  }

  action ownerReEnrollAfterRevoke = all {
    peerState == "revoked",
    not(handsOff),
    peerState' = "pending",
    keyEpoch' = keyEpoch + 1,
    seenNonces' = seenNonces,
    handsOff' = handsOff,
    lastDispatchAllowed' = false,
    lastDispatchWasReplay' = false,
    lastDispatchSigValid' = false,
    lastDispatchApproved' = false,
  }

  action toggleHandsOff = all {
    peerState' = peerState,
    keyEpoch' = keyEpoch,
    seenNonces' = seenNonces,
    handsOff' = not(handsOff),
    lastDispatchAllowed' = false,
    lastDispatchWasReplay' = false,
    lastDispatchSigValid' = false,
    lastDispatchApproved' = false,
  }

  action attemptMutatingDispatch(nonce: int, sigValid: bool, ownerApproved: bool): bool = {
    val isReplay = seenNonces.contains(nonce)
    val allowed =
      (peerState == "trusted") and
      not(handsOff) and
      sigValid and
      not(isReplay) and
      ownerApproved
    all {
      peerState' = peerState,
      keyEpoch' = keyEpoch,
      seenNonces' = if (allowed) seenNonces.union(Set(nonce)) else seenNonces,
      handsOff' = handsOff,
      lastDispatchAllowed' = allowed,
      lastDispatchWasReplay' = isReplay,
      lastDispatchSigValid' = sigValid,
      lastDispatchApproved' = ownerApproved,
    }
  }

  action step = any {
    beginPairing,
    ownerApprovePeer,
    revokePeerEverywhere,
    ownerReEnrollAfterRevoke,
    toggleHandsOff,
    attemptMutatingDispatch(1, true, true),
    attemptMutatingDispatch(2, true, true),
    attemptMutatingDispatch(3, false, true),
    attemptMutatingDispatch(4, true, false),
  }

  // A2A Trust & Replay Safety Invariants
  val revokedOrUnpairedNeverDispatches =
    (peerState != "trusted") implies not(lastDispatchAllowed)

  val replayNonceAlwaysRejected =
    lastDispatchWasReplay implies not(lastDispatchAllowed)

  val invalidSignatureAlwaysRejected =
    not(lastDispatchSigValid) implies not(lastDispatchAllowed)

  val handsOffAlwaysBlocksDispatch =
    handsOff implies not(lastDispatchAllowed)

  val mutatingDispatchRequiresOwnerApproval =
    lastDispatchAllowed implies lastDispatchApproved

  val safetyInvariant = all {
    revokedOrUnpairedNeverDispatches,
    replayNonceAlwaysRejected,
    invalidSignatureAlwaysRejected,
    handsOffAlwaysBlocksDispatch,
    mutatingDispatchRequiresOwnerApproval,
  }

  run revokeBlocksReplayAndSubsequentDispatchTest = {
    init
      .then(beginPairing)
      .then(ownerApprovePeer)
      .then(attemptMutatingDispatch(42, true, true))
      .then(all {
        assert(lastDispatchAllowed),
        peerState' = peerState,
        keyEpoch' = keyEpoch,
        seenNonces' = seenNonces,
        handsOff' = handsOff,
        lastDispatchAllowed' = lastDispatchAllowed,
        lastDispatchWasReplay' = lastDispatchWasReplay,
        lastDispatchSigValid' = lastDispatchSigValid,
        lastDispatchApproved' = lastDispatchApproved,
      })
      .then(attemptMutatingDispatch(42, true, true))
      .then(all {
        assert(not(lastDispatchAllowed)),
        assert(lastDispatchWasReplay),
        peerState' = peerState,
        keyEpoch' = keyEpoch,
        seenNonces' = seenNonces,
        handsOff' = handsOff,
        lastDispatchAllowed' = lastDispatchAllowed,
        lastDispatchWasReplay' = lastDispatchWasReplay,
        lastDispatchSigValid' = lastDispatchSigValid,
        lastDispatchApproved' = lastDispatchApproved,
      })
      .then(revokePeerEverywhere)
      .then(attemptMutatingDispatch(43, true, true))
      .then(all {
        assert(not(lastDispatchAllowed)),
        assert(safetyInvariant),
        peerState' = peerState,
        keyEpoch' = keyEpoch,
        seenNonces' = seenNonces,
        handsOff' = handsOff,
        lastDispatchAllowed' = lastDispatchAllowed,
        lastDispatchWasReplay' = lastDispatchWasReplay,
        lastDispatchSigValid' = lastDispatchSigValid,
        lastDispatchApproved' = lastDispatchApproved,
      })
  }
}
