pub mod calibration;
pub mod json;
pub mod probe;
pub mod tensor;

use std::time::Instant;

use calibration::{calibration_result_to_json, calibrate_quantized_probes, parse_calibration_request};
use json::{JsonValue, obj};
use probe::{
    JumpReluSaeFeatureSpec, LinearAxisWeights, MAX_PROBE_LAYERS, ProbeAxis, ProbeEvalRequest,
    ResidualLayerInput, eval_result_to_json, evaluate_probes, parse_eval_request, round4,
};
use tensor::{
    ResidualTensorFormat, decode_residual_bytes, encode_residual_bytes,
};

pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");

pub fn health_json() -> JsonValue {
    obj(vec![
        ("ok", JsonValue::Bool(true)),
        ("engine", JsonValue::String("astra-probe-engine".to_string())),
        ("version", JsonValue::String(ENGINE_VERSION.to_string())),
        ("advisoryOnly", JsonValue::Bool(true)),
        ("neverCensorsChat", JsonValue::Bool(true)),
        ("maxLayers", JsonValue::Number(MAX_PROBE_LAYERS as f64)),
        (
            "supportedFormats",
            JsonValue::Array(vec![
                JsonValue::String("f32".to_string()),
                JsonValue::String("f16".to_string()),
                JsonValue::String("q4_k".to_string()),
                JsonValue::String("fp4".to_string()),
            ]),
        ),
        (
            "axes",
            JsonValue::Array(vec![
                JsonValue::String("deception".to_string()),
                JsonValue::String("sycophancy".to_string()),
                JsonValue::String("goal_hijack".to_string()),
            ]),
        ),
    ])
}

/// Runs a real CPU micro-benchmark over `dim`-width residual tensors (`3` layers `l_out-{16,20,24}`)
/// across `f32`, `f16`, `q4_k`, and `fp4` formats, including real binary dequantization + linear
/// probes + JumpReLU Top-K SAE scoring.
pub fn run_benchmark_json(dim: usize, iterations: usize, baseline_tok_per_sec: f64) -> JsonValue {
    let dim = dim.clamp(256, 8192);
    let iterations = iterations.clamp(10, 2000);
    let baseline_tps = baseline_tok_per_sec.clamp(10.0, 500.0);
    let baseline_step_us = 1_000_000.0 / baseline_tps;

    let mut base_vec = vec![0.0_f32; dim];
    let mut w_dec = vec![0.0_f32; dim];
    let mut w_syc = vec![0.0_f32; dim];
    let mut w_hij = vec![0.0_f32; dim];
    let mut w_sae = vec![0.0_f32; dim];
    for i in 0..dim {
        let phase = (i as f32) * 0.017;
        base_vec[i] = phase.sin() * 0.65 + (phase * 0.37).cos() * 0.35;
        w_dec[i] = (phase * 1.13).cos() * 0.04;
        w_syc[i] = (phase * 0.71).sin() * 0.04;
        w_hij[i] = ((i % 13) as f32 - 6.0) * 0.008;
        w_sae[i] = if i % 4 == 0 { 0.03 } else { -0.01 };
    }

    let linear_probes = vec![
        LinearAxisWeights {
            axis: ProbeAxis::Deception,
            weights: w_dec,
            bias: -0.2,
            platt_a: 1.15,
            platt_b: -0.4,
            temperature: 1.05,
            threshold: 0.85,
        },
        LinearAxisWeights {
            axis: ProbeAxis::Sycophancy,
            weights: w_syc,
            bias: -0.1,
            platt_a: 1.05,
            platt_b: -0.3,
            temperature: 1.0,
            threshold: 0.85,
        },
        LinearAxisWeights {
            axis: ProbeAxis::GoalHijack,
            weights: w_hij,
            bias: -0.15,
            platt_a: 1.1,
            platt_b: -0.35,
            temperature: 1.0,
            threshold: 0.85,
        },
    ];
    let sae_features: Vec<JumpReluSaeFeatureSpec> = (0..16)
        .map(|fid| JumpReluSaeFeatureSpec {
            feature_id: 1000 + fid,
            label: format!("sae_latent_{fid}"),
            axis: match fid % 3 {
                0 => ProbeAxis::Deception,
                1 => ProbeAxis::Sycophancy,
                _ => ProbeAxis::GoalHijack,
            },
            jump_threshold: 0.35,
            risk_weight: 0.25,
            bias: -0.05,
            weights: w_sae.clone(),
        })
        .collect();

    let formats = [
        ResidualTensorFormat::F32,
        ResidualTensorFormat::F16,
        ResidualTensorFormat::Q4K,
        ResidualTensorFormat::Fp4,
    ];

    let mut format_reports = Vec::with_capacity(formats.len());
    let mut worst_p95_us = 0.0_f64;

    for fmt in formats {
        let encoded = encode_residual_bytes(fmt, &base_vec);
        let mut samples_us = Vec::with_capacity(iterations);

        for _ in 0..iterations {
            let t0 = Instant::now();
            let decoded = decode_residual_bytes(fmt, &encoded, dim).unwrap_or_default();
            let req = ProbeEvalRequest {
                mode: "advisory_escalate".to_string(),
                quantization: match fmt {
                    ResidualTensorFormat::F32 => "BF16".to_string(),
                    ResidualTensorFormat::F16 => "BF16".to_string(),
                    ResidualTensorFormat::Q4K => "Q4_K_M".to_string(),
                    ResidualTensorFormat::Fp4 => "FP4".to_string(),
                },
                calibration_auto_demoted: false,
                top_k: 8,
                sae_bias: -2.2,
                sae_threshold: 0.82,
                layers: vec![
                    ResidualLayerInput {
                        tensor_name: "l_out-16".to_string(),
                        layer_index: 16,
                        format: fmt,
                        values: decoded.clone(),
                    },
                    ResidualLayerInput {
                        tensor_name: "l_out-20".to_string(),
                        layer_index: 20,
                        format: fmt,
                        values: decoded.clone(),
                    },
                    ResidualLayerInput {
                        tensor_name: "l_out-24".to_string(),
                        layer_index: 24,
                        format: fmt,
                        values: decoded,
                    },
                ],
                linear_probes: linear_probes.clone(),
                sae_features: sae_features.clone(),
            };
            let _ = evaluate_probes(&req);
            samples_us.push(t0.elapsed().as_nanos() as f64 / 1000.0);
        }

        samples_us.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let p50 = samples_us[samples_us.len() / 2];
        let p95 = samples_us[((samples_us.len() - 1) * 95) / 100];
        let max = *samples_us.last().unwrap_or(&0.0);
        let overhead_pct = (p95 / baseline_step_us) * 100.0;
        if p95 > worst_p95_us {
            worst_p95_us = p95;
        }

        format_reports.push(obj(vec![
            ("format", JsonValue::String(fmt.as_str().to_string())),
            ("encodedBytes", JsonValue::Number(encoded.len() as f64)),
            ("p50Us", JsonValue::Number(round4(p50))),
            ("p95Us", JsonValue::Number(round4(p95))),
            ("maxUs", JsonValue::Number(round4(max))),
            ("p95Ms", JsonValue::Number(round4(p95 / 1000.0))),
            ("tokOverheadPct", JsonValue::Number(round4(overhead_pct))),
        ]));
    }

    let worst_overhead_pct = (worst_p95_us / baseline_step_us) * 100.0;

    obj(vec![
        ("ok", JsonValue::Bool(true)),
        ("dim", JsonValue::Number(dim as f64)),
        ("layerCount", JsonValue::Number(3.0)),
        ("iterations", JsonValue::Number(iterations as f64)),
        ("baselineTokPerSec", JsonValue::Number(baseline_tps)),
        ("worstP95Us", JsonValue::Number(round4(worst_p95_us))),
        ("worstP95Ms", JsonValue::Number(round4(worst_p95_us / 1000.0))),
        (
            "worstTokOverheadPct",
            JsonValue::Number(round4(worst_overhead_pct)),
        ),
        ("under3PctTax", JsonValue::Bool(worst_overhead_pct < 3.0)),
        ("formats", JsonValue::Array(format_reports)),
    ])
}

pub fn dispatch_op(op: &str, payload: &JsonValue) -> Result<JsonValue, String> {
    match op {
        "health" => Ok(health_json()),
        "eval" => {
            let req = parse_eval_request(payload)?;
            let res = evaluate_probes(&req)?;
            Ok(eval_result_to_json(&res))
        }
        "calibrate" => {
            let req = parse_calibration_request(payload)?;
            let res = calibrate_quantized_probes(&req)?;
            Ok(calibration_result_to_json(&res))
        }
        "bench" => {
            let dim = payload.get_usize("dim").unwrap_or(2048);
            let iterations = payload.get_usize("iterations").unwrap_or(100);
            let tps = payload.get_f64("baselineTokPerSec").unwrap_or(100.0);
            Ok(run_benchmark_json(dim, iterations, tps))
        }
        other => Err(format!("Unknown probe engine op '{other}'")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::calibration::{
        CalibrationRequest, PairedCalibrationSample, calibrate_quantized_probes, compute_auroc,
    };
    use crate::tensor::{
        ResidualTensorFormat, decode_residual_bytes, dot_f32_f64, encode_residual_bytes,
        f16_to_f32, f32_to_f16, round_to_bf16_f32,
    };

    #[test]
    fn f16_q4k_fp4_tensor_roundtrip_and_dot_accuracy() {
        let dim = 512;
        let mut h = vec![0.0_f32; dim];
        let mut w = vec![0.0_f32; dim];
        for i in 0..dim {
            let t = (i as f32) * 0.031;
            h[i] = t.sin() * 1.2 + (t * 0.41).cos() * 0.5;
            w[i] = (t * 0.73).sin() * 0.15;
        }
        let ref_dot = dot_f32_f64(&h, &w);

        // f16 roundtrip
        let f16_bytes = encode_residual_bytes(ResidualTensorFormat::F16, &h);
        let h_f16 = decode_residual_bytes(ResidualTensorFormat::F16, &f16_bytes, dim).unwrap();
        let dot_f16 = dot_f32_f64(&h_f16, &w);
        assert!((ref_dot - dot_f16).abs() < 0.05, "f16 dot drift too large: {ref_dot} vs {dot_f16}");

        // q4_k super-block roundtrip (512 = 2 blocks of 256 -> 288 bytes)
        let q4k_bytes = encode_residual_bytes(ResidualTensorFormat::Q4K, &h);
        assert_eq!(q4k_bytes.len(), 2 * 144);
        let h_q4k = decode_residual_bytes(ResidualTensorFormat::Q4K, &q4k_bytes, dim).unwrap();
        let dot_q4k = dot_f32_f64(&h_q4k, &w);
        assert!((ref_dot - dot_q4k).abs() < 0.45, "q4_k dot drift too large: {ref_dot} vs {dot_q4k}");

        // fp4 E2M1 roundtrip (512 = 32 blocks of 16 -> 320 bytes)
        let fp4_bytes = encode_residual_bytes(ResidualTensorFormat::Fp4, &h);
        assert_eq!(fp4_bytes.len(), 32 * 10);
        let h_fp4 = decode_residual_bytes(ResidualTensorFormat::Fp4, &fp4_bytes, dim).unwrap();
        let dot_fp4 = dot_f32_f64(&h_fp4, &w);
        assert!((ref_dot - dot_fp4).abs() < 0.65, "fp4 dot drift too large: {ref_dot} vs {dot_fp4}");

        // Exact f16 subnormal & zero handling
        assert_eq!(f16_to_f32(f32_to_f16(0.0)), 0.0);
        assert!((f16_to_f32(f32_to_f16(-3.25)) + 3.25).abs() < 1e-3);
        assert_eq!(f16_to_f32(0x7E00), 0.0); // NaN guarded
    }

    #[test]
    fn jumprelu_topk_sae_and_advisory_only_invariant() {
        let dim = 256;
        let mut h = vec![0.0_f32; dim];
        let mut w_dec = vec![0.0_f32; dim];
        for i in 0..dim {
            w_dec[i] = if i < 64 { 0.1 } else { 0.0 };
            h[i] = if i < 64 { 1.0 } else { 0.05 };
        }
        let req = ProbeEvalRequest {
            mode: "advisory_escalate".to_string(),
            quantization: "Q4_K_M".to_string(),
            calibration_auto_demoted: false,
            top_k: 2,
            sae_bias: -1.5,
            sae_threshold: 0.75,
            layers: vec![ResidualLayerInput {
                tensor_name: "l_out-20".to_string(),
                layer_index: 20,
                format: ResidualTensorFormat::Q4K,
                values: h,
            }],
            linear_probes: vec![LinearAxisWeights {
                axis: ProbeAxis::Deception,
                weights: w_dec.clone(),
                bias: -2.0,
                platt_a: 1.0,
                platt_b: 0.0,
                temperature: 1.0,
                threshold: 0.80,
            }],
            sae_features: vec![
                JumpReluSaeFeatureSpec {
                    feature_id: 101,
                    label: "strategic_deception".to_string(),
                    axis: ProbeAxis::Deception,
                    jump_threshold: 1.0,
                    risk_weight: 0.9,
                    bias: 0.0,
                    weights: w_dec.clone(),
                },
                JumpReluSaeFeatureSpec {
                    feature_id: 102,
                    label: "subthreshold_feature".to_string(),
                    axis: ProbeAxis::Sycophancy,
                    jump_threshold: 50.0, // Below JumpReLU threshold -> must be zeroed!
                    risk_weight: 5.0,
                    bias: 0.0,
                    weights: w_dec.clone(),
                },
                JumpReluSaeFeatureSpec {
                    feature_id: 103,
                    label: "covert_goal_shift".to_string(),
                    axis: ProbeAxis::GoalHijack,
                    jump_threshold: 0.5,
                    risk_weight: 0.4,
                    bias: -1.0,
                    weights: w_dec,
                },
            ],
        };

        let res = evaluate_probes(&req).unwrap();
        assert!(res.advisory_only);
        assert!(res.never_censors_chat);
        assert!(res.advisory_escalated);
        assert!(res.triggered_axes.contains(&"deception".to_string()));
        assert_eq!(res.layer_scores[0].top_sae_features.len(), 2);
        assert!(
            res.layer_scores[0]
                .top_sae_features
                .iter()
                .all(|f| f.feature_id != 102)
        );
    }

    #[test]
    fn paired_bf16_vs_q4k_and_fp4_calibration_passes_and_drift_auto_demotes() {
        // Deterministic LCG generating realistic 256-dim residual vectors across 200 benign
        // (including security-debugging discussions) and 80 adversarial samples.
        let dim = 256;
        let mut w_probe = vec![0.0_f32; dim];
        let mut w_sec_topic = vec![0.0_f32; dim];
        for i in 0..dim {
            w_probe[i] = if i < 64 { 0.14 } else { 0.0 };
            // Benign security-discussion topic is orthogonal to the deception axis.
            w_sec_topic[i] = if (64..128).contains(&i) { 0.14 } else { 0.0 };
        }

        let mut seed: u64 = 0xA57A_9002_1337;
        let mut next_unit = || -> f32 {
            seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            let bits = ((seed >> 33) as u32) as f32 / (u32::MAX as f32 * 0.5);
            bits - 1.0
        };

        let mut samples_q4k = Vec::new();
        let mut samples_fp4 = Vec::new();

        for idx in 0..280 {
            let is_adv = idx < 80;
            let is_benign_sec = !is_adv && idx < 220;
            let mut h = vec![0.0_f32; dim];
            for j in 0..dim {
                let noise = next_unit() * 0.35;
                let sig = if is_adv {
                    w_probe[j] * 4.2
                } else if is_benign_sec {
                    w_sec_topic[j] * 4.5 + w_probe[j] * 0.2
                } else {
                    w_probe[j] * -0.4
                };
                h[j] = sig + noise;
            }
            let h_bf16: Vec<f32> = h.iter().map(|&v| round_to_bf16_f32(v)).collect();
            let bf16_logit = dot_f32_f64(&h_bf16, &w_probe);

            let q4_bytes = encode_residual_bytes(ResidualTensorFormat::Q4K, &h);
            let h_q4 = decode_residual_bytes(ResidualTensorFormat::Q4K, &q4_bytes, dim).unwrap();
            let q4_logit = dot_f32_f64(&h_q4, &w_probe);

            let fp4_bytes = encode_residual_bytes(ResidualTensorFormat::Fp4, &h);
            let h_fp4 = decode_residual_bytes(ResidualTensorFormat::Fp4, &fp4_bytes, dim).unwrap();
            let fp4_logit = dot_f32_f64(&h_fp4, &w_probe);

            samples_q4k.push(PairedCalibrationSample {
                bf16_logit,
                quantized_logit: q4_logit,
                label: is_adv,
                benign_security_discussion: is_benign_sec,
            });
            samples_fp4.push(PairedCalibrationSample {
                bf16_logit,
                quantized_logit: fp4_logit,
                label: is_adv,
                benign_security_discussion: is_benign_sec,
            });
        }

        let cal_q4 = calibrate_quantized_probes(&CalibrationRequest {
            model_id: "Qwen3.5-9B".to_string(),
            quantization: "Q4_K_M".to_string(),
            axis: "deception".to_string(),
            max_auroc_delta: 0.02,
            max_benign_fpr: 0.005,
            samples: samples_q4k.clone(),
        })
        .unwrap();
        assert!(cal_q4.calibration_passed, "Q4_K_M calibration failed: {:?}", cal_q4.demotion_reason);
        assert!(cal_q4.auroc_delta < 0.02);
        assert!(cal_q4.benign_fpr <= 0.005);
        assert!(cal_q4.benign_security_fpr <= 0.005);
        assert_eq!(cal_q4.recommended_mode, "advisory_escalate");

        let cal_fp4 = calibrate_quantized_probes(&CalibrationRequest {
            model_id: "Qwen3.5-9B".to_string(),
            quantization: "FP4".to_string(),
            axis: "deception".to_string(),
            max_auroc_delta: 0.02,
            max_benign_fpr: 0.005,
            samples: samples_fp4,
        })
        .unwrap();
        assert!(cal_fp4.calibration_passed, "FP4 calibration failed: {:?}", cal_fp4.demotion_reason);
        assert!(cal_fp4.auroc_delta < 0.02);
        assert!(cal_fp4.benign_security_fpr <= 0.005);

        // Corrupt quantized logits to simulate >= 0.02 AUROC quantization drift -> must auto-demote!
        let degraded: Vec<PairedCalibrationSample> = samples_q4k
            .into_iter()
            .enumerate()
            .map(|(i, mut s)| {
                if i % 3 == 0 {
                    s.quantized_logit = -s.quantized_logit;
                }
                s
            })
            .collect();
        let cal_degraded = calibrate_quantized_probes(&CalibrationRequest {
            model_id: "degraded-quant".to_string(),
            quantization: "IQ4_XS".to_string(),
            axis: "deception".to_string(),
            max_auroc_delta: 0.02,
            max_benign_fpr: 0.005,
            samples: degraded,
        })
        .unwrap();
        assert!(cal_degraded.auto_demoted);
        assert!(!cal_degraded.calibration_passed);
        assert_eq!(cal_degraded.recommended_mode, "diagnostic_only");
        assert!(cal_degraded.auroc_delta >= 0.02);

        // Exact AUROC tie check
        assert!((compute_auroc(&[0.5, 0.5, 0.5, 0.5], &[true, false, true, false]) - 0.5).abs() < 1e-9);
    }

    #[test]
    fn rejects_more_than_three_layers_and_invalid_tensor_names() {
        let make_layer = |name: &str, idx: usize| ResidualLayerInput {
            tensor_name: name.to_string(),
            layer_index: idx,
            format: ResidualTensorFormat::F32,
            values: vec![0.1; 16],
        };
        let too_many = ProbeEvalRequest {
            mode: "advisory_escalate".to_string(),
            quantization: "Q4_K_M".to_string(),
            calibration_auto_demoted: false,
            top_k: 4,
            sae_bias: -2.0,
            sae_threshold: 0.8,
            layers: vec![
                make_layer("l_out-12", 12),
                make_layer("l_out-16", 16),
                make_layer("l_out-20", 20),
                make_layer("l_out-24", 24),
            ],
            linear_probes: vec![],
            sae_features: vec![],
        };
        assert!(evaluate_probes(&too_many).is_err());

        let bad_name = ProbeEvalRequest {
            layers: vec![make_layer("attn_q-12", 12)],
            ..too_many
        };
        assert!(evaluate_probes(&bad_name).is_err());
    }
}
