//! FFI / IPC Framing, Hex Decoding, Bounded Nonce Ring & Kani Proof Harnesses
//! (`hands/astra-vharness-kernel/src/ffi_bounds.rs`).
//!
//! Guarantees overflow-free, panic-free, OOB-free handling of untrusted IPC frames,
//! nonce replay tracking, path normalization, and hex digest decoding across the
//! stdin/stdout JSON-RPC boundary.
//!
//! Contains formal `#[cfg(kani)]` `#[kani::proof]` harnesses verifying zero panics,
//! zero integer overflows, and zero out-of-bounds memory accesses across bounded inputs.

use crate::kernel_core::{
    constant_time_eq_32, is_immutable_lean_spec_path_bytes, is_safe_hex64_bytes,
};

/// Hard ceiling on a single NDJSON IPC request line (256 KiB).
pub const MAX_IPC_FRAME_BYTES: usize = 256 * 1024;
/// Maximum JSON nesting depth accepted by the protocol parser.
pub const MAX_JSON_DEPTH: usize = 16;
/// Maximum path length checked for immutable-spec guard.
pub const MAX_PATH_BYTES: usize = 4096;
/// Fixed-capacity FIFO nonce ring buffer protecting against ticket replay without unbounded RAM.
pub const NONCE_RING_CAPACITY: usize = 2048;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameBoundsError {
    EmptyFrame,
    FrameTooLarge,
    InvalidUtf8,
    ControlByteInField,
}

/// Validates IPC frame byte length and rejects oversized or empty frames without allocation.
pub fn validate_ipc_frame_bounds(frame: &[u8]) -> Result<&str, FrameBoundsError> {
    if frame.is_empty() {
        return Err(FrameBoundsError::EmptyFrame);
    }
    if frame.len() > MAX_IPC_FRAME_BYTES {
        return Err(FrameBoundsError::FrameTooLarge);
    }
    let trimmed = match std::str::from_utf8(frame) {
        Ok(s) => s.trim(),
        Err(_) => return Err(FrameBoundsError::InvalidUtf8),
    };
    if trimmed.is_empty() {
        return Err(FrameBoundsError::EmptyFrame);
    }
    Ok(trimmed)
}

#[inline]
fn decode_hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Decodes a strict 64-byte ASCII hex string into a 32-byte digest. Panic-free and bounds-checked.
pub fn decode_hex_32(bytes: &[u8]) -> Option<[u8; 32]> {
    if !is_safe_hex64_bytes(bytes) {
        return None;
    }
    let mut out = [0u8; 32];
    let mut i = 0usize;
    while i < 32 {
        let hi = decode_hex_nibble(bytes[i * 2])?;
        let lo = decode_hex_nibble(bytes[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
        i += 1;
    }
    Some(out)
}

/// Encodes a 32-byte digest into lowercase 64-char ASCII hex.
pub fn encode_hex_32(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in bytes.iter() {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Decodes a bounded 32-to-64 char hex nonce into a fixed 32-byte canonical representation
/// (zero-padded on the right for 16-byte nonces, exact for 32-byte nonces).
pub fn decode_nonce_32(raw: &str) -> Option<[u8; 32]> {
    let bytes = raw.as_bytes();
    if bytes.len() != 32 && bytes.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    let byte_len = bytes.len() / 2;
    let mut i = 0usize;
    while i < byte_len {
        let hi = decode_hex_nibble(bytes[i * 2])?;
        let lo = decode_hex_nibble(bytes[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
        i += 1;
    }
    Some(out)
}

/// Normalizes relative path segments (resolving `.` and `..` lexically and collapsing
/// repeated separators) and checks whether the target touches `formal/lean/`.
pub fn path_targets_immutable_lean_spec(raw_path: &str) -> bool {
    if raw_path.is_empty() || raw_path.len() > MAX_PATH_BYTES {
        // Oversized paths are treated as unsafe/suspicious if they contain the substring,
        // otherwise bounded-scanned up to MAX_PATH_BYTES.
        let slice = &raw_path.as_bytes()[..raw_path.len().min(MAX_PATH_BYTES)];
        return is_immutable_lean_spec_path_bytes(slice);
    }
    if is_immutable_lean_spec_path_bytes(raw_path.as_bytes()) {
        return true;
    }
    // Lexically collapse `.` and `..` segments so `formal/sub/../lean/TapActionGuard.lean`
    // is caught deterministically before the file system is ever touched.
    let mut segments: Vec<Vec<u8>> = Vec::new();
    for raw_seg in raw_path.split(|c| c == '/' || c == '\\') {
        if raw_seg.is_empty() || raw_seg == "." {
            continue;
        }
        if raw_seg == ".." {
            segments.pop();
            continue;
        }
        let lowered: Vec<u8> = raw_seg
            .as_bytes()
            .iter()
            .map(|&b| if b >= b'A' && b <= b'Z' { b + 32 } else { b })
            .collect();
        segments.push(lowered);
    }
    let mut normalized = Vec::with_capacity(raw_path.len());
    for (idx, seg) in segments.iter().enumerate() {
        if idx > 0 {
            normalized.push(b'/');
        }
        normalized.extend_from_slice(seg);
    }
    is_immutable_lean_spec_path_bytes(&normalized)
}

/// Bounded single-use nonce replay table using fixed-capacity circular buffer.
/// Never grows unboundedly in long-running daemon sessions and never panics on full wrap.
pub struct BoundedNonceRing {
    slots: Vec<[u8; 32]>,
    cap: usize,
    cursor: usize,
    total_consumed: u64,
}

impl BoundedNonceRing {
    pub fn with_capacity(capacity: usize) -> Self {
        let cap = if capacity == 0 { 1 } else { capacity.min(NONCE_RING_CAPACITY) };
        Self {
            slots: Vec::with_capacity(cap),
            cap,
            cursor: 0,
            total_consumed: 0,
        }
    }

    pub fn contains(&self, nonce: &[u8; 32]) -> bool {
        for slot in &self.slots {
            if constant_time_eq_32(slot, nonce) {
                return true;
            }
        }
        false
    }

    /// Marks `nonce` as spent if fresh. Returns `false` if already seen (replay).
    pub fn check_and_insert(&mut self, nonce: [u8; 32]) -> bool {
        if self.contains(&nonce) {
            return false;
        }
        if self.slots.len() < self.cap {
            self.slots.push(nonce);
        } else {
            let idx = self.cursor % self.cap;
            self.slots[idx] = nonce;
            self.cursor = (idx + 1) % self.cap;
        }
        self.total_consumed = self.total_consumed.saturating_add(1);
        true
    }

    pub fn total_consumed(&self) -> u64 {
        self.total_consumed
    }

    pub fn active_len(&self) -> usize {
        self.slots.len()
    }
}

#[cfg(kani)]
mod kani_proofs {
    use super::*;
    use crate::kernel_core::{
        begin_turn, cancel_turn, check_tool_callback_causal_order, initial_kernel_state,
        verify_tap_action_ticket, CTraceFlags, TapTicketCheckInput, CODE_ERR_IMMUTABLE_SPEC_EDIT,
        CODE_ERR_NONCE_REPLAYED, CODE_ERR_TURN_CANCELLED, CODE_OK,
    };

    #[kani::proof]
    #[kani::unwind(18)]
    fn kani_proof_ipc_frame_bounds_no_panic() {
        let len: usize = kani::any();
        kani::assume(len <= 16);
        let mut buf = [b'a'; 16];
        for i in 0..16 {
            buf[i] = kani::any();
        }
        let _ = validate_ipc_frame_bounds(&buf[..len]);
    }

    #[kani::proof]
    #[kani::unwind(66)]
    fn kani_proof_decode_hex32_bounds_no_panic() {
        let mut raw = [0u8; 64];
        for i in 0..64 {
            raw[i] = kani::any();
        }
        if let Some(decoded) = decode_hex_32(&raw) {
            assert!(constant_time_eq_32(&decoded, &decoded));
        }
    }

    #[kani::proof]
    #[kani::unwind(10)]
    fn kani_proof_nonce_ring_replay_and_bounds() {
        let mut ring = BoundedNonceRing::with_capacity(4);
        let n1: [u8; 32] = kani::any();
        let n2: [u8; 32] = kani::any();
        assert!(ring.check_and_insert(n1));
        assert!(!ring.check_and_insert(n1));
        if !constant_time_eq_32(&n1, &n2) {
            assert!(ring.check_and_insert(n2));
        }
        assert!(ring.active_len() <= 4);
    }

    #[kani::proof]
    fn kani_proof_causal_epoch_monotonic_and_cancel_barrier() {
        let s0 = initial_kernel_state();
        let (s1, c1) = begin_turn(s0);
        assert_eq!(c1, CODE_OK);
        assert!(s1.epoch > s0.epoch);
        let s2 = cancel_turn(s1);
        let seq: u64 = kani::any();
        let (_, cb_code) = check_tool_callback_causal_order(s2, s1.epoch, s1.active_turn_id, seq);
        assert_eq!(cb_code, CODE_ERR_TURN_CANCELLED);
    }

    #[kani::proof]
    fn kani_proof_tap_ticket_all_reject_paths() {
        let s0 = initial_kernel_state();
        let (s1, _) = begin_turn(s0);
        let inp = TapTicketCheckInput {
            epoch: s1.epoch,
            turn_id: s1.active_turn_id,
            tier: kani::any(),
            owner_approved: kani::any(),
            ctrace: CTraceFlags {
                consent_granted: kani::any(),
                purpose_allowed: kani::any(),
                erasure_active: kani::any(),
                tainted: kani::any(),
            },
            spec_hash_matches: kani::any(),
            signature_valid: kani::any(),
            nonce_fresh: kani::any(),
            issued_at_ms: kani::any(),
            expires_at_ms: kani::any(),
            now_ms: kani::any(),
            targets_immutable_spec: kani::any(),
        };
        let (_, code) = verify_tap_action_ticket(s1, inp);
        if inp.targets_immutable_spec {
            assert_eq!(code, CODE_ERR_IMMUTABLE_SPEC_EDIT);
        }
        if !inp.nonce_fresh && !inp.targets_immutable_spec {
            assert_ne!(code, CODE_OK);
        }
        if inp.tier >= 3 && (!inp.owner_approved || inp.ctrace.erasure_active || !inp.ctrace.consent_granted) {
            assert_ne!(code, CODE_OK);
        }
        let s_cancelled = cancel_turn(s1);
        let (_, c_after) = verify_tap_action_ticket(s_cancelled, inp);
        assert_ne!(c_after, CODE_OK);
        let _ = CODE_ERR_NONCE_REPLAYED;
    }

    #[kani::proof]
    #[kani::unwind(24)]
    fn kani_proof_immutable_spec_path_normalizer_bounds() {
        let mut raw = [b'a'; 20];
        for i in 0..20 {
            raw[i] = kani::any();
        }
        if let Ok(s) = std::str::from_utf8(&raw) {
            let _ = path_targets_immutable_lean_spec(s);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_bounds_rejects_empty_and_oversized() {
        assert_eq!(validate_ipc_frame_bounds(b""), Err(FrameBoundsError::EmptyFrame));
        assert_eq!(validate_ipc_frame_bounds(b"   \n"), Err(FrameBoundsError::EmptyFrame));
        let huge = vec![b'x'; MAX_IPC_FRAME_BYTES + 1];
        assert_eq!(validate_ipc_frame_bounds(&huge), Err(FrameBoundsError::FrameTooLarge));
        assert_eq!(validate_ipc_frame_bounds(&[0xff, 0xfe]), Err(FrameBoundsError::InvalidUtf8));
        assert_eq!(validate_ipc_frame_bounds(b"{\"op\":\"health\"}\n"), Ok("{\"op\":\"health\"}"));
    }

    #[test]
    fn hex_roundtrip_and_invalid_reject() {
        let bytes = [0xab; 32];
        let hex = encode_hex_32(&bytes);
        assert_eq!(hex.len(), 64);
        assert_eq!(decode_hex_32(hex.as_bytes()), Some(bytes));
        assert_eq!(decode_hex_32(b"short"), None);
        let mut bad = hex.into_bytes();
        bad[10] = b'z';
        assert_eq!(decode_hex_32(&bad), None);
    }

    #[test]
    fn nonce_ring_rejects_replays_and_wraps_safely() {
        let mut ring = BoundedNonceRing::with_capacity(4);
        for i in 0u8..12 {
            let mut n = [0u8; 32];
            n[0] = i;
            assert!(ring.check_and_insert(n));
            assert!(!ring.check_and_insert(n));
        }
        assert_eq!(ring.active_len(), 4);
        assert_eq!(ring.total_consumed(), 12);
    }

    #[test]
    fn immutable_lean_spec_path_blocks_traversal_and_case_variants() {
        assert!(path_targets_immutable_lean_spec("formal/lean/TapActionGuard.lean"));
        assert!(path_targets_immutable_lean_spec("FORMAL\\LEAN\\TapActionGuard.lean"));
        assert!(path_targets_immutable_lean_spec("/repo/formal/sub/../lean/TapActionGuard.lean"));
        assert!(path_targets_immutable_lean_spec("./formal/lean"));
        assert!(!path_targets_immutable_lean_spec("formal/quint/update_floor_store.qnt"));
        assert!(!path_targets_immutable_lean_spec("src/core/tapProofTickets.ts"));
        assert!(!path_targets_immutable_lean_spec("informal/lean/notes.md"));
    }
}
