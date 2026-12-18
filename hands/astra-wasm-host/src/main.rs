//! Astra Navi Desktop — Lean Rust `astra-wasm-host` Sidecar (Phase 5 `P5-5` / `RT-6`).
//!
//! Zero-dependency native sidecar speaking authenticated `AWHF/1` length-prefixed binary framing
//! OR authenticated NDJSON over stdin/stdout (ephemeral 256-bit auth token via private POSIX FD 3
//! on Unix, or immediately-scrubbed `ASTRA_WASM_HOST_AUTH_TOKEN` on Windows — never on CLI argv).
//!
//! Supports WASI 0.2 baseline (`wasi-p2`) and feature-gated WASI 0.3 async streams (`wasi-p3`),
//! dual fuel + rolling epoch deadline metering (handling WASI 0.3 async-yield fuel pause),
//! `StoreLimits` + `ResourceGovernor`-clamped linear memory, host-keyed `0o700` `.cwasm` AOT cache
//! (unconditionally rejecting external/user-supplied `.cwasm`), bounded stream backpressure queue
//! (`<= 64` items, `maxConcurrentStreams = 4`), zero raw `--dir` preopens, and `< 100 ms` abort.

mod aot_cache;
mod auth;
mod framing;
mod json;
mod metering;
mod streams;
mod supervisor;

use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use aot_cache::{
    compute_aot_cache_key, detect_cpu_features, reject_external_cwasm_path,
    validate_guest_wasm_bytes, AotCacheDir,
};
use auth::{
    constant_time_eq, read_expected_token_from_fd, sha256_hex, take_expected_token_from_env,
};
use framing::{
    read_bounded_line, read_frame, write_frame, FLAG_NONE, FRAME_ABORT, FRAME_ERROR, FRAME_HELLO,
    FRAME_JSON_REQ, FRAME_JSON_RES, FRAME_PONG, FRAME_STREAM_EVENT, MAX_FRAME_BYTES,
    MAX_NDJSON_LINE_BYTES,
};
use json::{
    check_json_nesting_depth, json_escape, json_stringify, JsonParser, JsonVal,
    MAX_GUEST_JSON_DEPTH, MAX_HOST_JSON_DEPTH,
};
use metering::{
    DualMeteringState, EpochTicker, MeteringTrap, StoreLimits, StoreLimitsRequest,
    DEFAULT_EPOCH_TICK_MS,
};
use streams::{
    wasi_p3_compiled, StreamBroker, MAX_CONCURRENT_STREAMS, MAX_STREAM_QUEUE_ITEMS,
};
use supervisor::{
    build_scrubbed_child_env, build_wasmtime_run_args, probe_wasmtime_version, ActiveWorkerHandle,
    ActiveWorkerRegistry, WasiTarget,
};

pub const VERSION: &str = "0.4.0";
const DEFAULT_MAX_STDOUT_BYTES: usize = 4 * 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WireMode {
    Ndjson,
    Framed,
}

struct OutputSink {
    mode: WireMode,
    lock: Mutex<()>,
}

impl OutputSink {
    fn new(mode: WireMode) -> Self {
        Self {
            mode,
            lock: Mutex::new(()),
        }
    }

    fn emit(&self, frame_type: u8, json_payload: &str) {
        let _guard = match self.lock.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        let mut stdout = io::stdout().lock();
        match self.mode {
            WireMode::Ndjson => {
                let _ = stdout.write_all(json_payload.as_bytes());
                let _ = stdout.write_all(b"\n");
                let _ = stdout.flush();
            }
            WireMode::Framed => {
                let _ = write_frame(&mut stdout, frame_type, FLAG_NONE, json_payload.as_bytes());
            }
        }
    }
}

struct ServerState {
    wasmtime_bin: Option<PathBuf>,
    wasmtime_version: Option<String>,
    cpu_features: String,
    aot_cache: Option<AotCacheDir>,
    workers: Arc<ActiveWorkerRegistry>,
    streams: Arc<Mutex<StreamBroker>>,
    epoch_ticker: EpochTicker,
    output: Arc<OutputSink>,
}

fn capabilities_json(wasmtime_version: Option<&str>, cpu_features: &str) -> String {
    let wasi03 = wasi_p3_compiled();
    let wt_ver = match wasmtime_version {
        Some(v) => json_escape(v),
        None => "null".to_string(),
    };
    format!(
        "{{\"backend\":\"astra-wasm-host\",\"version\":{},\"protocol\":\"AWHF/1+ndjson\",\"guestProtocol\":\"astra-wasm-v1\",\"wasi02\":true,\"wasi03\":{},\"codeAct\":true,\"codeActStubs\":[\"vfs.read\",\"vfs.search\",\"mcp.call\",\"a11y.query\",\"http.loopbackProbe\"],\"zeroDirPreopens\":true,\"dualMetering\":true,\"asyncYieldFuelPause\":true,\"maxConcurrentStreams\":{},\"maxStreamQueueItems\":{},\"aotCacheKey\":[\"wasmtimeVersion\",\"cpuFeatures\",\"entrySha256\"],\"rejectsExternalCwasm\":true,\"cpuFeatures\":{},\"wasmtimeVersion\":{}}}",
        json_escape(VERSION),
        wasi03,
        MAX_CONCURRENT_STREAMS,
        MAX_STREAM_QUEUE_ITEMS,
        json_escape(cpu_features),
        wt_ver
    )
}

fn version_banner() -> String {
    let features = if wasi_p3_compiled() {
        "wasi-0.2,wasi-0.3"
    } else {
        "wasi-0.2"
    };
    format!("astra-wasm-host {VERSION} ({features}; protocol=AWHF/1+ndjson)")
}

fn print_usage() {
    eprintln!(
        "Usage: astra-wasm-host [--version | --capabilities | serve [--auth-fd 3] [--wasmtime-bin <path>] [--cache-dir <dir>] [--protocol ndjson|framed]]"
    );
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() {
        print_usage();
        std::process::exit(2);
    }

    match args[0].as_str() {
        "--version" | "-V" | "version" => {
            println!("{}", version_banner());
            return;
        }
        "--capabilities" | "capabilities" => {
            let cpu = detect_cpu_features();
            println!("{}", capabilities_json(None, &cpu));
            return;
        }
        "--help" | "-h" => {
            print_usage();
            return;
        }
        "serve" => {}
        other => {
            eprintln!("Unknown subcommand: {other}");
            print_usage();
            std::process::exit(2);
        }
    }

    let mut auth_fd: Option<i32> = None;
    let mut wasmtime_bin: Option<PathBuf> = None;
    let mut cache_dir: Option<PathBuf> = None;
    let mut wire_mode = WireMode::Ndjson;

    let mut i = 1usize;
    while i < args.len() {
        match args[i].as_str() {
            "--auth-fd" => {
                i += 1;
                let raw = args.get(i).unwrap_or_else(|| {
                    eprintln!("Missing value for --auth-fd");
                    std::process::exit(2);
                });
                let fd = raw.parse::<i32>().unwrap_or_else(|_| {
                    eprintln!("Invalid --auth-fd integer: {raw}");
                    std::process::exit(2);
                });
                auth_fd = Some(fd);
            }
            "--wasmtime-bin" => {
                i += 1;
                let raw = args.get(i).unwrap_or_else(|| {
                    eprintln!("Missing value for --wasmtime-bin");
                    std::process::exit(2);
                });
                let p = PathBuf::from(raw);
                if !p.is_absolute() || raw.contains('\0') {
                    eprintln!("Refused non-absolute or unsafe --wasmtime-bin path.");
                    std::process::exit(2);
                }
                wasmtime_bin = Some(p);
            }
            "--cache-dir" => {
                i += 1;
                let raw = args.get(i).unwrap_or_else(|| {
                    eprintln!("Missing value for --cache-dir");
                    std::process::exit(2);
                });
                cache_dir = Some(PathBuf::from(raw));
            }
            "--protocol" => {
                i += 1;
                let raw = args.get(i).map(String::as_str).unwrap_or("");
                wire_mode = match raw {
                    "ndjson" => WireMode::Ndjson,
                    "framed" | "awhf" => WireMode::Framed,
                    _ => {
                        eprintln!("Unsupported --protocol \"{raw}\" (expected ndjson or framed).");
                        std::process::exit(2);
                    }
                };
            }
            other => {
                eprintln!("Unknown serve option: {other}");
                std::process::exit(2);
            }
        }
        i += 1;
    }

    let expected_token = match auth_fd {
        Some(fd) => read_expected_token_from_fd(fd),
        None => take_expected_token_from_env(),
    }
    .unwrap_or_else(|err| {
        eprintln!("Authentication initialization failed: {err}");
        std::process::exit(1);
    });

    let aot_cache = match cache_dir {
        Some(dir) => match AotCacheDir::open_strict(dir) {
            Ok(c) => Some(c),
            Err(err) => {
                eprintln!("AOT cache initialization failed: {err}");
                std::process::exit(1);
            }
        },
        None => None,
    };

    let wasmtime_version = wasmtime_bin
        .as_deref()
        .and_then(|bin| probe_wasmtime_version(bin).ok());

    let state = Arc::new(ServerState {
        wasmtime_bin,
        wasmtime_version,
        cpu_features: detect_cpu_features(),
        aot_cache,
        workers: Arc::new(ActiveWorkerRegistry::new()),
        streams: Arc::new(Mutex::new(StreamBroker::new_default())),
        epoch_ticker: EpochTicker::start(DEFAULT_EPOCH_TICK_MS),
        output: Arc::new(OutputSink::new(wire_mode)),
    });

    if let Err(err) = run_serve_loop(&state, &expected_token, wire_mode) {
        eprintln!("astra-wasm-host fatal error: {err}");
        state.workers.abort_all();
        std::process::exit(1);
    }
    state.workers.abort_all();
}

fn read_incoming_message<R: BufRead>(
    reader: &mut R,
    wire_mode: WireMode,
) -> Result<Option<(u8, String)>, String> {
    match wire_mode {
        WireMode::Ndjson => match read_bounded_line(reader, MAX_FRAME_BYTES)? {
            Some(line) => Ok(Some((FRAME_JSON_REQ, line))),
            None => Ok(None),
        },
        WireMode::Framed => match read_frame(reader, MAX_FRAME_BYTES) {
            Ok(Some(frame)) => {
                let text = String::from_utf8(frame.payload)
                    .map_err(|_| "AWHF frame payload is not valid UTF-8.".to_string())?;
                Ok(Some((frame.msg_type, text)))
            }
            Ok(None) => Ok(None),
            Err(e) => Err(format!("{}: {}", e.code(), e.message())),
        },
    }
}

fn run_serve_loop(
    state: &Arc<ServerState>,
    expected_token: &str,
    wire_mode: WireMode,
) -> Result<(), String> {
    let stdin = io::stdin();
    let mut reader = BufReader::new(stdin.lock());
    let mut authenticated = false;

    while let Some((_frame_type, raw_msg)) = read_incoming_message(&mut reader, wire_mode)? {
        let trimmed = raw_msg.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parsed = match JsonParser::parse_root(trimmed, MAX_HOST_JSON_DEPTH) {
            Ok(val) => val,
            Err(err) => {
                state.output.emit(
                    FRAME_ERROR,
                    &format!(
                        "{{\"kind\":\"error\",\"code\":\"BAD_JSON\",\"error\":{}}}",
                        json_escape(&err)
                    ),
                );
                if !authenticated {
                    return Err("Malformed unauthenticated hello message.".to_string());
                }
                continue;
            }
        };

        let kind = parsed.get("kind").and_then(JsonVal::as_str).unwrap_or("");

        if !authenticated {
            if kind != "hello" {
                state.output.emit(
                    FRAME_ERROR,
                    "{\"kind\":\"error\",\"code\":\"UNAUTHENTICATED\",\"error\":\"First frame must be authenticated hello.\"}",
                );
                return Err("Received command before authenticated hello.".to_string());
            }
            let token = parsed.get("token").and_then(JsonVal::as_str).unwrap_or("");
            if !constant_time_eq(token.as_bytes(), expected_token.as_bytes()) {
                state.output.emit(
                    FRAME_ERROR,
                    "{\"kind\":\"error\",\"code\":\"AUTH_FAILED\",\"error\":\"Session authentication token mismatch.\"}",
                );
                return Err("Session authentication token mismatch.".to_string());
            }
            authenticated = true;
            let nonce_json = parsed
                .get("nonce")
                .and_then(JsonVal::as_str)
                .map(json_escape)
                .unwrap_or_else(|| "null".to_string());
            let caps = capabilities_json(state.wasmtime_version.as_deref(), &state.cpu_features);
            state.output.emit(
                FRAME_HELLO,
                &format!(
                    "{{\"kind\":\"hello_ok\",\"ok\":true,\"nonce\":{nonce_json},\"capabilities\":{caps}}}"
                ),
            );
            continue;
        }

        match kind {
            "ping" => {
                let nonce = parsed
                    .get("nonce")
                    .and_then(JsonVal::as_str)
                    .map(json_escape)
                    .unwrap_or_else(|| "null".to_string());
                let active_workers = state.workers.active_count();
                let active_streams = state
                    .streams
                    .lock()
                    .map(|s| s.active_count())
                    .unwrap_or(0);
                state.output.emit(
                    FRAME_PONG,
                    &format!(
                        "{{\"kind\":\"pong\",\"ok\":true,\"nonce\":{nonce},\"activeWorkers\":{active_workers},\"activeStreams\":{active_streams}}}"
                    ),
                );
            }
            "exec" => {
                handle_exec_command(Arc::clone(state), parsed);
            }
            "codeact_exec" => {
                handle_exec_command(Arc::clone(state), parsed);
            }
            "host_reply" => {
                let run_id = parsed
                    .get("runId")
                    .and_then(JsonVal::as_str)
                    .unwrap_or("");
                let reply_json = parsed
                    .get("frame")
                    .map(json_stringify)
                    .or_else(|| {
                        parsed
                            .get("frameJson")
                            .and_then(JsonVal::as_str)
                            .map(str::to_string)
                    })
                    .unwrap_or_default();
                if let Some(worker) = state.workers.get(run_id) {
                    worker.metering.resume_fuel_after_async_yield();
                    worker.metering.roll_epoch_deadline(50);
                }
                if let Err(err) = state.workers.write_guest_line(run_id, &reply_json) {
                    state.output.emit(
                        FRAME_ERROR,
                        &format!(
                            "{{\"kind\":\"host_reply_error\",\"runId\":{},\"ok\":false,\"error\":{}}}",
                            json_escape(run_id),
                            json_escape(&err)
                        ),
                    );
                }
            }
            "stream_open" => {
                handle_stream_open(state, &parsed);
            }
            "stream_push" => {
                handle_stream_push(state, &parsed);
            }
            "stream_pull" => {
                handle_stream_pull(state, &parsed);
            }
            "stream_close" => {
                let id = parsed
                    .get("id")
                    .and_then(JsonVal::as_str)
                    .unwrap_or("stream-close");
                let stream_id = parsed
                    .get("streamId")
                    .and_then(JsonVal::as_str)
                    .unwrap_or("");
                let closed = state
                    .streams
                    .lock()
                    .map(|mut b| b.close_stream(stream_id))
                    .unwrap_or(false);
                state.output.emit(
                    FRAME_JSON_RES,
                    &format!(
                        "{{\"kind\":\"stream_close_ok\",\"id\":{},\"streamId\":{},\"ok\":true,\"closed\":{closed}}}",
                        json_escape(id),
                        json_escape(stream_id)
                    ),
                );
            }
            "abort" => {
                handle_abort_command(state, &parsed);
            }
            "shutdown" => {
                let report = state.workers.abort_all();
                let closed_streams = state
                    .streams
                    .lock()
                    .map(|mut b| b.close_all())
                    .unwrap_or(0);
                state.output.emit(
                    FRAME_JSON_RES,
                    &format!(
                        "{{\"kind\":\"shutdown_ok\",\"ok\":true,\"killed\":{},\"closedStreams\":{closed_streams},\"elapsedMs\":{}}}",
                        report.killed, report.elapsed_ms
                    ),
                );
                break;
            }
            other => {
                state.output.emit(
                    FRAME_ERROR,
                    &format!(
                        "{{\"kind\":\"error\",\"code\":\"UNKNOWN_COMMAND\",\"error\":{}}}",
                        json_escape(&format!("Unsupported sidecar command \"{other}\"."))
                    ),
                );
            }
        }
    }

    Ok(())
}

fn handle_stream_open(state: &Arc<ServerState>, msg: &JsonVal) {
    let req_id = msg.get("id").and_then(JsonVal::as_str).unwrap_or("stream");
    let run_id = msg.get("runId").and_then(JsonVal::as_str).unwrap_or("host");
    let topics: Vec<String> = msg
        .get("topics")
        .and_then(JsonVal::as_arr)
        .map(|arr| {
            arr.iter()
                .filter_map(JsonVal::as_str)
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let max_depth = msg
        .get("maxQueueDepth")
        .and_then(JsonVal::as_u64)
        .map(|n| n as usize);

    let res = state
        .streams
        .lock()
        .map_err(|_| "Stream broker lock poisoned.".to_string())
        .and_then(|mut broker| {
            broker
                .open_stream(run_id, topics, max_depth)
                .map_err(|e| format!("{}:{}", e.code(), e.message()))
        });

    match res {
        Ok(stream_id) => {
            state.output.emit(
                FRAME_JSON_RES,
                &format!(
                    "{{\"kind\":\"stream_open_ok\",\"id\":{},\"ok\":true,\"streamId\":{},\"maxQueueItems\":{},\"maxConcurrentStreams\":{}}}",
                    json_escape(req_id),
                    json_escape(&stream_id),
                    MAX_STREAM_QUEUE_ITEMS,
                    MAX_CONCURRENT_STREAMS
                ),
            );
        }
        Err(err) => {
            let (code, message) = err.split_once(':').unwrap_or(("STREAM_ERROR", err.as_str()));
            state.output.emit(
                FRAME_ERROR,
                &format!(
                    "{{\"kind\":\"stream_open_err\",\"id\":{},\"ok\":false,\"code\":{},\"error\":{}}}",
                    json_escape(req_id),
                    json_escape(code),
                    json_escape(message)
                ),
            );
        }
    }
}

fn handle_stream_push(state: &Arc<ServerState>, msg: &JsonVal) {
    let req_id = msg.get("id").and_then(JsonVal::as_str).unwrap_or("push");
    let stream_id = msg.get("streamId").and_then(JsonVal::as_str).unwrap_or("");
    let topic = msg
        .get("topic")
        .and_then(JsonVal::as_str)
        .unwrap_or("")
        .to_string();
    let source = msg
        .get("source")
        .and_then(JsonVal::as_str)
        .unwrap_or("host")
        .to_string();
    let timestamp_ms = msg.get("timestampMs").and_then(JsonVal::as_u64).unwrap_or(0);
    let payload_json = msg
        .get("payloadJson")
        .and_then(JsonVal::as_str)
        .map(str::to_string)
        .or_else(|| msg.get("payload").map(json_stringify))
        .unwrap_or_else(|| "{}".to_string());
    let outside_text = msg
        .get("outsideText")
        .and_then(JsonVal::as_bool)
        .unwrap_or(true);

    let res = state
        .streams
        .lock()
        .map_err(|_| "STREAM_ERROR:Stream broker lock poisoned.".to_string())
        .and_then(|mut broker| {
            broker
                .push_event(stream_id, topic, source, timestamp_ms, payload_json, outside_text)
                .map_err(|e| format!("{}:{}", e.code(), e.message()))
        });

    match res {
        Ok(outcome) => {
            state.output.emit(
                FRAME_STREAM_EVENT,
                &format!(
                    "{{\"kind\":\"stream_push_ok\",\"id\":{},\"ok\":true,\"streamId\":{},\"queued\":{},\"capacity\":{},\"highWaterActive\":{}}}",
                    json_escape(req_id),
                    json_escape(stream_id),
                    outcome.queued,
                    outcome.capacity,
                    outcome.high_water_active
                ),
            );
        }
        Err(err) => {
            let (code, message) = err.split_once(':').unwrap_or(("STREAM_ERROR", err.as_str()));
            state.output.emit(
                FRAME_ERROR,
                &format!(
                    "{{\"kind\":\"stream_push_err\",\"id\":{},\"ok\":false,\"streamId\":{},\"code\":{},\"error\":{}}}",
                    json_escape(req_id),
                    json_escape(stream_id),
                    json_escape(code),
                    json_escape(message)
                ),
            );
        }
    }
}

fn handle_stream_pull(state: &Arc<ServerState>, msg: &JsonVal) {
    let req_id = msg.get("id").and_then(JsonVal::as_str).unwrap_or("pull");
    let stream_id = msg.get("streamId").and_then(JsonVal::as_str).unwrap_or("");
    let max_items = msg
        .get("maxItems")
        .and_then(JsonVal::as_u64)
        .unwrap_or(16) as usize;

    let res = state
        .streams
        .lock()
        .map_err(|_| "STREAM_ERROR:Stream broker lock poisoned.".to_string())
        .and_then(|mut broker| {
            broker
                .pull_events(stream_id, max_items)
                .map_err(|e| format!("{}:{}", e.code(), e.message()))
        });

    match res {
        Ok((events, eof)) => {
            let mut arr = String::from("[");
            for (idx, ev) in events.iter().enumerate() {
                if idx > 0 {
                    arr.push(',');
                }
                arr.push_str(&format!(
                    "{{\"seq\":{},\"topic\":{},\"source\":{},\"timestampMs\":{},\"payloadJson\":{},\"outsideText\":{}}}",
                    ev.seq,
                    json_escape(&ev.topic),
                    json_escape(&ev.source),
                    ev.timestamp_ms,
                    json_escape(&ev.payload_json),
                    ev.outside_text
                ));
            }
            arr.push(']');
            state.output.emit(
                FRAME_STREAM_EVENT,
                &format!(
                    "{{\"kind\":\"stream_pull_ok\",\"id\":{},\"ok\":true,\"streamId\":{},\"events\":{arr},\"eof\":{eof}}}",
                    json_escape(req_id),
                    json_escape(stream_id)
                ),
            );
        }
        Err(err) => {
            let (code, message) = err.split_once(':').unwrap_or(("STREAM_ERROR", err.as_str()));
            state.output.emit(
                FRAME_ERROR,
                &format!(
                    "{{\"kind\":\"stream_pull_err\",\"id\":{},\"ok\":false,\"streamId\":{},\"code\":{},\"error\":{}}}",
                    json_escape(req_id),
                    json_escape(stream_id),
                    json_escape(code),
                    json_escape(message)
                ),
            );
        }
    }
}

fn handle_abort_command(state: &Arc<ServerState>, msg: &JsonVal) {
    let req_id = msg.get("id").and_then(JsonVal::as_str).unwrap_or("abort");
    let reason = msg
        .get("reason")
        .and_then(JsonVal::as_str)
        .unwrap_or("Worker aborted by host (revocation / handsOff / GameMode).");

    let report = if let Some(run_id) = msg.get("runId").and_then(JsonVal::as_str) {
        if let Ok(mut b) = state.streams.lock() {
            b.close_for_run(run_id);
        }
        state.workers.abort_by_run_id(run_id)
    } else if let Some(plugin_id) = msg.get("pluginId").and_then(JsonVal::as_str) {
        state.workers.abort_by_plugin_id(plugin_id)
    } else if let Some(pub_key) = msg.get("publisherKeyId").and_then(JsonVal::as_str) {
        state.workers.abort_by_publisher_key(pub_key)
    } else {
        if let Ok(mut b) = state.streams.lock() {
            b.close_all();
        }
        state.workers.abort_all()
    };

    let plugin_ids_json: Vec<String> = report.plugin_ids.iter().map(|p| json_escape(p)).collect();
    state.output.emit(
        FRAME_ABORT,
        &format!(
            "{{\"kind\":\"abort_ok\",\"id\":{},\"ok\":true,\"matched\":{},\"killed\":{},\"elapsedMs\":{},\"pluginIds\":[{}],\"reason\":{}}}",
            json_escape(req_id),
            report.matched,
            report.killed,
            report.elapsed_ms,
            plugin_ids_json.join(","),
            json_escape(reason)
        ),
    );
}

fn emit_exec_failure(
    output: &OutputSink,
    run_id: &str,
    code: &str,
    error: &str,
    blocked: bool,
) {
    output.emit(
        FRAME_JSON_RES,
        &format!(
            "{{\"kind\":\"exec_result\",\"runId\":{},\"ok\":false,\"blocked\":{blocked},\"timedOut\":false,\"aborted\":false,\"code\":{},\"error\":{}}}",
            json_escape(run_id),
            json_escape(code),
            json_escape(error)
        ),
    );
}

fn handle_exec_command(state: Arc<ServerState>, msg: JsonVal) {
    let run_id = msg
        .get("runId")
        .and_then(JsonVal::as_str)
        .unwrap_or("run-0")
        .to_string();

    // Spawn worker orchestration on its own thread so the control loop can ALWAYS process
    // `host_reply` and `< 100 ms` `abort` commands immediately without blocking!
    thread::spawn(move || {
        execute_worker_run(&state, &run_id, &msg);
    });
}

fn execute_worker_run(state: &Arc<ServerState>, run_id: &str, msg: &JsonVal) {
    let plugin_id = msg
        .get("pluginId")
        .and_then(JsonVal::as_str)
        .unwrap_or("unknown")
        .to_string();
    let publisher_key_id = msg
        .get("publisherKeyId")
        .and_then(JsonVal::as_str)
        .map(str::to_string);

    let preopens_count = msg
        .get("preopens")
        .and_then(JsonVal::as_arr)
        .map(|a| a.len())
        .unwrap_or(0);
    if preopens_count > 0 {
        emit_exec_failure(
            &state.output,
            run_id,
            "PREOPEN_FORBIDDEN",
            "Refused unsafe --dir preopen: raw directory preopens are unconditionally disabled.",
            true,
        );
        return;
    }

    let wasm_path_str = match msg.get("wasmFilePath").and_then(JsonVal::as_str) {
        Some(p) if !p.is_empty() && !p.contains('\0') => p,
        _ => {
            emit_exec_failure(
                &state.output,
                run_id,
                "INVALID_WASM_PATH",
                "exec requires an absolute local wasmFilePath.",
                true,
            );
            return;
        }
    };
    let wasm_path = PathBuf::from(wasm_path_str);
    if !wasm_path.is_absolute() {
        emit_exec_failure(
            &state.output,
            run_id,
            "INVALID_WASM_PATH",
            "wasmFilePath must be an absolute local path.",
            true,
        );
        return;
    }
    if let Err(err) = reject_external_cwasm_path(&wasm_path) {
        emit_exec_failure(&state.output, run_id, "EXTERNAL_CWASM_REFUSED", &err, true);
        return;
    }

    let wasm_bytes = match fs::read(&wasm_path) {
        Ok(b) => b,
        Err(err) => {
            emit_exec_failure(
                &state.output,
                run_id,
                "WASM_READ_ERROR",
                &format!("Could not read staged WASM binary: {err}"),
                true,
            );
            return;
        }
    };
    if let Err(err) = validate_guest_wasm_bytes(&wasm_bytes) {
        emit_exec_failure(&state.output, run_id, "INVALID_WASM_BINARY", &err, true);
        return;
    }
    let entry_sha256 = sha256_hex(&wasm_bytes);

    let wasi_target = match WasiTarget::parse(
        msg.get("wasiTarget")
            .and_then(JsonVal::as_str)
            .unwrap_or("wasi-0.2"),
    ) {
        Ok(t) => t,
        Err(err) => {
            emit_exec_failure(&state.output, run_id, "INVALID_WASI_TARGET", &err, true);
            return;
        }
    };

    let limits = match StoreLimits::clamp(&StoreLimitsRequest {
        requested_memory_bytes: msg.get("memoryBytes").and_then(JsonVal::as_u64),
        manifest_max_memory_bytes: msg.get("manifestMaxMemoryBytes").and_then(JsonVal::as_u64),
        governor_budget_bytes: msg.get("governorBudgetBytes").and_then(JsonVal::as_u64),
        fuel: msg.get("fuel").and_then(JsonVal::as_u64),
        timeout_ms: msg.get("timeoutMs").and_then(JsonVal::as_u64),
        epoch_tick_ms: Some(state.epoch_ticker.tick_ms()),
        max_instances: msg
            .get("maxInstances")
            .and_then(JsonVal::as_u64)
            .map(|n| n as u32),
        max_tables: msg
            .get("maxTables")
            .and_then(JsonVal::as_u64)
            .map(|n| n as u32),
        max_memories: msg
            .get("maxMemories")
            .and_then(JsonVal::as_u64)
            .map(|n| n as u32),
        max_component_handles: msg
            .get("maxComponentHandles")
            .and_then(JsonVal::as_u64)
            .map(|n| n as u32),
        max_resources: msg
            .get("maxResources")
            .and_then(JsonVal::as_u64)
            .map(|n| n as u32),
        max_wasm_stack_bytes: msg.get("maxWasmStackBytes").and_then(JsonVal::as_u64),
    }) {
        Ok(l) => l,
        Err(err) => {
            emit_exec_failure(&state.output, run_id, "RESOURCE_CAP_EXCEEDED", &err, true);
            return;
        }
    };

    let wasmtime_bin = match msg
        .get("wasmtimeBin")
        .and_then(JsonVal::as_str)
        .filter(|s| !s.is_empty() && !s.contains('\0'))
        .map(PathBuf::from)
        .or_else(|| state.wasmtime_bin.clone())
    {
        Some(p) if p.is_absolute() => p,
        _ => {
            emit_exec_failure(
                &state.output,
                run_id,
                "WASMTIME_UNAVAILABLE",
                "No verified absolute wasmtime binary configured for astra-wasm-host.",
                true,
            );
            return;
        }
    };

    let scrubbed_env = build_scrubbed_child_env();
    let wasmtime_ver = state
        .wasmtime_version
        .clone()
        .or_else(|| probe_wasmtime_version(&wasmtime_bin).ok())
        .unwrap_or_else(|| "unknown".to_string());

    let aot_cache_key =
        compute_aot_cache_key(&wasmtime_ver, &state.cpu_features, &entry_sha256).ok();

    let mut run_module_path = wasm_path.clone();
    let mut host_owned_precompiled = false;
    let mut aot_cache_hit = false;

    let use_aot_cache = msg
        .get("useAotCache")
        .and_then(JsonVal::as_bool)
        .unwrap_or(true);
    let cache_dir_opt = match msg.get("cacheDir").and_then(JsonVal::as_str) {
        Some(raw) if !raw.is_empty() => match AotCacheDir::open_strict(PathBuf::from(raw)) {
            Ok(c) => Some(c),
            Err(err) => {
                emit_exec_failure(&state.output, run_id, "AOT_CACHE_INVALID", &err, true);
                return;
            }
        },
        _ => state.aot_cache.clone(),
    };

    if use_aot_cache {
        if let Some(ref cache) = cache_dir_opt {
            if let Ok((cwasm_path, hit)) = cache.get_or_compile(
                &wasmtime_bin,
                &wasmtime_ver,
                &state.cpu_features,
                &wasm_path,
                &entry_sha256,
                wasi_target == WasiTarget::Wasi03,
                &scrubbed_env,
            ) {
                run_module_path = cwasm_path;
                host_owned_precompiled = true;
                aot_cache_hit = hit;
            }
        }
    }

    let run_args = match build_wasmtime_run_args(
        &run_module_path,
        &limits,
        wasi_target,
        host_owned_precompiled,
        preopens_count,
    ) {
        Ok(a) => a,
        Err(err) => {
            emit_exec_failure(&state.output, run_id, "SANDBOX_ARGS_REFUSED", &err, true);
            return;
        }
    };

    let cwd_dir = wasm_path.parent().unwrap_or_else(|| Path::new("/tmp"));
    let mut cmd = Command::new(&wasmtime_bin);
    cmd.env_clear();
    for (k, v) in &scrubbed_env {
        cmd.env(k, v);
    }
    cmd.current_dir(cwd_dir)
        .args(&run_args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            emit_exec_failure(
                &state.output,
                run_id,
                "SPAWN_FAILED",
                &format!("Failed spawning wasmtime worker: {err}"),
                true,
            );
            return;
        }
    };

    let pid = child.id();
    let child_stdin = child.stdin.take();
    let child_stdout = child.stdout.take();
    let child_stderr = child.stderr.take();

    let hard_ticks = (limits.timeout_ms / limits.epoch_tick_ms.max(1)).max(10) + 50;
    let metering = Arc::new(DualMeteringState::new(
        limits.fuel,
        state.epoch_ticker.clock(),
        hard_ticks,
        hard_ticks,
    ));
    let exited = Arc::new(AtomicBool::new(false));
    let aborted = Arc::new(AtomicBool::new(false));
    let stdin_arc = Arc::new(Mutex::new(child_stdin));
    let child_arc = Arc::new(Mutex::new(Some(child)));

    let handle = Arc::new(ActiveWorkerHandle {
        run_id: run_id.to_string(),
        plugin_id,
        publisher_key_id,
        pid,
        exited: Arc::clone(&exited),
        aborted: Arc::clone(&aborted),
        metering: Arc::clone(&metering),
        stdin: Arc::clone(&stdin_arc),
        child: Arc::clone(&child_arc),
    });
    state.workers.register(Arc::clone(&handle));

    // Deliver the initial `invokePayload` to guest stdin if supplied.
    if let Some(invoke_val) = msg.get("invokePayload") {
        let payload_line = json_stringify(invoke_val);
        let _ = state.workers.write_guest_line(run_id, &payload_line);
    } else if let Some(invoke_raw) = msg.get("invokePayloadJson").and_then(JsonVal::as_str) {
        let _ = state.workers.write_guest_line(run_id, invoke_raw);
    }

    let max_stdout_bytes = msg
        .get("maxStdoutBytes")
        .and_then(JsonVal::as_u64)
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_MAX_STDOUT_BYTES);
    let max_stderr_bytes = msg
        .get("maxStderrBytes")
        .and_then(JsonVal::as_u64)
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_MAX_STDERR_BYTES);

    // Watchdog thread enforcing rolling epoch deadline (catches WASI 0.3 async-yield stalls too!).
    let timed_out = Arc::new(AtomicBool::new(false));
    let watchdog_stop = Arc::new(AtomicBool::new(false));
    let wd_handle = {
        let workers = Arc::clone(&state.workers);
        let run_id_s = run_id.to_string();
        let metering_c = Arc::clone(&metering);
        let exited_c = Arc::clone(&exited);
        let timed_out_c = Arc::clone(&timed_out);
        let stop_c = Arc::clone(&watchdog_stop);
        let tick = Duration::from_millis(limits.epoch_tick_ms.max(5));
        thread::spawn(move || {
            while !stop_c.load(Ordering::Acquire) && !exited_c.load(Ordering::Acquire) {
                match metering_c.check_deadline() {
                    Ok(()) => thread::sleep(tick),
                    Err(MeteringTrap::EpochDeadlineExceeded) => {
                        timed_out_c.store(true, Ordering::Release);
                        workers.abort_by_run_id(&run_id_s);
                        break;
                    }
                    Err(MeteringTrap::Aborted) | Err(MeteringTrap::FuelExhausted) => {
                        break;
                    }
                }
            }
        })
    };

    // Stderr collector thread (strictly byte-capped).
    let stderr_thread = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(mut err_pipe) = child_stderr {
            let mut limited = err_pipe.by_ref().take(max_stderr_bytes as u64);
            let _ = limited.read_to_end(&mut buf);
        }
        String::from_utf8_lossy(&buf).to_string()
    });

    // Stdout line loop forwarding guest hostcalls to parent and capturing `result` frame.
    let mut stdout_collected = String::new();
    let mut output_exceeded = false;
    let mut protocol_violation: Option<String> = None;
    let mut final_frame_json: Option<String> = None;

    if let Some(out_pipe) = child_stdout {
        let mut out_reader = BufReader::new(out_pipe);
        loop {
            match read_bounded_line(&mut out_reader, MAX_NDJSON_LINE_BYTES) {
                Ok(Some(line)) => {
                    if stdout_collected.len() + line.len() + 1 > max_stdout_bytes {
                        output_exceeded = true;
                        state.workers.abort_by_run_id(run_id);
                        break;
                    }
                    stdout_collected.push_str(&line);
                    stdout_collected.push('\n');

                    let trimmed = line.trim();
                    if !trimmed.starts_with('{') {
                        continue;
                    }
                    if let Err(depth) = check_json_nesting_depth(trimmed, MAX_GUEST_JSON_DEPTH) {
                        protocol_violation = Some(format!(
                            "Plugin NDJSON frame exceeded maximum nesting depth ({MAX_GUEST_JSON_DEPTH}; saw {depth})."
                        ));
                        state.workers.abort_by_run_id(run_id);
                        break;
                    }
                    if let Ok(frame_val) = JsonParser::parse_root(trimmed, MAX_GUEST_JSON_DEPTH) {
                        let kind = frame_val.get("kind").and_then(JsonVal::as_str).unwrap_or("");
                        if is_guest_hostcall_kind(kind) {
                            metering.pause_fuel_for_async_yield();
                            state.output.emit(
                                FRAME_JSON_REQ,
                                &format!(
                                    "{{\"kind\":\"guest_hostcall\",\"runId\":{},\"frame\":{}}}",
                                    json_escape(run_id),
                                    trimmed
                                ),
                            );
                        } else if kind == "result" || frame_val.get("ok").and_then(JsonVal::as_bool).is_some() {
                            final_frame_json = Some(trimmed.to_string());
                            if let Ok(mut sg) = stdin_arc.lock() {
                                let _ = sg.take();
                            }
                        }
                    }
                }
                Ok(None) => break,
                Err(err) => {
                    protocol_violation = Some(err);
                    state.workers.abort_by_run_id(run_id);
                    break;
                }
            }
        }
    }

    // Reap child process cleanly.
    let mut exit_code: Option<i32> = None;
    let reap_start = Instant::now();
    while reap_start.elapsed() < Duration::from_millis(200) {
        let done = {
            if let Ok(mut cg) = child_arc.lock() {
                if let Some(ref mut c) = *cg {
                    match c.try_wait() {
                        Ok(Some(status)) => {
                            exit_code = status.code();
                            true
                        }
                        Ok(None) => false,
                        Err(_) => true,
                    }
                } else {
                    true
                }
            } else {
                true
            }
        };
        if done {
            break;
        }
        thread::sleep(Duration::from_millis(2));
    }
    exited.store(true, Ordering::Release);
    watchdog_stop.store(true, Ordering::Release);
    let _ = wd_handle.join();
    let stderr_collected = stderr_thread.join().unwrap_or_default();

    if let Ok(mut b) = state.streams.lock() {
        b.close_for_run(run_id);
    }
    state.workers.unregister(run_id);

    let was_aborted = aborted.load(Ordering::Acquire);
    let was_timed_out = timed_out.load(Ordering::Acquire);
    let exit_code_json = exit_code
        .map(|c| c.to_string())
        .unwrap_or_else(|| "null".to_string());
    let final_json = final_frame_json.unwrap_or_else(|| "null".to_string());
    let violation_json = protocol_violation
        .as_deref()
        .map(json_escape)
        .unwrap_or_else(|| "null".to_string());
    let cache_key_json = aot_cache_key
        .as_deref()
        .map(json_escape)
        .unwrap_or_else(|| "null".to_string());

    state.output.emit(
        FRAME_JSON_RES,
        &format!(
            "{{\"kind\":\"exec_result\",\"runId\":{},\"ok\":true,\"exitCode\":{exit_code_json},\"timedOut\":{was_timed_out},\"aborted\":{was_aborted},\"outputExceeded\":{output_exceeded},\"protocolViolation\":{violation_json},\"wasiTarget\":{},\"effectiveMemoryBytes\":{},\"aotCacheHit\":{aot_cache_hit},\"aotCacheKey\":{cache_key_json},\"stdout\":{},\"stderr\":{},\"finalFrame\":{final_json}}}",
            json_escape(run_id),
            json_escape(wasi_target.as_str()),
            limits.memory_bytes,
            json_escape(&stdout_collected),
            json_escape(&stderr_collected),
        ),
    );
}

fn is_guest_hostcall_kind(kind: &str) -> bool {
    matches!(
        kind,
        "host_http"
            | "host_http_stream"
            | "host_vfs_read"
            | "host_vfs_list"
            | "host_vfs_stat"
            | "host_vfs_write"
            | "host_vfs_mkdir"
            | "host_vfs_rename"
            | "host_embed"
            | "host_kv_get"
            | "host_kv_set"
            | "host_kv_delete"
            | "host_kv_list"
            | "host_ws_open"
            | "host_ws_send"
            | "host_ws_recv"
            | "host_ws_close"
            | "host_ws_exchange"
            | "subscribe_events"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::sync::atomic::AtomicU64;

    #[test]
    fn test_sha256_nist_vectors_and_constant_time_eq() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert!(constant_time_eq(b"abcdef0123456789", b"abcdef0123456789"));
        assert!(!constant_time_eq(b"abcdef0123456789", b"abcdef0123456780"));
        assert!(!constant_time_eq(b"short", b"longer-string"));
    }

    #[test]
    fn test_awhf_binary_framing_and_error_rejection() {
        let mut wire = Vec::new();
        write_frame(&mut wire, FRAME_HELLO, FLAG_NONE, br#"{"kind":"hello"}"#).unwrap();
        let mut cursor = Cursor::new(wire);
        let decoded = read_frame(&mut cursor, MAX_FRAME_BYTES).unwrap().unwrap();
        assert_eq!(decoded.msg_type, FRAME_HELLO);
        assert_eq!(decoded.payload, br#"{"kind":"hello"}"#);
        assert!(read_frame(&mut cursor, MAX_FRAME_BYTES).unwrap().is_none());

        let mut bad_magic = Cursor::new(b"NOPE\x01\x01\x00\x00\x00\x00\x00\x00".to_vec());
        assert_eq!(
            read_frame(&mut bad_magic, MAX_FRAME_BYTES).unwrap_err(),
            framing::FrameError::BadMagic
        );

        let mut bad_ver = Cursor::new(b"AWHF\x09\x01\x00\x00\x00\x00\x00\x00".to_vec());
        assert_eq!(
            read_frame(&mut bad_ver, MAX_FRAME_BYTES).unwrap_err(),
            framing::FrameError::UnsupportedVersion(9)
        );
    }

    #[test]
    fn test_json_nesting_depth_bomb_rejected() {
        let deep = format!("{}{}", "[".repeat(32), "]".repeat(32));
        assert!(check_json_nesting_depth(&deep, MAX_GUEST_JSON_DEPTH).is_err());
        assert!(JsonParser::parse_root(&deep, MAX_GUEST_JSON_DEPTH).is_err());

        let ok = "{\"a\":{\"b\":[1,2,3]}}";
        assert!(JsonParser::parse_root(ok, MAX_GUEST_JSON_DEPTH).is_ok());
    }

    #[test]
    fn test_dual_fuel_and_rolling_epoch_with_async_yield_pause() {
        let clock = Arc::new(AtomicU64::new(10));
        let state = DualMeteringState::new(100, Arc::clone(&clock), 5, 12);

        // Normal synchronous fuel consumption.
        assert_eq!(state.consume_fuel(40).unwrap(), 60);

        // WASI 0.3 async yield: fuel pauses while awaiting host I/O!
        state.pause_fuel_for_async_yield();
        assert!(state.is_fuel_paused());
        assert_eq!(state.consume_fuel(40).unwrap(), 60);

        // Advance epoch past rolling window (10 + 5 = 15) while fuel is still paused!
        clock.store(15, Ordering::Release);
        assert_eq!(
            state.consume_fuel(1),
            Err(MeteringTrap::EpochDeadlineExceeded)
        );

        // Rolling deadline extends on progress, strictly clamped by hard ceiling (10 + 12 = 22).
        clock.store(14, Ordering::Release);
        let rolled = state.roll_epoch_deadline(100);
        assert_eq!(rolled, 22);
        state.resume_fuel_after_async_yield();
        assert_eq!(state.consume_fuel(60).unwrap(), 0);
        assert_eq!(state.consume_fuel(1), Err(MeteringTrap::FuelExhausted));
    }

    #[test]
    fn test_store_limits_governor_clamping() {
        let clamped = StoreLimits::clamp(&StoreLimitsRequest {
            requested_memory_bytes: Some(128 * 1024 * 1024),
            manifest_max_memory_bytes: Some(64 * 1024 * 1024),
            governor_budget_bytes: Some(32 * 1024 * 1024),
            fuel: Some(9_999_999_999_999),
            timeout_ms: Some(999_999),
            ..Default::default()
        })
        .unwrap();
        assert_eq!(clamped.memory_bytes, 32 * 1024 * 1024);
        assert_eq!(clamped.fuel, metering::MAX_WASM_FUEL);
        assert_eq!(clamped.timeout_ms, metering::MAX_TIMEOUT_MS);
        assert!(clamped.trap_on_grow_failure);

        // Fails closed when ResourceGovernor leaves < 4 MiB.
        assert!(StoreLimits::clamp(&StoreLimitsRequest {
            governor_budget_bytes: Some(2 * 1024 * 1024),
            ..Default::default()
        })
        .is_err());
    }

    #[test]
    fn test_aot_cache_key_and_security_rejections() {
        let sha_a = "a".repeat(64);
        let sha_b = "b".repeat(64);
        let k1 = compute_aot_cache_key("51.0.1", "x86_64,linux,avx2", &sha_a).unwrap();
        let k2 = compute_aot_cache_key("51.0.2", "x86_64,linux,avx2", &sha_a).unwrap();
        let k3 = compute_aot_cache_key("51.0.1", "x86_64,linux,sse4.2", &sha_a).unwrap();
        let k4 = compute_aot_cache_key("51.0.1", "x86_64,linux,avx2", &sha_b).unwrap();
        assert_ne!(k1, k2);
        assert_ne!(k1, k3);
        assert_ne!(k1, k4);
        assert_eq!(k1.len(), 64);

        // Reject external .cwasm paths & ELF/PE/Mach-O magic bytes unconditionally!
        assert!(reject_external_cwasm_path(Path::new("/tmp/evil.cwasm")).is_err());
        assert!(reject_external_cwasm_path(Path::new("/tmp/ok.wasm")).is_ok());
        assert!(validate_guest_wasm_bytes(b"\x7fELF\x02\x01\x01\x00extra").is_err());
        assert!(validate_guest_wasm_bytes(b"MZ\x90\x00\x03\x00\x00\x00").is_err());
        assert_eq!(
            validate_guest_wasm_bytes(&[0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00]).unwrap(),
            aot_cache::WasmFormat::Component
        );

        // Strict 0o700 permission enforcement on Unix.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let base = env::temp_dir().join(format!("astra-aot-test-{}", std::process::id()));
            let _ = fs::remove_dir_all(&base);
            fs::create_dir_all(&base).unwrap();
            let insecure = base.join("insecure-755");
            fs::create_dir(&insecure).unwrap();
            fs::set_permissions(&insecure, fs::Permissions::from_mode(0o755)).unwrap();
            assert!(AotCacheDir::open_strict(insecure).is_err());

            let secure = base.join("secure-700");
            let cache = AotCacheDir::open_strict(secure).unwrap();
            assert!(cache.lookup(&k1).unwrap().is_none());
            let written = cache.store_atomic(&k1, b"host-compiled-payload").unwrap();
            assert_eq!(cache.lookup(&k1).unwrap().unwrap(), written);
            let _ = fs::remove_dir_all(&base);
        }
    }

    #[test]
    fn test_bounded_stream_backpressure_and_concurrency_caps() {
        // Feature-disabled broker refuses open_stream fail-closed.
        let mut disabled = StreamBroker::new(false, MAX_CONCURRENT_STREAMS, MAX_STREAM_QUEUE_ITEMS);
        let err = disabled
            .open_stream("run-1", vec!["telemetry".to_string()], None)
            .unwrap_err();
        assert_eq!(err.code(), "WASI_P3_FEATURE_DISABLED");

        // Enabled broker enforces maxConcurrentStreams = 4 and queue <= 64.
        let mut broker = StreamBroker::new(true, MAX_CONCURRENT_STREAMS, MAX_STREAM_QUEUE_ITEMS);
        let mut ids = Vec::new();
        for i in 0..4 {
            let sid = broker
                .open_stream("run-1", vec![format!("topic-{i}")], None)
                .unwrap();
            ids.push(sid);
        }
        let fifth = broker
            .open_stream("run-1", vec!["topic-4".to_string()], None)
            .unwrap_err();
        assert_eq!(fifth.code(), "CONCURRENCY_LIMIT");

        // Fill stream 0 to exact cap of 64 items; 65th item must fail with BACKPRESSURE_FULL!
        for seq in 0..64u64 {
            let out = broker
                .push_event(
                    &ids[0],
                    "topic-0".to_string(),
                    "test".to_string(),
                    seq,
                    "{}".to_string(),
                    true,
                )
                .unwrap();
            assert_eq!(out.queued, (seq + 1) as usize);
            if out.queued >= 48 {
                assert!(out.high_water_active);
            }
        }
        let overflow = broker
            .push_event(
                &ids[0],
                "topic-0".to_string(),
                "test".to_string(),
                65,
                "{}".to_string(),
                true,
            )
            .unwrap_err();
        assert_eq!(overflow.code(), "BACKPRESSURE_FULL");

        // Pull 50 items (down to 14 <= low water 16) and confirm pushing works again!
        let (pulled, eof) = broker.pull_events(&ids[0], 50).unwrap();
        assert_eq!(pulled.len(), 50);
        assert!(!eof);
        let pushed_again = broker
            .push_event(
                &ids[0],
                "topic-0".to_string(),
                "test".to_string(),
                66,
                "{}".to_string(),
                true,
            )
            .unwrap();
        assert_eq!(pushed_again.queued, 15);
        assert!(!pushed_again.high_water_active);
    }

    #[test]
    fn test_zero_dir_preopens_enforced_in_wasmtime_args() {
        let limits = StoreLimits::clamp(&StoreLimitsRequest::default()).unwrap();
        assert!(
            build_wasmtime_run_args(Path::new("/tmp/a.wasm"), &limits, WasiTarget::Wasi02, false, 1)
                .is_err()
        );
        let ok_args =
            build_wasmtime_run_args(Path::new("/tmp/a.wasm"), &limits, WasiTarget::Wasi02, false, 0)
                .unwrap();
        assert!(!ok_args.iter().any(|a| a == "--dir"));
        assert!(ok_args.iter().any(|a| a == "inherit-env=n"));
        assert!(ok_args.iter().any(|a| a == "inherit-network=n"));
        assert!(ok_args.iter().any(|a| a == "p3=n"));
        assert!(!ok_args.iter().any(|a| a == "--allow-precompiled"));

        let p3_args =
            build_wasmtime_run_args(Path::new("/tmp/a.cwasm"), &limits, WasiTarget::Wasi03, true, 0)
                .unwrap();
        assert!(p3_args.iter().any(|a| a == "p3=y"));
        assert!(p3_args.iter().any(|a| a == "component-model-async=y"));
        assert!(p3_args.iter().any(|a| a == "--allow-precompiled"));
    }

    #[test]
    fn test_live_worker_abort_under_100ms() {
        // Spawn a real sleeping child process (`sleep 30` on Unix) and prove ActiveWorkerRegistry
        // aborts and kills it cleanly in < 100 ms!
        #[cfg(unix)]
        {
            let ticker = EpochTicker::start(10);
            let child = Command::new("/bin/sleep")
                .arg("30")
                .stdin(Stdio::piped())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .expect("spawn /bin/sleep");
            let pid = child.id();
            let reg = ActiveWorkerRegistry::new();
            let handle = Arc::new(ActiveWorkerHandle {
                run_id: "abort-bench-1".to_string(),
                plugin_id: "test-plugin".to_string(),
                publisher_key_id: Some("pub-key-1".to_string()),
                pid,
                exited: Arc::new(AtomicBool::new(false)),
                aborted: Arc::new(AtomicBool::new(false)),
                metering: Arc::new(DualMeteringState::new(100_000, ticker.clock(), 100, 100)),
                stdin: Arc::new(Mutex::new(None)),
                child: Arc::new(Mutex::new(Some(child))),
            });
            reg.register(handle);
            let report = reg.abort_by_publisher_key("pub-key-1");
            assert_eq!(report.matched, 1);
            assert_eq!(report.killed, 1);
            assert!(
                report.elapsed_ms < 100,
                "Expected < 100 ms abort, took {} ms",
                report.elapsed_ms
            );
            ticker.stop();
        }
    }

    #[test]
    fn test_feature_flag_wasi_p3_reported_truthfully() {
        let caps = capabilities_json(Some("51.0.1"), &detect_cpu_features());
        let expected_flag = if cfg!(feature = "wasi-p3") {
            "\"wasi03\":true"
        } else {
            "\"wasi03\":false"
        };
        assert!(caps.contains(expected_flag), "caps was: {caps}");
        assert!(caps.contains("\"wasi02\":true"));
        assert!(caps.contains("\"maxConcurrentStreams\":4"));
        assert!(caps.contains("\"maxStreamQueueItems\":64"));
        assert!(caps.contains("\"zeroDirPreopens\":true"));
        assert!(caps.contains("\"rejectsExternalCwasm\":true"));
        assert!(caps.contains("\"codeAct\":true"));
        assert!(caps.contains("http.loopbackProbe"));
    }

    #[test]
    fn test_live_codeact_wasi03_guest_executes_with_zero_preopens_and_fuel_cap() {
        let home = env::var("HOME").unwrap_or_default();
        let candidates = [
            PathBuf::from(format!("{home}/.local/bin/wasmtime")),
            PathBuf::from(format!("{home}/.wasmtime/bin/wasmtime")),
            PathBuf::from("/usr/local/bin/wasmtime"),
            PathBuf::from("/usr/bin/wasmtime"),
        ];
        let Some(wasmtime_bin) = candidates.into_iter().find(|p| p.is_file()) else {
            return;
        };
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let codeact_wasm = manifest_dir.join("codeact-guest/codeact_runtime.wasm");
        if !codeact_wasm.is_file() {
            return;
        }
        let limits = StoreLimits::clamp(&StoreLimitsRequest {
            fuel: Some(50_000_000),
            requested_memory_bytes: Some(16 * 1024 * 1024),
            timeout_ms: Some(5_000),
            ..StoreLimitsRequest::default()
        })
        .unwrap();
        let args =
            build_wasmtime_run_args(&codeact_wasm, &limits, WasiTarget::Wasi03, false, 0).unwrap();
        assert!(!args.iter().any(|a| a.contains("--dir")));
        assert!(args.iter().any(|a| a == "p3=y"));

        let mut child = Command::new(&wasmtime_bin)
            .env_clear()
            .envs(build_scrubbed_child_env())
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn wasmtime codeact guest");
        {
            let mut stdin = child.stdin.take().unwrap();
            writeln!(
                stdin,
                "{{\"kind\":\"codeact_run\",\"script\":\"let acc = 0; for (let n of params.vals) {{ acc = acc + n; }} return acc;\",\"params\":{{\"vals\":[3,4,5]}}}}"
            )
            .unwrap();
        }
        let out = child.wait_with_output().expect("wait codeact guest");
        assert!(
            out.status.success(),
            "codeact guest failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(stdout.contains("\"result\":12"), "stdout={stdout}");
    }

    #[test]
    fn test_live_aot_cache_compile_and_execute_with_host_wasmtime() {
        let home = env::var("HOME").unwrap_or_default();
        let candidates = [
            PathBuf::from(format!("{home}/.local/bin/wasmtime")),
            PathBuf::from(format!("{home}/.wasmtime/bin/wasmtime")),
            PathBuf::from("/usr/local/bin/wasmtime"),
            PathBuf::from("/usr/bin/wasmtime"),
        ];
        let Some(wasmtime_bin) = candidates.into_iter().find(|p| p.is_file()) else {
            return;
        };
        let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let example_wasm = manifest_dir.join("../../examples/wasm-plugin/plugin.wasm");
        if !example_wasm.is_file() {
            return;
        }
        let ver = probe_wasmtime_version(&wasmtime_bin).expect("probe host wasmtime");
        let wasm_bytes = fs::read(&example_wasm).expect("read example wasm");
        assert_eq!(
            validate_guest_wasm_bytes(&wasm_bytes).expect("valid component"),
            aot_cache::WasmFormat::Component
        );
        let entry_sha = sha256_hex(&wasm_bytes);
        let cpu = detect_cpu_features();
        let cache_root =
            env::temp_dir().join(format!("astra-live-aot-{}", std::process::id()));
        let _ = fs::remove_dir_all(&cache_root);
        let cache = AotCacheDir::open_strict(cache_root.clone()).expect("open 0700 cache");
        assert_eq!(cache.root(), cache_root.as_path());

        let env_scrub = build_scrubbed_child_env();
        let (path1, hit1) = cache
            .get_or_compile(&wasmtime_bin, &ver, &cpu, &example_wasm, &entry_sha, false, &env_scrub)
            .expect("cold compile");
        assert!(!hit1);
        assert!(path1.is_file());

        let (path2, hit2) = cache
            .get_or_compile(&wasmtime_bin, &ver, &cpu, &example_wasm, &entry_sha, false, &env_scrub)
            .expect("warm hit");
        assert!(hit2);
        assert_eq!(path1, path2);

        // Execute precompiled .cwasm live with zero --dir preopens!
        let limits = StoreLimits::clamp(&StoreLimitsRequest::default()).unwrap();
        let args = build_wasmtime_run_args(&path2, &limits, WasiTarget::Wasi02, true, 0).unwrap();
        let mut child = Command::new(&wasmtime_bin)
            .env_clear()
            .envs(env_scrub)
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn wasmtime with host cwasm");
        {
            let mut stdin = child.stdin.take().unwrap();
            writeln!(
                stdin,
                "{{\"protocol\":\"astra-wasm-v1\",\"kind\":\"invoke\",\"action\":\"plugin:wasm_demo.echo\",\"input\":{{\"message\":\"live-aot-ok\"}},\"context\":{{\"action\":\"plugin:wasm_demo.echo\",\"settings\":{{}},\"capabilities\":{{}}}}}}"
            )
            .unwrap();
        }
        let out = child.wait_with_output().expect("wait wasmtime");
        assert!(
            out.status.success(),
            "wasmtime failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(stdout.contains("\"echo\":\"live-aot-ok\""), "stdout={stdout}");
        let _ = fs::remove_dir_all(&cache_root);
    }
}
