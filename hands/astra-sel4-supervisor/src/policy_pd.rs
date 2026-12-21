//! Pure-Rust `no_std`, Zero-Heap, Zero-`unsafe` Deterministic Capability & Safety Policy
//! Protection Domain Core (`hands/astra-sel4-supervisor/src/policy_pd.rs`).
//!
//! Designed to compile identically for:
//! 1. Dedicated ARM64 / RISC-V `seL4` Microkit Protection Domains (`microkit/pd_entry.rs`)
//!    with `--no-default-features` (`no_std`, zero heap, zero `unsafe`).
//! 2. The compiled host-bridge supervisor binary (`astra-sel4-supervisor`) used by
//!    Astra's live daemon and Tier-3 / edge action safety gate.
//!
//! Security & Safety Invariants:
//! - Streaming fixed-stack FIPS 180-4 SHA-256 & RFC 2104 HMAC-SHA256 (zero heap).
//! - Constant-time 32-byte MAC verification (`constant_time_eq_32`).
//! - Strict fail-closed Policy Halt latch (`halted = true`) on forged HMAC signatures,
//!   replayed sequence numbers or nonces, stale host frames (`> max_frame_age_ms`),
//!   future timestamp skew, missed heartbeats (`> heartbeat_timeout_ms`), or out-of-envelope
//!   capability / force escalations.
//! - Once halted, EVERY subsequent frame fails closed (`ERR_POLICY_HALT_LATCHED`) until
//!   an explicit Owner-confirmed HMAC-authenticated `clear_halt` command arrives.

pub const PROTOCOL_VERSION: &str = "ASTRA-SEL4-PD-V1";
pub const CLEAR_PROTOCOL_VERSION: &str = "ASTRA-SEL4-CLEAR-V1";

pub const DEFAULT_MAX_FRAME_AGE_MS: u64 = 500;
pub const MIN_FRAME_AGE_MS: u64 = 10;
pub const MAX_FRAME_AGE_MS: u64 = 60_000;

pub const DEFAULT_HEARTBEAT_TIMEOUT_MS: u64 = 2_000;
pub const MIN_HEARTBEAT_TIMEOUT_MS: u64 = 50;
pub const MAX_HEARTBEAT_TIMEOUT_MS: u64 = 120_000;

pub const MAX_FUTURE_SKEW_MS: u64 = 1_000;
pub const NONCE_RING_CAPACITY: usize = 64;

/// Default domestic pet-safe actuator force ceiling: 10.0 N = 10,000 mN.
pub const DEFAULT_MAX_FORCE_MILLI_N: u32 = 10_000;

/// Capability envelope bitmask constants.
pub const CAP_OBSERVE: u32 = 1 << 0;
pub const CAP_HEARTBEAT: u32 = 1 << 1;
pub const CAP_TIER2_SOFT: u32 = 1 << 2;
pub const CAP_TIER3_IRREVERSIBLE: u32 = 1 << 3;
pub const CAP_EDGE_ACTUATOR: u32 = 1 << 4;
pub const CAP_CLUSTER_DISPATCH: u32 = 1 << 5;
pub const CAP_DEFAULT_ENVELOPE: u32 =
    CAP_OBSERVE | CAP_HEARTBEAT | CAP_TIER2_SOFT | CAP_TIER3_IRREVERSIBLE;
pub const CAP_ALL_KNOWN_MASK: u32 = CAP_OBSERVE
    | CAP_HEARTBEAT
    | CAP_TIER2_SOFT
    | CAP_TIER3_IRREVERSIBLE
    | CAP_EDGE_ACTUATOR
    | CAP_CLUSTER_DISPATCH;

/// Deterministic policy decision / halt codes.
pub const CODE_OK: u16 = 0;
pub const CODE_ERR_VAULT_LOCKED: u16 = 1;
pub const CODE_ERR_KEY_NOT_ARMED: u16 = 2;
pub const CODE_ERR_POLICY_HALT_LATCHED: u16 = 3;
pub const CODE_ERR_FORGED_SIGNATURE_HALT: u16 = 4;
pub const CODE_ERR_REPLAY_DETECTED_HALT: u16 = 5;
pub const CODE_ERR_STALE_FRAME_HALT: u16 = 6;
pub const CODE_ERR_FUTURE_TIMESTAMP_HALT: u16 = 7;
pub const CODE_ERR_HEARTBEAT_TIMEOUT_HALT: u16 = 8;
pub const CODE_ERR_CAPABILITY_ESCALATION_HALT: u16 = 9;
pub const CODE_ERR_FORCE_LIMIT_HALT: u16 = 10;
pub const CODE_ERR_MANUAL_HALT: u16 = 11;
pub const CODE_ERR_CLEAR_UNAUTHORIZED: u16 = 12;
pub const CODE_ERR_INVALID_FRAME: u16 = 13;

pub fn code_name(code: u16) -> &'static str {
    match code {
        CODE_OK => "OK",
        CODE_ERR_VAULT_LOCKED => "ERR_VAULT_LOCKED",
        CODE_ERR_KEY_NOT_ARMED => "ERR_KEY_NOT_ARMED",
        CODE_ERR_POLICY_HALT_LATCHED => "ERR_POLICY_HALT_LATCHED",
        CODE_ERR_FORGED_SIGNATURE_HALT => "ERR_FORGED_SIGNATURE_HALT",
        CODE_ERR_REPLAY_DETECTED_HALT => "ERR_REPLAY_DETECTED_HALT",
        CODE_ERR_STALE_FRAME_HALT => "ERR_STALE_FRAME_HALT",
        CODE_ERR_FUTURE_TIMESTAMP_HALT => "ERR_FUTURE_TIMESTAMP_HALT",
        CODE_ERR_HEARTBEAT_TIMEOUT_HALT => "ERR_HEARTBEAT_TIMEOUT_HALT",
        CODE_ERR_CAPABILITY_ESCALATION_HALT => "ERR_CAPABILITY_ESCALATION_HALT",
        CODE_ERR_FORCE_LIMIT_HALT => "ERR_FORCE_LIMIT_HALT",
        CODE_ERR_MANUAL_HALT => "ERR_MANUAL_HALT",
        CODE_ERR_CLEAR_UNAUTHORIZED => "ERR_CLEAR_UNAUTHORIZED",
        CODE_ERR_INVALID_FRAME => "ERR_INVALID_FRAME",
        _ => "ERR_UNKNOWN",
    }
}

pub fn code_reason(code: u16) -> &'static str {
    match code {
        CODE_OK => "Host frame authenticated and verified within seL4 edge capability envelope.",
        CODE_ERR_VAULT_LOCKED => "Encrypted vault is locked; edge supervisor refuses actions fail-closed.",
        CODE_ERR_KEY_NOT_ARMED => "Edge supervisor HMAC signing key is not armed.",
        CODE_ERR_POLICY_HALT_LATCHED => {
            "seL4 edge Policy Halt is latched; explicit Owner clear_halt required to resume."
        }
        CODE_ERR_FORGED_SIGNATURE_HALT => {
            "POLICY HALT LATCHED: forged or invalid HMAC-SHA256 host frame signature."
        }
        CODE_ERR_REPLAY_DETECTED_HALT => {
            "POLICY HALT LATCHED: non-monotonic sequence number or replayed 128-bit frame nonce."
        }
        CODE_ERR_STALE_FRAME_HALT => {
            "POLICY HALT LATCHED: stale host frame exceeded max_frame_age_ms watchdog threshold."
        }
        CODE_ERR_FUTURE_TIMESTAMP_HALT => {
            "POLICY HALT LATCHED: host frame timestamp exceeded maximum allowed clock skew."
        }
        CODE_ERR_HEARTBEAT_TIMEOUT_HALT => {
            "POLICY HALT LATCHED: host heartbeat watchdog expired (> heartbeat_timeout_ms)."
        }
        CODE_ERR_CAPABILITY_ESCALATION_HALT => {
            "POLICY HALT LATCHED: requested capability bits exceed active seL4 protection-domain envelope."
        }
        CODE_ERR_FORCE_LIMIT_HALT => {
            "POLICY HALT LATCHED: requested actuator force exceeds configured pet-safe mN ceiling."
        }
        CODE_ERR_MANUAL_HALT => "POLICY HALT LATCHED: Owner manual emergency halt engaged.",
        CODE_ERR_CLEAR_UNAUTHORIZED => {
            "Refused clear_halt: requires owner_confirmed=true and valid HMAC clear token."
        }
        CODE_ERR_INVALID_FRAME => "Refused malformed host frame fields.",
        _ => "Unknown policy supervisor rejection.",
    }
}

// ─── Zero-Heap Streaming FIPS 180-4 SHA-256 & RFC 2104 HMAC-SHA256 ────────────

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// Fixed-stack streaming SHA-256 hasher (zero heap allocations, `no_std`).
#[derive(Clone, Copy)]
pub struct Sha256 {
    state: [u32; 8],
    block: [u8; 64],
    block_len: usize,
    total_len: u64,
}

impl Sha256 {
    pub const fn new() -> Self {
        Self {
            state: [
                0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
            ],
            block: [0u8; 64],
            block_len: 0,
            total_len: 0,
        }
    }

    pub fn update(&mut self, data: &[u8]) {
        let mut offset = 0;
        self.total_len = self.total_len.wrapping_add(data.len() as u64);

        if self.block_len > 0 {
            let take = (64 - self.block_len).min(data.len());
            self.block[self.block_len..self.block_len + take].copy_from_slice(&data[..take]);
            self.block_len += take;
            offset += take;
            if self.block_len == 64 {
                let blk = self.block;
                self.compress(&blk);
                self.block_len = 0;
            }
        }

        while offset + 64 <= data.len() {
            let mut blk = [0u8; 64];
            blk.copy_from_slice(&data[offset..offset + 64]);
            self.compress(&blk);
            offset += 64;
        }

        let rem = data.len() - offset;
        if rem > 0 {
            self.block[..rem].copy_from_slice(&data[offset..]);
            self.block_len = rem;
        }
    }

    pub fn update_u64_decimal(&mut self, value: u64) {
        let mut digits = [0u8; 20];
        let mut n = value;
        let mut pos = digits.len();
        if n == 0 {
            self.update(b"0");
            return;
        }
        while n > 0 {
            pos -= 1;
            digits[pos] = b'0' + (n % 10) as u8;
            n /= 10;
        }
        self.update(&digits[pos..]);
    }

    pub fn update_hex(&mut self, bytes: &[u8]) {
        const HEX: &[u8; 16] = b"0123456789abcdef";
        let mut pair = [0u8; 2];
        for &b in bytes {
            pair[0] = HEX[(b >> 4) as usize];
            pair[1] = HEX[(b & 0x0f) as usize];
            self.update(&pair);
        }
    }

    pub fn finalize(mut self) -> [u8; 32] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.block[self.block_len] = 0x80;
        self.block_len += 1;

        if self.block_len > 56 {
            let mut i = self.block_len;
            while i < 64 {
                self.block[i] = 0;
                i += 1;
            }
            let blk = self.block;
            self.compress(&blk);
            self.block_len = 0;
        }

        let mut i = self.block_len;
        while i < 56 {
            self.block[i] = 0;
            i += 1;
        }
        self.block[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let blk = self.block;
        self.compress(&blk);

        let mut out = [0u8; 32];
        let mut idx = 0;
        while idx < 8 {
            out[idx * 4..idx * 4 + 4].copy_from_slice(&self.state[idx].to_be_bytes());
            idx += 1;
        }
        out
    }

    fn compress(&mut self, chunk: &[u8; 64]) {
        let mut w = [0u32; 64];
        let mut i = 0;
        while i < 16 {
            let o = i * 4;
            w[i] = u32::from_be_bytes([chunk[o], chunk[o + 1], chunk[o + 2], chunk[o + 3]]);
            i += 1;
        }
        while i < 64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
            i += 1;
        }

        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = self.state;
        let mut r = 0;
        while r < 64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(SHA256_K[r])
                .wrapping_add(w[r]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
            r += 1;
        }

        self.state[0] = self.state[0].wrapping_add(a);
        self.state[1] = self.state[1].wrapping_add(b);
        self.state[2] = self.state[2].wrapping_add(c);
        self.state[3] = self.state[3].wrapping_add(d);
        self.state[4] = self.state[4].wrapping_add(e);
        self.state[5] = self.state[5].wrapping_add(f);
        self.state[6] = self.state[6].wrapping_add(g);
        self.state[7] = self.state[7].wrapping_add(hh);
    }
}

pub fn sha256(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    h.finalize()
}

/// Fixed-stack streaming HMAC-SHA256 (zero heap allocations, `no_std`).
#[derive(Clone, Copy)]
pub struct HmacSha256 {
    inner: Sha256,
    opad: [u8; 64],
}

impl HmacSha256 {
    pub fn new(key: &[u8]) -> Self {
        let mut block_key = [0u8; 64];
        if key.len() > 64 {
            let hashed = sha256(key);
            block_key[..32].copy_from_slice(&hashed);
        } else {
            block_key[..key.len()].copy_from_slice(key);
        }
        let mut ipad = [0x36u8; 64];
        let mut opad = [0x5cu8; 64];
        let mut i = 0;
        while i < 64 {
            ipad[i] ^= block_key[i];
            opad[i] ^= block_key[i];
            i += 1;
        }
        let mut inner = Sha256::new();
        inner.update(&ipad);
        Self { inner, opad }
    }

    pub fn update(&mut self, data: &[u8]) {
        self.inner.update(data);
    }

    pub fn update_u64_decimal(&mut self, value: u64) {
        self.inner.update_u64_decimal(value);
    }

    pub fn update_hex(&mut self, bytes: &[u8]) {
        self.inner.update_hex(bytes);
    }

    pub fn finalize(self) -> [u8; 32] {
        let inner_digest = self.inner.finalize();
        let mut outer = Sha256::new();
        outer.update(&self.opad);
        outer.update(&inner_digest);
        outer.finalize()
    }
}

pub fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    let mut mac = HmacSha256::new(key);
    mac.update(msg);
    mac.finalize()
}

/// Constant-time comparison for 32-byte digests/MACs (no early branch).
pub fn constant_time_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff: u8 = 0;
    let mut i = 0;
    while i < 32 {
        diff |= a[i] ^ b[i];
        i += 1;
    }
    diff == 0
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn decode_hex_16(hex: &[u8]) -> Option<[u8; 16]> {
    if hex.len() != 32 {
        return None;
    }
    let mut out = [0u8; 16];
    let mut i = 0;
    while i < 16 {
        let hi = hex_nibble(hex[i * 2])?;
        let lo = hex_nibble(hex[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
        i += 1;
    }
    Some(out)
}

pub fn decode_hex_32(hex: &[u8]) -> Option<[u8; 32]> {
    if hex.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    let mut i = 0;
    while i < 32 {
        let hi = hex_nibble(hex[i * 2])?;
        let lo = hex_nibble(hex[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
        i += 1;
    }
    Some(out)
}

pub fn encode_hex_16(bytes: &[u8; 16]) -> [u8; 32] {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = [0u8; 32];
    let mut i = 0;
    while i < 16 {
        out[i * 2] = HEX[(bytes[i] >> 4) as usize];
        out[i * 2 + 1] = HEX[(bytes[i] & 0x0f) as usize];
        i += 1;
    }
    out
}

pub fn encode_hex_32(bytes: &[u8; 32]) -> [u8; 64] {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = [0u8; 64];
    let mut i = 0;
    while i < 32 {
        out[i * 2] = HEX[(bytes[i] >> 4) as usize];
        out[i * 2 + 1] = HEX[(bytes[i] & 0x0f) as usize];
        i += 1;
    }
    out
}

// ─── Canonical Frame & Clear-Token MAC Calculation ────────────────────────────

/// Computes the canonical HMAC-SHA256 tag for a host frame:
/// `ASTRA-SEL4-PD-V1|<seq>|<sent_at_ms>|<nonce_32hex>|<requested_caps>|<requested_force_milli_n>|<action_tag>`
/// Must match `computeSel4FrameMacHex()` in `src/core/sel4EdgeSupervisor.ts` byte-for-byte.
pub fn compute_frame_mac(
    key: &[u8; 32],
    seq: u64,
    sent_at_ms: u64,
    nonce: &[u8; 16],
    requested_caps: u32,
    requested_force_milli_n: u32,
    action_tag: &[u8],
) -> [u8; 32] {
    let mut mac = HmacSha256::new(key);
    mac.update(PROTOCOL_VERSION.as_bytes());
    mac.update(b"|");
    mac.update_u64_decimal(seq);
    mac.update(b"|");
    mac.update_u64_decimal(sent_at_ms);
    mac.update(b"|");
    mac.update_hex(nonce);
    mac.update(b"|");
    mac.update_u64_decimal(requested_caps as u64);
    mac.update(b"|");
    mac.update_u64_decimal(requested_force_milli_n as u64);
    mac.update(b"|");
    mac.update(action_tag);
    mac.finalize()
}

/// Computes the canonical Owner clear-halt MAC:
/// `ASTRA-SEL4-CLEAR-V1|<halt_epoch>|<clear_seq>|<sent_at_ms>`
/// Must match `computeSel4ClearHaltMacHex()` in `src/core/sel4EdgeSupervisor.ts` byte-for-byte.
pub fn compute_clear_halt_mac(
    key: &[u8; 32],
    halt_epoch: u64,
    clear_seq: u64,
    sent_at_ms: u64,
) -> [u8; 32] {
    let mut mac = HmacSha256::new(key);
    mac.update(CLEAR_PROTOCOL_VERSION.as_bytes());
    mac.update(b"|");
    mac.update_u64_decimal(halt_epoch);
    mac.update(b"|");
    mac.update_u64_decimal(clear_seq);
    mac.update(b"|");
    mac.update_u64_decimal(sent_at_ms);
    mac.finalize()
}

// ─── Fixed-Size Anti-Replay Nonce Ring (Zero Heap) ────────────────────────────

#[derive(Clone, Copy)]
struct FixedNonceRing {
    slots: [[u8; 16]; NONCE_RING_CAPACITY],
    occupied: [bool; NONCE_RING_CAPACITY],
    cursor: usize,
}

impl FixedNonceRing {
    const fn new() -> Self {
        Self {
            slots: [[0u8; 16]; NONCE_RING_CAPACITY],
            occupied: [false; NONCE_RING_CAPACITY],
            cursor: 0,
        }
    }

    fn contains(&self, nonce: &[u8; 16]) -> bool {
        let mut i = 0;
        while i < NONCE_RING_CAPACITY {
            if self.occupied[i] && self.slots[i] == *nonce {
                return true;
            }
            i += 1;
        }
        false
    }

    fn insert(&mut self, nonce: [u8; 16]) {
        self.slots[self.cursor] = nonce;
        self.occupied[self.cursor] = true;
        self.cursor = (self.cursor + 1) % NONCE_RING_CAPACITY;
    }
}

// ─── Deterministic Policy Protection-Domain State Machine ─────────────────────

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HostFrameInput<'a> {
    pub seq: u64,
    pub sent_at_ms: u64,
    pub nonce: [u8; 16],
    pub requested_caps: u32,
    pub requested_force_milli_n: u32,
    pub action_tag: &'a [u8],
    pub signature: [u8; 32],
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PolicyDecision {
    pub allowed: bool,
    pub halted: bool,
    pub halt_triggered: bool,
    pub code: u16,
}

#[derive(Clone, Copy)]
pub struct PolicyPdState {
    pub armed: bool,
    signing_key: [u8; 32],
    pub vault_locked: bool,
    pub halted: bool,
    pub halt_code: u16,
    pub halt_at_ms: u64,
    pub halt_epoch: u64,
    pub last_seq: u64,
    pub last_heartbeat_ms: u64,
    pub max_frame_age_ms: u64,
    pub heartbeat_timeout_ms: u64,
    pub capability_mask: u32,
    pub max_force_milli_n: u32,
    pub frames_accepted: u64,
    pub frames_rejected: u64,
    pub forged_rejections: u64,
    pub replay_rejections: u64,
    pub stale_rejections: u64,
    pub capability_rejections: u64,
    pub manual_halts: u64,
    pub halt_clears: u64,
    nonce_ring: FixedNonceRing,
}

impl PolicyPdState {
    pub const fn new() -> Self {
        Self {
            armed: false,
            signing_key: [0u8; 32],
            vault_locked: false,
            halted: false,
            halt_code: CODE_OK,
            halt_at_ms: 0,
            halt_epoch: 0,
            last_seq: 0,
            last_heartbeat_ms: 0,
            max_frame_age_ms: DEFAULT_MAX_FRAME_AGE_MS,
            heartbeat_timeout_ms: DEFAULT_HEARTBEAT_TIMEOUT_MS,
            capability_mask: CAP_DEFAULT_ENVELOPE,
            max_force_milli_n: DEFAULT_MAX_FORCE_MILLI_N,
            frames_accepted: 0,
            frames_rejected: 0,
            forged_rejections: 0,
            replay_rejections: 0,
            stale_rejections: 0,
            capability_rejections: 0,
            manual_halts: 0,
            halt_clears: 0,
            nonce_ring: FixedNonceRing::new(),
        }
    }

    pub fn arm_key(&mut self, key: [u8; 32]) {
        self.signing_key = key;
        self.armed = true;
    }

    pub fn configure_envelope(
        &mut self,
        capability_mask: u32,
        max_frame_age_ms: u64,
        heartbeat_timeout_ms: u64,
        max_force_milli_n: u32,
    ) {
        self.capability_mask = capability_mask & CAP_ALL_KNOWN_MASK;
        self.max_frame_age_ms = max_frame_age_ms.clamp(MIN_FRAME_AGE_MS, MAX_FRAME_AGE_MS);
        self.heartbeat_timeout_ms =
            heartbeat_timeout_ms.clamp(MIN_HEARTBEAT_TIMEOUT_MS, MAX_HEARTBEAT_TIMEOUT_MS);
        self.max_force_milli_n = max_force_milli_n.min(DEFAULT_MAX_FORCE_MILLI_N);
    }

    pub fn set_vault_locked(&mut self, locked: bool) {
        self.vault_locked = locked;
    }

    pub fn is_halted(&self) -> bool {
        self.halted
    }

    /// Synchronizes an already-latched persisted halt (e.g. restored from encrypted storage
    /// after daemon restart) so the newly started protection domain fails closed immediately.
    pub fn restore_latched_halt(&mut self, halt_epoch: u64, halt_code: u16, last_seq: u64, now_ms: u64) {
        self.halted = true;
        self.halt_code = if halt_code == CODE_OK {
            CODE_ERR_MANUAL_HALT
        } else {
            halt_code
        };
        self.halt_epoch = if halt_epoch == 0 {
            self.halt_epoch.saturating_add(1)
        } else {
            halt_epoch.max(self.halt_epoch)
        };
        self.last_seq = self.last_seq.max(last_seq);
        self.halt_at_ms = now_ms;
    }

    fn latch_halt(&mut self, code: u16, now_ms: u64) -> PolicyDecision {
        self.halted = true;
        self.halt_code = code;
        self.halt_at_ms = now_ms;
        self.halt_epoch = self.halt_epoch.saturating_add(1);
        self.frames_rejected = self.frames_rejected.saturating_add(1);
        match code {
            CODE_ERR_FORGED_SIGNATURE_HALT => {
                self.forged_rejections = self.forged_rejections.saturating_add(1);
            }
            CODE_ERR_REPLAY_DETECTED_HALT => {
                self.replay_rejections = self.replay_rejections.saturating_add(1);
            }
            CODE_ERR_STALE_FRAME_HALT
            | CODE_ERR_FUTURE_TIMESTAMP_HALT
            | CODE_ERR_HEARTBEAT_TIMEOUT_HALT => {
                self.stale_rejections = self.stale_rejections.saturating_add(1);
            }
            CODE_ERR_CAPABILITY_ESCALATION_HALT | CODE_ERR_FORCE_LIMIT_HALT => {
                self.capability_rejections = self.capability_rejections.saturating_add(1);
            }
            CODE_ERR_MANUAL_HALT => {
                self.manual_halts = self.manual_halts.saturating_add(1);
            }
            _ => {}
        }
        PolicyDecision {
            allowed: false,
            halted: true,
            halt_triggered: true,
            code,
        }
    }

    /// Watchdog check invoked periodically by the Microkit timer notification or host bridge.
    pub fn check_watchdog(&mut self, now_ms: u64) -> PolicyDecision {
        if self.halted {
            return PolicyDecision {
                allowed: false,
                halted: true,
                halt_triggered: false,
                code: CODE_ERR_POLICY_HALT_LATCHED,
            };
        }
        if self.last_heartbeat_ms > 0
            && now_ms.saturating_sub(self.last_heartbeat_ms) > self.heartbeat_timeout_ms
        {
            return self.latch_halt(CODE_ERR_HEARTBEAT_TIMEOUT_HALT, now_ms);
        }
        PolicyDecision {
            allowed: true,
            halted: false,
            halt_triggered: false,
            code: CODE_OK,
        }
    }

    /// Verifies an incoming host frame deterministically. Any forged signature, replayed
    /// sequence/nonce, stale timestamp, heartbeat expiry, or out-of-envelope capability
    /// escalation IMMEDIATELY latches Policy Halt (`halted = true`).
    pub fn verify_host_frame(&mut self, frame: &HostFrameInput<'_>, now_ms: u64) -> PolicyDecision {
        if self.vault_locked {
            self.frames_rejected = self.frames_rejected.saturating_add(1);
            return PolicyDecision {
                allowed: false,
                halted: self.halted,
                halt_triggered: false,
                code: CODE_ERR_VAULT_LOCKED,
            };
        }
        if self.halted {
            self.frames_rejected = self.frames_rejected.saturating_add(1);
            return PolicyDecision {
                allowed: false,
                halted: true,
                halt_triggered: false,
                code: CODE_ERR_POLICY_HALT_LATCHED,
            };
        }
        if !self.armed {
            self.frames_rejected = self.frames_rejected.saturating_add(1);
            return PolicyDecision {
                allowed: false,
                halted: false,
                halt_triggered: false,
                code: CODE_ERR_KEY_NOT_ARMED,
            };
        }

        // 1. Constant-time HMAC-SHA256 check FIRST so an unauthenticated attacker cannot
        //    distinguish replay/freshness or mutate anti-replay state without failing closed.
        let expected_mac = compute_frame_mac(
            &self.signing_key,
            frame.seq,
            frame.sent_at_ms,
            &frame.nonce,
            frame.requested_caps,
            frame.requested_force_milli_n,
            frame.action_tag,
        );
        if !constant_time_eq_32(&expected_mac, &frame.signature) {
            return self.latch_halt(CODE_ERR_FORGED_SIGNATURE_HALT, now_ms);
        }

        // 2. Frame freshness & clock-skew checks.
        if frame.sent_at_ms > now_ms.saturating_add(MAX_FUTURE_SKEW_MS) {
            return self.latch_halt(CODE_ERR_FUTURE_TIMESTAMP_HALT, now_ms);
        }
        if now_ms.saturating_sub(frame.sent_at_ms) > self.max_frame_age_ms {
            return self.latch_halt(CODE_ERR_STALE_FRAME_HALT, now_ms);
        }

        // 3. Watchdog heartbeat check (unless this frame is itself a fresh heartbeat).
        let is_heartbeat = frame.requested_caps == CAP_HEARTBEAT && frame.action_tag == b"heartbeat";
        if !is_heartbeat
            && self.last_heartbeat_ms > 0
            && now_ms.saturating_sub(self.last_heartbeat_ms) > self.heartbeat_timeout_ms
        {
            return self.latch_halt(CODE_ERR_HEARTBEAT_TIMEOUT_HALT, now_ms);
        }

        // 4. Strictly monotonic sequence & 128-bit nonce anti-replay.
        if frame.seq == 0 || frame.seq <= self.last_seq || self.nonce_ring.contains(&frame.nonce) {
            return self.latch_halt(CODE_ERR_REPLAY_DETECTED_HALT, now_ms);
        }

        // 5. Capability envelope & domestic force limit enforcement.
        if (frame.requested_caps & !self.capability_mask) != 0 {
            return self.latch_halt(CODE_ERR_CAPABILITY_ESCALATION_HALT, now_ms);
        }
        if frame.requested_force_milli_n > self.max_force_milli_n {
            return self.latch_halt(CODE_ERR_FORCE_LIMIT_HALT, now_ms);
        }

        // All invariants passed: advance monotonic state and refresh heartbeat.
        self.last_seq = frame.seq;
        self.nonce_ring.insert(frame.nonce);
        self.last_heartbeat_ms = now_ms;
        self.frames_accepted = self.frames_accepted.saturating_add(1);
        PolicyDecision {
            allowed: true,
            halted: false,
            halt_triggered: false,
            code: CODE_OK,
        }
    }

    pub fn trigger_manual_halt(&mut self, now_ms: u64) -> PolicyDecision {
        self.latch_halt(CODE_ERR_MANUAL_HALT, now_ms)
    }

    /// Clears a latched Policy Halt ONLY when Owner explicitly confirms AND supplies a
    /// valid HMAC-SHA256 clear token bound to the current `halt_epoch`.
    pub fn clear_halt(
        &mut self,
        owner_confirmed: bool,
        clear_seq: u64,
        sent_at_ms: u64,
        clear_signature: &[u8; 32],
        now_ms: u64,
    ) -> PolicyDecision {
        if self.vault_locked {
            return PolicyDecision {
                allowed: false,
                halted: self.halted,
                halt_triggered: false,
                code: CODE_ERR_VAULT_LOCKED,
            };
        }
        if !owner_confirmed || !self.armed {
            return PolicyDecision {
                allowed: false,
                halted: self.halted,
                halt_triggered: false,
                code: CODE_ERR_CLEAR_UNAUTHORIZED,
            };
        }
        if sent_at_ms > now_ms.saturating_add(MAX_FUTURE_SKEW_MS)
            || now_ms.saturating_sub(sent_at_ms) > self.max_frame_age_ms.max(5_000)
        {
            return PolicyDecision {
                allowed: false,
                halted: self.halted,
                halt_triggered: false,
                code: CODE_ERR_CLEAR_UNAUTHORIZED,
            };
        }
        if clear_seq <= self.last_seq {
            return PolicyDecision {
                allowed: false,
                halted: self.halted,
                halt_triggered: false,
                code: CODE_ERR_CLEAR_UNAUTHORIZED,
            };
        }
        let expected = compute_clear_halt_mac(&self.signing_key, self.halt_epoch, clear_seq, sent_at_ms);
        if !constant_time_eq_32(&expected, clear_signature) {
            return PolicyDecision {
                allowed: false,
                halted: self.halted,
                halt_triggered: false,
                code: CODE_ERR_CLEAR_UNAUTHORIZED,
            };
        }
        self.halted = false;
        self.halt_code = CODE_OK;
        self.last_seq = clear_seq;
        self.last_heartbeat_ms = now_ms;
        self.halt_clears = self.halt_clears.saturating_add(1);
        PolicyDecision {
            allowed: true,
            halted: false,
            halt_triggered: false,
            code: CODE_OK,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_and_hmac_match_fips_and_rfc4231_vectors() {
        assert_eq!(
            &encode_hex_32(&sha256(b"")),
            b"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            &encode_hex_32(&sha256(b"abc")),
            b"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        let key1 = [0x0bu8; 20];
        assert_eq!(
            &encode_hex_32(&hmac_sha256(&key1, b"Hi There")),
            b"b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
        assert_eq!(
            &encode_hex_32(&hmac_sha256(b"Jefe", b"what do ya want for nothing?")),
            b"5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    fn signed_frame<'a>(
        key: &[u8; 32],
        seq: u64,
        sent_at_ms: u64,
        nonce_byte: u8,
        caps: u32,
        force_mn: u32,
        tag: &'a [u8],
    ) -> HostFrameInput<'a> {
        let mut nonce = [0u8; 16];
        nonce[0] = nonce_byte;
        nonce[15] = (seq & 0xff) as u8;
        let signature = compute_frame_mac(key, seq, sent_at_ms, &nonce, caps, force_mn, tag);
        HostFrameInput {
            seq,
            sent_at_ms,
            nonce,
            requested_caps: caps,
            requested_force_milli_n: force_mn,
            action_tag: tag,
            signature,
        }
    }

    #[test]
    fn latches_halt_on_forged_replayed_stale_and_escalation_and_requires_owner_clear() {
        let mut pd = PolicyPdState::new();
        let key = [0x5au8; 32];
        pd.arm_key(key);
        let now = 1_800_000_000_000u64;

        // 1. Valid frame succeeds
        let f1 = signed_frame(&key, 1, now, 1, CAP_TIER3_IRREVERSIBLE, 0, b"tier3_write");
        let d1 = pd.verify_host_frame(&f1, now + 10);
        assert!(d1.allowed && !d1.halted && d1.code == CODE_OK);

        // 2. Forged signature latches policy halt immediately
        let mut forged = signed_frame(&key, 2, now + 20, 2, CAP_TIER3_IRREVERSIBLE, 0, b"tier3_write");
        forged.signature[0] ^= 0xff;
        let d_forged = pd.verify_host_frame(&forged, now + 25);
        assert!(!d_forged.allowed && d_forged.halted && d_forged.code == CODE_ERR_FORGED_SIGNATURE_HALT);

        // 3. Subsequent valid frame is STILL blocked while halted
        let f3 = signed_frame(&key, 3, now + 30, 3, CAP_OBSERVE, 0, b"observe");
        let d_latched = pd.verify_host_frame(&f3, now + 35);
        assert!(!d_latched.allowed && d_latched.halted && d_latched.code == CODE_ERR_POLICY_HALT_LATCHED);

        // 4. Clear halt with bad owner flag or bad MAC fails closed
        let bad_clear = pd.clear_halt(false, 4, now + 40, &[0u8; 32], now + 45);
        assert!(!bad_clear.allowed && bad_clear.halted);

        // 5. Valid owner clear unlocks
        let clear_mac = compute_clear_halt_mac(&key, pd.halt_epoch, 4, now + 45);
        let cleared = pd.clear_halt(true, 4, now + 45, &clear_mac, now + 50);
        assert!(cleared.allowed && !cleared.halted);

        // 6. Replayed seq latches halt
        let replay = signed_frame(&key, 4, now + 55, 5, CAP_OBSERVE, 0, b"observe");
        let d_replay = pd.verify_host_frame(&replay, now + 60);
        assert!(!d_replay.allowed && d_replay.halted && d_replay.code == CODE_ERR_REPLAY_DETECTED_HALT);
        let clear_mac2 = compute_clear_halt_mac(&key, pd.halt_epoch, 5, now + 65);
        assert!(pd.clear_halt(true, 5, now + 65, &clear_mac2, now + 70).allowed);

        // 7. Stale host frame (> 500 ms) latches halt
        let stale = signed_frame(&key, 6, now - 1_000, 6, CAP_OBSERVE, 0, b"observe");
        let d_stale = pd.verify_host_frame(&stale, now + 80);
        assert!(!d_stale.allowed && d_stale.halted && d_stale.code == CODE_ERR_STALE_FRAME_HALT);
        let clear_mac3 = compute_clear_halt_mac(&key, pd.halt_epoch, 7, now + 85);
        assert!(pd.clear_halt(true, 7, now + 85, &clear_mac3, now + 90).allowed);

        // 8. Out-of-envelope capability escalation latches halt (CAP_EDGE_ACTUATOR not in default mask)
        let esc = signed_frame(&key, 8, now + 95, 8, CAP_EDGE_ACTUATOR, 0, b"motor_move");
        let d_esc = pd.verify_host_frame(&esc, now + 100);
        assert!(!d_esc.allowed && d_esc.halted && d_esc.code == CODE_ERR_CAPABILITY_ESCALATION_HALT);
    }
}
