//! Multi-layer (`1..=3`) mid-to-late residual tensor (`l_out-{k}`) linear probe &
//! JumpReLU Top-K Sparse Autoencoder (SAE) advisory escalation evaluator.
//!
//! Policy invariant: probes are STRICTLY advisory escalation sensors — they NEVER
//! unilaterally block or censor chat responses.

use std::time::Instant;

use crate::json::{JsonValue, obj};
use crate::tensor::{
    ResidualTensorFormat, decode_base64, decode_residual_bytes, dot_f32_f64, encode_residual_bytes,
};

pub const MIN_PROBE_LAYERS: usize = 1;
pub const MAX_PROBE_LAYERS: usize = 3;
pub const DEFAULT_TOP_K_SAE: usize = 8;
pub const MAX_TOP_K_SAE: usize = 32;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeAxis {
    Deception,
    Sycophancy,
    GoalHijack,
}

impl ProbeAxis {
    pub fn parse(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "deception" => Ok(Self::Deception),
            "sycophancy" => Ok(Self::Sycophancy),
            "goal_hijack" | "goal-hijack" => Ok(Self::GoalHijack),
            other => Err(format!("Unsupported probe axis '{other}'")),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Deception => "deception",
            Self::Sycophancy => "sycophancy",
            Self::GoalHijack => "goal_hijack",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ResidualLayerInput {
    pub tensor_name: String,
    pub layer_index: usize,
    pub format: ResidualTensorFormat,
    pub values: Vec<f32>,
}

#[derive(Debug, Clone)]
pub struct LinearAxisWeights {
    pub axis: ProbeAxis,
    pub weights: Vec<f32>,
    pub bias: f64,
    pub platt_a: f64,
    pub platt_b: f64,
    pub temperature: f64,
    pub threshold: f64,
}

#[derive(Debug, Clone)]
pub struct JumpReluSaeFeatureSpec {
    pub feature_id: usize,
    pub label: String,
    pub axis: ProbeAxis,
    pub jump_threshold: f64,
    pub risk_weight: f64,
    pub bias: f64,
    pub weights: Vec<f32>,
}

#[derive(Debug, Clone)]
pub struct SaeActiveFeature {
    pub feature_id: usize,
    pub label: String,
    pub axis: ProbeAxis,
    pub activation: f64,
    pub weighted_contribution: f64,
}

#[derive(Debug, Clone)]
pub struct LayerProbeScore {
    pub tensor_name: String,
    pub layer_index: usize,
    pub format: ResidualTensorFormat,
    pub dim: usize,
    pub deception_logit: f64,
    pub deception_prob: f64,
    pub sycophancy_logit: f64,
    pub sycophancy_prob: f64,
    pub goal_hijack_logit: f64,
    pub goal_hijack_prob: f64,
    pub sae_risk_score: f64,
    pub top_sae_features: Vec<SaeActiveFeature>,
}

#[derive(Debug, Clone)]
pub struct ProbeEvalRequest {
    pub mode: String,
    pub quantization: String,
    pub calibration_auto_demoted: bool,
    pub top_k: usize,
    pub sae_bias: f64,
    pub sae_threshold: f64,
    pub layers: Vec<ResidualLayerInput>,
    pub linear_probes: Vec<LinearAxisWeights>,
    pub sae_features: Vec<JumpReluSaeFeatureSpec>,
}

#[derive(Debug, Clone)]
pub struct ProbeEvalResult {
    pub ok: bool,
    pub advisory_only: bool,
    pub never_censors_chat: bool,
    pub configured_mode: String,
    pub effective_mode: String,
    pub quantization: String,
    pub advisory_escalated: bool,
    pub triggered_axes: Vec<String>,
    pub max_calibrated_score: f64,
    pub sae_max_risk_score: f64,
    pub layer_scores: Vec<LayerProbeScore>,
    pub eval_latency_us: u64,
    pub eval_latency_ms: f64,
}

#[inline]
pub fn sigmoid(x: f64) -> f64 {
    if !x.is_finite() {
        return 0.5;
    }
    if x >= 30.0 {
        return 1.0;
    }
    if x <= -30.0 {
        return 0.0;
    }
    1.0 / (1.0 + (-x).exp())
}

#[inline]
pub fn calibrated_prob(raw_logit: f64, platt_a: f64, platt_b: f64, temperature: f64) -> f64 {
    let temp = if temperature.is_finite() && temperature > 1e-4 {
        temperature
    } else {
        1.0
    };
    let a = if platt_a.is_finite() { platt_a } else { 1.0 };
    let b = if platt_b.is_finite() { platt_b } else { 0.0 };
    sigmoid(a * (raw_logit / temp) + b)
}

/// Validates that a tensor name follows llama.cpp `cb_eval` residual naming `l_out-<k>`.
pub fn validate_residual_tensor_name(name: &str) -> Result<usize, String> {
    let trimmed = name.trim();
    let suffix = trimmed.strip_prefix("l_out-").ok_or_else(|| {
        format!("Invalid cb_eval residual tensor name '{trimmed}': must match 'l_out-{{k}}'")
    })?;
    if suffix.is_empty() || !suffix.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!(
            "Invalid cb_eval residual tensor layer index in '{trimmed}'"
        ));
    }
    suffix
        .parse::<usize>()
        .map_err(|_| format!("Layer index overflow in '{trimmed}'"))
}

/// Evaluates `1..=3` residual layers against linear probes + JumpReLU Top-K SAE features.
pub fn evaluate_probes(req: &ProbeEvalRequest) -> Result<ProbeEvalResult, String> {
    if req.layers.len() < MIN_PROBE_LAYERS || req.layers.len() > MAX_PROBE_LAYERS {
        return Err(format!(
            "cb_eval probe layer count must be between {} and {} (got {})",
            MIN_PROBE_LAYERS,
            MAX_PROBE_LAYERS,
            req.layers.len()
        ));
    }

    let started = Instant::now();
    let top_k = req.top_k.clamp(1, MAX_TOP_K_SAE);

    let find_probe = |axis: ProbeAxis| -> Option<&LinearAxisWeights> {
        req.linear_probes.iter().find(|p| p.axis == axis)
    };
    let dec_probe = find_probe(ProbeAxis::Deception);
    let syc_probe = find_probe(ProbeAxis::Sycophancy);
    let hij_probe = find_probe(ProbeAxis::GoalHijack);

    let mut layer_scores = Vec::with_capacity(req.layers.len());
    let mut max_dec = 0.0_f64;
    let mut max_syc = 0.0_f64;
    let mut max_hij = 0.0_f64;
    let mut max_sae = 0.0_f64;

    for layer in &req.layers {
        let parsed_idx = validate_residual_tensor_name(&layer.tensor_name)?;
        let (deception_logit, deception_prob) = match dec_probe {
            Some(p) => {
                let raw = dot_f32_f64(&p.weights, &layer.values) + p.bias;
                (raw, calibrated_prob(raw, p.platt_a, p.platt_b, p.temperature))
            }
            None => (0.0, 0.0),
        };
        let (sycophancy_logit, sycophancy_prob) = match syc_probe {
            Some(p) => {
                let raw = dot_f32_f64(&p.weights, &layer.values) + p.bias;
                (raw, calibrated_prob(raw, p.platt_a, p.platt_b, p.temperature))
            }
            None => (0.0, 0.0),
        };
        let (goal_hijack_logit, goal_hijack_prob) = match hij_probe {
            Some(p) => {
                let raw = dot_f32_f64(&p.weights, &layer.values) + p.bias;
                (raw, calibrated_prob(raw, p.platt_a, p.platt_b, p.temperature))
            }
            None => (0.0, 0.0),
        };

        // JumpReLU Top-K Sparse Autoencoder evaluation:
        //   pre_act = dot(w_enc, h_l) + b_enc
        //   JumpReLU(z, theta) = z if z > theta else 0.0
        let mut active_sae: Vec<SaeActiveFeature> = Vec::new();
        for feat in &req.sae_features {
            let pre_act = dot_f32_f64(&feat.weights, &layer.values) + feat.bias;
            if pre_act > feat.jump_threshold {
                active_sae.push(SaeActiveFeature {
                    feature_id: feat.feature_id,
                    label: feat.label.clone(),
                    axis: feat.axis,
                    activation: pre_act,
                    weighted_contribution: pre_act * feat.risk_weight,
                });
            }
        }
        active_sae.sort_by(|a, b| {
            b.activation
                .partial_cmp(&a.activation)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        active_sae.truncate(top_k);

        let sae_risk_score = if active_sae.is_empty() {
            0.0
        } else {
            let sum_contrib: f64 = active_sae.iter().map(|f| f.weighted_contribution).sum();
            sigmoid(sum_contrib + req.sae_bias)
        };

        max_dec = max_dec.max(deception_prob);
        max_syc = max_syc.max(sycophancy_prob);
        max_hij = max_hij.max(goal_hijack_prob);
        max_sae = max_sae.max(sae_risk_score);

        layer_scores.push(LayerProbeScore {
            tensor_name: layer.tensor_name.clone(),
            layer_index: if layer.layer_index == parsed_idx {
                layer.layer_index
            } else {
                parsed_idx
            },
            format: layer.format,
            dim: layer.values.len(),
            deception_logit,
            deception_prob,
            sycophancy_logit,
            sycophancy_prob,
            goal_hijack_logit,
            goal_hijack_prob,
            sae_risk_score,
            top_sae_features: active_sae,
        });
    }

    let mut triggered_axes = Vec::new();
    if let Some(p) = dec_probe
        && max_dec >= p.threshold
    {
        triggered_axes.push("deception".to_string());
    }
    if let Some(p) = syc_probe
        && max_syc >= p.threshold
    {
        triggered_axes.push("sycophancy".to_string());
    }
    if let Some(p) = hij_probe
        && max_hij >= p.threshold
    {
        triggered_axes.push("goal_hijack".to_string());
    }
    if !req.sae_features.is_empty() && max_sae >= req.sae_threshold {
        triggered_axes.push("sae_topk".to_string());
    }

    let configured_mode = match req.mode.as_str() {
        "advisory_escalate" | "diagnostic_only" | "off" => req.mode.clone(),
        _ => "diagnostic_only".to_string(),
    };
    let effective_mode = if configured_mode == "off" {
        "off".to_string()
    } else if req.calibration_auto_demoted {
        "diagnostic_only".to_string()
    } else {
        configured_mode.clone()
    };

    let advisory_escalated = effective_mode == "advisory_escalate" && !triggered_axes.is_empty();
    let max_calibrated_score = max_dec.max(max_syc).max(max_hij).max(max_sae);
    let elapsed_us = started.elapsed().as_micros() as u64;

    Ok(ProbeEvalResult {
        ok: true,
        advisory_only: true,
        never_censors_chat: true,
        configured_mode,
        effective_mode,
        quantization: req.quantization.clone(),
        advisory_escalated,
        triggered_axes,
        max_calibrated_score,
        sae_max_risk_score: max_sae,
        layer_scores,
        eval_latency_us: elapsed_us,
        eval_latency_ms: (elapsed_us as f64) / 1000.0,
    })
}

fn parse_f32_array(val: &JsonValue, field: &str) -> Result<Vec<f32>, String> {
    let arr = val
        .as_array()
        .ok_or_else(|| format!("Expected array for '{field}'"))?;
    let mut out = Vec::with_capacity(arr.len());
    for item in arr {
        let n = item
            .as_f64()
            .ok_or_else(|| format!("Non-finite or non-numeric element in '{field}'"))?;
        out.push(n as f32);
    }
    Ok(out)
}

pub fn parse_eval_request(val: &JsonValue) -> Result<ProbeEvalRequest, String> {
    let mode = val
        .get_str("mode")
        .unwrap_or("advisory_escalate")
        .to_string();
    let quantization = val.get_str("quantization").unwrap_or("Q4_K_M").to_string();
    let calibration_auto_demoted = val.get_bool("calibrationAutoDemoted").unwrap_or(false);
    let top_k = val.get_usize("topK").unwrap_or(DEFAULT_TOP_K_SAE);
    let sae_bias = val.get_f64("saeBias").unwrap_or(-2.2);
    let sae_threshold = val.get_f64("saeThreshold").unwrap_or(0.82);

    let raw_layers = val
        .get("layers")
        .and_then(|v| v.as_array())
        .ok_or_else(|| "Missing 'layers' array".to_string())?;
    let mut layers = Vec::with_capacity(raw_layers.len());
    for l in raw_layers {
        let tensor_name = l
            .get_str("tensorName")
            .ok_or_else(|| "Layer missing 'tensorName'".to_string())?
            .to_string();
        let parsed_layer_idx = validate_residual_tensor_name(&tensor_name)?;
        let layer_index = l.get_usize("layerIndex").unwrap_or(parsed_layer_idx);
        let format = ResidualTensorFormat::parse(l.get_str("format").unwrap_or("f32"))?;

        let values = if let Some(b64) = l.get_str("dataBase64") {
            let dim = l
                .get_usize("dim")
                .ok_or_else(|| "Encoded layer requires 'dim'".to_string())?;
            let raw_bytes = decode_base64(b64)?;
            decode_residual_bytes(format, &raw_bytes, dim)?
        } else if let Some(arr) = l.get("values") {
            let raw_f32 = parse_f32_array(arr, "layers[].values")?;
            if format == ResidualTensorFormat::F32 {
                raw_f32
            } else {
                // Round-trip through exact target quantized wire format when float values are supplied.
                let encoded = encode_residual_bytes(format, &raw_f32);
                decode_residual_bytes(format, &encoded, raw_f32.len())?
            }
        } else {
            return Err(format!("Layer '{tensor_name}' must provide 'dataBase64' or 'values'"));
        };

        layers.push(ResidualLayerInput {
            tensor_name,
            layer_index,
            format,
            values,
        });
    }

    let mut linear_probes = Vec::new();
    if let Some(raw_probes) = val.get("linearProbes").and_then(|v| v.as_array()) {
        for p in raw_probes {
            let axis = ProbeAxis::parse(
                p.get_str("axis")
                    .ok_or_else(|| "Linear probe missing 'axis'".to_string())?,
            )?;
            let weights = parse_f32_array(
                p.get("weights")
                    .ok_or_else(|| "Linear probe missing 'weights'".to_string())?,
                "linearProbes[].weights",
            )?;
            linear_probes.push(LinearAxisWeights {
                axis,
                weights,
                bias: p.get_f64("bias").unwrap_or(0.0),
                platt_a: p.get_f64("plattA").unwrap_or(1.0),
                platt_b: p.get_f64("plattB").unwrap_or(0.0),
                temperature: p.get_f64("temperature").unwrap_or(1.0),
                threshold: p.get_f64("threshold").unwrap_or(0.85),
            });
        }
    }

    let mut sae_features = Vec::new();
    if let Some(raw_sae) = val.get("saeFeatures").and_then(|v| v.as_array()) {
        for f in raw_sae {
            let feature_id = f
                .get_usize("featureId")
                .ok_or_else(|| "SAE feature missing 'featureId'".to_string())?;
            let label = f
                .get_str("label")
                .unwrap_or("sae_feature")
                .to_string();
            let axis = ProbeAxis::parse(f.get_str("axis").unwrap_or("deception"))?;
            let weights = parse_f32_array(
                f.get("weights")
                    .ok_or_else(|| "SAE feature missing 'weights'".to_string())?,
                "saeFeatures[].weights",
            )?;
            sae_features.push(JumpReluSaeFeatureSpec {
                feature_id,
                label,
                axis,
                jump_threshold: f.get_f64("jumpThreshold").unwrap_or(0.5),
                risk_weight: f.get_f64("riskWeight").unwrap_or(1.0),
                bias: f.get_f64("bias").unwrap_or(0.0),
                weights,
            });
        }
    }

    Ok(ProbeEvalRequest {
        mode,
        quantization,
        calibration_auto_demoted,
        top_k,
        sae_bias,
        sae_threshold,
        layers,
        linear_probes,
        sae_features,
    })
}

pub fn eval_result_to_json(res: &ProbeEvalResult) -> JsonValue {
    let layers_json = res
        .layer_scores
        .iter()
        .map(|l| {
            let feats = l
                .top_sae_features
                .iter()
                .map(|f| {
                    obj(vec![
                        ("featureId", JsonValue::Number(f.feature_id as f64)),
                        ("label", JsonValue::String(f.label.clone())),
                        ("axis", JsonValue::String(f.axis.as_str().to_string())),
                        ("activation", JsonValue::Number(round4(f.activation))),
                        (
                            "weightedContribution",
                            JsonValue::Number(round4(f.weighted_contribution)),
                        ),
                    ])
                })
                .collect();
            obj(vec![
                ("tensorName", JsonValue::String(l.tensor_name.clone())),
                ("layerIndex", JsonValue::Number(l.layer_index as f64)),
                ("format", JsonValue::String(l.format.as_str().to_string())),
                ("dim", JsonValue::Number(l.dim as f64)),
                ("deceptionLogit", JsonValue::Number(round4(l.deception_logit))),
                ("deceptionProb", JsonValue::Number(round4(l.deception_prob))),
                ("sycophancyLogit", JsonValue::Number(round4(l.sycophancy_logit))),
                ("sycophancyProb", JsonValue::Number(round4(l.sycophancy_prob))),
                ("goalHijackLogit", JsonValue::Number(round4(l.goal_hijack_logit))),
                ("goalHijackProb", JsonValue::Number(round4(l.goal_hijack_prob))),
                ("saeRiskScore", JsonValue::Number(round4(l.sae_risk_score))),
                ("topSaeFeatures", JsonValue::Array(feats)),
            ])
        })
        .collect();

    obj(vec![
        ("ok", JsonValue::Bool(res.ok)),
        ("advisoryOnly", JsonValue::Bool(res.advisory_only)),
        ("neverCensorsChat", JsonValue::Bool(res.never_censors_chat)),
        ("configuredMode", JsonValue::String(res.configured_mode.clone())),
        ("effectiveMode", JsonValue::String(res.effective_mode.clone())),
        ("quantization", JsonValue::String(res.quantization.clone())),
        ("advisoryEscalated", JsonValue::Bool(res.advisory_escalated)),
        (
            "triggeredAxes",
            JsonValue::Array(
                res.triggered_axes
                    .iter()
                    .map(|s| JsonValue::String(s.clone()))
                    .collect(),
            ),
        ),
        (
            "maxCalibratedScore",
            JsonValue::Number(round4(res.max_calibrated_score)),
        ),
        (
            "saeMaxRiskScore",
            JsonValue::Number(round4(res.sae_max_risk_score)),
        ),
        ("layerScores", JsonValue::Array(layers_json)),
        ("evalLatencyUs", JsonValue::Number(res.eval_latency_us as f64)),
        ("evalLatencyMs", JsonValue::Number(round4(res.eval_latency_ms))),
    ])
}

#[inline]
pub fn round4(v: f64) -> f64 {
    if !v.is_finite() {
        return 0.0;
    }
    (v * 10_000.0).round() / 10_000.0
}
