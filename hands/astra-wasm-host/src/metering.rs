//! Dual fuel + rolling epoch deadline metering (including WASI 0.3 async-yield fuel pause)
//! and `StoreLimits` + `ResourceGovernor`-clamped resource ceilings.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

pub const MIN_WASM_FUEL: u64 = 10_000;
pub const DEFAULT_WASM_FUEL: u64 = 500_000_000;
pub const MAX_WASM_FUEL: u64 = 5_000_000_000;

pub const MIN_WASM_MEMORY_BYTES: u64 = 4 * 1024 * 1024;
pub const DEFAULT_WASM_MEMORY_BYTES: u64 = 64 * 1024 * 1024;
pub const MAX_WASM_MEMORY_BYTES: u64 = 512 * 1024 * 1024;

pub const MIN_TIMEOUT_MS: u64 = 100;
pub const DEFAULT_TIMEOUT_MS: u64 = 5_000;
pub const MAX_TIMEOUT_MS: u64 = 30_000;

pub const DEFAULT_EPOCH_TICK_MS: u64 = 10;

pub const MAX_INSTANCES_CAP: u32 = 32;
pub const MAX_TABLES_CAP: u32 = 32;
pub const MAX_MEMORIES_CAP: u32 = 8;
pub const MAX_COMPONENT_HANDLES_CAP: u32 = 4096;
pub const MAX_RESOURCES_CAP: u32 = 512;
pub const MIN_WASM_STACK_BYTES: u64 = 256 * 1024;
pub const DEFAULT_WASM_STACK_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_WASM_STACK_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreLimits {
    pub memory_bytes: u64,
    pub fuel: u64,
    pub timeout_ms: u64,
    pub epoch_tick_ms: u64,
    pub max_instances: u32,
    pub max_tables: u32,
    pub max_memories: u32,
    pub max_component_handles: u32,
    pub max_resources: u32,
    pub max_wasm_stack_bytes: u64,
    pub trap_on_grow_failure: bool,
}

#[derive(Debug, Clone, Default)]
pub struct StoreLimitsRequest {
    pub requested_memory_bytes: Option<u64>,
    pub manifest_max_memory_bytes: Option<u64>,
    pub governor_budget_bytes: Option<u64>,
    pub fuel: Option<u64>,
    pub timeout_ms: Option<u64>,
    pub epoch_tick_ms: Option<u64>,
    pub max_instances: Option<u32>,
    pub max_tables: Option<u32>,
    pub max_memories: Option<u32>,
    pub max_component_handles: Option<u32>,
    pub max_resources: Option<u32>,
    pub max_wasm_stack_bytes: Option<u64>,
}

impl StoreLimits {
    /// Clamps requested limits against manifest ceiling and `ResourceGovernor` RAM budget.
    /// Fails closed if the clamped RAM ceiling falls below `MIN_WASM_MEMORY_BYTES` (4 MiB).
    pub fn clamp(req: &StoreLimitsRequest) -> Result<Self, String> {
        let mut effective_mem = req
            .requested_memory_bytes
            .unwrap_or(DEFAULT_WASM_MEMORY_BYTES)
            .min(MAX_WASM_MEMORY_BYTES);
        if let Some(manifest_cap) = req.manifest_max_memory_bytes {
            effective_mem = effective_mem.min(manifest_cap.min(MAX_WASM_MEMORY_BYTES));
        }
        if let Some(gov_cap) = req.governor_budget_bytes {
            effective_mem = effective_mem.min(gov_cap);
        }
        if effective_mem < MIN_WASM_MEMORY_BYTES {
            return Err(format!(
                "WebAssembly RAM budget exhausted by ResourceGovernor ({effective_mem} bytes < minimum {MIN_WASM_MEMORY_BYTES} bytes)."
            ));
        }

        let fuel = req
            .fuel
            .unwrap_or(DEFAULT_WASM_FUEL)
            .clamp(MIN_WASM_FUEL, MAX_WASM_FUEL);
        let timeout_ms = req
            .timeout_ms
            .unwrap_or(DEFAULT_TIMEOUT_MS)
            .clamp(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
        let epoch_tick_ms = req.epoch_tick_ms.unwrap_or(DEFAULT_EPOCH_TICK_MS).clamp(1, 100);
        let max_instances = req.max_instances.unwrap_or(MAX_INSTANCES_CAP).clamp(1, MAX_INSTANCES_CAP);
        let max_tables = req.max_tables.unwrap_or(MAX_TABLES_CAP).clamp(1, MAX_TABLES_CAP);
        let max_memories = req.max_memories.unwrap_or(MAX_MEMORIES_CAP).clamp(1, MAX_MEMORIES_CAP);
        let max_component_handles = req
            .max_component_handles
            .unwrap_or(MAX_COMPONENT_HANDLES_CAP)
            .clamp(64, MAX_COMPONENT_HANDLES_CAP);
        let max_resources = req.max_resources.unwrap_or(MAX_RESOURCES_CAP).clamp(32, MAX_RESOURCES_CAP);
        let max_wasm_stack_bytes = req
            .max_wasm_stack_bytes
            .unwrap_or(DEFAULT_WASM_STACK_BYTES)
            .clamp(MIN_WASM_STACK_BYTES, MAX_WASM_STACK_BYTES);

        Ok(Self {
            memory_bytes: effective_mem,
            fuel,
            timeout_ms,
            epoch_tick_ms,
            max_instances,
            max_tables,
            max_memories,
            max_component_handles,
            max_resources,
            max_wasm_stack_bytes,
            trap_on_grow_failure: true,
        })
    }
}

#[allow(dead_code)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MeteringTrap {
    FuelExhausted,
    EpochDeadlineExceeded,
    Aborted,
}

#[allow(dead_code)]
impl MeteringTrap {
    pub fn code(&self) -> &'static str {
        match self {
            MeteringTrap::FuelExhausted => "FUEL_EXHAUSTED",
            MeteringTrap::EpochDeadlineExceeded => "EPOCH_DEADLINE_EXCEEDED",
            MeteringTrap::Aborted => "WORKER_ABORTED",
        }
    }
}

/// Shared monotonic epoch clock advanced by `EpochTicker`.
pub struct EpochTicker {
    clock: Arc<AtomicU64>,
    stop: Arc<AtomicBool>,
    handle: Option<JoinHandle<()>>,
    tick_ms: u64,
}

impl EpochTicker {
    pub fn start(tick_ms: u64) -> Self {
        let clamped_ms = tick_ms.clamp(1, 100);
        let clock = Arc::new(AtomicU64::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let c = Arc::clone(&clock);
        let s = Arc::clone(&stop);
        let handle = thread::spawn(move || {
            let interval = Duration::from_millis(clamped_ms);
            while !s.load(Ordering::Acquire) {
                thread::sleep(interval);
                c.fetch_add(1, Ordering::Release);
            }
        });
        Self {
            clock,
            stop,
            handle: Some(handle),
            tick_ms: clamped_ms,
        }
    }

    pub fn clock(&self) -> Arc<AtomicU64> {
        Arc::clone(&self.clock)
    }

    #[allow(dead_code)]
    pub fn current_tick(&self) -> u64 {
        self.clock.load(Ordering::Acquire)
    }

    pub fn tick_ms(&self) -> u64 {
        self.tick_ms
    }

    #[allow(dead_code)]
    pub fn stop(mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

impl Drop for EpochTicker {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

/// Dual fuel + rolling epoch deadline tracker per WASM invocation.
///
/// Handles the WASI 0.3 async-yield hazard: when a guest awaits an async hostcall or stream
/// yield, fuel consumption pauses (`fuel_paused = true`), while `epoch_clock` continues ticking
/// so stalled async tasks still hit their rolling epoch deadline cleanly.
#[allow(dead_code)]
pub struct DualMeteringState {
    fuel_remaining: AtomicU64,
    fuel_paused: AtomicBool,
    epoch_clock: Arc<AtomicU64>,
    rolling_deadline_tick: AtomicU64,
    hard_ceiling_tick: u64,
    aborted: AtomicBool,
}

#[allow(dead_code)]
impl DualMeteringState {
    pub fn new(
        fuel_budget: u64,
        epoch_clock: Arc<AtomicU64>,
        rolling_window_ticks: u64,
        hard_ceiling_ticks: u64,
    ) -> Self {
        let now = epoch_clock.load(Ordering::Acquire);
        let ceiling_delta = hard_ceiling_ticks.max(1);
        let rolling_delta = rolling_window_ticks.max(1).min(ceiling_delta);
        Self {
            fuel_remaining: AtomicU64::new(fuel_budget),
            fuel_paused: AtomicBool::new(false),
            epoch_clock,
            rolling_deadline_tick: AtomicU64::new(now.saturating_add(rolling_delta)),
            hard_ceiling_tick: now.saturating_add(ceiling_delta),
            aborted: AtomicBool::new(false),
        }
    }

    pub fn pause_fuel_for_async_yield(&self) {
        self.fuel_paused.store(true, Ordering::Release);
    }

    pub fn resume_fuel_after_async_yield(&self) {
        self.fuel_paused.store(false, Ordering::Release);
    }

    pub fn is_fuel_paused(&self) -> bool {
        self.fuel_paused.load(Ordering::Acquire)
    }

    pub fn fuel_remaining(&self) -> u64 {
        self.fuel_remaining.load(Ordering::Acquire)
    }

    /// Extends the rolling epoch deadline on genuine forward progress, strictly capped by
    /// `hard_ceiling_tick` so a plugin can never outlive its hard wall-clock budget.
    pub fn roll_epoch_deadline(&self, window_ticks: u64) -> u64 {
        let now = self.epoch_clock.load(Ordering::Acquire);
        let candidate = now
            .saturating_add(window_ticks.max(1))
            .min(self.hard_ceiling_tick);
        self.rolling_deadline_tick.store(candidate, Ordering::Release);
        candidate
    }

    pub fn trigger_abort(&self) {
        self.aborted.store(true, Ordering::Release);
        self.rolling_deadline_tick.store(0, Ordering::Release);
    }

    pub fn check_deadline(&self) -> Result<(), MeteringTrap> {
        if self.aborted.load(Ordering::Acquire) {
            return Err(MeteringTrap::Aborted);
        }
        let now = self.epoch_clock.load(Ordering::Acquire);
        let deadline = self.rolling_deadline_tick.load(Ordering::Acquire);
        if now >= deadline || now >= self.hard_ceiling_tick {
            return Err(MeteringTrap::EpochDeadlineExceeded);
        }
        Ok(())
    }

    /// Consumes fuel unless paused during a WASI 0.3 async yield.
    /// Always checks abort & epoch deadline even while fuel is paused!
    pub fn consume_fuel(&self, units: u64) -> Result<u64, MeteringTrap> {
        self.check_deadline()?;
        if self.fuel_paused.load(Ordering::Acquire) {
            return Ok(self.fuel_remaining.load(Ordering::Acquire));
        }
        let mut cur = self.fuel_remaining.load(Ordering::Acquire);
        loop {
            if units > cur {
                self.fuel_remaining.store(0, Ordering::Release);
                return Err(MeteringTrap::FuelExhausted);
            }
            let next = cur - units;
            match self.fuel_remaining.compare_exchange_weak(
                cur,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            ) {
                Ok(_) => return Ok(next),
                Err(actual) => cur = actual,
            }
        }
    }
}
