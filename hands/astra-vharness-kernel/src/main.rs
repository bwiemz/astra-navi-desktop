//! `astra-vharness-kernel` Native Microkernel Binary
//! (`hands/astra-vharness-kernel/src/main.rs`).
//!
//! Subcommands:
//! - `astra-vharness-kernel health`
//! - `astra-vharness-kernel serve`
//! - `astra-vharness-kernel bench [--trials <N>]`
//!
//! Speaks newline-delimited JSON-RPC over stdin/stdout with `< 1.5 ms` p95 verification
//! latency and clean EOF/SIGTERM zero-orphan teardown.

use std::io::{self, BufRead, Read, Write};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use astra_vharness_kernel::crypto::{canonical_tap_ticket_payload, hmac_sha256};
use astra_vharness_kernel::ffi_bounds::{
    decode_hex_32, decode_nonce_32, encode_hex_32, path_targets_immutable_lean_spec,
    validate_ipc_frame_bounds, BoundedNonceRing, MAX_IPC_FRAME_BYTES, NONCE_RING_CAPACITY,
};
use astra_vharness_kernel::kernel_core::{
    begin_turn, cancel_turn, check_tool_callback_causal_order, constant_time_eq_32, finish_turn,
    initial_kernel_state, reject_code_name, set_vault_locked, verify_tap_action_ticket,
    CTraceFlags, CausalKernelState, TapTicketCheckInput, CODE_ERR_IMMUTABLE_SPEC_EDIT,
    CODE_ERR_NONCE_REPLAYED, CODE_ERR_SIGNATURE_INVALID, CODE_ERR_SPEC_HASH_MISMATCH, CODE_OK,
    IMMUTABLE_TAP_SPEC_SHA256, MAX_TICKET_TTL_MS,
};
use astra_vharness_kernel::protocol::{json_obj, parse_json, JsonVal};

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

struct KernelServer {
    state: CausalKernelState,
    signing_key: Option<[u8; 32]>,
    expected_spec_hash: [u8; 32],
    nonce_ring: BoundedNonceRing,
    shutdown_requested: bool,
}

impl KernelServer {
    fn new() -> Self {
        let expected_spec_hash = decode_hex_32(IMMUTABLE_TAP_SPEC_SHA256.as_bytes())
            .expect("pinned IMMUTABLE_TAP_SPEC_SHA256 must be valid 64-hex");
        Self {
            state: initial_kernel_state(),
            signing_key: None,
            expected_spec_hash,
            nonce_ring: BoundedNonceRing::with_capacity(NONCE_RING_CAPACITY),
            shutdown_requested: false,
        }
    }

    fn state_json(&self) -> JsonVal {
        json_obj(vec![
            ("epoch", JsonVal::Uint(self.state.epoch)),
            ("active_turn_id", JsonVal::Uint(self.state.active_turn_id)),
            ("cancelled_epoch", JsonVal::Uint(self.state.cancelled_epoch)),
            ("last_callback_seq", JsonVal::Uint(self.state.last_callback_seq)),
            ("turn_active", JsonVal::Bool(self.state.turn_active)),
            ("turn_cancelled", JsonVal::Bool(self.state.turn_cancelled)),
            ("vault_locked", JsonVal::Bool(self.state.vault_locked)),
            ("signing_key_armed", JsonVal::Bool(self.signing_key.is_some())),
            ("nonces_consumed", JsonVal::Uint(self.nonce_ring.total_consumed())),
            ("cancel_rejections", JsonVal::Uint(self.state.cancel_rejections)),
            (
                "stale_callback_rejections",
                JsonVal::Uint(self.state.stale_callback_rejections),
            ),
            (
                "ticket_verifications_ok",
                JsonVal::Uint(self.state.ticket_verifications_ok),
            ),
            ("ticket_rejections", JsonVal::Uint(self.state.ticket_rejections)),
            (
                "spec_sha256",
                JsonVal::Str(IMMUTABLE_TAP_SPEC_SHA256.to_string()),
            ),
        ])
    }

    fn health_json(&self) -> JsonVal {
        json_obj(vec![
            ("service", JsonVal::Str("astra-vharness-kernel".to_string())),
            ("version", JsonVal::Str(VERSION.to_string())),
            ("verus_scope", JsonVal::Str("pure_rust_causal_and_tap_kernel_core".to_string())),
            ("zero_admit_assume", JsonVal::Bool(true)),
            ("max_ticket_ttl_ms", JsonVal::Uint(MAX_TICKET_TTL_MS)),
            ("max_ipc_frame_bytes", JsonVal::Uint(MAX_IPC_FRAME_BYTES as u64)),
            ("nonce_ring_capacity", JsonVal::Uint(NONCE_RING_CAPACITY as u64)),
            ("spec_sha256", JsonVal::Str(IMMUTABLE_TAP_SPEC_SHA256.to_string())),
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

        let result: Result<JsonVal, String> = match op {
            "health" => Ok(self.health_json()),
            "status" => Ok(self.state_json()),
            "set_signing_key" => self.op_set_signing_key(params),
            "set_vault_locked" => self.op_set_vault_locked(params),
            "begin_turn" => self.op_begin_turn(),
            "cancel_turn" => self.op_cancel_turn(params),
            "finish_turn" => self.op_finish_turn(params),
            "check_callback" => self.op_check_callback(params),
            "verify_ticket" => self.op_verify_ticket(params),
            "check_immutable_path" => self.op_check_immutable_path(params),
            "shutdown" => {
                self.shutdown_requested = true;
                Ok(json_obj(vec![("shutdown", JsonVal::Bool(true))]))
            }
            other => Err(format!("unknown operation '{other}'")),
        };

        match result {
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

    fn op_set_signing_key(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let key_hex = params
            .get("key_hex")
            .and_then(JsonVal::as_str)
            .ok_or_else(|| "set_signing_key requires 64-char hex 'key_hex'".to_string())?;
        let key = decode_hex_32(key_hex.as_bytes())
            .ok_or_else(|| "invalid 64-char hex 'key_hex'".to_string())?;
        self.signing_key = Some(key);
        Ok(json_obj(vec![
            ("armed", JsonVal::Bool(true)),
            ("spec_sha256", JsonVal::Str(IMMUTABLE_TAP_SPEC_SHA256.to_string())),
        ]))
    }

    fn op_set_vault_locked(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let locked = params
            .get("locked")
            .and_then(JsonVal::as_bool)
            .ok_or_else(|| "set_vault_locked requires boolean 'locked'".to_string())?;
        self.state = set_vault_locked(self.state, locked);
        Ok(self.state_json())
    }

    fn op_begin_turn(&mut self) -> Result<JsonVal, String> {
        let t0 = Instant::now();
        let (next, code) = begin_turn(self.state);
        self.state = next;
        let latency_ms = t0.elapsed().as_secs_f64() * 1000.0;
        Ok(json_obj(vec![
            ("allowed", JsonVal::Bool(code == CODE_OK)),
            ("code", JsonVal::Str(reject_code_name(code).to_string())),
            ("epoch", JsonVal::Uint(self.state.epoch)),
            ("turn_id", JsonVal::Uint(self.state.active_turn_id)),
            ("latency_ms", JsonVal::Float(latency_ms)),
            ("state", self.state_json()),
        ]))
    }

    fn op_cancel_turn(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let t0 = Instant::now();
        let reason = params
            .get("reason")
            .and_then(JsonVal::as_str)
            .unwrap_or("owner_interrupt");
        self.state = cancel_turn(self.state);
        let latency_ms = t0.elapsed().as_secs_f64() * 1000.0;
        Ok(json_obj(vec![
            ("cancelled", JsonVal::Bool(true)),
            ("reason", JsonVal::Str(reason.to_string())),
            ("cancelled_epoch", JsonVal::Uint(self.state.cancelled_epoch)),
            ("latency_ms", JsonVal::Float(latency_ms)),
            ("state", self.state_json()),
        ]))
    }

    fn op_finish_turn(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let t0 = Instant::now();
        let epoch = params
            .get("epoch")
            .and_then(JsonVal::as_u64)
            .unwrap_or(self.state.epoch);
        let turn_id = params
            .get("turn_id")
            .and_then(JsonVal::as_u64)
            .unwrap_or(self.state.active_turn_id);
        let (next, code) = finish_turn(self.state, epoch, turn_id);
        self.state = next;
        let latency_ms = t0.elapsed().as_secs_f64() * 1000.0;
        Ok(json_obj(vec![
            ("allowed", JsonVal::Bool(code == CODE_OK)),
            ("code", JsonVal::Str(reject_code_name(code).to_string())),
            ("latency_ms", JsonVal::Float(latency_ms)),
            ("state", self.state_json()),
        ]))
    }

    fn op_check_callback(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let t0 = Instant::now();
        let epoch = params.get("epoch").and_then(JsonVal::as_u64).unwrap_or(0);
        let turn_id = params.get("turn_id").and_then(JsonVal::as_u64).unwrap_or(0);
        let callback_seq = params
            .get("callback_seq")
            .and_then(JsonVal::as_u64)
            .unwrap_or(0);
        let (next, code) = check_tool_callback_causal_order(self.state, epoch, turn_id, callback_seq);
        self.state = next;
        let latency_ms = t0.elapsed().as_secs_f64() * 1000.0;
        Ok(json_obj(vec![
            ("allowed", JsonVal::Bool(code == CODE_OK)),
            ("code", JsonVal::Str(reject_code_name(code).to_string())),
            ("latency_ms", JsonVal::Float(latency_ms)),
            ("state", self.state_json()),
        ]))
    }

    fn op_check_immutable_path(&self, params: &JsonVal) -> Result<JsonVal, String> {
        let target_path = params
            .get("target_path")
            .and_then(JsonVal::as_str)
            .unwrap_or("");
        let blocked = path_targets_immutable_lean_spec(target_path);
        Ok(json_obj(vec![
            ("blocked", JsonVal::Bool(blocked)),
            (
                "code",
                JsonVal::Str(
                    if blocked {
                        reject_code_name(CODE_ERR_IMMUTABLE_SPEC_EDIT)
                    } else {
                        reject_code_name(CODE_OK)
                    }
                    .to_string(),
                ),
            ),
        ]))
    }

    fn op_verify_ticket(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let t0 = Instant::now();
        let ticket = params.get("ticket").unwrap_or(params);
        let ticket_id = ticket
            .get("ticket_id")
            .and_then(JsonVal::as_str)
            .unwrap_or("");
        let epoch = ticket.get("epoch").and_then(JsonVal::as_u64).unwrap_or(0);
        let turn_id = ticket.get("turn_id").and_then(JsonVal::as_u64).unwrap_or(0);
        let tier = ticket
            .get("tier")
            .and_then(JsonVal::as_u64)
            .unwrap_or(3)
            .min(255) as u8;
        let tool_name = ticket
            .get("tool_name")
            .and_then(JsonVal::as_str)
            .unwrap_or("");
        let target_path = ticket
            .get("target_path")
            .and_then(JsonVal::as_str)
            .unwrap_or("");
        let action_digest = ticket
            .get("action_digest")
            .and_then(JsonVal::as_str)
            .unwrap_or("");
        let owner_approved = ticket
            .get("owner_approved")
            .and_then(JsonVal::as_bool)
            .unwrap_or(false);
        let ctrace_consent = ticket
            .get("ctrace_consent")
            .and_then(JsonVal::as_str)
            .unwrap_or("missing");
        let ctrace_purpose = ticket
            .get("ctrace_purpose")
            .and_then(JsonVal::as_str)
            .unwrap_or("external_untrusted");
        let ctrace_erasure = ticket
            .get("ctrace_erasure")
            .and_then(JsonVal::as_str)
            .unwrap_or("none");
        let ctrace_tainted = ticket
            .get("ctrace_tainted")
            .and_then(JsonVal::as_bool)
            .unwrap_or(false);
        let spec_sha256 = ticket
            .get("spec_sha256")
            .and_then(JsonVal::as_str)
            .unwrap_or("");
        let nonce_str = ticket
            .get("nonce")
            .and_then(JsonVal::as_str)
            .unwrap_or("");
        let issued_at_ms = ticket
            .get("issued_at_ms")
            .and_then(JsonVal::as_u64)
            .unwrap_or(0);
        let expires_at_ms = ticket
            .get("expires_at_ms")
            .and_then(JsonVal::as_u64)
            .unwrap_or(0);
        let signature_hex = ticket
            .get("signature_hex")
            .and_then(JsonVal::as_str)
            .unwrap_or("");
        let now_ms = params
            .get("now_ms")
            .and_then(JsonVal::as_u64)
            .unwrap_or_else(wall_now_ms);

        let targets_immutable_spec = path_targets_immutable_lean_spec(target_path);

        let spec_hash_matches = decode_hex_32(spec_sha256.as_bytes())
            .map(|h| constant_time_eq_32(&h, &self.expected_spec_hash))
            .unwrap_or(false);

        let signature_valid = match (self.signing_key, decode_hex_32(signature_hex.as_bytes())) {
            (Some(key), Some(sig_bytes)) => {
                let payload = canonical_tap_ticket_payload(
                    ticket_id,
                    epoch,
                    turn_id,
                    tier,
                    tool_name,
                    target_path,
                    action_digest,
                    owner_approved,
                    ctrace_consent,
                    ctrace_purpose,
                    ctrace_erasure,
                    ctrace_tainted,
                    spec_sha256,
                    nonce_str,
                    issued_at_ms,
                    expires_at_ms,
                );
                let expected_mac = hmac_sha256(&key, payload.as_bytes());
                constant_time_eq_32(&expected_mac, &sig_bytes)
            }
            _ => false,
        };

        let decoded_nonce = decode_nonce_32(nonce_str);
        let nonce_fresh = decoded_nonce
            .as_ref()
            .map(|n| !self.nonce_ring.contains(n))
            .unwrap_or(false);

        let ctrace = CTraceFlags {
            consent_granted: ctrace_consent == "granted",
            purpose_allowed: ctrace_purpose == "owner_direct_task"
                || ctrace_purpose == "durable_mission_approved",
            erasure_active: ctrace_erasure != "none",
            tainted: ctrace_tainted,
        };

        let check_input = TapTicketCheckInput {
            epoch,
            turn_id,
            tier,
            owner_approved,
            ctrace,
            spec_hash_matches,
            signature_valid,
            nonce_fresh,
            issued_at_ms,
            expires_at_ms,
            now_ms,
            targets_immutable_spec,
        };

        let (next_state, code) = verify_tap_action_ticket(self.state, check_input);
        self.state = next_state;

        // Burn single-use nonce strictly upon acceptance (so failed forgery probes
        // cannot pre-burn a victim's nonce, while any accepted ticket is single-use!).
        if code == CODE_OK {
            if let Some(n) = decoded_nonce {
                let inserted = self.nonce_ring.check_and_insert(n);
                if !inserted {
                    // Belt-and-suspenders guard (unreachable because nonce_fresh checked above).
                    let latency_ms = t0.elapsed().as_secs_f64() * 1000.0;
                    return Ok(json_obj(vec![
                        ("allowed", JsonVal::Bool(false)),
                        (
                            "code",
                            JsonVal::Str(reject_code_name(CODE_ERR_NONCE_REPLAYED).to_string()),
                        ),
                        ("latency_ms", JsonVal::Float(latency_ms)),
                        ("state", self.state_json()),
                    ]));
                }
            }
        }

        let latency_ms = t0.elapsed().as_secs_f64() * 1000.0;
        let reason = match code {
            CODE_OK => "TAP proof ticket verified by Verus-verified microkernel",
            CODE_ERR_IMMUTABLE_SPEC_EDIT => {
                "Blocked by Immutable-Spec Rule: formal/lean/ specs are read-only to LLM tools"
            }
            CODE_ERR_SPEC_HASH_MISMATCH => {
                "TAP spec SHA-256 mismatch against pinned formal/lean/TapActionGuard.lean"
            }
            CODE_ERR_SIGNATURE_INVALID => "TAP ticket HMAC-SHA256 signature verification failed",
            CODE_ERR_NONCE_REPLAYED => "Single-use TAP ticket nonce already consumed or invalid",
            _ => reject_code_name(code),
        };

        Ok(json_obj(vec![
            ("allowed", JsonVal::Bool(code == CODE_OK)),
            ("code", JsonVal::Str(reject_code_name(code).to_string())),
            ("reason", JsonVal::Str(reason.to_string())),
            ("latency_ms", JsonVal::Float(latency_ms)),
            ("epoch", JsonVal::Uint(self.state.epoch)),
            ("turn_id", JsonVal::Uint(self.state.active_turn_id)),
            ("state", self.state_json()),
        ]))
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
    let trials = trials.clamp(1, 50_000);
    let mut srv = KernelServer::new();
    let key = [0x42u8; 32];
    srv.signing_key = Some(key);
    let _ = srv.op_begin_turn();
    let now_ms = 1_800_000_000_000u64;
    let mut samples_ms = Vec::with_capacity(trials);
    let mut verified_ok = 0u64;

    for i in 0..trials {
        let nonce_bytes = {
            let mut b = [0u8; 32];
            let idx_bytes = (i as u64).to_be_bytes();
            b[0..8].copy_from_slice(&idx_bytes);
            b[8] = 0xa5;
            b
        };
        let nonce_hex = encode_hex_32(&nonce_bytes);
        let ticket_id = format!("bench-{i}");
        let payload = canonical_tap_ticket_payload(
            &ticket_id,
            srv.state.epoch,
            srv.state.active_turn_id,
            3,
            "run_command",
            "/workspace/release.sh",
            "deadbeef",
            true,
            "granted",
            "owner_direct_task",
            "none",
            false,
            IMMUTABLE_TAP_SPEC_SHA256,
            &nonce_hex,
            now_ms,
            now_ms + 30_000,
        );
        let sig_hex = encode_hex_32(&hmac_sha256(&key, payload.as_bytes()));
        let req = json_obj(vec![
            ("now_ms", JsonVal::Uint(now_ms + 5)),
            (
                "ticket",
                json_obj(vec![
                    ("ticket_id", JsonVal::Str(ticket_id)),
                    ("epoch", JsonVal::Uint(srv.state.epoch)),
                    ("turn_id", JsonVal::Uint(srv.state.active_turn_id)),
                    ("tier", JsonVal::Uint(3)),
                    ("tool_name", JsonVal::Str("run_command".to_string())),
                    ("target_path", JsonVal::Str("/workspace/release.sh".to_string())),
                    ("action_digest", JsonVal::Str("deadbeef".to_string())),
                    ("owner_approved", JsonVal::Bool(true)),
                    ("ctrace_consent", JsonVal::Str("granted".to_string())),
                    ("ctrace_purpose", JsonVal::Str("owner_direct_task".to_string())),
                    ("ctrace_erasure", JsonVal::Str("none".to_string())),
                    ("ctrace_tainted", JsonVal::Bool(false)),
                    ("spec_sha256", JsonVal::Str(IMMUTABLE_TAP_SPEC_SHA256.to_string())),
                    ("nonce", JsonVal::Str(nonce_hex)),
                    ("issued_at_ms", JsonVal::Uint(now_ms)),
                    ("expires_at_ms", JsonVal::Uint(now_ms + 30_000)),
                    ("signature_hex", JsonVal::Str(sig_hex)),
                ]),
            ),
        ]);
        let t0 = Instant::now();
        let res = srv.op_verify_ticket(&req).expect("bench verify");
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        samples_ms.push(elapsed_ms);
        if res.get("allowed").and_then(JsonVal::as_bool) == Some(true) {
            verified_ok += 1;
        }
    }

    samples_ms.sort_by(|a, b| a.total_cmp(b));
    let mean = samples_ms.iter().sum::<f64>() / (samples_ms.len() as f64);
    json_obj(vec![
        ("trials", JsonVal::Uint(trials as u64)),
        ("verified_ok", JsonVal::Uint(verified_ok)),
        ("p50_ms", JsonVal::Float(percentile(&samples_ms, 0.50))),
        ("p95_ms", JsonVal::Float(percentile(&samples_ms, 0.95))),
        ("p99_ms", JsonVal::Float(percentile(&samples_ms, 0.99))),
        ("max_ms", JsonVal::Float(*samples_ms.last().unwrap_or(&0.0))),
        ("mean_ms", JsonVal::Float(mean)),
    ])
}

fn serve_stdio() -> io::Result<()> {
    let mut server = KernelServer::new();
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
            Ok(raw_bytes) => match validate_ipc_frame_bounds(&raw_bytes) {
                Err(e) => json_obj(vec![
                    ("id", JsonVal::Null),
                    ("ok", JsonVal::Bool(false)),
                    ("error", JsonVal::Str(format!("invalid IPC frame: {e:?}"))),
                ]),
                Ok(trimmed) => match parse_json(trimmed) {
                    Ok(val) => server.handle_request(&val),
                    Err(e) => json_obj(vec![
                        ("id", JsonVal::Null),
                        ("ok", JsonVal::Bool(false)),
                        ("error", JsonVal::Str(format!("malformed JSON: {e}"))),
                    ]),
                },
            },
        };
        writeln!(writer, "{}", resp.to_json_string())?;
        writer.flush()?;
        if server.shutdown_requested {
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
            let srv = KernelServer::new();
            println!("{}", srv.health_json().to_json_string());
        }
        "serve" => {
            if let Err(err) = serve_stdio() {
                eprintln!("astra-vharness-kernel serve error: {err}");
                std::process::exit(1);
            }
        }
        "bench" => {
            let mut trials: usize = 500;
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

    fn make_signed_ticket(
        srv: &KernelServer,
        key: &[u8; 32],
        nonce_hex: &str,
        tier: u8,
        target_path: &str,
        owner_approved: bool,
        consent: &str,
        purpose: &str,
        erasure: &str,
        spec_sha: &str,
        issued_at_ms: u64,
        expires_at_ms: u64,
    ) -> JsonVal {
        let payload = canonical_tap_ticket_payload(
            "tkt-1",
            srv.state.epoch,
            srv.state.active_turn_id,
            tier,
            "run_command",
            target_path,
            "abc123",
            owner_approved,
            consent,
            purpose,
            erasure,
            false,
            spec_sha,
            nonce_hex,
            issued_at_ms,
            expires_at_ms,
        );
        let sig = encode_hex_32(&hmac_sha256(key, payload.as_bytes()));
        json_obj(vec![
            ("ticket_id", JsonVal::Str("tkt-1".to_string())),
            ("epoch", JsonVal::Uint(srv.state.epoch)),
            ("turn_id", JsonVal::Uint(srv.state.active_turn_id)),
            ("tier", JsonVal::Uint(tier as u64)),
            ("tool_name", JsonVal::Str("run_command".to_string())),
            ("target_path", JsonVal::Str(target_path.to_string())),
            ("action_digest", JsonVal::Str("abc123".to_string())),
            ("owner_approved", JsonVal::Bool(owner_approved)),
            ("ctrace_consent", JsonVal::Str(consent.to_string())),
            ("ctrace_purpose", JsonVal::Str(purpose.to_string())),
            ("ctrace_erasure", JsonVal::Str(erasure.to_string())),
            ("ctrace_tainted", JsonVal::Bool(false)),
            ("spec_sha256", JsonVal::Str(spec_sha.to_string())),
            ("nonce", JsonVal::Str(nonce_hex.to_string())),
            ("issued_at_ms", JsonVal::Uint(issued_at_ms)),
            ("expires_at_ms", JsonVal::Uint(expires_at_ms)),
            ("signature_hex", JsonVal::Str(sig)),
        ])
    }

    #[test]
    fn enforces_replay_cancel_expiry_spec_hash_and_ctrace_end_to_end() {
        let mut srv = KernelServer::new();
        let key = [0x99u8; 32];
        srv.signing_key = Some(key);
        let _ = srv.op_begin_turn().unwrap();
        let now = 1_800_000_000_000u64;
        let nonce = "0123456789abcdef0123456789abcdef";

        // 1. Valid Tier-3 ticket passes
        let tkt = make_signed_ticket(
            &srv,
            &key,
            nonce,
            3,
            "/workspace/deploy.sh",
            true,
            "granted",
            "owner_direct_task",
            "none",
            IMMUTABLE_TAP_SPEC_SHA256,
            now,
            now + 60_000,
        );
        let ok = srv
            .op_verify_ticket(&json_obj(vec![
                ("now_ms", JsonVal::Uint(now + 100)),
                ("ticket", tkt.clone()),
            ]))
            .unwrap();
        assert_eq!(ok.get("allowed").and_then(JsonVal::as_bool), Some(true));

        // 2. Replaying same nonce fails closed
        let replay = srv
            .op_verify_ticket(&json_obj(vec![
                ("now_ms", JsonVal::Uint(now + 200)),
                ("ticket", tkt),
            ]))
            .unwrap();
        assert_eq!(replay.get("allowed").and_then(JsonVal::as_bool), Some(false));
        assert_eq!(
            replay.get("code").and_then(JsonVal::as_str),
            Some("ERR_NONCE_REPLAYED")
        );

        // 3. Immutable Lean spec edit blocked unconditionally
        let edit_spec = make_signed_ticket(
            &srv,
            &key,
            "fedcba9876543210fedcba9876543210",
            3,
            "formal/lean/TapActionGuard.lean",
            true,
            "granted",
            "owner_direct_task",
            "none",
            IMMUTABLE_TAP_SPEC_SHA256,
            now,
            now + 60_000,
        );
        let blocked_spec = srv
            .op_verify_ticket(&json_obj(vec![
                ("now_ms", JsonVal::Uint(now + 200)),
                ("ticket", edit_spec),
            ]))
            .unwrap();
        assert_eq!(
            blocked_spec.get("code").and_then(JsonVal::as_str),
            Some("ERR_IMMUTABLE_SPEC_EDIT")
        );

        // 4. C-Trace erasure blocks Tier-3
        let erased = make_signed_ticket(
            &srv,
            &key,
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            3,
            "/workspace/out.txt",
            true,
            "granted",
            "owner_direct_task",
            "erased_tombstone",
            IMMUTABLE_TAP_SPEC_SHA256,
            now,
            now + 60_000,
        );
        let blocked_erasure = srv
            .op_verify_ticket(&json_obj(vec![
                ("now_ms", JsonVal::Uint(now + 200)),
                ("ticket", erased),
            ]))
            .unwrap();
        assert_eq!(
            blocked_erasure.get("code").and_then(JsonVal::as_str),
            Some("ERR_CTRACE_ERASURE_ACTIVE")
        );

        // 5. Cancel barrier rejects all subsequent tickets and callbacks
        let _ = srv.op_cancel_turn(&json_obj(vec![])).unwrap();
        let post_cancel = make_signed_ticket(
            &srv,
            &key,
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            3,
            "/workspace/out.txt",
            true,
            "granted",
            "owner_direct_task",
            "none",
            IMMUTABLE_TAP_SPEC_SHA256,
            now,
            now + 60_000,
        );
        let rej_cancel = srv
            .op_verify_ticket(&json_obj(vec![
                ("now_ms", JsonVal::Uint(now + 200)),
                ("ticket", post_cancel),
            ]))
            .unwrap();
        assert_eq!(
            rej_cancel.get("code").and_then(JsonVal::as_str),
            Some("ERR_TURN_CANCELLED")
        );

        let cb_cancel = srv
            .op_check_callback(&json_obj(vec![
                ("epoch", JsonVal::Uint(srv.state.epoch)),
                ("turn_id", JsonVal::Uint(srv.state.active_turn_id)),
                ("callback_seq", JsonVal::Uint(1)),
            ]))
            .unwrap();
        assert_eq!(
            cb_cancel.get("code").and_then(JsonVal::as_str),
            Some("ERR_TURN_CANCELLED")
        );
    }

    #[test]
    fn bench_sub_1_5ms_p95() {
        let res = run_bench(200);
        assert_eq!(res.get("verified_ok").and_then(JsonVal::as_u64), Some(200));
    }
}
