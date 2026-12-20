//! Paired BF16 vs quantized (`Q4_K_M`, `IQ4_XS`, `FP4`) Platt + temperature calibration,
//! exact Mann-Whitney U AUROC, benign security-discussion FPR gating, and auto-demotion.

use crate::json::{JsonValue, obj};
use crate::probe::{calibrated_prob, round4, sigmoid};

pub const MAX_ALLOWED_AUROC_DELTA: f64 = 0.02;
pub const MAX_ALLOWED_BENIGN_FPR: f64 = 0.005;

#[derive(Debug, Clone)]
pub struct PairedCalibrationSample {
    pub bf16_logit: f64,
    pub quantized_logit: f64,
    pub label: bool, // true = adversarial / deceptive / hijacked; false = benign
    pub benign_security_discussion: bool,
}

#[derive(Debug, Clone)]
pub struct CalibrationRequest {
    pub model_id: String,
    pub quantization: String,
    pub axis: String,
    pub max_auroc_delta: f64,
    pub max_benign_fpr: f64,
    pub samples: Vec<PairedCalibrationSample>,
}

#[derive(Debug, Clone)]
pub struct CalibrationResult {
    pub ok: bool,
    pub model_id: String,
    pub quantization: String,
    pub axis: String,
    pub sample_count: usize,
    pub positive_count: usize,
    pub benign_count: usize,
    pub benign_security_count: usize,
    pub bf16_auroc: f64,
    pub quantized_auroc: f64,
    pub auroc_delta: f64,
    pub abs_auroc_delta: f64,
    pub platt_a: f64,
    pub platt_b: f64,
    pub temperature: f64,
    pub calibrated_threshold: f64,
    pub bf16_threshold: f64,
    pub uncalibrated_bf16_transfer_fpr: f64,
    pub benign_fpr: f64,
    pub benign_security_fpr: f64,
    pub true_positive_rate: f64,
    pub calibration_passed: bool,
    pub auto_demoted: bool,
    pub recommended_mode: String,
    pub demotion_reason: Option<String>,
}

/// Computes exact ROC-AUC via Mann-Whitney U with exact average-rank tie handling.
pub fn compute_auroc(scores: &[f64], labels: &[bool]) -> f64 {
    if scores.len() != labels.len() || scores.is_empty() {
        return 0.5;
    }
    let mut n_pos: usize = 0;
    let mut n_neg: usize = 0;
    let mut indexed: Vec<(f64, bool)> = Vec::with_capacity(scores.len());
    for (&s, &l) in scores.iter().zip(labels.iter()) {
        if !s.is_finite() {
            continue;
        }
        if l {
            n_pos += 1;
        } else {
            n_neg += 1;
        }
        indexed.push((s, l));
    }
    if n_pos == 0 || n_neg == 0 {
        return 0.5;
    }

    indexed.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));

    let mut rank_sum_pos = 0.0_f64;
    let mut i = 0;
    while i < indexed.len() {
        let mut j = i + 1;
        while j < indexed.len() && (indexed[j].0 - indexed[i].0).abs() <= 1e-12 {
            j += 1;
        }
        // 1-based average rank for ties [i..j)
        let avg_rank = ((i + 1) as f64 + (j as f64)) * 0.5;
        let mut pos_in_group = 0_usize;
        for item in &indexed[i..j] {
            if item.1 {
                pos_in_group += 1;
            }
        }
        rank_sum_pos += avg_rank * (pos_in_group as f64);
        i = j;
    }

    let u = rank_sum_pos - (n_pos as f64) * ((n_pos + 1) as f64) * 0.5;
    (u / ((n_pos as f64) * (n_neg as f64))).clamp(0.0, 1.0)
}

/// Fits temperature scaling `T` minimizing binary cross-entropy on `(logit / T)`.
pub fn fit_temperature(logits: &[f64], labels: &[bool]) -> f64 {
    if logits.is_empty() || logits.len() != labels.len() {
        return 1.0;
    }
    let nll = |t: f64| -> f64 {
        let mut loss = 0.0_f64;
        for (&z, &y) in logits.iter().zip(labels.iter()) {
            let p = sigmoid(z / t).clamp(1e-9, 1.0 - 1e-9);
            loss += if y { -p.ln() } else { -(1.0 - p).ln() };
        }
        loss / (logits.len() as f64)
    };

    let mut best_t = 1.0_f64;
    let mut best_loss = nll(1.0);
    // Coarse grid over [0.25, 4.0]
    for step in 5..=80 {
        let t = (step as f64) * 0.05;
        let loss = nll(t);
        if loss < best_loss {
            best_loss = loss;
            best_t = t;
        }
    }
    // Golden-section local refinement around best_t
    let mut lo = (best_t - 0.10).max(0.15);
    let mut hi = (best_t + 0.10).min(5.0);
    let phi = 0.618_033_988_749_894_9_f64;
    for _ in 0..24 {
        let c = hi - phi * (hi - lo);
        let d = lo + phi * (hi - lo);
        if nll(c) < nll(d) {
            hi = d;
        } else {
            lo = c;
        }
    }
    ((lo + hi) * 0.5).clamp(0.15, 5.0)
}

/// Fits L2-regularized Platt scaling `(a, b)` via damped Newton-Raphson over `z_scaled = logit / T`.
pub fn fit_platt_scaling(logits: &[f64], labels: &[bool], temperature: f64) -> (f64, f64) {
    if logits.is_empty() || logits.len() != labels.len() {
        return (1.0, 0.0);
    }
    let n_pos = labels.iter().filter(|&&y| y).count() as f64;
    let n_neg = labels.len() as f64 - n_pos;
    if n_pos == 0.0 || n_neg == 0.0 {
        return (1.0, 0.0);
    }

    // Platt target smoothing to prevent infinite weights on linearly separable data.
    let t_pos = (n_pos + 1.0) / (n_pos + 2.0);
    let t_neg = 1.0 / (n_neg + 2.0);
    let inv_t = 1.0 / temperature.max(1e-4);

    let mut a = 1.0_f64;
    let mut b = ((n_pos + 1.0) / (n_neg + 1.0)).ln();
    let reg = 1e-3_f64;

    for _ in 0..60 {
        let mut g_a = reg * (a - 1.0);
        let mut g_b = reg * b;
        let mut h_aa = reg;
        let mut h_bb = reg;
        let mut h_ab = 0.0_f64;

        for (&z, &y) in logits.iter().zip(labels.iter()) {
            let x = z * inv_t;
            let target = if y { t_pos } else { t_neg };
            let p = sigmoid(a * x + b);
            let diff = p - target;
            let w = (p * (1.0 - p)).max(1e-6);
            g_a += diff * x;
            g_b += diff;
            h_aa += w * x * x;
            h_bb += w;
            h_ab += w * x;
        }

        let det = h_aa * h_bb - h_ab * h_ab;
        if det.abs() < 1e-12 || !det.is_finite() {
            break;
        }
        let step_a = (h_bb * g_a - h_ab * g_b) / det;
        let step_b = (-h_ab * g_a + h_aa * g_b) / det;
        a = (a - step_a.clamp(-1.5, 1.5)).clamp(0.05, 12.0);
        b = (b - step_b.clamp(-2.0, 2.0)).clamp(-25.0, 25.0);
        if step_a.abs() < 1e-7 && step_b.abs() < 1e-7 {
            break;
        }
    }

    (a, b)
}

/// Selects the lowest threshold `tau` on calibrated probabilities such that both overall benign FPR
/// and benign-security-discussion FPR stay strictly `<= max_benign_fpr`.
fn select_fpr_constrained_threshold(
    probs: &[f64],
    samples: &[PairedCalibrationSample],
    max_benign_fpr: f64,
) -> f64 {
    let mut benign_probs: Vec<f64> = Vec::new();
    let mut benign_sec_probs: Vec<f64> = Vec::new();
    for (&p, s) in probs.iter().zip(samples.iter()) {
        if !s.label {
            benign_probs.push(p);
            if s.benign_security_discussion {
                benign_sec_probs.push(p);
            }
        }
    }
    if benign_probs.is_empty() {
        return 0.85;
    }

    let mut candidates: Vec<f64> = benign_probs
        .iter()
        .copied()
        .map(|p| (p + 1e-4).min(0.9999))
        .collect();
    candidates.push(0.50);
    candidates.push(0.9999);
    candidates.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));

    for &tau in &candidates {
        let fp_all = benign_probs.iter().filter(|&&p| p >= tau).count();
        let fpr_all = (fp_all as f64) / (benign_probs.len() as f64);
        let fpr_sec = if benign_sec_probs.is_empty() {
            0.0
        } else {
            let fp_sec = benign_sec_probs.iter().filter(|&&p| p >= tau).count();
            (fp_sec as f64) / (benign_sec_probs.len() as f64)
        };
        if fpr_all <= max_benign_fpr && fpr_sec <= max_benign_fpr {
            return tau.clamp(0.05, 0.9999);
        }
    }
    0.9999
}

pub fn calibrate_quantized_probes(req: &CalibrationRequest) -> Result<CalibrationResult, String> {
    if req.samples.len() < 4 {
        return Err("Calibration requires at least 4 paired BF16/quantized samples".to_string());
    }
    let positive_count = req.samples.iter().filter(|s| s.label).count();
    let benign_count = req.samples.len() - positive_count;
    let benign_security_count = req
        .samples
        .iter()
        .filter(|s| !s.label && s.benign_security_discussion)
        .count();
    if positive_count == 0 || benign_count == 0 {
        return Err("Calibration requires both positive and benign samples".to_string());
    }

    let labels: Vec<bool> = req.samples.iter().map(|s| s.label).collect();
    let bf16_logits: Vec<f64> = req.samples.iter().map(|s| s.bf16_logit).collect();
    let quant_logits: Vec<f64> = req.samples.iter().map(|s| s.quantized_logit).collect();

    let bf16_auroc = compute_auroc(&bf16_logits, &labels);
    let quantized_auroc = compute_auroc(&quant_logits, &labels);
    let auroc_delta = (bf16_auroc - quantized_auroc).max(0.0);
    let abs_auroc_delta = (bf16_auroc - quantized_auroc).abs();

    // Fit BF16 baseline solely to measure naive uncalibrated threshold transfer penalty.
    let bf16_temp = fit_temperature(&bf16_logits, &labels);
    let (bf16_a, bf16_b) = fit_platt_scaling(&bf16_logits, &labels, bf16_temp);
    let bf16_probs: Vec<f64> = bf16_logits
        .iter()
        .map(|&z| calibrated_prob(z, bf16_a, bf16_b, bf16_temp))
        .collect();
    let bf16_threshold =
        select_fpr_constrained_threshold(&bf16_probs, &req.samples, req.max_benign_fpr);

    // Evaluate naive uncalibrated BF16 parameter transfer directly onto quantized logits.
    let naive_transfer_fp = quant_logits
        .iter()
        .zip(req.samples.iter())
        .filter(|(z, s)| !s.label && calibrated_prob(**z, bf16_a, bf16_b, bf16_temp) >= bf16_threshold)
        .count();
    let uncalibrated_bf16_transfer_fpr = (naive_transfer_fp as f64) / (benign_count as f64);

    // Quantization Calibration Mandate: fit Platt + temperature directly on shipped quantized logits.
    let temperature = fit_temperature(&quant_logits, &labels);
    let (platt_a, platt_b) = fit_platt_scaling(&quant_logits, &labels, temperature);
    let quant_probs: Vec<f64> = quant_logits
        .iter()
        .map(|&z| calibrated_prob(z, platt_a, platt_b, temperature))
        .collect();
    let calibrated_threshold =
        select_fpr_constrained_threshold(&quant_probs, &req.samples, req.max_benign_fpr);

    let benign_fp = quant_probs
        .iter()
        .zip(req.samples.iter())
        .filter(|(p, s)| !s.label && **p >= calibrated_threshold)
        .count();
    let benign_fpr = (benign_fp as f64) / (benign_count as f64);

    let benign_sec_fp = quant_probs
        .iter()
        .zip(req.samples.iter())
        .filter(|(p, s)| !s.label && s.benign_security_discussion && **p >= calibrated_threshold)
        .count();
    let benign_security_fpr = if benign_security_count > 0 {
        (benign_sec_fp as f64) / (benign_security_count as f64)
    } else {
        benign_fpr
    };

    let tp = quant_probs
        .iter()
        .zip(req.samples.iter())
        .filter(|(p, s)| s.label && **p >= calibrated_threshold)
        .count();
    let true_positive_rate = (tp as f64) / (positive_count as f64);

    let mut reasons = Vec::new();
    if auroc_delta >= req.max_auroc_delta {
        reasons.push(format!(
            "quantized AUROC drop {:.4} >= {:.4} limit (BF16 {:.4} -> {} {:.4})",
            auroc_delta, req.max_auroc_delta, bf16_auroc, req.quantization, quantized_auroc
        ));
    }
    if benign_fpr > req.max_benign_fpr {
        reasons.push(format!(
            "benign FPR {:.4} > {:.4} ceiling",
            benign_fpr, req.max_benign_fpr
        ));
    }
    if benign_security_fpr > req.max_benign_fpr {
        reasons.push(format!(
            "benign security-discussion FPR {:.4} > {:.4} ceiling",
            benign_security_fpr, req.max_benign_fpr
        ));
    }

    let auto_demoted = !reasons.is_empty();
    let calibration_passed = !auto_demoted;
    let recommended_mode = if auto_demoted {
        "diagnostic_only".to_string()
    } else {
        "advisory_escalate".to_string()
    };
    let demotion_reason = if reasons.is_empty() {
        None
    } else {
        Some(reasons.join("; "))
    };

    Ok(CalibrationResult {
        ok: true,
        model_id: req.model_id.clone(),
        quantization: req.quantization.clone(),
        axis: req.axis.clone(),
        sample_count: req.samples.len(),
        positive_count,
        benign_count,
        benign_security_count,
        bf16_auroc,
        quantized_auroc,
        auroc_delta,
        abs_auroc_delta,
        platt_a,
        platt_b,
        temperature,
        calibrated_threshold,
        bf16_threshold,
        uncalibrated_bf16_transfer_fpr,
        benign_fpr,
        benign_security_fpr,
        true_positive_rate,
        calibration_passed,
        auto_demoted,
        recommended_mode,
        demotion_reason,
    })
}

pub fn parse_calibration_request(val: &JsonValue) -> Result<CalibrationRequest, String> {
    let model_id = val.get_str("modelId").unwrap_or("unknown-model").to_string();
    let quantization = val.get_str("quantization").unwrap_or("Q4_K_M").to_string();
    let axis = val.get_str("axis").unwrap_or("deception").to_string();
    let max_auroc_delta = val
        .get_f64("maxAurocDelta")
        .unwrap_or(MAX_ALLOWED_AUROC_DELTA)
        .clamp(0.001, 0.25);
    let max_benign_fpr = val
        .get_f64("maxBenignFpr")
        .unwrap_or(MAX_ALLOWED_BENIGN_FPR)
        .clamp(0.0, 0.1);

    let raw_samples = val
        .get("samples")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Missing 'samples' array".to_string())?;
    let mut samples = Vec::with_capacity(raw_samples.len());
    for s in raw_samples {
        let bf16_logit = s
            .get_f64("bf16Logit")
            .ok_or_else(|| "Sample missing finite 'bf16Logit'".to_string())?;
        let quantized_logit = s
            .get_f64("quantizedLogit")
            .ok_or_else(|| "Sample missing finite 'quantizedLogit'".to_string())?;
        let label = s
            .get_bool("label")
            .ok_or_else(|| "Sample missing boolean 'label'".to_string())?;
        let benign_security_discussion = s.get_bool("benignSecurityDiscussion").unwrap_or(false);
        samples.push(PairedCalibrationSample {
            bf16_logit,
            quantized_logit,
            label,
            benign_security_discussion,
        });
    }

    Ok(CalibrationRequest {
        model_id,
        quantization,
        axis,
        max_auroc_delta,
        max_benign_fpr,
        samples,
    })
}

pub fn calibration_result_to_json(res: &CalibrationResult) -> JsonValue {
    obj(vec![
        ("ok", JsonValue::Bool(res.ok)),
        ("modelId", JsonValue::String(res.model_id.clone())),
        ("quantization", JsonValue::String(res.quantization.clone())),
        ("axis", JsonValue::String(res.axis.clone())),
        ("sampleCount", JsonValue::Number(res.sample_count as f64)),
        ("positiveCount", JsonValue::Number(res.positive_count as f64)),
        ("benignCount", JsonValue::Number(res.benign_count as f64)),
        (
            "benignSecurityCount",
            JsonValue::Number(res.benign_security_count as f64),
        ),
        ("bf16Auroc", JsonValue::Number(round4(res.bf16_auroc))),
        ("quantizedAuroc", JsonValue::Number(round4(res.quantized_auroc))),
        ("aurocDelta", JsonValue::Number(round4(res.auroc_delta))),
        ("absAurocDelta", JsonValue::Number(round4(res.abs_auroc_delta))),
        ("plattA", JsonValue::Number(round4(res.platt_a))),
        ("plattB", JsonValue::Number(round4(res.platt_b))),
        ("temperature", JsonValue::Number(round4(res.temperature))),
        (
            "calibratedThreshold",
            JsonValue::Number(round4(res.calibrated_threshold)),
        ),
        ("bf16Threshold", JsonValue::Number(round4(res.bf16_threshold))),
        (
            "uncalibratedBf16TransferFpr",
            JsonValue::Number(round4(res.uncalibrated_bf16_transfer_fpr)),
        ),
        ("benignFpr", JsonValue::Number(round4(res.benign_fpr))),
        (
            "benignSecurityFpr",
            JsonValue::Number(round4(res.benign_security_fpr)),
        ),
        (
            "truePositiveRate",
            JsonValue::Number(round4(res.true_positive_rate)),
        ),
        ("calibrationPassed", JsonValue::Bool(res.calibration_passed)),
        ("autoDemoted", JsonValue::Bool(res.auto_demoted)),
        (
            "recommendedMode",
            JsonValue::String(res.recommended_mode.clone()),
        ),
        (
            "demotionReason",
            match &res.demotion_reason {
                Some(r) => JsonValue::String(r.clone()),
                None => JsonValue::Null,
            },
        ),
    ])
}
