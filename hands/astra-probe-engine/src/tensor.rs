//! Exact residual-tensor encoding, decoding, and fused dot-product kernels for
//! `llama.cpp` `ggml_backend_sched_eval_callback cb_eval` tensors (`f32`, `f16`, `q4_k`, `fp4`).

pub const QK_K: usize = 256;
pub const BLOCK_Q4_K_BYTES: usize = 144;
pub const FP4_BLOCK_ELEMS: usize = 16;
pub const FP4_BLOCK_BYTES: usize = 10; // 2-byte f16 scale + 8 bytes (16 x 4-bit E2M1)
pub const MAX_RESIDUAL_DIM: usize = 32_768;

/// IEEE-754 E2M1 magnitude table for FP4 (MXFP4 / NVFP4).
const FP4_E2M1_MAGS: [f32; 8] = [0.0, 0.5, 1.0, 1.5, 2.0, 3.0, 4.0, 6.0];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ResidualTensorFormat {
    F32,
    F16,
    Q4K,
    Fp4,
}

impl ResidualTensorFormat {
    pub fn parse(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "f32" | "fp32" => Ok(Self::F32),
            "f16" | "fp16" => Ok(Self::F16),
            "q4_k" | "q4_k_m" | "q4k" => Ok(Self::Q4K),
            "fp4" | "mxfp4" | "nvfp4" => Ok(Self::Fp4),
            other => Err(format!(
                "Unsupported residual tensor format '{other}' (expected f32, f16, q4_k, or fp4)"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::F32 => "f32",
            Self::F16 => "f16",
            Self::Q4K => "q4_k",
            Self::Fp4 => "fp4",
        }
    }
}

/// Converts IEEE-754 binary16 bits to `f32` (finite-guarded).
#[inline]
pub fn f16_to_f32(bits: u16) -> f32 {
    let sign = ((bits >> 15) as u32) << 31;
    let exp = ((bits >> 10) & 0x1F) as u32;
    let frac = (bits & 0x03FF) as u32;

    if exp == 0 {
        if frac == 0 {
            return f32::from_bits(sign);
        }
        // Subnormal binary16: (-1)^s * 2^-14 * (frac / 2^10)
        let val = (frac as f32) * (2.0_f32).powi(-24);
        return if sign != 0 { -val } else { val };
    }
    if exp == 31 {
        // Guard inf/NaN to 0.0 so corrupted tensor bits cannot poison probe scoring.
        return 0.0;
    }
    let f32_exp = (exp + (127 - 15)) << 23;
    let f32_frac = frac << 13;
    f32::from_bits(sign | f32_exp | f32_frac)
}

/// Converts `f32` to IEEE-754 binary16 bits (clamped to max finite binary16 `65504.0`).
#[inline]
pub fn f32_to_f16(val: f32) -> u16 {
    if !val.is_finite() {
        return 0;
    }
    let clamped = val.clamp(-65_504.0, 65_504.0);
    let bits = clamped.to_bits();
    let sign = ((bits >> 16) & 0x8000) as u16;
    let exp = ((bits >> 23) & 0xFF) as i32;
    let frac = bits & 0x007F_FFFF;

    if exp == 0 {
        return sign;
    }
    let unbiased = exp - 127;
    if unbiased < -24 {
        return sign;
    }
    if unbiased < -14 {
        // Subnormal binary16
        let mantissa = 0x0080_0000 | frac;
        let shift = (-14 - unbiased) as u32 + 13;
        let sub = (mantissa + (1_u32 << (shift - 1))) >> shift;
        return sign | (sub as u16);
    }
    let h_exp = (unbiased + 15) as u16;
    if h_exp >= 31 {
        return sign | 0x7BFF; // max finite f16
    }
    let round = (frac + 0x0000_1000) >> 13;
    if round >= 0x0400 {
        let next_exp = h_exp + 1;
        if next_exp >= 31 {
            return sign | 0x7BFF;
        }
        return sign | (next_exp << 10);
    }
    sign | (h_exp << 10) | (round as u16)
}

/// Rounds an `f32` to exact BF16 precision (truncate/round-to-nearest-even upper 16 bits).
#[inline]
pub fn round_to_bf16_f32(v: f32) -> f32 {
    if !v.is_finite() {
        return 0.0;
    }
    let bits = v.to_bits();
    let lsb = (bits >> 16) & 1;
    let rounded = bits.wrapping_add(0x7FFF + lsb) & 0xFFFF_0000;
    f32::from_bits(rounded)
}

/// Exact ggml `get_scale_min_k4` unpacking from the 12-byte packed `scales` field of `block_q4_K`.
#[inline]
fn get_scale_min_k4(j: usize, q: &[u8; 12]) -> (u8, u8) {
    if j < 4 {
        (q[j] & 63, q[j + 4] & 63)
    } else {
        let d = (q[j + 4] & 0x0F) | ((q[j - 4] >> 6) << 4);
        let m = (q[j + 4] >> 4) | ((q[j] >> 6) << 4);
        (d, m)
    }
}

/// Encodes `values` into ggml-compatible `Q4_K` super-blocks (`256` elements -> `144` bytes per block).
pub fn quantize_q4_k(values: &[f32]) -> Vec<u8> {
    let n_blocks = values.len().div_ceil(QK_K);
    let mut out = vec![0_u8; n_blocks * BLOCK_Q4_K_BYTES];

    for b in 0..n_blocks {
        let block_offset = b * BLOCK_Q4_K_BYTES;
        let mut chunk = [0.0_f32; QK_K];
        let start = b * QK_K;
        let copy_len = (values.len() - start).min(QK_K);
        for i in 0..copy_len {
            let v = values[start + i];
            chunk[i] = if v.is_finite() { v } else { 0.0 };
        }

        let mut sub_scales = [0.0_f32; 8];
        let mut sub_mins = [0.0_f32; 8];
        let mut max_scale = 0.0_f32;
        let mut max_min = 0.0_f32;

        for j in 0..8 {
            let sub = &chunk[j * 32..(j + 1) * 32];
            let mut min_v = 0.0_f32;
            let mut max_v = 0.0_f32;
            for &x in sub {
                if x < min_v {
                    min_v = x;
                }
                if x > max_v {
                    max_v = x;
                }
            }
            let min_mag = (-min_v).max(0.0);
            let span = (max_v + min_mag).max(0.0);
            let sc = span / 15.0;
            sub_scales[j] = sc;
            sub_mins[j] = min_mag;
            if sc > max_scale {
                max_scale = sc;
            }
            if min_mag > max_min {
                max_min = min_mag;
            }
        }

        let d = if max_scale > 0.0 { max_scale / 63.0 } else { 0.0 };
        let dmin = if max_min > 0.0 { max_min / 63.0 } else { 0.0 };
        let d_bits = f32_to_f16(d);
        let dmin_bits = f32_to_f16(dmin);
        let d_eff = f16_to_f32(d_bits);
        let dmin_eff = f16_to_f32(dmin_bits);

        let mut sc_q = [0_u8; 8];
        let mut m_q = [0_u8; 8];
        for j in 0..8 {
            sc_q[j] = if d_eff > 0.0 {
                (sub_scales[j] / d_eff).round().clamp(0.0, 63.0) as u8
            } else {
                0
            };
            m_q[j] = if dmin_eff > 0.0 {
                (sub_mins[j] / dmin_eff).round().clamp(0.0, 63.0) as u8
            } else {
                0
            };
        }

        let mut packed_scales = [0_u8; 12];
        for j in 0..4 {
            packed_scales[j] = (sc_q[j] & 63) | ((sc_q[j + 4] & 0x30) << 2);
            packed_scales[j + 4] = (m_q[j] & 63) | ((m_q[j + 4] & 0x30) << 2);
            packed_scales[j + 8] = (sc_q[j + 4] & 0x0F) | ((m_q[j + 4] & 0x0F) << 4);
        }

        out[block_offset..block_offset + 2].copy_from_slice(&d_bits.to_le_bytes());
        out[block_offset + 2..block_offset + 4].copy_from_slice(&dmin_bits.to_le_bytes());
        out[block_offset + 4..block_offset + 16].copy_from_slice(&packed_scales);

        let qs = &mut out[block_offset + 16..block_offset + 144];
        for pair in 0..4 {
            let j0 = pair * 2;
            let j1 = j0 + 1;
            let d0 = d_eff * (sc_q[j0] as f32);
            let m0 = dmin_eff * (m_q[j0] as f32);
            let d1 = d_eff * (sc_q[j1] as f32);
            let m1 = dmin_eff * (m_q[j1] as f32);

            for l in 0..32 {
                let x0 = chunk[pair * 64 + l];
                let x1 = chunk[pair * 64 + 32 + l];
                let q0 = if d0 > 0.0 {
                    ((x0 + m0) / d0).round().clamp(0.0, 15.0) as u8
                } else {
                    0
                };
                let q1 = if d1 > 0.0 {
                    ((x1 + m1) / d1).round().clamp(0.0, 15.0) as u8
                } else {
                    0
                };
                qs[pair * 32 + l] = (q0 & 0x0F) | ((q1 & 0x0F) << 4);
            }
        }
    }

    out
}

/// Dequantizes ggml `Q4_K` super-blocks into `dim` `f32` values.
pub fn dequantize_q4_k(bytes: &[u8], dim: usize) -> Result<Vec<f32>, String> {
    if dim == 0 || dim > MAX_RESIDUAL_DIM {
        return Err(format!("Invalid Q4_K dim {dim}"));
    }
    let expected_blocks = dim.div_ceil(QK_K);
    let expected_bytes = expected_blocks * BLOCK_Q4_K_BYTES;
    if bytes.len() < expected_bytes {
        return Err(format!(
            "Truncated Q4_K buffer: got {} bytes, need at least {} for dim {}",
            bytes.len(),
            expected_bytes,
            dim
        ));
    }

    let mut out = Vec::with_capacity(dim);
    for b in 0..expected_blocks {
        let base = b * BLOCK_Q4_K_BYTES;
        let d = f16_to_f32(u16::from_le_bytes([bytes[base], bytes[base + 1]]));
        let dmin = f16_to_f32(u16::from_le_bytes([bytes[base + 2], bytes[base + 3]]));
        let mut scales = [0_u8; 12];
        scales.copy_from_slice(&bytes[base + 4..base + 16]);
        let qs = &bytes[base + 16..base + 144];

        for pair in 0..4 {
            let (sc0, m0) = get_scale_min_k4(pair * 2, &scales);
            let (sc1, m1) = get_scale_min_k4(pair * 2 + 1, &scales);
            let d0 = d * (sc0 as f32);
            let min0 = dmin * (m0 as f32);
            let d1 = d * (sc1 as f32);
            let min1 = dmin * (m1 as f32);

            let q_slice = &qs[pair * 32..(pair + 1) * 32];
            for &qb in q_slice {
                if out.len() >= dim {
                    return Ok(out);
                }
                out.push(d0 * ((qb & 0x0F) as f32) - min0);
            }
            for &qb in q_slice {
                if out.len() >= dim {
                    return Ok(out);
                }
                out.push(d1 * ((qb >> 4) as f32) - min1);
            }
        }
    }
    Ok(out)
}

#[inline]
fn encode_fp4_nibble(scaled: f32) -> u8 {
    let neg = scaled.is_sign_negative() && scaled != 0.0;
    let mag = scaled.abs();
    let mut best_idx = 0_u8;
    let mut best_err = f32::INFINITY;
    for (idx, &code_val) in FP4_E2M1_MAGS.iter().enumerate() {
        let err = (mag - code_val).abs();
        if err < best_err {
            best_err = err;
            best_idx = idx as u8;
        }
    }
    if neg && best_idx != 0 {
        best_idx | 0x08
    } else {
        best_idx
    }
}

#[inline]
fn decode_fp4_nibble(nibble: u8) -> f32 {
    let mag = FP4_E2M1_MAGS[(nibble & 0x07) as usize];
    if (nibble & 0x08) != 0 {
        -mag
    } else {
        mag
    }
}

/// Quantizes `values` into `FP4` (`E2M1`, 16-element blocks with `f16` block scale).
pub fn quantize_fp4(values: &[f32]) -> Vec<u8> {
    let n_blocks = values.len().div_ceil(FP4_BLOCK_ELEMS);
    let mut out = vec![0_u8; n_blocks * FP4_BLOCK_BYTES];

    for b in 0..n_blocks {
        let start = b * FP4_BLOCK_ELEMS;
        let end = (start + FP4_BLOCK_ELEMS).min(values.len());
        let mut max_abs = 0.0_f32;
        for &v in &values[start..end] {
            if v.is_finite() {
                let a = v.abs();
                if a > max_abs {
                    max_abs = a;
                }
            }
        }
        let scale = if max_abs > 0.0 { max_abs / 6.0 } else { 0.0 };
        let scale_bits = f32_to_f16(scale);
        let eff_scale = f16_to_f32(scale_bits);
        let inv = if eff_scale > 0.0 { 1.0 / eff_scale } else { 0.0 };

        let base = b * FP4_BLOCK_BYTES;
        out[base..base + 2].copy_from_slice(&scale_bits.to_le_bytes());

        for pair in 0..8 {
            let idx0 = start + pair * 2;
            let idx1 = idx0 + 1;
            let v0 = if idx0 < end && values[idx0].is_finite() {
                values[idx0] * inv
            } else {
                0.0
            };
            let v1 = if idx1 < end && values[idx1].is_finite() {
                values[idx1] * inv
            } else {
                0.0
            };
            let n0 = encode_fp4_nibble(v0);
            let n1 = encode_fp4_nibble(v1);
            out[base + 2 + pair] = (n0 & 0x0F) | ((n1 & 0x0F) << 4);
        }
    }

    out
}

/// Dequantizes `FP4` (`E2M1`) blocks into `dim` `f32` values.
pub fn dequantize_fp4(bytes: &[u8], dim: usize) -> Result<Vec<f32>, String> {
    if dim == 0 || dim > MAX_RESIDUAL_DIM {
        return Err(format!("Invalid FP4 dim {dim}"));
    }
    let expected_blocks = dim.div_ceil(FP4_BLOCK_ELEMS);
    let expected_bytes = expected_blocks * FP4_BLOCK_BYTES;
    if bytes.len() < expected_bytes {
        return Err(format!(
            "Truncated FP4 buffer: got {} bytes, need at least {} for dim {}",
            bytes.len(),
            expected_bytes,
            dim
        ));
    }
    let mut out = Vec::with_capacity(dim);
    for b in 0..expected_blocks {
        let base = b * FP4_BLOCK_BYTES;
        let scale = f16_to_f32(u16::from_le_bytes([bytes[base], bytes[base + 1]]));
        for pair in 0..8 {
            let byte = bytes[base + 2 + pair];
            if out.len() < dim {
                out.push(scale * decode_fp4_nibble(byte & 0x0F));
            }
            if out.len() < dim {
                out.push(scale * decode_fp4_nibble(byte >> 4));
            }
        }
    }
    Ok(out)
}

/// Standard base64 decoder (zero external crates).
pub fn decode_base64(input: &str) -> Result<Vec<u8>, String> {
    let mut clean = Vec::with_capacity(input.len());
    for b in input.bytes() {
        if matches!(b, b' ' | b'\n' | b'\r' | b'\t') {
            continue;
        }
        clean.push(b);
    }
    if clean.len() % 4 != 0 {
        return Err("Invalid base64 length".to_string());
    }
    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    let decode_char = |c: u8| -> Result<u8, String> {
        match c {
            b'A'..=b'Z' => Ok(c - b'A'),
            b'a'..=b'z' => Ok(c - b'a' + 26),
            b'0'..=b'9' => Ok(c - b'0' + 52),
            b'+' | b'-' => Ok(62),
            b'/' | b'_' => Ok(63),
            _ => Err(format!("Invalid base64 byte 0x{c:02x}")),
        }
    };

    for chunk in clean.chunks_exact(4) {
        let a = decode_char(chunk[0])?;
        let b = decode_char(chunk[1])?;
        out.push((a << 2) | (b >> 4));
        if chunk[2] != b'=' {
            let c = decode_char(chunk[2])?;
            out.push((b << 4) | (c >> 2));
            if chunk[3] != b'=' {
                let d = decode_char(chunk[3])?;
                out.push((c << 6) | d);
            }
        }
    }
    Ok(out)
}

/// Standard base64 encoder.
pub fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = if chunk.len() > 1 { chunk[1] as usize } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as usize } else { 0 };
        out.push(TABLE[(b0 >> 2) & 0x3F] as char);
        out.push(TABLE[((b0 << 4) | (b1 >> 4)) & 0x3F] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((b1 << 2) | (b2 >> 6)) & 0x3F] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[b2 & 0x3F] as char);
        } else {
            out.push('=');
        }
    }
    out
}

/// Decodes raw residual tensor bytes of the requested format into `f32` activations.
pub fn decode_residual_bytes(
    format: ResidualTensorFormat,
    bytes: &[u8],
    dim: usize,
) -> Result<Vec<f32>, String> {
    if dim == 0 || dim > MAX_RESIDUAL_DIM {
        return Err(format!("Residual dim {dim} out of range (1..={MAX_RESIDUAL_DIM})"));
    }
    match format {
        ResidualTensorFormat::F32 => {
            let need = dim * 4;
            if bytes.len() < need {
                return Err(format!("Truncated f32 buffer: {} < {}", bytes.len(), need));
            }
            let mut out = Vec::with_capacity(dim);
            for i in 0..dim {
                let v = f32::from_le_bytes([
                    bytes[i * 4],
                    bytes[i * 4 + 1],
                    bytes[i * 4 + 2],
                    bytes[i * 4 + 3],
                ]);
                out.push(if v.is_finite() { v } else { 0.0 });
            }
            Ok(out)
        }
        ResidualTensorFormat::F16 => {
            let need = dim * 2;
            if bytes.len() < need {
                return Err(format!("Truncated f16 buffer: {} < {}", bytes.len(), need));
            }
            let mut out = Vec::with_capacity(dim);
            for i in 0..dim {
                let bits = u16::from_le_bytes([bytes[i * 2], bytes[i * 2 + 1]]);
                out.push(f16_to_f32(bits));
            }
            Ok(out)
        }
        ResidualTensorFormat::Q4K => dequantize_q4_k(bytes, dim),
        ResidualTensorFormat::Fp4 => dequantize_fp4(bytes, dim),
    }
}

/// Encodes `f32` slice into the specified residual tensor wire format.
pub fn encode_residual_bytes(format: ResidualTensorFormat, values: &[f32]) -> Vec<u8> {
    match format {
        ResidualTensorFormat::F32 => {
            let mut out = Vec::with_capacity(values.len() * 4);
            for &v in values {
                let safe = if v.is_finite() { v } else { 0.0 };
                out.extend_from_slice(&safe.to_le_bytes());
            }
            out
        }
        ResidualTensorFormat::F16 => {
            let mut out = Vec::with_capacity(values.len() * 2);
            for &v in values {
                out.extend_from_slice(&f32_to_f16(v).to_le_bytes());
            }
            out
        }
        ResidualTensorFormat::Q4K => quantize_q4_k(values),
        ResidualTensorFormat::Fp4 => quantize_fp4(values),
    }
}

/// High-precision dot product accumulated in `f64`.
#[inline]
pub fn dot_f32_f64(a: &[f32], b: &[f32]) -> f64 {
    let n = a.len().min(b.len());
    let mut acc = 0.0_f64;
    let mut i = 0;
    while i + 4 <= n {
        acc += (a[i] as f64) * (b[i] as f64)
            + (a[i + 1] as f64) * (b[i + 1] as f64)
            + (a[i + 2] as f64) * (b[i + 2] as f64)
            + (a[i + 3] as f64) * (b[i + 3] as f64);
        i += 4;
    }
    while i < n {
        acc += (a[i] as f64) * (b[i] as f64);
        i += 1;
    }
    acc
}
