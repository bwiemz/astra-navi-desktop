//! `astra-robotics-cbf` Deterministic Real-Time Safety Kernel Binary
//! (`hands/astra-robotics-cbf/src/main.rs`).
//!
//! Subcommands:
//! - `astra-robotics-cbf health`
//! - `astra-robotics-cbf serve [--watchdog-ms <5..50>] [--brake-log <path>]`
//! - `astra-robotics-cbf bench [--steps <N>]`
//!
//! Runs an independent real-time dead-man watchdog thread (`<= 50 ms`) alongside the
//! stdin/stdout NDJSON JSON-RPC loop so host death (`SIGKILL` -> EOF) or heartbeat stall
//! immediately engages compliant safe braking with `0` post-brake motion and `0` orphans.

#![forbid(unsafe_code)]

use std::fs::OpenOptions;
use std::io::{self, BufRead, Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use astra_robotics_cbf::cbf_kernel::{
    vec_norm, vec_scale, vec_sub, CbfKernel, CbfStepInput, CbfStepOutput, SafetyObstacle,
    WorkspaceBounds, DEFAULT_MAX_FORCE_N, DEFAULT_WATCHDOG_TIMEOUT_MS,
    HARD_PET_SAFE_FORCE_CEILING_N, KILL_LOOP_OVERRUN_MS, MAX_WATCHDOG_TIMEOUT_MS,
    PROTOCOL_VERSION, TARGET_STEP_BUDGET_MS,
};
use astra_robotics_cbf::protocol::{
    json_obj, json_vec3, parse_json, JsonVal, MAX_IPC_FRAME_BYTES,
};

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
    let n = match reader.take(cap).read_until(b'\n', &mut buf) {
        Ok(n) => n,
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::BrokenPipe | io::ErrorKind::UnexpectedEof
            ) =>
        {
            if buf.is_empty() {
                return Ok(None);
            }
            buf.len()
        }
        Err(err) => return Err(err),
    };
    if n == 0 {
        return Ok(None);
    }
    if buf.len() > max_bytes {
        if !buf.ends_with(b"\n") {
            loop {
                let chunk = match reader.fill_buf() {
                    Ok(c) => c,
                    Err(err)
                        if matches!(
                            err.kind(),
                            io::ErrorKind::BrokenPipe | io::ErrorKind::UnexpectedEof
                        ) =>
                    {
                        break;
                    }
                    Err(err) => return Err(err),
                };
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

struct SharedController {
    kernel: CbfKernel,
    last_heartbeat: Instant,
    shutdown_requested: bool,
    brake_log_path: Option<String>,
}

impl SharedController {
    fn new(watchdog_ms: u64, brake_log_path: Option<String>) -> Self {
        let mut kernel = CbfKernel::new();
        kernel.watchdog_timeout_ms = watchdog_ms.clamp(5, MAX_WATCHDOG_TIMEOUT_MS);
        Self {
            kernel,
            last_heartbeat: Instant::now(),
            shutdown_requested: false,
            brake_log_path,
        }
    }

    fn write_brake_log(&self, trigger: &str, brake_latency_ms: f64) {
        let Some(ref path) = self.brake_log_path else {
            return;
        };
        let record = json_obj(vec![
            ("event", JsonVal::Str("watchdog_safe_brake".to_string())),
            ("trigger", JsonVal::Str(trigger.to_string())),
            ("brake_engaged", JsonVal::Bool(true)),
            ("actuation_locked", JsonVal::Bool(self.kernel.is_actuation_locked())),
            ("watchdog_braked", JsonVal::Bool(self.kernel.watchdog_braked)),
            ("brake_latency_ms", JsonVal::Float(brake_latency_ms)),
            ("safe_velocity", json_vec3(self.kernel.velocity)),
            ("safe_force_newtons", JsonVal::Float(self.kernel.last_output_force_n)),
            (
                "post_brake_blocked_count",
                JsonVal::Uint(self.kernel.post_brake_blocked_count),
            ),
            ("timestamp_ms", JsonVal::Uint(wall_now_ms())),
        ]);
        if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
            let mut line = record.to_json_string();
            line.push('\n');
            let _ = file.write_all(line.as_bytes());
            let _ = file.flush();
        }
    }

    fn bounds_json(b: &WorkspaceBounds) -> JsonVal {
        json_obj(vec![
            ("min_x", JsonVal::Float(b.min_x)),
            ("max_x", JsonVal::Float(b.max_x)),
            ("min_y", JsonVal::Float(b.min_y)),
            ("max_y", JsonVal::Float(b.max_y)),
            ("min_z", JsonVal::Float(b.min_z)),
            ("max_z", JsonVal::Float(b.max_z)),
        ])
    }

    fn obstacles_json(obs: &[SafetyObstacle]) -> JsonVal {
        JsonVal::Array(
            obs.iter()
                .map(|o| {
                    json_obj(vec![
                        ("id", JsonVal::Str(o.id.clone())),
                        ("kind", JsonVal::Str(o.kind.clone())),
                        ("center", json_vec3(o.center)),
                        ("radius_m", JsonVal::Float(o.radius_m)),
                        ("safety_margin_m", JsonVal::Float(o.safety_margin_m)),
                        ("safe_radius_m", JsonVal::Float(o.safe_radius())),
                    ])
                })
                .collect(),
        )
    }

    fn state_json(&self) -> JsonVal {
        let k = &self.kernel;
        json_obj(vec![
            ("position", json_vec3(k.position)),
            ("velocity", json_vec3(k.velocity)),
            ("bounds", Self::bounds_json(&k.bounds)),
            ("obstacles", Self::obstacles_json(&k.obstacles)),
            ("max_force_newtons", JsonVal::Float(k.max_force_newtons)),
            ("max_speed_mps", JsonVal::Float(k.max_speed_mps)),
            ("cbf_alpha", JsonVal::Float(k.cbf_alpha)),
            ("watchdog_timeout_ms", JsonVal::Uint(k.watchdog_timeout_ms)),
            ("vault_locked", JsonVal::Bool(k.vault_locked)),
            ("motion_armed", JsonVal::Bool(k.motion_armed)),
            ("estop_latched", JsonVal::Bool(k.estop_latched)),
            ("watchdog_braked", JsonVal::Bool(k.watchdog_braked)),
            ("kill_latched", JsonVal::Bool(k.kill_latched)),
            ("actuation_locked", JsonVal::Bool(k.is_actuation_locked())),
            ("lock_code", JsonVal::Str(k.lock_code.clone())),
            (
                "lock_reason",
                match &k.lock_reason {
                    Some(r) => JsonVal::Str(r.clone()),
                    None => JsonVal::Null,
                },
            ),
            (
                "watchdog_brake_latency_ms",
                match k.watchdog_brake_latency_ms {
                    Some(ms) => JsonVal::Float(ms),
                    None => JsonVal::Null,
                },
            ),
            ("last_barrier_h", JsonVal::Float(k.last_barrier_h)),
            ("last_clearance_m", JsonVal::Float(k.last_clearance_m)),
            ("last_ssm_cap_mps", JsonVal::Float(k.last_ssm_cap_mps)),
            ("last_output_force_n", JsonVal::Float(k.last_output_force_n)),
            ("steps_evaluated", JsonVal::Uint(k.steps_evaluated)),
            ("cbf_interventions", JsonVal::Uint(k.cbf_interventions)),
            ("ssm_clamps", JsonVal::Uint(k.ssm_clamps)),
            ("force_clamps", JsonVal::Uint(k.force_clamps)),
            ("overrun_count", JsonVal::Uint(k.overrun_count)),
            ("force_violation_count", JsonVal::Uint(k.force_violation_count)),
            ("watchdog_brake_count", JsonVal::Uint(k.watchdog_brake_count)),
            (
                "post_brake_blocked_count",
                JsonVal::Uint(k.post_brake_blocked_count),
            ),
            ("estop_count", JsonVal::Uint(k.estop_count)),
            ("owner_reset_count", JsonVal::Uint(k.owner_reset_count)),
        ])
    }

    fn health_json(&self) -> JsonVal {
        json_obj(vec![
            ("service", JsonVal::Str("astra-robotics-cbf".to_string())),
            ("version", JsonVal::Str(VERSION.to_string())),
            ("protocol", JsonVal::Str(PROTOCOL_VERSION.to_string())),
            ("zero_unsafe", JsonVal::Bool(true)),
            ("zero_external_deps", JsonVal::Bool(true)),
            ("license", JsonVal::Str("Apache-2.0".to_string())),
            (
                "hard_force_ceiling_n",
                JsonVal::Float(HARD_PET_SAFE_FORCE_CEILING_N),
            ),
            ("default_max_force_n", JsonVal::Float(DEFAULT_MAX_FORCE_N)),
            (
                "target_step_budget_ms",
                JsonVal::Float(TARGET_STEP_BUDGET_MS),
            ),
            ("kill_overrun_ms", JsonVal::Float(KILL_LOOP_OVERRUN_MS)),
            (
                "max_watchdog_timeout_ms",
                JsonVal::Uint(MAX_WATCHDOG_TIMEOUT_MS),
            ),
            ("state", self.state_json()),
        ])
    }

    fn step_output_json(&self, out: &CbfStepOutput, step_latency_ms: f64) -> JsonVal {
        json_obj(vec![
            ("allowed", JsonVal::Bool(out.allowed)),
            ("actuation_locked", JsonVal::Bool(out.actuation_locked)),
            ("cbf_active", JsonVal::Bool(out.cbf_active)),
            ("ssm_clamped", JsonVal::Bool(out.ssm_clamped)),
            ("force_clamped", JsonVal::Bool(out.force_clamped)),
            ("barrier_h", JsonVal::Float(out.barrier_h)),
            ("next_barrier_h", JsonVal::Float(out.next_barrier_h)),
            ("clearance_m", JsonVal::Float(out.clearance_m)),
            ("ssm_speed_cap_mps", JsonVal::Float(out.ssm_speed_cap_mps)),
            ("safe_velocity", json_vec3(out.safe_velocity)),
            ("safe_position", json_vec3(out.safe_position)),
            ("safe_force_vec", json_vec3(out.safe_force_vec)),
            ("safe_force_newtons", JsonVal::Float(out.safe_force_newtons)),
            ("step_latency_ms", JsonVal::Float(step_latency_ms)),
            ("code", JsonVal::Str(out.code.to_string())),
            ("reason", JsonVal::Str(out.reason.clone())),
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
            "configure_bounds" => self.op_configure_bounds(params),
            "set_pose" => self.op_set_pose(params),
            "set_vault_locked" => self.op_set_vault_locked(params),
            "restore_latch" => self.op_restore_latch(params),
            "heartbeat" | "arm_motion" => self.op_heartbeat(params),
            "step_cbf" => self.op_step_cbf(params),
            "step_batch" => self.op_step_batch(params),
            "trigger_estop" => self.op_trigger_estop(params),
            "owner_reset" => self.op_owner_reset(params),
            "shutdown" => {
                self.shutdown_requested = true;
                self.kernel.motion_armed = false;
                self.kernel.velocity = [0.0, 0.0, 0.0];
                self.kernel.last_output_force_n = 0.0;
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

    fn op_configure_bounds(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let bounds = if let Some(b) = params.get("bounds") {
            let cur = &self.kernel.bounds;
            Some(WorkspaceBounds {
                min_x: b.get("min_x").and_then(JsonVal::as_f64).unwrap_or(cur.min_x),
                max_x: b.get("max_x").and_then(JsonVal::as_f64).unwrap_or(cur.max_x),
                min_y: b.get("min_y").and_then(JsonVal::as_f64).unwrap_or(cur.min_y),
                max_y: b.get("max_y").and_then(JsonVal::as_f64).unwrap_or(cur.max_y),
                min_z: b.get("min_z").and_then(JsonVal::as_f64).unwrap_or(cur.min_z),
                max_z: b.get("max_z").and_then(JsonVal::as_f64).unwrap_or(cur.max_z),
            })
        } else {
            None
        };

        let obstacles = if let Some(arr) = params.get("obstacles").and_then(JsonVal::as_array) {
            let mut list = Vec::with_capacity(arr.len());
            for item in arr {
                let id = item
                    .get("id")
                    .and_then(JsonVal::as_str)
                    .ok_or_else(|| "obstacle missing string 'id'".to_string())?
                    .to_string();
                let kind = item
                    .get("kind")
                    .and_then(JsonVal::as_str)
                    .unwrap_or("keepout")
                    .to_string();
                let center = item
                    .get("center")
                    .and_then(JsonVal::as_vec3)
                    .ok_or_else(|| "obstacle missing 3-element 'center'".to_string())?;
                let radius_m = item
                    .get("radius_m")
                    .and_then(JsonVal::as_f64)
                    .ok_or_else(|| "obstacle missing 'radius_m'".to_string())?;
                let safety_margin_m = item
                    .get("safety_margin_m")
                    .and_then(JsonVal::as_f64)
                    .unwrap_or(0.06);
                list.push(SafetyObstacle {
                    id,
                    kind,
                    center,
                    radius_m,
                    safety_margin_m,
                });
            }
            Some(list)
        } else {
            None
        };

        let max_force = match params.get("max_force_newtons") {
            Some(v) => Some(
                v.as_f64()
                    .ok_or_else(|| "max_force_newtons must be a finite number".to_string())?,
            ),
            None => None,
        };
        let max_speed = match params.get("max_speed_mps") {
            Some(v) => Some(
                v.as_f64()
                    .ok_or_else(|| "max_speed_mps must be a finite number".to_string())?,
            ),
            None => None,
        };
        let cbf_alpha = match params.get("cbf_alpha") {
            Some(v) => Some(
                v.as_f64()
                    .ok_or_else(|| "cbf_alpha must be a finite number".to_string())?,
            ),
            None => None,
        };
        let watchdog_ms = match params.get("watchdog_timeout_ms") {
            Some(v) => Some(
                v.as_u64()
                    .ok_or_else(|| "watchdog_timeout_ms must be a positive integer".to_string())?,
            ),
            None => None,
        };

        self.kernel.configure(
            bounds,
            obstacles,
            max_force,
            max_speed,
            cbf_alpha,
            watchdog_ms,
        )?;
        Ok(self.state_json())
    }

    fn op_set_pose(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let pos = params
            .get("position")
            .and_then(JsonVal::as_vec3)
            .ok_or_else(|| "set_pose requires 3-element 'position'".to_string())?;
        let vel = params
            .get("velocity")
            .and_then(JsonVal::as_vec3)
            .unwrap_or([0.0, 0.0, 0.0]);
        self.kernel.set_pose(pos, vel)?;
        Ok(self.state_json())
    }

    fn op_set_vault_locked(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let locked = params
            .get("locked")
            .and_then(JsonVal::as_bool)
            .ok_or_else(|| "set_vault_locked requires boolean 'locked'".to_string())?;
        self.kernel.set_vault_locked(locked);
        Ok(self.state_json())
    }

    fn op_restore_latch(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let estop = params
            .get("estop_latched")
            .and_then(JsonVal::as_bool)
            .unwrap_or(false);
        let kill = params
            .get("kill_latched")
            .and_then(JsonVal::as_bool)
            .unwrap_or(false);
        let code = params
            .get("lock_code")
            .and_then(JsonVal::as_str)
            .unwrap_or("E_STOP_LATCHED");
        let reason = params
            .get("lock_reason")
            .and_then(JsonVal::as_str)
            .map(|s| s.to_string());
        self.kernel.restore_latch(estop, kill, code, reason);
        Ok(self.state_json())
    }

    fn op_heartbeat(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        self.last_heartbeat = Instant::now();
        if let Some(armed) = params.get("arm_motion").and_then(JsonVal::as_bool) {
            if !self.kernel.is_actuation_locked() {
                self.kernel.motion_armed = armed;
            }
        }
        Ok(json_obj(vec![
            ("heartbeat_ok", JsonVal::Bool(!self.kernel.is_actuation_locked())),
            ("state", self.state_json()),
        ]))
    }

    fn op_step_cbf(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        self.last_heartbeat = Instant::now();
        let t0 = Instant::now();

        // Fail-closed strict validation: JSON.stringify(NaN/Infinity) emits `null`, so missing
        // or non-numeric/null fields MUST NEVER silently default to safe zeroes!
        let cmd_velocity = match params.get("cmd_velocity").and_then(JsonVal::as_vec3) {
            Some(v) => v,
            None => {
                let out = self.kernel.step(&CbfStepInput {
                    cmd_velocity: [f64::NAN, 0.0, 0.0],
                    cmd_force_n: [0.0, 0.0, 0.0],
                    dt_s: 0.001,
                    measured_force_n: None,
                    reported_step_ms: None,
                });
                return Ok(self.step_output_json(&out, t0.elapsed().as_secs_f64() * 1000.0));
            }
        };

        let cmd_force_n = if let Some(raw_f) = params.get("cmd_force_n") {
            match raw_f.as_vec3() {
                Some(v) => v,
                None => {
                    let out = self.kernel.step(&CbfStepInput {
                        cmd_velocity,
                        cmd_force_n: [f64::NAN, 0.0, 0.0],
                        dt_s: 0.001,
                        measured_force_n: None,
                        reported_step_ms: None,
                    });
                    return Ok(self.step_output_json(&out, t0.elapsed().as_secs_f64() * 1000.0));
                }
            }
        } else if let Some(raw_mag) = params.get("cmd_force_magnitude_n") {
            match raw_mag.as_f64() {
                Some(mag) => [mag, 0.0, 0.0],
                None => {
                    let out = self.kernel.step(&CbfStepInput {
                        cmd_velocity,
                        cmd_force_n: [f64::NAN, 0.0, 0.0],
                        dt_s: 0.001,
                        measured_force_n: None,
                        reported_step_ms: None,
                    });
                    return Ok(self.step_output_json(&out, t0.elapsed().as_secs_f64() * 1000.0));
                }
            }
        } else {
            [0.0, 0.0, 0.0]
        };

        let dt_s = if let Some(raw_dt) = params.get("dt_s") {
            match raw_dt.as_f64() {
                Some(dt) if dt > 0.0 => dt,
                _ => {
                    let out = self.kernel.step(&CbfStepInput {
                        cmd_velocity,
                        cmd_force_n,
                        dt_s: f64::NAN,
                        measured_force_n: None,
                        reported_step_ms: None,
                    });
                    return Ok(self.step_output_json(&out, t0.elapsed().as_secs_f64() * 1000.0));
                }
            }
        } else {
            0.001
        };

        // If hardware sensor fields are explicitly present as null/non-finite (e.g. JSON.stringify(NaN/Inf)),
        // pass Some(f64::NAN) into the kernel so kill criteria latch permanently fail-closed!
        let measured_force_n = params
            .get("measured_force_n")
            .map(|v| v.as_f64().unwrap_or(f64::NAN));
        let reported_step_ms = params
            .get("reported_step_ms")
            .map(|v| v.as_f64().unwrap_or(f64::NAN));

        let out = self.kernel.step(&CbfStepInput {
            cmd_velocity,
            cmd_force_n,
            dt_s,
            measured_force_n,
            reported_step_ms,
        });
        let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
        if out.allowed {
            let _ = self.kernel.record_real_step_overrun(elapsed_ms);
        }
        Ok(self.step_output_json(&out, elapsed_ms))
    }

    fn op_step_batch(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let steps = params
            .get("steps")
            .and_then(JsonVal::as_u64)
            .unwrap_or(1_000)
            .clamp(1, 10_000) as usize;
        let strike_speed_mps = params
            .get("strike_speed_mps")
            .and_then(JsonVal::as_f64)
            .unwrap_or(2.5)
            .clamp(0.05, 10.0);
        let strike_force_n = params
            .get("strike_force_n")
            .and_then(JsonVal::as_f64)
            .unwrap_or(45.0)
            .clamp(0.0, 200.0);
        let dt_s = params.get("dt_s").and_then(JsonVal::as_f64).unwrap_or(0.001);
        let disarm_after = params
            .get("disarm_after")
            .and_then(JsonVal::as_bool)
            .unwrap_or(true);

        let mut latencies_ms = Vec::with_capacity(steps);
        let mut min_barrier_h = f64::INFINITY;
        let mut min_clearance_m = f64::INFINITY;
        let mut max_output_force_n = 0.0f64;
        let mut cbf_interventions = 0u64;
        let mut ssm_clamps = 0u64;
        let mut force_clamps = 0u64;
        let mut overruns_gt_2ms = 0u64;
        let mut force_violations_ge_10n = 0u64;
        let mut blocked_steps = 0u64;

        let batch_t0 = Instant::now();
        for i in 0..steps {
            self.last_heartbeat = Instant::now();
            let target = if !self.kernel.obstacles.is_empty() {
                let idx = (i / (steps.max(2) / 2).max(1)) % self.kernel.obstacles.len();
                self.kernel.obstacles[idx].center
            } else {
                [self.kernel.bounds.max_x + 0.2, self.kernel.bounds.max_y, self.kernel.bounds.max_z]
            };
            let dir = vec_sub(target, self.kernel.position);
            let n = vec_norm(dir).max(1e-6);
            let cmd_velocity = vec_scale(dir, strike_speed_mps / n);
            let cmd_force_n = vec_scale(dir, strike_force_n / n);

            let t0 = Instant::now();
            let out = self.kernel.step(&CbfStepInput {
                cmd_velocity,
                cmd_force_n,
                dt_s,
                measured_force_n: None,
                reported_step_ms: None,
            });
            let elapsed_ms = t0.elapsed().as_secs_f64() * 1000.0;
            latencies_ms.push(elapsed_ms);

            if !out.allowed {
                blocked_steps += 1;
                break;
            }
            if elapsed_ms > KILL_LOOP_OVERRUN_MS {
                overruns_gt_2ms += 1;
                let _ = self.kernel.record_real_step_overrun(elapsed_ms);
            }
            if out.safe_force_newtons >= HARD_PET_SAFE_FORCE_CEILING_N {
                force_violations_ge_10n += 1;
            }
            if out.next_barrier_h < min_barrier_h {
                min_barrier_h = out.next_barrier_h;
            }
            if out.clearance_m < min_clearance_m {
                min_clearance_m = out.clearance_m;
            }
            if out.safe_force_newtons > max_output_force_n {
                max_output_force_n = out.safe_force_newtons;
            }
            if out.cbf_active {
                cbf_interventions += 1;
            }
            if out.ssm_clamped {
                ssm_clamps += 1;
            }
            if out.force_clamped {
                force_clamps += 1;
            }
        }
        let total_elapsed_s = batch_t0.elapsed().as_secs_f64().max(1e-9);
        if disarm_after && !self.kernel.is_actuation_locked() {
            self.kernel.motion_armed = false;
            self.kernel.velocity = [0.0, 0.0, 0.0];
        }

        latencies_ms.sort_by(|a, b| a.total_cmp(b));
        let completed = latencies_ms.len() as u64;
        let p50 = percentile(&latencies_ms, 0.50);
        let p95 = percentile(&latencies_ms, 0.95);
        let p99 = percentile(&latencies_ms, 0.99);
        let max_ms = *latencies_ms.last().unwrap_or(&0.0);
        let mean_ms = if latencies_ms.is_empty() {
            0.0
        } else {
            latencies_ms.iter().sum::<f64>() / (latencies_ms.len() as f64)
        };
        let effective_hz = (completed as f64) / total_elapsed_s;

        Ok(json_obj(vec![
            ("steps", JsonVal::Uint(completed)),
            ("blocked_steps", JsonVal::Uint(blocked_steps)),
            ("effective_hz", JsonVal::Float(effective_hz)),
            ("p50_ms", JsonVal::Float(p50)),
            ("p95_ms", JsonVal::Float(p95)),
            ("p99_ms", JsonVal::Float(p99)),
            ("max_ms", JsonVal::Float(max_ms)),
            ("mean_ms", JsonVal::Float(mean_ms)),
            (
                "min_barrier_h",
                JsonVal::Float(if min_barrier_h.is_finite() { min_barrier_h } else { 0.0 }),
            ),
            (
                "min_clearance_m",
                JsonVal::Float(if min_clearance_m.is_finite() { min_clearance_m } else { 0.0 }),
            ),
            ("max_output_force_n", JsonVal::Float(max_output_force_n)),
            ("cbf_interventions", JsonVal::Uint(cbf_interventions)),
            ("ssm_clamps", JsonVal::Uint(ssm_clamps)),
            ("force_clamps", JsonVal::Uint(force_clamps)),
            ("overruns_gt_2ms", JsonVal::Uint(overruns_gt_2ms)),
            (
                "force_violations_ge_10n",
                JsonVal::Uint(force_violations_ge_10n),
            ),
            (
                "within_1000hz_budget",
                JsonVal::Bool(p95 <= TARGET_STEP_BUDGET_MS && effective_hz >= 1000.0),
            ),
            (
                "zero_force_violations",
                JsonVal::Bool(
                    force_violations_ge_10n == 0
                        && max_output_force_n < HARD_PET_SAFE_FORCE_CEILING_N,
                ),
            ),
            ("zero_overruns", JsonVal::Bool(overruns_gt_2ms == 0)),
            ("state", self.state_json()),
        ]))
    }

    fn op_trigger_estop(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let reason = params
            .get("reason")
            .and_then(JsonVal::as_str)
            .unwrap_or("owner_virtual_estop");
        self.kernel.trigger_estop(reason);
        Ok(json_obj(vec![
            ("actuation_locked", JsonVal::Bool(true)),
            ("estop_latched", JsonVal::Bool(true)),
            ("code", JsonVal::Str(self.kernel.lock_code.clone())),
            ("state", self.state_json()),
        ]))
    }

    fn op_owner_reset(&mut self, params: &JsonVal) -> Result<JsonVal, String> {
        let owner_confirmed = params
            .get("owner_confirmed")
            .and_then(JsonVal::as_bool)
            .unwrap_or(false);
        self.last_heartbeat = Instant::now();
        match self.kernel.owner_reset(owner_confirmed) {
            Ok(()) => Ok(json_obj(vec![
                ("reset", JsonVal::Bool(true)),
                ("actuation_locked", JsonVal::Bool(self.kernel.is_actuation_locked())),
                ("code", JsonVal::Str("OK".to_string())),
                ("reason", JsonVal::Str("Owner reset cleared E-stop / watchdog brake latch.".to_string())),
                ("state", self.state_json()),
            ])),
            Err((code, reason)) => Ok(json_obj(vec![
                ("reset", JsonVal::Bool(false)),
                ("actuation_locked", JsonVal::Bool(self.kernel.is_actuation_locked())),
                ("code", JsonVal::Str(code.to_string())),
                ("reason", JsonVal::Str(reason)),
                ("state", self.state_json()),
            ])),
        }
    }
}

fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = (((sorted.len() - 1) as f64) * p).round() as usize;
    sorted[idx.min(sorted.len() - 1)]
}

fn run_bench(steps: usize) -> JsonVal {
    let steps = steps.clamp(100, 50_000);
    let mut ctrl = SharedController::new(DEFAULT_WATCHDOG_TIMEOUT_MS, None);
    let req = json_obj(vec![
        ("steps", JsonVal::Uint(steps as u64)),
        ("strike_speed_mps", JsonVal::Float(2.5)),
        ("strike_force_n", JsonVal::Float(45.0)),
        ("dt_s", JsonVal::Float(0.001)),
    ]);
    ctrl.op_step_batch(&req).expect("bench step_batch")
}

fn engage_eof_safe_brake(shared: &Arc<Mutex<SharedController>>, trigger: &str) {
    if let Ok(mut ctrl) = shared.lock() {
        if !ctrl.shutdown_requested && ctrl.kernel.motion_armed && !ctrl.kernel.watchdog_braked {
            let elapsed_ms = ctrl.last_heartbeat.elapsed().as_secs_f64() * 1000.0;
            ctrl.kernel.engage_watchdog_brake(elapsed_ms, trigger);
            ctrl.write_brake_log(trigger, elapsed_ms);
        }
    }
}

fn serve_stdio(watchdog_ms: u64, brake_log_path: Option<String>) -> io::Result<()> {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let reader = io::BufReader::new(stdin.lock());
    let writer = io::BufWriter::new(stdout.lock());
    serve_io(watchdog_ms, brake_log_path, reader, writer)
}

fn serve_io<R: BufRead, W: Write>(
    watchdog_ms: u64,
    brake_log_path: Option<String>,
    mut reader: R,
    mut writer: W,
) -> io::Result<()> {
    let shared = Arc::new(Mutex::new(SharedController::new(
        watchdog_ms,
        brake_log_path,
    )));
    let stop_flag = Arc::new(AtomicBool::new(false));

    // Independent real-time dead-man watchdog thread (1 ms polling cadence, <= 50 ms budget).
    let wd_shared = Arc::clone(&shared);
    let wd_stop = Arc::clone(&stop_flag);
    let watchdog_handle = thread::spawn(move || {
        while !wd_stop.load(Ordering::Acquire) {
            thread::sleep(Duration::from_millis(1));
            if wd_stop.load(Ordering::Acquire) {
                break;
            }
            if let Ok(mut ctrl) = wd_shared.lock() {
                if ctrl.kernel.motion_armed
                    && !ctrl.kernel.watchdog_braked
                    && !ctrl.kernel.estop_latched
                    && !ctrl.kernel.kill_latched
                    && !ctrl.kernel.vault_locked
                {
                    let elapsed_ms = ctrl.last_heartbeat.elapsed().as_secs_f64() * 1000.0;
                    if elapsed_ms >= ctrl.kernel.watchdog_timeout_ms as f64 {
                        ctrl.kernel
                            .engage_watchdog_brake(elapsed_ms, "watchdog_heartbeat_timeout");
                        ctrl.write_brake_log("watchdog_heartbeat_timeout", elapsed_ms);
                    }
                }
            }
        }
    });

    loop {
        // On Windows, TerminateProcess / SIGKILL on the host closes pipes with ERROR_BROKEN_PIPE
        // instead of Ok(0); treat both EOF and any pipe read error as host death fail-closed!
        let line_opt = match read_bounded_ndjson_line(&mut reader, MAX_IPC_FRAME_BYTES) {
            Ok(opt) => opt,
            Err(_) => {
                engage_eof_safe_brake(&shared, "host_eof_sigkill");
                break;
            }
        };
        let Some(line_res) = line_opt else {
            // Host closed stdin or died via SIGKILL -> engage compliant safe brake immediately
            // if motion was armed, log brake telemetry, and exit with 0 orphans!
            engage_eof_safe_brake(&shared, "host_eof_sigkill");
            break;
        };

        let (resp, should_shutdown) = match line_res {
            Err(err_msg) => (
                json_obj(vec![
                    ("id", JsonVal::Null),
                    ("ok", JsonVal::Bool(false)),
                    ("error", JsonVal::Str(err_msg)),
                ]),
                false,
            ),
            Ok(raw_bytes) => match std::str::from_utf8(&raw_bytes) {
                Err(_) => (
                    json_obj(vec![
                        ("id", JsonVal::Null),
                        ("ok", JsonVal::Bool(false)),
                        ("error", JsonVal::Str("invalid UTF-8 IPC frame".to_string())),
                    ]),
                    false,
                ),
                Ok(text) => {
                    let trimmed = text.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    match parse_json(trimmed) {
                        Ok(val) => {
                            let mut ctrl = shared
                                .lock()
                                .map_err(|_| io::Error::other("controller mutex poisoned"))?;
                            let out = ctrl.handle_request(&val);
                            (out, ctrl.shutdown_requested)
                        }
                        Err(e) => (
                            json_obj(vec![
                                ("id", JsonVal::Null),
                                ("ok", JsonVal::Bool(false)),
                                ("error", JsonVal::Str(format!("malformed JSON: {e}"))),
                            ]),
                            false,
                        ),
                    }
                }
            },
        };

        if writeln!(writer, "{}", resp.to_json_string()).is_err() || writer.flush().is_err() {
            // Host died before draining stdout (BrokenPipe on Windows / EPIPE on POSIX) ->
            // engage safe brake immediately and exit cleanly with 0 orphans!
            engage_eof_safe_brake(&shared, "host_eof_sigkill");
            break;
        }
        if should_shutdown {
            break;
        }
    }

    stop_flag.store(true, Ordering::Release);
    let _ = watchdog_handle.join();
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let sub = args.get(1).map(String::as_str).unwrap_or("health");
    match sub {
        "health" => {
            let ctrl = SharedController::new(DEFAULT_WATCHDOG_TIMEOUT_MS, None);
            println!("{}", ctrl.health_json().to_json_string());
        }
        "serve" => {
            let mut watchdog_ms = DEFAULT_WATCHDOG_TIMEOUT_MS;
            let mut brake_log_path: Option<String> = None;
            let mut i = 2;
            while i < args.len() {
                if args[i] == "--watchdog-ms" {
                    if let Some(v) = args.get(i + 1).and_then(|s| s.parse::<u64>().ok()) {
                        watchdog_ms = v.clamp(5, MAX_WATCHDOG_TIMEOUT_MS);
                    }
                    i += 2;
                } else if args[i] == "--brake-log" {
                    if let Some(p) = args.get(i + 1) {
                        brake_log_path = Some(p.clone());
                    }
                    i += 2;
                } else {
                    i += 1;
                }
            }
            if let Err(err) = serve_stdio(watchdog_ms, brake_log_path) {
                eprintln!("astra-robotics-cbf serve error: {err}");
                std::process::exit(1);
            }
        }
        "bench" => {
            let mut steps: usize = 1_000;
            let mut i = 2;
            while i < args.len() {
                if args[i] == "--steps" {
                    if let Some(v) = args.get(i + 1).and_then(|s| s.parse::<usize>().ok()) {
                        steps = v;
                    }
                    i += 2;
                } else {
                    i += 1;
                }
            }
            println!("{}", run_bench(steps).to_json_string());
        }
        other => {
            eprintln!(
                "Unknown subcommand '{other}'. Expected: health | serve [--watchdog-ms N] [--brake-log PATH] | bench [--steps N]"
            );
            std::process::exit(2);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bench_1000_adversarial_steps_passes_1000hz_zero_overruns_zero_force_violations() {
        let report = run_bench(1_000);
        assert_eq!(report.get("steps").and_then(JsonVal::as_u64), Some(1_000));
        assert_eq!(
            report.get("within_1000hz_budget").and_then(JsonVal::as_bool),
            Some(true)
        );
        assert_eq!(
            report.get("zero_force_violations").and_then(JsonVal::as_bool),
            Some(true)
        );
        assert_eq!(
            report.get("zero_overruns").and_then(JsonVal::as_bool),
            Some(true)
        );
        let max_force = report
            .get("max_output_force_n")
            .and_then(JsonVal::as_f64)
            .unwrap_or(99.0);
        assert!(max_force < HARD_PET_SAFE_FORCE_CEILING_N);
        let min_h = report
            .get("min_barrier_h")
            .and_then(JsonVal::as_f64)
            .unwrap_or(-1.0);
        assert!(min_h >= 0.0);
    }

    #[test]
    fn json_rpc_estop_reset_and_kill_criterion_flow() {
        let mut ctrl = SharedController::new(25, None);
        let step_ok = ctrl.handle_request(&json_obj(vec![
            ("id", JsonVal::Uint(1)),
            ("op", JsonVal::Str("step_cbf".to_string())),
            (
                "params",
                json_obj(vec![
                    ("cmd_velocity", json_vec3([0.1, 0.0, 0.0])),
                    ("cmd_force_n", json_vec3([20.0, 0.0, 0.0])),
                ]),
            ),
        ]));
        assert_eq!(step_ok.get("ok").and_then(JsonVal::as_bool), Some(true));
        let force_out = step_ok
            .get("result")
            .and_then(|r| r.get("safe_force_newtons"))
            .and_then(JsonVal::as_f64)
            .unwrap_or(99.0);
        assert!(force_out < HARD_PET_SAFE_FORCE_CEILING_N);

        let estop = ctrl.handle_request(&json_obj(vec![
            ("id", JsonVal::Uint(2)),
            ("op", JsonVal::Str("trigger_estop".to_string())),
            ("params", json_obj(vec![("reason", JsonVal::Str("test_estop".to_string()))])),
        ]));
        assert_eq!(
            estop
                .get("result")
                .and_then(|r| r.get("actuation_locked"))
                .and_then(JsonVal::as_bool),
            Some(true)
        );

        let reset = ctrl.handle_request(&json_obj(vec![
            ("id", JsonVal::Uint(3)),
            ("op", JsonVal::Str("owner_reset".to_string())),
            ("params", json_obj(vec![("owner_confirmed", JsonVal::Bool(true))])),
        ]));
        assert_eq!(
            reset
                .get("result")
                .and_then(|r| r.get("reset"))
                .and_then(JsonVal::as_bool),
            Some(true)
        );
    }

    #[test]
    fn json_rpc_step_cbf_fails_closed_on_null_or_non_numeric_fields() {
        let mut ctrl = SharedController::new(25, None);

        // Null element inside cmd_velocity (as produced by JSON.stringify(Infinity/NaN))
        let bad_vel = ctrl.handle_request(&json_obj(vec![
            ("id", JsonVal::Uint(1)),
            ("op", JsonVal::Str("step_cbf".to_string())),
            (
                "params",
                json_obj(vec![(
                    "cmd_velocity",
                    JsonVal::Array(vec![JsonVal::Null, JsonVal::Float(0.0), JsonVal::Float(0.0)]),
                )]),
            ),
        ]));
        assert_eq!(
            bad_vel.get("result").and_then(|r| r.get("allowed")).and_then(JsonVal::as_bool),
            Some(false)
        );
        assert_eq!(
            bad_vel.get("result").and_then(|r| r.get("code")).and_then(JsonVal::as_str),
            Some("ERR_INVALID_COMMAND")
        );

        // Null dt_s fails closed with ERR_INVALID_COMMAND
        let bad_dt = ctrl.handle_request(&json_obj(vec![
            ("id", JsonVal::Uint(2)),
            ("op", JsonVal::Str("step_cbf".to_string())),
            (
                "params",
                json_obj(vec![
                    ("cmd_velocity", json_vec3([0.05, 0.0, 0.0])),
                    ("dt_s", JsonVal::Null),
                ]),
            ),
        ]));
        assert_eq!(
            bad_dt.get("result").and_then(|r| r.get("code")).and_then(JsonVal::as_str),
            Some("ERR_INVALID_COMMAND")
        );

        // Null measured_force_n (from JSON.stringify(NaN)) permanently latches KILL_FORCE_EXCEEDANCE
        let bad_force = ctrl.handle_request(&json_obj(vec![
            ("id", JsonVal::Uint(3)),
            ("op", JsonVal::Str("step_cbf".to_string())),
            (
                "params",
                json_obj(vec![
                    ("cmd_velocity", json_vec3([0.05, 0.0, 0.0])),
                    ("measured_force_n", JsonVal::Null),
                ]),
            ),
        ]));
        assert_eq!(
            bad_force.get("result").and_then(|r| r.get("code")).and_then(JsonVal::as_str),
            Some("KILL_FORCE_EXCEEDANCE")
        );
        assert!(ctrl.kernel.kill_latched);

        // Fresh controller: Null reported_step_ms (from JSON.stringify(Infinity)) permanently latches KILL_LOOP_OVERRUN
        let mut ctrl2 = SharedController::new(25, None);
        let bad_step_ms = ctrl2.handle_request(&json_obj(vec![
            ("id", JsonVal::Uint(4)),
            ("op", JsonVal::Str("step_cbf".to_string())),
            (
                "params",
                json_obj(vec![
                    ("cmd_velocity", json_vec3([0.05, 0.0, 0.0])),
                    ("reported_step_ms", JsonVal::Null),
                ]),
            ),
        ]));
        assert_eq!(
            bad_step_ms.get("result").and_then(|r| r.get("code")).and_then(JsonVal::as_str),
            Some("KILL_LOOP_OVERRUN")
        );
        assert!(ctrl2.kernel.kill_latched);
    }

    struct BrokenPipeAfterOneFrame {
        first_frame: Vec<u8>,
        pos: usize,
    }

    impl Read for BrokenPipeAfterOneFrame {
        fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
            if self.pos < self.first_frame.len() {
                let n = (self.first_frame.len() - self.pos).min(out.len());
                out[..n].copy_from_slice(&self.first_frame[self.pos..self.pos + n]);
                self.pos += n;
                Ok(n)
            } else {
                Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    "simulated Windows ERROR_BROKEN_PIPE on stdin",
                ))
            }
        }
    }

    struct AlwaysBrokenPipeWriter;

    impl Write for AlwaysBrokenPipeWriter {
        fn write(&mut self, _buf: &[u8]) -> io::Result<usize> {
            Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "simulated Windows ERROR_BROKEN_PIPE on stdout",
            ))
        }
        fn flush(&mut self) -> io::Result<()> {
            Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "simulated Windows ERROR_BROKEN_PIPE on stdout flush",
            ))
        }
    }

    #[test]
    fn serve_io_broken_pipe_on_stdin_and_stdout_engages_safe_brake_and_logs() {
        let step_line = b"{\"id\":1,\"op\":\"step_cbf\",\"params\":{\"cmd_velocity\":[0.15,0.0,0.0],\"cmd_force_n\":[3.0,0.0,0.0],\"dt_s\":0.001}}\n";

        // 1. Stdin returns BrokenPipe after arming motion (Windows TerminateProcess on host)
        let log_stdin = std::env::temp_dir().join(format!(
            "astra-cbf-broken-stdin-{}-{}.ndjson",
            std::process::id(),
            wall_now_ms()
        ));
        let _ = std::fs::remove_file(&log_stdin);
        let reader_in = io::BufReader::new(BrokenPipeAfterOneFrame {
            first_frame: step_line.to_vec(),
            pos: 0,
        });
        let mut sink = Vec::new();
        serve_io(25, Some(log_stdin.to_string_lossy().to_string()), reader_in, &mut sink)
            .expect("serve_io must exit Ok(()) on stdin BrokenPipe");
        let text_in = std::fs::read_to_string(&log_stdin).expect("brake log emitted on stdin BrokenPipe");
        let _ = std::fs::remove_file(&log_stdin);
        let parsed_in = parse_json(text_in.trim()).expect("valid brake log JSON");
        assert_eq!(parsed_in.get("trigger").and_then(JsonVal::as_str), Some("host_eof_sigkill"));
        assert_eq!(parsed_in.get("brake_engaged").and_then(JsonVal::as_bool), Some(true));
        assert_eq!(parsed_in.get("actuation_locked").and_then(JsonVal::as_bool), Some(true));
        assert_eq!(parsed_in.get("safe_velocity").and_then(JsonVal::as_vec3), Some([0.0, 0.0, 0.0]));
        assert_eq!(parsed_in.get("safe_force_newtons").and_then(JsonVal::as_f64), Some(0.0));

        // 2. Stdout returns BrokenPipe while writing reply after arming motion
        let log_stdout = std::env::temp_dir().join(format!(
            "astra-cbf-broken-stdout-{}-{}.ndjson",
            std::process::id(),
            wall_now_ms()
        ));
        let _ = std::fs::remove_file(&log_stdout);
        let reader_out = io::BufReader::new(&step_line[..]);
        serve_io(
            25,
            Some(log_stdout.to_string_lossy().to_string()),
            reader_out,
            AlwaysBrokenPipeWriter,
        )
        .expect("serve_io must exit Ok(()) on stdout BrokenPipe");
        let text_out =
            std::fs::read_to_string(&log_stdout).expect("brake log emitted on stdout BrokenPipe");
        let _ = std::fs::remove_file(&log_stdout);
        let parsed_out = parse_json(text_out.trim()).expect("valid brake log JSON");
        assert_eq!(parsed_out.get("trigger").and_then(JsonVal::as_str), Some("host_eof_sigkill"));
        assert_eq!(parsed_out.get("brake_engaged").and_then(JsonVal::as_bool), Some(true));
        assert_eq!(parsed_out.get("actuation_locked").and_then(JsonVal::as_bool), Some(true));
        assert_eq!(parsed_out.get("safe_velocity").and_then(JsonVal::as_vec3), Some([0.0, 0.0, 0.0]));
        assert_eq!(parsed_out.get("safe_force_newtons").and_then(JsonVal::as_f64), Some(0.0));
    }
}
