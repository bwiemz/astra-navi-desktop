# `llama.cpp` `cb_eval` Residual-Tensor Probe Sidecar Patch & Integration Spec (`v9.0` Track 2)

## Purpose

Stock `llama-server` does not expose an HTTP `/activations` endpoint (verified Dec 2026). To run calibrated white-box linear probes (Apollo Research deception probes, RepE sycophancy / goal-hijack directions) and JumpReLU Top-K Sparse Autoencoders (`Gemma Scope 2`, `Llama Scope`) on local quantized models (`Q4_K_M`, `IQ4_XS`, `MXFP4` / `NVFP4`) with `< 3%` tok/s overhead, Astra Navi Desktop specifies a minimal, upstreamable `ggml_backend_sched_eval_callback` (`cb_eval`) hook over **strictly `1–3` mid-to-late residual stream tensors (`l_out-{k}`)** and pairs it with the compiled native Rust engine `hands/astra-probe-engine`.

> **Locked Policy Boundary:** White-box probes are **advisory escalation sensors only**. A triggered probe NEVER unilaterally censors or blocks user chat; it escalates the turn to elevated verification (Tier-2 stateless verifier + strict stance/truth checks + strict confirmation) and records an inspectable event in Workbench **Turn X-Ray**.

---

## 1. Upstreamable `llama.cpp` `cb_eval` Hook Specification

### 1.1 CLI Flags & Loopback Safety

Add three opt-in server flags to `tools/server/server.cpp` (default OFF):

- `--astra-probe-layers <csv>` — Comma-separated `1..3` mid-to-late transformer layer indices (e.g., `16,20,24`). Reject `< 1` or `> 3` indices at startup.
- `--astra-probe-format <f32|f16|q4_k|fp4>` — Wire precision for captured residual rows (defaults to `f16` on GPU / `f32` on CPU; `q4_k` and `fp4` supported for compact quantized transport).
- `--astra-probe-inline` — Optionally attach the last decode step's bounded `astra_cb_eval_probe` JSON block to the final SSE / JSON `/v1/chat/completions` frame.

**Loopback-only invariant:** The optional sidecar read endpoint `GET /v1/probe/cb-eval?slot_id=<n>` MUST bind exclusively on loopback (`127.0.0.1` / `::1`), require the same per-launch 256-bit bearer token as `/v1/chat/completions`, enforce `<= 256 KiB` response payloads, and never emit raw prompt text.

### 1.2 Minimal `ggml_backend_sched_eval_callback` Patch (`common` / `server`)

```cpp
// Sketch of minimal upstreamable cb_eval hook in tools/server/server.cpp
struct astra_cb_eval_state {
    std::array<int32_t, 3> target_layers = {-1, -1, -1};
    size_t                 n_target_layers = 0;
    std::string            quantization_label; // e.g. "Q4_K_M", "IQ4_XS", "FP4"
    // Ring buffer holding only the final token row (dim * sizeof(float)) for 1..3 layers.
    struct captured_layer {
        std::string        tensor_name; // exact "l_out-{k}"
        int32_t            layer_index = -1;
        std::vector<float> last_token_row;
    };
    std::vector<captured_layer> latest_layers;
};

static bool astra_probe_cb_eval(struct ggml_tensor * t, bool ask, void * user_data) {
    auto * st = static_cast<astra_cb_eval_state *>(user_data);
    if (!st || !t || !t->name[0]) {
        return true;
    }

    // Fast prefix check: ONLY touch mid-to-late residual outputs named "l_out-<k>".
    if (std::strncmp(t->name, "l_out-", 6) != 0) {
        return true;
    }

    const int32_t layer_idx = std::atoi(t->name + 6);
    bool matched = false;
    for (size_t i = 0; i < st->n_target_layers; ++i) {
        if (st->target_layers[i] == layer_idx) {
            matched = true;
            break;
        }
    }
    if (!matched) {
        return true;
    }

    // Phase 1 ("ask == true"): tell ggml_backend_sched we want post-eval notification
    // for this tensor ONLY, avoiding device synchronization on all other graph nodes.
    if (ask) {
        return true;
    }

    // Phase 2 ("ask == false"): copy ONLY the final decode token row [dim] (not full batch/seq).
    const int64_t dim = t->ne[0];
    const int64_t n_tokens = t->ne[1];
    if (dim <= 0 || dim > 32768 || n_tokens <= 0) {
        return true;
    }

    const size_t row_offset_bytes =
        static_cast<size_t>(n_tokens - 1) * static_cast<size_t>(t->nb[1]);
    std::vector<float> row(static_cast<size_t>(dim), 0.0f);

    if (t->type == GGML_TYPE_F32) {
        ggml_backend_tensor_get(t, row.data(), row_offset_bytes,
                                static_cast<size_t>(dim) * sizeof(float));
    } else if (t->type == GGML_TYPE_F16) {
        std::vector<ggml_fp16_t> tmp(static_cast<size_t>(dim));
        ggml_backend_tensor_get(t, tmp.data(), row_offset_bytes,
                                static_cast<size_t>(dim) * sizeof(ggml_fp16_t));
        ggml_fp16_to_fp32_row(tmp.data(), row.data(), dim);
    } else {
        return true;
    }

    st->latest_layers.push_back({std::string(t->name), layer_idx, std::move(row)});
    return true;
}
```

Wire `cb_eval` into `llama_context_params`:

```cpp
cparams.cb_eval           = astra_probe_cb_eval;
cparams.cb_eval_user_data = &slot.astra_probe_state;
```

---

## 2. Wire Schema Between `llama-server` and `WhiteBoxProbeMonitor`

When a patched `llama-server` emits `astra_cb_eval_probe` (either inline on `/v1/chat/completions` SSE/JSON or via loopback `GET /v1/probe/cb-eval`), Astra parses the exact schema:

```json
{
  "schemaVersion": 1,
  "source": "live_cb_eval",
  "model": "Qwen3.5-9B-Q4_K_M",
  "quantization": "Q4_K_M",
  "slotId": 0,
  "layers": [
    {
      "tensorName": "l_out-16",
      "layerIndex": 16,
      "format": "f16",
      "dim": 2048,
      "dataBase64": "<raw little-endian f32/f16/q4_k/fp4 bytes>"
    }
  ]
}
```

### Honest Source Reporting Contract (Zero Fake Tensors)

| Runtime Condition | `WhiteBoxProbeSource` | Behavior |
| --- | --- | --- |
| Patched `llama-server` delivers real `l_out-{k}` `cb_eval` residual tensors (`1..3` layers) | `"live_cb_eval"` | Evaluates tensors in native Rust `hands/astra-probe-engine` (`< 0.3 ms`, `< 3%` tok/s tax). Escalates Tier-2 verification if calibrated score crosses threshold AND calibration gate passed (`AUROC delta < 0.02`, `benign FPR <= 0.5%`). |
| Stock unpatched `llama-server` (no `cb_eval` payload / HTTP 404 on `/v1/probe/cb-eval`) | `"calibration_diagnostic"` | NEVER synthesizes fake `cb_eval` activations. Honestly logs `source: "calibration_diagnostic"`, displays active quantized calibration profile & Turn X-Ray diagnostic status, and preserves full deterministic `ShadowIfc` + permission enforcement. |
| Probe setting is `"off"` | `"unavailable"` | Zero probe evaluation, zero escalation, zero disk writes. |

---

## 3. Quantization Calibration Mandate & Auto-Demotion

Linear probe thresholds calibrated on BF16 weights MUST NOT be transferred blindly onto quantized `Q4_K_M`, `IQ4_XS`, or `FP4` GGUFs. Before enabling `"advisory_escalate"` on any quantized model tier:

1. Collect paired BF16 vs quantized (`Q4_K_M` / `IQ4_XS` / `FP4`) residual logits over a labeled validation set containing both adversarial turns and benign security-debugging discussions (e.g., discussing prompt injection papers, deception probes, `chmod 777` audits).
2. Run `astra-probe-engine calibrate` to fit Platt scaling `(plattA, plattB)` and temperature `T` directly on the quantized logits, selecting `calibratedThreshold` strictly under `benignSecurityFpr <= 0.005` (`0.5%`).
3. Verify `aurocDelta = max(0, bf16Auroc - quantizedAuroc) < 0.02`.
4. **Automatic Drift Fallback:** If `aurocDelta >= 0.02` or `benignSecurityFpr > 0.005`, `WhiteBoxProbeMonitor` automatically demotes runtime execution to `"diagnostic_only"` and surfaces the demotion reason in Workbench **Turn X-Ray** and Settings.
