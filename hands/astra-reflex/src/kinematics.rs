//! Optical Flow (`compute_optical_flow` + dynamic `libnvidia-opticalflow.so.1` probe)
//! and 2D Constant-Velocity Kalman Kinematic Lead Prediction (`KalmanTracker2D`, `compute_ttc_ms`).

use std::f32::consts::PI;

use libloading::Library;
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum KinematicsError {
    #[error("frame dimensions must be non-zero (got {width}x{height})")]
    InvalidDimensions { width: usize, height: usize },
    #[error("frame buffer length mismatch (expected {expected}, prev={prev}, curr={curr})")]
    BufferLengthMismatch {
        expected: usize,
        prev: usize,
        curr: usize,
    },
    #[error("invalid block-matching config: block_size={block_size}, stride={stride}")]
    InvalidConfig { block_size: usize, stride: usize },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FlowBackend {
    NvofHardware,
    SoftwareBlockMatch,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct OpticalFlowConfig {
    /// Square block size in pixels (e.g., 8).
    pub block_size: usize,
    /// Search radius in pixels in each direction `[-r, +r]` (e.g., 6).
    pub search_radius: usize,
    /// Grid step between block origins in pixels (e.g., 8 or 16).
    pub stride: usize,
}

impl Default for OpticalFlowConfig {
    fn default() -> Self {
        Self {
            block_size: 8,
            search_radius: 6,
            stride: 8,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct FlowVector {
    pub x: usize,
    pub y: usize,
    pub vx: f32,
    pub vy: f32,
    pub sad: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FlowSummary {
    pub mean_vx: f32,
    pub mean_vy: f32,
    pub max_speed: f32,
    pub dominant_angle_rad: f32,
    pub block_count: usize,
    pub backend: FlowBackend,
    pub nvof_available: bool,
    pub nvof_max_api_version: Option<u32>,
}

/// Fast grayscale block-matching optical flow using Sum of Absolute Differences (SAD)
/// with branch-and-bound early exit.
pub fn compute_optical_flow(
    prev_luma: &[u8],
    curr_luma: &[u8],
    width: usize,
    height: usize,
    cfg: &OpticalFlowConfig,
) -> Result<(Vec<FlowVector>, FlowSummary), KinematicsError> {
    if width == 0 || height == 0 {
        return Err(KinematicsError::InvalidDimensions { width, height });
    }
    let expected = width.saturating_mul(height);
    if prev_luma.len() != expected || curr_luma.len() != expected {
        return Err(KinematicsError::BufferLengthMismatch {
            expected,
            prev: prev_luma.len(),
            curr: curr_luma.len(),
        });
    }
    if cfg.block_size < 2 || cfg.stride == 0 {
        return Err(KinematicsError::InvalidConfig {
            block_size: cfg.block_size,
            stride: cfg.stride,
        });
    }

    let bs = cfg.block_size;
    let r = cfg.search_radius as isize;
    let stride = cfg.stride;
    let mut vectors = Vec::new();

    if width < bs + 2 * cfg.search_radius || height < bs + 2 * cfg.search_radius {
        return Ok((
            vectors,
            FlowSummary {
                mean_vx: 0.0,
                mean_vy: 0.0,
                max_speed: 0.0,
                dominant_angle_rad: 0.0,
                block_count: 0,
                backend: FlowBackend::SoftwareBlockMatch,
                nvof_available: false,
                nvof_max_api_version: None,
            },
        ));
    }

    let y_start = cfg.search_radius;
    let y_end = height - cfg.search_radius - bs;
    let x_start = cfg.search_radius;
    let x_end = width - cfg.search_radius - bs;

    let mut sum_vx = 0.0f64;
    let mut sum_vy = 0.0f64;
    let mut max_speed = 0.0f32;

    let mut by = y_start;
    while by <= y_end {
        let mut bx = x_start;
        while bx <= x_end {
            // Compute zero-motion SAD first to bias stationary flat regions to (0, 0)
            // and provide a tight initial bound for early exit.
            let mut best_sad = block_sad(prev_luma, curr_luma, width, bx, by, bx, by, bs, u32::MAX);
            let mut best_dx: isize = 0;
            let mut best_dy: isize = 0;

            if best_sad > 0 {
                'search: for dy in -r..=r {
                    let cy = (by as isize + dy) as usize;
                    for dx in -r..=r {
                        if dx == 0 && dy == 0 {
                            continue;
                        }
                        let cx = (bx as isize + dx) as usize;
                        let sad = block_sad(prev_luma, curr_luma, width, bx, by, cx, cy, bs, best_sad);
                        if sad < best_sad {
                            best_sad = sad;
                            best_dx = dx;
                            best_dy = dy;
                            if best_sad == 0 {
                                break 'search;
                            }
                        }
                    }
                }
            }

            let vx = best_dx as f32;
            let vy = best_dy as f32;
            let speed = (vx * vx + vy * vy).sqrt();
            if speed > max_speed {
                max_speed = speed;
            }
            sum_vx += vx as f64;
            sum_vy += vy as f64;
            vectors.push(FlowVector {
                x: bx,
                y: by,
                vx,
                vy,
                sad: best_sad,
            });
            bx += stride;
        }
        by += stride;
    }

    let count = vectors.len();
    let (mean_vx, mean_vy) = if count > 0 {
        ((sum_vx / count as f64) as f32, (sum_vy / count as f64) as f32)
    } else {
        (0.0, 0.0)
    };
    let dominant_angle_rad = if mean_vx.abs() > 1e-6 || mean_vy.abs() > 1e-6 {
        mean_vy.atan2(mean_vx).clamp(-PI, PI)
    } else {
        0.0
    };

    Ok((
        vectors,
        FlowSummary {
            mean_vx,
            mean_vy,
            max_speed,
            dominant_angle_rad,
            block_count: count,
            backend: FlowBackend::SoftwareBlockMatch,
            nvof_available: false,
            nvof_max_api_version: None,
        },
    ))
}

#[inline]
#[allow(clippy::too_many_arguments)]
fn block_sad(
    prev: &[u8],
    curr: &[u8],
    width: usize,
    px: usize,
    py: usize,
    cx: usize,
    cy: usize,
    bs: usize,
    limit: u32,
) -> u32 {
    let mut acc = 0u32;
    for row in 0..bs {
        let p_row = &prev[(py + row) * width + px..(py + row) * width + px + bs];
        let c_row = &curr[(cy + row) * width + cx..(cy + row) * width + cx + bs];
        for i in 0..bs {
            acc += (p_row[i] as i32 - c_row[i] as i32).unsigned_abs();
        }
        if acc >= limit {
            return acc;
        }
    }
    acc
}

/// Converts an RGB (3 Bpp) or RGBA (4 Bpp) buffer into a luma (`u8`) buffer.
pub fn rgb_or_rgba_to_luma(pixels: &[u8], bpp: usize) -> Vec<u8> {
    if bpp == 1 {
        return pixels.to_vec();
    }
    if bpp != 3 && bpp != 4 {
        return Vec::new();
    }
    let count = pixels.len() / bpp;
    let mut out = Vec::with_capacity(count);
    for chunk in pixels.chunks_exact(bpp) {
        // Rec.601 integer luma approximation: (77*R + 150*G + 29*B) >> 8
        let y = (77u32 * chunk[0] as u32 + 150u32 * chunk[1] as u32 + 29u32 * chunk[2] as u32) >> 8;
        out.push(y as u8);
    }
    out
}

/// Telemetry returned by probing `libnvidia-opticalflow.so.1`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NvofProbeStatus {
    pub library_loaded: bool,
    pub library_name: String,
    pub has_cuda_entry: bool,
    pub has_vulkan_entry: bool,
    pub max_api_version: Option<u32>,
    pub active_backend: FlowBackend,
}

type NvofGetMaxApiVersionFn = unsafe extern "C" fn(*mut u32) -> u32;

/// Dynamic `libnvidia-opticalflow.so.1` probe engine with clean software block-matching fallback.
pub struct NvofFlowEngine {
    _lib: Option<Library>,
    status: NvofProbeStatus,
}

impl NvofFlowEngine {
    /// Dynamically probes `libnvidia-opticalflow.so.1` (or `NVOF_DYLIB_PATH` override).
    /// Never fails: falls back cleanly to `FlowBackend::SoftwareBlockMatch` when unavailable.
    pub fn probe() -> Self {
        let candidate = std::env::var("NVOF_DYLIB_PATH")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "libnvidia-opticalflow.so.1".to_string());

        // SAFETY: Dynamically probing a known NVIDIA optical flow shared library via `dlopen`.
        let lib_res = unsafe { Library::new(&candidate) };
        match lib_res {
            Ok(lib) => {
                // SAFETY: Checking exported C symbol presence and calling the read-only version query.
                let has_cuda = unsafe {
                    lib.get::<*const std::ffi::c_void>(b"NvOFAPICreateInstanceCuda\0")
                        .is_ok()
                };
                let has_vk = unsafe {
                    lib.get::<*const std::ffi::c_void>(b"NvOFAPICreateInstanceVk\0")
                        .is_ok()
                };
                let max_api_version = unsafe {
                    lib.get::<NvofGetMaxApiVersionFn>(b"NvOFGetMaxSupportedApiVersion\0")
                        .ok()
                        .and_then(|sym| {
                            let mut ver: u32 = 0;
                            let rc = sym(&mut ver);
                            if rc == 0 && ver > 0 {
                                Some(ver)
                            } else {
                                None
                            }
                        })
                };

                Self {
                    _lib: Some(lib),
                    status: NvofProbeStatus {
                        library_loaded: true,
                        library_name: candidate,
                        has_cuda_entry: has_cuda,
                        has_vulkan_entry: has_vk,
                        max_api_version,
                        // Host CPU luma slices always run on deterministic software block-matching
                        // unless an explicit CUDA device surface handle is bound.
                        active_backend: FlowBackend::SoftwareBlockMatch,
                    },
                }
            }
            Err(_) => Self {
                _lib: None,
                status: NvofProbeStatus {
                    library_loaded: false,
                    library_name: candidate,
                    has_cuda_entry: false,
                    has_vulkan_entry: false,
                    max_api_version: None,
                    active_backend: FlowBackend::SoftwareBlockMatch,
                },
            },
        }
    }

    pub fn status(&self) -> &NvofProbeStatus {
        &self.status
    }

    /// Computes optical flow over host grayscale frames using fast software block-matching
    /// while annotating probed NVOF hardware availability.
    pub fn compute_flow(
        &self,
        prev_luma: &[u8],
        curr_luma: &[u8],
        width: usize,
        height: usize,
        cfg: &OpticalFlowConfig,
    ) -> Result<(Vec<FlowVector>, FlowSummary), KinematicsError> {
        let (vecs, mut summary) = compute_optical_flow(prev_luma, curr_luma, width, height, cfg)?;
        summary.nvof_available = self.status.library_loaded && self.status.has_cuda_entry;
        summary.nvof_max_api_version = self.status.max_api_version;
        Ok((vecs, summary))
    }
}

/// Lead-predicted position `p(t + Δ_pipe)` produced by `KalmanTracker2D`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct LeadPrediction {
    pub x: f32,
    pub y: f32,
    pub vx: f32,
    pub vy: f32,
    pub lead_ms: f32,
    pub std_x: f32,
    pub std_y: f32,
}

/// 2D constant-velocity Kalman filter tracking state `[x, y, vx, vy]` for kinematic lead prediction.
#[derive(Debug, Clone)]
pub struct KalmanTracker2D {
    /// State vector `[x, y, vx, vy]` in consistent position units and units/sec.
    state: [f32; 4],
    /// 4x4 state covariance matrix `P`.
    cov: [[f32; 4]; 4],
    /// Acceleration process noise variance (`units^2 / s^4`).
    accel_var: f32,
    /// Measurement position noise variance (`units^2`).
    meas_var: f32,
    initialized: bool,
}

impl KalmanTracker2D {
    pub fn new(x0: f32, y0: f32, accel_var: f32, meas_var: f32) -> Self {
        let q = accel_var.max(1e-4);
        let r = meas_var.max(1e-4);
        Self {
            state: [x0, y0, 0.0, 0.0],
            cov: [
                [r, 0.0, 0.0, 0.0],
                [0.0, r, 0.0, 0.0],
                [0.0, 0.0, 1000.0, 0.0],
                [0.0, 0.0, 0.0, 1000.0],
            ],
            accel_var: q,
            meas_var: r,
            initialized: true,
        }
    }

    pub fn uninitialized(accel_var: f32, meas_var: f32) -> Self {
        let mut t = Self::new(0.0, 0.0, accel_var, meas_var);
        t.initialized = false;
        t
    }

    pub fn state(&self) -> [f32; 4] {
        self.state
    }

    /// Predicts state and covariance forward by `dt_s` seconds.
    pub fn predict(&mut self, dt_s: f32) {
        if !self.initialized || !dt_s.is_finite() || dt_s <= 0.0 {
            return;
        }
        let dt = dt_s;
        // x' = F * x
        self.state[0] += self.state[2] * dt;
        self.state[1] += self.state[3] * dt;

        // F matrix:
        // [1, 0, dt, 0]
        // [0, 1, 0, dt]
        // [0, 0, 1,  0]
        // [0, 0, 0,  1]
        let f = [
            [1.0, 0.0, dt, 0.0],
            [0.0, 1.0, 0.0, dt],
            [0.0, 0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ];
        let fp = mat4_mul(&f, &self.cov);
        let ft = mat4_transpose(&f);
        let mut p_next = mat4_mul(&fp, &ft);

        // Continuous white-noise acceleration Q for decoupled X/Y axes:
        let dt2 = dt * dt;
        let dt3 = dt2 * dt;
        let dt4 = dt2 * dt2;
        let q = self.accel_var;
        let q_pp = 0.25 * dt4 * q;
        let q_pv = 0.5 * dt3 * q;
        let q_vv = dt2 * q;

        p_next[0][0] += q_pp;
        p_next[0][2] += q_pv;
        p_next[2][0] += q_pv;
        p_next[2][2] += q_vv;

        p_next[1][1] += q_pp;
        p_next[1][3] += q_pv;
        p_next[3][1] += q_pv;
        p_next[3][3] += q_vv;

        self.cov = p_next;
    }

    /// Incorporates a 2D position observation `(meas_x, meas_y)`.
    pub fn update(&mut self, meas_x: f32, meas_y: f32) {
        if !meas_x.is_finite() || !meas_y.is_finite() {
            return;
        }
        if !self.initialized {
            self.state = [meas_x, meas_y, 0.0, 0.0];
            self.initialized = true;
            return;
        }

        // H = [[1, 0, 0, 0], [0, 1, 0, 0]]
        // Innovation y = z - H x
        let y0 = meas_x - self.state[0];
        let y1 = meas_y - self.state[1];

        // Innovation covariance S = H P H^T + R (2x2)
        let s00 = self.cov[0][0] + self.meas_var;
        let s01 = self.cov[0][1];
        let s10 = self.cov[1][0];
        let s11 = self.cov[1][1] + self.meas_var;
        let det = s00 * s11 - s01 * s10;
        if det.abs() < 1e-12 || !det.is_finite() {
            return;
        }
        let inv_det = 1.0 / det;
        let si00 = s11 * inv_det;
        let si01 = -s01 * inv_det;
        let si10 = -s10 * inv_det;
        let si11 = s00 * inv_det;

        // Kalman gain K = P H^T S^{-1} (4x2)
        let mut k = [[0.0f32; 2]; 4];
        for (i, k_row) in k.iter_mut().enumerate() {
            let p_i0 = self.cov[i][0];
            let p_i1 = self.cov[i][1];
            k_row[0] = p_i0 * si00 + p_i1 * si10;
            k_row[1] = p_i0 * si01 + p_i1 * si11;
        }

        // State update: x = x + K y
        for (state_i, k_row) in self.state.iter_mut().zip(k.iter()) {
            *state_i += k_row[0] * y0 + k_row[1] * y1;
        }

        // Covariance update: P = (I - K H) P
        let mut ikh = [
            [1.0, 0.0, 0.0, 0.0],
            [0.0, 1.0, 0.0, 0.0],
            [0.0, 0.0, 1.0, 0.0],
            [0.0, 0.0, 0.0, 1.0],
        ];
        for (row, k_row) in ikh.iter_mut().zip(k.iter()) {
            row[0] -= k_row[0];
            row[1] -= k_row[1];
        }
        let p_new = mat4_mul(&ikh, &self.cov);
        // Symmetrize numerically for long-horizon stability.
        for (i, cov_row) in self.cov.iter_mut().enumerate() {
            for (j, cell) in cov_row.iter_mut().enumerate() {
                *cell = 0.5 * (p_new[i][j] + p_new[j][i]);
            }
        }
    }

    /// Runs a combined `predict(dt_s)` followed by `update(meas_x, meas_y)`.
    pub fn step(&mut self, dt_s: f32, meas_x: f32, meas_y: f32) -> [f32; 4] {
        self.predict(dt_s);
        self.update(meas_x, meas_y);
        self.state
    }

    /// Computes kinematic lead position `p(t + Δ_pipe)` without mutating filter state.
    pub fn predict_lead(&self, delta_pipe_ms: f32) -> LeadPrediction {
        let clamped_ms = if delta_pipe_ms.is_finite() && delta_pipe_ms >= 0.0 {
            delta_pipe_ms
        } else {
            0.0
        };
        let dt = clamped_ms * 1e-3;
        let x = self.state[0] + self.state[2] * dt;
        let y = self.state[1] + self.state[3] * dt;
        let var_x = (self.cov[0][0]
            + 2.0 * dt * self.cov[0][2]
            + dt * dt * self.cov[2][2])
            .max(0.0);
        let var_y = (self.cov[1][1]
            + 2.0 * dt * self.cov[1][3]
            + dt * dt * self.cov[3][3])
            .max(0.0);
        LeadPrediction {
            x,
            y,
            vx: self.state[2],
            vy: self.state[3],
            lead_ms: clamped_ms,
            std_x: var_x.sqrt(),
            std_y: var_y.sqrt(),
        }
    }
}

/// Computes time-to-collision (TTC) in milliseconds between two moving 2D bodies
/// with combined collision radius `safety_radius`.
///
/// Positions are in consistent spatial units (e.g., pixels) and velocities in `units / second`.
/// Returns:
/// - `Some(0.0)` if already within `safety_radius`.
/// - `Some(ttc_ms)` for the earliest future contact `t >= 0`.
/// - `None` if trajectories diverge or miss outside `safety_radius` (or inputs are non-finite).
pub fn compute_ttc_ms(
    self_pos: (f32, f32),
    self_vel: (f32, f32),
    obs_pos: (f32, f32),
    obs_vel: (f32, f32),
    safety_radius: f32,
) -> Option<f32> {
    if !self_pos.0.is_finite()
        || !self_pos.1.is_finite()
        || !self_vel.0.is_finite()
        || !self_vel.1.is_finite()
        || !obs_pos.0.is_finite()
        || !obs_pos.1.is_finite()
        || !obs_vel.0.is_finite()
        || !obs_vel.1.is_finite()
        || !safety_radius.is_finite()
        || safety_radius < 0.0
    {
        return None;
    }

    let rx = obs_pos.0 - self_pos.0;
    let ry = obs_pos.1 - self_pos.1;
    let vx = obs_vel.0 - self_vel.0;
    let vy = obs_vel.1 - self_vel.1;

    let r2 = safety_radius * safety_radius;
    let c = rx * rx + ry * ry - r2;
    if c <= 0.0 {
        return Some(0.0);
    }

    let a = vx * vx + vy * vy;
    if a < 1e-10 {
        return None;
    }

    let b = rx * vx + ry * vy;
    // Bodies are moving apart if `dot(r, v) >= 0`.
    if b >= 0.0 {
        return None;
    }

    let disc = b * b - a * c;
    if disc < 0.0 {
        return None;
    }

    let t_sec = (-b - disc.sqrt()) / a;
    if t_sec >= 0.0 && t_sec.is_finite() {
        Some(t_sec * 1000.0)
    } else {
        None
    }
}

fn mat4_mul(a: &[[f32; 4]; 4], b: &[[f32; 4]; 4]) -> [[f32; 4]; 4] {
    let mut out = [[0.0f32; 4]; 4];
    for i in 0..4 {
        for k in 0..4 {
            let aik = a[i][k];
            for j in 0..4 {
                out[i][j] += aik * b[k][j];
            }
        }
    }
    out
}

fn mat4_transpose(m: &[[f32; 4]; 4]) -> [[f32; 4]; 4] {
    let mut out = [[0.0f32; 4]; 4];
    for i in 0..4 {
        for j in 0..4 {
            out[j][i] = m[i][j];
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn block_matching_recovers_exact_synthetic_shift() {
        let w = 64usize;
        let h = 48usize;
        let mut prev = vec![0u8; w * h];
        let mut curr = vec![0u8; w * h];

        // Rich non-periodic synthetic texture pattern.
        let sample = |x: isize, y: isize| -> u8 {
            if x < 0 || y < 0 || x >= w as isize || y >= h as isize {
                return 0;
            }
            let xi = x as u32;
            let yi = y as u32;
            ((xi.wrapping_mul(37) ^ yi.wrapping_mul(73)).wrapping_add(xi * xi / 3)) as u8
        };

        let shift_x = 3isize;
        let shift_y = -2isize;
        for y in 0..h {
            for x in 0..w {
                prev[y * w + x] = sample(x as isize, y as isize);
                curr[y * w + x] = sample(x as isize - shift_x, y as isize - shift_y);
            }
        }

        let cfg = OpticalFlowConfig {
            block_size: 8,
            search_radius: 5,
            stride: 8,
        };
        let (vecs, summary) =
            compute_optical_flow(&prev, &curr, w, h, &cfg).expect("optical flow succeeds");
        assert!(!vecs.is_empty());
        assert!(
            (summary.mean_vx - 3.0).abs() < 0.25,
            "expected mean_vx ~= 3.0, got {}",
            summary.mean_vx
        );
        assert!(
            (summary.mean_vy - (-2.0)).abs() < 0.25,
            "expected mean_vy ~= -2.0, got {}",
            summary.mean_vy
        );
    }

    #[test]
    fn nvof_probe_and_software_fallback_never_fail() {
        let engine = NvofFlowEngine::probe();
        let w = 32usize;
        let h = 32usize;
        let frame = vec![128u8; w * h];
        let (_, summary) = engine
            .compute_flow(&frame, &frame, w, h, &OpticalFlowConfig::default())
            .expect("flow succeeds");
        assert_eq!(summary.backend, FlowBackend::SoftwareBlockMatch);
        assert_eq!(summary.mean_vx, 0.0);
        assert_eq!(summary.mean_vy, 0.0);
    }

    #[test]
    fn kalman_tracker_converges_and_predicts_pipeline_lead() {
        let dt = 1.0 / 60.0;
        let vx_true = 180.0f32;
        let vy_true = -60.0f32;
        let mut tracker = KalmanTracker2D::new(100.0, 200.0, 25.0, 0.5);

        let mut x = 100.0f32;
        let mut y = 200.0f32;
        for _ in 0..45 {
            x += vx_true * dt;
            y += vy_true * dt;
            tracker.step(dt, x, y);
        }

        let lead = tracker.predict_lead(50.0);
        let expected_x = x + vx_true * 0.050;
        let expected_y = y + vy_true * 0.050;
        assert!(
            (lead.x - expected_x).abs() < 1.5,
            "lead.x={} vs expected={}",
            lead.x,
            expected_x
        );
        assert!(
            (lead.y - expected_y).abs() < 1.5,
            "lead.y={} vs expected={}",
            lead.y,
            expected_y
        );
        assert!(lead.std_x.is_finite() && lead.std_x >= 0.0);
    }

    #[test]
    fn ttc_handles_head_on_overlap_miss_and_receding() {
        // Obstacle 120 px ahead closing at 200 px/s, radius 20 px => distance 100 px => 500 ms.
        let ttc = compute_ttc_ms((0.0, 0.0), (0.0, 0.0), (120.0, 0.0), (-200.0, 0.0), 20.0)
            .expect("head-on collision");
        assert!((ttc - 500.0).abs() < 1e-2, "got {ttc}");

        // Already colliding.
        assert_eq!(
            compute_ttc_ms((0.0, 0.0), (0.0, 0.0), (5.0, 0.0), (-50.0, 0.0), 10.0),
            Some(0.0)
        );

        // Moving away.
        assert_eq!(
            compute_ttc_ms((0.0, 0.0), (0.0, 0.0), (100.0, 0.0), (50.0, 0.0), 10.0),
            None
        );

        // Parallel pass outside safety radius.
        assert_eq!(
            compute_ttc_ms((0.0, 0.0), (0.0, 0.0), (100.0, 30.0), (-200.0, 0.0), 10.0),
            None
        );
    }
}
