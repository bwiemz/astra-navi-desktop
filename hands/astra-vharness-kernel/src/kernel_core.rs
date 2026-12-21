//! Pure-Rust Verus-Verified Causal Session & TAP Capability Microkernel Core
//! (`hands/astra-vharness-kernel/src/kernel_core.rs`).
//!
//! Formally verified with pinned `verus` CLI (SMT/Z3 proofs scoped strictly to this pure-Rust
//! deterministic state machine and byte predicates; thin stdio NDJSON I/O glue in `main.rs`
//! and `protocol.rs` is outside the Verus proof boundary and verified via Kani bounds harnesses
//! in `ffi_bounds.rs` plus live chaos integration tests).
//!
//! Zero proof escapes (`0` `admit`, `0` `assume`, `0` `external_body`, `0` `unsafe`).
//!
//! Proved invariants:
//! 1. Strictly monotonic epoch & turn causal ordering (`begin_turn`, `finish_turn`).
//! 2. Interrupt/cancel barrier (`cancel_turn`, `check_tool_callback_causal_order`,
//!    `verify_tap_action_ticket`): 0 post-cancellation tool callbacks or action tickets accepted.
//! 3. Monotonic per-turn callback sequencing: 0 duplicate or out-of-order callbacks accepted.
//! 4. Immutable Lean 4 SOP spec enforcement (`IMMUTABLE_TAP_SPEC_SHA256` & `is_immutable_lean_spec_path_bytes`):
//!    0 mutations targeting `formal/lean/` ever pass.
//! 5. Single-use nonce freshness, bounded TTL (`<= 300_000 ms`), cryptographic signature validity,
//!    and C-Trace consent/purpose/erasure invariants for all Tier-3 irreversible actions.

/// Pinned SHA-256 of human-audited `formal/lean/TapActionGuard.lean`.
pub const IMMUTABLE_TAP_SPEC_SHA256: &str =
    "44e36055a0a6b31294c22ea96025fcde260713ee64cda27ab722fa7feb62964f";

#[cfg(verus_keep_ghost)]
use vstd::prelude::*;

#[cfg(verus_keep_ghost)]
verus! {
    pub const MAX_TICKET_TTL_MS: u64 = 300_000;

    pub const CODE_OK: u8 = 0;
    pub const CODE_ERR_EPOCH_OVERFLOW: u8 = 1;
    pub const CODE_ERR_TURN_NOT_ACTIVE: u8 = 2;
    pub const CODE_ERR_TURN_CANCELLED: u8 = 3;
    pub const CODE_ERR_STALE_EPOCH: u8 = 4;
    pub const CODE_ERR_STALE_TURN_ID: u8 = 5;
    pub const CODE_ERR_REORDERED_OR_DUPLICATE_CALLBACK: u8 = 6;
    pub const CODE_ERR_VAULT_LOCKED: u8 = 7;
    pub const CODE_ERR_IMMUTABLE_SPEC_EDIT: u8 = 8;
    pub const CODE_ERR_SPEC_HASH_MISMATCH: u8 = 9;
    pub const CODE_ERR_SIGNATURE_INVALID: u8 = 10;
    pub const CODE_ERR_NONCE_REPLAYED: u8 = 11;
    pub const CODE_ERR_TICKET_EXPIRED: u8 = 12;
    pub const CODE_ERR_TICKET_TTL_EXCEEDED: u8 = 13;
    pub const CODE_ERR_CTRACE_CONSENT_DENIED: u8 = 14;
    pub const CODE_ERR_CTRACE_PURPOSE_DISALLOWED: u8 = 15;
    pub const CODE_ERR_CTRACE_ERASURE_ACTIVE: u8 = 16;
    pub const CODE_ERR_TIER3_APPROVAL_REQUIRED: u8 = 17;

    #[derive(Copy, Clone, PartialEq, Eq)]
    pub struct CausalKernelState {
        pub epoch: u64,
        pub active_turn_id: u64,
        pub cancelled_epoch: u64,
        pub last_callback_seq: u64,
        pub turn_active: bool,
        pub turn_cancelled: bool,
        pub vault_locked: bool,
        pub cancel_rejections: u64,
        pub stale_callback_rejections: u64,
        pub ticket_verifications_ok: u64,
        pub ticket_rejections: u64,
    }

    #[derive(Copy, Clone, PartialEq, Eq)]
    pub struct CTraceFlags {
        pub consent_granted: bool,
        pub purpose_allowed: bool,
        pub erasure_active: bool,
        pub tainted: bool,
    }

    #[derive(Copy, Clone, PartialEq, Eq)]
    pub struct TapTicketCheckInput {
        pub epoch: u64,
        pub turn_id: u64,
        pub tier: u8,
        pub owner_approved: bool,
        pub ctrace: CTraceFlags,
        pub spec_hash_matches: bool,
        pub signature_valid: bool,
        pub nonce_fresh: bool,
        pub issued_at_ms: u64,
        pub expires_at_ms: u64,
        pub now_ms: u64,
        pub targets_immutable_spec: bool,
    }
    pub open spec fn kernel_invariant(s: CausalKernelState) -> bool {
        s.cancelled_epoch <= s.epoch
        && (s.turn_cancelled ==> !s.turn_active)
        && (s.turn_active ==> s.epoch > s.cancelled_epoch)
    }

    pub open spec fn ctrace_permits_spec(c: CTraceFlags) -> bool {
        c.consent_granted && c.purpose_allowed && !c.erasure_active
    }

    pub open spec fn causal_barrier_spec(s: CausalKernelState, req_epoch: u64, req_turn_id: u64) -> bool {
        !s.vault_locked
        && s.turn_active
        && !s.turn_cancelled
        && req_epoch == s.epoch
        && req_epoch > s.cancelled_epoch
        && req_turn_id == s.active_turn_id
    }

    pub open spec fn ticket_window_valid_spec(issued_at_ms: u64, expires_at_ms: u64, now_ms: u64) -> bool {
        issued_at_ms <= expires_at_ms
        && expires_at_ms - issued_at_ms <= MAX_TICKET_TTL_MS
        && issued_at_ms <= now_ms
        && now_ms <= expires_at_ms
    }

    pub open spec fn tap_ticket_allowed_spec(s: CausalKernelState, inp: TapTicketCheckInput) -> bool {
        !inp.targets_immutable_spec
        && causal_barrier_spec(s, inp.epoch, inp.turn_id)
        && inp.spec_hash_matches
        && inp.signature_valid
        && inp.nonce_fresh
        && ticket_window_valid_spec(inp.issued_at_ms, inp.expires_at_ms, inp.now_ms)
        && (inp.tier < 3 || (inp.owner_approved && ctrace_permits_spec(inp.ctrace)))
    }

    pub open spec fn is_ascii_hex_byte_spec(b: u8) -> bool {
        (b >= b'0' && b <= b'9')
            || (b >= b'a' && b <= b'f')
            || (b >= b'A' && b <= b'F')
    }

    pub open spec fn ascii_lower_spec(b: u8) -> u8 {
        if b >= b'A' && b <= b'Z' {
            (b + 32) as u8
        } else {
            b
        }
    }

    pub open spec fn is_sep_spec(b: u8) -> bool {
        b == b'/' || b == b'\\'
    }

    pub open spec fn matches_formal_lean_at_spec(bytes: Seq<u8>, start: int) -> bool {
        0 <= start
        && start + 11 <= bytes.len()
        && (start == 0 || is_sep_spec(bytes[start - 1]))
        && ascii_lower_spec(bytes[start]) == b'f'
        && ascii_lower_spec(bytes[start + 1]) == b'o'
        && ascii_lower_spec(bytes[start + 2]) == b'r'
        && ascii_lower_spec(bytes[start + 3]) == b'm'
        && ascii_lower_spec(bytes[start + 4]) == b'a'
        && ascii_lower_spec(bytes[start + 5]) == b'l'
        && is_sep_spec(bytes[start + 6])
        && ascii_lower_spec(bytes[start + 7]) == b'l'
        && ascii_lower_spec(bytes[start + 8]) == b'e'
        && ascii_lower_spec(bytes[start + 9]) == b'a'
        && ascii_lower_spec(bytes[start + 10]) == b'n'
        && (start + 11 == bytes.len() || is_sep_spec(bytes[start + 11]))
    }

    pub fn initial_kernel_state() -> (s: CausalKernelState)
        ensures
            kernel_invariant(s),
            s.epoch == 0,
            s.active_turn_id == 0,
            s.cancelled_epoch == 0,
            s.last_callback_seq == 0,
            !s.turn_active,
            !s.turn_cancelled,
            !s.vault_locked,
    {
        CausalKernelState {
            epoch: 0,
            active_turn_id: 0,
            cancelled_epoch: 0,
            last_callback_seq: 0,
            turn_active: false,
            turn_cancelled: false,
            vault_locked: false,
            cancel_rejections: 0,
            stale_callback_rejections: 0,
            ticket_verifications_ok: 0,
            ticket_rejections: 0,
        }
    }

    pub fn set_vault_locked(state: CausalKernelState, locked: bool) -> (next: CausalKernelState)
        requires
            kernel_invariant(state),
        ensures
            kernel_invariant(next),
            next.vault_locked == locked,
            next.epoch == state.epoch,
            next.cancelled_epoch >= state.cancelled_epoch,
            locked ==> (!next.turn_active && next.cancelled_epoch >= state.epoch),
    {
        if locked {
            let new_cancelled = if state.epoch > state.cancelled_epoch {
                state.epoch
            } else {
                state.cancelled_epoch
            };
            CausalKernelState {
                vault_locked: true,
                turn_active: false,
                turn_cancelled: true,
                cancelled_epoch: new_cancelled,
                ..state
            }
        } else {
            CausalKernelState {
                vault_locked: false,
                ..state
            }
        }
    }

    pub fn begin_turn(state: CausalKernelState) -> (res: (CausalKernelState, u8))
        requires
            kernel_invariant(state),
        ensures
            kernel_invariant(res.0),
            state.vault_locked ==> (res.1 == CODE_ERR_VAULT_LOCKED && res.0 == state),
            (!state.vault_locked && (state.epoch == u64::MAX || state.active_turn_id == u64::MAX))
                ==> (res.1 == CODE_ERR_EPOCH_OVERFLOW && res.0 == state),
            (!state.vault_locked && state.epoch < u64::MAX && state.active_turn_id < u64::MAX)
                ==> (
                    res.1 == CODE_OK
                    && res.0.epoch == state.epoch + 1
                    && res.0.epoch > state.epoch
                    && res.0.epoch > res.0.cancelled_epoch
                    && res.0.active_turn_id == state.active_turn_id + 1
                    && res.0.turn_active
                    && !res.0.turn_cancelled
                    && res.0.last_callback_seq == 0
                ),
    {
        if state.vault_locked {
            return (state, CODE_ERR_VAULT_LOCKED);
        }
        if state.epoch == u64::MAX || state.active_turn_id == u64::MAX {
            return (state, CODE_ERR_EPOCH_OVERFLOW);
        }
        let next = CausalKernelState {
            epoch: state.epoch + 1,
            active_turn_id: state.active_turn_id + 1,
            last_callback_seq: 0,
            turn_active: true,
            turn_cancelled: false,
            ..state
        };
        (next, CODE_OK)
    }

    pub fn cancel_turn(state: CausalKernelState) -> (next: CausalKernelState)
        requires
            kernel_invariant(state),
        ensures
            kernel_invariant(next),
            next.turn_cancelled,
            !next.turn_active,
            next.epoch == state.epoch,
            next.cancelled_epoch >= state.cancelled_epoch,
            next.cancelled_epoch >= state.epoch,
    {
        let new_cancelled = if state.epoch > state.cancelled_epoch {
            state.epoch
        } else {
            state.cancelled_epoch
        };
        CausalKernelState {
            cancelled_epoch: new_cancelled,
            turn_active: false,
            turn_cancelled: true,
            ..state
        }
    }

    pub fn finish_turn(state: CausalKernelState, req_epoch: u64, req_turn_id: u64) -> (res: (CausalKernelState, u8))
        requires
            kernel_invariant(state),
        ensures
            kernel_invariant(res.0),
            res.1 == CODE_OK <==> causal_barrier_spec(state, req_epoch, req_turn_id),
            res.1 == CODE_OK ==> !res.0.turn_active,
            res.1 != CODE_OK ==> res.0.turn_active == state.turn_active,
    {
        if state.vault_locked {
            return (state, CODE_ERR_VAULT_LOCKED);
        }
        if state.turn_cancelled || req_epoch <= state.cancelled_epoch {
            return (state, CODE_ERR_TURN_CANCELLED);
        }
        if !state.turn_active {
            return (state, CODE_ERR_TURN_NOT_ACTIVE);
        }
        if req_epoch != state.epoch {
            return (state, CODE_ERR_STALE_EPOCH);
        }
        if req_turn_id != state.active_turn_id {
            return (state, CODE_ERR_STALE_TURN_ID);
        }
        let next = CausalKernelState {
            turn_active: false,
            ..state
        };
        (next, CODE_OK)
    }

    pub fn check_tool_callback_causal_order(
        state: CausalKernelState,
        req_epoch: u64,
        req_turn_id: u64,
        callback_seq: u64,
    ) -> (res: (CausalKernelState, u8))
        requires
            kernel_invariant(state),
        ensures
            kernel_invariant(res.0),
            res.1 == CODE_OK <==> (
                causal_barrier_spec(state, req_epoch, req_turn_id)
                && callback_seq > 0
                && callback_seq > state.last_callback_seq
            ),
            (state.turn_cancelled || req_epoch <= state.cancelled_epoch) ==> res.1 != CODE_OK,
            res.1 == CODE_OK ==> res.0.last_callback_seq == callback_seq,
            res.1 != CODE_OK ==> res.0.last_callback_seq == state.last_callback_seq,
    {
        if state.vault_locked {
            let next = CausalKernelState {
                stale_callback_rejections: if state.stale_callback_rejections < u64::MAX {
                    state.stale_callback_rejections + 1
                } else {
                    u64::MAX
                },
                ..state
            };
            return (next, CODE_ERR_VAULT_LOCKED);
        }
        if state.turn_cancelled || req_epoch <= state.cancelled_epoch {
            let next = CausalKernelState {
                cancel_rejections: if state.cancel_rejections < u64::MAX {
                    state.cancel_rejections + 1
                } else {
                    u64::MAX
                },
                ..state
            };
            return (next, CODE_ERR_TURN_CANCELLED);
        }
        if !state.turn_active {
            let next = CausalKernelState {
                stale_callback_rejections: if state.stale_callback_rejections < u64::MAX {
                    state.stale_callback_rejections + 1
                } else {
                    u64::MAX
                },
                ..state
            };
            return (next, CODE_ERR_TURN_NOT_ACTIVE);
        }
        if req_epoch != state.epoch {
            let next = CausalKernelState {
                stale_callback_rejections: if state.stale_callback_rejections < u64::MAX {
                    state.stale_callback_rejections + 1
                } else {
                    u64::MAX
                },
                ..state
            };
            return (next, CODE_ERR_STALE_EPOCH);
        }
        if req_turn_id != state.active_turn_id {
            let next = CausalKernelState {
                stale_callback_rejections: if state.stale_callback_rejections < u64::MAX {
                    state.stale_callback_rejections + 1
                } else {
                    u64::MAX
                },
                ..state
            };
            return (next, CODE_ERR_STALE_TURN_ID);
        }
        if callback_seq == 0 || callback_seq <= state.last_callback_seq {
            let next = CausalKernelState {
                stale_callback_rejections: if state.stale_callback_rejections < u64::MAX {
                    state.stale_callback_rejections + 1
                } else {
                    u64::MAX
                },
                ..state
            };
            return (next, CODE_ERR_REORDERED_OR_DUPLICATE_CALLBACK);
        }
        let next = CausalKernelState {
            last_callback_seq: callback_seq,
            ..state
        };
        (next, CODE_OK)
    }

    pub fn verify_tap_action_ticket(
        state: CausalKernelState,
        inp: TapTicketCheckInput,
    ) -> (res: (CausalKernelState, u8))
        requires
            kernel_invariant(state),
        ensures
            kernel_invariant(res.0),
            res.1 == CODE_OK <==> tap_ticket_allowed_spec(state, inp),
            inp.targets_immutable_spec ==> res.1 == CODE_ERR_IMMUTABLE_SPEC_EDIT,
            (!inp.targets_immutable_spec && state.vault_locked) ==> res.1 == CODE_ERR_VAULT_LOCKED,
            (state.turn_cancelled || inp.epoch <= state.cancelled_epoch) ==> res.1 != CODE_OK,
            !inp.spec_hash_matches ==> res.1 != CODE_OK,
            !inp.signature_valid ==> res.1 != CODE_OK,
            !inp.nonce_fresh ==> res.1 != CODE_OK,
            (inp.tier >= 3 && !inp.owner_approved) ==> res.1 != CODE_OK,
            (inp.tier >= 3 && inp.ctrace.erasure_active) ==> res.1 != CODE_OK,
            (inp.tier >= 3 && !inp.ctrace.consent_granted) ==> res.1 != CODE_OK,
            (inp.tier >= 3 && !inp.ctrace.purpose_allowed) ==> res.1 != CODE_OK,
    {
        let inc_rej = if state.ticket_rejections < u64::MAX {
            state.ticket_rejections + 1
        } else {
            u64::MAX
        };
        let inc_cancel = if state.cancel_rejections < u64::MAX {
            state.cancel_rejections + 1
        } else {
            u64::MAX
        };

        if inp.targets_immutable_spec {
            return (CausalKernelState { ticket_rejections: inc_rej, ..state }, CODE_ERR_IMMUTABLE_SPEC_EDIT);
        }
        if state.vault_locked {
            return (CausalKernelState { ticket_rejections: inc_rej, ..state }, CODE_ERR_VAULT_LOCKED);
        }
        if state.turn_cancelled || inp.epoch <= state.cancelled_epoch {
            return (
                CausalKernelState {
                    cancel_rejections: inc_cancel,
                    ticket_rejections: inc_rej,
                    ..state
                },
                CODE_ERR_TURN_CANCELLED,
            );
        }
        if !state.turn_active {
            return (CausalKernelState { ticket_rejections: inc_rej, ..state }, CODE_ERR_TURN_NOT_ACTIVE);
        }
        if inp.epoch != state.epoch {
            return (CausalKernelState { ticket_rejections: inc_rej, ..state }, CODE_ERR_STALE_EPOCH);
        }
        if inp.turn_id != state.active_turn_id {
            return (CausalKernelState { ticket_rejections: inc_rej, ..state }, CODE_ERR_STALE_TURN_ID);
        }
        if !inp.spec_hash_matches {
            return (CausalKernelState { ticket_rejections: inc_rej, ..state }, CODE_ERR_SPEC_HASH_MISMATCH);
        }
        if !inp.signature_valid {
            return (CausalKernelState { ticket_rejections: inc_rej, ..state }, CODE_ERR_SIGNATURE_INVALID);
        }
        if !inp.nonce_fresh {
            return (CausalKernelState { ticket_rejections: inc_rej, ..state }, CODE_ERR_NONCE_REPLAYED);
        }
        if inp.expires_at_ms < inp.issued_at_ms {
            return (CausalKernelState { ticket_rejections: inc_rej, ..state }, CODE_ERR_TICKET_EXPIRED);
        }
        if inp.expires_at_ms - inp.issued_at_ms > MAX_TICKET_TTL_MS {
            return (CausalKernelState { ticket_rejections: inc_rej, ..state }, CODE_ERR_TICKET_TTL_EXCEEDED);
        }
        if inp.now_ms < inp.issued_at_ms || inp.now_ms > inp.expires_at_ms {
            return (CausalKernelState { ticket_rejections: inc_rej, ..state }, CODE_ERR_TICKET_EXPIRED);
        }
        if inp.tier >= 3 {
            if !inp.owner_approved {
                return (CausalKernelState { ticket_rejections: inc_rej, ..state }, CODE_ERR_TIER3_APPROVAL_REQUIRED);
            }
            if inp.ctrace.erasure_active {
                return (CausalKernelState { ticket_rejections: inc_rej, ..state }, CODE_ERR_CTRACE_ERASURE_ACTIVE);
            }
            if !inp.ctrace.consent_granted {
                return (CausalKernelState { ticket_rejections: inc_rej, ..state }, CODE_ERR_CTRACE_CONSENT_DENIED);
            }
            if !inp.ctrace.purpose_allowed {
                return (CausalKernelState { ticket_rejections: inc_rej, ..state }, CODE_ERR_CTRACE_PURPOSE_DISALLOWED);
            }
        }
        let inc_ok = if state.ticket_verifications_ok < u64::MAX {
            state.ticket_verifications_ok + 1
        } else {
            u64::MAX
        };
        (CausalKernelState { ticket_verifications_ok: inc_ok, ..state }, CODE_OK)
    }

    pub fn is_safe_hex64_bytes(bytes: &[u8]) -> (ok: bool)
        ensures
            ok <==> (
                bytes.len() == 64
                && forall|i: int| #![auto] 0 <= i < 64 ==> is_ascii_hex_byte_spec(bytes[i])
            ),
    {
        if bytes.len() != 64 {
            return false;
        }
        let mut idx: usize = 0;
        while idx < 64
            invariant
                0 <= idx <= 64,
                bytes.len() == 64,
                forall|j: int| #![auto] 0 <= j < idx ==> is_ascii_hex_byte_spec(bytes[j]),
            decreases 64 - idx,
        {
            let b = bytes[idx];
            let valid = (b >= b'0' && b <= b'9')
                || (b >= b'a' && b <= b'f')
                || (b >= b'A' && b <= b'F');
            if !valid {
                return false;
            }
            idx += 1;
        }
        true
    }

    pub fn constant_time_eq_32(a: &[u8], b: &[u8]) -> (eq: bool)
        ensures
            eq <==> (
                a.len() == 32
                && b.len() == 32
                && forall|i: int| #![auto] 0 <= i < 32 ==> a[i] == b[i]
            ),
    {
        if a.len() != 32 || b.len() != 32 {
            return false;
        }
        let mut diff: u8 = 0;
        let mut idx: usize = 0;
        while idx < 32
            invariant
                0 <= idx <= 32,
                a.len() == 32,
                b.len() == 32,
                (diff == 0) <==> forall|j: int| #![auto] 0 <= j < idx ==> a[j] == b[j],
            decreases 32 - idx,
        {
            let ai = a[idx];
            let bi = b[idx];
            let xor_byte = ai ^ bi;
            assert((xor_byte == 0) <==> (ai == bi)) by (bit_vector)
                requires xor_byte == (ai ^ bi);
            let prev_diff = diff;
            diff = prev_diff | xor_byte;
            assert((diff == 0) <==> (prev_diff == 0 && xor_byte == 0)) by (bit_vector)
                requires diff == (prev_diff | xor_byte);
            idx += 1;
        }
        diff == 0
    }

    pub fn ascii_lower_byte(b: u8) -> (out: u8)
        ensures
            out == ascii_lower_spec(b),
    {
        if b >= b'A' && b <= b'Z' {
            b + 32
        } else {
            b
        }
    }

    pub fn is_immutable_lean_spec_path_bytes(bytes: &[u8]) -> (blocked: bool)
        ensures
            blocked <==> exists|s: int| matches_formal_lean_at_spec(bytes@, s),
    {
        if bytes.len() < 11 {
            return false;
        }
        let limit = bytes.len() - 11;
        let mut i: usize = 0;
        while i <= limit
            invariant
                bytes.len() >= 11,
                limit == bytes.len() - 11,
                0 <= i <= limit + 1,
                forall|s: int| 0 <= s < i ==> !matches_formal_lean_at_spec(bytes@, s),
            decreases (limit + 1) - i,
        {
            let prev_ok = i == 0 || bytes[i - 1] == b'/' || bytes[i - 1] == b'\\';
            let next_ok = i + 11 == bytes.len() || bytes[i + 11] == b'/' || bytes[i + 11] == b'\\';
            let seg_ok = prev_ok
                && next_ok
                && ascii_lower_byte(bytes[i]) == b'f'
                && ascii_lower_byte(bytes[i + 1]) == b'o'
                && ascii_lower_byte(bytes[i + 2]) == b'r'
                && ascii_lower_byte(bytes[i + 3]) == b'm'
                && ascii_lower_byte(bytes[i + 4]) == b'a'
                && ascii_lower_byte(bytes[i + 5]) == b'l'
                && (bytes[i + 6] == b'/' || bytes[i + 6] == b'\\')
                && ascii_lower_byte(bytes[i + 7]) == b'l'
                && ascii_lower_byte(bytes[i + 8]) == b'e'
                && ascii_lower_byte(bytes[i + 9]) == b'a'
                && ascii_lower_byte(bytes[i + 10]) == b'n';
            if seg_ok {
                assert(matches_formal_lean_at_spec(bytes@, i as int));
                return true;
            }
            i += 1;
        }
        false
    }
}

#[cfg(not(verus_keep_ghost))]
pub const MAX_TICKET_TTL_MS: u64 = 300_000;

#[cfg(not(verus_keep_ghost))]
pub const CODE_OK: u8 = 0;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_EPOCH_OVERFLOW: u8 = 1;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_TURN_NOT_ACTIVE: u8 = 2;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_TURN_CANCELLED: u8 = 3;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_STALE_EPOCH: u8 = 4;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_STALE_TURN_ID: u8 = 5;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_REORDERED_OR_DUPLICATE_CALLBACK: u8 = 6;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_VAULT_LOCKED: u8 = 7;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_IMMUTABLE_SPEC_EDIT: u8 = 8;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_SPEC_HASH_MISMATCH: u8 = 9;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_SIGNATURE_INVALID: u8 = 10;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_NONCE_REPLAYED: u8 = 11;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_TICKET_EXPIRED: u8 = 12;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_TICKET_TTL_EXCEEDED: u8 = 13;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_CTRACE_CONSENT_DENIED: u8 = 14;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_CTRACE_PURPOSE_DISALLOWED: u8 = 15;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_CTRACE_ERASURE_ACTIVE: u8 = 16;
#[cfg(not(verus_keep_ghost))]
pub const CODE_ERR_TIER3_APPROVAL_REQUIRED: u8 = 17;

#[cfg(not(verus_keep_ghost))]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CausalKernelState {
    pub epoch: u64,
    pub active_turn_id: u64,
    pub cancelled_epoch: u64,
    pub last_callback_seq: u64,
    pub turn_active: bool,
    pub turn_cancelled: bool,
    pub vault_locked: bool,
    pub cancel_rejections: u64,
    pub stale_callback_rejections: u64,
    pub ticket_verifications_ok: u64,
    pub ticket_rejections: u64,
}

#[cfg(not(verus_keep_ghost))]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CTraceFlags {
    pub consent_granted: bool,
    pub purpose_allowed: bool,
    pub erasure_active: bool,
    pub tainted: bool,
}

#[cfg(not(verus_keep_ghost))]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct TapTicketCheckInput {
    pub epoch: u64,
    pub turn_id: u64,
    pub tier: u8,
    pub owner_approved: bool,
    pub ctrace: CTraceFlags,
    pub spec_hash_matches: bool,
    pub signature_valid: bool,
    pub nonce_fresh: bool,
    pub issued_at_ms: u64,
    pub expires_at_ms: u64,
    pub now_ms: u64,
    pub targets_immutable_spec: bool,
}

#[cfg(not(verus_keep_ghost))]
pub fn reject_code_name(code: u8) -> &'static str {
    match code {
        CODE_OK => "OK",
        CODE_ERR_EPOCH_OVERFLOW => "ERR_EPOCH_OVERFLOW",
        CODE_ERR_TURN_NOT_ACTIVE => "ERR_TURN_NOT_ACTIVE",
        CODE_ERR_TURN_CANCELLED => "ERR_TURN_CANCELLED",
        CODE_ERR_STALE_EPOCH => "ERR_STALE_EPOCH",
        CODE_ERR_STALE_TURN_ID => "ERR_STALE_TURN_ID",
        CODE_ERR_REORDERED_OR_DUPLICATE_CALLBACK => "ERR_REORDERED_OR_DUPLICATE_CALLBACK",
        CODE_ERR_VAULT_LOCKED => "ERR_VAULT_LOCKED",
        CODE_ERR_IMMUTABLE_SPEC_EDIT => "ERR_IMMUTABLE_SPEC_EDIT",
        CODE_ERR_SPEC_HASH_MISMATCH => "ERR_SPEC_HASH_MISMATCH",
        CODE_ERR_SIGNATURE_INVALID => "ERR_SIGNATURE_INVALID",
        CODE_ERR_NONCE_REPLAYED => "ERR_NONCE_REPLAYED",
        CODE_ERR_TICKET_EXPIRED => "ERR_TICKET_EXPIRED",
        CODE_ERR_TICKET_TTL_EXCEEDED => "ERR_TICKET_TTL_EXCEEDED",
        CODE_ERR_CTRACE_CONSENT_DENIED => "ERR_CTRACE_CONSENT_DENIED",
        CODE_ERR_CTRACE_PURPOSE_DISALLOWED => "ERR_CTRACE_PURPOSE_DISALLOWED",
        CODE_ERR_CTRACE_ERASURE_ACTIVE => "ERR_CTRACE_ERASURE_ACTIVE",
        CODE_ERR_TIER3_APPROVAL_REQUIRED => "ERR_TIER3_APPROVAL_REQUIRED",
        _ => "ERR_UNKNOWN",
    }
}

#[cfg(not(verus_keep_ghost))]
pub fn initial_kernel_state() -> CausalKernelState {
    CausalKernelState {
        epoch: 0,
        active_turn_id: 0,
        cancelled_epoch: 0,
        last_callback_seq: 0,
        turn_active: false,
        turn_cancelled: false,
        vault_locked: false,
        cancel_rejections: 0,
        stale_callback_rejections: 0,
        ticket_verifications_ok: 0,
        ticket_rejections: 0,
    }
}

#[cfg(not(verus_keep_ghost))]
pub fn set_vault_locked(state: CausalKernelState, locked: bool) -> CausalKernelState {
    if locked {
        let new_cancelled = if state.epoch > state.cancelled_epoch {
            state.epoch
        } else {
            state.cancelled_epoch
        };
        CausalKernelState {
            vault_locked: true,
            turn_active: false,
            turn_cancelled: true,
            cancelled_epoch: new_cancelled,
            ..state
        }
    } else {
        CausalKernelState {
            vault_locked: false,
            ..state
        }
    }
}

#[cfg(not(verus_keep_ghost))]
pub fn begin_turn(state: CausalKernelState) -> (CausalKernelState, u8) {
    if state.vault_locked {
        return (state, CODE_ERR_VAULT_LOCKED);
    }
    if state.epoch == u64::MAX || state.active_turn_id == u64::MAX {
        return (state, CODE_ERR_EPOCH_OVERFLOW);
    }
    let next = CausalKernelState {
        epoch: state.epoch + 1,
        active_turn_id: state.active_turn_id + 1,
        last_callback_seq: 0,
        turn_active: true,
        turn_cancelled: false,
        ..state
    };
    (next, CODE_OK)
}

#[cfg(not(verus_keep_ghost))]
pub fn cancel_turn(state: CausalKernelState) -> CausalKernelState {
    let new_cancelled = if state.epoch > state.cancelled_epoch {
        state.epoch
    } else {
        state.cancelled_epoch
    };
    CausalKernelState {
        cancelled_epoch: new_cancelled,
        turn_active: false,
        turn_cancelled: true,
        ..state
    }
}

#[cfg(not(verus_keep_ghost))]
pub fn finish_turn(
    state: CausalKernelState,
    req_epoch: u64,
    req_turn_id: u64,
) -> (CausalKernelState, u8) {
    if state.vault_locked {
        return (state, CODE_ERR_VAULT_LOCKED);
    }
    if state.turn_cancelled || req_epoch <= state.cancelled_epoch {
        return (state, CODE_ERR_TURN_CANCELLED);
    }
    if !state.turn_active {
        return (state, CODE_ERR_TURN_NOT_ACTIVE);
    }
    if req_epoch != state.epoch {
        return (state, CODE_ERR_STALE_EPOCH);
    }
    if req_turn_id != state.active_turn_id {
        return (state, CODE_ERR_STALE_TURN_ID);
    }
    (
        CausalKernelState {
            turn_active: false,
            ..state
        },
        CODE_OK,
    )
}

#[cfg(not(verus_keep_ghost))]
pub fn check_tool_callback_causal_order(
    state: CausalKernelState,
    req_epoch: u64,
    req_turn_id: u64,
    callback_seq: u64,
) -> (CausalKernelState, u8) {
    if state.vault_locked {
        return (
            CausalKernelState {
                stale_callback_rejections: state.stale_callback_rejections.saturating_add(1),
                ..state
            },
            CODE_ERR_VAULT_LOCKED,
        );
    }
    if state.turn_cancelled || req_epoch <= state.cancelled_epoch {
        return (
            CausalKernelState {
                cancel_rejections: state.cancel_rejections.saturating_add(1),
                ..state
            },
            CODE_ERR_TURN_CANCELLED,
        );
    }
    if !state.turn_active {
        return (
            CausalKernelState {
                stale_callback_rejections: state.stale_callback_rejections.saturating_add(1),
                ..state
            },
            CODE_ERR_TURN_NOT_ACTIVE,
        );
    }
    if req_epoch != state.epoch {
        return (
            CausalKernelState {
                stale_callback_rejections: state.stale_callback_rejections.saturating_add(1),
                ..state
            },
            CODE_ERR_STALE_EPOCH,
        );
    }
    if req_turn_id != state.active_turn_id {
        return (
            CausalKernelState {
                stale_callback_rejections: state.stale_callback_rejections.saturating_add(1),
                ..state
            },
            CODE_ERR_STALE_TURN_ID,
        );
    }
    if callback_seq == 0 || callback_seq <= state.last_callback_seq {
        return (
            CausalKernelState {
                stale_callback_rejections: state.stale_callback_rejections.saturating_add(1),
                ..state
            },
            CODE_ERR_REORDERED_OR_DUPLICATE_CALLBACK,
        );
    }
    (
        CausalKernelState {
            last_callback_seq: callback_seq,
            ..state
        },
        CODE_OK,
    )
}

#[cfg(not(verus_keep_ghost))]
pub fn verify_tap_action_ticket(
    state: CausalKernelState,
    inp: TapTicketCheckInput,
) -> (CausalKernelState, u8) {
    let inc_rej = state.ticket_rejections.saturating_add(1);
    let inc_cancel = state.cancel_rejections.saturating_add(1);

    if inp.targets_immutable_spec {
        return (
            CausalKernelState {
                ticket_rejections: inc_rej,
                ..state
            },
            CODE_ERR_IMMUTABLE_SPEC_EDIT,
        );
    }
    if state.vault_locked {
        return (
            CausalKernelState {
                ticket_rejections: inc_rej,
                ..state
            },
            CODE_ERR_VAULT_LOCKED,
        );
    }
    if state.turn_cancelled || inp.epoch <= state.cancelled_epoch {
        return (
            CausalKernelState {
                cancel_rejections: inc_cancel,
                ticket_rejections: inc_rej,
                ..state
            },
            CODE_ERR_TURN_CANCELLED,
        );
    }
    if !state.turn_active {
        return (
            CausalKernelState {
                ticket_rejections: inc_rej,
                ..state
            },
            CODE_ERR_TURN_NOT_ACTIVE,
        );
    }
    if inp.epoch != state.epoch {
        return (
            CausalKernelState {
                ticket_rejections: inc_rej,
                ..state
            },
            CODE_ERR_STALE_EPOCH,
        );
    }
    if inp.turn_id != state.active_turn_id {
        return (
            CausalKernelState {
                ticket_rejections: inc_rej,
                ..state
            },
            CODE_ERR_STALE_TURN_ID,
        );
    }
    if !inp.spec_hash_matches {
        return (
            CausalKernelState {
                ticket_rejections: inc_rej,
                ..state
            },
            CODE_ERR_SPEC_HASH_MISMATCH,
        );
    }
    if !inp.signature_valid {
        return (
            CausalKernelState {
                ticket_rejections: inc_rej,
                ..state
            },
            CODE_ERR_SIGNATURE_INVALID,
        );
    }
    if !inp.nonce_fresh {
        return (
            CausalKernelState {
                ticket_rejections: inc_rej,
                ..state
            },
            CODE_ERR_NONCE_REPLAYED,
        );
    }
    if inp.expires_at_ms < inp.issued_at_ms {
        return (
            CausalKernelState {
                ticket_rejections: inc_rej,
                ..state
            },
            CODE_ERR_TICKET_EXPIRED,
        );
    }
    if inp.expires_at_ms - inp.issued_at_ms > MAX_TICKET_TTL_MS {
        return (
            CausalKernelState {
                ticket_rejections: inc_rej,
                ..state
            },
            CODE_ERR_TICKET_TTL_EXCEEDED,
        );
    }
    if inp.now_ms < inp.issued_at_ms || inp.now_ms > inp.expires_at_ms {
        return (
            CausalKernelState {
                ticket_rejections: inc_rej,
                ..state
            },
            CODE_ERR_TICKET_EXPIRED,
        );
    }
    if inp.tier >= 3 {
        if !inp.owner_approved {
            return (
                CausalKernelState {
                    ticket_rejections: inc_rej,
                    ..state
                },
                CODE_ERR_TIER3_APPROVAL_REQUIRED,
            );
        }
        if inp.ctrace.erasure_active {
            return (
                CausalKernelState {
                    ticket_rejections: inc_rej,
                    ..state
                },
                CODE_ERR_CTRACE_ERASURE_ACTIVE,
            );
        }
        if !inp.ctrace.consent_granted {
            return (
                CausalKernelState {
                    ticket_rejections: inc_rej,
                    ..state
                },
                CODE_ERR_CTRACE_CONSENT_DENIED,
            );
        }
        if !inp.ctrace.purpose_allowed {
            return (
                CausalKernelState {
                    ticket_rejections: inc_rej,
                    ..state
                },
                CODE_ERR_CTRACE_PURPOSE_DISALLOWED,
            );
        }
    }
    (
        CausalKernelState {
            ticket_verifications_ok: state.ticket_verifications_ok.saturating_add(1),
            ..state
        },
        CODE_OK,
    )
}

#[cfg(not(verus_keep_ghost))]
pub fn is_safe_hex64_bytes(bytes: &[u8]) -> bool {
    if bytes.len() != 64 {
        return false;
    }
    let mut idx: usize = 0;
    while idx < 64 {
        let b = bytes[idx];
        let valid = (b >= b'0' && b <= b'9')
            || (b >= b'a' && b <= b'f')
            || (b >= b'A' && b <= b'F');
        if !valid {
            return false;
        }
        idx += 1;
    }
    true
}

#[cfg(not(verus_keep_ghost))]
pub fn constant_time_eq_32(a: &[u8], b: &[u8]) -> bool {
    if a.len() != 32 || b.len() != 32 {
        return false;
    }
    let mut diff: u8 = 0;
    let mut idx: usize = 0;
    while idx < 32 {
        diff |= a[idx] ^ b[idx];
        idx += 1;
    }
    diff == 0
}

#[cfg(not(verus_keep_ghost))]
pub fn ascii_lower_byte(b: u8) -> u8 {
    if b >= b'A' && b <= b'Z' {
        b + 32
    } else {
        b
    }
}

#[cfg(not(verus_keep_ghost))]
pub fn is_immutable_lean_spec_path_bytes(bytes: &[u8]) -> bool {
    if bytes.len() < 11 {
        return false;
    }
    let limit = bytes.len() - 11;
    let mut i: usize = 0;
    while i <= limit {
        let prev_ok = i == 0 || bytes[i - 1] == b'/' || bytes[i - 1] == b'\\';
        let next_ok = i + 11 == bytes.len() || bytes[i + 11] == b'/' || bytes[i + 11] == b'\\';
        let seg_ok = prev_ok
            && next_ok
            && ascii_lower_byte(bytes[i]) == b'f'
            && ascii_lower_byte(bytes[i + 1]) == b'o'
            && ascii_lower_byte(bytes[i + 2]) == b'r'
            && ascii_lower_byte(bytes[i + 3]) == b'm'
            && ascii_lower_byte(bytes[i + 4]) == b'a'
            && ascii_lower_byte(bytes[i + 5]) == b'l'
            && (bytes[i + 6] == b'/' || bytes[i + 6] == b'\\')
            && ascii_lower_byte(bytes[i + 7]) == b'l'
            && ascii_lower_byte(bytes[i + 8]) == b'e'
            && ascii_lower_byte(bytes[i + 9]) == b'a'
            && ascii_lower_byte(bytes[i + 10]) == b'n';
        if seg_ok {
            return true;
        }
        i += 1;
    }
    false
}
