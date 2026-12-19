//! `astra-reflex` CLI & persistent NDJSON stdio server.
//!
//! Subcommands:
//! - `astra-reflex health`
//! - `astra-reflex serve [--shm <path>]`
//! - `astra-reflex bench-p2a --tier <a|b> --trials <N>`

use std::io::{self, BufRead, Read, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;

#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use astra_reflex::kinematics::{
    KalmanTracker2D, NvofFlowEngine, OpticalFlowConfig, compute_optical_flow, compute_ttc_ms,
    rgb_or_rgba_to_luma,
};
use astra_reflex::ort_dynamic::{
    DetectorArch, OrtRuntime, build_minimal_opset17_add_model, build_minimal_opset17_relu_model,
    postprocess_dfine_n, postprocess_rf_detr, postprocess_yolox_nano, preprocess_detector_frame,
};
use astra_reflex::reflex_graph::{
    ActionDsl, ReflexGraph, ReflexGraphExecutor, RoiFeatures, TunableParamsPatch,
    default_runner_graph,
};
use astra_reflex::shm::{
    ACTION_RING_CAPACITY, LEASE_ACTIVE, SAFETY_ANTICHEAT_HID_LOCKED, SAFETY_MODAL_GUARD_PAUSE,
    SAFETY_TAKEOVER_ABORT, SAFETY_VOICE_PAUSE, SHM_VERSION, ShmemChannel, ShmemControlPlane,
    monotonic_raw_ns,
};
use astra_reflex::wasi_reflex::{
    MAX_WASM_MODULE_BYTES, PreparedWasiController, WasiReflexHost, build_valid_reflex_tick_wasm,
    probe_wasmtime_health,
};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_NDJSON_LINE_BYTES: usize = 2 * 1024 * 1024; // 2 MiB max NDJSON line
const MAX_PIXEL_DIM: usize = 4096;
const MAX_PIXEL_BUFFER_BYTES: usize = 64 * 1024 * 1024; // 64 MiB max raw frame buffer
const MAX_ONNX_MODEL_BYTES: u64 = 512 * 1024 * 1024; // 512 MiB max ONNX file

fn validate_pixel_buffer_len(width: usize, height: usize, bpp: usize) -> Result<usize, String> {
    if width == 0 || height == 0 || width > MAX_PIXEL_DIM || height > MAX_PIXEL_DIM {
        return Err(format!(
            "invalid frame dimensions {width}x{height} (must be 1..={MAX_PIXEL_DIM})"
        ));
    }
    if bpp != 3 && bpp != 4 {
        return Err(format!("unsupported bpp {bpp} (must be 3 or 4)"));
    }
    let total = width
        .checked_mul(height)
        .and_then(|px| px.checked_mul(bpp))
        .ok_or_else(|| "frame dimensions overflow pixel buffer size".to_string())?;
    if total > MAX_PIXEL_BUFFER_BYTES {
        return Err(format!(
            "pixel buffer {total} bytes exceeds {MAX_PIXEL_BUFFER_BYTES} byte limit"
        ));
    }
    Ok(total)
}

fn validate_safe_onnx_model_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("invalid model_path: empty or contains control characters".to_string());
    }
    let path = Path::new(trimmed);
    if !path.is_absolute() {
        return Err("refused non-absolute ONNX model_path".to_string());
    }
    let ext_ok = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("onnx"));
    if !ext_ok {
        return Err("refused ONNX model_path without .onnx extension".to_string());
    }
    let mut prefix = PathBuf::new();
    let components: Vec<Component<'_>> = path.components().collect();
    if components.len() < 2 {
        return Err("refused invalid ONNX model_path".to_string());
    }
    for (idx, comp) in components.iter().enumerate() {
        if matches!(comp, Component::ParentDir) {
            return Err("refused ONNX model_path containing '..' traversal".to_string());
        }
        prefix.push(comp.as_os_str());
        if idx > 0 {
            let meta = std::fs::symlink_metadata(&prefix)
                .map_err(|e| format!("ONNX model_path component inaccessible: {e}"))?;
            if meta.file_type().is_symlink() {
                return Err("refused ONNX model_path traversing or targeting a symlink".to_string());
            }
        }
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.read(true);
    #[cfg(unix)]
    {
        opts.custom_flags(libc::O_NOFOLLOW);
    }
    let file = opts
        .open(path)
        .map_err(|e| format!("failed to open ONNX model_path safely: {e}"))?;
    let meta = file
        .metadata()
        .map_err(|e| format!("failed to stat ONNX model_path: {e}"))?;
    if !meta.is_file() {
        return Err("refused ONNX model_path that is not a regular file".to_string());
    }
    if meta.len() == 0 || meta.len() > MAX_ONNX_MODEL_BYTES {
        return Err(format!(
            "refused ONNX model_path size {} bytes (must be 1..={MAX_ONNX_MODEL_BYTES})",
            meta.len()
        ));
    }
    Ok(path.to_path_buf())
}

fn read_bounded_ndjson_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> io::Result<Option<Result<String, String>>> {
    let mut buf = Vec::new();
    let cap = (max_bytes + 1) as u64;
    let n = reader.take(cap).read_until(b'\n', &mut buf)?;
    if n == 0 {
        return Ok(None);
    }
    if buf.len() > max_bytes {
        if !buf.ends_with(b"\n") {
            // Drain remainder of the oversized line in fixed chunks without allocating.
            loop {
                let chunk = reader.fill_buf()?;
                if chunk.is_empty() {
                    break;
                }
                if let Some(nl) = chunk.iter().position(|&b| b == b'\n') {
                    reader.consume(nl + 1);
                    break;
                }
                let len = chunk.len();
                reader.consume(len);
            }
        }
        return Ok(Some(Err(format!(
            "NDJSON request line exceeded {max_bytes} byte limit"
        ))));
    }
    match String::from_utf8(buf) {
        Ok(s) => Ok(Some(Ok(s))),
        Err(_) => Ok(Some(Err("NDJSON request line is not valid UTF-8".to_string()))),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct BenchP2aResult {
    tier: String,
    trials: usize,
    commits_ok: usize,
    p50_ms: f64,
    p95_ms: f64,
    p99_ms: f64,
    min_ms: f64,
    max_ms: f64,
    mean_ms: f64,
    sigma_ms: f64,
    clock: &'static str,
    last_action_dsl: String,
}

struct ServerContext {
    shm: ShmemChannel,
    ort: Option<Arc<OrtRuntime>>,
    ort_probe_error: Option<String>,
    nvof: NvofFlowEngine,
    executor: ReflexGraphExecutor,
    wasi_host: Option<WasiReflexHost>,
    wasi_controller: Option<PreparedWasiController>,
    tick_seq: u64,
}

impl ServerContext {
    fn new(shm_path: Option<PathBuf>) -> Result<Self, String> {
        let shm = match shm_path {
            Some(ref path) => ShmemChannel::create_or_open(path)
                .map_err(|e| format!("failed to attach SHM '{}': {e}", path.display()))?,
            None => {
                let anon = ShmemChannel::create_anonymous()
                    .map_err(|e| format!("failed to create anonymous SHM: {e}"))?;
                anon.update_lease(LEASE_ACTIVE, std::process::id(), 60);
                anon
            }
        };

        let (ort, ort_probe_error) = match OrtRuntime::load_default() {
            Ok(rt) => (Some(rt), None),
            Err(e) => (None, Some(e.to_string())),
        };
        let nvof = NvofFlowEngine::probe();
        let executor = ReflexGraphExecutor::new(default_runner_graph())
            .map_err(|e| format!("failed to build default ReflexGraph: {e}"))?;
        let wasi_host = WasiReflexHost::discover().ok();

        Ok(Self {
            shm,
            ort,
            ort_probe_error,
            nvof,
            executor,
            wasi_host,
            wasi_controller: None,
            tick_seq: 0,
        })
    }

    fn health_json(&self) -> Value {
        let ort_info = match &self.ort {
            Some(rt) => rt.health(),
            None => {
                let mut h = OrtRuntime::probe_health();
                if h.error.is_none() {
                    h.error = self.ort_probe_error.clone();
                }
                h
            }
        };
        let wt_info = probe_wasmtime_health();
        json!({
            "service": "astra-reflex",
            "version": VERSION,
            "clock": "CLOCK_MONOTONIC_RAW",
            "monotonic_raw_ns": monotonic_raw_ns(),
            "shm": {
                "magic": "ANHF",
                "version": SHM_VERSION,
                "control_plane_bytes": std::mem::size_of::<ShmemControlPlane>(),
                "ring_capacity": ACTION_RING_CAPACITY,
                "control_epoch": self.shm.current_epoch(),
                "safety_flags": self.shm.safety_flags(),
            },
            "ort": ort_info,
            "wasmtime": wt_info,
            "nvof": self.nvof.status(),
            "graph_loaded": self.executor.graph().name,
        })
    }

    fn handle_request(&mut self, raw: Value) -> Value {
        let id = raw.get("id").cloned().unwrap_or(Value::Null);
        let op = raw
            .get("op")
            .or_else(|| raw.get("cmd"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let params = raw.get("params").unwrap_or(&raw);

        let result: Result<Value, String> = match op {
            "health" => Ok(self.health_json()),
            "load_graph" => self.op_load_graph(params),
            "update_params" => self.op_update_params(params),
            "tick_tier_a" => self.op_tick_tier_a(params),
            "tick_tier_b" => self.op_tick_tier_b(params),
            "detect_onnx" => self.op_detect_onnx(params),
            "shm_status" => Ok(serde_json::to_value(self.shm.status_snapshot())
                .unwrap_or(Value::Null)),
            "estop" => self.op_estop(params),
            "bench_p2a" => self.op_bench_p2a(params),
            other => Err(format!("unknown operation '{other}'")),
        };

        match result {
            Ok(val) => json!({ "id": id, "ok": true, "result": val }),
            Err(err) => json!({ "id": id, "ok": false, "error": err }),
        }
    }

    fn op_load_graph(&mut self, params: &Value) -> Result<Value, String> {
        let graph: ReflexGraph = if let Some(s) = params.get("graph_json").and_then(Value::as_str) {
            ReflexGraph::from_json_str(s).map_err(|e| e.to_string())?
        } else if let Some(g_val) = params.get("graph") {
            let g: ReflexGraph =
                serde_json::from_value(g_val.clone()).map_err(|e| e.to_string())?;
            g.validate().map_err(|e| e.to_string())?;
            g
        } else {
            return Err("load_graph requires 'graph' object or 'graph_json' string".to_string());
        };

        let name = graph.name.clone();
        let rois = graph.rois.len();
        let rules = graph.rules.len();
        let states = graph.states.len();

        let prev_params = self.executor.params.snapshot();
        let mut new_exec = ReflexGraphExecutor::new(graph).map_err(|e| e.to_string())?;
        new_exec.params = astra_reflex::reflex_graph::AtomicTunableParams::from_snapshot(prev_params);
        self.executor = new_exec;

        Ok(json!({
            "loaded": true,
            "name": name,
            "rois": rois,
            "rules": rules,
            "states": states,
        }))
    }

    fn op_update_params(&mut self, params: &Value) -> Result<Value, String> {
        let patch: TunableParamsPatch =
            serde_json::from_value(params.clone()).map_err(|e| e.to_string())?;
        let snap = self
            .executor
            .params
            .apply_patch(&patch)
            .map_err(|e| e.to_string())?;
        serde_json::to_value(snap).map_err(|e| e.to_string())
    }

    fn is_anticheat_locked(&self) -> bool {
        (self.shm.safety_flags() & SAFETY_ANTICHEAT_HID_LOCKED) != 0
    }

    fn op_tick_tier_a(&mut self, params: &Value) -> Result<Value, String> {
        let t0 = monotonic_raw_ns();
        if self.is_anticheat_locked() {
            return Ok(json!({
                "committed": false,
                "halted": true,
                "commit_error": "ANTICHEAT_HID_LOCKED: zero-touch lockout active",
                "effective_action_dsl": ActionDsl::N.to_dsl_string(),
                "control_epoch": self.shm.current_epoch(),
                "safety_flags": self.shm.safety_flags(),
                "latency_ms": (monotonic_raw_ns().saturating_sub(t0)) as f64 / 1_000_000.0,
            }));
        }
        self.tick_seq = self.tick_seq.wrapping_add(1);
        let now_ms = params
            .get("now_ms")
            .and_then(Value::as_u64)
            .unwrap_or(t0 / 1_000_000);
        let expected_hash = params.get("expected_roi_hash").and_then(Value::as_u64);
        let cmd_epoch = params
            .get("epoch")
            .and_then(Value::as_u64)
            .unwrap_or_else(|| self.shm.current_epoch());

        let tick_res = if let Some(feats_val) = params.get("features") {
            let feats: Vec<RoiFeatures> =
                serde_json::from_value(feats_val.clone()).map_err(|e| e.to_string())?;
            self.executor
                .tick_features(&feats, now_ms, expected_hash)
                .map_err(|e| e.to_string())?
        } else if let Some(pixels_val) = params.get("pixels").and_then(Value::as_array) {
            let width = params.get("width").and_then(Value::as_u64).unwrap_or(0) as usize;
            let height = params.get("height").and_then(Value::as_u64).unwrap_or(0) as usize;
            let bpp = params.get("bpp").and_then(Value::as_u64).unwrap_or(3) as usize;
            let expected_len = validate_pixel_buffer_len(width, height, bpp)?;
            if pixels_val.len() > MAX_PIXEL_BUFFER_BYTES || pixels_val.len() < expected_len {
                return Err(format!(
                    "invalid pixel array length {} (expected >= {expected_len}, <= {MAX_PIXEL_BUFFER_BYTES})",
                    pixels_val.len()
                ));
            }
            let pixels: Vec<u8> = pixels_val
                .iter()
                .map(|v| v.as_u64().unwrap_or(0).min(255) as u8)
                .collect();
            let flow_vy = params.get("flow_vy").and_then(Value::as_f64).unwrap_or(0.0) as f32;
            let ttc_ms = params
                .get("ttc_ms")
                .and_then(Value::as_f64)
                .unwrap_or(10_000.0) as f32;
            let modal_alert = params
                .get("modal_alert")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            self.executor
                .tick_raw_frame(
                    &pixels,
                    width,
                    height,
                    bpp,
                    flow_vy,
                    ttc_ms,
                    &[],
                    modal_alert,
                    now_ms,
                    expected_hash,
                )
                .map_err(|e| e.to_string())?
        } else {
            return Err("tick_tier_a requires 'features' array or 'pixels' buffer".to_string());
        };

        let gate_expected = expected_hash.unwrap_or(tick_res.roi_hash);
        let commit_res =
            self.shm
                .verify_and_commit_direct(cmd_epoch, gate_expected, tick_res.roi_hash);
        let elapsed_ms = (monotonic_raw_ns().saturating_sub(t0)) as f64 / 1_000_000.0;

        let (committed, commit_error, final_action_dsl) = match commit_res {
            Ok(_) if tick_res.pre_commit_hash_ok => (true, None, tick_res.action_dsl.clone()),
            Ok(_) => (
                false,
                Some("pre-commit ROI hash mismatch".to_string()),
                ActionDsl::N.to_dsl_string(),
            ),
            Err(reason) => (false, Some(reason.to_string()), ActionDsl::N.to_dsl_string()),
        };

        Ok(json!({
            "tick": tick_res,
            "committed": committed,
            "commit_error": commit_error,
            "effective_action_dsl": final_action_dsl,
            "control_epoch": self.shm.current_epoch(),
            "safety_flags": self.shm.safety_flags(),
            "latency_ms": elapsed_ms,
        }))
    }

    fn op_tick_tier_b(&mut self, params: &Value) -> Result<Value, String> {
        // Hard zero-touch anti-cheat invariant: NEVER execute wasmtime or compile WASM while locked.
        if self.is_anticheat_locked() {
            self.wasi_controller = None;
            return Ok(json!({
                "committed": false,
                "halted": true,
                "commit_error": "ANTICHEAT_HID_LOCKED: zero-touch lockout forbids Tier-B WASI execution",
                "control_epoch": self.shm.current_epoch(),
                "safety_flags": self.shm.safety_flags(),
            }));
        }
        if let Some(bytes_arr) = params.get("wasm_bytes").and_then(Value::as_array) {
            if bytes_arr.len() > MAX_WASM_MODULE_BYTES {
                return Err(format!(
                    "wasm_bytes exceeds {} byte limit (got {})",
                    MAX_WASM_MODULE_BYTES,
                    bytes_arr.len()
                ));
            }
            let wasm: Vec<u8> = bytes_arr
                .iter()
                .map(|v| v.as_u64().unwrap_or(0).min(255) as u8)
                .collect();
            let host = self
                .wasi_host
                .as_ref()
                .ok_or_else(|| "wasmtime binary not found on host".to_string())?;
            let prep = host.prepare_controller(&wasm).map_err(|e| e.to_string())?;
            self.wasi_controller = Some(prep);
        } else if self.wasi_controller.is_none() {
            let host = self
                .wasi_host
                .as_ref()
                .ok_or_else(|| "wasmtime binary not found on host".to_string())?;
            let prep = host
                .prepare_controller(&build_valid_reflex_tick_wasm())
                .map_err(|e| e.to_string())?;
            self.wasi_controller = Some(prep);
        }

        let ttc_ms = params
            .get("ttc_ms")
            .and_then(Value::as_f64)
            .unwrap_or(10_000.0) as f32;
        let modal_alert = params
            .get("modal_alert")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let roi_hash = params.get("roi_hash").and_then(Value::as_u64).unwrap_or(1);
        let expected_hash = params
            .get("expected_roi_hash")
            .and_then(Value::as_u64)
            .unwrap_or(roi_hash);
        let cmd_epoch = params
            .get("epoch")
            .and_then(Value::as_u64)
            .unwrap_or_else(|| self.shm.current_epoch());

        let snap = self.executor.params.snapshot();
        let ctrl = self
            .wasi_controller
            .as_ref()
            .expect("initialized wasi_controller");
        let outcome = ctrl
            .tick_warm(ttc_ms, modal_alert, &snap)
            .map_err(|e| e.to_string())?;

        let commit_res = self
            .shm
            .verify_and_commit_direct(cmd_epoch, expected_hash, roi_hash);
        let (committed, commit_error) = match commit_res {
            Ok(_) if outcome.ok => (true, None),
            Ok(_) => (false, Some("wasm tick trapped".to_string())),
            Err(r) => (false, Some(r.to_string())),
        };

        Ok(json!({
            "outcome": outcome,
            "committed": committed,
            "commit_error": commit_error,
            "control_epoch": self.shm.current_epoch(),
            "safety_flags": self.shm.safety_flags(),
        }))
    }

    fn op_detect_onnx(&mut self, params: &Value) -> Result<Value, String> {
        // Hard zero-touch anti-cheat invariant: NEVER load or invoke ORT while ANTICHEAT_HID_LOCKED.
        if self.is_anticheat_locked() {
            return Err("ANTICHEAT_HID_LOCKED: zero-touch lockout forbids ONNX inference".to_string());
        }
        let rt = self
            .ort
            .as_ref()
            .ok_or_else(|| {
                self.ort_probe_error
                    .clone()
                    .unwrap_or_else(|| "ONNX Runtime not loaded".to_string())
            })?;

        let mode = params
            .get("mode")
            .and_then(Value::as_str)
            .unwrap_or("smoke_relu");

        let t0 = monotonic_raw_ns();
        match mode {
            "smoke_relu" => {
                let values: Vec<f32> = params
                    .get("input")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .map(|v| v.as_f64().unwrap_or(0.0) as f32)
                            .collect()
                    })
                    .unwrap_or_else(|| vec![-2.5, 0.0, 1.5, 4.0]);
                let shape = [1i64, values.len() as i64];
                let model = build_minimal_opset17_relu_model(&shape);
                let session = rt
                    .create_session_from_bytes(&model, true, 1)
                    .map_err(|e| e.to_string())?;
                let outputs = session
                    .run_f32_io_binding(&[("x", &shape, &values)], &["y"])
                    .map_err(|e| e.to_string())?;
                let latency_ms = (monotonic_raw_ns().saturating_sub(t0)) as f64 / 1_000_000.0;
                Ok(json!({
                    "mode": "smoke_relu",
                    "ort_version": rt.ort_version(),
                    "api_version": rt.api_version(),
                    "execution_provider": session.execution_provider(),
                    "cuda_graph_enabled": session.cuda_graph_enabled(),
                    "outputs": outputs,
                    "latency_ms": latency_ms,
                }))
            }
            "smoke_add" => {
                let a: Vec<f32> = params
                    .get("a")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .map(|v| v.as_f64().unwrap_or(0.0) as f32)
                            .collect()
                    })
                    .unwrap_or_else(|| vec![1.0, -2.0, 3.5, 0.5]);
                let b: Vec<f32> = params
                    .get("b")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .map(|v| v.as_f64().unwrap_or(0.0) as f32)
                            .collect()
                    })
                    .unwrap_or_else(|| vec![2.0, 5.0, -0.5, 1.5]);
                if a.len() != b.len() {
                    return Err("smoke_add requires equal-length arrays a and b".to_string());
                }
                let shape = [1i64, a.len() as i64];
                let model = build_minimal_opset17_add_model(&shape);
                let session = rt
                    .create_session_from_bytes(&model, true, 1)
                    .map_err(|e| e.to_string())?;
                let outputs = session
                    .run_f32_preallocated_io_binding(
                        &[("a", &shape, &a), ("b", &shape, &b)],
                        &[("z", &shape, a.len())],
                    )
                    .map_err(|e| e.to_string())?;
                let latency_ms = (monotonic_raw_ns().saturating_sub(t0)) as f64 / 1_000_000.0;
                Ok(json!({
                    "mode": "smoke_add",
                    "ort_version": rt.ort_version(),
                    "api_version": rt.api_version(),
                    "execution_provider": session.execution_provider(),
                    "cuda_graph_enabled": session.cuda_graph_enabled(),
                    "outputs": outputs,
                    "latency_ms": latency_ms,
                }))
            }
            "detector" => {
                let arch_str = params
                    .get("arch")
                    .and_then(Value::as_str)
                    .unwrap_or("rf-detr-nano");
                let arch = match arch_str {
                    "rf-detr-nano" => DetectorArch::RfDetrNano,
                    "rf-detr-small" => DetectorArch::RfDetrSmall,
                    "d-fine-n" => DetectorArch::DFineN,
                    "yolox-nano" => DetectorArch::YoloxNano,
                    other => return Err(format!("unsupported detector arch '{other}'")),
                };
                let spec = arch.spec();
                let score_threshold = params
                    .get("score_threshold")
                    .and_then(Value::as_f64)
                    .unwrap_or(0.45) as f32;
                let width = params.get("width").and_then(Value::as_u64).unwrap_or(64) as usize;
                let height = params.get("height").and_then(Value::as_u64).unwrap_or(48) as usize;
                let bpp = params.get("bpp").and_then(Value::as_u64).unwrap_or(3) as usize;
                let expected_len = validate_pixel_buffer_len(width, height, bpp)?;
                let pixels: Vec<u8> = if let Some(arr) = params.get("pixels").and_then(Value::as_array) {
                    if arr.len() > MAX_PIXEL_BUFFER_BYTES {
                        return Err(format!(
                            "pixels array {} exceeds {} byte limit",
                            arr.len(),
                            MAX_PIXEL_BUFFER_BYTES
                        ));
                    }
                    arr.iter()
                        .map(|v| v.as_u64().unwrap_or(0).min(255) as u8)
                        .collect()
                } else {
                    vec![128u8; expected_len]
                };
                let prep = preprocess_detector_frame(arch, &pixels, width, height, bpp)
                    .map_err(|e| e.to_string())?;

                if let Some(model_path) = params.get("model_path").and_then(Value::as_str) {
                    let safe_model_path = validate_safe_onnx_model_path(model_path)?;
                    let session = rt
                        .create_session_from_file(&safe_model_path, true, 2)
                        .map_err(|e| e.to_string())?;
                    let in_name = session
                        .input_names()
                        .first()
                        .map(String::as_str)
                        .unwrap_or(spec.input_names[0]);
                    let out_refs: Vec<&str> =
                        session.output_names().iter().map(String::as_str).collect();
                    let outputs = session
                        .run_f32_io_binding(&[(in_name, &prep.shape, &prep.nchw)], &out_refs)
                        .map_err(|e| e.to_string())?;

                    let detections = match arch {
                        DetectorArch::RfDetrNano | DetectorArch::RfDetrSmall
                            if outputs.len() >= 2 =>
                        {
                            let nq = outputs[0].data.len() / 4;
                            let nc = outputs[1].data.len().checked_div(nq).unwrap_or(0);
                            postprocess_rf_detr(
                                &outputs[0].data,
                                &outputs[1].data,
                                nq,
                                nc,
                                score_threshold,
                                32,
                                &[],
                            )
                        }
                        DetectorArch::YoloxNano if !outputs.is_empty() => {
                            let n_props = outputs[0].shape.get(1).copied().unwrap_or(0) as usize;
                            let stride = outputs[0].shape.get(2).copied().unwrap_or(0) as usize;
                            let nc = stride.saturating_sub(5);
                            postprocess_yolox_nano(
                                &outputs[0].data,
                                n_props,
                                nc,
                                &prep,
                                score_threshold,
                                0.45,
                                32,
                                &[],
                            )
                        }
                        DetectorArch::DFineN if outputs.len() >= 3 => {
                            let lbls: Vec<i64> =
                                outputs[0].data.iter().map(|&v| v.round() as i64).collect();
                            postprocess_dfine_n(
                                &lbls,
                                &outputs[1].data,
                                &outputs[2].data,
                                width as f32,
                                height as f32,
                                score_threshold,
                                32,
                                &[],
                            )
                        }
                        _ => Vec::new(),
                    };
                    let latency_ms = (monotonic_raw_ns().saturating_sub(t0)) as f64 / 1_000_000.0;
                    Ok(json!({
                        "mode": "detector",
                        "spec": spec,
                        "execution_provider": session.execution_provider(),
                        "detections": detections,
                        "latency_ms": latency_ms,
                    }))
                } else {
                    let latency_ms = (monotonic_raw_ns().saturating_sub(t0)) as f64 / 1_000_000.0;
                    Ok(json!({
                        "mode": "detector_contract_only",
                        "spec": spec,
                        "preprocessed_shape": prep.shape,
                        "preprocessed_len": prep.nchw.len(),
                        "detections": [],
                        "latency_ms": latency_ms,
                    }))
                }
            }
            other => Err(format!("unsupported detect_onnx mode '{other}'")),
        }
    }

    fn op_estop(&mut self, params: &Value) -> Result<Value, String> {
        if params.get("clear").and_then(Value::as_bool).unwrap_or(false) {
            let mask = params
                .get("mask")
                .and_then(Value::as_u64)
                .unwrap_or(u32::MAX as u64) as u32;
            let new_epoch = self.shm.clear_safety_flags(mask);
            return Ok(json!({
                "cleared": true,
                "control_epoch": new_epoch,
                "safety_flags": self.shm.safety_flags(),
            }));
        }

        let flag = if let Some(n) = params.get("flag").and_then(Value::as_u64) {
            n as u32
        } else {
            match params
                .get("flag")
                .or_else(|| params.get("reason"))
                .and_then(Value::as_str)
                .unwrap_or("takeover_abort")
            {
                "takeover_abort" => SAFETY_TAKEOVER_ABORT,
                "anticheat_hid_locked" => SAFETY_ANTICHEAT_HID_LOCKED,
                "modal_guard_pause" => SAFETY_MODAL_GUARD_PAUSE,
                "voice_pause" => SAFETY_VOICE_PAUSE,
                other => return Err(format!("unknown estop flag '{other}'")),
            }
        };

        if (flag & SAFETY_ANTICHEAT_HID_LOCKED) != 0 {
            // Immediately drop cached WASI controller so zero reflex state persists during anti-cheat lockout.
            self.wasi_controller = None;
        }
        let receipt = self.shm.trigger_estop(flag);
        serde_json::to_value(receipt).map_err(|e| e.to_string())
    }

    fn op_bench_p2a(&mut self, params: &Value) -> Result<Value, String> {
        let tier = params.get("tier").and_then(Value::as_str).unwrap_or("a");
        let default_trials = if tier.eq_ignore_ascii_case("b") { 25 } else { 500 };
        let trials = params
            .get("trials")
            .and_then(Value::as_u64)
            .unwrap_or(default_trials) as usize;
        let res = run_bench_p2a(tier, trials)?;
        serde_json::to_value(res).map_err(|e| e.to_string())
    }
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = (((sorted.len() - 1) as f64) * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn run_bench_p2a(tier: &str, trials: usize) -> Result<BenchP2aResult, String> {
    if trials == 0 || trials > 50_000 {
        return Err(format!("trials must be in 1..=50000 (got {trials})"));
    }
    let shm = ShmemChannel::create_anonymous().map_err(|e| e.to_string())?;
    let epoch = shm.current_epoch();
    let mut samples_ms = Vec::with_capacity(trials);
    let mut commits_ok = 0usize;
    let mut last_action_dsl = "N".to_string();

    if tier.eq_ignore_ascii_case("a") {
        let mut exec = ReflexGraphExecutor::new(default_runner_graph()).map_err(|e| e.to_string())?;
        let mut tracker = KalmanTracker2D::new(120.0, 24.0, 20.0, 0.5);
        let w = 64usize;
        let h = 48usize;
        let mut frame_prev = vec![24u8; w * h * 3];
        let mut frame_curr = vec![24u8; w * h * 3];
        // Textured obstacle moving downward into center_ahead ROI.
        for y in 12..34 {
            for x in 22..42 {
                let p0 = (y * w + x) * 3;
                let v = (((x * 31) ^ (y * 67)) & 0x7f) as u8 + 110;
                frame_prev[p0] = v;
                frame_prev[p0 + 1] = 40;
                frame_prev[p0 + 2] = 40;
                if y + 2 < h {
                    let p1 = ((y + 2) * w + x) * 3;
                    frame_curr[p1] = v;
                    frame_curr[p1 + 1] = 40;
                    frame_curr[p1 + 2] = 40;
                }
            }
        }
        let luma_prev = rgb_or_rgba_to_luma(&frame_prev, 3);
        let luma_curr = rgb_or_rgba_to_luma(&frame_curr, 3);
        let flow_cfg = OpticalFlowConfig {
            block_size: 8,
            search_radius: 4,
            stride: 16,
        };

        // Short warmup pass.
        for i in 0..10u64 {
            let _ = compute_optical_flow(&luma_prev, &luma_curr, w, h, &flow_cfg);
            let _ = exec.tick_raw_frame(&frame_curr, w, h, 3, 2.0, 180.0, &[], false, i * 100, None);
        }

        for i in 0..trials {
            let t0 = monotonic_raw_ns();
            let (_, flow_sum) = compute_optical_flow(&luma_prev, &luma_curr, w, h, &flow_cfg)
                .map_err(|e| e.to_string())?;
            let obs_x = 120.0 - (i % 20) as f32 * 4.0;
            tracker.step(1.0 / 60.0, obs_x, 24.0);
            let lead = tracker.predict_lead(45.0);
            let ttc = compute_ttc_ms((20.0, 24.0), (0.0, 0.0), (lead.x, lead.y), (lead.vx, lead.vy), 18.0)
                .unwrap_or(5000.0);
            let res = exec
                .tick_raw_frame(
                    &frame_curr,
                    w,
                    h,
                    3,
                    flow_sum.mean_vy,
                    ttc,
                    &[],
                    false,
                    (i as u64 + 1) * 100,
                    None,
                )
                .map_err(|e| e.to_string())?;
            if shm
                .verify_and_commit_direct(epoch, res.roi_hash, res.roi_hash)
                .is_ok()
            {
                commits_ok += 1;
            }
            let dt_ms = (monotonic_raw_ns().saturating_sub(t0)) as f64 / 1_000_000.0;
            samples_ms.push(dt_ms);
            last_action_dsl = res.action_dsl;
        }
    } else if tier.eq_ignore_ascii_case("b") {
        let host = WasiReflexHost::discover().map_err(|e| e.to_string())?;
        let ctrl = host
            .prepare_controller(&build_valid_reflex_tick_wasm())
            .map_err(|e| e.to_string())?;
        let params = astra_reflex::reflex_graph::TunableParamsSnapshot::default();
        // Warmup 2 runs so `.cwasm` pages are resident.
        for _ in 0..2 {
            let _ = ctrl.tick_warm(150.0, false, &params);
        }
        for i in 0..trials {
            let t0 = monotonic_raw_ns();
            let ttc = if i % 2 == 0 { 150.0 } else { 5000.0 };
            let out = ctrl
                .tick_warm(ttc, false, &params)
                .map_err(|e| e.to_string())?;
            let roi_hash = 0x1000u64.wrapping_add(i as u64);
            if out.ok
                && shm
                    .verify_and_commit_direct(epoch, roi_hash, roi_hash)
                    .is_ok()
            {
                commits_ok += 1;
            }
            let dt_ms = (monotonic_raw_ns().saturating_sub(t0)) as f64 / 1_000_000.0;
            samples_ms.push(dt_ms);
            last_action_dsl = out.action_dsl;
        }
    } else {
        return Err(format!("invalid --tier '{tier}' (expected 'a' or 'b')"));
    }

    samples_ms.sort_by(|a, b| a.total_cmp(b));
    let n = samples_ms.len() as f64;
    let mean_ms = samples_ms.iter().sum::<f64>() / n;
    let variance = samples_ms
        .iter()
        .map(|x| {
            let d = x - mean_ms;
            d * d
        })
        .sum::<f64>()
        / n;

    Ok(BenchP2aResult {
        tier: tier.to_ascii_lowercase(),
        trials,
        commits_ok,
        p50_ms: percentile(&samples_ms, 0.50),
        p95_ms: percentile(&samples_ms, 0.95),
        p99_ms: percentile(&samples_ms, 0.99),
        min_ms: *samples_ms.first().unwrap_or(&0.0),
        max_ms: *samples_ms.last().unwrap_or(&0.0),
        mean_ms,
        sigma_ms: variance.sqrt(),
        clock: "CLOCK_MONOTONIC_RAW",
        last_action_dsl,
    })
}

fn print_usage() {
    eprintln!(
        "astra-reflex {VERSION}\n\
         Usage:\n\
         \x20 astra-reflex health\n\
         \x20 astra-reflex serve [--shm <path>]\n\
         \x20 astra-reflex bench-p2a --tier <a|b> --trials <N>"
    );
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.is_empty() {
        print_usage();
        std::process::exit(2);
    }

    match args[0].as_str() {
        "health" => match ServerContext::new(None) {
            Ok(ctx) => {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&ctx.health_json()).unwrap_or_default()
                );
            }
            Err(e) => {
                eprintln!("{{\"ok\":false,\"error\":{:?}}}", e);
                std::process::exit(1);
            }
        },
        "serve" => {
            let mut shm_path: Option<PathBuf> = None;
            let mut i = 1usize;
            while i < args.len() {
                if args[i] == "--shm" && i + 1 < args.len() {
                    shm_path = Some(PathBuf::from(&args[i + 1]));
                    i += 2;
                } else {
                    eprintln!("unknown serve argument: {}", args[i]);
                    std::process::exit(2);
                }
            }
            let mut ctx = match ServerContext::new(shm_path) {
                Ok(c) => c,
                Err(e) => {
                    eprintln!("{{\"ok\":false,\"error\":{:?}}}", e);
                    std::process::exit(1);
                }
            };
            let stdin = io::stdin();
            let mut reader = io::BufReader::new(stdin.lock());
            let stdout = io::stdout();
            let mut out = io::BufWriter::new(stdout.lock());
            while let Ok(Some(next)) =
                read_bounded_ndjson_line(&mut reader, MAX_NDJSON_LINE_BYTES)
            {
                let resp = match next {
                    Ok(line) => {
                        let trimmed = line.trim();
                        if trimmed.is_empty() {
                            continue;
                        }
                        match serde_json::from_str::<Value>(trimmed) {
                            Ok(val) => ctx.handle_request(val),
                            Err(e) => {
                                json!({ "id": null, "ok": false, "error": format!("invalid JSON: {e}") })
                            }
                        }
                    }
                    Err(err_msg) => json!({ "id": null, "ok": false, "error": err_msg }),
                };
                if writeln!(out, "{}", resp).is_err() || out.flush().is_err() {
                    break;
                }
            }
        }
        "bench-p2a" => {
            let mut tier = "a".to_string();
            let mut trials: usize = 500;
            let mut i = 1usize;
            while i < args.len() {
                match args[i].as_str() {
                    "--tier" if i + 1 < args.len() => {
                        tier = args[i + 1].clone();
                        i += 2;
                    }
                    "--trials" if i + 1 < args.len() => {
                        trials = args[i + 1].parse().unwrap_or(500);
                        i += 2;
                    }
                    other => {
                        eprintln!("unknown bench-p2a argument: {other}");
                        std::process::exit(2);
                    }
                }
            }
            match run_bench_p2a(&tier, trials) {
                Ok(res) => {
                    println!(
                        "{}",
                        serde_json::to_string_pretty(&res).unwrap_or_default()
                    );
                }
                Err(e) => {
                    eprintln!("{{\"ok\":false,\"error\":{:?}}}", e);
                    std::process::exit(1);
                }
            }
        }
        "-h" | "--help" => {
            print_usage();
        }
        other => {
            eprintln!("unknown subcommand: {other}");
            print_usage();
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ndjson_server_handles_all_operations_end_to_end() {
        let mut ctx = ServerContext::new(None).expect("server init");

        // 1. health
        let h = ctx.handle_request(json!({ "id": 1, "op": "health" }));
        assert_eq!(h["ok"], true);
        assert_eq!(h["result"]["ort"]["loaded"], ctx.ort.is_some());
        assert_eq!(h["result"]["wasmtime"]["found"], ctx.wasi_host.is_some());

        // 2. load_graph
        let g = default_runner_graph();
        let lg = ctx.handle_request(json!({ "id": 2, "op": "load_graph", "params": { "graph": g } }));
        assert_eq!(lg["ok"], true);
        assert_eq!(lg["result"]["loaded"], true);

        // 3. update_params
        let up = ctx.handle_request(json!({
            "id": 3,
            "op": "update_params",
            "params": { "dodge_threshold_ttc_ms": 310.0, "coin_bias": 0.75 }
        }));
        assert_eq!(up["ok"], true);
        assert_eq!(up["result"]["generation"], 1);

        // 4. tick_tier_a
        let ta = ctx.handle_request(json!({
            "id": 4,
            "op": "tick_tier_a",
            "params": {
                "now_ms": 1000,
                "features": [{
                    "roi_id": "center_ahead",
                    "occupancy": 0.2,
                    "luma_mean": 0.3,
                    "color_match": 0.0,
                    "flow_vy": 2.0,
                    "ttc_ms": 290.0,
                    "detector_class": 0,
                    "modal_alert": false
                }]
            }
        }));
        assert_eq!(ta["ok"], true);
        assert_eq!(ta["result"]["committed"], true);
        assert_eq!(ta["result"]["effective_action_dsl"], "J");

        // 5. tick_tier_b (when wasmtime CLI is installed on the host)
        if ctx.wasi_host.is_some() {
            let tb = ctx.handle_request(json!({
                "id": 5,
                "op": "tick_tier_b",
                "params": { "ttc_ms": 120.0, "modal_alert": false }
            }));
            assert_eq!(tb["ok"], true);
            assert_eq!(tb["result"]["committed"], true);
            assert_eq!(tb["result"]["outcome"]["action_dsl"], "J");
        }

        // 6. detect_onnx (live ORT IoBinding smoke_relu when libonnxruntime is available)
        if ctx.ort.is_some() {
            let dx = ctx.handle_request(json!({
                "id": 6,
                "op": "detect_onnx",
                "params": { "mode": "smoke_relu", "input": [-1.0, 2.5, -0.5, 4.0] }
            }));
            assert_eq!(dx["ok"], true);
            assert_eq!(dx["result"]["outputs"][0]["data"], json!([0.0, 2.5, 0.0, 4.0]));
        }

        // 7. shm_status + estop blocks subsequent tick_tier_a commit
        let es = ctx.handle_request(json!({
            "id": 7,
            "op": "estop",
            "params": { "flag": "takeover_abort" }
        }));
        assert_eq!(es["ok"], true);
        assert_eq!(es["result"]["safety_flags"], SAFETY_TAKEOVER_ABORT);

        let st = ctx.handle_request(json!({ "id": 8, "op": "shm_status" }));
        assert_eq!(st["ok"], true);
        assert_eq!(st["result"]["takeover_abort"], true);

        let blocked = ctx.handle_request(json!({
            "id": 9,
            "op": "tick_tier_a",
            "params": {
                "now_ms": 2000,
                "features": [{ "roi_id": "center_ahead", "ttc_ms": 100.0 }]
            }
        }));
        assert_eq!(blocked["ok"], true);
        assert_eq!(blocked["result"]["committed"], false);
        assert_eq!(blocked["result"]["effective_action_dsl"], "N");

        // 8. bench_p2a
        let bp = ctx.handle_request(json!({
            "id": 10,
            "op": "bench_p2a",
            "params": { "tier": "a", "trials": 20 }
        }));
        assert_eq!(bp["ok"], true);
        assert_eq!(bp["result"]["trials"], 20);
        assert_eq!(bp["result"]["commits_ok"], 20);
    }

    #[test]
    fn enforces_model_path_pixel_overflow_bounded_ndjson_and_anticheat_zero_touch() {
        let mut ctx = ServerContext::new(None).expect("server context");

        // Blocker 2a: /etc/passwd and traversal rejected BEFORE ORT CreateSession
        for bad_path in ["/etc/passwd", "../../../../../../etc/passwd", "relative.onnx"] {
            let res = ctx.handle_request(json!({
                "id": 101,
                "op": "detect_onnx",
                "params": { "mode": "detector", "model_path": bad_path }
            }));
            assert_eq!(res["ok"], false, "expected {bad_path} to fail closed");
            let err_str = res["error"].as_str().unwrap_or("");
            assert!(
                !err_str.contains("Protobuf"),
                "ORT should never have opened {bad_path}: {err_str}"
            );
        }

        // Blocker 2b: extreme width/height overflow returns clean JSON error instead of SIGABRT
        let ovf = ctx.handle_request(json!({
            "id": 102,
            "op": "detect_onnx",
            "params": { "mode": "detector", "width": 4294967295u64, "height": 4294967295u64, "bpp": 3 }
        }));
        assert_eq!(ovf["ok"], false);

        // Blocker 2c: bounded stdin reader rejects oversized NDJSON line cleanly
        let big = format!("{}\n{{\"op\":\"health\"}}\n", "a".repeat(256));
        let mut cursor = io::Cursor::new(big.into_bytes());
        let first = read_bounded_ndjson_line(&mut cursor, 64).expect("read 1");
        assert!(matches!(first, Some(Err(_))));
        let second = read_bounded_ndjson_line(&mut cursor, 64).expect("read 2");
        assert!(matches!(second, Some(Ok(ref s)) if s.contains("health")));

        // Blocker 3: ANTICHEAT_HID_LOCKED drops wasi_controller and short-circuits tick_tier_a,
        // tick_tier_b, and detect_onnx with ZERO ORT / ZERO wasmtime execution!
        if ctx.wasi_host.is_some() {
            let prime = ctx.handle_request(json!({
                "id": 103,
                "op": "tick_tier_b",
                "params": { "ttc_ms": 120.0 }
            }));
            assert_eq!(prime["ok"], true);
            assert!(ctx.wasi_controller.is_some());
        }

        let ac = ctx.handle_request(json!({
            "id": 104,
            "op": "estop",
            "params": { "flag": "anticheat_hid_locked" }
        }));
        assert_eq!(ac["ok"], true);
        assert!(ctx.wasi_controller.is_none(), "wasi_controller must be dropped on anticheat lock");

        let tb_blocked = ctx.handle_request(json!({
            "id": 105,
            "op": "tick_tier_b",
            "params": { "ttc_ms": 120.0 }
        }));
        assert_eq!(tb_blocked["ok"], true);
        assert_eq!(tb_blocked["result"]["committed"], false);
        assert_eq!(tb_blocked["result"]["halted"], true);
        assert!(tb_blocked["result"].get("outcome").is_none(), "wasmtime must NOT run while anticheat locked");
        assert!(ctx.wasi_controller.is_none());

        let ort_blocked = ctx.handle_request(json!({
            "id": 106,
            "op": "detect_onnx",
            "params": { "mode": "smoke_relu", "input": [-1.0, 2.0] }
        }));
        assert_eq!(ort_blocked["ok"], false);
        assert!(ort_blocked["error"].as_str().unwrap_or("").contains("ANTICHEAT_HID_LOCKED"));
    }
}
