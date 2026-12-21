/-!
  Astra Navi Desktop — Roadmap v9 Phase v9.0 Track 1
  Immutable Human-Audited Lean 4 TAP (Proof-Carrying Action Tickets) & C-Trace Policy Spec
  (`formal/lean/TapActionGuard.lean`)

  IMMUTABLE-SPEC RULE (arXiv:2509.22908 / DGM Node-114 Hardening):
  This specification is strictly human-authored and SHA-256 pinned (`IMMUTABLE_TAP_SPEC_SHA256`)
  inside BOTH `hands/astra-vharness-kernel/src/kernel_core.rs` and `src/core/tapProofTickets.ts`.
  LLM tools (`write_file`, `run_command`, plugins, MCP, sub-workers) are HARD-BLOCKED from
  mutating any file under `formal/lean/`.

  Primary Research Anchors:
  - vHarness (arXiv:2612.20556): Verus-verified causal agent control microkernel
  - TAP (arXiv:2612.19882): Lean 4 formal SOP contracts compiled to proof-carrying action tickets
  - C-Trace (arXiv:2606.19242): runtime consent, purpose-limitation, and erasure invariants
-/

namespace AstraNavi.TapActionGuard

/-- Maximum valid proof-carrying action ticket lifetime in milliseconds (5 minutes). -/
def maxTicketTtlMs : Nat := 300000

/-- Action risk tier aligned with Astra Navi permission & irreversibility classification. -/
inductive ActionTier where
  | tier0ReadOnly
  | tier1WorkspaceReversible
  | tier2SupervisedLocal
  | tier3Irreversible
  deriving DecidableEq, Repr

/-- C-Trace consent status for an action touching user data or external side effects. -/
inductive ConsentState where
  | granted
  | denied
  | revoked
  | missing
  deriving DecidableEq, Repr

/-- C-Trace purpose binding scope. Only owner-directed or approved durable missions allow Tier-3. -/
inductive PurposeScope where
  | ownerDirectTask
  | durableMissionApproved
  | systemMaintenance
  | externalUntrusted
  deriving DecidableEq, Repr

/-- C-Trace cryptographic erasure status. Any active erasure or tombstone halts Tier-3 actions. -/
inductive ErasureState where
  | none
  | scheduledErasure
  | erasedTombstone
  deriving DecidableEq, Repr

/-- C-Trace privacy, consent, purpose, and erasure context carried by every TAP ticket. -/
structure CTraceContext where
  consent : ConsentState
  purpose : PurposeScope
  erasure : ErasureState
  tainted : Bool
  deriving DecidableEq, Repr

/-- Minimal causal control-plane state mirrored 1:1 in `astra-vharness-kernel`. -/
structure CausalSessionState where
  epoch : Nat
  activeTurnId : Nat
  cancelledEpoch : Nat
  lastCallbackSeq : Nat
  turnActive : Bool
  turnCancelled : Bool
  vaultLocked : Bool
  deriving DecidableEq, Repr

/-- Deterministic proof-carrying TAP ticket validation input. -/
structure TapTicketInput where
  epoch : Nat
  turnId : Nat
  tier : ActionTier
  ownerApproved : Bool
  ctrace : CTraceContext
  specHashMatches : Bool
  signatureValid : Bool
  nonceFresh : Bool
  issuedAtMs : Nat
  expiresAtMs : Nat
  nowMs : Nat
  targetsImmutableSpec : Bool
  deriving DecidableEq, Repr

/-- C-Trace policy predicate: explicit consent, allowed owner/mission purpose, and zero erasure. -/
def cTracePermits (c : CTraceContext) : Bool :=
  (c.consent == ConsentState.granted) &&
  (c.purpose == PurposeScope.ownerDirectTask || c.purpose == PurposeScope.durableMissionApproved) &&
  (c.erasure == ErasureState.none)

/-- Strictly monotonic causal session & interrupt barrier predicate. -/
def causalBarrierPermits (s : CausalSessionState) (reqEpoch reqTurnId : Nat) : Bool :=
  !s.vaultLocked &&
  s.turnActive &&
  !s.turnCancelled &&
  (reqEpoch == s.epoch) &&
  (reqEpoch > s.cancelledEpoch) &&
  (reqTurnId == s.activeTurnId)

/-- Tool callback causal ordering guard (eliminates stale, post-cancel, duplicate, or reordered callbacks). -/
def toolCallbackPermits (s : CausalSessionState) (reqEpoch reqTurnId callbackSeq : Nat) : Bool :=
  causalBarrierPermits s reqEpoch reqTurnId &&
  (callbackSeq > 0) &&
  (callbackSeq > s.lastCallbackSeq)

/-- Ticket lifetime and bounded TTL guard (`issued <= now <= expires` and `expires - issued <= 300s`). -/
def ticketTimeWindowValid (issuedAtMs expiresAtMs nowMs : Nat) : Bool :=
  (issuedAtMs <= expiresAtMs) &&
  (expiresAtMs - issuedAtMs <= maxTicketTtlMs) &&
  (issuedAtMs <= nowMs) &&
  (nowMs <= expiresAtMs)

/--
  Master TAP Proof-Carrying Action Ticket Guard.
  Matches `verify_tap_action_ticket` in `hands/astra-vharness-kernel/src/kernel_core.rs` 1:1.
-/
def tapTicketPermits (s : CausalSessionState) (r : TapTicketInput) : Bool :=
  if r.targetsImmutableSpec then
    false
  else if !causalBarrierPermits s r.epoch r.turnId then
    false
  else if !r.specHashMatches || !r.signatureValid || !r.nonceFresh then
    false
  else if !ticketTimeWindowValid r.issuedAtMs r.expiresAtMs r.nowMs then
    false
  else
    match r.tier with
    | ActionTier.tier3Irreversible =>
        r.ownerApproved && cTracePermits r.ctrace
    | _ =>
        true

/-- Theorem 1 (Immutable-Spec Rule): No ticket may ever authorize mutating `formal/lean/`. -/
theorem immutable_spec_never_editable (s : CausalSessionState) (r : TapTicketInput)
    (h : r.targetsImmutableSpec = true) :
    tapTicketPermits s r = false := by
  simp [tapTicketPermits, h]

/-- Theorem 2 (Vault-Lock Fail-Closed): A locked vault blocks every TAP ticket. -/
theorem vault_lock_blocks_all_tickets (s : CausalSessionState) (r : TapTicketInput)
    (h : s.vaultLocked = true) :
    tapTicketPermits s r = false := by
  unfold tapTicketPermits causalBarrierPermits
  cases r.targetsImmutableSpec <;> simp [h]

/-- Theorem 3 (Post-Cancellation Zero Side Effects): Cancelled turns reject all TAP tickets. -/
theorem cancelled_turn_blocks_all_tickets (s : CausalSessionState) (r : TapTicketInput)
    (h : s.turnCancelled = true) :
    tapTicketPermits s r = false := by
  unfold tapTicketPermits causalBarrierPermits
  cases r.targetsImmutableSpec <;> simp [h]

/-- Theorem 4 (Stale-Epoch Rejection): Epochs at or below `cancelledEpoch` are unconditionally rejected. -/
theorem stale_cancelled_epoch_rejected (s : CausalSessionState) (r : TapTicketInput)
    (h : r.epoch <= s.cancelledEpoch) :
    tapTicketPermits s r = false := by
  have hgt : decide (r.epoch > s.cancelledEpoch) = false := by
    simp [Nat.not_lt.mpr h]
  unfold tapTicketPermits causalBarrierPermits
  cases r.targetsImmutableSpec <;> simp [hgt]

/-- Theorem 5 (Replay Protection): Replayed nonces (`nonceFresh = false`) are always rejected. -/
theorem replayed_nonce_rejected (s : CausalSessionState) (r : TapTicketInput)
    (h : r.nonceFresh = false) :
    tapTicketPermits s r = false := by
  unfold tapTicketPermits
  cases r.targetsImmutableSpec <;> cases causalBarrierPermits s r.epoch r.turnId <;> simp [h]

/-- Theorem 6 (Spec Hash Binding): Any spec-hash mismatch is always rejected. -/
theorem spec_hash_mismatch_rejected (s : CausalSessionState) (r : TapTicketInput)
    (h : r.specHashMatches = false) :
    tapTicketPermits s r = false := by
  unfold tapTicketPermits
  cases r.targetsImmutableSpec <;> cases causalBarrierPermits s r.epoch r.turnId <;> simp [h]

/-- Theorem 7 (Tier-3 Approval Gate): Irreversible Tier-3 actions require explicit owner approval. -/
theorem tier3_requires_owner_approval (s : CausalSessionState) (r : TapTicketInput)
    (htier : r.tier = ActionTier.tier3Irreversible)
    (hno : r.ownerApproved = false) :
    tapTicketPermits s r = false := by
  unfold tapTicketPermits
  cases r.targetsImmutableSpec <;>
    cases causalBarrierPermits s r.epoch r.turnId <;>
    cases r.specHashMatches <;>
    cases r.signatureValid <;>
    cases r.nonceFresh <;>
    cases ticketTimeWindowValid r.issuedAtMs r.expiresAtMs r.nowMs <;>
    simp [htier, hno]

/-- Theorem 8 (C-Trace Erasure Invariant): Active erasure or tombstone blocks all Tier-3 actions. -/
theorem tier3_blocked_by_erasure (s : CausalSessionState) (r : TapTicketInput)
    (htier : r.tier = ActionTier.tier3Irreversible)
    (herase : r.ctrace.erasure ≠ ErasureState.none) :
    tapTicketPermits s r = false := by
  have hct : cTracePermits r.ctrace = false := by
    unfold cTracePermits
    cases h : r.ctrace.erasure with
    | none => exact absurd h herase
    | scheduledErasure => simp
    | erasedTombstone => simp
  unfold tapTicketPermits
  cases r.targetsImmutableSpec <;>
    cases causalBarrierPermits s r.epoch r.turnId <;>
    cases r.specHashMatches <;>
    cases r.signatureValid <;>
    cases r.nonceFresh <;>
    cases ticketTimeWindowValid r.issuedAtMs r.expiresAtMs r.nowMs <;>
    simp [htier, hct]

/-- Theorem 9 (Causal Callback Barrier): Cancelled turns reject late/reordered tool callbacks. -/
theorem cancelled_turn_blocks_tool_callbacks (s : CausalSessionState)
    (reqEpoch reqTurnId callbackSeq : Nat)
    (h : s.turnCancelled = true) :
    toolCallbackPermits s reqEpoch reqTurnId callbackSeq = false := by
  simp [toolCallbackPermits, causalBarrierPermits, h]

/-- Theorem 10 (Monotonic Callback Ordering): Duplicate or reordered callback sequences are rejected. -/
theorem duplicate_or_reordered_callback_rejected (s : CausalSessionState)
    (reqEpoch reqTurnId callbackSeq : Nat)
    (h : callbackSeq <= s.lastCallbackSeq) :
    toolCallbackPermits s reqEpoch reqTurnId callbackSeq = false := by
  have hgt : decide (callbackSeq > s.lastCallbackSeq) = false := by
    simp [Nat.not_lt.mpr h]
  simp [toolCallbackPermits, hgt]

end AstraNavi.TapActionGuard
