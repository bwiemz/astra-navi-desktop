/**
 * Long-Horizon Mission KV-Cache Footprint Estimator (3/4-bit quantized KV budgets).
 */

export type KvQuantBits = 3 | 4;

/** Estimates multi-week mission KV VRAM footprint comparing FP16 baseline vs 3/4-bit KV quantization. */
export function estimateLongHorizonMissionKv(params: {
  totalTokens: number;
  kvBytesPerToken: number;
  bits: KvQuantBits;
}): {
  fp16Mb: number;
  compressedMb: number;
  savedMb: number;
  compressionRatio: number;
} {
  const tokens = Math.max(0, Math.round(params.totalTokens));
  const fp16Bytes = tokens * Math.max(1024, params.kvBytesPerToken);
  // FP16 = 16 bits/element; compressed = bits/element + ~4% per-block RMS scale metadata
  const ratioFactor = (params.bits / 16) * 1.04;
  const compressedBytes = fp16Bytes * ratioFactor;
  const fp16Mb = Number((fp16Bytes / (1024 * 1024)).toFixed(2));
  const compressedMb = Number((compressedBytes / (1024 * 1024)).toFixed(2));
  return {
    fp16Mb,
    compressedMb,
    savedMb: Number(Math.max(0, fp16Mb - compressedMb).toFixed(2)),
    compressionRatio: Number((fp16Bytes / Math.max(1, compressedBytes)).toFixed(2)),
  };
}
