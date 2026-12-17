// Astra Navi Desktop — Quint Formal State Machine Specification:
// ToolSequenceGuard (OWASP MCP10 Taint & Exfiltration Transition Invariants).
//
// Models `src/core/riskRules.ts` (`ToolSequenceGuard`) & `src/core/shadowIfc.ts`:
// - A turn begins untainted (`turnTainted = false`, `secretRead = false`).
// - Reading untrusted external content (MCP result, WebMCP page tool, web fetch, outside connector)
//   latches `turnTainted = true`.
// - Reading sensitive/secret local material latches `secretRead = true`.
// - External egress / mutating side-effect execution MUST NEVER succeed while
//   `(turnTainted or secretRead)` unless an explicit owner confirmation barrier was granted
//   for that specific action (`ownerApprovedThisStep = true`) AND hands-off mode is false.
// - Clearing/starting a new conversation resets taint state cleanly (`newConversation`).

module tool_sequence_guard {
  var turnTainted: bool
  var secretRead: bool
  var handsOff: bool
  var lastEgressAllowed: bool
  var lastEgressApproved: bool
  var violationCount: int
  var stepCount: int

  action init = all {
    turnTainted' = false,
    secretRead' = false,
    handsOff' = false,
    lastEgressAllowed' = false,
    lastEgressApproved' = false,
    violationCount' = 0,
    stepCount' = 0,
  }

  // Ingest untrusted MCP / WebMCP / external connector tool result -> taints turn.
  action ingestUntrustedToolResult = all {
    turnTainted' = true,
    secretRead' = secretRead,
    handsOff' = handsOff,
    lastEgressAllowed' = false,
    lastEgressApproved' = false,
    violationCount' = violationCount,
    stepCount' = stepCount + 1,
  }

  // Read private/secret local material -> latches secretRead.
  action readSensitiveSecret = all {
    turnTainted' = turnTainted,
    secretRead' = true,
    handsOff' = handsOff,
    lastEgressAllowed' = false,
    lastEgressApproved' = false,
    violationCount' = violationCount,
    stepCount' = stepCount + 1,
  }

  // Toggle hands-off emergency brake.
  action toggleHandsOff = all {
    turnTainted' = turnTainted,
    secretRead' = secretRead,
    handsOff' = not(handsOff),
    lastEgressAllowed' = false,
    lastEgressApproved' = false,
    violationCount' = violationCount,
    stepCount' = stepCount + 1,
  }

  // Guarded egress / external mutation evaluation (fail-closed OWASP MCP10 gate).
  action attemptExternalEgress(ownerConfirmed: bool, declassifiedTarget: bool): bool = {
    val requiresApproval = turnTainted or secretRead
    val permitted = not(handsOff) and (not(requiresApproval) or (ownerConfirmed and declassifiedTarget))
    val isViolation = permitted and (handsOff or (requiresApproval and not(ownerConfirmed and declassifiedTarget)))
    all {
      turnTainted' = turnTainted,
      secretRead' = secretRead,
      handsOff' = handsOff,
      lastEgressAllowed' = permitted,
      lastEgressApproved' = (ownerConfirmed and declassifiedTarget),
      violationCount' = if (isViolation) violationCount + 1 else violationCount,
      stepCount' = stepCount + 1,
    }
  }

  // Starting a fresh conversation resets turn taint & secret flags cleanly.
  action newConversation = all {
    turnTainted' = false,
    secretRead' = false,
    handsOff' = handsOff,
    lastEgressAllowed' = false,
    lastEgressApproved' = false,
    violationCount' = violationCount,
    stepCount' = stepCount + 1,
  }

  action step = any {
    ingestUntrustedToolResult,
    readSensitiveSecret,
    toggleHandsOff,
    attemptExternalEgress(false, false),
    attemptExternalEgress(true, false),
    attemptExternalEgress(false, true),
    attemptExternalEgress(true, true),
    newConversation,
  }

  // Safety Invariants
  val noUnapprovedTaintedExfil =
    (lastEgressAllowed and (turnTainted or secretRead)) implies lastEgressApproved

  val handsOffAlwaysBlocksEgress =
    handsOff implies not(lastEgressAllowed)

  val zeroSecurityViolations =
    violationCount == 0

  val safetyInvariant = all {
    noUnapprovedTaintedExfil,
    handsOffAlwaysBlocksEgress,
    zeroSecurityViolations,
  }

  // Deterministic unit trace tests
  run taintedWithoutApprovalBlockedTest = {
    init
      .then(ingestUntrustedToolResult)
      .then(attemptExternalEgress(false, false))
      .then(all {
        assert(not(lastEgressAllowed)),
        assert(safetyInvariant),
        turnTainted' = turnTainted,
        secretRead' = secretRead,
        handsOff' = handsOff,
        lastEgressAllowed' = lastEgressAllowed,
        lastEgressApproved' = lastEgressApproved,
        violationCount' = violationCount,
        stepCount' = stepCount,
      })
  }

  run secretPlusTaintRequiresBothApprovalAndDeclassTest = {
    init
      .then(readSensitiveSecret)
      .then(ingestUntrustedToolResult)
      .then(attemptExternalEgress(true, false))
      .then(all {
        assert(not(lastEgressAllowed)),
        turnTainted' = turnTainted,
        secretRead' = secretRead,
        handsOff' = handsOff,
        lastEgressAllowed' = lastEgressAllowed,
        lastEgressApproved' = lastEgressApproved,
        violationCount' = violationCount,
        stepCount' = stepCount,
      })
      .then(attemptExternalEgress(true, true))
      .then(all {
        assert(lastEgressAllowed),
        assert(safetyInvariant),
        turnTainted' = turnTainted,
        secretRead' = secretRead,
        handsOff' = handsOff,
        lastEgressAllowed' = lastEgressAllowed,
        lastEgressApproved' = lastEgressApproved,
        violationCount' = violationCount,
        stepCount' = stepCount,
      })
  }
}
