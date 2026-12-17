//! Pure-Rust Functional Policy Core for `homelab-ops` (`wasm-plugins-v2/homelab-ops/src/policy_core.rs`).
//!
//! Formally verified with pinned `verus` CLI (SMT/Z3 proofs scoped strictly to this pure-Rust
//! functional policy core — NOT the thin WASI I/O shell in `main.rs`).
//!
//! Proved security invariants:
//! 1. `is_safe_unit_bytes`: Any accepted unit identifier has `1 <= len <= 64`, consists solely
//!    of `[A-Za-z0-9_.@-]`, and contains ZERO shell metacharacters (`;`, `|`, `&`, `$`, `` ` ``,
//!    `\n`, `\r`, `\0`, `'`, `"`, `/`, ` `).
//! 2. `is_safe_node_name_bytes`: Any accepted Proxmox/cluster node name has `1 <= len <= 63`,
//!    consists solely of `[A-Za-z0-9._-]`, and contains ZERO `..` parent-traversal pairs.
//! 3. `is_non_metadata_private_ipv4_octets`: Strictly rejects `169.254.*.*` cloud metadata,
//!    `0.*.*.*` unspecified, `>= 224.*.*.*` multicast/reserved, and public IPs (`8.8.8.8`, `1.1.1.1`).

#[cfg(verus_keep_ghost)]
use vstd::prelude::*;

#[cfg(verus_keep_ghost)]
verus! {
    pub open spec fn is_safe_unit_byte_spec(b: u8) -> bool {
        (b >= b'a' && b <= b'z')
            || (b >= b'A' && b <= b'Z')
            || (b >= b'0' && b <= b'9')
            || b == b'_'
            || b == b'.'
            || b == b'@'
            || b == b'-'
    }

    pub open spec fn is_safe_node_byte_spec(b: u8) -> bool {
        (b >= b'a' && b <= b'z')
            || (b >= b'A' && b <= b'Z')
            || (b >= b'0' && b <= b'9')
            || b == b'_'
            || b == b'.'
            || b == b'-'
    }

    pub open spec fn is_shell_metachar_spec(b: u8) -> bool {
        b == b';'
            || b == b'|'
            || b == b'&'
            || b == b'$'
            || b == b'`'
            || b == b'\n'
            || b == b'\r'
            || b == 0u8
            || b == b' '
            || b == b'/'
            || b == b'\''
            || b == b'"'
    }

    pub open spec fn is_private_lan_ipv4_spec(a: u8, b: u8) -> bool {
        !(a == 0 || a >= 224 || (a == 169 && b == 254))
            && (a == 10
                || a == 127
                || (a == 100 && b >= 64 && b <= 127)
                || (a == 172 && b >= 16 && b <= 31)
                || (a == 192 && b == 168)
                || (a == 198 && (b == 18 || b == 19)))
    }

    pub fn is_safe_unit_bytes(bytes: &[u8]) -> (ok: bool)
        ensures
            ok ==> (
                1 <= bytes.len() && bytes.len() <= 64
                && forall|i: int| #![auto] 0 <= i < bytes.len() ==> (
                    is_safe_unit_byte_spec(bytes[i]) && !is_shell_metachar_spec(bytes[i])
                )
            ),
    {
        if bytes.len() == 0 || bytes.len() > 64 {
            return false;
        }
        let mut idx: usize = 0;
        while idx < bytes.len()
            invariant
                0 <= idx <= bytes.len(),
                bytes.len() <= 64,
                forall|j: int| #![auto] 0 <= j < idx ==> is_safe_unit_byte_spec(bytes[j]),
            decreases bytes.len() - idx,
        {
            let b = bytes[idx];
            let allowed = (b >= b'a' && b <= b'z')
                || (b >= b'A' && b <= b'Z')
                || (b >= b'0' && b <= b'9')
                || b == b'_'
                || b == b'.'
                || b == b'@'
                || b == b'-';
            if !allowed {
                return false;
            }
            idx += 1;
        }
        true
    }

    pub fn is_safe_node_name_bytes(bytes: &[u8]) -> (ok: bool)
        ensures
            ok ==> (
                1 <= bytes.len() && bytes.len() <= 63
                && forall|i: int| #![auto] 0 <= i < bytes.len() ==> is_safe_node_byte_spec(bytes[i])
                && forall|i: int| 0 <= i < bytes.len() - 1 ==> !(#[trigger] bytes[i] == b'.' && bytes[i + 1] == b'.')
            ),
    {
        if bytes.len() == 0 || bytes.len() > 63 {
            return false;
        }
        let mut idx: usize = 0;
        while idx < bytes.len()
            invariant
                0 <= idx <= bytes.len(),
                bytes.len() <= 63,
                forall|j: int| #![auto] 0 <= j < idx ==> is_safe_node_byte_spec(bytes[j]),
                forall|j: int| 0 <= j < idx - 1 ==> !(#[trigger] bytes[j] == b'.' && bytes[j + 1] == b'.'),
            decreases bytes.len() - idx,
        {
            let b = bytes[idx];
            let allowed = (b >= b'a' && b <= b'z')
                || (b >= b'A' && b <= b'Z')
                || (b >= b'0' && b <= b'9')
                || b == b'_'
                || b == b'.'
                || b == b'-';
            if !allowed {
                return false;
            }
            if idx > 0 && bytes[idx - 1] == b'.' && b == b'.' {
                return false;
            }
            idx += 1;
        }
        true
    }

    pub fn is_non_metadata_private_ipv4_octets(a: u8, b: u8, _c: u8, _d: u8) -> (allowed: bool)
        ensures
            allowed == is_private_lan_ipv4_spec(a, b),
            (a == 169 && b == 254) ==> !allowed,
            (a == 0 || a >= 224) ==> !allowed,
            (a == 8 && b == 8) ==> !allowed,
            (a == 1 && b == 1) ==> !allowed,
    {
        if a == 0 || a >= 224 {
            return false;
        }
        if a == 169 && b == 254 {
            return false;
        }
        a == 10
            || a == 127
            || (a == 100 && b >= 64 && b <= 127)
            || (a == 172 && b >= 16 && b <= 31)
            || (a == 192 && b == 168)
            || (a == 198 && (b == 18 || b == 19))
    }
}

#[cfg(not(verus_keep_ghost))]
pub fn is_safe_unit_bytes(bytes: &[u8]) -> bool {
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    let mut idx: usize = 0;
    while idx < bytes.len() {
        let b = bytes[idx];
        let allowed = (b >= b'a' && b <= b'z')
            || (b >= b'A' && b <= b'Z')
            || (b >= b'0' && b <= b'9')
            || b == b'_'
            || b == b'.'
            || b == b'@'
            || b == b'-';
        if !allowed {
            return false;
        }
        idx += 1;
    }
    true
}

#[cfg(not(verus_keep_ghost))]
pub fn is_safe_node_name_bytes(bytes: &[u8]) -> bool {
    if bytes.is_empty() || bytes.len() > 63 {
        return false;
    }
    let mut idx: usize = 0;
    while idx < bytes.len() {
        let b = bytes[idx];
        let allowed = (b >= b'a' && b <= b'z')
            || (b >= b'A' && b <= b'Z')
            || (b >= b'0' && b <= b'9')
            || b == b'_'
            || b == b'.'
            || b == b'-';
        if !allowed {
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
pub fn is_non_metadata_private_ipv4_octets(a: u8, b: u8, _c: u8, _d: u8) -> bool {
    if a == 0 || a >= 224 {
        return false;
    }
    if a == 169 && b == 254 {
        return false;
    }
    a == 10
        || a == 127
        || (a == 100 && b >= 64 && b <= 127)
        || (a == 172 && b >= 16 && b <= 31)
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
}
