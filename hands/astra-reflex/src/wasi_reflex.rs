//! Tier-B Synchronous WASI-0.3 Reflex Micro-Controller host executing real local `wasmtime 51.0.1`
//! with fail-closed zero-FS / zero-net / zero-HID sandbox flags, strict `50_000` fuel metering,
//! `4 MiB` linear memory ceiling (`trap-on-grow-failure=y`), and `.wasm` -> `.cwasm` AOT precompilation.

use std::env;
use std::fs::{DirBuilder, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Instant;

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::reflex_graph::{ActionDsl, TunableParamsSnapshot};
use crate::shm::monotonic_raw_ns;

pub const TIER_B_FUEL_LIMIT: u64 = 50_000;
pub const TIER_B_MAX_MEMORY_BYTES: u64 = 4_194_304; // 4 MiB
pub const MAX_WASM_MODULE_BYTES: usize = 4 * 1024 * 1024; // 4 MiB hard input cap

#[derive(Debug, Error)]
pub enum WasiReflexError {
    #[error("wasmtime executable not found (checked WASMTIME_BIN, ~/.local/bin/wasmtime, PATH)")]
    WasmtimeNotFound,
    #[error("failed to execute wasmtime: {0}")]
    ProcessIo(#[from] std::io::Error),
    #[error("invalid WASM binary: {0}")]
    InvalidWasm(String),
    #[error("sandbox policy rejected WASM imports (zero FS/net/HID allowed): {imports:?}")]
    ForbiddenImports { imports: Vec<String> },
    #[error("wasmtime compile failed: {0}")]
    CompileFailed(String),
    #[error("wasmtime output parse error: {0}")]
    ParseOutput(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WasmtimeHealthInfo {
    pub found: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub fuel_limit: u64,
    pub max_memory_bytes: u64,
    pub zero_dir_preopens: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WasiTrapKind {
    FuelExhausted,
    MemoryLimitExceeded,
    ForbiddenImportDenied,
    OtherTrap,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WasiTickOutcome {
    pub ok: bool,
    pub action: ActionDsl,
    pub action_dsl: String,
    pub action_code: u32,
    pub precompiled: bool,
    pub wall_ms: f64,
    pub trap_kind: Option<WasiTrapKind>,
    pub stderr: String,
}

/// Locates real local `wasmtime` without hardcoding user-specific paths in the binary.
pub fn locate_wasmtime_binary() -> Option<PathBuf> {
    if let Ok(explicit) = env::var("WASMTIME_BIN") {
        let p = PathBuf::from(explicit.trim());
        if p.is_file() {
            return Some(p);
        }
    }
    if let Ok(home) = env::var("HOME") {
        for rel in [".local/bin/wasmtime", ".wasmtime/bin/wasmtime"] {
            let p = Path::new(&home).join(rel);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Ok(path_var) = env::var("PATH") {
        for dir in env::split_paths(&path_var) {
            let candidate = dir.join("wasmtime");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// Minimal scrubbed child environment passed to `wasmtime` (zero tokens, zero `LD_*`).
pub fn build_scrubbed_wasmtime_env() -> Vec<(String, String)> {
    let mut env_pairs = vec![
        ("PATH".to_string(), "/usr/local/bin:/usr/bin:/bin".to_string()),
        ("LANG".to_string(), "C.UTF-8".to_string()),
        ("LC_ALL".to_string(), "C.UTF-8".to_string()),
    ];
    if let Ok(tmp) = env::var("TMPDIR")
        && tmp.starts_with('/')
        && !tmp.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        env_pairs.push(("TMPDIR".to_string(), tmp));
    }
    env_pairs
}

/// Builds the exact fail-closed `wasmtime 51.0.1` sandbox CLI arguments for Tier-B reflex execution.
/// Strictly ZERO `--dir` preopens, ZERO networking, ZERO env inheritance.
pub fn build_wasmtime_reflex_run_args(
    module_path: &Path,
    precompiled: bool,
    invoke_fn: &str,
    fn_args: &[i32],
) -> Vec<String> {
    let mut args = vec![
        "run".to_string(),
        "-S".to_string(),
        "p3=y".to_string(),
        "-W".to_string(),
        "component-model=y".to_string(),
        "-W".to_string(),
        "component-model-async=y".to_string(),
        "-W".to_string(),
        format!("fuel={TIER_B_FUEL_LIMIT}"),
        "-W".to_string(),
        format!("max-memory-size={TIER_B_MAX_MEMORY_BYTES}"),
        "-W".to_string(),
        "trap-on-grow-failure=y".to_string(),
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
    ];
    if precompiled {
        args.push("--allow-precompiled".to_string());
    }
    args.push("--invoke".to_string());
    args.push(invoke_fn.to_string());
    args.push(module_path.to_string_lossy().into_owned());
    for v in fn_args {
        args.push(v.to_string());
    }
    args
}

/// Probes local `wasmtime` version cleanly via `Command` (zero shell).
pub fn probe_wasmtime_health() -> WasmtimeHealthInfo {
    let Some(bin) = locate_wasmtime_binary() else {
        return WasmtimeHealthInfo {
            found: false,
            binary_path: None,
            version: None,
            fuel_limit: TIER_B_FUEL_LIMIT,
            max_memory_bytes: TIER_B_MAX_MEMORY_BYTES,
            zero_dir_preopens: true,
        };
    };

    let mut cmd = Command::new(&bin);
    cmd.env_clear();
    for (k, v) in build_scrubbed_wasmtime_env() {
        cmd.env(k, v);
    }
    let version = cmd
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());

    WasmtimeHealthInfo {
        found: true,
        binary_path: Some(bin.display().to_string()),
        version,
        fuel_limit: TIER_B_FUEL_LIMIT,
        max_memory_bytes: TIER_B_MAX_MEMORY_BYTES,
        zero_dir_preopens: true,
    }
}

/// Parses a core WebAssembly v1 module's Import Section (section id 2) to list all `(module, name)` imports.
/// Fail-closed: rejects oversized payloads (`> 4 MiB`), WASM Component Model binaries (`\0asm\x0d...`),
/// and non-core section IDs (`> 12`).
pub fn inspect_wasm_imports(wasm: &[u8]) -> Result<Vec<(String, String)>, WasiReflexError> {
    if wasm.len() > MAX_WASM_MODULE_BYTES {
        return Err(WasiReflexError::InvalidWasm(format!(
            "WASM payload exceeds {} byte limit (got {} bytes)",
            MAX_WASM_MODULE_BYTES,
            wasm.len()
        )));
    }
    if wasm.len() < 8 || &wasm[0..4] != b"\x00asm" {
        return Err(WasiReflexError::InvalidWasm(
            "missing \\0asm magic header".to_string(),
        ));
    }
    if wasm[4..8] != [0x01, 0x00, 0x00, 0x00] {
        return Err(WasiReflexError::InvalidWasm(format!(
            "unsupported WASM binary version {:?} (only core WebAssembly v1 modules are permitted; component binaries rejected fail-closed)",
            &wasm[4..8]
        )));
    }
    let mut pos = 8usize;
    let mut imports = Vec::new();

    while pos < wasm.len() {
        let section_id = wasm[pos];
        pos += 1;
        if section_id > 12 {
            return Err(WasiReflexError::InvalidWasm(format!(
                "unsupported non-core WASM section id 0x{section_id:02x}"
            )));
        }
        let sec_len = read_uleb128(wasm, &mut pos)? as usize;
        if pos + sec_len > wasm.len() {
            return Err(WasiReflexError::InvalidWasm(
                "truncated WASM section".to_string(),
            ));
        }
        let sec_end = pos + sec_len;
        if section_id == 2 {
            let count = read_uleb128(wasm, &mut pos)?;
            for _ in 0..count {
                let module = read_wasm_string(wasm, &mut pos)?;
                let field = read_wasm_string(wasm, &mut pos)?;
                if pos >= sec_end {
                    return Err(WasiReflexError::InvalidWasm(
                        "truncated import descriptor".to_string(),
                    ));
                }
                let kind = wasm[pos];
                pos += 1;
                match kind {
                    0x00 => {
                        let _type_idx = read_uleb128(wasm, &mut pos)?;
                    }
                    0x01 => {
                        pos += 1; // elemtype
                        skip_limits(wasm, &mut pos)?;
                    }
                    0x02 => {
                        skip_limits(wasm, &mut pos)?;
                    }
                    0x03 => {
                        pos += 2; // valtype + mutability
                    }
                    other => {
                        return Err(WasiReflexError::InvalidWasm(format!(
                            "unknown import kind 0x{other:02x}"
                        )));
                    }
                }
                imports.push((module, field));
            }
        }
        pos = sec_end;
    }

    Ok(imports)
}

fn read_uleb128(buf: &[u8], pos: &mut usize) -> Result<u32, WasiReflexError> {
    let mut result = 0u32;
    let mut shift = 0u32;
    loop {
        if *pos >= buf.len() || shift >= 35 {
            return Err(WasiReflexError::InvalidWasm(
                "malformed ULEB128 integer".to_string(),
            ));
        }
        let byte = buf[*pos];
        *pos += 1;
        result |= ((byte & 0x7f) as u32) << shift;
        if (byte & 0x80) == 0 {
            return Ok(result);
        }
        shift += 7;
    }
}

fn read_wasm_string(buf: &[u8], pos: &mut usize) -> Result<String, WasiReflexError> {
    let len = read_uleb128(buf, pos)? as usize;
    if *pos + len > buf.len() {
        return Err(WasiReflexError::InvalidWasm(
            "truncated WASM string".to_string(),
        ));
    }
    let s = std::str::from_utf8(&buf[*pos..*pos + len])
        .map_err(|_| WasiReflexError::InvalidWasm("non-UTF8 WASM string".to_string()))?
        .to_string();
    *pos += len;
    Ok(s)
}

fn skip_limits(buf: &[u8], pos: &mut usize) -> Result<(), WasiReflexError> {
    if *pos >= buf.len() {
        return Err(WasiReflexError::InvalidWasm("truncated limits".to_string()));
    }
    let flags = buf[*pos];
    *pos += 1;
    let _min = read_uleb128(buf, pos)?;
    if (flags & 0x01) != 0 {
        let _max = read_uleb128(buf, pos)?;
    }
    Ok(())
}

/// Validates that a Tier-B reflex WASM module declares ZERO imports (matching `wit/astra-reflex.wit`).
pub fn enforce_zero_imports(wasm: &[u8]) -> Result<(), WasiReflexError> {
    let imports = inspect_wasm_imports(wasm)?;
    if !imports.is_empty() {
        let formatted = imports
            .into_iter()
            .map(|(m, f)| format!("{m}::{f}"))
            .collect();
        return Err(WasiReflexError::ForbiddenImports { imports: formatted });
    }
    Ok(())
}

/// Host wrapper around real local `wasmtime 51.0.1` supporting both direct `.wasm`
/// and precompiled `.cwasm` warm execution.
pub struct WasiReflexHost {
    wasmtime_bin: PathBuf,
}

impl WasiReflexHost {
    pub fn discover() -> Result<Self, WasiReflexError> {
        let wasmtime_bin = locate_wasmtime_binary().ok_or(WasiReflexError::WasmtimeNotFound)?;
        Ok(Self { wasmtime_bin })
    }

    pub fn binary_path(&self) -> &Path {
        &self.wasmtime_bin
    }

    /// Precompiles a `.wasm` module into a host-native `.cwasm` artifact with fuel instrumentation enabled.
    pub fn compile_to_cwasm(&self, wasm_path: &Path, cwasm_path: &Path) -> Result<(), WasiReflexError> {
        let mut cmd = Command::new(&self.wasmtime_bin);
        cmd.env_clear();
        for (k, v) in build_scrubbed_wasmtime_env() {
            cmd.env(k, v);
        }
        let output = cmd
            .args([
                "compile",
                "-W",
                "component-model=y",
                "-W",
                "component-model-async=y",
                "-W",
                &format!("fuel={TIER_B_FUEL_LIMIT}"),
                "-o",
            ])
            .arg(cwasm_path)
            .arg(wasm_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()?;

        if !output.status.success() {
            return Err(WasiReflexError::CompileFailed(
                String::from_utf8_lossy(&output.stderr).trim().to_string(),
            ));
        }
        Ok(())
    }

    /// Executes a `.wasm` or precompiled `.cwasm` module's exported `tick` function under the
    /// exact fail-closed WASI-0.3 sandbox flags.
    pub fn run_module_tick(
        &self,
        module_path: &Path,
        precompiled: bool,
        invoke_fn: &str,
        fn_args: &[i32],
    ) -> Result<WasiTickOutcome, WasiReflexError> {
        let args = build_wasmtime_reflex_run_args(module_path, precompiled, invoke_fn, fn_args);
        let mut cmd = Command::new(&self.wasmtime_bin);
        cmd.env_clear();
        for (k, v) in build_scrubbed_wasmtime_env() {
            cmd.env(k, v);
        }
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let t0 = Instant::now();
        let output = cmd.output()?;
        let wall_ms = t0.elapsed().as_secs_f64() * 1000.0;
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();

        if output.status.success() {
            let code_i32: i32 = stdout
                .lines()
                .last()
                .unwrap_or("0")
                .trim()
                .parse()
                .map_err(|_| WasiReflexError::ParseOutput(stdout.clone()))?;
            let code = code_i32.max(0) as u32;
            let action = ActionDsl::from_action_code(code);
            return Ok(WasiTickOutcome {
                ok: true,
                action_dsl: action.to_dsl_string(),
                action,
                action_code: code,
                precompiled,
                wall_ms,
                trap_kind: None,
                stderr,
            });
        }

        let lower = stderr.to_ascii_lowercase();
        let trap_kind = if lower.contains("all fuel consumed") || lower.contains("out of fuel") {
            WasiTrapKind::FuelExhausted
        } else if lower.contains("growing memory")
            || lower.contains("max-memory-size")
            || lower.contains("memory minimum size")
        {
            WasiTrapKind::MemoryLimitExceeded
        } else if lower.contains("unknown import") || lower.contains("import") {
            WasiTrapKind::ForbiddenImportDenied
        } else {
            WasiTrapKind::OtherTrap
        };

        Ok(WasiTickOutcome {
            ok: false,
            action: ActionDsl::N,
            action_dsl: ActionDsl::N.to_dsl_string(),
            action_code: 0,
            precompiled,
            wall_ms,
            trap_kind: Some(trap_kind),
            stderr,
        })
    }

    /// Validates core v1 header, size cap (`<= 4 MiB`), and zero imports, writes `.wasm` with
    /// owner-only `0o700`/`0o600` symlink-proof perms, precompiles to `.cwasm`, and returns a warm handle.
    pub fn prepare_controller(&self, wasm_bytes: &[u8]) -> Result<PreparedWasiController, WasiReflexError> {
        enforce_zero_imports(wasm_bytes)?;
        let dir = env::temp_dir().join(format!(
            "astra_reflex_wasi_{}_{}",
            std::process::id(),
            monotonic_raw_ns()
        ));
        let mut dir_builder = DirBuilder::new();
        #[cfg(unix)]
        {
            dir_builder.mode(0o700);
        }
        dir_builder.create(&dir)?;
        let wasm_path = dir.join("controller.wasm");
        let cwasm_path = dir.join("controller.cwasm");
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            opts.mode(0o600).custom_flags(libc::O_NOFOLLOW);
        }
        let mut f = opts.open(&wasm_path)?;
        f.write_all(wasm_bytes)?;
        f.flush()?;
        drop(f);
        self.compile_to_cwasm(&wasm_path, &cwasm_path)?;
        Ok(PreparedWasiController {
            host: WasiReflexHost {
                wasmtime_bin: self.wasmtime_bin.clone(),
            },
            dir,
            wasm_path,
            cwasm_path,
        })
    }
}

/// Precompiled `.cwasm` Tier-B reflex controller ready for warm sub-frame ticks.
pub struct PreparedWasiController {
    host: WasiReflexHost,
    dir: PathBuf,
    wasm_path: PathBuf,
    cwasm_path: PathBuf,
}

impl PreparedWasiController {
    pub fn wasm_path(&self) -> &Path {
        &self.wasm_path
    }

    pub fn cwasm_path(&self) -> &Path {
        &self.cwasm_path
    }

    /// Executes one warm precompiled Tier-B tick passing observation scalars + lock-free tunable params.
    pub fn tick_warm(
        &self,
        ttc_ms: f32,
        modal_alert: bool,
        params: &TunableParamsSnapshot,
    ) -> Result<WasiTickOutcome, WasiReflexError> {
        let ttc_i32 = if ttc_ms.is_finite() {
            ttc_ms.clamp(0.0, 1_000_000.0).round() as i32
        } else {
            1_000_000
        };
        let dodge_i32 = params
            .dodge_threshold_ttc_ms
            .clamp(0.0, 1_000_000.0)
            .round() as i32;
        let modal_i32 = i32::from(modal_alert && params.pause_on_popup);
        let coin_bias_pct = (params.coin_bias.clamp(0.0, 1.0) * 100.0).round() as i32;
        self.host.run_module_tick(
            &self.cwasm_path,
            true,
            "tick",
            &[ttc_i32, dodge_i32, modal_i32, coin_bias_pct],
        )
    }
}

impl Drop for PreparedWasiController {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

// ============================================================================
// Hand-encoded minimal WebAssembly binary builders (pure Rust, zero external tools)
// ============================================================================

const WASM_HEADER: [u8; 8] = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

fn push_uleb(buf: &mut Vec<u8>, mut val: u32) {
    loop {
        let byte = (val & 0x7f) as u8;
        val >>= 7;
        if val != 0 {
            buf.push(byte | 0x80);
        } else {
            buf.push(byte);
            break;
        }
    }
}

fn push_sleb(buf: &mut Vec<u8>, mut val: i32) {
    loop {
        let byte = (val & 0x7f) as u8;
        val >>= 7;
        let done = (val == 0 && (byte & 0x40) == 0) || (val == -1 && (byte & 0x40) != 0);
        if done {
            buf.push(byte);
            break;
        } else {
            buf.push(byte | 0x80);
        }
    }
}

fn push_str(buf: &mut Vec<u8>, s: &str) {
    push_uleb(buf, s.len() as u32);
    buf.extend_from_slice(s.as_bytes());
}

fn push_section(wasm: &mut Vec<u8>, section_id: u8, payload: &[u8]) {
    wasm.push(section_id);
    push_uleb(wasm, payload.len() as u32);
    wasm.extend_from_slice(payload);
}

fn push_code_section(wasm: &mut Vec<u8>, bodies: &[&[u8]]) {
    let mut payload = Vec::new();
    push_uleb(&mut payload, bodies.len() as u32);
    for body in bodies {
        push_uleb(&mut payload, body.len() as u32);
        payload.extend_from_slice(body);
    }
    push_section(wasm, 10, &payload);
}

/// Builds a valid zero-import Tier-B reflex WASM module exporting:
/// `tick(ttc_ms: i32, dodge_thresh_ms: i32, modal_alert: i32, coin_bias_pct: i32) -> i32`:
/// - `modal_alert != 0` -> `9` (`ABORT_MODAL`)
/// - `ttc_ms <= dodge_thresh_ms` -> `5` (`J`)
/// - `coin_bias_pct >= 50` -> `2` (`R`)
/// - otherwise -> `0` (`N`)
pub fn build_valid_reflex_tick_wasm() -> Vec<u8> {
    let mut wasm = WASM_HEADER.to_vec();

    // Type section: 1 func type (i32, i32, i32, i32) -> (i32)
    push_section(&mut wasm, 1, &[0x01, 0x60, 0x04, 0x7f, 0x7f, 0x7f, 0x7f, 0x01, 0x7f]);
    // Function section: 1 func -> type 0
    push_section(&mut wasm, 3, &[0x01, 0x00]);
    // Memory section: 1 page (64 KiB, well below 4 MiB cap)
    push_section(&mut wasm, 5, &[0x01, 0x00, 0x01]);
    // Export section: export "tick" -> func 0
    let mut exports = vec![0x01];
    push_str(&mut exports, "tick");
    exports.extend_from_slice(&[0x00, 0x00]);
    push_section(&mut wasm, 7, &exports);

    // Code body:
    //   if local.get 2 != 0 { return 9 }
    //   if local.get 0 <= local.get 1 { return 5 }
    //   if local.get 3 >= 50 { return 2 }
    //   return 0
    let mut body = vec![
        0x00, // 0 local declarations
        0x20, 0x02, // local.get 2 (modal_alert)
        0x04, 0x40, // if (void)
        0x41, 0x09, // i32.const 9 (ABORT_MODAL)
        0x0f, // return
        0x0b, // end if
        0x20, 0x00, // local.get 0 (ttc_ms)
        0x20, 0x01, // local.get 1 (dodge_thresh_ms)
        0x4c, // i32.le_s
        0x04, 0x40, // if (void)
        0x41, 0x05, // i32.const 5 (J)
        0x0f, // return
        0x0b, // end if
        0x20, 0x03, // local.get 3 (coin_bias_pct)
        0x41, // i32.const 50
    ];
    push_sleb(&mut body, 50);
    body.extend_from_slice(&[
        0x4e, // i32.ge_s
        0x04, 0x40, // if (void)
        0x41, 0x02, // i32.const 2 (R)
        0x0f, // return
        0x0b, // end if
        0x41, 0x00, // i32.const 0 (N)
        0x0b, // end func
    ]);

    push_code_section(&mut wasm, &[&body]);
    wasm
}

/// Builds a minimal zero-import no-op WASM module (`tick() -> 0`) for baseline timing comparisons.
pub fn build_noop_tick_wasm() -> Vec<u8> {
    let mut wasm = WASM_HEADER.to_vec();
    push_section(&mut wasm, 1, &[0x01, 0x60, 0x00, 0x01, 0x7f]);
    push_section(&mut wasm, 3, &[0x01, 0x00]);
    let mut exports = vec![0x01];
    push_str(&mut exports, "tick");
    exports.extend_from_slice(&[0x00, 0x00]);
    push_section(&mut wasm, 7, &exports);
    push_code_section(&mut wasm, &[&[0x00, 0x41, 0x00, 0x0b]]);
    wasm
}

/// Builds a zero-import infinite-loop WASM module proving `50_000` fuel exhaustion traps cleanly.
pub fn build_infinite_loop_wasm() -> Vec<u8> {
    let mut wasm = WASM_HEADER.to_vec();
    push_section(&mut wasm, 1, &[0x01, 0x60, 0x00, 0x01, 0x7f]);
    push_section(&mut wasm, 3, &[0x01, 0x00]);
    let mut exports = vec![0x01];
    push_str(&mut exports, "tick");
    exports.extend_from_slice(&[0x00, 0x00]);
    push_section(&mut wasm, 7, &exports);
    // (loop (br 0)) (i32.const 0)
    let body = [0x00, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x41, 0x00, 0x0b];
    push_code_section(&mut wasm, &[&body]);
    wasm
}

/// Builds a zero-import WASM module calling `memory.grow(80)` (> 4 MiB) proving `max-memory-size` traps cleanly.
pub fn build_oom_memory_grow_wasm() -> Vec<u8> {
    let mut wasm = WASM_HEADER.to_vec();
    push_section(&mut wasm, 1, &[0x01, 0x60, 0x00, 0x01, 0x7f]);
    push_section(&mut wasm, 3, &[0x01, 0x00]);
    // 1 initial page (64 KiB)
    push_section(&mut wasm, 5, &[0x01, 0x00, 0x01]);
    let mut exports = vec![0x01];
    push_str(&mut exports, "tick");
    exports.extend_from_slice(&[0x00, 0x00]);
    push_section(&mut wasm, 7, &exports);
    let mut body = vec![0x00, 0x41];
    push_sleb(&mut body, 80); // grow by 80 pages (5 MiB > 4 MiB)
    body.extend_from_slice(&[0x40, 0x00, 0x0b]); // memory.grow 0; end
    push_code_section(&mut wasm, &[&body]);
    wasm
}

/// Builds a hostile WASM module attempting to import a WASI FS or Net capability.
pub fn build_hostile_wasi_import_wasm(module_name: &str, func_name: &str) -> Vec<u8> {
    let mut wasm = WASM_HEADER.to_vec();
    // Type 0: () -> i32
    push_section(&mut wasm, 1, &[0x01, 0x60, 0x00, 0x01, 0x7f]);
    // Import section: import module_name::func_name (func type 0 -> func index 0)
    let mut imp = vec![0x01];
    push_str(&mut imp, module_name);
    push_str(&mut imp, func_name);
    imp.extend_from_slice(&[0x00, 0x00]);
    push_section(&mut wasm, 2, &imp);
    // Defined func index 1 -> type 0
    push_section(&mut wasm, 3, &[0x01, 0x00]);
    // Export "tick" -> func 1
    let mut exports = vec![0x01];
    push_str(&mut exports, "tick");
    exports.extend_from_slice(&[0x00, 0x01]);
    push_section(&mut wasm, 7, &exports);
    // Call imported func 0
    push_code_section(&mut wasm, &[&[0x00, 0x10, 0x00, 0x0b]]);
    wasm
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wasmtime_args_enforce_exact_sandbox_and_zero_dir_preopens() {
        let args = build_wasmtime_reflex_run_args(Path::new("mod.cwasm"), true, "tick", &[1, 2]);
        assert!(args.contains(&"p3=y".to_string()));
        assert!(args.contains(&"component-model=y".to_string()));
        assert!(args.contains(&"component-model-async=y".to_string()));
        assert!(args.contains(&"fuel=50000".to_string()));
        assert!(args.contains(&"max-memory-size=4194304".to_string()));
        assert!(args.contains(&"trap-on-grow-failure=y".to_string()));
        assert!(args.contains(&"inherit-env=n".to_string()));
        assert!(args.contains(&"inherit-network=n".to_string()));
        assert!(args.contains(&"allow-ip-name-lookup=n".to_string()));
        assert!(args.contains(&"tcp=n".to_string()));
        assert!(args.contains(&"udp=n".to_string()));
        assert!(args.contains(&"http=n".to_string()));
        assert!(args.contains(&"--allow-precompiled".to_string()));
        assert!(
            !args.iter().any(|a| a == "--dir" || a.starts_with("--dir=")),
            "Tier-B must never pass --dir preopens"
        );
    }

    #[test]
    fn live_wasmtime_51_tier_b_valid_tick_precompiled_warm() {
        let host = match WasiReflexHost::discover() {
            Ok(h) => h,
            Err(err) => {
                if env::var("ASTRA_REQUIRE_WASMTIME").as_deref() == Ok("1") {
                    panic!("local wasmtime 51.x required: {err}");
                }
                eprintln!("[wasi_reflex] skipping live wasmtime test (binary absent): {err}");
                return;
            }
        };
        let health = probe_wasmtime_health();
        assert!(health.found);
        assert!(
            health.version.as_deref().unwrap_or("").contains("51."),
            "expected wasmtime 51.x, got {:?}",
            health.version
        );

        let controller = host
            .prepare_controller(&build_valid_reflex_tick_wasm())
            .expect("compile valid Tier-B controller to .cwasm");
        let params = TunableParamsSnapshot::default();

        // 1. Imminent collision -> J (code 5)
        let dodge = controller
            .tick_warm(150.0, false, &params)
            .expect("warm tick dodge");
        assert!(dodge.ok, "stderr={}", dodge.stderr);
        assert_eq!(dodge.action, ActionDsl::J);
        assert!(
            dodge.wall_ms <= 28.0,
            "warm precompiled tick {}ms exceeded 28ms ceiling",
            dodge.wall_ms
        );

        // 2. Modal alert -> ABORT_MODAL (code 9)
        let modal = controller
            .tick_warm(5000.0, true, &params)
            .expect("warm tick modal");
        assert!(modal.ok);
        assert_eq!(modal.action, ActionDsl::AbortModal);

        // 3. Safe + high coin bias -> R (code 2)
        let coin = controller
            .tick_warm(5000.0, false, &params)
            .expect("warm tick coin");
        assert!(coin.ok);
        assert_eq!(coin.action, ActionDsl::R);
    }

    #[test]
    fn live_wasmtime_51_infinite_loop_traps_on_50000_fuel_under_0_5ms_exec() {
        let host = match WasiReflexHost::discover() {
            Ok(h) => h,
            Err(err) => {
                if env::var("ASTRA_REQUIRE_WASMTIME").as_deref() == Ok("1") {
                    panic!("local wasmtime required: {err}");
                }
                eprintln!("[wasi_reflex] skipping live wasmtime fuel test (binary absent): {err}");
                return;
            }
        };
        let dir = env::temp_dir().join(format!(
            "astra_reflex_fuel_test_{}_{}",
            std::process::id(),
            monotonic_raw_ns()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");

        let noop_wasm = dir.join("noop.wasm");
        let noop_cwasm = dir.join("noop.cwasm");
        std::fs::write(&noop_wasm, build_noop_tick_wasm()).expect("write noop");
        host.compile_to_cwasm(&noop_wasm, &noop_cwasm)
            .expect("compile noop");

        let loop_wasm = dir.join("loop.wasm");
        let loop_cwasm = dir.join("loop.cwasm");
        std::fs::write(&loop_wasm, build_infinite_loop_wasm()).expect("write loop");
        host.compile_to_cwasm(&loop_wasm, &loop_cwasm)
            .expect("compile loop");

        // Warm OS page cache and measure median baseline vs median loop trap.
        let mut base_times = Vec::new();
        let mut loop_times = Vec::new();
        let mut last_trap = None;
        for _ in 0..5 {
            let b = host
                .run_module_tick(&noop_cwasm, true, "tick", &[])
                .expect("run noop");
            assert!(b.ok);
            base_times.push(b.wall_ms);

            let l = host
                .run_module_tick(&loop_cwasm, true, "tick", &[])
                .expect("run loop");
            assert!(!l.ok);
            assert_eq!(l.trap_kind, Some(WasiTrapKind::FuelExhausted));
            assert!(
                l.stderr.to_ascii_lowercase().contains("all fuel consumed"),
                "unexpected stderr: {}",
                l.stderr
            );
            loop_times.push(l.wall_ms);
            last_trap = Some(l);
        }
        base_times.sort_by(|a, b| a.total_cmp(b));
        loop_times.sort_by(|a, b| a.total_cmp(b));
        let est_wasm_exec_ms = (loop_times[2] - base_times[2]).max(0.0);
        assert!(
            est_wasm_exec_ms < 0.5,
            "estimated 50_000-fuel wasm exec delta {est_wasm_exec_ms:.3}ms >= 0.5ms (base={base_times:?}, loop={loop_times:?})"
        );
        assert!(last_trap.is_some());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn live_wasmtime_51_memory_grow_past_4mib_traps_cleanly() {
        let host = match WasiReflexHost::discover() {
            Ok(h) => h,
            Err(err) => {
                if env::var("ASTRA_REQUIRE_WASMTIME").as_deref() == Ok("1") {
                    panic!("local wasmtime required: {err}");
                }
                eprintln!("[wasi_reflex] skipping live wasmtime OOM test (binary absent): {err}");
                return;
            }
        };
        let dir = env::temp_dir().join(format!(
            "astra_reflex_oom_test_{}_{}",
            std::process::id(),
            monotonic_raw_ns()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        let oom_wasm = dir.join("oom.wasm");
        std::fs::write(&oom_wasm, build_oom_memory_grow_wasm()).expect("write oom");

        let res = host
            .run_module_tick(&oom_wasm, false, "tick", &[])
            .expect("run oom");
        assert!(!res.ok);
        assert_eq!(res.trap_kind, Some(WasiTrapKind::MemoryLimitExceeded));
        assert!(
            res.stderr.to_ascii_lowercase().contains("growing memory"),
            "unexpected stderr: {}",
            res.stderr
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn live_wasmtime_51_wasi_fs_and_net_imports_fail_closed() {
        let host_opt = WasiReflexHost::discover().ok();
        let dir = env::temp_dir().join(format!(
            "astra_reflex_sandbox_test_{}_{}",
            std::process::id(),
            monotonic_raw_ns()
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");

        let net_bytes = build_hostile_wasi_import_wasm("wasi:sockets/tcp@0.2.0", "connect");
        let fs_bytes =
            build_hostile_wasi_import_wasm("wasi:filesystem/preopens@0.2.0", "get-directories");

        // 1. Static zero-import validator rejects both immediately.
        assert!(matches!(
            enforce_zero_imports(&net_bytes),
            Err(WasiReflexError::ForbiddenImports { .. })
        ));
        assert!(matches!(
            enforce_zero_imports(&fs_bytes),
            Err(WasiReflexError::ForbiddenImports { .. })
        ));

        // 2. Even executing directly in wasmtime 51.0.1 fails closed with unknown import.
        let Some(host) = host_opt else {
            let _ = std::fs::remove_dir_all(&dir);
            if env::var("ASTRA_REQUIRE_WASMTIME").as_deref() == Ok("1") {
                panic!("local wasmtime required for live sandbox test");
            }
            return;
        };
        let net_path = dir.join("net.wasm");
        let fs_path = dir.join("fs.wasm");
        std::fs::write(&net_path, &net_bytes).expect("write net");
        std::fs::write(&fs_path, &fs_bytes).expect("write fs");

        let net_res = host
            .run_module_tick(&net_path, false, "tick", &[])
            .expect("run net");
        assert!(!net_res.ok);
        assert_eq!(net_res.trap_kind, Some(WasiTrapKind::ForbiddenImportDenied));

        let fs_res = host
            .run_module_tick(&fs_path, false, "tick", &[])
            .expect("run fs");
        assert!(!fs_res.ok);
        assert_eq!(fs_res.trap_kind, Some(WasiTrapKind::ForbiddenImportDenied));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_component_wrapped_imports_and_oversized_wasm_fail_closed() {
        // 1. Core module importing wasi_snapshot_preview1::path_open wrapped inside a WASM Component (\0asm\x0d\x00\x01\x00, section 0x01)
        let inner = build_hostile_wasi_import_wasm("wasi_snapshot_preview1", "path_open");
        let mut comp_wrapped = vec![0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00];
        push_section(&mut comp_wrapped, 0x01, &inner);
        assert!(matches!(
            enforce_zero_imports(&comp_wrapped),
            Err(WasiReflexError::InvalidWasm(_))
        ));

        // 2. WASM Component declaring Component Import Section 0x0a
        let mut comp_import = vec![0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00];
        push_section(&mut comp_import, 0x0a, &[0x00]);
        assert!(matches!(
            enforce_zero_imports(&comp_import),
            Err(WasiReflexError::InvalidWasm(_))
        ));

        // 3. Oversized > 4 MiB WASM payload rejected fail-closed
        let mut huge = vec![0u8; MAX_WASM_MODULE_BYTES + 16];
        huge[0..8].copy_from_slice(&WASM_HEADER);
        assert!(matches!(
            enforce_zero_imports(&huge),
            Err(WasiReflexError::InvalidWasm(_))
        ));
    }
}
