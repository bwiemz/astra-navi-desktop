//! `seL4` Microkit `no_std` Rust Protection Domain Wrapper
//! (`hands/astra-sel4-supervisor/microkit/pd_entry.rs`).
//!
//! Shares the EXACT same pure-Rust `no_std`, zero-`unsafe`, zero-heap
//! `astra_sel4_supervisor::policy_pd` state machine as the compiled host bridge.
//!
//! Target build: ARM64 (`aarch64-unknown-none`) / RISC-V (`riscv64gc-unknown-none-elf`)
//! against an external `seL4/microkit` + `seL4/rust-sel4` (`BSD-2-Clause`) board SDK.
//! Zero GPL-2.0-only `seL4` kernel source is bundled in this repository.

#![no_std]
#![forbid(unsafe_code)]

use astra_sel4_supervisor::policy_pd::{
    HostFrameInput, PolicyDecision, PolicyPdState, CODE_ERR_INVALID_FRAME,
};

/// Microkit channel IDs matching `microkit/astra_edge_supervisor.system`.
pub const CH_HOST_FRAME: u8 = 1;
pub const CH_WATCHDOG_TICK: u8 = 2;
pub const CH_ACTUATOR_ALLOW: u8 = 3;
pub const CH_ACTUATOR_POLICY_HALT: u8 = 4;

/// Fixed binary ring slot layout written by `host_bridge_untrusted` into
/// `host_to_supervisor_ring` (112 bytes total, little-endian, fixed size, zero heap):
/// - [0..8]   seq: u64
/// - [8..16]  sent_at_ms: u64
/// - [16..32] nonce: [u8; 16]
/// - [32..36] requested_caps: u32
/// - [36..40] requested_force_milli_n: u32
/// - [40..42] action_tag_len: u16 (<= 38)
/// - [42..80] action_tag: [u8; 38]
/// - [80..112] signature: [u8; 32]
pub const RING_FRAME_BYTES: usize = 112;
pub const MAX_ACTION_TAG_BYTES: usize = 38;

/// Hardware notification sink abstraction bound to `sel4_microkit::Channel::notify`
/// when compiled inside an external seL4 Microkit board SDK image.
pub trait MicrokitNotifier {
    fn notify_channel(&mut self, channel: u8);
    fn write_host_decision(&mut self, decision: PolicyDecision);
    fn forward_verified_frame(&mut self, raw_frame: &[u8; RING_FRAME_BYTES]);
}

/// Protection Domain handler holding the deterministic `PolicyPdState`.
pub struct AstraEdgeProtectionDomain {
    pd: PolicyPdState,
}

impl AstraEdgeProtectionDomain {
    /// Initializes the protection domain from the read-only `supervisor_key_ro` page.
    pub fn init(provisioned_key: [u8; 32]) -> Self {
        let mut pd = PolicyPdState::new();
        pd.arm_key(provisioned_key);
        Self { pd }
    }

    pub fn is_halted(&self) -> bool {
        self.pd.is_halted()
    }

    /// Handles a Microkit notification on `CH_HOST_FRAME` or `CH_WATCHDOG_TICK`.
    pub fn notified<N: MicrokitNotifier>(
        &mut self,
        channel: u8,
        inbound_slot: Option<&[u8; RING_FRAME_BYTES]>,
        now_ms: u64,
        notifier: &mut N,
    ) -> PolicyDecision {
        match channel {
            CH_WATCHDOG_TICK => {
                let decision = self.pd.check_watchdog(now_ms);
                if decision.halted {
                    notifier.notify_channel(CH_ACTUATOR_POLICY_HALT);
                }
                decision
            }
            CH_HOST_FRAME => {
                let Some(slot) = inbound_slot else {
                    let invalid = PolicyDecision {
                        allowed: false,
                        halted: self.pd.halted,
                        halt_triggered: false,
                        code: CODE_ERR_INVALID_FRAME,
                    };
                    notifier.write_host_decision(invalid);
                    return invalid;
                };
                let decision = self.process_ring_slot(slot, now_ms, notifier);
                notifier.write_host_decision(decision);
                decision
            }
            _ => PolicyDecision {
                allowed: false,
                halted: self.pd.halted,
                halt_triggered: false,
                code: CODE_ERR_INVALID_FRAME,
            },
        }
    }

    fn process_ring_slot<N: MicrokitNotifier>(
        &mut self,
        slot: &[u8; RING_FRAME_BYTES],
        now_ms: u64,
        notifier: &mut N,
    ) -> PolicyDecision {
        let seq = u64::from_le_bytes([
            slot[0], slot[1], slot[2], slot[3], slot[4], slot[5], slot[6], slot[7],
        ]);
        let sent_at_ms = u64::from_le_bytes([
            slot[8], slot[9], slot[10], slot[11], slot[12], slot[13], slot[14], slot[15],
        ]);
        let mut nonce = [0u8; 16];
        nonce.copy_from_slice(&slot[16..32]);
        let requested_caps = u32::from_le_bytes([slot[32], slot[33], slot[34], slot[35]]);
        let requested_force_milli_n = u32::from_le_bytes([slot[36], slot[37], slot[38], slot[39]]);
        let tag_len = u16::from_le_bytes([slot[40], slot[41]]) as usize;
        if tag_len > MAX_ACTION_TAG_BYTES {
            let decision = self.pd.trigger_manual_halt(now_ms);
            notifier.notify_channel(CH_ACTUATOR_POLICY_HALT);
            return decision;
        }
        let action_tag = &slot[42..42 + tag_len];
        let mut signature = [0u8; 32];
        signature.copy_from_slice(&slot[80..112]);

        let frame = HostFrameInput {
            seq,
            sent_at_ms,
            nonce,
            requested_caps,
            requested_force_milli_n,
            action_tag,
            signature,
        };
        let decision = self.pd.verify_host_frame(&frame, now_ms);
        if decision.allowed {
            notifier.forward_verified_frame(slot);
            notifier.notify_channel(CH_ACTUATOR_ALLOW);
        } else if decision.halted {
            notifier.notify_channel(CH_ACTUATOR_POLICY_HALT);
        }
        decision
    }
}
