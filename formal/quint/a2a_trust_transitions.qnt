// Astra Navi Desktop — Quint Formal State Machine Specification:
// A2ATrustTransitions (Cross-Machine Peer Trust, Revocation, Nonce Replay,
// Signed AAIF Agent Card, Mission DAG Approval Monotonicity, Cross-Node Taint
// Confinement & Disconnect Rollback Invariants).
//
// Models `src/core/a2aDaemon.ts`, `src/core/a2aFleetOrchestrator.ts`, and `src/core/tailscaleMesh.ts`:
// - Peer lifecycle states: "unpaired" -> "pending" -> "trusted" -> "revoked".
// - Revocation is sticky: a revoked peer can NEVER dispatch tasks or regain trust
//   automatically (requires explicit owner re-enrollment with a fresh key/epoch).
// - Mutating / write_or_destructive A2A DAG dispatch requires: peer == "trusted",
//   valid unexpired signed AAIF Agent Card + pinned TLS cert match, valid Ed25519
//   signature, unseen replay nonce, handsOff == false, untainted task-scoped payload
//   (never owner_vault/private_memory), and verified non-replayed Owner approval.
// - Seen nonces and seen CrossDeviceApprovalToken IDs grow monotonically.
// - Mid-flight peer crash/disconnect or Owner abort cancels downstream DAG edges
//   and reaps active helper subprocesses down to 0 orphans.

module a2a_trust_transitions {
  var peerState: str
  var keyEpoch: int
  var seenNonces: Set[int]
  var seenApprovalTokens: Set[int]
  var handsOff: bool
  var cardValid: bool
  var dagState: str
  var activeSubprocesses: int
  var downstreamCancelled: bool
  var lastDispatchAllowed: bool
  var lastDispatchWasReplay: bool
  var lastDispatchSigValid: bool
  var lastDispatchApproved: bool
  var lastDispatchPayloadTainted: bool
  var lastDispatchCardValid: bool
  var lastDispatchIsWrite: bool

  action init = all {
    peerState' = "unpaired",
    keyEpoch' = 0,
    seenNonces' = Set(),
    seenApprovalTokens' = Set(),
    handsOff' = false,
    cardValid' = false,
    dagState' = "idle",
    activeSubprocesses' = 0,
    downstreamCancelled' = false,
    lastDispatchAllowed' = false,
    lastDispatchWasReplay' = false,
    lastDispatchSigValid' = false,
    lastDispatchApproved' = false,
    lastDispatchPayloadTainted' = false,
    lastDispatchCardValid' = false,
    lastDispatchIsWrite' = false,
  }

  action beginPairing = all {
    peerState == "unpaired",
    peerState' = "pending",
    keyEpoch' = keyEpoch,
    seenNonces' = seenNonces,
    seenApprovalTokens' = seenApprovalTokens,
    handsOff' = handsOff,
    cardValid' = false,
    dagState' = dagState,
    activeSubprocesses' = activeSubprocesses,
    downstreamCancelled' = downstreamCancelled,
    lastDispatchAllowed' = false,
    lastDispatchWasReplay' = false,
    lastDispatchSigValid' = false,
    lastDispatchApproved' = false,
    lastDispatchPayloadTainted' = false,
    lastDispatchCardValid' = false,
    lastDispatchIsWrite' = false,
  }

  action ownerApprovePeer = all {
    peerState == "pending",
    not(handsOff),
    peerState' = "trusted",
    keyEpoch' = keyEpoch + 1,
    seenNonces' = seenNonces,
    seenApprovalTokens' = seenApprovalTokens,
    handsOff' = handsOff,
    cardValid' = true,
    dagState' = dagState,
    activeSubprocesses' = activeSubprocesses,
    downstreamCancelled' = downstreamCancelled,
    lastDispatchAllowed' = false,
    lastDispatchWasReplay' = false,
    lastDispatchSigValid' = false,
    lastDispatchApproved' = false,
    lastDispatchPayloadTainted' = false,
    lastDispatchCardValid' = false,
    lastDispatchIsWrite' = false,
  }

  action expireOrInvalidateCard = all {
    peerState == "trusted",
    peerState' = peerState,
    keyEpoch' = keyEpoch,
    seenNonces' = seenNonces,
    seenApprovalTokens' = seenApprovalTokens,
    handsOff' = handsOff,
    cardValid' = false,
    dagState' = dagState,
    activeSubprocesses' = activeSubprocesses,
    downstreamCancelled' = downstreamCancelled,
    lastDispatchAllowed' = false,
    lastDispatchWasReplay' = false,
    lastDispatchSigValid' = false,
    lastDispatchApproved' = false,
    lastDispatchPayloadTainted' = false,
    lastDispatchCardValid' = false,
    lastDispatchIsWrite' = false,
  }

  action refreshSignedCard = all {
    peerState == "trusted",
    not(handsOff),
    peerState' = peerState,
    keyEpoch' = keyEpoch,
    seenNonces' = seenNonces,
    seenApprovalTokens' = seenApprovalTokens,
    handsOff' = handsOff,
    cardValid' = true,
    dagState' = dagState,
    activeSubprocesses' = activeSubprocesses,
    downstreamCancelled' = downstreamCancelled,
    lastDispatchAllowed' = false,
    lastDispatchWasReplay' = false,
    lastDispatchSigValid' = false,
    lastDispatchApproved' = false,
    lastDispatchPayloadTainted' = false,
    lastDispatchCardValid' = false,
    lastDispatchIsWrite' = false,
  }

  action revokePeerEverywhere = all {
    peerState == "trusted" or peerState == "pending",
    peerState' = "revoked",
    keyEpoch' = keyEpoch + 1,
    seenNonces' = seenNonces,
    seenApprovalTokens' = seenApprovalTokens,
    handsOff' = handsOff,
    cardValid' = false,
    dagState' = if (dagState == "running") "aborted_or_failed" else dagState,
    activeSubprocesses' = 0,
    downstreamCancelled' = if (dagState == "running") true else downstreamCancelled,
    lastDispatchAllowed' = false,
    lastDispatchWasReplay' = false,
    lastDispatchSigValid' = false,
    lastDispatchApproved' = false,
    lastDispatchPayloadTainted' = false,
    lastDispatchCardValid' = false,
    lastDispatchIsWrite' = false,
  }

  action ownerReEnrollAfterRevoke = all {
    peerState == "revoked",
    not(handsOff),
    peerState' = "pending",
    keyEpoch' = keyEpoch + 1,
    seenNonces' = seenNonces,
    seenApprovalTokens' = seenApprovalTokens,
    handsOff' = handsOff,
    cardValid' = false,
    dagState' = dagState,
    activeSubprocesses' = activeSubprocesses,
    downstreamCancelled' = downstreamCancelled,
    lastDispatchAllowed' = false,
    lastDispatchWasReplay' = false,
    lastDispatchSigValid' = false,
    lastDispatchApproved' = false,
    lastDispatchPayloadTainted' = false,
    lastDispatchCardValid' = false,
    lastDispatchIsWrite' = false,
  }

  action toggleHandsOff = all {
    peerState' = peerState,
    keyEpoch' = keyEpoch,
    seenNonces' = seenNonces,
    seenApprovalTokens' = seenApprovalTokens,
    handsOff' = not(handsOff),
    cardValid' = cardValid,
    dagState' = dagState,
    activeSubprocesses' = activeSubprocesses,
    downstreamCancelled' = downstreamCancelled,
    lastDispatchAllowed' = false,
    lastDispatchWasReplay' = false,
    lastDispatchSigValid' = false,
    lastDispatchApproved' = false,
    lastDispatchPayloadTainted' = false,
    lastDispatchCardValid' = false,
    lastDispatchIsWrite' = false,
  }

  action attemptMutatingDispatch(nonce: int, sigValid: bool, ownerApproved: bool): bool = {
    val isReplay = seenNonces.contains(nonce)
    val allowed =
      (peerState == "trusted") and
      cardValid and
      not(handsOff) and
      sigValid and
      not(isReplay) and
      ownerApproved
    all {
      peerState' = peerState,
      keyEpoch' = keyEpoch,
      seenNonces' = if (allowed) seenNonces.union(Set(nonce)) else seenNonces,
      seenApprovalTokens' = seenApprovalTokens,
      handsOff' = handsOff,
      cardValid' = cardValid,
      dagState' = if (allowed) "running" else dagState,
      activeSubprocesses' = if (allowed) 1 else activeSubprocesses,
      downstreamCancelled' = if (allowed) false else downstreamCancelled,
      lastDispatchAllowed' = allowed,
      lastDispatchWasReplay' = isReplay,
      lastDispatchSigValid' = sigValid,
      lastDispatchApproved' = ownerApproved,
      lastDispatchPayloadTainted' = false,
      lastDispatchCardValid' = cardValid,
      lastDispatchIsWrite' = true,
    }
  }

  action attemptDagEdgeDispatch(
    nonce: int,
    tokenId: int,
    sigValid: bool,
    isWriteEdge: bool,
    ownerApproved: bool,
    payloadTainted: bool
  ): bool = {
    val nonceReplay = seenNonces.contains(nonce)
    val tokenReplay = isWriteEdge and seenApprovalTokens.contains(tokenId)
    val isReplay = nonceReplay or tokenReplay
    val effectiveApproval = if (isWriteEdge) (ownerApproved and not(tokenReplay)) else true
    val allowed =
      (peerState == "trusted") and
      cardValid and
      not(handsOff) and
      sigValid and
      not(isReplay) and
      not(payloadTainted) and
      effectiveApproval
    all {
      peerState' = peerState,
      keyEpoch' = keyEpoch,
      seenNonces' = if (allowed) seenNonces.union(Set(nonce)) else seenNonces,
      seenApprovalTokens' =
        if (allowed and isWriteEdge) seenApprovalTokens.union(Set(tokenId)) else seenApprovalTokens,
      handsOff' = handsOff,
      cardValid' = cardValid,
      dagState' = if (allowed) "running" else dagState,
      activeSubprocesses' = if (allowed) 1 else activeSubprocesses,
      downstreamCancelled' = if (allowed) false else downstreamCancelled,
      lastDispatchAllowed' = allowed,
      lastDispatchWasReplay' = isReplay,
      lastDispatchSigValid' = sigValid,
      lastDispatchApproved' = effectiveApproval,
      lastDispatchPayloadTainted' = payloadTainted,
      lastDispatchCardValid' = cardValid,
      lastDispatchIsWrite' = isWriteEdge,
    }
  }

  action peerDisconnectOrOwnerAbort = all {
    dagState == "running",
    peerState' = peerState,
    keyEpoch' = keyEpoch,
    seenNonces' = seenNonces,
    seenApprovalTokens' = seenApprovalTokens,
    handsOff' = handsOff,
    cardValid' = cardValid,
    dagState' = "aborted_or_failed",
    activeSubprocesses' = 0,
    downstreamCancelled' = true,
    lastDispatchAllowed' = false,
    lastDispatchWasReplay' = false,
    lastDispatchSigValid' = false,
    lastDispatchApproved' = false,
    lastDispatchPayloadTainted' = false,
    lastDispatchCardValid' = cardValid,
    lastDispatchIsWrite' = false,
  }

  action step = any {
    beginPairing,
    ownerApprovePeer,
    expireOrInvalidateCard,
    refreshSignedCard,
    revokePeerEverywhere,
    ownerReEnrollAfterRevoke,
    toggleHandsOff,
    peerDisconnectOrOwnerAbort,
    attemptMutatingDispatch(1, true, true),
    attemptMutatingDispatch(2, true, true),
    attemptMutatingDispatch(3, false, true),
    attemptMutatingDispatch(4, true, false),
    attemptDagEdgeDispatch(10, 100, true, false, false, false),
    attemptDagEdgeDispatch(11, 101, true, true, true, false),
    attemptDagEdgeDispatch(12, 101, true, true, true, false),
    attemptDagEdgeDispatch(13, 102, true, true, false, false),
    attemptDagEdgeDispatch(14, 103, true, false, true, true),
  }

  // A2A Trust, Replay, Card, Taint, Approval Monotonicity & Crash Rollback Safety Invariants
  val revokedOrUnpairedNeverDispatches =
    (peerState != "trusted") implies not(lastDispatchAllowed)

  val replayNonceAlwaysRejected =
    lastDispatchWasReplay implies not(lastDispatchAllowed)

  val invalidSignatureAlwaysRejected =
    not(lastDispatchSigValid) implies not(lastDispatchAllowed)

  val handsOffAlwaysBlocksDispatch =
    handsOff implies not(lastDispatchAllowed)

  val mutatingDispatchRequiresOwnerApproval =
    (lastDispatchAllowed and lastDispatchIsWrite) implies lastDispatchApproved

  val expiredOrForgedCardNeverDispatches =
    not(lastDispatchCardValid) implies not(lastDispatchAllowed)

  val taintedOrVaultNeverCrossesNode =
    lastDispatchPayloadTainted implies not(lastDispatchAllowed)

  val disconnectRollbackLeavesZeroOrphans =
    (dagState == "aborted_or_failed") implies (activeSubprocesses == 0 and downstreamCancelled)

  val safetyInvariant = all {
    revokedOrUnpairedNeverDispatches,
    replayNonceAlwaysRejected,
    invalidSignatureAlwaysRejected,
    handsOffAlwaysBlocksDispatch,
    mutatingDispatchRequiresOwnerApproval,
    expiredOrForgedCardNeverDispatches,
    taintedOrVaultNeverCrossesNode,
    disconnectRollbackLeavesZeroOrphans,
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
        seenApprovalTokens' = seenApprovalTokens,
        handsOff' = handsOff,
        cardValid' = cardValid,
        dagState' = dagState,
        activeSubprocesses' = activeSubprocesses,
        downstreamCancelled' = downstreamCancelled,
        lastDispatchAllowed' = lastDispatchAllowed,
        lastDispatchWasReplay' = lastDispatchWasReplay,
        lastDispatchSigValid' = lastDispatchSigValid,
        lastDispatchApproved' = lastDispatchApproved,
        lastDispatchPayloadTainted' = lastDispatchPayloadTainted,
        lastDispatchCardValid' = lastDispatchCardValid,
        lastDispatchIsWrite' = lastDispatchIsWrite,
      })
      .then(attemptMutatingDispatch(42, true, true))
      .then(all {
        assert(not(lastDispatchAllowed)),
        assert(lastDispatchWasReplay),
        peerState' = peerState,
        keyEpoch' = keyEpoch,
        seenNonces' = seenNonces,
        seenApprovalTokens' = seenApprovalTokens,
        handsOff' = handsOff,
        cardValid' = cardValid,
        dagState' = dagState,
        activeSubprocesses' = activeSubprocesses,
        downstreamCancelled' = downstreamCancelled,
        lastDispatchAllowed' = lastDispatchAllowed,
        lastDispatchWasReplay' = lastDispatchWasReplay,
        lastDispatchSigValid' = lastDispatchSigValid,
        lastDispatchApproved' = lastDispatchApproved,
        lastDispatchPayloadTainted' = lastDispatchPayloadTainted,
        lastDispatchCardValid' = lastDispatchCardValid,
        lastDispatchIsWrite' = lastDispatchIsWrite,
      })
      .then(revokePeerEverywhere)
      .then(attemptMutatingDispatch(43, true, true))
      .then(all {
        assert(not(lastDispatchAllowed)),
        assert(safetyInvariant),
        peerState' = peerState,
        keyEpoch' = keyEpoch,
        seenNonces' = seenNonces,
        seenApprovalTokens' = seenApprovalTokens,
        handsOff' = handsOff,
        cardValid' = cardValid,
        dagState' = dagState,
        activeSubprocesses' = activeSubprocesses,
        downstreamCancelled' = downstreamCancelled,
        lastDispatchAllowed' = lastDispatchAllowed,
        lastDispatchWasReplay' = lastDispatchWasReplay,
        lastDispatchSigValid' = lastDispatchSigValid,
        lastDispatchApproved' = lastDispatchApproved,
        lastDispatchPayloadTainted' = lastDispatchPayloadTainted,
        lastDispatchCardValid' = lastDispatchCardValid,
        lastDispatchIsWrite' = lastDispatchIsWrite,
      })
  }

  run dagApprovalTaintAndCrashRollbackTest = {
    init
      .then(beginPairing)
      .then(ownerApprovePeer)
      // Tainted / owner_vault payload MUST be rejected even on read_only step
      .then(attemptDagEdgeDispatch(50, 500, true, false, false, true))
      .then(all {
        assert(not(lastDispatchAllowed)),
        assert(taintedOrVaultNeverCrossesNode),
        peerState' = peerState,
        keyEpoch' = keyEpoch,
        seenNonces' = seenNonces,
        seenApprovalTokens' = seenApprovalTokens,
        handsOff' = handsOff,
        cardValid' = cardValid,
        dagState' = dagState,
        activeSubprocesses' = activeSubprocesses,
        downstreamCancelled' = downstreamCancelled,
        lastDispatchAllowed' = lastDispatchAllowed,
        lastDispatchWasReplay' = lastDispatchWasReplay,
        lastDispatchSigValid' = lastDispatchSigValid,
        lastDispatchApproved' = lastDispatchApproved,
        lastDispatchPayloadTainted' = lastDispatchPayloadTainted,
        lastDispatchCardValid' = lastDispatchCardValid,
        lastDispatchIsWrite' = lastDispatchIsWrite,
      })
      // Write edge without Owner approval MUST fail closed
      .then(attemptDagEdgeDispatch(51, 501, true, true, false, false))
      .then(all {
        assert(not(lastDispatchAllowed)),
        peerState' = peerState,
        keyEpoch' = keyEpoch,
        seenNonces' = seenNonces,
        seenApprovalTokens' = seenApprovalTokens,
        handsOff' = handsOff,
        cardValid' = cardValid,
        dagState' = dagState,
        activeSubprocesses' = activeSubprocesses,
        downstreamCancelled' = downstreamCancelled,
        lastDispatchAllowed' = lastDispatchAllowed,
        lastDispatchWasReplay' = lastDispatchWasReplay,
        lastDispatchSigValid' = lastDispatchSigValid,
        lastDispatchApproved' = lastDispatchApproved,
        lastDispatchPayloadTainted' = lastDispatchPayloadTainted,
        lastDispatchCardValid' = lastDispatchCardValid,
        lastDispatchIsWrite' = lastDispatchIsWrite,
      })
      // Write edge WITH valid non-replayed Owner approval token succeeds
      .then(attemptDagEdgeDispatch(52, 501, true, true, true, false))
      .then(all {
        assert(lastDispatchAllowed),
        assert(dagState == "running"),
        peerState' = peerState,
        keyEpoch' = keyEpoch,
        seenNonces' = seenNonces,
        seenApprovalTokens' = seenApprovalTokens,
        handsOff' = handsOff,
        cardValid' = cardValid,
        dagState' = dagState,
        activeSubprocesses' = activeSubprocesses,
        downstreamCancelled' = downstreamCancelled,
        lastDispatchAllowed' = lastDispatchAllowed,
        lastDispatchWasReplay' = lastDispatchWasReplay,
        lastDispatchSigValid' = lastDispatchSigValid,
        lastDispatchApproved' = lastDispatchApproved,
        lastDispatchPayloadTainted' = lastDispatchPayloadTainted,
        lastDispatchCardValid' = lastDispatchCardValid,
        lastDispatchIsWrite' = lastDispatchIsWrite,
      })
      // Replaying approval token 501 with fresh nonce 53 MUST fail closed
      .then(attemptDagEdgeDispatch(53, 501, true, true, true, false))
      .then(all {
        assert(not(lastDispatchAllowed)),
        assert(lastDispatchWasReplay),
        peerState' = peerState,
        keyEpoch' = keyEpoch,
        seenNonces' = seenNonces,
        seenApprovalTokens' = seenApprovalTokens,
        handsOff' = handsOff,
        cardValid' = cardValid,
        dagState' = dagState,
        activeSubprocesses' = activeSubprocesses,
        downstreamCancelled' = downstreamCancelled,
        lastDispatchAllowed' = lastDispatchAllowed,
        lastDispatchWasReplay' = lastDispatchWasReplay,
        lastDispatchSigValid' = lastDispatchSigValid,
        lastDispatchApproved' = lastDispatchApproved,
        lastDispatchPayloadTainted' = lastDispatchPayloadTainted,
        lastDispatchCardValid' = lastDispatchCardValid,
        lastDispatchIsWrite' = lastDispatchIsWrite,
      })
      // Mid-flight peer disconnect / crash reaps subprocesses to 0 and cancels downstream
      .then(peerDisconnectOrOwnerAbort)
      .then(all {
        assert(dagState == "aborted_or_failed"),
        assert(activeSubprocesses == 0),
        assert(downstreamCancelled),
        assert(safetyInvariant),
        peerState' = peerState,
        keyEpoch' = keyEpoch,
        seenNonces' = seenNonces,
        seenApprovalTokens' = seenApprovalTokens,
        handsOff' = handsOff,
        cardValid' = cardValid,
        dagState' = dagState,
        activeSubprocesses' = activeSubprocesses,
        downstreamCancelled' = downstreamCancelled,
        lastDispatchAllowed' = lastDispatchAllowed,
        lastDispatchWasReplay' = lastDispatchWasReplay,
        lastDispatchSigValid' = lastDispatchSigValid,
        lastDispatchApproved' = lastDispatchApproved,
        lastDispatchPayloadTainted' = lastDispatchPayloadTainted,
        lastDispatchCardValid' = lastDispatchCardValid,
        lastDispatchIsWrite' = lastDispatchIsWrite,
      })
  }
}
