//! Pure-Rust Functional Policy Core for `lan-game-copilot` (`wasm-plugins-v2/lan-game-copilot/src/policy_core.rs`).
//!
//! Formally verified with pinned `verus` CLI (SMT/Z3 proofs scoped strictly to this pure-Rust
//! functional policy core — NOT the thin WASI I/O shell in `main.rs`).
//!
//! Proved security invariants:
//! 1. `is_safe_vfs_path_bytes`: Rejects empty paths, NUL bytes, ASCII control bytes, backslash
//!    separators (`\`), colon/ADS syntax (`:`), and `..` parent traversal pairs.
//! 2. `is_loopback_ipv4_octets`: Strictly accepts `127.0.0.0/8` loopback ONLY (rejecting public
//!    IPs like `8.8.8.8`, RFC1918 LAN hosts, and cloud metadata `169.254.*`).
//! 3. `anti_cheat_capabilities_allowed`: Fail-closed Anti-Cheat Safe gate — ANY request involving
//!    process memory reads, DLL injection, or HID synthesis ALWAYS evaluates to `false`.

#[cfg(verus_keep_ghost)]
use vstd::prelude::*;

#[cfg(verus_keep_ghost)]
verus! {
    pub open spec fn is_forbidden_vfs_byte_spec(b: u8) -> bool {
        b == 0u8 || b < 0x20u8 || b == 0x7fu8 || b == b'\\' || b == b':'
    }

    pub fn is_safe_vfs_path_bytes(bytes: &[u8]) -> (safe: bool)
        ensures
            bytes.len() == 0 ==> !safe,
            safe ==> (
                bytes.len() > 0
                && forall|i: int| #![auto] 0 <= i < bytes.len() ==> !is_forbidden_vfs_byte_spec(bytes[i])
                && forall|i: int| 0 <= i < bytes.len() - 1 ==> !(#[trigger] bytes[i] == b'.' && bytes[i + 1] == b'.')
            ),
    {
        if bytes.len() == 0 {
            return false;
        }
        let mut idx: usize = 0;
        while idx < bytes.len()
            invariant
                0 <= idx <= bytes.len(),
                forall|j: int| #![auto] 0 <= j < idx ==> !is_forbidden_vfs_byte_spec(bytes[j]),
                forall|j: int| 0 <= j < idx - 1 ==> !(#[trigger] bytes[j] == b'.' && bytes[j + 1] == b'.'),
            decreases bytes.len() - idx,
        {
            let b = bytes[idx];
            if b == 0u8 || b < 0x20u8 || b == 0x7fu8 || b == b'\\' || b == b':' {
                return false;
            }
            if idx > 0 && bytes[idx - 1] == b'.' && b == b'.' {
                return false;
            }
            idx += 1;
        }
        true
    }

    pub fn is_loopback_ipv4_octets(a: u8, _b: u8, _c: u8, _d: u8) -> (allowed: bool)
        ensures
            allowed <==> a == 127u8,
            a == 8u8 ==> !allowed,
            a == 192u8 ==> !allowed,
            a == 169u8 ==> !allowed,
    {
        a == 127u8
    }

    pub fn anti_cheat_capabilities_allowed(
        reads_memory: bool,
        injects_dll: bool,
        synthesizes_hid: bool,
    ) -> (allowed: bool)
        ensures
            (reads_memory || injects_dll || synthesizes_hid) ==> !allowed,
            allowed <==> (!reads_memory && !injects_dll && !synthesizes_hid),
    {
        !reads_memory && !injects_dll && !synthesizes_hid
    }
}

#[cfg(not(verus_keep_ghost))]
pub fn is_safe_vfs_path_bytes(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return false;
    }
    let mut idx: usize = 0;
    while idx < bytes.len() {
        let b = bytes[idx];
        if b == 0u8 || b < 0x20u8 || b == 0x7fu8 || b == b'\\' || b == b':' {
            return false;
        }
        if idx > 0 && bytes[idx - 1] == b'.' && b == b'.' {
            return false;
        }
        idx += 1;
    }
    true
}

#[cfg(not(verus_keep_ghost))]
pub fn is_loopback_ipv4_octets(a: u8, _b: u8, _c: u8, _d: u8) -> bool {
    a == 127u8
}

#[cfg(not(verus_keep_ghost))]
pub fn anti_cheat_capabilities_allowed(
    reads_memory: bool,
    injects_dll: bool,
    synthesizes_hid: bool,
) -> bool {
    !reads_memory && !injects_dll && !synthesizes_hid
}
