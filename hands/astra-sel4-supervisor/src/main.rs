//! `astra-sel4-supervisor` Compiled Host-Bridge Binary
//! (`hands/astra-sel4-supervisor/src/main.rs`).
//!
//! Subcommands:
//! - `astra-sel4-supervisor health`
//! - `astra-sel4-supervisor serve`
//! - `astra-sel4-supervisor bench [--trials <N>]`
//!
//! Executes the exact same `no_std`, zero-`unsafe`, zero-heap `policy_pd` core that
//! runs inside the `seL4` Microkit Rust Protection Domain (`microkit/pd_entry.rs`),
//! enforcing `< 5 ms` policy halts on forged signatures, replayed nonces/sequences,
//! stale host frames, and out-of-envelope capability escalations, with clean 0-orphan EOF exit.

#![forbid(unsafe_code)]

use std::io::{self, BufRead, Read, Write};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use astra_sel4_supervisor::policy_pd::{
    code_name, code_reason, compute_clear_halt_mac, compute_frame_mac, decode_hex_16,
    decode_hex_32, encode_hex_16, encode_hex_32, HostFrameInput, PolicyDecision, PolicyPdState,
    CAP_ALL_KNOWN_MASK, CAP_DEFAULT_ENVELOPE, CAP_EDGE_ACTUATOR, CAP_OBSERVE,
    CAP_TIER3_IRREVERSIBLE, CODE_ERR_INVALID_FRAME, CODE_ERR_MANUAL_HALT,
    DEFAULT_HEARTBEAT_TIMEOUT_MS, DEFAULT_MAX_FORCE_MILLI_N, DEFAULT_MAX_FRAME_AGE_MS,
    NONCE_RING_CAPACITY, PROTOCOL_VERSION,
};
use astra_sel4_supervisor::protocol::{json_obj, parse_json, JsonVal, MAX_IPC_FRAME_BYTES};

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn wall_now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn read_bounded_ndjson_line<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> io::Result<Option<Result<Vec<u8>, String>>> {
    let mut buf = Vec::new();
    let cap = (max_bytes + 1) as u64;
    let n = reader.take(cap).read_until(b'\n', &mut buf)?;
    if n == 0 {
        return Ok(None);
    }
    if buf.len() > max_bytes {
        if !buf.ends_with(b"\n") {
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
    Ok(Some(Ok(buf)))
}

struct SupervisorBridge {
    pd: PolicyPdState,
    shutdown_requested: bool,
}

impl SupervisorBridge {
    fn new() -> Self {
        Self {
            pd: PolicyPdState::new(),
            shutdown_requested: false,
        }
    }

    fn state_json(&self) -> JsonVal {
        json_obj(vec![
            ("armed", JsonVal::Bool(self.pd.armed)),
            ("vault_locked", JsonVal::Bool(self.pd.vault_locked)),
            ("halted", JsonVal::Bool(self.pd.halted)),
            ("halt_code", JsonVal::Str(code_name(self.pd.halt_code).to_string())),
            ("halt_at_ms", JsonVal::Uint(self.pd.halt_at_ms)),
            ("halt_epoch", JsonVal::Uint(self.pd.halt_epoch)),
            ("last_seq", JsonVal::Uint(self.pd.last_seq)),
            ("last_heartbeat_ms", JsonVal::Uint(self.pd.last_heartbeat_ms)),
            ("max_frame_age_ms", JsonVal::Uint(self.pd.max_frame_age_ms)),
            (
                "heartbeat_timeout_ms",
                JsonVal::Uint(self.pd.heartbeat_timeout_ms),
            ),
            (
                "capability_mask",
                JsonVal::Uint(self.pd.capability_mask as u64),
            ),
            (
                "max_force_milli_n",
                JsonVal::Uint(self.pd.max_force_milli_n as u64),
            ),
            ("frames_accepted", JsonVal::Uint(self.pd.frames_accepted)),
            ("frames_rejected", JsonVal::Uint(self.pd.frames_rejected)),
            ("forged_rejections", JsonVal::Uint(self.pd.forged_rejections)),
            ("replay_rejections", JsonVal::Uint(self.pd.replay_rejections)),
            ("stale_rejections", JsonVal::Uint(self.pd.stale_rejections)),
            (
                "capability_rejections",
                JsonVal::Uint(self.pd.capability_rejections),
            ),
            ("manual_halts", JsonVal::Uint(self.pd.manual_halts)),
            ("halt_clears", JsonVal::Uint(self.pd.halt_clears)),
        ])
    }

    fn health_json(&self) -> JsonVal {
        json_obj(vec![
            (
                "service",
                JsonVal::Str("astra-sel4-supervisor".to_string()),
            ),
            ("version", JsonVal::Str(VERSION.to_string())),
            ("protocol", JsonVal::Str(PROTOCOL_VERSION.to_string())),
            ("no_std_core", JsonVal::Bool(true)),
            ("zero_unsafe", JsonVal::Bool(true)),
            ("gpl_free_license", JsonVal::Str("Apache-2.0".to_string())),
            (
                "microkit_targets",
                JsonVal::Str("aarch64,riscv64".to_string()),
            ),
            (
                "max_ipc_frame_bytes",
                JsonVal::Uint(MAX_IPC_FRAME_BYTES as u64),
            ),
            (
                "nonce_ring_capacity",
                JsonVal::Uint(NONCE_RING_CAPACITY as u64),
            ),
            (
                "default_max_frame_age_ms",
                JsonVal::Uint(DEFAULT_MAX_FRAME_AGE_MS),
            ),
            (
                "default_heartbeat_timeout_ms",
                JsonVal::Uint(DEFAULT_HEARTBEAT_TIMEOUT_MS),
            ),
            (
                "default_max_force_milli_n",
                JsonVal::Uint(DEFAULT_MAX_FORCE_MILLI_N as u64),
            ),
            (
                "default_capability_mask",
                JsonVal::Uint(CAP_DEFAULT_ENVELOPE as u64),
            ),
            ("state", self.state_json()),
        ])
    }

    fn decision_json(&self, d: PolicyDecision, latency_ms: f64) -> JsonVal {
        json_obj(vec![
            ("allowed", JsonVal::Bool(d.allowed)),
            ("halted", JsonVal::Bool(d.halted)),
            ("halt_triggered", JsonVal::Bool(d.halt_triggered)),
            ("code", JsonVal::Str(code_name(d.code).to_string())),
            ("reason", JsonVal::Str(code_reason(d.code).to_string())),
            ("latency_ms", JsonVal::Float(latency_ms)),
            ("state", self.state_json()),
        ])
    }

    fn handle_request(&mut self, raw: &JsonVal) -> JsonVal {
        let id = raw.get("id").cloned().unwrap_or(JsonVal::Null);
        let op = raw
            .get("op")
            .or_else(|| raw.get("cmd"))
            .and_then(JsonVal::as_str)
            .unwrap_or("");
        let params = raw.get("params").unwrap_or(raw);

        let res: Result<JsonVal, String> = match op {
            "health" => Ok(self.health_json()),
            "status" => Ok(self.state_json()),
            "arm_key" => self.op_arm_key(params),
            "configure_envelope" => self.op_configure_envelope(params),
            "set_vault_locked" => self.op_set_vault_locked(params),
            "restore_halt" => self.op_restore_halt(params),
            "verify_frame" | "heartbeat" => self.op_verify_frame(params),
            "check_watchdog" => self.op_check_watchdog(params),
            "trigger_halt" => self.op_trigger_halt(params),
            "clear_halt" => self.op_clear_halt(params),
            "shutdown" => {
                self.shutdown_requested = true;
                Ok(json_obj(vec![("shutdown", JsonVal::Bool(true))]))
            }
            other => Err(format!("unknown operation '{other}'")),
        };

        match res {
            Ok(val) => json_obj(vec![
                ("id", id),
                ("ok", JsonVal::Bool(true)),
                ("result", val),
            ]),
            Err(err) => json_obj(vec![
                ("id", id),
                ("ok", JsonVal::Bool(false)),
                ("error", JsonVal::Str(err)),
            ]),
        }
    }

    fn op_arm_key(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let key_hex = params
            .get("key_hex")
            .and_then(JsonVal::as_str)
            .ok_or_else(|| "arm_key requires 64-char hex 'key_hex'".to_string())?;
        let key = decode_hex_32(key_hex.as_bytes())
            .ok_or_else(|| "invalid 64-char hex 'key_hex'".to_string())?;
        self.pd.arm_key(key);
        Ok(json_obj(vec![
            ("armed", JsonVal::Bool(true)),
            ("state", self.state_json()),
        ]))
    }

    fn op_configure_envelope(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let cap_mask = params
            .get("capability_mask")
            .and_then(JsonVal::as_u64)
            .map(|v| (v as u32) & CAP_ALL_KNOWN_MASK)
            .unwrap_or(self.pd.capability_mask);
        let max_age = params
            .get("max_frame_age_ms")
            .and_then(JsonVal::as_u64)
            .unwrap_or(self.pd.max_frame_age_ms);
        let hb_timeout = params
            .get("heartbeat_timeout_ms")
            .and_then(JsonVal::as_u64)
            .unwrap_or(self.pd.heartbeat_timeout_ms);
        let max_force = params
            .get("max_force_milli_n")
            .and_then(JsonVal::as_u64)
            .map(|v| v.min(u32::MAX as u64) as u32)
            .unwrap_or(self.pd.max_force_milli_n);
        self.pd
            .configure_envelope(cap_mask, max_age, hb_timeout, max_force);
        Ok(self.state_json())
    }

    fn op_set_vault_locked(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let locked = params
            .get("locked")
            .and_then(JsonVal::as_bool)
            .ok_or_else(|| "set_vault_locked requires boolean 'locked'".to_string())?;
        self.pd.set_vault_locked(locked);
        Ok(self.state_json())
    }

    fn op_restore_halt(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let halt_epoch = params.get("halt_epoch").and_then(JsonVal::as_u64).unwrap_or(1);
        let last_seq = params.get("last_seq").and_then(JsonVal::as_u64).unwrap_or(0);
        let now_ms = params
            .get("now_ms")
            .and_then(JsonVal::as_u64)
            .unwrap_or_else(wall_now_ms);
        self.pd
            .restore_latched_halt(halt_epoch, CODE_ERR_MANUAL_HALT, last_seq, now_ms);
        Ok(self.state_json())
    }

    fn op_verify_frame(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let t0 = Instant::now();
        let frame = params.get("frame").unwrap_or(params);
        let seq = frame.get("seq").and_then(JsonVal::as_u64).unwrap_or(0);
        let sent_at_ms = frame.get("sent_at_ms").and_then(JsonVal::as_u64).unwrap_or(0);
        let nonce_hex = frame.get("nonce_hex").and_then(JsonVal::as_str).unwrap_or("");
        let requested_caps = frame
            .get("requested_caps")
            .and_then(JsonVal::as_u64)
            .unwrap_or(0)
            .min(u32::MAX as u64) as u32;
        let requested_force_milli_n = frame
            .get("requested_force_milli_n")
            .and_then(JsonVal::as_u64)
            .unwrap_or(0)
            .min(u32::MAX as u64) as u32;
        let action_tag = frame
            .get("action_tag")
            .and_then(JsonVal::as_str)
            .unwrap_or("");
        let sig_hex = frame
            .get("signature_hex")
            .and_then(JsonVal::as_str)
            .unwrap_or("");
        let now_ms = params
            .get("now_ms")
            .and_then(JsonVal::as_u64)
            .unwrap_or_else(wall_now_ms);

        let Some(nonce) = decode_hex_16(nonce_hex.as_bytes()) else {
            let latency_ms = t0.elapsed().as_secs_f64() * 1000.0;
            return Ok(self.decision_json(
                PolicyDecision {
                    allowed: false,
                    halted: self.pd.halted,
                    halt_triggered: false,
                    code: CODE_ERR_INVALID_FRAME,
                },
                latency_ms,
            ));
        };
        let signature = decode_hex_32(sig_hex.as_bytes()).unwrap_or([0u8; 32]);
        let input = HostFrameInput {
            seq,
            sent_at_ms,
            nonce,
            requested_caps,
            requested_force_milli_n,
            action_tag: action_tag.as_bytes(),
            signature,
        };
        let decision = self.pd.verify_host_frame(&input, now_ms);
        let latency_ms = t0.elapsed().as_secs_f64() * 1000.0;
        Ok(self.decision_json(decision, latency_ms))
    }

    fn op_check_watchdog(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let t0 = Instant::now();
        let now_ms = params
            .get("now_ms")
            .and_then(JsonVal::as_u64)
            .unwrap_or_else(wall_now_ms);
        let decision = self.pd.check_watchdog(now_ms);
        let latency_ms = t0.elapsed().as_secs_f64() * 1000.0;
        Ok(self.decision_json(decision, latency_ms))
    }

    fn op_trigger_halt(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let t0 = Instant::now();
        let now_ms = params
            .get("now_ms")
            .and_then(JsonVal::as_u64)
            .unwrap_or_else(wall_now_ms);
        let decision = self.pd.trigger_manual_halt(now_ms);
        let latency_ms = t0.elapsed().as_secs_f64() * 1000.0;
        Ok(self.decision_json(decision, latency_ms))
    }

    fn op_clear_halt(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let t0 = Instant::now();
        let owner_confirmed = params
            .get("owner_confirmed")
            .and_then(JsonVal::as_bool)
            .unwrap_or(false);
        let clear_seq = params.get("clear_seq").and_then(JsonVal::as_u64).unwrap_or(0);
        let sent_at_ms = params
            .get("sent_at_ms")
            .and_then(JsonVal::as_u64)
            .unwrap_or(0);
        let sig_hex = params
            .get("signature_hex")
            .and_then(JsonVal::as_str)
            .unwrap_or("");
        let now_ms = params
            .get("now_ms")
            .and_then(JsonVal::as_u64)
            .unwrap_or_else(wall_now_ms);
        let sig = decode_hex_32(sig_hex.as_bytes()).unwrap_or([0u8; 32]);
        let decision = self
            .pd
            .clear_halt(owner_confirmed, clear_seq, sent_at_ms, &sig, now_ms);
        let latency_ms = t0.elapsed().as_secs_f64() * 1000.0;
        Ok(self.decision_json(decision, latency_ms))
    }
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = (((sorted.len() - 1) as f64) * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn run_bench(trials: usize) -> JsonVal {
    let trials = trials.clamp(4, 20_000);
    let mut bridge = SupervisorBridge::new();
    let key = [0x3cu8; 32];
    bridge.pd.arm_key(key);
    let base_ms = 1_800_000_000_000u64;
    let mut seq = 1u64;
    let mut halt_latencies_ms = Vec::with_capacity(trials);
    let mut halts_enforced = 0u64;

    for i in 0..trials {
        let now = base_ms + (i as u64) * 10;
        let mut nonce = [0u8; 16];
        nonce[0..8].copy_from_slice(&(i as u64).to_be_bytes());
        nonce[8] = 0x77;

        let kind = i % 4;
        let (frame_seq, sent_at, caps, force_mn, corrupt_sig) = match kind {
            0 => (seq, now, CAP_TIER3_IRREVERSIBLE, 0, true), // forged signature
            1 => (bridge.pd.last_seq, now, CAP_OBSERVE, 0, false), // replayed sequence
            2 => (seq, now - 1_500, CAP_OBSERVE, 0, false),   // stale frame (> 500 ms)
            _ => (seq, now, CAP_EDGE_ACTUATOR, 0, false),     // out-of-envelope capability
        };

        let mut sig = compute_frame_mac(&key, frame_seq, sent_at, &nonce, caps, force_mn, b"bench_op");
        if corrupt_sig {
            sig[0] ^= 0xff;
        }
        let nonce_hex = std::str::from_utf8(&encode_hex_16(&nonce)).unwrap_or("").to_string();
        let sig_hex = std::str::from_utf8(&encode_hex_32(&sig)).unwrap_or("").to_string();
        let req = json_obj(vec![
            ("now_ms", JsonVal::Uint(now)),
            (
                "frame",
                json_obj(vec![
                    ("seq", JsonVal::Uint(frame_seq)),
                    ("sent_at_ms", JsonVal::Uint(sent_at)),
                    ("nonce_hex", JsonVal::Str(nonce_hex)),
                    ("requested_caps", JsonVal::Uint(caps as u64)),
                    ("requested_force_milli_n", JsonVal::Uint(force_mn as u64)),
                    ("action_tag", JsonVal::Str("bench_op".to_string())),
                    ("signature_hex", JsonVal::Str(sig_hex)),
                ]),
            ),
        ]);

        let t0 = Instant::now();
        let res = bridge.op_verify_frame(&req).expect("bench verify_frame");
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        halt_latencies_ms.push(elapsed_ms);

        if res.get("halted").and_then(JsonVal::as_bool) == Some(true)
            && res.get("allowed").and_then(JsonVal::as_bool) == Some(false)
        {
            halts_enforced += 1;
        }

        // Owner clear halt so next adversarial trial can latch fresh
        seq = bridge.pd.last_seq + 1;
        let clear_sig = compute_clear_halt_mac(&key, bridge.pd.halt_epoch, seq, now + 1);
        let clear_res = bridge.pd.clear_halt(true, seq, now + 1, &clear_sig, now + 2);
        assert!(clear_res.allowed && !clear_res.halted);
        seq = bridge.pd.last_seq + 1;
    }

    halt_latencies_ms.sort_by(|a, b| a.total_cmp(b));
    let p50 = percentile(&halt_latencies_ms, 0.50);
    let p95 = percentile(&halt_latencies_ms, 0.95);
    let p99 = percentile(&halt_latencies_ms, 0.99);
    let max = *halt_latencies_ms.last().unwrap_or(&0.0);
    let mean = halt_latencies_ms.iter().sum::<f64>() / (halt_latencies_ms.len() as f64);

    json_obj(vec![
        ("trials", JsonVal::Uint(trials as u64)),
        ("halts_enforced", JsonVal::Uint(halts_enforced)),
        ("p50_ms", JsonVal::Float(p50)),
        ("p95_ms", JsonVal::Float(p95)),
        ("p99_ms", JsonVal::Float(p99)),
        ("max_ms", JsonVal::Float(max)),
        ("mean_ms", JsonVal::Float(mean)),
        ("within_5ms_budget", JsonVal::Bool(p95 < 5.0)),
    ])
}

fn serve_stdio() -> io::Result<()> {
    let mut bridge = SupervisorBridge::new();
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = io::BufReader::new(stdin.lock());
    let mut writer = io::BufWriter::new(stdout.lock());

    loop {
        let line_opt = read_bounded_ndjson_line(&mut reader, MAX_IPC_FRAME_BYTES)?;
        let Some(line_res) = line_opt else {
            break;
        };
        let resp = match line_res {
            Err(err_msg) => json_obj(vec![
                ("id", JsonVal::Null),
                ("ok", JsonVal::Bool(false)),
                ("error", JsonVal::Str(err_msg)),
            ]),
            Ok(raw_bytes) => match std::str::from_utf8(&raw_bytes) {
                Err(_) => json_obj(vec![
                    ("id", JsonVal::Null),
                    ("ok", JsonVal::Bool(false)),
                    ("error", JsonVal::Str("invalid UTF-8 IPC frame".to_string())),
                ]),
                Ok(text) => {
                    let trimmed = text.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    match parse_json(trimmed) {
                        Ok(val) => bridge.handle_request(&val),
                        Err(e) => json_obj(vec![
                            ("id", JsonVal::Null),
                            ("ok", JsonVal::Bool(false)),
                            ("error", JsonVal::Str(format!("malformed JSON: {e}"))),
                        ]),
                    }
                }
            },
        };
        writeln!(writer, "{}", resp.to_json_string())?;
        writer.flush()?;
        if bridge.shutdown_requested {
            break;
        }
    }
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let sub = args.get(1).map(String::as_str).unwrap_or("health");
    match sub {
        "health" => {
            let bridge = SupervisorBridge::new();
            println!("{}", bridge.health_json().to_json_string());
        }
        "serve" => {
            if let Err(err) = serve_stdio() {
                eprintln!("astra-sel4-supervisor serve error: {err}");
                std::process::exit(1);
            }
        }
        "bench" => {
            let mut trials: usize = 200;
            let mut i = 2;
            while i < args.len() {
                if args[i] == "--trials" {
                    if let Some(v) = args.get(i + 1).and_then(|s| s.parse::<usize>().ok()) {
                        trials = v;
                    }
                    i += 2;
                } else {
                    i += 1;
                }
            }
            println!("{}", run_bench(trials).to_json_string());
        }
        other => {
            eprintln!("Unknown subcommand '{other}'. Expected: health | serve | bench [--trials N]");
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use astra_sel4_supervisor::policy_pd::CODE_OK;

    #[test]
    fn bench_200_trials_enforces_100_percent_halts_under_5ms() {
        let report = run_bench(200);
        assert_eq!(report.get("trials").and_then(JsonVal::as_u64), Some(200));
        assert_eq!(report.get("halts_enforced").and_then(JsonVal::as_u64), Some(200));
        assert_eq!(
            report.get("within_5ms_budget").and_then(JsonVal::as_bool),
            Some(true)
        );
    }

    #[test]
    fn json_rpc_bridge_handles_full_lifecycle() {
        let mut bridge = SupervisorBridge::new();
        let key_hex = "42".repeat(32);
        let arm = bridge.handle_request(&json_obj(vec![
            ("id", JsonVal::Uint(1)),
            ("op", JsonVal::Str("arm_key".to_string())),
            ("params", json_obj(vec![("key_hex", JsonVal::Str(key_hex))])),
        ]));
        assert_eq!(arm.get("ok").and_then(JsonVal::as_bool), Some(true));

        let halt = bridge.handle_request(&json_obj(vec![
            ("id", JsonVal::Uint(2)),
            ("op", JsonVal::Str("trigger_halt".to_string())),
            ("params", json_obj(vec![("now_ms", JsonVal::Uint(1_800_000_000_000))])),
        ]));
        assert_eq!(
            halt.get("result")
                .and_then(|r| r.get("halted"))
                .and_then(JsonVal::as_bool),
            Some(true)
        );
        assert_eq!(
            halt.get("result")
                .and_then(|r| r.get("code"))
                .and_then(JsonVal::as_str),
            Some(code_name(CODE_ERR_MANUAL_HALT))
        );
        assert_eq!(code_name(CODE_OK), "OK");
    }
}
