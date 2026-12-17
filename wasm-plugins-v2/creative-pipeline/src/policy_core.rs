//! Pure-Rust Functional Policy Core for `creative-pipeline` (`wasm-plugins-v2/creative-pipeline/src/policy_core.rs`).
//!
//! Formally verified with pinned `verus` CLI (SMT/Z3 proofs scoped strictly to this pure-Rust
//! functional policy core — NOT the thin WASI I/O shell in `main.rs`).
//!
//! Proved security invariants:
//! 1. `has_forbidden_output_path_bytes`: Any empty path OR any path containing NUL (`0x00`),
//!    ASCII control characters (`< 0x20` or `0x7f`), drive/ADS syntax (`:`), or `..` parent
//!    traversal is strictly flagged as forbidden (`true`).
//! 2. `is_allowed_loopback_render_port`: Only non-zero unprivileged ports (`>= 1024`) are allowed
//!    for local Blender/ComfyUI/OBS loopback endpoints.

#[cfg(verus_keep_ghost)]
use vstd::prelude::*;

#[cfg(verus_keep_ghost)]
verus! {
    pub open spec fn is_forbidden_path_byte_spec(b: u8) -> bool {
        b == 0u8 || b < 0x20u8 || b == 0x7fu8 || b == b':'
    }

    pub fn has_forbidden_output_path_bytes(bytes: &[u8]) -> (forbidden: bool)
        ensures
            bytes.len() == 0 ==> forbidden,
            (exists|i: int| #![auto] 0 <= i < bytes.len() && is_forbidden_path_byte_spec(bytes[i])) ==> forbidden,
            (exists|i: int| 0 <= i < bytes.len() - 1 && #[trigger] bytes[i] == b'.' && bytes[i + 1] == b'.') ==> forbidden,
            !forbidden ==> (
                bytes.len() > 0
                && forall|i: int| #![auto] 0 <= i < bytes.len() ==> !is_forbidden_path_byte_spec(bytes[i])
                && forall|i: int| 0 <= i < bytes.len() - 1 ==> !(#[trigger] bytes[i] == b'.' && bytes[i + 1] == b'.')
            ),
    {
        if bytes.len() == 0 {
            return true;
        }
        let mut idx: usize = 0;
        while idx < bytes.len()
            invariant
                0 <= idx <= bytes.len(),
                forall|j: int| #![auto] 0 <= j < idx ==> !is_forbidden_path_byte_spec(bytes[j]),
                forall|j: int| 0 <= j < idx - 1 ==> !(#[trigger] bytes[j] == b'.' && bytes[j + 1] == b'.'),
            decreases bytes.len() - idx,
        {
            let b = bytes[idx];
            if b == 0u8 || b < 0x20u8 || b == 0x7fu8 || b == b':' {
                return true;
            }
            if idx > 0 && bytes[idx - 1] == b'.' && b == b'.' {
                return true;
            }
            idx += 1;
        }
        false
    }

    pub fn is_allowed_loopback_render_port(port: u16) -> (allowed: bool)
        ensures
            allowed <==> port >= 1024u16,
            port == 0u16 ==> !allowed,
            port < 1024u16 ==> !allowed,
    {
        port >= 1024u16
    }
}

#[cfg(not(verus_keep_ghost))]
pub fn has_forbidden_output_path_bytes(bytes: &[u8]) -> bool {
    if bytes.is_empty() {
        return true;
    }
    let mut idx: usize = 0;
    while idx < bytes.len() {
        let b = bytes[idx];
        if b == 0u8 || b < 0x20u8 || b == 0x7fu8 || b == b':' {
            return true;
        }
        if idx > 0 && bytes[idx - 1] == b'.' && b == b'.' {
            return true;
        }
        idx += 1;
    }
    false
}

#[cfg(not(verus_keep_ghost))]
pub fn is_allowed_loopback_render_port(port: u16) -> bool {
    port >= 1024u16
}
