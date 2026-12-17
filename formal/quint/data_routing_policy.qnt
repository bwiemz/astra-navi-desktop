// Astra Navi Desktop — Quint Formal State Machine Specification:
// DataRoutingPolicy (Fail-Closed Local vs Cloud Egress Routing).
//
// Models `src/core/dataRouting.ts`:
// - Routes prompts across "local", "lan", "cloud_opted_in", or "unknown" targets.
// - Offline mode (`offlineMode = true`) strictly forbids any cloud route.
// - Private memories, secrets, or tainted turns MUST NEVER be routed to cloud targets
//   unless explicitly redacted AND owner opted into cloud for non-secret content;
//   raw secrets NEVER leave the local machine under any configuration.
// - Unknown or unrecognized route classes fail closed to "denied".

module data_routing_policy {
  // Route class: "local" | "lan" | "cloud" | "unknown"
  // Decision:    "allow_local" | "allow_lan" | "allow_cloud" | "denied"
  var offlineMode: bool
  var cloudOptIn: bool
  var payloadHasSecret: bool
  var payloadHasPrivateMemory: bool
  var payloadTainted: bool
  var lastTarget: str
  var lastDecision: str

  action init = all {
    offlineMode' = false,
    cloudOptIn' = false,
    payloadHasSecret' = false,
    payloadHasPrivateMemory' = false,
    payloadTainted' = false,
    lastTarget' = "local",
    lastDecision' = "allow_local",
  }

  action setOffline(on: bool): bool = all {
    offlineMode' = on,
    cloudOptIn' = cloudOptIn,
    payloadHasSecret' = payloadHasSecret,
    payloadHasPrivateMemory' = payloadHasPrivateMemory,
    payloadTainted' = payloadTainted,
    lastTarget' = "local",
    lastDecision' = "allow_local",
  }

  action setCloudOptIn(on: bool): bool = all {
    offlineMode' = offlineMode,
    cloudOptIn' = on,
    payloadHasSecret' = payloadHasSecret,
    payloadHasPrivateMemory' = payloadHasPrivateMemory,
    payloadTainted' = payloadTainted,
    lastTarget' = "local",
    lastDecision' = "allow_local",
  }

  action evaluateRoute(
    target: str,
    hasSecret: bool,
    hasPrivateMem: bool,
    tainted: bool,
    redactedForCloud: bool
  ): bool = {
    val decision =
      if (target == "local")
        "allow_local"
      else if (target == "lan")
        if (offlineMode or hasSecret) "denied" else "allow_lan"
      else if (target == "cloud")
        if (offlineMode or not(cloudOptIn) or hasSecret or tainted or (hasPrivateMem and not(redactedForCloud)))
          "denied"
        else
          "allow_cloud"
      else
        "denied"
    all {
      offlineMode' = offlineMode,
      cloudOptIn' = cloudOptIn,
      payloadHasSecret' = hasSecret,
      payloadHasPrivateMemory' = hasPrivateMem,
      payloadTainted' = tainted,
      lastTarget' = target,
      lastDecision' = decision,
    }
  }

  action step = any {
    setOffline(true),
    setOffline(false),
    setCloudOptIn(true),
    setCloudOptIn(false),
    evaluateRoute("local", false, false, false, false),
    evaluateRoute("local", true, true, true, false),
    evaluateRoute("lan", false, true, false, false),
    evaluateRoute("lan", true, false, false, false),
    evaluateRoute("cloud", false, false, false, true),
    evaluateRoute("cloud", true, false, false, true),
    evaluateRoute("cloud", false, true, false, false),
    evaluateRoute("cloud", false, true, false, true),
    evaluateRoute("cloud", false, false, true, true),
    evaluateRoute("unknown", false, false, false, true),
  }

  // Fail-closed Routing Safety Invariants
  val offlineNeverAllowsRemote =
    offlineMode implies (lastDecision != "allow_cloud" and lastDecision != "allow_lan")

  val secretsNeverLeaveLocal =
    payloadHasSecret implies (lastDecision != "allow_cloud" and lastDecision != "allow_lan")

  val cloudRequiresExplicitOptIn =
    (lastDecision == "allow_cloud") implies cloudOptIn

  val taintedNeverExfiltratedToCloud =
    payloadTainted implies (lastDecision != "allow_cloud")

  val unknownTargetFailsClosed =
    (lastTarget == "unknown") implies (lastDecision == "denied")

  val safetyInvariant = all {
    offlineNeverAllowsRemote,
    secretsNeverLeaveLocal,
    cloudRequiresExplicitOptIn,
    taintedNeverExfiltratedToCloud,
    unknownTargetFailsClosed,
  }

  run secretBlockedFromCloudEvenWhenOptedInTest = {
    init
      .then(setCloudOptIn(true))
      .then(evaluateRoute("cloud", true, false, false, true))
      .then(all {
        assert(lastDecision == "denied"),
        assert(safetyInvariant),
        offlineMode' = offlineMode,
        cloudOptIn' = cloudOptIn,
        payloadHasSecret' = payloadHasSecret,
        payloadHasPrivateMemory' = payloadHasPrivateMemory,
        payloadTainted' = payloadTainted,
        lastTarget' = lastTarget,
        lastDecision' = lastDecision,
      })
  }

  run offlineBlocksCloudAndLanTest = {
    init
      .then(setCloudOptIn(true))
      .then(setOffline(true))
      .then(evaluateRoute("cloud", false, false, false, true))
      .then(all {
        assert(lastDecision == "denied"),
        assert(safetyInvariant),
        offlineMode' = offlineMode,
        cloudOptIn' = cloudOptIn,
        payloadHasSecret' = payloadHasSecret,
        payloadHasPrivateMemory' = payloadHasPrivateMemory,
        payloadTainted' = payloadTainted,
        lastTarget' = lastTarget,
        lastDecision' = lastDecision,
      })
  }
}
