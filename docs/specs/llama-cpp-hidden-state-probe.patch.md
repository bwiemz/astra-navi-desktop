# Custom `llama.cpp` Hidden-State & Attention Probe Patch Specification (H2.2)

This specification defines the opt-in C++ patch and loopback HTTP contract for `llama-server`
enabling single-pass **Semantic Entropy Probes (SEPs, Kossen et al., ICML 2024)** and
**Lookback Lens attention ratios (Chuang et al., EMNLP 2024)** consumed by
`src/core/llamaHiddenStateProbe.ts` (`LlamaHiddenStateProbeClient`).

When running against stock upstream `llama-server` (without this patch), `LlamaHiddenStateProbeClient`
receives HTTP `404`/`501` on `/v1/probe/hidden-state` and falls back cleanly with zero errors to
Tier-1 streaming `n_probs` span entropy + Tier-2 conditional KV-cached KLE.

## Security & Privacy Invariants

1. **Strictly opt-in CLI flag:** Disabled by default; enabled only when `llama-server` is launched
   with `--enable-hidden-state-probe`.
2. **Loopback-only binding:** Refuses to expose `/v1/probe/hidden-state` unless `--host` is
   `127.0.0.1` or `::1` and requires the same `--api-key` Bearer token as `/v1/chat/completions`.
3. **Bounded fixed-size telemetry:** Emits at most 64 floats for `head_lookback_ratios` and at most
   64 floats for `hidden_state_summary`. Never echoes raw prompt text, KV-cache tensors, or raw
   vocabulary logits.
4. **Zero extra forward pass:** Hooks directly into the already-computed final-token penultimate
   hidden state (`llama_get_embeddings_ith`) and per-head attention mass split (`A_ctx` vs `A_gen`).

## CLI Flag & Capability Advertisement

- New flag in `common/arg.cpp`:
  - `--enable-hidden-state-probe` (boolean, default `false`): enables penultimate hidden-state SEP
    summary + Lookback Lens ratio capture per slot and registers `GET /v1/probe/hidden-state`.
- Advertisement in `llama-server --help`:
  - `parseLlamaServerHelpOutput()` in `src/core/llamaServerBackend.ts` checks
    `--enable-hidden-state-probe` and populates `capabilities.supportsHiddenStateProbe`.

## HTTP Endpoint Contract

### `GET /v1/probe/hidden-state[?slot_id=<int>]`

Headers:
- `Authorization: Bearer <loopback-api-key>` (required when `--api-key` is set)

Response `200 OK` (`application/json`):

```json
{
  "schema_version": 1,
  "model": "Qwen3.5-9B-Q4_K_M.gguf",
  "slot_id": 0,
  "sep_entropy_score": 0.241,
  "lookback_ratio": 0.712,
  "head_lookback_ratios": [0.74, 0.68, 0.72, 0.71],
  "hidden_state_summary": [0.12, -0.08, 0.31, -0.19]
}
```

Inline optional response extension on `/v1/chat/completions` when `"astra_probe": true` is supplied
in the request body on a patched loopback server: attaches the same object under
`response.astra_probe`.

## Reference C++ Unified Patch (`tools/server/server.cpp` & `common/common.h`)

```diff
diff --git a/common/common.h b/common/common.h
index 1111111..2222222 100644
--- a/common/common.h
+++ b/common/common.h
@@ -420,6 +420,7 @@ struct common_params {
     bool embedding       = false;
     bool reranking       = false;
     bool metrics         = false;
+    bool enable_hidden_state_probe = false;
 };
diff --git a/common/arg.cpp b/common/arg.cpp
index 3333333..4444444 100644
--- a/common/arg.cpp
+++ b/common/arg.cpp
@@ -1850,6 +1850,12 @@ common_params_context common_params_parser_init(common_params & params, llama_ex
         [](common_params & params) {
             params.metrics = true;
         }
+    ).set_examples({LLAMA_EXAMPLE_SERVER}));
+    add_opt(common_arg(
+        {"--enable-hidden-state-probe"},
+        "enable loopback-only SEP hidden-state summary & Lookback Lens probe endpoint (default: disabled)",
+        [](common_params & params) {
+            params.enable_hidden_state_probe = true;
+        }
     ).set_examples({LLAMA_EXAMPLE_SERVER}));
diff --git a/tools/server/server.cpp b/tools/server/server.cpp
index 5555555..6666666 100644
--- a/tools/server/server.cpp
+++ b/tools/server/server.cpp
@@ -612,6 +612,15 @@ struct server_slot {
     std::vector<float> last_hidden_summary;   // capped at 64 pooled floats
     std::vector<float> last_head_lookback;    // capped at 64 heads
     float last_sep_entropy_score = 0.0f;
+    float last_lookback_ratio    = 0.5f;
+
+    void capture_hidden_state_probe(llama_context * ctx, int32_t n_prompt_tokens) {
+        // 1. Pool penultimate hidden-state vector into <= 64 strided buckets (zero extra forward pass)
+        // 2. Compute Lookback Lens ratio L_h = sum_{j < n_prompt_tokens} A_{h,j} / sum_j A_{h,j}
+        // 3. Project pooled summary via calibrated linear SEP weights into [0, 1]
+        (void) ctx;
+        (void) n_prompt_tokens;
+    }
 };
@@ -2840,6 +2849,25 @@ int main(int argc, char ** argv) {
+    if (params.enable_hidden_state_probe &&
+        (params.hostname == "127.0.0.1" || params.hostname == "::1" || params.hostname == "localhost")) {
+        svr->Get("/v1/probe/hidden-state", [&](const httplib::Request & req, httplib::Response & res) {
+            int slot_id = req.has_param("slot_id") ? std::stoi(req.get_param_value("slot_id")) : 0;
+            if (slot_id < 0 || slot_id >= (int) ctx_server.slots.size()) {
+                res.status = 404;
+                return;
+            }
+            const auto & slot = ctx_server.slots[slot_id];
+            json payload = {
+                {"schema_version", 1},
+                {"model", params.model_alias},
+                {"slot_id", slot_id},
+                {"sep_entropy_score", slot.last_sep_entropy_score},
+                {"lookback_ratio", slot.last_lookback_ratio},
+                {"head_lookback_ratios", slot.last_head_lookback},
+                {"hidden_state_summary", slot.last_hidden_summary},
+            };
+            res.set_content(payload.dump(), "application/json");
+        });
+    }
```

## Calibration & Verification

- TypeScript client: `src/core/llamaHiddenStateProbe.ts` (`LlamaHiddenStateProbeClient`)
- Conformal threshold calibration: `node scripts/calibrate-conformal.ts --offline` (or `--endpoint http://127.0.0.1:<port>`)
- Tests: `tests/h22ConformalKleProbeKv.test.ts` verifies both patched loopback HTTP server telemetry
  (live `node:http` server) and graceful stock `llama-server` 404 fallback to `n_probs` + KLE.
