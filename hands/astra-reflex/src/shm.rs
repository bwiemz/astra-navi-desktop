//! 64-byte `ShmemControlPlane` (`ANHF v2`), 64-slot `ActionCommandRing`,
//! memory-mapped IPC attachment (`memmap2`), and `CLOCK_MONOTONIC_RAW` timestamps.
//!
//! Safety contract:
//! An S0/S1 action may ONLY be committed when:
//!   `cmd.epoch == control_epoch && safety_flags == 0 && pre_commit_roi_hash_matches`
//! Triggering `SAFETY_TAKEOVER_ABORT` or `SAFETY_ANTICHEAT_HID_LOCKED` atomically
//! raises `safety_flags`, advances `control_epoch`, and halts S0/S1 output in `< 10 µs`.

use std::fs::{File, OpenOptions};
use std::mem::{align_of, size_of};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};

#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

use memmap2::MmapMut;
use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Shared-memory magic tag (`ANHF`).
pub const SHM_MAGIC: [u8; 4] = *b"ANHF";
/// Protocol version for the 64-byte control plane (`ANHF v2`).
pub const SHM_VERSION: u32 = 2;
/// Fixed ring buffer capacity (power of two).
pub const ACTION_RING_CAPACITY: u32 = 64;

/// Safety flag bit 0: human/emergency takeover immediate abort.
pub const SAFETY_TAKEOVER_ABORT: u32 = 1 << 0;
/// Safety flag bit 1: anti-cheat HID lock engaged (all HID injection blocked).
pub const SAFETY_ANTICHEAT_HID_LOCKED: u32 = 1 << 1;
/// Safety flag bit 2: blocking modal / popup guard pause.
pub const SAFETY_MODAL_GUARD_PAUSE: u32 = 1 << 2;
/// Safety flag bit 3: voice interrupt pause.
pub const SAFETY_VOICE_PAUSE: u32 = 1 << 3;

/// Lease states stored in `ShmemControlPlane::lease_state` (exact Track 1 `ANHF v2` ABI).
pub const LEASE_NONE: u32 = 0;
pub const LEASE_ACTIVE_DESKTOP: u32 = 1;
pub const LEASE_ACTIVE_GAME_REFLEX: u32 = 2;
pub const LEASE_PAUSED_VOICE: u32 = 3;
pub const LEASE_REVOKED_TAKEOVER: u32 = 4;
pub const LEASE_LOCKED_ANTICHEAT: u32 = 5;
/// Compatibility aliases for existing call sites.
pub const LEASE_IDLE: u32 = LEASE_NONE;
pub const LEASE_ARMED: u32 = LEASE_ACTIVE_DESKTOP;
pub const LEASE_ACTIVE: u32 = LEASE_ACTIVE_GAME_REFLEX;
pub const LEASE_REVOKED: u32 = LEASE_REVOKED_TAKEOVER;

/// Physical takeover source tiers stored in `ShmemControlPlane::takeover_tier`.
pub const TAKEOVER_TIER_NONE: u32 = 0;
pub const TAKEOVER_TIER_WAYLAND_CURSOR_DIVERGENCE: u32 = 1;
pub const TAKEOVER_TIER_LINUX_EVDEV_FASTPATH: u32 = 2;
pub const TAKEOVER_TIER_WIN_WM_INPUT_RAW: u32 = 3;
pub const TAKEOVER_TIER_MACOS_CGEVENTTAP: u32 = 4;
pub const TAKEOVER_TIER_X11_XI2: u32 = 5;

/// Binary command opcodes stored in `ActionCommandSlot::opcode` (exact Track 1 `ANHF v2` ABI).
pub const SLOT_OPCODE_POINTER_MOVE: u16 = 1;
pub const SLOT_OPCODE_POINTER_CLICK: u16 = 2;
pub const SLOT_OPCODE_KEY_TAP: u16 = 3;
pub const SLOT_OPCODE_KEY_HOLD: u16 = 4;
pub const SLOT_OPCODE_KEY_RELEASE: u16 = 5;
pub const SLOT_OPCODE_SCROLL: u16 = 6;
pub const SLOT_OPCODE_RELEASE_ALL: u16 = 7;

/// Atomic status values stored in `ActionCommandSlot::status` (exact Track 1 `ANHF v2` ABI).
pub const SLOT_STATUS_EMPTY: u32 = 0;
pub const SLOT_STATUS_QUEUED: u32 = 1;
pub const SLOT_STATUS_COMMITTED: u32 = 2;
pub const SLOT_STATUS_ABORTED_EPOCH: u32 = 3;
pub const SLOT_STATUS_ABORTED_SAFETY: u32 = 4;
pub const SLOT_STATUS_ABORTED_ROI_MISMATCH: u32 = 5;
pub const SLOT_STATUS_ABORTED_MODAL: u32 = 6;
pub const SLOT_STATUS_ABORTED_ANTICHEAT: u32 = 7;
pub const SLOT_STATUS_ABORTED_BOUNDS: u32 = 8;

/// Reflex DSL compact action codes used by Tier-A/Tier-B engines.
pub const ACTION_CODE_NOOP: u32 = 0;
pub const ACTION_CODE_LEFT: u32 = 1;
pub const ACTION_CODE_RIGHT: u32 = 2;
pub const ACTION_CODE_UP: u32 = 3;
pub const ACTION_CODE_DOWN: u32 = 4;
pub const ACTION_CODE_JUMP: u32 = 5;
pub const ACTION_CODE_ATTACK: u32 = 6;
pub const ACTION_CODE_CLICK: u32 = 7;
pub const ACTION_CODE_HOLD: u32 = 8;
pub const ACTION_CODE_ABORT_MODAL: u32 = 9;

/// Exact 64-byte single-cache-line `ANHF v2` control block — byte-for-byte identical to
/// `src/core/platform/nativeSubstrate.ts` and `hands/linux-hands-native/src/substrate.rs`.
#[repr(C, align(64))]
pub struct ShmemControlPlane {
    /// Magic header (`*b"ANHF"`), offset 0..4.
    pub magic: [u8; 4],
    /// Control plane schema version (`2`), offset 4..8.
    pub version: u32,
    /// Monotonically increasing control epoch bumped on every lease/safety transition, offset 8..16.
    pub control_epoch: AtomicU64,
    /// Bitmask of active safety halts (`0` means safe to commit), offset 16..20.
    pub safety_flags: AtomicU32,
    /// Current HID lease state (`LEASE_*`), offset 20..24.
    pub lease_state: AtomicU32,
    /// Target process PID owning the leased game/app window, offset 24..28.
    pub lease_target_pid: AtomicU32,
    /// Active S0 capture FPS telemetry, offset 28..32.
    pub active_capture_fps: AtomicU32,
    /// `CLOCK_MONOTONIC_RAW` nanosecond timestamp of the latest takeover/estop, offset 32..40.
    pub last_takeover_ns: AtomicU64,
    /// Producer write index into `ActionCommandRing` (monotonic counter mod 64), offset 40..44.
    pub ring_head: AtomicU32,
    /// Consumer read index into `ActionCommandRing` (monotonic counter mod 64), offset 44..48.
    pub ring_tail: AtomicU32,
    /// Physical takeover tier (`TAKEOVER_TIER_*`), offset 48..52.
    pub takeover_tier: AtomicU32,
    /// Diagnostic/capability bits (`CAPTURE_ACTIVE | HID_READY | EVDEV_OPT_IN | DMABUF_ZERO_COPY`), offset 52..56.
    pub capability_bits: AtomicU32,
    /// Latest pre-commit 64-bit FNV-1a ROI hash, offset 56..64.
    pub last_roi_hash: AtomicU64,
}

const _: () = assert!(size_of::<ShmemControlPlane>() == 64);
const _: () = assert!(align_of::<ShmemControlPlane>() == 64);
const _: () = assert!(std::mem::offset_of!(ShmemControlPlane, control_epoch) == 8);
const _: () = assert!(std::mem::offset_of!(ShmemControlPlane, safety_flags) == 16);
const _: () = assert!(std::mem::offset_of!(ShmemControlPlane, lease_state) == 20);
const _: () = assert!(std::mem::offset_of!(ShmemControlPlane, last_takeover_ns) == 32);
const _: () = assert!(std::mem::offset_of!(ShmemControlPlane, ring_head) == 40);
const _: () = assert!(std::mem::offset_of!(ShmemControlPlane, ring_tail) == 44);
const _: () = assert!(std::mem::offset_of!(ShmemControlPlane, takeover_tier) == 48);
const _: () = assert!(std::mem::offset_of!(ShmemControlPlane, capability_bits) == 52);
const _: () = assert!(std::mem::offset_of!(ShmemControlPlane, last_roi_hash) == 56);

/// Exact 64-byte binary command slot inside `ActionCommandRing` — byte-for-byte identical to
/// Track 1 `src/core/platform/nativeSubstrate.ts`.
#[repr(C, align(64))]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ActionCommandSlot {
    /// Control epoch captured when this action was planned, offset 0..8.
    pub epoch: u64,
    /// Expected 64-bit FNV-1a pre-commit ROI hash (`0` means unchecked), offset 8..16.
    pub expected_roi_hash: u64,
    /// `CLOCK_MONOTONIC_RAW` enqueue timestamp in nanoseconds, offset 16..24.
    pub enqueued_ns: u64,
    /// Monotonic command sequence number, offset 24..28.
    pub seq: u32,
    /// Action opcode (`SLOT_OPCODE_*`), offset 28..30.
    pub opcode: u16,
    /// Slot-level metadata flags, offset 30..32.
    pub flags: u16,
    /// Fixed-point `[0..1_000_000]` normalized X coordinate, offset 32..36.
    pub x_norm_fp: i32,
    /// Fixed-point `[0..1_000_000]` normalized Y coordinate, offset 36..40.
    pub y_norm_fp: i32,
    /// Pointer button or OS keycode / reflex action code, offset 40..44.
    pub button_or_keycode: u32,
    /// Clicks, scroll notches, or hold duration in ms, offset 44..48.
    pub aux: i32,
    /// Target window PID (`0` = any leased PID), offset 48..52.
    pub target_pid: u32,
    /// Atomic execution status (`SLOT_STATUS_*`), offset 52..56.
    pub status: u32,
    /// `CLOCK_MONOTONIC_RAW` completion timestamp in nanoseconds, offset 56..64.
    pub completed_ns: u64,
}

const _: () = assert!(size_of::<ActionCommandSlot>() == 64);
const _: () = assert!(align_of::<ActionCommandSlot>() == 64);
const _: () = assert!(std::mem::offset_of!(ActionCommandSlot, expected_roi_hash) == 8);
const _: () = assert!(std::mem::offset_of!(ActionCommandSlot, enqueued_ns) == 16);
const _: () = assert!(std::mem::offset_of!(ActionCommandSlot, seq) == 24);
const _: () = assert!(std::mem::offset_of!(ActionCommandSlot, opcode) == 28);
const _: () = assert!(std::mem::offset_of!(ActionCommandSlot, x_norm_fp) == 32);
const _: () = assert!(std::mem::offset_of!(ActionCommandSlot, status) == 52);
const _: () = assert!(std::mem::offset_of!(ActionCommandSlot, completed_ns) == 56);

/// 64-slot binary action command ring (`4096` bytes).
#[repr(C, align(64))]
pub struct ActionCommandRing {
    pub slots: [ActionCommandSlot; ACTION_RING_CAPACITY as usize],
}

const _: () = assert!(size_of::<ActionCommandRing>() == 64 * 64);

/// Full mmap layout combining the 64-byte control plane and the 64-slot command ring (`4160` bytes).
#[repr(C, align(64))]
pub struct ShmemLayout {
    pub control: ShmemControlPlane,
    pub ring: ActionCommandRing,
}

pub const SHMEM_TOTAL_BYTES: usize = size_of::<ShmemLayout>();
const _: () = assert!(SHMEM_TOTAL_BYTES == 64 + 64 * 64);

#[derive(Debug, Error)]
pub enum ShmError {
    #[error("I/O error accessing shared memory region: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid SHM magic header (expected ANHF)")]
    InvalidMagic,
    #[error("unsupported SHM version {0} (expected {SHM_VERSION})")]
    UnsupportedVersion(u32),
    #[error("invalid SHM ring capacity {0} (expected {ACTION_RING_CAPACITY})")]
    InvalidRingCapacity(u32),
    #[error("SHM file is too small ({0} bytes, need {SHMEM_TOTAL_BYTES})")]
    TooSmall(usize),
    #[error("action command ring is full")]
    RingFull,
    #[error("commit refused: {0}")]
    CommitRefused(CommitRejectReason),
    #[error("unsafe SHM path or permissions rejected: {0}")]
    UnsafePath(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Error)]
#[serde(rename_all = "snake_case")]
pub enum CommitRejectReason {
    #[error("safety flags non-zero (0x{flags:08x})")]
    SafetyHalted { flags: u32 },
    #[error("control epoch mismatch (cmd={cmd_epoch}, live={live_epoch})")]
    EpochMismatch { cmd_epoch: u64, live_epoch: u64 },
    #[error("pre-commit ROI hash mismatch (expected=0x{expected:016x}, actual=0x{actual:016x})")]
    RoiHashMismatch { expected: u64, actual: u64 },
}

/// Serializable snapshot of the 64-byte `ShmemControlPlane`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShmStatusSnapshot {
    pub magic: String,
    pub version: u32,
    pub control_plane_bytes: usize,
    pub total_region_bytes: usize,
    pub control_epoch: u64,
    pub safety_flags: u32,
    pub takeover_abort: bool,
    pub anticheat_hid_locked: bool,
    pub modal_guard_pause: bool,
    pub voice_pause: bool,
    pub lease_state: u32,
    pub lease_target_pid: u32,
    pub active_capture_fps: u32,
    pub last_takeover_ns: u64,
    pub ring_head: u32,
    pub ring_tail: u32,
    pub ring_capacity: u32,
    pub ring_pending: u32,
    pub takeover_tier: u32,
    pub capability_bits: u32,
    pub last_roi_hash: u64,
    pub monotonic_raw_ns: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EStopReceipt {
    pub flag_applied: u32,
    pub safety_flags: u32,
    pub control_epoch: u64,
    pub triggered_ns: u64,
}

/// Returns `CLOCK_MONOTONIC_RAW` in nanoseconds via `libc::clock_gettime`.
#[inline]
pub fn monotonic_raw_ns() -> u64 {
    #[cfg(unix)]
    {
        let mut ts = libc::timespec {
            tv_sec: 0,
            tv_nsec: 0,
        };
        // SAFETY: `ts` is a valid, stack-allocated `libc::timespec`.
        let rc = unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC_RAW, &mut ts) };
        if rc == 0 && ts.tv_sec >= 0 && ts.tv_nsec >= 0 {
            return (ts.tv_sec as u64)
                .saturating_mul(1_000_000_000)
                .saturating_add(ts.tv_nsec as u64);
        }
        // Fallback to CLOCK_MONOTONIC if CLOCK_MONOTONIC_RAW were ever unavailable.
        let rc2 = unsafe { libc::clock_gettime(libc::CLOCK_MONOTONIC, &mut ts) };
        if rc2 == 0 && ts.tv_sec >= 0 && ts.tv_nsec >= 0 {
            return (ts.tv_sec as u64)
                .saturating_mul(1_000_000_000)
                .saturating_add(ts.tv_nsec as u64);
        }
        0
    }
    #[cfg(not(unix))]
    {
        use std::sync::OnceLock;
        use std::time::Instant;
        static ORIGIN: OnceLock<Instant> = OnceLock::new();
        let origin = ORIGIN.get_or_init(Instant::now);
        origin.elapsed().as_nanos().min(u64::MAX as u128) as u64
    }
}

/// Pre-commit ROI hash equality gate.
#[inline]
pub const fn pre_commit_roi_hash_matches(expected_roi_hash: u64, live_roi_hash: u64) -> bool {
    expected_roi_hash == live_roi_hash
}

/// Memory-mapped `ANHF v2` shared-memory control plane + 64-slot command ring.
pub struct ShmemChannel {
    mmap: MmapMut,
    _file: Option<File>,
}

// SAFETY: All cross-thread access to the mapped `ShmemControlPlane` uses atomic
// operations (`AtomicU32` / `AtomicU64`) with proper Acquire/Release ordering,
// and `MmapMut` owns the underlying OS mapping for the lifetime of `ShmemChannel`.
unsafe impl Send for ShmemChannel {}
unsafe impl Sync for ShmemChannel {}

/// Validates that an SHM file path is absolute, contains no `..` traversal, and has zero
/// symlinked ancestor directories (and if `must_exist_not_symlink`, target itself is not a symlink).
fn validate_safe_shm_path(path: &Path, check_target_symlink: bool) -> Result<(), ShmError> {
    if !path.is_absolute() {
        return Err(ShmError::UnsafePath("SHM path must be absolute".to_string()));
    }
    let mut prefix = PathBuf::new();
    let components: Vec<Component<'_>> = path.components().collect();
    if components.len() < 2 {
        return Err(ShmError::UnsafePath("SHM path cannot be filesystem root".to_string()));
    }
    for (idx, comp) in components.iter().enumerate() {
        if matches!(comp, Component::ParentDir) {
            return Err(ShmError::UnsafePath("SHM path must not contain '..'".to_string()));
        }
        prefix.push(comp.as_os_str());
        let is_last = idx + 1 == components.len();
        if is_last && !check_target_symlink {
            if let Ok(meta) = std::fs::symlink_metadata(&prefix)
                && meta.file_type().is_symlink()
            {
                return Err(ShmError::UnsafePath(
                    "SHM target must not be a symlink".to_string(),
                ));
            }
            continue;
        }
        if idx > 0 {
            let meta = std::fs::symlink_metadata(&prefix).map_err(|e| {
                ShmError::UnsafePath(format!("cannot stat SHM path component: {e}"))
            })?;
            if meta.file_type().is_symlink() {
                return Err(ShmError::UnsafePath(
                    "SHM path traverses a symlinked ancestor or target".to_string(),
                ));
            }
        }
    }
    Ok(())
}

/// Verifies an opened SHM file descriptor is a regular file owned by the current user
/// with no group/world write permissions (`mode & 0o022 == 0`).
fn validate_opened_shm_file(file: &File) -> Result<std::fs::Metadata, ShmError> {
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(ShmError::UnsafePath(
            "SHM target must be a regular file".to_string(),
        ));
    }
    #[cfg(unix)]
    {
        let mode = meta.mode() & 0o777;
        if (mode & 0o022) != 0 {
            return Err(ShmError::UnsafePath(format!(
                "SHM file permissions 0o{mode:03o} are group/world writable (require 0o600)"
            )));
        }
        // SAFETY: `geteuid` has no preconditions and never fails.
        let euid = unsafe { libc::geteuid() };
        if meta.uid() != euid {
            return Err(ShmError::UnsafePath(format!(
                "SHM file uid {} does not match current euid {euid}",
                meta.uid()
            )));
        }
    }
    Ok(meta)
}

impl ShmemChannel {
    /// Creates an anonymous in-memory `ANHF v2` region (ideal for single-process tests and headless mode).
    pub fn create_anonymous() -> Result<Self, ShmError> {
        let mut mmap = MmapMut::map_anon(SHMEM_TOTAL_BYTES)?;
        Self::init_layout(&mut mmap);
        Ok(Self { mmap, _file: None })
    }

    /// Creates or attaches to a file-backed / `/dev/shm` `ANHF v2` region (symlink-proof & owner-only `0o600`).
    pub fn create_or_open(path: &Path) -> Result<Self, ShmError> {
        validate_safe_shm_path(path, false)?;
        let mut opts = OpenOptions::new();
        opts.read(true).write(true).create(true).truncate(false);
        #[cfg(unix)]
        {
            opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        let file = opts.open(path)?;
        let meta = validate_opened_shm_file(&file)?;
        let need_init = meta.len() < SHMEM_TOTAL_BYTES as u64;
        if need_init {
            file.set_len(SHMEM_TOTAL_BYTES as u64)?;
        }
        // SAFETY: File length is guaranteed >= `SHMEM_TOTAL_BYTES` and mapping is page-aligned
        // (satisfies `align_of::<ShmemLayout>() == 64`).
        let mut mmap = unsafe { MmapMut::map_mut(&file)? };
        if need_init || mmap[0..4] == [0, 0, 0, 0] {
            Self::init_layout(&mut mmap);
        } else {
            Self::validate_layout(&mmap)?;
        }
        Ok(Self {
            mmap,
            _file: Some(file),
        })
    }

    /// Opens an existing initialized `ANHF v2` shared-memory file without re-initializing it
    /// (rejecting relative paths, symlinked ancestors/targets, non-owner or group/world-writable files).
    pub fn open_existing(path: &Path) -> Result<Self, ShmError> {
        validate_safe_shm_path(path, true)?;
        let mut opts = OpenOptions::new();
        opts.read(true).write(true);
        #[cfg(unix)]
        {
            opts.custom_flags(libc::O_NOFOLLOW);
        }
        let file = opts.open(path)?;
        let meta = validate_opened_shm_file(&file)?;
        let len = meta.len() as usize;
        if len < SHMEM_TOTAL_BYTES {
            return Err(ShmError::TooSmall(len));
        }
        // SAFETY: File length checked >= `SHMEM_TOTAL_BYTES` and OS mmap base is page-aligned.
        let mmap = unsafe { MmapMut::map_mut(&file)? };
        Self::validate_layout(&mmap)?;
        Ok(Self {
            mmap,
            _file: Some(file),
        })
    }

    fn init_layout(mmap: &mut MmapMut) {
        mmap.fill(0);
        assert_eq!(mmap.as_ptr() as usize % align_of::<ShmemLayout>(), 0);
        // SAFETY: `mmap` is zeroed, page-aligned (>= 64), and sized `SHMEM_TOTAL_BYTES`.
        let layout = unsafe { &mut *(mmap.as_mut_ptr() as *mut ShmemLayout) };
        layout.control.magic = SHM_MAGIC;
        layout.control.version = SHM_VERSION;
        layout.control.control_epoch.store(1, Ordering::Release);
        layout.control.safety_flags.store(0, Ordering::Release);
        layout.control.lease_state.store(LEASE_IDLE, Ordering::Release);
        layout.control.lease_target_pid.store(0, Ordering::Release);
        layout.control.active_capture_fps.store(0, Ordering::Release);
        layout.control.last_takeover_ns.store(0, Ordering::Release);
        layout.control.ring_head.store(0, Ordering::Release);
        layout.control.ring_tail.store(0, Ordering::Release);
        layout.control.takeover_tier.store(TAKEOVER_TIER_NONE, Ordering::Release);
        layout.control.capability_bits.store(0, Ordering::Release);
        layout.control.last_roi_hash.store(0, Ordering::Release);
    }

    fn validate_layout(mmap: &MmapMut) -> Result<(), ShmError> {
        if mmap.len() < SHMEM_TOTAL_BYTES {
            return Err(ShmError::TooSmall(mmap.len()));
        }
        // SAFETY: Length verified and mmap base is page-aligned (>= 64).
        let layout = unsafe { &*(mmap.as_ptr() as *const ShmemLayout) };
        if layout.control.magic != SHM_MAGIC {
            return Err(ShmError::InvalidMagic);
        }
        if layout.control.version != SHM_VERSION {
            return Err(ShmError::UnsupportedVersion(layout.control.version));
        }
        Ok(())
    }

    #[inline]
    fn layout(&self) -> &ShmemLayout {
        // SAFETY: Validated at construction time; lifetime tied to `&self`.
        unsafe { &*(self.mmap.as_ptr() as *const ShmemLayout) }
    }

    #[inline]
    pub fn control(&self) -> &ShmemControlPlane {
        &self.layout().control
    }

    /// Fast lock-free check for whether S0/S1 output is currently permitted.
    #[inline]
    pub fn is_safe_to_output(&self) -> bool {
        self.control().safety_flags.load(Ordering::Acquire) == 0
    }

    /// Reads the live `control_epoch` with Acquire ordering.
    #[inline]
    pub fn current_epoch(&self) -> u64 {
        self.control().control_epoch.load(Ordering::Acquire)
    }

    /// Reads the live `safety_flags` with Acquire ordering.
    #[inline]
    pub fn safety_flags(&self) -> u32 {
        self.control().safety_flags.load(Ordering::Acquire)
    }

    /// Atomically raises an emergency safety halt flag (`SAFETY_*`), bumps `control_epoch`,
    /// sets `lease_state = LEASE_REVOKED`, and records `last_takeover_ns`.
    pub fn trigger_estop(&self, flag: u32) -> EStopReceipt {
        let applied = if flag == 0 {
            SAFETY_TAKEOVER_ABORT
        } else {
            flag
        };
        let ctrl = self.control();
        let now_ns = monotonic_raw_ns();
        let prev_flags = ctrl.safety_flags.fetch_or(applied, Ordering::AcqRel);
        let new_epoch = ctrl.control_epoch.fetch_add(1, Ordering::AcqRel) + 1;
        let target_lease = if (applied & SAFETY_ANTICHEAT_HID_LOCKED) != 0 {
            ctrl.active_capture_fps.store(0, Ordering::Release);
            ctrl.lease_target_pid.store(0, Ordering::Release);
            LEASE_LOCKED_ANTICHEAT
        } else {
            LEASE_REVOKED_TAKEOVER
        };
        ctrl.lease_state.store(target_lease, Ordering::Release);
        ctrl.last_takeover_ns.store(now_ns, Ordering::Release);
        EStopReceipt {
            flag_applied: applied,
            safety_flags: prev_flags | applied,
            control_epoch: new_epoch,
            triggered_ns: now_ns,
        }
    }

    /// Clears specified safety flags and advances `control_epoch` so stale pre-pause commands cannot replay.
    pub fn clear_safety_flags(&self, mask: u32) -> u64 {
        let ctrl = self.control();
        ctrl.safety_flags.fetch_and(!mask, Ordering::AcqRel);
        if ctrl.safety_flags.load(Ordering::Acquire) == 0 {
            ctrl.lease_state.store(LEASE_ARMED, Ordering::Release);
        }
        ctrl.control_epoch.fetch_add(1, Ordering::AcqRel) + 1
    }

    /// Updates lease telemetry (`lease_state`, `lease_target_pid`, `active_capture_fps`).
    /// Fail-closed: refuses activating a lease while `SAFETY_ANTICHEAT_HID_LOCKED` or `SAFETY_TAKEOVER_ABORT` is raised.
    pub fn update_lease(&self, state: u32, target_pid: u32, capture_fps: u32) {
        let ctrl = self.control();
        let active_req = state == LEASE_ACTIVE_DESKTOP || state == LEASE_ACTIVE_GAME_REFLEX;
        let flags = ctrl.safety_flags.load(Ordering::Acquire);
        if active_req && (flags & (SAFETY_ANTICHEAT_HID_LOCKED | SAFETY_TAKEOVER_ABORT)) != 0 {
            return;
        }
        ctrl.lease_target_pid.store(target_pid, Ordering::Release);
        ctrl.active_capture_fps.store(capture_fps, Ordering::Release);
        ctrl.lease_state.store(state, Ordering::Release);
    }

    /// Strict pre-commit invariant gate:
    /// `cmd.epoch == control_epoch && safety_flags == 0 && pre_commit_roi_hash_matches`.
    #[inline]
    pub fn check_commit_gate(
        &self,
        cmd_epoch: u64,
        expected_roi_hash: u64,
        live_roi_hash: u64,
    ) -> Result<(), CommitRejectReason> {
        let ctrl = self.control();
        let flags = ctrl.safety_flags.load(Ordering::Acquire);
        if flags != 0 {
            return Err(CommitRejectReason::SafetyHalted { flags });
        }
        let live_epoch = ctrl.control_epoch.load(Ordering::Acquire);
        if cmd_epoch != live_epoch {
            return Err(CommitRejectReason::EpochMismatch {
                cmd_epoch,
                live_epoch,
            });
        }
        if !pre_commit_roi_hash_matches(expected_roi_hash, live_roi_hash) {
            return Err(CommitRejectReason::RoiHashMismatch {
                expected: expected_roi_hash,
                actual: live_roi_hash,
            });
        }
        Ok(())
    }

    /// Enqueues a binary `ActionCommandSlot` into the 64-slot ring if safe and epoch-current.
    pub fn enqueue_command(&self, slot: ActionCommandSlot) -> Result<u32, ShmError> {
        let ctrl = self.control();
        let flags = ctrl.safety_flags.load(Ordering::Acquire);
        if flags != 0 {
            return Err(ShmError::CommitRefused(CommitRejectReason::SafetyHalted {
                flags,
            }));
        }
        let live_epoch = ctrl.control_epoch.load(Ordering::Acquire);
        if slot.epoch != live_epoch {
            return Err(ShmError::CommitRefused(CommitRejectReason::EpochMismatch {
                cmd_epoch: slot.epoch,
                live_epoch,
            }));
        }

        let head = ctrl.ring_head.load(Ordering::Relaxed);
        let tail = ctrl.ring_tail.load(Ordering::Acquire);
        if head.wrapping_sub(tail) >= ACTION_RING_CAPACITY {
            return Err(ShmError::RingFull);
        }

        let idx = (head % ACTION_RING_CAPACITY) as usize;
        // SAFETY: Producer owns `slots[idx]` until `ring_head` is published with `Release`.
        // `mmap` is exclusively backed by `MmapMut` and slot index is bounds-checked `< 64`.
        unsafe {
            let ring_ptr = (self.mmap.as_ptr() as *mut ShmemLayout)
                .cast::<u8>()
                .add(size_of::<ShmemControlPlane>())
                .cast::<ActionCommandSlot>();
            std::ptr::write_volatile(ring_ptr.add(idx), slot);
        }
        let next_head = head.wrapping_add(1);
        ctrl.ring_head.store(next_head, Ordering::Release);
        Ok(idx as u32)
    }

    /// Pops and validates the next command against `control_epoch`, `safety_flags == 0`,
    /// and `pre_commit_roi_hash_matches(slot.expected_roi_hash, live_roi_hash)`.
    /// On success, records `last_commit_ns` and returns `Ok(Some(slot))`.
    pub fn try_commit_next(
        &self,
        live_roi_hash: u64,
    ) -> Result<Option<ActionCommandSlot>, CommitRejectReason> {
        let ctrl = self.control();
        let tail = ctrl.ring_tail.load(Ordering::Relaxed);
        let head = ctrl.ring_head.load(Ordering::Acquire);
        if tail == head {
            return Ok(None);
        }

        let idx = (tail % ACTION_RING_CAPACITY) as usize;
        // SAFETY: Slot at `idx` was published before `ring_head` advanced with `Release`.
        let mut slot = unsafe {
            let ring_ptr = (self.mmap.as_ptr() as *const ShmemLayout)
                .cast::<u8>()
                .add(size_of::<ShmemControlPlane>())
                .cast::<ActionCommandSlot>();
            std::ptr::read_volatile(ring_ptr.add(idx))
        };
        // Always consume the slot so stale/aborted commands never block subsequent valid ones.
        ctrl.ring_tail.store(tail.wrapping_add(1), Ordering::Release);

        let now_ns = monotonic_raw_ns();
        let write_slot_receipt = |base_slot: ActionCommandSlot, status: u32, completed_ns: u64| {
            // SAFETY: Consumer holds ownership of `slots[idx]` to stamp receipt status & timestamp.
            unsafe {
                let ring_ptr = (self.mmap.as_ptr() as *mut ShmemLayout)
                    .cast::<u8>()
                    .add(size_of::<ShmemControlPlane>())
                    .cast::<ActionCommandSlot>();
                let mut updated = base_slot;
                updated.status = status;
                updated.completed_ns = completed_ns;
                std::ptr::write_volatile(ring_ptr.add(idx), updated);
            }
        };

        if let Err(reason) = self.check_commit_gate(slot.epoch, slot.expected_roi_hash, live_roi_hash)
        {
            let status = match reason {
                CommitRejectReason::SafetyHalted { flags } => {
                    if (flags & SAFETY_ANTICHEAT_HID_LOCKED) != 0 {
                        SLOT_STATUS_ABORTED_ANTICHEAT
                    } else if (flags & SAFETY_MODAL_GUARD_PAUSE) != 0 {
                        SLOT_STATUS_ABORTED_MODAL
                    } else {
                        SLOT_STATUS_ABORTED_SAFETY
                    }
                }
                CommitRejectReason::EpochMismatch { .. } => SLOT_STATUS_ABORTED_EPOCH,
                CommitRejectReason::RoiHashMismatch { .. } => SLOT_STATUS_ABORTED_ROI_MISMATCH,
            };
            write_slot_receipt(slot, status, now_ns);
            return Err(reason);
        }

        slot.status = SLOT_STATUS_COMMITTED;
        slot.completed_ns = now_ns;
        write_slot_receipt(slot, SLOT_STATUS_COMMITTED, now_ns);
        ctrl.last_roi_hash.store(live_roi_hash, Ordering::Release);
        Ok(Some(slot))
    }

    /// Direct hot-path verification + commit timestamping without ring round-trip.
    #[inline]
    pub fn verify_and_commit_direct(
        &self,
        cmd_epoch: u64,
        expected_roi_hash: u64,
        live_roi_hash: u64,
    ) -> Result<u64, CommitRejectReason> {
        self.check_commit_gate(cmd_epoch, expected_roi_hash, live_roi_hash)?;
        let ts = monotonic_raw_ns();
        self.control()
            .last_roi_hash
            .store(live_roi_hash, Ordering::Release);
        Ok(ts)
    }

    /// Captures a consistent telemetry snapshot of the 64-byte control plane.
    pub fn status_snapshot(&self) -> ShmStatusSnapshot {
        let ctrl = self.control();
        let flags = ctrl.safety_flags.load(Ordering::Acquire);
        let head = ctrl.ring_head.load(Ordering::Acquire);
        let tail = ctrl.ring_tail.load(Ordering::Acquire);
        ShmStatusSnapshot {
            magic: String::from_utf8_lossy(&ctrl.magic).into_owned(),
            version: ctrl.version,
            control_plane_bytes: size_of::<ShmemControlPlane>(),
            total_region_bytes: SHMEM_TOTAL_BYTES,
            control_epoch: ctrl.control_epoch.load(Ordering::Acquire),
            safety_flags: flags,
            takeover_abort: (flags & SAFETY_TAKEOVER_ABORT) != 0,
            anticheat_hid_locked: (flags & SAFETY_ANTICHEAT_HID_LOCKED) != 0,
            modal_guard_pause: (flags & SAFETY_MODAL_GUARD_PAUSE) != 0,
            voice_pause: (flags & SAFETY_VOICE_PAUSE) != 0,
            lease_state: ctrl.lease_state.load(Ordering::Acquire),
            lease_target_pid: ctrl.lease_target_pid.load(Ordering::Acquire),
            active_capture_fps: ctrl.active_capture_fps.load(Ordering::Acquire),
            last_takeover_ns: ctrl.last_takeover_ns.load(Ordering::Acquire),
            ring_head: head,
            ring_tail: tail,
            ring_capacity: ACTION_RING_CAPACITY,
            ring_pending: head.wrapping_sub(tail),
            takeover_tier: ctrl.takeover_tier.load(Ordering::Acquire),
            capability_bits: ctrl.capability_bits.load(Ordering::Acquire),
            last_roi_hash: ctrl.last_roi_hash.load(Ordering::Acquire),
            monotonic_raw_ns: monotonic_raw_ns(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    };
    use std::thread;

    fn canonical_temp_dir() -> PathBuf {
        std::fs::canonicalize(std::env::temp_dir()).unwrap_or_else(|_| std::env::temp_dir())
    }

    #[test]
    fn control_plane_is_exact_64_bytes_aligned() {
        assert_eq!(size_of::<ShmemControlPlane>(), 64);
        assert_eq!(align_of::<ShmemControlPlane>(), 64);
        assert_eq!(size_of::<ActionCommandSlot>(), 64);
        assert_eq!(size_of::<ActionCommandRing>(), 4096);
        assert_eq!(SHMEM_TOTAL_BYTES, 4160);
    }

    #[test]
    fn monotonic_raw_ns_is_nonzero_and_nondecreasing() {
        let t0 = monotonic_raw_ns();
        let t1 = monotonic_raw_ns();
        assert!(t0 > 0);
        assert!(t1 >= t0);
    }

    #[test]
    fn file_backed_mmap_ring_enforces_epoch_safety_and_roi_hash() {
        let path = canonical_temp_dir().join(format!(
            "astra_reflex_shm_test_{}_{}.bin",
            std::process::id(),
            monotonic_raw_ns()
        ));
        let producer = ShmemChannel::create_or_open(&path).expect("create shm");
        let consumer = ShmemChannel::open_existing(&path).expect("attach shm");

        let epoch = producer.current_epoch();
        let roi_hash = 0xCAFE_BABE_1234_5678u64;

        let slot = ActionCommandSlot {
            epoch,
            expected_roi_hash: roi_hash,
            enqueued_ns: monotonic_raw_ns(),
            seq: 1,
            opcode: SLOT_OPCODE_KEY_TAP,
            button_or_keycode: ACTION_CODE_JUMP,
            status: SLOT_STATUS_QUEUED,
            ..Default::default()
        };
        producer.enqueue_command(slot).expect("enqueue valid slot");

        // Mismatched ROI hash must fail closed.
        let bad_hash = consumer.try_commit_next(roi_hash ^ 1);
        assert_eq!(
            bad_hash,
            Err(CommitRejectReason::RoiHashMismatch {
                expected: roi_hash,
                actual: roi_hash ^ 1
            })
        );

        // Matching epoch + safety_flags == 0 + ROI hash must commit cleanly.
        producer.enqueue_command(slot).expect("re-enqueue");
        let committed = consumer
            .try_commit_next(roi_hash)
            .expect("commit valid")
            .expect("slot present");
        assert_eq!(committed.button_or_keycode, ACTION_CODE_JUMP);
        assert_eq!(committed.status, SLOT_STATUS_COMMITTED);
        assert!(committed.completed_ns > 0);
        assert_eq!(consumer.status_snapshot().last_roi_hash, roi_hash);

        // Enqueue then bump epoch via estop -> consumer must refuse with SafetyHalted.
        producer.enqueue_command(slot).expect("enqueue before estop");
        let receipt = producer.trigger_estop(SAFETY_TAKEOVER_ABORT);
        assert_eq!(receipt.control_epoch, epoch + 1);
        let rejected = consumer.try_commit_next(roi_hash);
        assert_eq!(
            rejected,
            Err(CommitRejectReason::SafetyHalted {
                flags: SAFETY_TAKEOVER_ABORT
            })
        );

        let _ = std::fs::remove_file(&path);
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

    #[cfg(unix)]
    #[test]
    fn rejects_relative_symlinked_and_world_writable_shm_paths() {
        use std::os::unix::fs::{PermissionsExt, symlink};

        assert!(matches!(
            ShmemChannel::create_or_open(Path::new("relative_shm.bin")),
            Err(ShmError::UnsafePath(_))
        ));

        let base = canonical_temp_dir().join(format!(
            "astra_reflex_shm_sec_{}_{}",
            std::process::id(),
            monotonic_raw_ns()
        ));
        let real_dir = base.join("real");
        let link_dir = base.join("sym");
        std::fs::create_dir_all(&real_dir).expect("create real dir");
        symlink(&real_dir, &link_dir).expect("create symlinked ancestor");

        let via_sym = link_dir.join("shm.bin");
        assert!(matches!(
            ShmemChannel::create_or_open(&via_sym),
            Err(ShmError::UnsafePath(_))
        ));

        let good_file = real_dir.join("shm_good.bin");
        let ch = ShmemChannel::create_or_open(&good_file).expect("valid 0600 shm file");
        drop(ch);

        // Chmod 0666 -> must be rejected by both create_or_open and open_existing
        std::fs::set_permissions(&good_file, std::fs::Permissions::from_mode(0o666))
            .expect("chmod 0666");
        assert!(matches!(
            ShmemChannel::open_existing(&good_file),
            Err(ShmError::UnsafePath(_))
        ));
        assert!(matches!(
            ShmemChannel::create_or_open(&good_file),
            Err(ShmError::UnsafePath(_))
        ));

        let _ = std::fs::remove_dir_all(&base);
    }
}
