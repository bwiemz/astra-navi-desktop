//! Deterministic Pure-Rust `>= 1000 Hz` Operational-Space Control Barrier Function (`OSCBF`)
//! + ISO 10218 / ISO/TS 15066 Speed & Separation Monitoring + `< 10 N` Pet-Safe Force Limiter
//! Safety Kernel (`hands/astra-robotics-cbf`).
//!
//! Zero external crate dependencies, `#![forbid(unsafe_code)]`, Apache-2.0 licensed.

#![forbid(unsafe_code)]

pub mod cbf_kernel;
pub mod protocol;
