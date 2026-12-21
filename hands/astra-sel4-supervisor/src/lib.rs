//! `astra-sel4-supervisor` Library Root (`hands/astra-sel4-supervisor/src/lib.rs`).
//!
//! - `#![forbid(unsafe_code)]`: zero unsafe Rust anywhere in the crate.
//! - `#![cfg_attr(not(feature = "std"), no_std)]`: the core deterministic policy &
//!   cryptographic verification engine (`policy_pd`) compiles cleanly in pure `no_std`
//!   with zero heap allocations so the exact same code runs inside both the compiled
//!   host bridge (`astra-sel4-supervisor`) and the seL4 Microkit Protection Domain
//!   wrapper (`microkit/pd_entry.rs`).
//! - License boundary: 100% original Apache-2.0 Rust code; zero GPL-2.0-only `seL4`
//!   kernel source is bundled.

#![forbid(unsafe_code)]
#![cfg_attr(not(feature = "std"), no_std)]

pub mod policy_pd;

#[cfg(feature = "std")]
pub mod protocol;
