//! How soon the S0 loop halts after an emergency stop.
//!
//! These two tests time a second thread that has to be running already. They have a file of
//! their own because cargo runs each test file by itself: among the unit tests, which keep every
//! core busy, that thread waited up to 4 ms for its turn and 1 to 2 runs in 100 failed.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::thread;

use astra_reflex::shm::{
    CommitRejectReason, SAFETY_ANTICHEAT_HID_LOCKED, SAFETY_TAKEOVER_ABORT, ShmemChannel,
    monotonic_raw_ns,
};

/// Keeps the two tests of this file from running side by side.
fn one_at_a_time() -> MutexGuard<'static, ()> {
    static TURN: Mutex<()> = Mutex::new(());
    TURN.lock().unwrap_or_else(PoisonError::into_inner)
}

fn measure_abort_latency_ns(flag: u32) -> u64 {
    let shm = Arc::new(ShmemChannel::create_anonymous().expect("anon shm"));
    let worker_ready = Arc::new(AtomicBool::new(false));
    let halt_observed_ns = Arc::new(AtomicU64::new(0));
    let commit_refused = Arc::new(AtomicBool::new(false));

    let shm_w = Arc::clone(&shm);
    let ready_w = Arc::clone(&worker_ready);
    let halt_w = Arc::clone(&halt_observed_ns);
    let refused_w = Arc::clone(&commit_refused);

    let handle = thread::spawn(move || {
        let epoch = shm_w.current_epoch();
        let roi_hash = 0x1122_3344_5566_7788u64;
        ready_w.store(true, Ordering::Release);
        loop {
            if let Err(CommitRejectReason::SafetyHalted { flags }) =
                shm_w.verify_and_commit_direct(epoch, roi_hash, roi_hash)
            {
                let t_halt = monotonic_raw_ns();
                if (flags & flag) != 0 {
                    halt_w.store(t_halt, Ordering::Release);
                    refused_w.store(true, Ordering::Release);
                    break;
                }
            }
            std::hint::spin_loop();
        }
    });

    while !worker_ready.load(Ordering::Acquire) {
        std::hint::spin_loop();
    }
    // Let the S0 loop execute several clean commits first.
    thread::yield_now();

    let t_trigger = monotonic_raw_ns();
    let receipt = shm.trigger_estop(flag);
    assert!((receipt.safety_flags & flag) != 0);

    handle.join().expect("worker joined");
    assert!(commit_refused.load(Ordering::Acquire));

    let t_halt = halt_observed_ns.load(Ordering::Acquire);
    t_halt.saturating_sub(t_trigger)
}

#[test]
fn takeover_abort_halts_s0_under_10_microseconds() {
    let _alone = one_at_a_time();
    // Run 5 trials and take the median to avoid single-sample OS scheduler jitter,
    // while verifying the fast path halts well below 10_000 ns (10 µs).
    let mut samples = Vec::with_capacity(5);
    for _ in 0..5 {
        samples.push(measure_abort_latency_ns(SAFETY_TAKEOVER_ABORT));
    }
    samples.sort_unstable();
    let median_ns = samples[samples.len() / 2];
    assert!(
        median_ns < 10_000,
        "TAKEOVER_ABORT median latency {median_ns} ns exceeded 10_000 ns (samples={samples:?})"
    );
}

#[test]
fn anticheat_hid_locked_halts_s0_under_10_microseconds() {
    let _alone = one_at_a_time();
    let mut samples = Vec::with_capacity(5);
    for _ in 0..5 {
        samples.push(measure_abort_latency_ns(SAFETY_ANTICHEAT_HID_LOCKED));
    }
    samples.sort_unstable();
    let median_ns = samples[samples.len() / 2];
    assert!(
        median_ns < 10_000,
        "ANTICHEAT_HID_LOCKED median latency {median_ns} ns exceeded 10_000 ns (samples={samples:?})"
    );
}
