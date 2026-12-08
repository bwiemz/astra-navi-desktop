//! Live WebAssembly worker supervisor, zero-preopen Wasmtime argument builder, scrubbed child
//! environment builder, and `< 100 ms` `ActiveWorkerRegistry` abort coordinator.

use std::collections::BTreeMap;
use std::env;
use std::io::Write;
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use crate::metering::{DualMeteringState, StoreLimits};

pub const REVOCATION_SIGTERM_GRACE_MS: u64 = 15;
pub const REVOCATION_REAP_LIMIT_MS: u64 = 45;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WasiTarget {
    Wasi02,
    Wasi03,
}

impl WasiTarget {
    pub fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim() {
            "wasi-0.2" => Ok(WasiTarget::Wasi02),
            "wasi-0.3" => Ok(WasiTarget::Wasi03),
            other => Err(format!(
                "Unsupported wasiTarget \"{other}\" (expected \"wasi-0.2\" or \"wasi-0.3\")."
            )),
        }
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            WasiTarget::Wasi02 => "wasi-0.2",
            WasiTarget::Wasi03 => "wasi-0.3",
        }
    }
}

/// Builds a minimal scrubbed host environment for spawning `wasmtime`.
/// Never passes auth tokens, secrets, or dynamic loader injection variables (`LD_*`, `DYLD_*`).
pub fn build_scrubbed_child_env() -> Vec<(String, String)> {
    let mut out = Vec::new();
    #[cfg(windows)]
    {
        for key in ["SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "PATHEXT"] {
            if let Ok(val) = env::var(key) {
                if !val.is_empty() && !val.starts_with("\\\\") {
                    out.push((key.to_string(), val));
                }
            }
        }
        out.push(("NoDefaultCurrentDirectoryInExePath".to_string(), "1".to_string()));
    }
    #[cfg(not(windows))]
    {
        out.push(("PATH".to_string(), "/usr/local/bin:/usr/bin:/bin".to_string()));
        out.push(("LANG".to_string(), "C.UTF-8".to_string()));
        out.push(("LC_ALL".to_string(), "C.UTF-8".to_string()));
        if let Ok(tmp) = env::var("TMPDIR") {
            if tmp.starts_with('/') && !tmp.bytes().any(|b| b < 0x20 || b == 0x7f) {
                out.push(("TMPDIR".to_string(), tmp));
            }
        }
    }
    out
}

/// Builds fail-closed `wasmtime run` arguments with ZERO raw `--dir` preopens, zero ambient
/// networking/env/config/keyvalue, and deterministic fuel/memory/timeout/handle caps.
pub fn build_wasmtime_run_args(
    module_path: &Path,
    limits: &StoreLimits,
    wasi_target: WasiTarget,
    host_owned_precompiled: bool,
    requested_preopens_count: usize,
) -> Result<Vec<String>, String> {
    if requested_preopens_count > 0 {
        return Err(
            "Refused unsafe --dir preopen: raw directory preopens are unconditionally disabled; all workspace reads and writes must use host-mediated VFS."
                .to_string(),
        );
    }

    let enable_p3 = wasi_target == WasiTarget::Wasi03;
    let mut args = vec![
        "run".to_string(),
        "-C".to_string(),
        "cache=n".to_string(),
        "-S".to_string(),
        "cli=y".to_string(),
        "-S".to_string(),
        if enable_p3 { "p3=y" } else { "p3=n" }.to_string(),
        "-S".to_string(),
        "inherit-env=n".to_string(),
        "-S".to_string(),
        "inherit-network=n".to_string(),
        "-S".to_string(),
        "allow-ip-name-lookup=n".to_string(),
        "-S".to_string(),
        "tcp=n".to_string(),
        "-S".to_string(),
        "udp=n".to_string(),
        "-S".to_string(),
        "http=n".to_string(),
        "-S".to_string(),
        "tls=n".to_string(),
        "-S".to_string(),
        "nn=n".to_string(),
        "-S".to_string(),
        "config=n".to_string(),
        "-S".to_string(),
        "keyvalue=n".to_string(),
        "-S".to_string(),
        format!("max-resources={}", limits.max_resources),
        "-S".to_string(),
        "max-io-size=2097152".to_string(),
        "-S".to_string(),
        format!("max-component-handles={}", limits.max_component_handles),
        "-W".to_string(),
        "component-model=y".to_string(),
        "-W".to_string(),
        if enable_p3 {
            "component-model-async=y"
        } else {
            "component-model-async=n"
        }
        .to_string(),
        "-W".to_string(),
        format!("fuel={}", limits.fuel),
        "-W".to_string(),
        format!("max-memory-size={}", limits.memory_bytes),
        "-W".to_string(),
        format!("max-wasm-stack={}", limits.max_wasm_stack_bytes),
        "-W".to_string(),
        format!("max-instances={}", limits.max_instances),
        "-W".to_string(),
        format!("max-tables={}", limits.max_tables),
        "-W".to_string(),
        format!("max-memories={}", limits.max_memories),
        "-W".to_string(),
        "trap-on-grow-failure=y".to_string(),
        "-W".to_string(),
        format!("timeout={}ms", limits.timeout_ms),
    ];

    if host_owned_precompiled {
        args.push("--allow-precompiled".to_string());
    }

    args.push("--".to_string());
    args.push(module_path.to_string_lossy().to_string());
    Ok(args)
}

/// Probes `wasmtime --version` cleanly via `Command` with scrubbed env (zero shell).
pub fn probe_wasmtime_version(wasmtime_bin: &Path) -> Result<String, String> {
    let mut cmd = Command::new(wasmtime_bin);
    cmd.env_clear();
    for (k, v) in build_scrubbed_child_env() {
        cmd.env(k, v);
    }
    cmd.arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let output = cmd
        .output()
        .map_err(|e| format!("Failed executing wasmtime --version: {e}"))?;
    if !output.status.success() {
        return Err(format!(
            "wasmtime --version exited with status {:?}",
            output.status.code()
        ));
    }
    let text = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    parse_wasmtime_semver(&text)
        .ok_or_else(|| format!("Could not parse wasmtime version from: {}", text.trim()))
}

pub fn parse_wasmtime_semver(output: &str) -> Option<String> {
    for token in output.split_whitespace() {
        let clean = token.trim_start_matches('v');
        let mut parts = clean.split('.');
        let (Some(maj_s), Some(min_s), Some(pat_s)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let (Ok(major), Ok(minor)) = (maj_s.parse::<u32>(), min_s.parse::<u32>()) else {
            continue;
        };
        let patch_digits: String = pat_s
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect();
        if patch_digits.is_empty() {
            continue;
        }
        if let Ok(patch) = patch_digits.parse::<u32>() {
            return Some(format!("{major}.{minor}.{patch}"));
        }
    }
    None
}

pub struct ActiveWorkerHandle {
    pub run_id: String,
    pub plugin_id: String,
    pub publisher_key_id: Option<String>,
    pub pid: u32,
    pub exited: Arc<AtomicBool>,
    pub aborted: Arc<AtomicBool>,
    pub metering: Arc<DualMeteringState>,
    pub stdin: Arc<Mutex<Option<ChildStdin>>>,
    pub child: Arc<Mutex<Option<Child>>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AbortReport {
    pub matched: usize,
    pub killed: usize,
    pub elapsed_ms: u64,
    pub plugin_ids: Vec<String>,
}

#[derive(Default)]
pub struct ActiveWorkerRegistry {
    workers: Mutex<BTreeMap<String, Arc<ActiveWorkerHandle>>>,
}

impl ActiveWorkerRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&self, handle: Arc<ActiveWorkerHandle>) {
        if let Ok(mut guard) = self.workers.lock() {
            guard.insert(handle.run_id.clone(), handle);
        }
    }

    pub fn unregister(&self, run_id: &str) {
        if let Ok(mut guard) = self.workers.lock() {
            guard.remove(run_id);
        }
    }

    pub fn active_count(&self) -> usize {
        self.workers.lock().map(|g| g.len()).unwrap_or(0)
    }

    pub fn get(&self, run_id: &str) -> Option<Arc<ActiveWorkerHandle>> {
        self.workers.lock().ok()?.get(run_id).cloned()
    }

    pub fn write_guest_line(&self, run_id: &str, line: &str) -> Result<(), String> {
        let handle = self
            .get(run_id)
            .ok_or_else(|| format!("No active WASM worker for runId \"{run_id}\"."))?;
        let mut guard = handle
            .stdin
            .lock()
            .map_err(|_| "Worker stdin lock poisoned.".to_string())?;
        if let Some(ref mut stdin) = *guard {
            stdin
                .write_all(line.as_bytes())
                .and_then(|()| stdin.write_all(b"\n"))
                .and_then(|()| stdin.flush())
                .map_err(|e| format!("Failed writing host reply to guest stdin: {e}"))?;
            Ok(())
        } else {
            Err(format!("Guest stdin already closed for runId \"{run_id}\"."))
        }
    }

    /// Terminates every worker matching the predicate in `< 100 ms` (revocation / `handsOff` / `GameMode`).
    pub fn abort_matching<F>(&self, predicate: F) -> AbortReport
    where
        F: Fn(&ActiveWorkerHandle) -> bool,
    {
        let started = Instant::now();
        let matches: Vec<Arc<ActiveWorkerHandle>> = {
            let guard = match self.workers.lock() {
                Ok(g) => g,
                Err(_) => {
                    return AbortReport {
                        matched: 0,
                        killed: 0,
                        elapsed_ms: 0,
                        plugin_ids: Vec::new(),
                    };
                }
            };
            guard
                .values()
                .filter(|h| predicate(h))
                .cloned()
                .collect()
        };

        if matches.is_empty() {
            return AbortReport {
                matched: 0,
                killed: 0,
                elapsed_ms: started.elapsed().as_millis() as u64,
                plugin_ids: Vec::new(),
            };
        }

        let mut plugin_ids = Vec::new();
        for h in &matches {
            if !plugin_ids.contains(&h.plugin_id) {
                plugin_ids.push(h.plugin_id.clone());
            }
            h.aborted.store(true, Ordering::Release);
            h.metering.trigger_abort();
            // Drop stdin immediately so guests blocked on read_line unblock right away.
            if let Ok(mut stdin_guard) = h.stdin.lock() {
                let _ = stdin_guard.take();
            }
            signal_term_if_unix(h.pid);
        }

        // Fast grace period for SIGTERM before escalating to immediate SIGKILL.
        let grace_deadline = Instant::now() + Duration::from_millis(REVOCATION_SIGTERM_GRACE_MS);
        while Instant::now() < grace_deadline {
            if matches.iter().all(|h| h.exited.load(Ordering::Acquire)) {
                break;
            }
            thread::sleep(Duration::from_millis(1));
        }

        let mut killed = 0usize;
        for h in &matches {
            if !h.exited.load(Ordering::Acquire) {
                force_kill_worker(h);
            }
            let reap_deadline = Instant::now() + Duration::from_millis(REVOCATION_REAP_LIMIT_MS);
            while !h.exited.load(Ordering::Acquire) && Instant::now() < reap_deadline {
                if let Ok(mut cg) = h.child.try_lock() {
                    if let Some(ref mut c) = *cg {
                        if matches!(c.try_wait(), Ok(Some(_))) {
                            h.exited.store(true, Ordering::Release);
                            break;
                        }
                    }
                }
                thread::sleep(Duration::from_millis(1));
            }
            if h.exited.load(Ordering::Acquire) || h.aborted.load(Ordering::Acquire) {
                killed += 1;
            }
            self.unregister(&h.run_id);
        }

        AbortReport {
            matched: matches.len(),
            killed,
            elapsed_ms: started.elapsed().as_millis() as u64,
            plugin_ids,
        }
    }

    pub fn abort_by_run_id(&self, run_id: &str) -> AbortReport {
        self.abort_matching(|h| h.run_id == run_id)
    }

    pub fn abort_by_plugin_id(&self, plugin_id: &str) -> AbortReport {
        self.abort_matching(|h| h.plugin_id == plugin_id)
    }

    pub fn abort_by_publisher_key(&self, key_id: &str) -> AbortReport {
        self.abort_matching(|h| h.publisher_key_id.as_deref() == Some(key_id))
    }

    pub fn abort_all(&self) -> AbortReport {
        self.abort_matching(|_| true)
    }
}

#[cfg(unix)]
fn signal_term_if_unix(pid: u32) {
    if pid == 0 || pid > (i32::MAX as u32) {
        return;
    }
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    unsafe {
        let _ = kill(pid as i32, 15 /* SIGTERM */);
    }
}

#[cfg(not(unix))]
fn signal_term_if_unix(_pid: u32) {}

fn force_kill_worker(handle: &ActiveWorkerHandle) {
    #[cfg(unix)]
    {
        if handle.pid > 0 && handle.pid <= (i32::MAX as u32) {
            extern "C" {
                fn kill(pid: i32, sig: i32) -> i32;
            }
            unsafe {
                let _ = kill(handle.pid as i32, 9 /* SIGKILL */);
            }
        }
    }
    if let Ok(mut guard) = handle.child.try_lock() {
        if let Some(ref mut child) = *guard {
            let _ = child.kill();
        }
    }
}
