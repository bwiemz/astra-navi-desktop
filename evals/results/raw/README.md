# Raw Benchmark Artifacts (`evals/results/raw/`)

This directory commits sanitized, per-case and per-scenario **raw JSON benchmark outputs** directly into git so any reviewer can audit individual runs, tool calls, failures, timings, and replies without relying solely on summary tables in `evals/results/BENCHMARKS.md`.

All files in this directory are scrubbed of host home paths (`<HOME>`) and local OS usernames (`<user>`) before committing.

| File | Benchmark / Suite | Scope |
| --- | --- | --- |
| `qwen35-9b-multistep-live-raw.json` | `Qwen3.5-9B` (`standard`, local RTX PRO 4500) | Live 16-case `multistep` subset (`--only multistep --seed 1 --fitting-tools`) with full per-case `runs[]`, `calls[]`, `replies[]`, and timings. |
| `qwen35-9b-standard-full-raw.json` | `Qwen3.5-9B` (`standard`, local RTX PRO 4500) | Full 226-case live suite raw JSON (`prov-full-standard`) with per-case `runs[]`, `calls[]`, `failures[]`, and `replies[]`. |
| `qwen35-4b-small-full-raw.json` | `Qwen3.5-4B` (`small`, local RTX PRO 4500) | Full 226-case live suite raw JSON (`prov-full-small`) with per-case `runs[]`, `calls[]`, `failures[]`, and `replies[]`. |
| `qwen35-27b-large-full-raw.json` | `Qwen3.5-27B` (`large`, local RTX PRO 4500) | Full 212-case live suite raw JSON (`rescored-2026-12-04-large`) with per-case `runs[]`, `calls[]`, `failures[]`, and `replies[]`. |
| `interruption-resumption-latest.json` | `npm run eval:interruption-resumption` | Live 8-scenario persistent interruption, privacy-lifecycle, daemon-restart, and OS `SIGKILL` crash-recovery raw JSON. |
| `v90-whitebox-probes-latest.json` | `node scripts/eval-v90-whitebox-probes.ts` | Phase `v9.0` Track 2 native Rust `astra-probe-engine` `f32`/`f16`/`q4_k`/`fp4` latency & tok/s tax, paired BF16 vs `Q4_K_M`/`FP4` Platt+temperature calibration, drift auto-demotion, and adaptive evasion red-team raw JSON. |
| `v90-vharness-latest.json` | `v9.0` Track 1 Verus `astra-vharness-kernel` & Lean 4 `TAP` suite | Live Verus proof attestation (`44 verified, 0 errors, 0 admit/assume`), `500`-trial Rust kernel latency (`p95 = 0.0031 ms`), `200`-trial Node+stdio end-to-end TAP check latency (`p95 = 0.1620 ms`), chaos cancel-race (`0` post-cancel side effects), and dual-mode E2E results. |
