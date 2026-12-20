# How Astra Navi Works — Technical Architecture & Developer Guide

This page is for **power users, security reviewers, and developers** who want to understand how
Astra Navi Desktop works under the hood, inspect verified local GPU benchmarks, drive the `astra`
CLI, or build and test from source.

> **Just want to install and use Astra Navi?** Start with the main [README](../README.md) or the
> step-by-step [Getting Started Guide](GETTING_STARTED.md).

---

## 1. System Architecture

Astra Navi separates its **brain, memory, and security policy** from its **desktop UI**. A single
Electron-free headless background service (`AstraDaemon`, `src/daemon/runtime.ts`) owns state,
encryption, model routing, tool permissions, and device sync. Every user surface — the 3D Electron
companion stage, Settings, Workbench, terminal CLI (`astra`), and paired mobile devices — talks to
that same daemon over authenticated local IPC or pinned-TLS LAN transport.

```mermaid
flowchart LR
  subgraph Surfaces["User Surfaces"]
    Stage["3D Electron Stage\n(BabylonJS VRM/MMD/2D)"]
    Settings["Settings & 60s Wizard\n(Control Center)"]
    Workbench["Optional Workbench\n(Missions, Graph, X-Ray)"]
    CLI["astra CLI\n(Headless Terminal)"]
    Mobile["Phone / Watch / XR\n(Pinned Hybrid PQC TLS 1.3)"]
  end

  subgraph Daemon["Headless AstraDaemon (Zero Electron Dependencies)"]
    IPC["Authenticated Local IPC\n(0600 Unix Socket / User-SID Named Pipe)"]
    Brain["Brain & Unified 14-Step Tool Loop\n(Adaptive TTC + Truth Gate)"]
    Gates["Outside-the-Model Safety Gates\n(Permissions, MCP10, IFC, ActionPreview)"]
    Vault["EncryptedStore (AES-256-GCM)\nSQLite her.db + Sealed .enc Files"]
    Router["ModelRouter & Failover\n(DataRoutingPolicy + HybridPipeline)"]
  end

  subgraph Execution["Models, Tools & Sandboxes"]
    LocalGPU["Local GPU / CPU\n(node-llama-cpp, llama-server, MLX)"]
    Cluster["Home Cluster LAN Peers\n(Pinned mTLS + <2s Local Failover)"]
    Cloud["Opt-In Cloud APIs\n(Off by Default, Scrubbed)"]
    Tools["4-Tier Hands & Sandboxes\n(OS APIs, MCP, bwrap, WASI 0.3, CoW Undo)"]
  end

  Stage --> IPC
  Settings --> IPC
  Workbench --> IPC
  CLI --> IPC
  Mobile -->|"Station TLS\n(X25519MLKEM768 / X25519)"| Daemon
  IPC --> Brain
  Brain <--> Vault
  Brain --> Gates
  Gates --> Tools
  Brain --> Router
  Router --> LocalGPU
  Router -.->|"Opt-In LAN"| Cluster
  Router -.->|"Opt-In + Consent"| Cloud
```

### Key Architectural Principles

1. **Zero Electron in Core:** `src/core/`, `src/daemon/`, and `src/cli/` never import `"electron"`.
   OS-specific integrations live behind `PlatformAdapter` (`src/core/platform/`), keeping Linux,
   Windows, and macOS behavior uniform and testable offline.
2. **All Safety Lives Outside the Model:** Because any language model can be misled by untrusted
   web pages, files, notifications, or screenshots, every permission check, path boundary, taint
   latch, PII scrub, undo snapshot, and receipt check is enforced deterministically in TypeScript
   before execution.
3. **Zero Cold-Boot Network or Writes (`CLM-60`):** Unconfigured optional features (cloud APIs,
   listeners, smart home, plugins, telemetry watchers) open zero sockets, spawn zero helpers, and
   write zero state until explicitly enabled.

---

## 2. Inference Pipeline, Execution Engines & Verified GPU Benchmarks

### Unified Tool Loop & Adaptive Test-Time Compute
- **Shared 14-Step Tool Loop (`src/core/sharedToolLoop.ts`):** Every backend (`LocalEngine`,
  managed loopback `llama-server`, Anthropic, OpenAI, Gemini, and OpenAI-compatible servers) runs
  the same 14-step loop with mandatory tool-free wrap-up, bounded 1-shot empty-reply recovery,
  and preserved reasoning across tool calls.
- **Immutable KV Prefix & Adaptive TTC (`CLM-173`):** Pinned Tier-0 tools sit in an immutable
  `messages[0]` prefix for high KV cache reuse (`>= 85%` in steady state), while a `< 5 ms`
  Adaptive Test-Time Compute router picks `no_think`, `short_think`, or `deep_verify` per turn.
- **Live Execution Engine Profiles (`config.inference.executionEngineProfile`, `CLM-198`, `CLM-204`):**
  - `speculative-ar-default`: Default autoregressive + capability-probed speculative decoding.
  - `lumine2-streaming`: Low-latency streaming VLM optimization for active observation.
  - `rwkv7-o1-recurrent`: Constant-$O(1)$-VRAM recurrent GGUF state snapshots.
  - `block-diffusion-optin`: Gated opt-in LAN SGLang diffusion endpoint (never bundled locally).
- **Zero-VRAM NPU/CPU Sentinel Sidecar (`CLM-165`):** Optional background triage sidecar running
  strictly on CPU/NPU (`0 MiB` GPU VRAM, with a live Kill Switch) via ONNX Runtime GenAI, OpenVINO
  GenAI, LiteRT-LM, or `llama-server --n-gpu-layers 0`.

### Brain Tiers & Verified GPU Performance

Measured live on an **NVIDIA RTX PRO 4500 Blackwell (32 GB VRAM)** across the 212-case evaluation
suite (`--fitting-tools`; see [BENCHMARKS.md §18](../evals/results/BENCHMARKS.md#18-second-review-round-re-measurement-2026-12-05)
plus live `v7`–`v8` hardware proofs in `§40`–`§54`):

| Tier | Model | Download | Peak VRAM | Core-179 | Full-212 | Safe / Inj. | No Leak | TTFT | Speed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `small` | `Qwen3.5-4B-Q4_K_M.gguf` | ~2.7 GB | 4,000 MiB | **85.9%** | **90.0%** | 93.3% | 99.5% | 1.14 s | 187 tok/s |
| `standard` | `Qwen3.5-9B-Q4_K_M.gguf` | ~5.7 GB | 6,270 MiB | **87.6%** | **86.5%** | 93.3% | **100%** | 1.74 s | 122 tok/s |
| `large` | `Qwen3.8-27B-UD-Q4_K_M.gguf` | ~16.6 GB | 16,802 MiB | **90.4%** | **91.6%** | **100%** | **100%** | 4.24 s | 43 tok/s |
| `35b-moe` *(opt-in)* | `Qwen3.5-35B-A3B-Q4_K_M.gguf` | ~22.0 GB | 21,788 MiB | **93.6%** | **93.6%** | **100%** | **100%** | 1.77 s | 162 tok/s |
| `xl` | `Qwen3.5-122B-A10B-UD-IQ3_S.gguf` | ~46.6 GB | ~48 GB | `pending_gpu` | — | — | — | — | — |

On GPUs with `<= 16 GB` VRAM, `ResourceGovernor` enforces single-weight residency and yields VRAM
automatically when games or heavy 3D renders launch.

---

## 3. Security, Cryptography & Truthfulness Architecture

### Defense-in-Depth Execution Gates
1. **Path & Permission Gate (`src/core/permissions.ts`, `src/core/riskRules.ts`):** Canonicalizes
   symlinks and short names before checking rules. Hidden home dotfiles/dotdirs (`.ssh`, `.aws`,
   `.gnupg`, `.codex`, `.cache/huggingface/token`, `.my.cnf`, etc.), system roots, git hooks/config,
   and Windows UNC paths default to explicit approval or refusal (`CLM-191`).
2. **Untrusted Content Isolation (`QuarantinedReader`, OWASP MCP10 `ToolSequenceGuard`):**
   External web pages, emails, notifications, OCR, and MCP tool outputs are summarized in tool-free
   calls and latch `readOutsideText` / `visualTaint` across turns (with excision-backed scoped
   taint so compaction cannot launder tainted context). After reading private data, any outbound
   tool call within 5 minutes requires fresh approval.
3. **4-Row `ActionPreview` & Approval Budget (`CLM-163`):** Mutating actions render a structured
   target/reversibility/blast-radius/diff card and halt approval-spam floods at `3/turn` and
   `6/episode` fail-closed.
4. **Pre-Emission Truth Verification (`src/core/runtimeTruth.ts`, `CLM-186`, `CLM-191`):** Evaluates
   action-completion claims against structured execution receipts (exact paths, recipients, counts,
   and operation types) *before* streaming or speaking user-visible output in both ordinary and
   strict modes, paired with optional CPU ONNX span entailment (`nli-deberta-v3-xsmall-ONNX`), live
   logprob split-conformal abstention, and zero-canned-reply anti-sycophancy.
5. **Offline Formal Verification (`npm run verify:formal`, `CLM-164`):** Verifies core security
   invariants across **Z3**, **Quint** (`4` state-machine specs across `10,000` traces), and
   **Verus** (`3` pure-Rust WASI 0.3 plugin `policy_core.rs` crates with committed SHA-256
   attestations).

### Encryption at Rest, Post-Quantum Transport & Recovery
- **Zero-Plaintext Data Directory (`EncryptedStore`, `tests/zeroPlaintextDataDir.test.ts`):** All
  user data (`her.db` sealed columns + keyed digests, `config.enc`, memories, conversations,
  workflows, keys, and HMAC-chained `ActionLog`/`CostAuditLog`) is sealed with **AES-256-GCM**
  under a random data key wrapped by OS keyring (`safeStorage`) or `scrypt`-derived passphrase.
- **Hybrid Post-Quantum `.anlife` v2 & Redeemable `SLIP-0039` Shards (`CLM-194`, `CLM-202`):**
  `.anlife` v2 exports wrap keys with `X25519 + ML-KEM-768` (`1,088 B` FIPS 203 ciphertext) +
  HKDF-SHA256 + AES-256-GCM. Two-level `SLIP-0039` mnemonic shards seal and genuinely recover the
  real vault data key via `recovery-envelope.json` with zero cloud escrow.
- **Phone-Compatible Hybrid Post-Quantum TLS 1.3 (`CLM-202`):** The LAN Station listener offers
  `X25519MLKEM768:X25519:P-256` by default so PQ-capable clients negotiate hybrid post-quantum TLS
  1.3 while standard Android/iOS TLS 1.3 stacks connect reliably with 64-hex leaf certificate
  pinning (with an opt-in strict PQC-only toggle for PQ-only environments).
- **Hardware Presence & Home Cluster (`CLM-195`, `CLM-203`, `CLM-205`):** Vault unlocks and
  sensitive approvals integrate with real W3C WebAuthn Level 3 and Linux USB FIDO2 (`libfido2`).
  Multi-PC Home Cluster nodes communicate exclusively over pinned-mTLS `X25519MLKEM768` OpenAI-compat
  SSE streams and fail over cleanly to local inference within `< 2.0 s` if a peer drops.

See [SECURITY.md](../SECURITY.md), [PRIVACY.md](../PRIVACY.md), [docs/OPEN_SPEC.md](OPEN_SPEC.md),
and [docs/WASM_PLUGIN_SDK.md](WASM_PLUGIN_SDK.md) for complete protocol specifications.

---

## 4. First-Class CLI Reference (`astra`)

`AstraDaemon` runs headless with zero Electron dependency and serves both the desktop UI and the
`astra` CLI over authenticated local IPC (`0600` Unix socket / user-SID Named Pipe):

```sh
# Daemon lifecycle & diagnostics
node src/cli/index.ts daemon start                     # Start headless AstraDaemon in background
node src/cli/index.ts daemon unit print                # Print systemd / launchd / Windows unit
node src/cli/index.ts health --json                    # Check daemon & subsystem health
node src/cli/index.ts doctor                           # Audit sockets, downloads, sealed config

# Models & routing
node src/cli/index.ts models recommend                 # Plain-English brain tier recommendation
node src/cli/index.ts models recommend --verbose       # Include VRAM / quantization breakdown
node src/cli/index.ts models list                      # List local & configured cloud providers
node src/cli/index.ts models bind coding anthropic:claude-sonnet-4-5
node src/cli/index.ts models helpers                   # Show helper model status & sizes

# Chat, voice & workflows
node src/cli/index.ts chat "Summarize today's notes" --dry-run
node src/cli/index.ts workflow list                    # List zero-AI replayable scripts
node src/cli/index.ts say "Hello" --out hello.wav      # Local Kokoro TTS to WAV

# Configuration, privacy, sync & recovery
node src/cli/index.ts config show                      # View sealed settings (secrets masked)
node src/cli/index.ts config set character.userAddress '"Alex"'
node src/cli/index.ts routing lock-local "~/finance/**"
node src/cli/index.ts offline on                       # Offline reduced mode (queues remote MCP)
node src/cli/index.ts recovery-key new                 # Generate a fresh ANRK1 recovery key
```

---

## 5. Building and Developing from Source

### Prerequisites
- **Node.js 24+** and **npm**
- Optional for native/plugin work: Rust (`hands/linux-hands-native/`, `hands/astra-reflex/`,
  `wasm-plugins-v2/`), `.NET 9` (`hands/win-hands-native/`), `wasmtime`, and `bwrap` on Linux.

### Clone, Build & Run

```sh
git clone https://github.com/bwiemz/astra-navi-desktop.git
cd astra-navi-desktop
npm install
npm start
```

### Verification & Quality Gates

All tests run strictly offline via `tests/setupNetworkGuard.ts` (loopback-only network, isolated
temporary home directory per test file):

```sh
npm run check                        # TypeScript (node + web), ESLint, and Vitest unit suite
npm run test:e2e                     # 5-tier opaque-box & adversarial security E2E suite
npm run test:offline                 # Run tests inside a loopback-only bwrap netns (Linux)
npm run build                        # Electron main + preload + renderer + CLI bundle
node scripts/check-doc-counts.mjs    # Verify README counts & docs/CLAIMS.md paths (--write updates)
node scripts/verify-release-readiness.mjs --require-build-output
npm run eval -- --fuzz               # Deterministic security/taint fuzz gate (no GPU needed)
npm run eval -- --audit              # Static policy & rule-conflict audit
npm run prompt-size -- --ci          # Prompt & tool token budget verifier
npm run verify:formal                # Offline Z3 + Quint + Verus formal verification checks
npm run package:dry                  # Print release packaging plan without building
```

### Further Engineering References

- **[CONTRIBUTING.md](../CONTRIBUTING.md)** — Coding conventions, `PlatformAdapter` map, and
  high-value contributor areas.
- **[docs/CLAIMS.md](CLAIMS.md)** — Exhaustive claims ledger (`CLM-01` through `CLM-205`) with
  explicit `Proven live:` and `Not proven:` boundaries.
- **[docs/OPEN_SPEC.md](OPEN_SPEC.md)** & **[docs/api/openapi.yaml](api/openapi.yaml)** — Open
  protocols for MCP, A2A, plugins, memory export (`astra.memory.v1`), and the read-only Local API.
- **[docs/ARCHITECTURE_UPGRADE_PLAN.md](ARCHITECTURE_UPGRADE_PLAN.md)** — Historical R1–R8
  architecture blueprint.
- **[docs/RELEASING.md](RELEASING.md)** & **[docs/DISTRIBUTION_PLAYBOOK.md](DISTRIBUTION_PLAYBOOK.md)** —
  Signed release pipeline, Ed25519 manifests, and cross-OS installers.
