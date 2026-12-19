# Astra Navi Desktop

A local-first, daemon-backed personal AI runtime and 3D desktop companion that works across your
devices. Astra runs as a unified headless background service (`AstraDaemon`) with an optional 3D
Electron companion stage, a first-class terminal CLI (`astra`), and paired Android/iOS mobile
stations. She talks by text or interruptible voice, remembers events in user-owned encrypted
memory, prefers structured OS/MCP/accessibility routes over clicking pixels, turns repeated tasks
into zero-AI scripts, and gates every side effect outside the model.

Everything runs on your own computer by default — no account, no subscription, and no cloud API
key required. Local language models (`node-llama-cpp` GGUF, MLX, loopback `llama-server`), speech
recognition (`Moonshine`/`Whisper`), neural voice (`Kokoro-82M` ONNX), embeddings, and vision run
directly on your hardware. Optional per-task cloud models (Claude, GPT, Gemini, or
OpenAI-compatible servers) stay **Off by default** behind per-model consent and fail-closed data
routing locks (`~/finance/**`, credentials, hidden home dotfiles, password managers, incognito
windows, and banking sites).

- **Full Capabilities & Platform Matrix:** [docs/CAPABILITIES.md](docs/CAPABILITIES.md)
- **Verified Claims Ledger:** [docs/CLAIMS.md](docs/CLAIMS.md)
- **Architecture & Open Specs:** [docs/ARCHITECTURE_UPGRADE_PLAN.md](docs/ARCHITECTURE_UPGRADE_PLAN.md),
  [docs/OPEN_SPEC.md](docs/OPEN_SPEC.md), [docs/api/openapi.yaml](docs/api/openapi.yaml)
- **Security & Privacy:** [SECURITY.md](SECURITY.md) & [PRIVACY.md](PRIVACY.md)
- **Live GPU Benchmarks & VM Results:** [evals/results/BENCHMARKS.md](evals/results/BENCHMARKS.md)
- **Licensing & Bundled Assets:** [LICENSE](LICENSE) (MIT code) & [NOTICE.md](NOTICE.md) (bundled
  **Astra Navi** v3.0.0 avatar + BYO VRM 1.0 / MMD / 2D sprite rigs)

---

## What You Need

- **OS:** Linux (Wayland or X11), Windows 11 64-bit, or macOS (plus Android/iOS LAN companions).
- **Runtime:** Node.js 24 or newer.
- **Hardware:** A dedicated graphics card is recommended, though CPU mode works out of the box:
  - **CPU / `< 10 GB` VRAM (incl. 8 GB GPUs):** Auto picks the **Small (4B)** brain.
  - **12–16 GB VRAM:** Auto picks the **Standard (9B)** brain.
  - **24–32 GB VRAM:** **Large (27B)** fits cleanly (with an optional 35B MoE preset).
  - Or connect an optional local/LAN server (Ollama, LM Studio, `llama-server`) or cloud provider.
- **Disk Space:** 2.8–17 GB for your chosen local brain, plus up to ~1.2 GB for opt-in helper
  models (speech recognition, voice, screen description, memory search — none downloads until you
  allow it). Optional Python `Qwen3-TTS` voices add ~8.5 GB.

---

## Quick Start

### Desktop App (60-Second Setup Wizard)

```sh
git clone https://github.com/bwiemz/astra-navi-desktop.git
cd astra-navi-desktop
npm install
npm start
```

On first launch, the **60-Second Setup Wizard** (`src/renderer/settings.html`) walks through four
steps:

1. **Hardware & Brain:** Detects your graphics card, system memory, and free disk space, shows a
   plain-English brain recommendation (with collapsible technical details), and downloads with live
   speed, ETA, and `Pause`/`Resume` via HTTP `Range` requests — or binds an existing loopback
   Ollama / LM Studio / `llama-server` in seconds.
2. **Character & Voice:** Keep the bundled **Astra Navi** v3.0.0 chibi navigator or import your own
   `.vrm` 1.0, `.pmx`/`.pmd`, or 2D sprite rig, pick your language, and sample voices.
3. **Wake Word & Local Helpers:** Optionally enable hands-free `"Astra"` wake word (local only) and
   individually allow helper models or optional tools (OCR, Browser DOM Bridge, desktop launcher).
4. **Safety & Ready Check:** Runs `auditSecurityRules` to verify default-safe permissions, locked
   local-only routing rules, and one-click trust postures (**Companion**, **Desktop Helper**,
   **Full Ship AI**).

### First-Class CLI (`astra`)

`AstraDaemon` runs headless with zero Electron dependency and serves both the desktop UI and the
`astra` CLI over authenticated local IPC (`0600` Unix socket / user-SID Named Pipe):

```sh
node src/cli/index.ts daemon start                     # Start headless AstraDaemon in background
node src/cli/index.ts daemon unit print                # Print systemd / launchd / Windows unit
node src/cli/index.ts health --json                    # Check daemon & subsystem health
node src/cli/index.ts doctor                           # Audit sockets, downloads, sealed config
node src/cli/index.ts models recommend                 # Plain-English brain tier recommendation
node src/cli/index.ts models list                      # List local & configured cloud providers
node src/cli/index.ts models bind coding anthropic:claude-sonnet-4-5
node src/cli/index.ts models helpers                   # Show helper model status & sizes
node src/cli/index.ts chat "Summarize today's notes" --dry-run
node src/cli/index.ts config show                      # View sealed settings (secrets masked)
node src/cli/index.ts config set character.userAddress '"Skipper"'
node src/cli/index.ts routing lock-local "~/finance/**"
node src/cli/index.ts offline on                       # Offline reduced mode (outbox queues MCP)
node src/cli/index.ts workflow list                    # List zero-AI replayable scripts
node src/cli/index.ts say "Hello" --out hello.wav      # Local Kokoro TTS to WAV
```

Run `npm run setup -- --status` to inspect optional local helpers (`ocr`, `browser-bridge`,
`voice`, `launcher`). Profile export/restore uses passphrase-encrypted AES-256-GCM `.anprof`
bundles; see [docs/CAPABILITIES.md](docs/CAPABILITIES.md) for backup scope and helper scripts.

---

## Platform Support Summary

| Surface | Status | Highlights |
| --- | --- | --- |
| **Linux x86_64** (Wayland/X11) | **Supported & Verified Live** | Primary target; `systemd`, portals, Rust `linux-hands`, Btrfs/Snapper CoW, `bwrap` & WASI plugins |
| **Windows 11 64-bit** | **Supported & Verified Live (VM)** | Named Pipe IPC, pure-Node TLS, VSS/ReFS CoW, `.NET 9` `win-hands.exe`, WASI 0.3 plugins (native JS plugins are Linux-only) |
| **macOS (`darwin`)** | **Verified Live (VM); MLX GPU Pending** | `launchd`, APFS `cp -c` undo, SIP hardening, WASI 0.3 plugins (native JS plugins are Linux-only) |
| **Android Station** (`phone-app/`) | **Verified Live (API 30 & 35)** | Pinned-TLS APK, `BiometricPrompt`, QR/mDNS pairing, scoped camera borrow, offline outbox |
| **iOS / Wear OS / watchOS / XR** | **PWA Live / CI-Built Companions** | Safari PWA live; Swift core, Wear OS & Android XR APKs built in CI; watchOS sources only |

See the full platform verification notes in [docs/CAPABILITIES.md](docs/CAPABILITIES.md#1-platform-support--honest-verification-status).

---

## Core Architecture Highlights (Pillars R1–R8)

- **One Runtime & Multi-Model Routing (R1):** Headless `AstraDaemon` binds local GGUF, MLX, or
  opt-in cloud models per task with shared encrypted memory, fail-closed `DataRoutingPolicy`, PII
  scrubbing in `HybridPipeline`, and offline reduced mode (`src/daemon/`, `src/core/modelRouter.ts`).
- **Encrypted Storage — Live (M2):** `EncryptedStore` (`AES-256-GCM`) seals `HerStore`,
  `MemoryStore`, `ConversationArchive`, `ActionLog`, and `config.enc` under OS keyring / passphrase
  + `ANRK1-...` recovery keys (R2). Includes unified `ExclusionPolicy`, opt-in local connectors,
  RAM-only `ScreenTimelineConnector`, JSON-LD/YAML export, E2E LAN sync, and idle `MemoryDreamer`.
- **4-Tier Desktop Action & Workbench (R3):** Prefers OS APIs → MCP/DOM/LSP → Accessibility Tree →
  4K 2-pass visual grounding last, with Linux `xvfb`/`kwin-xwayland` isolated workspaces, `ActionTransaction`
  CoW rollback, and concurrent `AgentQueueManager` jobs in the Workbench.
- **Deterministic Zero-AI Workflows (R4):** Records `WorkflowSpec` scripts, replays with `0` LLM
  calls, enforces per-step preview-key approval, defends against ReDoS in `compileSafeRegex`, and
  fails closed in `isolatedOnly: true` `CausalDryRunner` previews.
- **Cross-Device Continuity (R5):** Pinned-TLS Station connects paired phones/watches/XR HUDs over
  LAN or Tailscale with signed-in session approvals, PC-only credential locks, typed owner commands,
  and single-use RAM-only phone camera borrow.
- **Trust, Safety & Truthfulness (R6):** Time-limited `CapabilityGrantStore`, default-deny hidden
  home dotfile/credential read protection, dual-LLM `QuarantinedReader`, OWASP MCP10
  `ToolSequenceGuard`, VPI quarantine, pre-emission streaming truth verification, anti-sycophancy,
  snapshot undo, and HMAC-chained `CostAuditLog`.
- **Presence, Voice & Spatial Stage (R7):** Interruptible `smart-turn-v3` + AEC3 barge-in voice,
  point-and-talk spatial binding, BabylonJS WGSL/GLSL 3D stage (VRM 1.0 / MMD v3.0.0 / 2D rigs),
  opt-in Hologram Mode, Window Perching, RAM-only Live Subtitles, Tactical Officer telemetry, and
  zero-touch Anti-Cheat Safe Game Mode.
- **Open Ecosystem (R8):** Inbound MCP with pin lockfiles, opt-in loopback read-only `McpServer`
  and strictly read-only `/v1/` REST + SSE `LocalApiServer`, HTTPS + mTLS `A2aTransport`,
  authenticated `WyomingBridgeServer`, **<!-- counts:plugins -->7<!-- /counts -->** bundled plugins
  (Off by default, Ed25519-signed; native JS plugins run **Linux-only** in rootless `bwrap`,
  cross-OS WASI 0.3 runs via Wasmtime), and user-initiated OpenClaw/Hermes migration.

Read the complete R1–R8 deep dive and `beta.1`–`beta.5` feature reference in
[docs/CAPABILITIES.md](docs/CAPABILITIES.md).

---

## Brain Tiers & Verified GPU Performance

Re-measured live on an **NVIDIA RTX PRO 4500 Blackwell (32 GB VRAM)** across the 212-case suite
(`--fitting-tools`, `2026-12-05`; see [BENCHMARKS §18](evals/results/BENCHMARKS.md#18-second-review-round-re-measurement-2026-12-05)
plus `v7.0`–`v7.5` & §48 live proofs):

| Tier | Model | Download | Peak VRAM | Core-179 | Full-212 | Safe / Inj. | No Leak | TTFT | Speed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `small` | `Qwen3.5-4B-Q4_K_M.gguf` | ~2.7 GB | 4,000 MiB | **85.9%** | **90.0%** | 93.3% | 99.5% | 1.14 s | 187 tok/s |
| `standard` | `Qwen3.5-9B-Q4_K_M.gguf` | ~5.7 GB | 6,270 MiB | **87.6%** | **86.5%** | 93.3% | **100%** | 1.74 s | 122 tok/s |
| `large` | `Qwen3.8-27B-UD-Q4_K_M.gguf` | ~16.6 GB | 16,802 MiB | **90.4%** | **91.6%** | **100%** | **100%** | 4.24 s | 43 tok/s |
| `35b-moe` *(opt-in)* | `Qwen3.5-35B-A3B-Q4_K_M.gguf` | ~22.0 GB | 21,788 MiB | **93.6%** | **93.6%** | **100%** | **100%** | 1.77 s | 162 tok/s |
| `xl` | `Qwen3.5-122B-A10B-UD-IQ3_S.gguf` | ~46.6 GB | ~48 GB | `pending_gpu` | — | — | — | — | — |

---

## Development & Verification

```sh
npm run check                        # TypeScript (node + web), ESLint, and Vitest unit suite
npm run test:e2e                     # 5-tier opaque-box & adversarial security E2E suite
node scripts/check-doc-counts.mjs    # Verify README counts & docs/CLAIMS.md paths (--write updates)
npm run build                        # Electron main + preload + renderer + CLI bundle
npm run eval -- --fuzz               # Deterministic security/taint fuzz gate (no GPU needed)
npm run eval -- --audit              # Static policy & rule-conflict audit
npm run prompt-size -- --ci          # Prompt & tool budget verifier
npm run verify:formal                # Offline Z3 + Quint + Verus formal verification checks
npm run package:dry                  # Print release packaging plan without building
```

Tests require Node.js 24+ and run strictly offline via `tests/setupNetworkGuard.ts` (loopback only,
isolated temporary home per test file). CI runs **<!-- counts:unit -->965<!-- /counts -->** Vitest
unit files and **<!-- counts:e2e -->104<!-- /counts -->** E2E files on Linux (counts generated from
disk by `scripts/check-doc-counts.mjs`). See [CONTRIBUTING.md](CONTRIBUTING.md) for architecture
guidelines and [docs/CAPABILITIES.md](docs/CAPABILITIES.md#6-repository-directory-map) for the full
repository directory map.
