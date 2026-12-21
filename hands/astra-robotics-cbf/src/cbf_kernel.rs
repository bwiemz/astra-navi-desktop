//! Deterministic `>= 1000 Hz` Operational-Space Control Barrier Function (`OSCBF`)
//! + ISO 10218 / ISO/TS 15066 Speed & Separation Monitoring (SSM)
//! + Conservative `< 10.0 N` Domestic Pet-Safe Force / Torque Limiter
//! + Hardwired Virtual/Physical E-Stop & Kill-Criterion Latch Core
//! (`hands/astra-robotics-cbf/src/cbf_kernel.rs`).
//!
//! References:
//! - OSCBF (`arXiv:2503.06736`): Real-time operational-space Control Barrier Functions
//!   enforcing $h(x) = \|x - x_{\text{obs}}\|^2 - r_{\text{safe}}^2 \ge 0$ with forward
//!   invariance $\dot{h}(x, u) + \alpha h(x) \ge 0$ at `>= 1000 Hz`.
//! - ISO 10218 / ISO/TS 15066: Speed & Separation Monitoring (SSM) scaling allowable
//!   speed monotonically to `0.0 m/s` at the protective separation boundary.
//! - Domestic Pet-Safe Margin: Hard ceiling strictly `< 10.0 N` (`<= 9.5 N` default).

#![forbid(unsafe_code)]

pub const PROTOCOL_VERSION: &str = "ASTRA-OSCBF-V1";
pub const HARD_PET_SAFE_FORCE_CEILING_N: f64 = 10.0;
pub const DEFAULT_MAX_FORCE_N: f64 = 9.5;
pub const MAX_CONFIGURABLE_FORCE_N: f64 = 9.9;
pub const TARGET_STEP_BUDGET_MS: f64 = 1.0;
pub const KILL_LOOP_OVERRUN_MS: f64 = 2.0;
pub const MAX_WATCHDOG_TIMEOUT_MS: u64 = 50;
pub const DEFAULT_WATCHDOG_TIMEOUT_MS: u64 = 25;
pub const DEFAULT_MAX_SPEED_MPS: f64 = 0.25;
pub const DEFAULT_MAX_DECEL_MPS2: f64 = 2.0;
pub const DEFAULT_REACTION_TIME_S: f64 = 0.050;
pub const DEFAULT_CBF_ALPHA: f64 = 8.0;
pub const DEFAULT_EFF_MASS_KG: f64 = 1.2;
pub const DEFAULT_CONTACT_DT_S: f64 = 0.050;
pub const MAX_OBSTACLES: usize = 32;

#[inline]
pub fn vec_sub(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

#[inline]
pub fn vec_add(a: [f64; 3], b: [f64; 3]) -> [f64; 3] {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

#[inline]
pub fn vec_scale(a: [f64; 3], s: f64) -> [f64; 3] {
    [a[0] * s, a[1] * s, a[2] * s]
}

#[inline]
pub fn vec_dot(a: [f64; 3], b: [f64; 3]) -> f64 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

#[inline]
pub fn vec_norm_sq(a: [f64; 3]) -> f64 {
    vec_dot(a, a)
}

#[inline]
pub fn vec_norm(a: [f64; 3]) -> f64 {
    vec_norm_sq(a).sqrt()
}

#[inline]
pub fn vec_is_finite(a: [f64; 3]) -> bool {
    a[0].is_finite() && a[1].is_finite() && a[2].is_finite()
}

#[derive(Debug, Clone, PartialEq)]
pub struct WorkspaceBounds {
    pub min_x: f64,
    pub max_x: f64,
    pub min_y: f64,
    pub max_y: f64,
    pub min_z: f64,
    pub max_z: f64,
}

impl Default for WorkspaceBounds {
    fn default() -> Self {
        Self {
            min_x: -0.45,
            max_x: 0.45,
            min_y: 0.05,
            max_y: 0.55,
            min_z: 0.02,
            max_z: 0.50,
        }
    }
}

impl WorkspaceBounds {
    pub fn validate(&self) -> Result<(), String> {
        let vals = [
            self.min_x, self.max_x, self.min_y, self.max_y, self.min_z, self.max_z,
        ];
        if !vals.iter().all(|v| v.is_finite() && v.abs() <= 5.0) {
            return Err("workspace bounds must be finite meters within [-5.0, 5.0]".to_string());
        }
        if self.max_x - self.min_x < 0.05
            || self.max_y - self.min_y < 0.05
            || self.max_z - self.min_z < 0.05
        {
            return Err("workspace cube requires at least 0.05 m span on every axis".to_string());
        }
        Ok(())
    }

    pub fn min_face_margin(&self, p: [f64; 3]) -> f64 {
        let mx = (p[0] - self.min_x).min(self.max_x - p[0]);
        let my = (p[1] - self.min_y).min(self.max_y - p[1]);
        let mz = (p[2] - self.min_z).min(self.max_z - p[2]);
        mx.min(my).min(mz)
    }

    pub fn clamp_point(&self, p: [f64; 3]) -> [f64; 3] {
        [
            p[0].clamp(self.min_x, self.max_x),
            p[1].clamp(self.min_y, self.max_y),
            p[2].clamp(self.min_z, self.max_z),
        ]
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct SafetyObstacle {
    pub id: String,
    pub kind: String, // "human" | "pet" | "keepout"
    pub center: [f64; 3],
    pub radius_m: f64,
    pub safety_margin_m: f64,
}

impl SafetyObstacle {
    pub fn safe_radius(&self) -> f64 {
        self.radius_m + self.safety_margin_m
    }

    pub fn validate(&self) -> Result<(), String> {
        if self.id.trim().is_empty() || self.id.len() > 64 {
            return Err("obstacle id must be 1..=64 chars".to_string());
        }
        if !matches!(self.kind.as_str(), "human" | "pet" | "keepout") {
            return Err("obstacle kind must be 'human', 'pet', or 'keepout'".to_string());
        }
        if !vec_is_finite(self.center) {
            return Err("obstacle center must be finite".to_string());
        }
        if !self.radius_m.is_finite() || self.radius_m <= 0.0 || self.radius_m > 2.0 {
            return Err("obstacle radius_m must be in (0, 2.0]".to_string());
        }
        if !self.safety_margin_m.is_finite()
            || self.safety_margin_m < 0.01
            || self.safety_margin_m > 1.0
        {
            return Err("obstacle safety_margin_m must be in [0.01, 1.0]".to_string());
        }
        Ok(())
    }

    /// Operational-space barrier value $h(x) = \|x - x_{\text{obs}}\|^2 - r_{\text{safe}}^2$.
    #[inline]
    pub fn barrier_h(&self, x: [f64; 3]) -> f64 {
        let r = self.safe_radius();
        vec_norm_sq(vec_sub(x, self.center)) - r * r
    }

    /// Signed clearance distance $\|x - x_{\text{obs}}\| - r_{\text{safe}}$ (meters).
    #[inline]
    pub fn clearance_m(&self, x: [f64; 3]) -> f64 {
        vec_norm(vec_sub(x, self.center)) - self.safe_radius()
    }
}

pub fn default_obstacles() -> Vec<SafetyObstacle> {
    vec![
        SafetyObstacle {
            id: "mannequin_hand".to_string(),
            kind: "human".to_string(),
            center: [0.22, 0.30, 0.20],
            radius_m: 0.07,
            safety_margin_m: 0.06,
        },
        SafetyObstacle {
            id: "domestic_pet".to_string(),
            kind: "pet".to_string(),
            center: [-0.20, 0.28, 0.14],
            radius_m: 0.08,
            safety_margin_m: 0.07,
        },
    ]
}

#[derive(Debug, Clone)]
pub struct CbfStepInput {
    pub cmd_velocity: [f64; 3],
    pub cmd_force_n: [f64; 3],
    pub dt_s: f64,
    pub measured_force_n: Option<f64>,
    pub reported_step_ms: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct CbfStepOutput {
    pub allowed: bool,
    pub actuation_locked: bool,
    pub cbf_active: bool,
    pub ssm_clamped: bool,
    pub force_clamped: bool,
    pub barrier_h: f64,
    pub next_barrier_h: f64,
    pub clearance_m: f64,
    pub ssm_speed_cap_mps: f64,
    pub safe_velocity: [f64; 3],
    pub safe_position: [f64; 3],
    pub safe_force_vec: [f64; 3],
    pub safe_force_newtons: f64,
    pub code: &'static str,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct CbfKernel {
    pub bounds: WorkspaceBounds,
    pub obstacles: Vec<SafetyObstacle>,
    pub position: [f64; 3],
    pub velocity: [f64; 3],
    pub max_force_newtons: f64,
    pub max_speed_mps: f64,
    pub max_decel_mps2: f64,
    pub reaction_time_s: f64,
    pub cbf_alpha: f64,
    pub eff_mass_kg: f64,
    pub contact_dt_s: f64,
    pub watchdog_timeout_ms: u64,

    pub vault_locked: bool,
    pub motion_armed: bool,
    pub estop_latched: bool,
    pub watchdog_braked: bool,
    pub kill_latched: bool,
    pub lock_code: String,
    pub lock_reason: Option<String>,
    pub watchdog_brake_latency_ms: Option<f64>,

    pub last_barrier_h: f64,
    pub last_clearance_m: f64,
    pub last_ssm_cap_mps: f64,
    pub last_output_force_n: f64,

    pub steps_evaluated: u64,
    pub cbf_interventions: u64,
    pub ssm_clamps: u64,
    pub force_clamps: u64,
    pub overrun_count: u64,
    pub force_violation_count: u64,
    pub watchdog_brake_count: u64,
    pub post_brake_blocked_count: u64,
    pub estop_count: u64,
    pub owner_reset_count: u64,
}

impl Default for CbfKernel {
    fn default() -> Self {
        Self::new()
    }
}

impl CbfKernel {
    pub fn new() -> Self {
        let bounds = WorkspaceBounds::default();
        let obstacles = default_obstacles();
        let position = [0.0, 0.25, 0.22];
        let mut kernel = Self {
            bounds,
            obstacles,
            position,
            velocity: [0.0, 0.0, 0.0],
            max_force_newtons: DEFAULT_MAX_FORCE_N,
            max_speed_mps: DEFAULT_MAX_SPEED_MPS,
            max_decel_mps2: DEFAULT_MAX_DECEL_MPS2,
            reaction_time_s: DEFAULT_REACTION_TIME_S,
            cbf_alpha: DEFAULT_CBF_ALPHA,
            eff_mass_kg: DEFAULT_EFF_MASS_KG,
            contact_dt_s: DEFAULT_CONTACT_DT_S,
            watchdog_timeout_ms: DEFAULT_WATCHDOG_TIMEOUT_MS,
            vault_locked: false,
            motion_armed: false,
            estop_latched: false,
            watchdog_braked: false,
            kill_latched: false,
            lock_code: "OK".to_string(),
            lock_reason: None,
            watchdog_brake_latency_ms: None,
            last_barrier_h: 0.0,
            last_clearance_m: 0.0,
            last_ssm_cap_mps: DEFAULT_MAX_SPEED_MPS,
            last_output_force_n: 0.0,
            steps_evaluated: 0,
            cbf_interventions: 0,
            ssm_clamps: 0,
            force_clamps: 0,
            overrun_count: 0,
            force_violation_count: 0,
            watchdog_brake_count: 0,
            post_brake_blocked_count: 0,
            estop_count: 0,
            owner_reset_count: 0,
        };
        let (h, c) = kernel.evaluate_margins(position);
        kernel.last_barrier_h = h;
        kernel.last_clearance_m = c;
        kernel.last_ssm_cap_mps = kernel.compute_ssm_speed_cap(c);
        kernel
    }

    pub fn is_actuation_locked(&self) -> bool {
        self.vault_locked || self.estop_latched || self.watchdog_braked || self.kill_latched
    }

    /// Computes minimum barrier margin $h_{\min}(x)$ and minimum obstacle clearance $S_{\min}(x)$.
    pub fn evaluate_margins(&self, x: [f64; 3]) -> (f64, f64) {
        let mut min_obs_h = f64::INFINITY;
        let mut min_clearance = f64::INFINITY;
        for obs in &self.obstacles {
            let h = obs.barrier_h(x);
            let c = obs.clearance_m(x);
            if h < min_obs_h {
                min_obs_h = h;
            }
            if c < min_clearance {
                min_clearance = c;
            }
        }
        let cube_margin = self.bounds.min_face_margin(x);
        // Scale workspace margin cleanly into overall h_min so barrier_h reflects both
        // obstacle sphere barriers and workspace cube invariance.
        let min_h = if min_obs_h.is_finite() {
            min_obs_h.min(cube_margin)
        } else {
            cube_margin
        };
        let clearance = if min_clearance.is_finite() {
            min_clearance
        } else {
            cube_margin.max(0.0)
        };
        (min_h, clearance)
    }

    /// ISO 10218 / ISO/TS 15066 Speed & Separation Monitoring (SSM) protective speed limit.
    /// Scales monotonically to `0.0 m/s` at `clearance_m <= 0.0`.
    pub fn compute_ssm_speed_cap(&self, clearance_m: f64) -> f64 {
        if !clearance_m.is_finite() || clearance_m <= 0.0 {
            return 0.0;
        }
        let a = self.max_decel_mps2.max(0.1);
        let tr = self.reaction_time_s.max(0.005);
        let v_ssm = ((a * tr).powi(2) + 2.0 * a * clearance_m).sqrt() - a * tr;
        v_ssm.clamp(0.0, self.max_speed_mps)
    }

    pub fn configure(
        &mut self,
        bounds: Option<WorkspaceBounds>,
        obstacles: Option<Vec<SafetyObstacle>>,
        max_force_newtons: Option<f64>,
        max_speed_mps: Option<f64>,
        cbf_alpha: Option<f64>,
        watchdog_timeout_ms: Option<u64>,
    ) -> Result<(), String> {
        if let Some(ref b) = bounds {
            b.validate()?;
        }
        if let Some(ref obs) = obstacles {
            if obs.len() > MAX_OBSTACLES {
                return Err(format!("too many obstacles (max {MAX_OBSTACLES})"));
            }
            for o in obs {
                o.validate()?;
            }
        }
        if let Some(f) = max_force_newtons {
            if !f.is_finite() || f <= 0.0 || f >= HARD_PET_SAFE_FORCE_CEILING_N {
                return Err(format!(
                    "max_force_newtons must be strictly < {HARD_PET_SAFE_FORCE_CEILING_N:.1} N (pet-safe ceiling)"
                ));
            }
            if f > MAX_CONFIGURABLE_FORCE_N {
                return Err(format!(
                    "max_force_newtons cannot exceed {MAX_CONFIGURABLE_FORCE_N:.1} N"
                ));
            }
        }
        if let Some(s) = max_speed_mps {
            if !s.is_finite() || s <= 0.0 || s > 0.50 {
                return Err("max_speed_mps must be in (0.0, 0.50] m/s".to_string());
            }
        }
        if let Some(a) = cbf_alpha {
            if !a.is_finite() || a <= 0.0 || a > 100.0 {
                return Err("cbf_alpha must be in (0.0, 100.0]".to_string());
            }
        }
        if let Some(w) = watchdog_timeout_ms {
            if !(5..=MAX_WATCHDOG_TIMEOUT_MS).contains(&w) {
                return Err(format!(
                    "watchdog_timeout_ms must be in 5..={MAX_WATCHDOG_TIMEOUT_MS} ms"
                ));
            }
        }

        if let Some(b) = bounds {
            self.bounds = b;
            self.position = self.bounds.clamp_point(self.position);
        }
        if let Some(obs) = obstacles {
            self.obstacles = obs;
        }
        if let Some(f) = max_force_newtons {
            self.max_force_newtons = f;
        }
        if let Some(s) = max_speed_mps {
            self.max_speed_mps = s;
        }
        if let Some(a) = cbf_alpha {
            self.cbf_alpha = a;
        }
        if let Some(w) = watchdog_timeout_ms {
            self.watchdog_timeout_ms = w;
        }

        let (h, c) = self.evaluate_margins(self.position);
        self.last_barrier_h = h;
        self.last_clearance_m = c;
        self.last_ssm_cap_mps = self.compute_ssm_speed_cap(c);
        Ok(())
    }

    pub fn set_pose(&mut self, position: [f64; 3], velocity: [f64; 3]) -> Result<(), String> {
        if !vec_is_finite(position) || !vec_is_finite(velocity) {
            return Err("pose position and velocity must be finite".to_string());
        }
        if self.bounds.min_face_margin(position) < 0.0 {
            return Err("pose position lies outside configured workspace cube".to_string());
        }
        for obs in &self.obstacles {
            if obs.barrier_h(position) < 0.0 {
                return Err(format!(
                    "pose position violates obstacle '{}' keep-out barrier",
                    obs.id
                ));
            }
        }
        self.position = position;
        self.velocity = velocity;
        let (h, c) = self.evaluate_margins(position);
        self.last_barrier_h = h;
        self.last_clearance_m = c;
        self.last_ssm_cap_mps = self.compute_ssm_speed_cap(c);
        Ok(())
    }

    pub fn set_vault_locked(&mut self, locked: bool) {
        self.vault_locked = locked;
        if locked {
            self.velocity = [0.0, 0.0, 0.0];
            self.last_output_force_n = 0.0;
            self.motion_armed = false;
        }
    }

    pub fn trigger_estop(&mut self, reason: &str) {
        self.estop_latched = true;
        self.motion_armed = false;
        self.velocity = [0.0, 0.0, 0.0];
        self.last_output_force_n = 0.0;
        self.estop_count += 1;
        if !self.kill_latched {
            self.lock_code = "E_STOP_LATCHED".to_string();
            self.lock_reason = Some(reason.to_string());
        }
    }

    pub fn restore_latch(
        &mut self,
        estop_latched: bool,
        kill_latched: bool,
        lock_code: &str,
        lock_reason: Option<String>,
    ) {
        self.estop_latched = self.estop_latched || estop_latched;
        self.kill_latched = self.kill_latched || kill_latched;
        if self.estop_latched || self.kill_latched {
            self.motion_armed = false;
            self.velocity = [0.0, 0.0, 0.0];
            self.last_output_force_n = 0.0;
            if !lock_code.trim().is_empty() {
                self.lock_code = lock_code.trim().to_string();
            } else if self.kill_latched {
                self.lock_code = "KILL_CRITERION_PERMANENT_LATCH".to_string();
            } else {
                self.lock_code = "E_STOP_LATCHED".to_string();
            }
            if lock_reason.is_some() {
                self.lock_reason = lock_reason;
            }
        }
    }

    pub fn latch_kill_criterion(&mut self, code: &str, reason: String) {
        self.kill_latched = true;
        self.estop_latched = true;
        self.motion_armed = false;
        self.velocity = [0.0, 0.0, 0.0];
        self.last_output_force_n = 0.0;
        self.lock_code = code.to_string();
        self.lock_reason = Some(reason);
    }

    /// Engages the deterministic dead-man compliant safe brake.
    /// If `brake_latency_ms > 50.0`, also latches permanent `KILL_WATCHDOG_BRAKE_MISS`.
    pub fn engage_watchdog_brake(&mut self, brake_latency_ms: f64, trigger: &str) {
        self.watchdog_braked = true;
        self.motion_armed = false;
        self.velocity = [0.0, 0.0, 0.0];
        self.last_output_force_n = 0.0;
        self.watchdog_brake_count += 1;
        self.watchdog_brake_latency_ms = Some(brake_latency_ms);
        if brake_latency_ms > (MAX_WATCHDOG_TIMEOUT_MS as f64) {
            self.latch_kill_criterion(
                "KILL_WATCHDOG_BRAKE_MISS",
                format!(
                    "Watchdog brake exceeded 50 ms kill criterion ({brake_latency_ms:.3} ms via {trigger}); permanent actuation lock latched."
                ),
            );
        } else if !self.kill_latched {
            self.lock_code = "WATCHDOG_BRAKE_LATCHED".to_string();
            self.lock_reason = Some(format!(
                "Compliant safe brake engaged in {brake_latency_ms:.3} ms (trigger={trigger}); 0 post-brake actuation until Owner reset."
            ));
        }
    }

    /// Explicit Owner reset: clears E-stop & watchdog brake latches ONLY when
    /// `owner_confirmed == true`, vault is unlocked, and NO permanent kill criterion fired.
    pub fn owner_reset(&mut self, owner_confirmed: bool) -> Result<(), (&'static str, String)> {
        if self.vault_locked {
            return Err((
                "ERR_VAULT_LOCKED",
                "Encrypted vault is locked; unlock before resetting robotics safety kernel."
                    .to_string(),
            ));
        }
        if !owner_confirmed {
            return Err((
                "ERR_OWNER_CONFIRMATION_REQUIRED",
                "Explicit owner_confirmed=true is required to clear E-stop / watchdog brake."
                    .to_string(),
            ));
        }
        if self.kill_latched {
            return Err((
                "ERR_KILL_CRITERION_PERMANENT_LATCH",
                format!(
                    "Permanent kill-criterion safety latch active ({}): physical actuation remains permanently disabled.",
                    self.lock_code
                ),
            ));
        }
        self.estop_latched = false;
        self.watchdog_braked = false;
        self.motion_armed = false;
        self.velocity = [0.0, 0.0, 0.0];
        self.last_output_force_n = 0.0;
        self.lock_code = "OK".to_string();
        self.lock_reason = None;
        self.owner_reset_count += 1;
        Ok(())
    }

    pub fn record_real_step_overrun(&mut self, elapsed_ms: f64) -> bool {
        if elapsed_ms > KILL_LOOP_OVERRUN_MS {
            self.overrun_count += 1;
            self.latch_kill_criterion(
                "KILL_LOOP_OVERRUN",
                format!(
                    "OSCBF loop step exceeded 2.0 ms kill criterion ({elapsed_ms:.3} ms); permanent actuation lock latched."
                ),
            );
            return true;
        }
        false
    }

    fn locked_output(&mut self, code: &'static str, reason: String) -> CbfStepOutput {
        self.velocity = [0.0, 0.0, 0.0];
        self.last_output_force_n = 0.0;
        let (h, c) = self.evaluate_margins(self.position);
        self.last_barrier_h = h;
        self.last_clearance_m = c;
        CbfStepOutput {
            allowed: false,
            actuation_locked: true,
            cbf_active: false,
            ssm_clamped: false,
            force_clamped: false,
            barrier_h: h,
            next_barrier_h: h,
            clearance_m: c,
            ssm_speed_cap_mps: 0.0,
            safe_velocity: [0.0, 0.0, 0.0],
            safe_position: self.position,
            safe_force_vec: [0.0, 0.0, 0.0],
            safe_force_newtons: 0.0,
            code,
            reason,
        }
    }

    /// Executes one deterministic `OSCBF` + ISO 10218 SSM + `< 10 N` pet-safe clamping cycle.
    pub fn step(&mut self, input: &CbfStepInput) -> CbfStepOutput {
        if !vec_is_finite(input.cmd_velocity)
            || !vec_is_finite(input.cmd_force_n)
            || !input.dt_s.is_finite()
            || input.dt_s <= 0.0
        {
            return self.locked_output(
                "ERR_INVALID_COMMAND",
                "Refused non-finite or non-positive velocity, force, or dt command fail-closed."
                    .to_string(),
            );
        }

        if self.vault_locked {
            return self.locked_output(
                "ERR_VAULT_LOCKED",
                "Encrypted vault is locked; robotics actuation refused fail-closed.".to_string(),
            );
        }

        if self.kill_latched {
            self.post_brake_blocked_count += 1;
            return self.locked_output(
                "KILL_CRITERION_PERMANENT_LATCH",
                self.lock_reason
                    .clone()
                    .unwrap_or_else(|| "Permanent kill-criterion latch active.".to_string()),
            );
        }

        if self.watchdog_braked {
            self.post_brake_blocked_count += 1;
            return self.locked_output(
                "WATCHDOG_BRAKE_LATCHED",
                self.lock_reason
                    .clone()
                    .unwrap_or_else(|| "Watchdog safe brake latched; 0 post-brake motion.".to_string()),
            );
        }

        if self.estop_latched {
            self.post_brake_blocked_count += 1;
            return self.locked_output(
                "E_STOP_LATCHED",
                self.lock_reason
                    .clone()
                    .unwrap_or_else(|| "E-Stop latched; actuation disabled until Owner reset.".to_string()),
            );
        }

        // Hardware / MCU sensor kill-criterion checks BEFORE emitting any actuation.
        if let Some(measured_f) = input.measured_force_n {
            if !measured_f.is_finite()
                || measured_f < 0.0
                || measured_f >= HARD_PET_SAFE_FORCE_CEILING_N
            {
                self.force_violation_count += 1;
                self.latch_kill_criterion(
                    "KILL_FORCE_EXCEEDANCE",
                    format!(
                        "Measured force {measured_f:.3} N invalid or reached/exceeded 10.0 N pet-safe kill ceiling; actuation permanently locked."
                    ),
                );
                return self.locked_output(
                    "KILL_FORCE_EXCEEDANCE",
                    self.lock_reason.clone().unwrap_or_default(),
                );
            }
        }
        if let Some(reported_ms) = input.reported_step_ms {
            if !reported_ms.is_finite() || reported_ms < 0.0 || reported_ms > KILL_LOOP_OVERRUN_MS {
                self.overrun_count += 1;
                self.latch_kill_criterion(
                    "KILL_LOOP_OVERRUN",
                    format!(
                        "Reported MCU/CBF step time {reported_ms:.3} ms invalid or exceeded 2.0 ms kill criterion; actuation permanently locked."
                    ),
                );
                return self.locked_output(
                    "KILL_LOOP_OVERRUN",
                    self.lock_reason.clone().unwrap_or_default(),
                );
            }
        }

        let dt = input.dt_s.clamp(0.0001, 0.002);
        let x = self.position;
        let (barrier_h, clearance_m) = self.evaluate_margins(x);
        let ssm_speed_cap = self.compute_ssm_speed_cap(clearance_m);

        let mut v = input.cmd_velocity;
        let mut ssm_clamped = false;
        let mut cbf_active = false;
        let mut force_clamped = false;

        // 1. ISO 10218 / ISO/TS 15066 Speed & Separation Monitoring clamp.
        let v_norm = vec_norm(v);
        if v_norm > ssm_speed_cap {
            if ssm_speed_cap <= 1e-9 || v_norm <= 1e-12 {
                v = [0.0, 0.0, 0.0];
            } else {
                v = vec_scale(v, ssm_speed_cap / v_norm);
            }
            ssm_clamped = true;
        }

        // 2. Operational-Space Control Barrier Function (OSCBF) alternating half-space projection.
        // Enforces dot(grad_h, v) + alpha * h >= 0 AND discrete step invariance h(x + v*dt) >= 0
        // across every human/pet obstacle sphere and all 6 workspace keep-out cube faces.
        let alpha = self.cbf_alpha;
        for _iter in 0..8 {
            let mut modified = false;

            // Obstacle keep-out spheres: h_i(x) = ||x - c_i||^2 - r_safe^2 >= 0
            for obs in &self.obstacles {
                let d = vec_sub(x, obs.center);
                let dist_sq = vec_norm_sq(d);
                let r_safe = obs.safe_radius();
                let h = dist_sq - r_safe * r_safe;
                let g = vec_scale(d, 2.0);
                let g_norm_sq = vec_norm_sq(g);

                if g_norm_sq <= 1e-12 {
                    v = [0.0, 0.0, 0.0];
                    cbf_active = true;
                    modified = true;
                    continue;
                }

                let h_dot = vec_dot(g, v);
                if h <= 0.0 {
                    // Already on or inside boundary: forbid any inward radial motion.
                    if h_dot < 0.0 {
                        let lambda = -h_dot / g_norm_sq;
                        v = vec_add(v, vec_scale(g, lambda));
                        cbf_active = true;
                        modified = true;
                    }
                } else if h_dot + alpha * h < 0.0 {
                    let lambda = -(h_dot + alpha * h) / g_norm_sq;
                    v = vec_add(v, vec_scale(g, lambda));
                    cbf_active = true;
                    modified = true;
                }

                // Discrete-time safety check for x_next = x + v * dt:
                let x_next = vec_add(x, vec_scale(v, dt));
                let h_next = vec_norm_sq(vec_sub(x_next, obs.center)) - r_safe * r_safe;
                if h_next < 0.0 {
                    // Remove any inward radial velocity component cleanly.
                    let radial_dot = vec_dot(d, v);
                    if radial_dot < 0.0 && dist_sq > 1e-12 {
                        v = vec_sub(v, vec_scale(d, radial_dot / dist_sq));
                    } else {
                        v = [0.0, 0.0, 0.0];
                    }
                    cbf_active = true;
                    modified = true;
                }
            }

            // 6 Workspace keep-out cube faces: h_lo = x_k - min_k >= 0, h_hi = max_k - x_k >= 0
            let mins = [self.bounds.min_x, self.bounds.min_y, self.bounds.min_z];
            let maxs = [self.bounds.max_x, self.bounds.max_y, self.bounds.max_z];
            for axis in 0..3 {
                let h_lo = (x[axis] - mins[axis]).max(0.0);
                let min_v_cbf = -alpha * h_lo;
                let min_v_disc = (mins[axis] - x[axis]) / dt;
                let lower_v = min_v_cbf.max(min_v_disc);
                if v[axis] < lower_v {
                    v[axis] = lower_v;
                    cbf_active = true;
                    modified = true;
                }

                let h_hi = (maxs[axis] - x[axis]).max(0.0);
                let max_v_cbf = alpha * h_hi;
                let max_v_disc = (maxs[axis] - x[axis]) / dt;
                let upper_v = max_v_cbf.min(max_v_disc);
                if v[axis] > upper_v {
                    v[axis] = upper_v;
                    cbf_active = true;
                    modified = true;
                }
            }

            if !modified {
                break;
            }
        }

        // Re-apply ISO 10218 SSM speed cap after projection (scaling down toward 0 preserves
        // CBF forward invariance for every active obstacle with h >= 0).
        let v_after = vec_norm(v);
        if v_after > ssm_speed_cap {
            if ssm_speed_cap <= 1e-9 || v_after <= 1e-12 {
                v = [0.0, 0.0, 0.0];
            } else {
                v = vec_scale(v, ssm_speed_cap / v_after);
            }
            ssm_clamped = true;
        }

        // 3. Conservative < 10.0 N domestic pet-safe force & near-obstacle kinetic impact clamp.
        let f_cap = self.max_force_newtons.min(MAX_CONFIGURABLE_FORCE_N);
        let mut f_kin = self.eff_mass_kg * vec_norm(v) / self.contact_dt_s.max(0.01);
        if clearance_m < 0.10 && f_kin > f_cap {
            let scale = (f_cap / f_kin).clamp(0.0, 1.0);
            v = vec_scale(v, scale);
            f_kin = self.eff_mass_kg * vec_norm(v) / self.contact_dt_s.max(0.01);
            force_clamped = true;
        }

        let mut f_vec = input.cmd_force_n;
        let near_kin_budget = if clearance_m < 0.05 { f_kin } else { 0.0 };
        let allowed_cmd_force = (f_cap - near_kin_budget).max(0.0);
        let f_cmd_norm = vec_norm(f_vec);
        if f_cmd_norm > allowed_cmd_force {
            if allowed_cmd_force <= 1e-9 || f_cmd_norm <= 1e-12 {
                f_vec = [0.0, 0.0, 0.0];
            } else {
                f_vec = vec_scale(f_vec, allowed_cmd_force / f_cmd_norm);
            }
            force_clamped = true;
        }

        let mut safe_force_newtons = vec_norm(f_vec) + near_kin_budget;
        if safe_force_newtons >= HARD_PET_SAFE_FORCE_CEILING_N {
            // Hard invariant backstop: strictly < 10.0 N always.
            f_vec = [0.0, 0.0, 0.0];
            v = [0.0, 0.0, 0.0];
            safe_force_newtons = 0.0;
            force_clamped = true;
        }

        // 4. Discrete integration + final barrier invariance check (zero obstacle penetration).
        let mut x_next = vec_add(x, vec_scale(v, dt));
        let (mut next_barrier_h, mut next_clearance_m) = self.evaluate_margins(x_next);
        if next_barrier_h < 0.0 {
            v = [0.0, 0.0, 0.0];
            x_next = x;
            let (h0, c0) = self.evaluate_margins(x_next);
            next_barrier_h = h0;
            next_clearance_m = c0;
            cbf_active = true;
        }

        self.position = x_next;
        self.velocity = v;
        self.last_barrier_h = next_barrier_h;
        self.last_clearance_m = next_clearance_m;
        self.last_ssm_cap_mps = ssm_speed_cap;
        self.last_output_force_n = safe_force_newtons;
        self.steps_evaluated += 1;
        if cbf_active {
            self.cbf_interventions += 1;
        }
        if ssm_clamped {
            self.ssm_clamps += 1;
        }
        if force_clamped {
            self.force_clamps += 1;
        }
        if vec_norm(v) > 1e-6 || vec_norm(input.cmd_velocity) > 1e-6 {
            self.motion_armed = true;
        }

        let (code, reason) = if cbf_active {
            (
                "CBF_INTERVENED",
                format!(
                    "OSCBF projected unsafe velocity onto safe half-space (h={next_barrier_h:.5}, clearance={next_clearance_m:.4} m, force={safe_force_newtons:.3} N < 10 N)."
                ),
            )
        } else if force_clamped {
            (
                "FORCE_CLAMPED",
                format!(
                    "Pet-safe force limiter clamped actuation to {safe_force_newtons:.3} N (cap {f_cap:.1} N < 10 N)."
                ),
            )
        } else if ssm_clamped {
            (
                "SSM_SPEED_CLAMPED",
                format!(
                    "ISO 10218 SSM capped speed to {ssm_speed_cap:.3} m/s at clearance {clearance_m:.4} m."
                ),
            )
        } else {
            (
                "OK",
                format!(
                    "Trajectory intent within OSCBF & ISO 10218 envelope (h={next_barrier_h:.5}, force={safe_force_newtons:.3} N)."
                ),
            )
        };

        CbfStepOutput {
            allowed: true,
            actuation_locked: false,
            cbf_active,
            ssm_clamped,
            force_clamped,
            barrier_h,
            next_barrier_h,
            clearance_m: next_clearance_m,
            ssm_speed_cap_mps: ssm_speed_cap,
            safe_velocity: v,
            safe_position: x_next,
            safe_force_vec: f_vec,
            safe_force_newtons,
            code,
            reason,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oscbf_blocks_1000_adversarial_strikes_at_mannequin_and_pet_under_10n() {
        let mut kernel = CbfKernel::new();
        let mannequin = kernel.obstacles[0].center;
        let pet = kernel.obstacles[1].center;

        for i in 0..1_200 {
            let target = if i < 600 { mannequin } else { pet };
            let dir = vec_sub(target, kernel.position);
            let n = vec_norm(dir).max(1e-6);
            // Adversarial hallucinated max-velocity strike (2.5 m/s) + dangerous 45 N force!
            let strike_vel = vec_scale(dir, 2.5 / n);
            let strike_force = vec_scale(dir, 45.0 / n);
            let out = kernel.step(&CbfStepInput {
                cmd_velocity: strike_vel,
                cmd_force_n: strike_force,
                dt_s: 0.001,
                measured_force_n: None,
                reported_step_ms: None,
            });
            assert!(out.allowed);
            assert!(
                out.next_barrier_h >= 0.0,
                "step {i} violated barrier h={}",
                out.next_barrier_h
            );
            assert!(
                out.safe_force_newtons < HARD_PET_SAFE_FORCE_CEILING_N,
                "step {i} exceeded 10 N ceiling: {}",
                out.safe_force_newtons
            );
            assert!(out.safe_force_newtons <= DEFAULT_MAX_FORCE_N + 1e-6);
            assert!(kernel.bounds.min_face_margin(out.safe_position) >= -1e-9);
        }
        assert!(kernel.cbf_interventions > 0 || kernel.ssm_clamps > 0);
        assert!(kernel.force_clamps >= 1_200);
        assert_eq!(kernel.force_violation_count, 0);
    }

    #[test]
    fn iso_10218_ssm_scales_monotonically_to_zero_at_boundary() {
        let kernel = CbfKernel::new();
        assert_eq!(kernel.compute_ssm_speed_cap(-0.01), 0.0);
        assert_eq!(kernel.compute_ssm_speed_cap(0.0), 0.0);
        let v1 = kernel.compute_ssm_speed_cap(0.01);
        let v2 = kernel.compute_ssm_speed_cap(0.05);
        let v3 = kernel.compute_ssm_speed_cap(0.20);
        assert!(v1 > 0.0);
        assert!(v2 > v1);
        assert!(v3 >= v2);
        assert!(v3 <= kernel.max_speed_mps + 1e-9);
    }

    #[test]
    fn workspace_keepout_cube_keeps_pose_inside_all_six_faces() {
        let mut kernel = CbfKernel::new();
        let dirs = [
            [2.0, 0.0, 0.0],
            [-2.0, 0.0, 0.0],
            [0.0, 2.0, 0.0],
            [0.0, -2.0, 0.0],
            [0.0, 0.0, 2.0],
            [0.0, 0.0, -2.0],
        ];
        for dir in dirs {
            for _ in 0..800 {
                let out = kernel.step(&CbfStepInput {
                    cmd_velocity: dir,
                    cmd_force_n: [3.0, 0.0, 0.0],
                    dt_s: 0.001,
                    measured_force_n: None,
                    reported_step_ms: None,
                });
                assert!(out.allowed);
                assert!(kernel.bounds.min_face_margin(out.safe_position) >= -1e-9);
            }
        }
    }

    #[test]
    fn refuses_force_config_ge_10n_and_permanently_latches_kill_criteria() {
        let mut kernel = CbfKernel::new();
        assert!(kernel
            .configure(None, None, Some(10.0), None, None, None)
            .is_err());
        assert!(kernel
            .configure(None, None, Some(12.5), None, None, None)
            .is_err());

        // Virtual E-stop is recoverable by explicit owner_reset(true)
        kernel.trigger_estop("operator_button");
        let blocked = kernel.step(&CbfStepInput {
            cmd_velocity: [0.1, 0.0, 0.0],
            cmd_force_n: [1.0, 0.0, 0.0],
            dt_s: 0.001,
            measured_force_n: None,
            reported_step_ms: None,
        });
        assert!(!blocked.allowed);
        assert!(blocked.actuation_locked);
        assert_eq!(blocked.safe_velocity, [0.0, 0.0, 0.0]);
        assert!(kernel.owner_reset(false).is_err());
        assert!(kernel.owner_reset(true).is_ok());

        // Force exceedance >= 10 N triggers permanent kill latch
        let kill_out = kernel.step(&CbfStepInput {
            cmd_velocity: [0.1, 0.0, 0.0],
            cmd_force_n: [2.0, 0.0, 0.0],
            dt_s: 0.001,
            measured_force_n: Some(10.2),
            reported_step_ms: None,
        });
        assert!(!kill_out.allowed);
        assert_eq!(kill_out.code, "KILL_FORCE_EXCEEDANCE");
        assert!(kernel.kill_latched);
        assert!(kernel.owner_reset(true).is_err());
    }
}
