//! Tier-A strictly declarative `ReflexGraph` JSON executor with:
//! - Hard structural caps (`rois <= 32`, `rules <= 64`, `states <= 16`)
//! - Strict rejection of `NaN`/`Infinity` and zero arbitrary code execution
//! - ROI feature extraction from raw RGB/RGBA/Luma frames OR structured ROI feature vectors
//! - Deterministic priority FSM rules with per-rule cooldowns
//! - Pre-commit 64-bit ROI hash verification (`pre_commit_roi_hash_matches`)
//! - Atomic lock-free live `TunableParams` updates (`AtomicU32` f32 bits / `AtomicBool`)
//! - Action DSL (`N`, `L`, `R`, `U`, `D`, `J`, `A`, `C x y`, `H k ms`, `ABORT_MODAL`)

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::ort_dynamic::Detection;
use crate::shm::{
    ACTION_CODE_ABORT_MODAL, ACTION_CODE_ATTACK, ACTION_CODE_CLICK, ACTION_CODE_DOWN,
    ACTION_CODE_HOLD, ACTION_CODE_JUMP, ACTION_CODE_LEFT, ACTION_CODE_NOOP, ACTION_CODE_RIGHT,
    ACTION_CODE_UP,
};

pub use crate::shm::pre_commit_roi_hash_matches;

pub const MAX_ROIS: usize = 32;
pub const MAX_RULES: usize = 64;
pub const MAX_STATES: usize = 16;

#[derive(Debug, Error)]
pub enum ReflexGraphError {
    #[error("JSON parse error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("too many ROIs ({count} > max {MAX_ROIS})")]
    TooManyRois { count: usize },
    #[error("too many rules ({count} > max {MAX_RULES})")]
    TooManyRules { count: usize },
    #[error("too many FSM states ({count} > max {MAX_STATES})")]
    TooManyStates { count: usize },
    #[error("non-finite float rejected in field '{field}'")]
    NonFiniteFloat { field: String },
    #[error("invalid ROI '{id}': {reason}")]
    InvalidRoi { id: String, reason: String },
    #[error("invalid rule '{id}': {reason}")]
    InvalidRule { id: String, reason: String },
    #[error("initial_state '{0}' is not declared in states")]
    UnknownInitialState(String),
    #[error("invalid frame dimensions/buffer: {0}")]
    InvalidFrame(String),
    #[error("invalid action DSL string: '{0}'")]
    InvalidActionDsl(String),
}

/// Action DSL emitted by Tier-A and Tier-B reflex controllers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "UPPERCASE")]
pub enum ActionDsl {
    #[serde(rename = "N")]
    N,
    #[serde(rename = "L")]
    L,
    #[serde(rename = "R")]
    R,
    #[serde(rename = "U")]
    U,
    #[serde(rename = "D")]
    D,
    #[serde(rename = "J")]
    J,
    #[serde(rename = "A")]
    A,
    #[serde(rename = "C")]
    C { x: f32, y: f32 },
    #[serde(rename = "H")]
    H { key: String, ms: u32 },
    #[serde(rename = "ABORT_MODAL")]
    AbortModal,
}

impl ActionDsl {
    pub fn validate(&self) -> Result<(), ReflexGraphError> {
        match self {
            ActionDsl::C { x, y } => {
                if !x.is_finite() || !y.is_finite() {
                    return Err(ReflexGraphError::NonFiniteFloat {
                        field: "action.C".to_string(),
                    });
                }
                Ok(())
            }
            ActionDsl::H { key, ms } => {
                if key.is_empty() || key.len() > 16 || key.chars().any(|c| c.is_whitespace()) {
                    return Err(ReflexGraphError::InvalidActionDsl(format!(
                        "invalid hold key '{key}'"
                    )));
                }
                if *ms == 0 || *ms > 10_000 {
                    return Err(ReflexGraphError::InvalidActionDsl(format!(
                        "invalid hold duration {ms}ms"
                    )));
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }

    pub fn to_dsl_string(&self) -> String {
        match self {
            ActionDsl::N => "N".to_string(),
            ActionDsl::L => "L".to_string(),
            ActionDsl::R => "R".to_string(),
            ActionDsl::U => "U".to_string(),
            ActionDsl::D => "D".to_string(),
            ActionDsl::J => "J".to_string(),
            ActionDsl::A => "A".to_string(),
            ActionDsl::C { x, y } => format!("C {x:.4} {y:.4}"),
            ActionDsl::H { key, ms } => format!("H {key} {ms}"),
            ActionDsl::AbortModal => "ABORT_MODAL".to_string(),
        }
    }

    pub fn from_dsl_str(raw: &str) -> Result<Self, ReflexGraphError> {
        let trimmed = raw.trim();
        let parts: Vec<&str> = trimmed.split_whitespace().collect();
        match parts.as_slice() {
            ["N"] => Ok(ActionDsl::N),
            ["L"] => Ok(ActionDsl::L),
            ["R"] => Ok(ActionDsl::R),
            ["U"] => Ok(ActionDsl::U),
            ["D"] => Ok(ActionDsl::D),
            ["J"] => Ok(ActionDsl::J),
            ["A"] => Ok(ActionDsl::A),
            ["ABORT_MODAL"] => Ok(ActionDsl::AbortModal),
            ["C", xs, ys] => {
                let x: f32 = xs
                    .parse()
                    .map_err(|_| ReflexGraphError::InvalidActionDsl(trimmed.to_string()))?;
                let y: f32 = ys
                    .parse()
                    .map_err(|_| ReflexGraphError::InvalidActionDsl(trimmed.to_string()))?;
                let act = ActionDsl::C { x, y };
                act.validate()?;
                Ok(act)
            }
            ["H", k, ms_s] => {
                let ms: u32 = ms_s
                    .parse()
                    .map_err(|_| ReflexGraphError::InvalidActionDsl(trimmed.to_string()))?;
                let act = ActionDsl::H {
                    key: (*k).to_string(),
                    ms,
                };
                act.validate()?;
                Ok(act)
            }
            _ => Err(ReflexGraphError::InvalidActionDsl(trimmed.to_string())),
        }
    }

    pub fn to_action_code(&self) -> u32 {
        match self {
            ActionDsl::N => ACTION_CODE_NOOP,
            ActionDsl::L => ACTION_CODE_LEFT,
            ActionDsl::R => ACTION_CODE_RIGHT,
            ActionDsl::U => ACTION_CODE_UP,
            ActionDsl::D => ACTION_CODE_DOWN,
            ActionDsl::J => ACTION_CODE_JUMP,
            ActionDsl::A => ACTION_CODE_ATTACK,
            ActionDsl::C { .. } => ACTION_CODE_CLICK,
            ActionDsl::H { .. } => ACTION_CODE_HOLD,
            ActionDsl::AbortModal => ACTION_CODE_ABORT_MODAL,
        }
    }

    pub fn from_action_code(code: u32) -> Self {
        match code {
            ACTION_CODE_LEFT => ActionDsl::L,
            ACTION_CODE_RIGHT => ActionDsl::R,
            ACTION_CODE_UP => ActionDsl::U,
            ACTION_CODE_DOWN => ActionDsl::D,
            ACTION_CODE_JUMP => ActionDsl::J,
            ACTION_CODE_ATTACK => ActionDsl::A,
            ACTION_CODE_ABORT_MODAL => ActionDsl::AbortModal,
            _ => ActionDsl::N,
        }
    }
}

impl fmt::Display for ActionDsl {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_dsl_string())
    }
}

/// Snapshot of live S2-tunable reflex parameters.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct TunableParamsSnapshot {
    pub coin_bias: f32,
    pub safety_margin_px: f32,
    pub pause_on_popup: bool,
    pub lead_time_ms: f32,
    pub dodge_threshold_ttc_ms: f32,
    pub generation: u64,
}

impl Default for TunableParamsSnapshot {
    fn default() -> Self {
        Self {
            coin_bias: 0.5,
            safety_margin_px: 24.0,
            pause_on_popup: true,
            lead_time_ms: 45.0,
            dodge_threshold_ttc_ms: 260.0,
            generation: 0,
        }
    }
}

/// Partial update patch sent by S2 at 1–3 Hz.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct TunableParamsPatch {
    pub coin_bias: Option<f32>,
    pub safety_margin_px: Option<f32>,
    pub pause_on_popup: Option<bool>,
    pub lead_time_ms: Option<f32>,
    pub dodge_threshold_ttc_ms: Option<f32>,
}

/// Lock-free atomic live parameter bank (`AtomicU32` f32 bit-casting + `AtomicBool`).
/// Allows S2 to update reflex tuning parameters at 1–3 Hz without ever acquiring a lock
/// or pausing the S0 hot loop.
pub struct AtomicTunableParams {
    coin_bias_bits: AtomicU32,
    safety_margin_px_bits: AtomicU32,
    pause_on_popup: AtomicBool,
    lead_time_ms_bits: AtomicU32,
    dodge_threshold_ttc_ms_bits: AtomicU32,
    generation: AtomicU64,
}

impl Default for AtomicTunableParams {
    fn default() -> Self {
        Self::from_snapshot(TunableParamsSnapshot::default())
    }
}

impl AtomicTunableParams {
    pub fn from_snapshot(s: TunableParamsSnapshot) -> Self {
        Self {
            coin_bias_bits: AtomicU32::new(s.coin_bias.to_bits()),
            safety_margin_px_bits: AtomicU32::new(s.safety_margin_px.to_bits()),
            pause_on_popup: AtomicBool::new(s.pause_on_popup),
            lead_time_ms_bits: AtomicU32::new(s.lead_time_ms.to_bits()),
            dodge_threshold_ttc_ms_bits: AtomicU32::new(s.dodge_threshold_ttc_ms.to_bits()),
            generation: AtomicU64::new(s.generation),
        }
    }

    /// Lock-free read of current parameter snapshot.
    #[inline]
    pub fn snapshot(&self) -> TunableParamsSnapshot {
        let generation = self.generation.load(Ordering::Acquire);
        TunableParamsSnapshot {
            coin_bias: f32::from_bits(self.coin_bias_bits.load(Ordering::Relaxed)),
            safety_margin_px: f32::from_bits(self.safety_margin_px_bits.load(Ordering::Relaxed)),
            pause_on_popup: self.pause_on_popup.load(Ordering::Relaxed),
            lead_time_ms: f32::from_bits(self.lead_time_ms_bits.load(Ordering::Relaxed)),
            dodge_threshold_ttc_ms: f32::from_bits(
                self.dodge_threshold_ttc_ms_bits.load(Ordering::Relaxed),
            ),
            generation,
        }
    }

    /// Lock-free validated atomic update of one or more tunable parameters.
    pub fn apply_patch(
        &self,
        patch: &TunableParamsPatch,
    ) -> Result<TunableParamsSnapshot, ReflexGraphError> {
        if let Some(v) = patch.coin_bias
            && !v.is_finite()
        {
            return Err(ReflexGraphError::NonFiniteFloat {
                field: "coin_bias".to_string(),
            });
        }
        if let Some(v) = patch.safety_margin_px
            && (!v.is_finite() || v < 0.0)
        {
            return Err(ReflexGraphError::NonFiniteFloat {
                field: "safety_margin_px".to_string(),
            });
        }
        if let Some(v) = patch.lead_time_ms
            && (!v.is_finite() || v < 0.0)
        {
            return Err(ReflexGraphError::NonFiniteFloat {
                field: "lead_time_ms".to_string(),
            });
        }
        if let Some(v) = patch.dodge_threshold_ttc_ms
            && (!v.is_finite() || v < 0.0)
        {
            return Err(ReflexGraphError::NonFiniteFloat {
                field: "dodge_threshold_ttc_ms".to_string(),
            });
        }

        if let Some(v) = patch.coin_bias {
            self.coin_bias_bits
                .store(v.clamp(0.0, 1.0).to_bits(), Ordering::Relaxed);
        }
        if let Some(v) = patch.safety_margin_px {
            self.safety_margin_px_bits
                .store(v.to_bits(), Ordering::Relaxed);
        }
        if let Some(v) = patch.pause_on_popup {
            self.pause_on_popup.store(v, Ordering::Relaxed);
        }
        if let Some(v) = patch.lead_time_ms {
            self.lead_time_ms_bits.store(v.to_bits(), Ordering::Relaxed);
        }
        if let Some(v) = patch.dodge_threshold_ttc_ms {
            self.dodge_threshold_ttc_ms_bits
                .store(v.to_bits(), Ordering::Relaxed);
        }
        self.generation.fetch_add(1, Ordering::Release);
        Ok(self.snapshot())
    }
}

/// Declarative ROI rectangle in normalized `[0.0, 1.0]` image space.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoiSpec {
    pub id: String,
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
    #[serde(default)]
    pub target_rgb: Option<[u8; 3]>,
    #[serde(default = "default_color_tolerance")]
    pub color_tolerance: f32,
    #[serde(default = "default_luma_threshold")]
    pub occupancy_luma_threshold: f32,
}

fn default_color_tolerance() -> f32 {
    48.0
}

fn default_luma_threshold() -> f32 {
    0.55
}

/// Feature field selectable by a declarative `ReflexRule`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FeatureField {
    Occupancy,
    LumaMean,
    ColorMatch,
    FlowVy,
    TtcMs,
    DetectorClass,
    ModalAlert,
}

/// Declarative comparison operator (zero scripting).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CompareOp {
    Lt,
    Le,
    Gt,
    Ge,
    Eq,
    Ne,
}

/// Optional live tunable parameter binding overriding a rule's static threshold.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TunableThresholdRef {
    DodgeThresholdTtcMs,
    CoinBias,
    SafetyMarginPx,
    LeadTimeMs,
}

/// Single declarative rule in a `ReflexGraph`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReflexRule {
    pub id: String,
    pub priority: u32,
    #[serde(default)]
    pub when_state: Option<String>,
    pub roi_id: String,
    pub feature: FeatureField,
    pub op: CompareOp,
    #[serde(default)]
    pub threshold: f32,
    #[serde(default)]
    pub tunable_ref: Option<TunableThresholdRef>,
    #[serde(default)]
    pub cooldown_ms: u64,
    pub action: ActionDsl,
    #[serde(default)]
    pub next_state: Option<String>,
}

/// Strictly declarative Tier-A `ReflexGraph` specification.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReflexGraph {
    pub name: String,
    pub initial_state: String,
    pub states: Vec<String>,
    pub rois: Vec<RoiSpec>,
    pub rules: Vec<ReflexRule>,
}

impl ReflexGraph {
    /// Parses and validates a strictly declarative `ReflexGraph` JSON document.
    pub fn from_json_str(raw: &str) -> Result<Self, ReflexGraphError> {
        let graph: ReflexGraph = serde_json::from_str(raw)?;
        graph.validate()?;
        Ok(graph)
    }

    /// Validates all structural caps (`rois <= 32`, `rules <= 64`, `states <= 16`),
    /// finite-float invariants, and referential integrity.
    pub fn validate(&self) -> Result<(), ReflexGraphError> {
        if self.rois.len() > MAX_ROIS {
            return Err(ReflexGraphError::TooManyRois {
                count: self.rois.len(),
            });
        }
        if self.rules.len() > MAX_RULES {
            return Err(ReflexGraphError::TooManyRules {
                count: self.rules.len(),
            });
        }
        if self.states.is_empty() || self.states.len() > MAX_STATES {
            return Err(ReflexGraphError::TooManyStates {
                count: self.states.len(),
            });
        }
        if !self.states.iter().any(|s| s == &self.initial_state) {
            return Err(ReflexGraphError::UnknownInitialState(
                self.initial_state.clone(),
            ));
        }

        let mut roi_ids = Vec::with_capacity(self.rois.len());
        for roi in &self.rois {
            if roi.id.trim().is_empty() {
                return Err(ReflexGraphError::InvalidRoi {
                    id: roi.id.clone(),
                    reason: "ROI id cannot be empty".to_string(),
                });
            }
            for (fname, val) in [
                ("x", roi.x),
                ("y", roi.y),
                ("w", roi.w),
                ("h", roi.h),
                ("color_tolerance", roi.color_tolerance),
                ("occupancy_luma_threshold", roi.occupancy_luma_threshold),
            ] {
                if !val.is_finite() {
                    return Err(ReflexGraphError::NonFiniteFloat {
                        field: format!("roi.{}.{fname}", roi.id),
                    });
                }
            }
            if roi.x < 0.0 || roi.y < 0.0 || roi.w <= 0.0 || roi.h <= 0.0 || roi.x + roi.w > 1.0001 || roi.y + roi.h > 1.0001 {
                return Err(ReflexGraphError::InvalidRoi {
                    id: roi.id.clone(),
                    reason: "ROI bounds must lie within [0.0, 1.0] with positive width/height"
                        .to_string(),
                });
            }
            roi_ids.push(roi.id.as_str());
        }

        for rule in &self.rules {
            if !rule.threshold.is_finite() {
                return Err(ReflexGraphError::NonFiniteFloat {
                    field: format!("rule.{}.threshold", rule.id),
                });
            }
            rule.action.validate()?;
            if !roi_ids.contains(&rule.roi_id.as_str()) {
                return Err(ReflexGraphError::InvalidRule {
                    id: rule.id.clone(),
                    reason: format!("references unknown roi_id '{}'", rule.roi_id),
                });
            }
            if let Some(ref st) = rule.when_state
                && !self.states.iter().any(|s| s == st)
            {
                return Err(ReflexGraphError::InvalidRule {
                    id: rule.id.clone(),
                    reason: format!("when_state '{st}' is not declared in states"),
                });
            }
            if let Some(ref st) = rule.next_state
                && !self.states.iter().any(|s| s == st)
            {
                return Err(ReflexGraphError::InvalidRule {
                    id: rule.id.clone(),
                    reason: format!("next_state '{st}' is not declared in states"),
                });
            }
        }
        Ok(())
    }
}

/// Extracted feature vector for a single ROI on the current frame.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoiFeatures {
    pub roi_id: String,
    #[serde(default)]
    pub occupancy: f32,
    #[serde(default)]
    pub luma_mean: f32,
    #[serde(default)]
    pub color_match: f32,
    #[serde(default)]
    pub flow_vy: f32,
    #[serde(default = "default_large_ttc")]
    pub ttc_ms: f32,
    #[serde(default = "default_no_class")]
    pub detector_class: i32,
    #[serde(default)]
    pub modal_alert: bool,
}

fn default_large_ttc() -> f32 {
    10_000.0
}

fn default_no_class() -> i32 {
    -1
}

impl RoiFeatures {
    pub fn validate(&self) -> Result<(), ReflexGraphError> {
        for (fname, val) in [
            ("occupancy", self.occupancy),
            ("luma_mean", self.luma_mean),
            ("color_match", self.color_match),
            ("flow_vy", self.flow_vy),
            ("ttc_ms", self.ttc_ms),
        ] {
            if !val.is_finite() {
                return Err(ReflexGraphError::NonFiniteFloat {
                    field: format!("roi_features.{}.{fname}", self.roi_id),
                });
            }
        }
        Ok(())
    }
}

/// Computes a deterministic 64-bit FNV-1a pre-commit hash over quantized ROI features.
pub fn compute_roi_hash(features: &[RoiFeatures]) -> u64 {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    let mix = |hash: &mut u64, bytes: &[u8]| {
        for &b in bytes {
            *hash ^= b as u64;
            *hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
    };
    for f in features {
        mix(&mut h, f.roi_id.as_bytes());
        // Quantize floats to 1e-2 buckets so minor sensor jitter doesn't churn hashes
        // while real visual/modal state changes deterministically flip the hash.
        mix(&mut h, &((f.occupancy * 100.0).round() as i32).to_le_bytes());
        mix(&mut h, &((f.luma_mean * 100.0).round() as i32).to_le_bytes());
        mix(&mut h, &((f.color_match * 100.0).round() as i32).to_le_bytes());
        mix(&mut h, &((f.flow_vy * 10.0).round() as i32).to_le_bytes());
        mix(&mut h, &f.detector_class.to_le_bytes());
        mix(&mut h, &[u8::from(f.modal_alert)]);
    }
    h
}

/// Extracts `RoiFeatures` and a 64-bit pre-commit ROI hash from a raw RGB (`3` Bpp),
/// RGBA (`4` Bpp), or Luma (`1` Bpp) image buffer.
#[allow(clippy::too_many_arguments)]
pub fn extract_roi_features_from_frame(
    graph: &ReflexGraph,
    pixels: &[u8],
    width: usize,
    height: usize,
    bpp: usize,
    flow_vy: f32,
    ttc_ms: f32,
    detections: &[Detection],
    modal_alert: bool,
) -> Result<(Vec<RoiFeatures>, u64), ReflexGraphError> {
    if width == 0 || height == 0 || (bpp != 1 && bpp != 3 && bpp != 4) {
        return Err(ReflexGraphError::InvalidFrame(format!(
            "unsupported dimensions {width}x{height} bpp={bpp}"
        )));
    }
    let expected = width.saturating_mul(height).saturating_mul(bpp);
    if pixels.len() != expected {
        return Err(ReflexGraphError::InvalidFrame(format!(
            "buffer len {} != expected {expected}",
            pixels.len()
        )));
    }
    if !flow_vy.is_finite() || !ttc_ms.is_finite() {
        return Err(ReflexGraphError::NonFiniteFloat {
            field: "frame_kinematics".to_string(),
        });
    }

    let mut out = Vec::with_capacity(graph.rois.len());
    for roi in &graph.rois {
        let x0 = ((roi.x * width as f32).floor() as usize).min(width.saturating_sub(1));
        let y0 = ((roi.y * height as f32).floor() as usize).min(height.saturating_sub(1));
        let x1 = (((roi.x + roi.w) * width as f32).ceil() as usize)
            .clamp(x0 + 1, width);
        let y1 = (((roi.y + roi.h) * height as f32).ceil() as usize)
            .clamp(y0 + 1, height);

        let mut count = 0u64;
        let mut luma_sum = 0.0f64;
        let mut occ_hits = 0u64;
        let mut color_hits = 0u64;

        for y in y0..y1 {
            let row_off = y * width;
            for x in x0..x1 {
                let p = (row_off + x) * bpp;
                let (r, g, b) = if bpp == 1 {
                    let v = pixels[p];
                    (v, v, v)
                } else {
                    (pixels[p], pixels[p + 1], pixels[p + 2])
                };
                let luma = (0.299 * r as f64 + 0.587 * g as f64 + 0.114 * b as f64) / 255.0;
                luma_sum += luma;
                if luma >= roi.occupancy_luma_threshold as f64 {
                    occ_hits += 1;
                }
                if let Some([tr, tg, tb]) = roi.target_rgb {
                    let dr = (r as f32 - tr as f32).abs();
                    let dg = (g as f32 - tg as f32).abs();
                    let db = (b as f32 - tb as f32).abs();
                    if dr <= roi.color_tolerance
                        && dg <= roi.color_tolerance
                        && db <= roi.color_tolerance
                    {
                        color_hits += 1;
                    }
                }
                count += 1;
            }
        }

        let inv = if count > 0 { 1.0 / count as f64 } else { 0.0 };
        let luma_mean = (luma_sum * inv) as f32;
        let occupancy = (occ_hits as f64 * inv) as f32;
        let color_match = (color_hits as f64 * inv) as f32;

        // Match highest-scoring detection whose center falls inside this ROI.
        let mut best_cls: i32 = -1;
        let mut best_score: f32 = -1.0;
        for d in detections {
            let cx = d.x + 0.5 * d.w;
            let cy = d.y + 0.5 * d.h;
            if cx >= roi.x && cx <= roi.x + roi.w && cy >= roi.y && cy <= roi.y + roi.h && d.score > best_score {
                best_score = d.score;
                best_cls = d.class_id as i32;
            }
        }

        out.push(RoiFeatures {
            roi_id: roi.id.clone(),
            occupancy,
            luma_mean,
            color_match,
            flow_vy,
            ttc_ms,
            detector_class: best_cls,
            modal_alert,
        });
    }

    let roi_hash = compute_roi_hash(&out);
    Ok((out, roi_hash))
}

/// Output of a single deterministic Tier-A `ReflexGraph` tick.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TierATickResult {
    pub action: ActionDsl,
    pub action_dsl: String,
    pub action_code: u32,
    pub matched_rule_id: Option<String>,
    pub state_before: String,
    pub state_after: String,
    pub roi_hash: u64,
    pub pre_commit_hash_ok: bool,
    pub params_generation: u64,
}

/// Stateful deterministic executor for a validated Tier-A `ReflexGraph`.
pub struct ReflexGraphExecutor {
    graph: ReflexGraph,
    /// Rule indices pre-sorted by `(Reverse(priority), original_index)` for zero-alloc deterministic ticks.
    sorted_rule_indices: Vec<usize>,
    current_state: String,
    last_fired_ms: HashMap<String, u64>,
    pub params: AtomicTunableParams,
}

impl ReflexGraphExecutor {
    pub fn new(graph: ReflexGraph) -> Result<Self, ReflexGraphError> {
        graph.validate()?;
        let mut sorted_rule_indices: Vec<usize> = (0..graph.rules.len()).collect();
        sorted_rule_indices.sort_by(|&a, &b| {
            graph.rules[b]
                .priority
                .cmp(&graph.rules[a].priority)
                .then_with(|| a.cmp(&b))
        });
        let initial_state = graph.initial_state.clone();
        Ok(Self {
            graph,
            sorted_rule_indices,
            current_state: initial_state,
            last_fired_ms: HashMap::new(),
            params: AtomicTunableParams::default(),
        })
    }

    pub fn from_json_str(raw: &str) -> Result<Self, ReflexGraphError> {
        let graph = ReflexGraph::from_json_str(raw)?;
        Self::new(graph)
    }

    pub fn graph(&self) -> &ReflexGraph {
        &self.graph
    }

    pub fn current_state(&self) -> &str {
        &self.current_state
    }

    pub fn reset_fsm(&mut self) {
        self.current_state = self.graph.initial_state.clone();
        self.last_fired_ms.clear();
    }

    /// Executes one deterministic Tier-A tick on structured ROI features with pre-commit ROI hash check.
    pub fn tick_features(
        &mut self,
        features: &[RoiFeatures],
        now_ms: u64,
        expected_roi_hash: Option<u64>,
    ) -> Result<TierATickResult, ReflexGraphError> {
        for f in features {
            f.validate()?;
        }
        let live_hash = compute_roi_hash(features);
        let params = self.params.snapshot();
        let state_before = self.current_state.clone();

        if let Some(expected) = expected_roi_hash
            && !pre_commit_roi_hash_matches(expected, live_hash)
        {
            return Ok(TierATickResult {
                action: ActionDsl::N,
                action_dsl: ActionDsl::N.to_dsl_string(),
                action_code: ActionDsl::N.to_action_code(),
                matched_rule_id: None,
                state_before,
                state_after: self.current_state.clone(),
                roi_hash: live_hash,
                pre_commit_hash_ok: false,
                params_generation: params.generation,
            });
        }

        // Modal guard short-circuit when `pause_on_popup` is enabled.
        if params.pause_on_popup && features.iter().any(|f| f.modal_alert) {
            return Ok(TierATickResult {
                action: ActionDsl::AbortModal,
                action_dsl: ActionDsl::AbortModal.to_dsl_string(),
                action_code: ActionDsl::AbortModal.to_action_code(),
                matched_rule_id: Some("__modal_guard__".to_string()),
                state_before,
                state_after: self.current_state.clone(),
                roi_hash: live_hash,
                pre_commit_hash_ok: true,
                params_generation: params.generation,
            });
        }

        for &idx in &self.sorted_rule_indices {
            let rule = &self.graph.rules[idx];
            if let Some(ref req_state) = rule.when_state
                && req_state != &self.current_state
            {
                continue;
            }
            if rule.cooldown_ms > 0
                && let Some(&prev_ms) = self.last_fired_ms.get(&rule.id)
                && now_ms.saturating_sub(prev_ms) < rule.cooldown_ms
            {
                continue;
            }
            let Some(feat) = features.iter().find(|f| f.roi_id == rule.roi_id) else {
                continue;
            };

            let lhs = match rule.feature {
                FeatureField::Occupancy => feat.occupancy,
                FeatureField::LumaMean => feat.luma_mean,
                FeatureField::ColorMatch => feat.color_match,
                FeatureField::FlowVy => feat.flow_vy,
                FeatureField::TtcMs => feat.ttc_ms,
                FeatureField::DetectorClass => feat.detector_class as f32,
                FeatureField::ModalAlert => {
                    if feat.modal_alert {
                        1.0
                    } else {
                        0.0
                    }
                }
            };

            let rhs = match rule.tunable_ref {
                Some(TunableThresholdRef::DodgeThresholdTtcMs) => params.dodge_threshold_ttc_ms,
                Some(TunableThresholdRef::CoinBias) => params.coin_bias,
                Some(TunableThresholdRef::SafetyMarginPx) => params.safety_margin_px,
                Some(TunableThresholdRef::LeadTimeMs) => params.lead_time_ms,
                None => rule.threshold,
            };

            let matched = match rule.op {
                CompareOp::Lt => lhs < rhs,
                CompareOp::Le => lhs <= rhs,
                CompareOp::Gt => lhs > rhs,
                CompareOp::Ge => lhs >= rhs,
                CompareOp::Eq => (lhs - rhs).abs() < 1e-4,
                CompareOp::Ne => (lhs - rhs).abs() >= 1e-4,
            };

            if matched {
                let action = rule.action.clone();
                let rule_id = rule.id.clone();
                if let Some(ref next) = rule.next_state {
                    self.current_state = next.clone();
                }
                self.last_fired_ms.insert(rule_id.clone(), now_ms);
                return Ok(TierATickResult {
                    action_dsl: action.to_dsl_string(),
                    action_code: action.to_action_code(),
                    action,
                    matched_rule_id: Some(rule_id),
                    state_before,
                    state_after: self.current_state.clone(),
                    roi_hash: live_hash,
                    pre_commit_hash_ok: true,
                    params_generation: params.generation,
                });
            }
        }

        Ok(TierATickResult {
            action: ActionDsl::N,
            action_dsl: ActionDsl::N.to_dsl_string(),
            action_code: ActionDsl::N.to_action_code(),
            matched_rule_id: None,
            state_before,
            state_after: self.current_state.clone(),
            roi_hash: live_hash,
            pre_commit_hash_ok: true,
            params_generation: params.generation,
        })
    }

    /// Convenience helper extracting ROI features from a raw RGB/RGBA/Luma frame and executing one tick.
    #[allow(clippy::too_many_arguments)]
    pub fn tick_raw_frame(
        &mut self,
        pixels: &[u8],
        width: usize,
        height: usize,
        bpp: usize,
        flow_vy: f32,
        ttc_ms: f32,
        detections: &[Detection],
        modal_alert: bool,
        now_ms: u64,
        expected_roi_hash: Option<u64>,
    ) -> Result<TierATickResult, ReflexGraphError> {
        let (features, _) = extract_roi_features_from_frame(
            &self.graph,
            pixels,
            width,
            height,
            bpp,
            flow_vy,
            ttc_ms,
            detections,
            modal_alert,
        )?;
        self.tick_features(&features, now_ms, expected_roi_hash)
    }
}

/// Built-in default Tier-A runner reflex graph used by `bench-p2a` and default serve sessions.
pub fn default_runner_graph() -> ReflexGraph {
    ReflexGraph {
        name: "default_runner_reflex_v1".to_string(),
        initial_state: "run".to_string(),
        states: vec!["run".to_string(), "evade".to_string(), "collect".to_string()],
        rois: vec![
            RoiSpec {
                id: "center_ahead".to_string(),
                x: 0.35,
                y: 0.35,
                w: 0.30,
                h: 0.35,
                target_rgb: Some([220, 40, 40]),
                color_tolerance: 55.0,
                occupancy_luma_threshold: 0.55,
            },
            RoiSpec {
                id: "right_lane".to_string(),
                x: 0.65,
                y: 0.35,
                w: 0.30,
                h: 0.35,
                target_rgb: Some([240, 200, 30]),
                color_tolerance: 50.0,
                occupancy_luma_threshold: 0.60,
            },
            RoiSpec {
                id: "modal_zone".to_string(),
                x: 0.20,
                y: 0.20,
                w: 0.60,
                h: 0.60,
                target_rgb: None,
                color_tolerance: 48.0,
                occupancy_luma_threshold: 0.85,
            },
        ],
        rules: vec![
            ReflexRule {
                id: "dodge_imminent_ttc".to_string(),
                priority: 100,
                when_state: None,
                roi_id: "center_ahead".to_string(),
                feature: FeatureField::TtcMs,
                op: CompareOp::Le,
                threshold: 260.0,
                tunable_ref: Some(TunableThresholdRef::DodgeThresholdTtcMs),
                cooldown_ms: 80,
                action: ActionDsl::J,
                next_state: Some("evade".to_string()),
            },
            ReflexRule {
                id: "dodge_high_occupancy".to_string(),
                priority: 80,
                when_state: None,
                roi_id: "center_ahead".to_string(),
                feature: FeatureField::Occupancy,
                op: CompareOp::Ge,
                threshold: 0.50,
                tunable_ref: None,
                cooldown_ms: 80,
                action: ActionDsl::L,
                next_state: Some("evade".to_string()),
            },
            ReflexRule {
                id: "collect_coin_right".to_string(),
                priority: 50,
                when_state: None,
                roi_id: "right_lane".to_string(),
                feature: FeatureField::ColorMatch,
                op: CompareOp::Ge,
                threshold: 0.35,
                tunable_ref: Some(TunableThresholdRef::CoinBias),
                cooldown_ms: 50,
                action: ActionDsl::R,
                next_state: Some("collect".to_string()),
            },
        ],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::thread;

    #[test]
    fn enforces_structural_caps_and_rejects_nan_infinity() {
        let mut g = default_runner_graph();
        g.rois = (0..33)
            .map(|i| RoiSpec {
                id: format!("r{i}"),
                x: 0.0,
                y: 0.0,
                w: 0.1,
                h: 0.1,
                target_rgb: None,
                color_tolerance: 10.0,
                occupancy_luma_threshold: 0.5,
            })
            .collect();
        assert!(matches!(g.validate(), Err(ReflexGraphError::TooManyRois { count: 33 })));

        let mut g2 = default_runner_graph();
        g2.rules[0].threshold = f32::NAN;
        assert!(matches!(g2.validate(), Err(ReflexGraphError::NonFiniteFloat { .. })));

        let mut g3 = default_runner_graph();
        g3.rois[0].x = f32::INFINITY;
        assert!(matches!(g3.validate(), Err(ReflexGraphError::NonFiniteFloat { .. })));

        let mut g4 = default_runner_graph();
        g4.states = (0..17).map(|i| format!("s{i}")).collect();
        g4.initial_state = "s0".to_string();
        assert!(matches!(g4.validate(), Err(ReflexGraphError::TooManyStates { count: 17 })));
    }

    #[test]
    fn action_dsl_roundtrips_all_opcodes() {
        for raw in [
            "N",
            "L",
            "R",
            "U",
            "D",
            "J",
            "A",
            "C 0.5000 0.2500",
            "H space 120",
            "ABORT_MODAL",
        ] {
            let parsed = ActionDsl::from_dsl_str(raw).expect("parse valid DSL");
            assert_eq!(parsed.to_dsl_string(), raw);
        }
        assert!(ActionDsl::from_dsl_str("C NaN 0.5").is_err());
        assert!(ActionDsl::from_dsl_str("EVAL alert(1)").is_err());
    }

    #[test]
    fn lock_free_atomic_tunable_params_update_live_without_blocking_s0() {
        let params = Arc::new(AtomicTunableParams::default());
        let p_writer = Arc::clone(&params);

        let writer = thread::spawn(move || {
            for i in 1..=200u32 {
                p_writer
                    .apply_patch(&TunableParamsPatch {
                        coin_bias: Some((i % 100) as f32 / 100.0),
                        safety_margin_px: Some(16.0 + (i % 20) as f32),
                        pause_on_popup: Some(i % 2 == 0),
                        lead_time_ms: Some(30.0 + (i % 30) as f32),
                        dodge_threshold_ttc_ms: Some(200.0 + (i % 100) as f32),
                    })
                    .expect("valid atomic patch");
            }
        });

        for _ in 0..2000 {
            let snap = params.snapshot();
            assert!(snap.coin_bias.is_finite());
            assert!(snap.dodge_threshold_ttc_ms.is_finite());
        }
        writer.join().expect("writer finished");
        assert_eq!(params.snapshot().generation, 200);
        assert!(params
            .apply_patch(&TunableParamsPatch {
                coin_bias: Some(f32::NAN),
                ..Default::default()
            })
            .is_err());
    }

    #[test]
    fn deterministic_priority_cooldown_modal_guard_and_roi_hash() {
        let mut exec = ReflexGraphExecutor::new(default_runner_graph()).expect("valid graph");
        let features = vec![
            RoiFeatures {
                roi_id: "center_ahead".to_string(),
                occupancy: 0.75,
                luma_mean: 0.6,
                color_match: 0.0,
                flow_vy: 4.0,
                ttc_ms: 180.0,
                detector_class: 0,
                modal_alert: false,
            },
            RoiFeatures {
                roi_id: "right_lane".to_string(),
                occupancy: 0.1,
                luma_mean: 0.3,
                color_match: 0.8,
                flow_vy: 0.0,
                ttc_ms: 5000.0,
                detector_class: 1,
                modal_alert: false,
            },
        ];

        // Priority 100 (`dodge_imminent_ttc`) beats priority 80 (`dodge_high_occupancy`).
        let r1 = exec.tick_features(&features, 1000, None).expect("tick 1");
        assert_eq!(r1.action, ActionDsl::J);
        assert_eq!(r1.matched_rule_id.as_deref(), Some("dodge_imminent_ttc"));
        assert_eq!(r1.state_after, "evade");

        // Within 80ms cooldown of `dodge_imminent_ttc`, falls through to priority 80.
        let r2 = exec.tick_features(&features, 1020, None).expect("tick 2");
        assert_eq!(r2.action, ActionDsl::L);
        assert_eq!(r2.matched_rule_id.as_deref(), Some("dodge_high_occupancy"));

        // Mismatched pre-commit ROI hash aborts to N.
        let r_stale = exec
            .tick_features(&features, 2000, Some(r1.roi_hash ^ 0xFF))
            .expect("tick stale");
        assert_eq!(r_stale.action, ActionDsl::N);
        assert!(!r_stale.pre_commit_hash_ok);

        // Modal alert triggers immediate ABORT_MODAL when pause_on_popup is true.
        let mut modal_feats = features.clone();
        modal_feats[0].modal_alert = true;
        let r_modal = exec.tick_features(&modal_feats, 3000, None).expect("tick modal");
        assert_eq!(r_modal.action, ActionDsl::AbortModal);
    }

    #[test]
    fn raw_rgb_frame_feature_extraction_detects_color_and_occupancy() {
        let mut exec = ReflexGraphExecutor::new(default_runner_graph()).expect("graph");
        let w = 40usize;
        let h = 40usize;
        // Fill frame dark, paint bright gold coins in right_lane (x in [0.65, 0.95], y in [0.35, 0.70]).
        let mut rgb = vec![10u8; w * h * 3];
        for y in 14..28 {
            for x in 26..38 {
                let idx = (y * w + x) * 3;
                rgb[idx] = 240;
                rgb[idx + 1] = 200;
                rgb[idx + 2] = 30;
            }
        }
        let res = exec
            .tick_raw_frame(&rgb, w, h, 3, 0.0, 5000.0, &[], false, 500, None)
            .expect("raw frame tick");
        assert_eq!(res.action, ActionDsl::R);
        assert_eq!(res.matched_rule_id.as_deref(), Some("collect_coin_right"));
    }
}
