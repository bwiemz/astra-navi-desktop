# Astra Navi Desktop — Full Capabilities, Platform Matrix & Architecture Reference

This reference preserves the complete platform verification matrix, release capability tables,
deep-dive architecture notes (Pillars R1–R8), backup/restore scope, and repository directory map
distilled from [README.md](../README.md). Every user-facing, security, and architectural claim is
mapped to code and proving tests in [docs/CLAIMS.md](CLAIMS.md).

---

## 1. Platform Support & Honest Verification Status

| Platform / Surface | Status | Verification Notes |
| --- | --- | --- |
| **Linux x86_64** (Wayland + X11; KDE Plasma, GNOME, Hyprland, Sway) | **Supported & Verified Live** | Primary dev/GPU workstation target; `systemd --user` unit, XDG Desktop Portals, AT-SPI2 / `hands.py` + Rust `linux-hands`, Btrfs/Snapper CoW snapshots, rootless `bwrap` native JS plugin sandboxing + cross-platform Wasmtime WASI 0.3 plugins (**Live M4, Off by default**). Full unit and E2E suites run in CI on Linux. |
| **Windows 11 64-bit** | **Supported & Verified Live (VM)** | Verified live on clean Windows 11 Pro (`10.0.26300`): Task Scheduler / Service XML, user-SID Named Pipe IPC, pure-Node RFC 5280 TLS certs (no `openssl.exe`), VSS snapshots + ReFS Dev Drive CoW contracts, `.NET 9` NativeAOT `win-hands.exe`, cross-platform WASI 0.3 plugins via `wasmtime.exe`. Native JS plugins remain **Linux-only** (`bwrap`) and fail closed on Windows. |
| **macOS (`darwin`, Tahoe 26.3)** | **Verified Live (VM); Physical Apple Silicon MLX Pending** | Verified live on macOS Tahoe 26.3 (`Darwin 25.3.0`): `launchd` plist, APFS `cp -c` clone snapshots + undo, `/private/etc` + SIP symlink hardening, `UNIX_PATH_MAX` socket normalization, cross-platform WASI 0.3 plugins via Wasmtime. Native JS plugins remain **Linux-only** (`bwrap`) and fail closed on macOS. Physical Apple Silicon MLX GPU benchmarking awaits Apple Silicon hardware. |
| **Android Station Companion** (`phone-app/`) | **Compiled & Verified Live (API 30 + API 35)** | `app.astranavi.station` APK compiles via `scripts/build-android.sh` with QR + NSD mDNS discovery, 64-hex HTTPS cert pinning, `BiometricPrompt`-guarded sign-in key, scoped `CAMERA` borrow, `AlertPollerService`, and offline outbox; verified live on Android 11 VM & Android 15 emulator. |
| **iOS Station PWA & SwiftUI Wrapper** (`ios-app/`) | **PWA Live / SwiftUI Sources Built in CI Only** | Installable HTTPS PWA works on iOS Safari today. Native Swift core (`ios-app/Sources/AstraStationCore/`: cert pin, sign-in session, offline outbox) is built by `verify-ios-core` on macOS CI; requests are replayed against a real Station in `tests/iosOutboxProtocol.test.ts`. Full SwiftUI app (`ios-app/Sources/AstraStation/`) needs macOS + Xcode 15+ and has not run on a physical device. |
| **Wear OS Watch Station** (`wear-app/`) | **Compiled in CI; Not Run on a Watch** | Wear OS APK builds via `scripts/build-wear.sh` (`javac -Werror`, 16 KB `zipalign`, `apksigner verify`): pinned-TLS Station client, AndroidKeyStore-sealed tokens, Tile / Complication / OLED ambient surfaces, haptics, and phone relay refusing PC-only approvals. Source-checked by `tests/androidCompanionSecurity.test.ts`. |
| **watchOS Watch Station** (`ios-app/Sources/AstraWatchStation/`) | **Sources Only; Never Compiled for watchOS** | SwiftUI watch face, complication widget, WatchKit haptics, and WatchConnectivity relay. Files are `#if os(watchOS)`-guarded; guards are source-checked by `tests/phoneOutboxRefusals.test.ts`. |
| **Android XR Glimmer HUD** (`xr-app/`) | **Compiled in CI; Not Run on XR Hardware** | Thin 2D Jetpack Compose Glimmer HUD sharing `station-client-core/` with 5-endpoint continuity arbitration and fail-closed `403 PC_ONLY_ACTION_REJECTED` for PC-only actions. |
| **Steam Workshop** | **Removed in `1.0.0-beta.1`** | Unwired Steam Workshop folder scanner and signed-catalog reader were deleted. `src/core/workshopPack.ts` remains as the data-only `.anpack` auditor and installer for Avatar Studio and Voice Studio packs (never contacts Steam). |

---

## 2. Highlights Across `1.0.0-beta.1` – `1.0.0-beta.5`

All items below are mapped to implementation paths, proving tests, and explicit `Proven live:` /
`Not proven:` boundaries in [docs/CLAIMS.md](CLAIMS.md) and [CHANGELOG.md](../CHANGELOG.md).

- **Unified 14-Step Tool Loop & Adaptive TTC (`src/core/sharedToolLoop.ts`, `CLM-97`, `CLM-173`):**
  Single tool loop across `LocalEngine`, `llama-server`, and cloud adapters (`DEFAULT_MAX_TOOL_STEPS = 14`),
  mandatory tool-free wrap-up, bounded 1-shot empty-reply recovery, `< 5 ms` Adaptive Test-Time
  Compute (`no_think` / `short_think` / `deep_verify`), immutable `messages[0]` KV prefixes with
  `--ctx-checkpoints`, capability-probed `--spec-type` speculative decoding, and `smart-turn-v3`
  ONNX audio endpointing (`CLM-174`).
- **6-Class Structural Provenance & Encrypted HippoRAG-2/MemR3 (`CLM-175`–`CLM-176`):**
  Non-model-authored provenance badges (`[OWNER:told]` through `[EXTERNAL:untrusted]`), EN/JA/ZH
  cross-script ONNX entailment, `< 50 ms` encrypted SQLite HippoRAG-2/MemR3 retrieval, WASI-0.3
  Memp procedural skill compilation, and opt-in privacy-gated Visual Episodic Memory v2 with signed
  7-surface erasure receipts.
- **4K 2-Pass Native-DPI Grounding, Rust AT-SPI2/EIS & `bwrap`/CoW Sub-Workers (`CLM-177`–`CLM-178`):**
  Coarse-to-fine 4K HiDPI visual grounding, native Rust Linux AT-SPI2 + Wayland EIS + `/dev/uinput`
  hands, closed-loop `ActionTransaction` with CoW rollback, Z3-proved 11-dimension monotonic
  sub-worker confinement (`research`, `build_fix`, `ui_verify`), and WASI-0.3 `CodeAct` with IFC
  taint tracking.
- **Game-Mode Zero-Cost Delta-Vision, CPU ONNX Span Verifier & Anti-Sycophancy (`CLM-179`–`CLM-180`, `CLM-186`, `CLM-191`):**
  Change-gated `libmtmd` Delta-Vision with hard Game-Mode 0-FPS freeze and active VLM unload,
  structural Visual Prompt-Injection quarantine, local CPU ONNX `nli-deberta-v3-xsmall-ONNX`
  verifier, pre-emission streaming truth gate in ordinary & strict modes, zero-canned-reply
  anti-sycophancy, and live logprob split-conformal abstention (`BENCHMARKS.md §48`).
- **Contextual Proactivity Bandit, 0-VRAM VRM Choreography & `60–120 Hz` Rust Reflex (`CLM-181`–`CLM-184`):**
  Zero-PII `interruption-log.enc` Schema v2 with anytime-valid Waudby-Smith–Ramdas DR-OPE gating
  and hard anti-manipulation reward invariants, 0-VRAM prosody-coupled VRM 1.0 co-speech
  choreography, shared `station-client-core/`, and native Rust `hands/astra-reflex/` over lock-free
  `ANHF v2` SHM with `ExplicitUserIntentLease` and zero-touch anti-cheat lockout.
- **iPhone ANCS Notifications, Multimodal Audio & Tunneled `llama-rpc` (`CLM-89`–`CLM-96`):**
  Persistent BlueZ D-Bus ANCS client (`src/core/ancs.ts`, RAM-only, off by default), taint-marked
  multimodal audio transport (`src/core/omniAudioInput.ts`, loopback `llama-server` only), and
  loopback-tunneled mTLS/SSH `--rpc` support (`src/core/llamaRpcTunnel.ts`, refusing CVE-2026-137567
  `llama.cpp < b12658`).
- **Formal Verification & Dead-Module Gates (`CLM-164`, `tests/noUnreferencedModules.test.ts`):**
  Offline `Z3`, `Quint`, and `Verus` formal verification (`npm run verify:formal`), `0`-SCC
  module graph check, and CI dead-module gate ensuring every `src/` module is reachable from a
  production entrypoint.

---

## 3. Core Architecture & Capabilities (Pillars R1–R8)

### R1. One Runtime on Every Device
- **Headless `AstraDaemon` & OS Service Units (`src/daemon/`):** Runs identically across Linux
  (`systemd --user`), macOS (`launchd`), Windows (Task Scheduler / Service XML), and mobile
  companion bridges (`MobileRuntimeAdapter`).
- **Any Model Per Task Without Losing Memory (`src/core/modelRouter.ts`, `src/core/providers/`):**
  Bind local GGUF (`node-llama-cpp` / loopback `llama-server`), Apple Silicon MLX, opt-in
  OpenAI-compatible servers, Anthropic Claude, OpenAI GPT, or Google Gemini per task while sharing
  the same encrypted local memory. Cloud providers default **Off** with explicit per-model consent
  (`--consent-remote` / `cloudConsent` per turn or session approval). Single-turn `--model`
  overrides never sticky-bind a task. Sessions that read local-only data stay on this machine;
  excluded requests run locally if a model is on disk or fail closed without auto-downloading.
  Redirects are restricted to the same scheme, host, and port.
- **Hybrid GPU/Cloud Routing & Offline Reduced Mode (`src/core/dataRoutingPolicy.ts`,
  `src/core/hybridPipeline.ts`, `src/core/offlineCoordinator.ts`):** **Live (M1 + M5):** Local GPU
  handles screen reading, Vault/Recall indexing, and quick sorting while `HybridPipeline` scrubs
  PII/secrets (Luhn cards, SSNs, checksummed IBANs, password/PIN statements) before optional cloud
  reasoning, never sends saved memories, displays the off-machine badge, and logs every call in
  `CostAuditLog`. Canonical path locks (`~/finance/**`, `.ssh`, `.gnupg`, `.env*`, hidden home
  dotfiles/dotdirs, password managers, incognito windows, banking sites) fail closed against cloud
  dispatch. Manual (`astra offline on`) and default-off `offline.autoDetect` degrade cleanly to
  local models and lexical recall, queuing remote HTTP MCP reconnects in `offline-outbox.enc`.

### R2. Memory You Own
- **AES-256-GCM Encrypted At-Rest Storage — Live (M2) (`src/core/encryptedStore.ts`,
  `src/core/keyRecovery.ts`):** `EncryptedStore` (`AES-256-GCM`) seals `HerStore`, `MemoryStore`,
  `ConversationArchive`, `ActionLog`, `config.enc`, journal, traces, `CostAuditLog`, reminders,
  agenda, missions, routines, outbox, compiled skills, exclusions, workflows, Station pairings,
  fleet SSH keys, and A2A replay nonces using a random data key protected by Electron `safeStorage`
  / OS keyring or `ASTRA_NAVI_PASSPHRASE` (`ASTRA_NAVI_NO_OS_KEYRING=1` forces passphrase-only).
  Zero sibling `.memory.key` files; fails closed on locked/missing keyrings; keyed HMAC chains on
  `ActionLog` and `CostAuditLog`; verified pre-migration backups + SQLite `VACUUM`. Recovery uses
  one-time `ANRK1-...` recovery keys (`astra recovery-key new|use`, never stored readable) plus
  confirmed quarantine / Start Fresh.
- **Unified Exclusions, Opt-In Connectors & RAM-Only Screen Timeline (`src/core/exclusionPolicy.ts`,
  `src/core/memoryConnectors/`):** **Live (M1 + M5):** Unified password-manager, incognito,
  banking, and per-app/URL/folder rules across screen watch, notices, memory, recall, routing,
  outbound listeners, and connectors. `MemoryConnectorManager` (`files`, `email`, `chat`,
  `browserHistory`, `calendar`, `transcripts`) starts off per connector, enforces per-connector
  scope prompts (no bulk enable), marks notes untrusted/`imported`/`local-only` (tainting turns on
  retrieval, never overwriting owner notes), and supports per-connector/per-item purge.
  `ScreenTimelineConnector` samples focused app/title every 15 s in RAM only, pauses in games,
  skips private/excluded windows, and wipes on stop.
- **Provenance, Contextual Episodes, Open Export, E2E Sync & Idle Dreaming (`src/core/episodic.ts`,
  `src/core/memoryExport.ts`, `src/core/sync/memorySyncBridge.ts`, `src/core/memoryDreamer.ts`):**
  **Live (M1 + M5):** Inspect/pin/edit/delete memories with *"Why?"* provenance, export/import
  (`astra.memory.v1` JSON-LD, YAML, Markdown — scrubbing secrets and excluding untrusted/tainted/
  `local-only` items), pair devices for opt-in E2E LAN sync (`astra sync pair-code|pair`, X25519 +
  Ed25519 fingerprint confirmation, tombstone forget propagation, sealed `sync-identity.enc`), and
  run default-off local-only idle `MemoryDreamer` (yields on Game Mode, VRAM pressure, GPU > 72°C,
  and battery; queues conflicts for owner review; keeps set-aside notes restorable for 30 days).

### R3. Seeing and Acting Without Fighting for the Mouse
- **4-Tier Priority Routing (`src/core/semanticBridge.ts`):** Always chooses the most structured
  route first: **1. OS APIs** (MPRIS, PipeWire, KWin/X11/Hyprland/Sway/Win32/JXA) → **2. App
  Connectors / MCP / Browser DOM / LSP** → **3. Accessibility Tree** (AT-SPI2, UIA, AXUIElement) →
  **4. Screenshots** last (`LlamaVisionSidecar` + Set-of-Mark OCR).
- **Isolated Virtual Workspace (`src/core/isolatedWorkspace.ts`,
  `src/core/workspaceBackendSelect.ts`, `src/core/windowsAgentPlatform/agentWorkspace.ts`):**
  **Live (M4 + Cross-OS):** Starts on Linux `xvfb` or nested `kwin-xwayland` inside `bwrap`; fails
  closed on Windows/macOS unless explicitly opting into `windows-constrained` (Win32 Job Object
  `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, clearly labeled as sharing the logon session). Windows
  Agent Workspace (`windows-agent-workspace`) is strictly detection-only (`executionSupported: false`).
- **Workbench & Concurrent Background Agents (`src/core/agentQueue.ts`,
  `src/renderer/workbench.html`):** **Live (M4 + M5):** Unified Workbench (`Missions`, `Memory
  Graph`, `Policy Composer`, `Turn X-Ray`, `Audio & AEC`, `Avatar Studio`, `Extensions & Sync`,
  plus v6/v7 tool, grounding, vision, project graph, and fleet tabs) backed by `AgentQueueManager`
  with pause, cancel, takeover, and 30-minute default job timeout.

### R4. Learn Once, Then Run as a Script
- **Deterministic Workflow Recording, Replay & Hardening (`src/core/workflowRecorder.ts`,
  `src/core/workflowRunner.ts`, `src/core/safeRegex.ts`, `src/core/dryRun.ts`):** **Live (M1 +
  M4):** Records `WorkflowSpec` scripts, replays with zero AI calls (`llmCalls === 0`), diffs
  `revisions[]`, signs/verifies `.astraworkflow.json` bundles, enforces per-step preview-key
  approval before `preCheck` probes, guards `isSensitivePath`/`isPrivatePath`/`handsOff`, rejects
  ReDoS and octal/backref/control-escape backtracking patterns via `compileSafeRegex`, quarantines
  imported bundles as `proposed` + `untrusted`, and defaults `dryRunShellPipeline` to
  `isolatedOnly: true` (fail-closed without `bwrap`).

### R5. Your Devices Act as One Computer
- **Cross-Device Station, Hand-Off, Remote Commands & Phone Camera Borrow (`src/core/station.ts`,
  `src/core/continuity.ts`, `src/core/crossDevice.ts`, `src/core/phoneTools.ts`, `phone-app/`,
  `ios-app/`):** Paired devices reach Station over TLS on LAN/Tailscale (Android pins cert
  SHA-256), authorize mission approvals with the paired device token + signed-in Station session
  (credential-touching steps remain PC-only), claim desktop continuity hand-offs, invoke typed
  owner-only desktop commands (`POST /api/command`, 2-step confirmation for destructive actions),
  and answer single-use RAM-only `borrow_phone_camera` requests with visual + outside-text taint.

### R6. Trust and Safety
- **Task-Scoped, Time-Limited Permissions (`src/core/capabilityGrants.ts`,
  `src/core/permissions.ts`):** Scope grants by task, path globs, tool allowlist, invocation cap,
  and TTL. Hidden home dotfiles/dotdirs and canonical credential paths default to `{ decision:
  "ask", sensitive: true }` across file, shell, search, plugin, and remote tools (`CLM-191`).
- **Dual-LLM Prompt-Injection Isolation (`src/core/quarantinedReader.ts`, `src/core/riskRules.ts`):**
  Isolates untrusted web/email/OCR/MCP text in `tools: []` schema calls alongside OWASP MCP10
  `ToolSequenceGuard` and VPI-Bench visual taint latches (see [SECURITY.md](../SECURITY.md)).
- **Pre-Change Snapshots, Undo, Previews & Cost Audit (`src/core/snapshotUndo.ts`,
  `src/core/costAudit.ts`, `src/core/dryRun.ts`):** Btrfs/Snapper, APFS `cp -c`, Windows VSS/ReFS,
  or atomic journal snapshots before mutations; counterfactual 4-row `ActionPreview` cards;
  HMAC-chained `CostAuditLog`; and `--dry-run` preview mode (simulates model tool calls without
  executing mutations, and reports honestly when no model is configured).

### R7. Interaction, Presence & Accessibility
- **Point-and-Talk, Interruptible Voice & Focus-Aware Proactivity (`src/core/spatialBinding.ts`,
  `src/core/voice/`, `src/core/attention.ts`, `src/core/guidedCoach.ts`):** Pointer context is
  attached only to deictic spoken references (*"this"*, *"that"*, *"here"* in EN/JA/ZH). Supports
  NLMS AEC3 barge-in, talking-over-as-edit holds, digest batching during fullscreen/games/meetings,
  and non-destructive **"Show Me How"** ARIA live-region overlays.
- **3D Spatial Stage, Hologram Mode, Window Perching, Live Subtitles & Tactical Officer
  (`src/renderer/src/stage.ts`, `src/shared/hologramCamera.ts`, `src/main/windowPerching.ts`,
  `src/main/liveSubtitles.ts`, `src/core/gameWatch.ts`, `src/core/antiCheatGuard.ts`):** Multi-monitor
  docking, VRM 1.0 + MMD v3.0.0 + 2D sprite rigs with WGSL/GLSL anime rim shaders, opt-in RAM-only
  Kooima Hologram Mode, KWin/X11/Win/macOS Window Perching, local RAM-only Whisper Live Subtitles
  & Translation, automatic GPU VRAM yield during games, read-only Tactical Officer telemetry
  (Elite Dangerous, CS2/Dota 2 GSI, Forza/F1/AC UDP, War Thunder, RimWorld, Minecraft, Factorio),
  and hard virtual-HID lockout in Anti-Cheat Safe Game Mode.

### R8. Open Ecosystem
- **Inbound & Outbound MCP (`src/core/mcpClient.ts`, `src/core/mcpServer.ts`) & Windows Agent
  Platform (`src/core/windowsAgentPlatform/`):** **Live (M1 + M3):** Consume external MCP servers
  (`mcp:<server>.<tool>`) through MCP03 pins, 12 KiB schema caps, and MCP10 `ToolSequenceGuard`;
  optionally expose read-only owned memory over loopback Streamable HTTP/SSE `McpServer` (Off by
  default, `>= 32`-char sealed tokens, Host/Origin/scope/rate checks); and opt into Windows 11 ODR
  manifest registration and built-in Windows Agent Connectors.
- **Rule-Governed Inter-Person A2A (`src/core/a2aPolicyEngine.ts`, `src/core/a2aTransport.ts`) &
  Wyoming (`plugins/home-assistant-mqtt/wyoming.ts`):** **Live (M3, Off by default):** HTTPS-only
  pinned-mTLS + per-peer bearer + Ed25519 + replay-nonce `A2aTransport` with declarative disclosure
  rules, and pre-authenticated `WyomingBridgeServer` (`lanOptIn`, rate/connection caps, hands-off
  enforcement) using local Kokoro TTS (English) and Whisper STT only when explicitly allowed.
- **Strictly Read-Only Local API (`src/core/localApiServer.ts`), Linux-Only `bwrap` Signed Plugins
  (`src/core/pluginSandbox.ts`, `plugins/`) & User-Initiated Migration/`SKILL.md`
  (`src/core/migrationImport.ts`, `src/core/skillMdLoader.ts`):** **Live (M3–M5):** Loopback-only,
  strictly read-only `/v1/` REST + SSE `LocalApiServer` ([docs/api/openapi.yaml](api/openapi.yaml),
  [docs/OPEN_SPEC.md](OPEN_SPEC.md)); Ed25519-signed bundled plugins (`defaultEnabled: false`,
  per-plugin approval, host connection broker, **Linux-only** rootless `bwrap` for native JS
  plugins, cross-OS WASI 0.3 via Wasmtime); and user-initiated-only OpenClaw/Hermes migration with
  sealed untrusted skill quarantine (`astra skills own <folder> --yes` in a terminal only; imported
  `SOUL.md` held for review, never auto-applied).

---

## 4. Profile Backup & Restore Scope (`.anprof`)

Companion profiles export and atomically restore via mandatory passphrase-encrypted (AES-256-GCM)
and SHA-256 verified gzipped `*.anprof` bundles (`src/core/profileBackup.ts`,
`src/core/keyRecovery.ts`):

- **Included (sealed):** Settings (`config.enc`), `her.db`, memories, past and in-progress
  conversations, journal, compiled skills, agenda, reminders, missions, routines, standing orders,
  exclusions, offline outbox, MCP tool pins, issued listener client tokens, and A2A identity/peers.
- **Excluded (machine-local):** Recorded workflows (`workflow-*.enc`), mission step outputs
  (`mission-artifact.*.enc`), undo snapshots, Station/fleet keys, downloaded model weights, and
  sync identity.
- **Atomic restore:** Stops Astra first, archives the replaced profile sealed in
  `pre-restore-backups/`, and preserves machine-local keys/pairings on the same PC (re-pair devices
  only when restoring onto another computer).

---

## 5. Cross-Platform Helper Setup & Testing Guarantees

```sh
npm run setup -- --status       # JSON check of voice, onnx-voice, hands, ocr, launcher, bridge
npm run setup -- all            # Configure optional local helpers
npm run setup-ocr               # Download ONNX detection/recognition OCR weights
npm run setup-browser-bridge    # Register app.astranavi.dom_bridge native host
npm run setup-voice             # Optional Python Qwen3-TTS voice env via uv (not needed for Kokoro)
npm run install-launcher        # Register desktop app launcher shortcut
```

- **Hermetic offline tests:** Both unit and E2E suites require Node.js 24+ and load
  `tests/setupNetworkGuard.ts`, failing any non-loopback network attempt and isolating every test
  inside a temporary home folder. `npm run test:offline` runs inside a loopback-only `bwrap`
  network namespace.
- **Linux `bwrap` note:** On Ubuntu 24.04, unprivileged user namespaces for native plugin sandbox
  tests require `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`.
- **Release workflow note:** See [docs/RELEASING.md](RELEASING.md) for signing secrets and release
  tag promotion requirements.

---

## 6. Repository Directory Map

| Path | Contents |
| --- | --- |
| `src/daemon/` | Headless `AstraDaemon` (`runtime.ts`), authenticated local IPC (`ipcServer.ts`), OS units (`serviceUnits.ts`), modular bootstrap & RPC handlers |
| `src/cli/` | First-class terminal CLI (`astra`: `index.ts`, `customModels.ts`, `doctor.ts`) attaching to `AstraDaemon` or running standalone |
| `src/core/` | Core runtime: permissions, capability grants, `QuarantinedReader`, `SnapshotUndoManager`, `CostAuditLog`, `CausalDryRunner`, `ModelRouter`, `DataRoutingPolicy`, `HybridPipeline`, `OfflineCoordinator`, `ExclusionPolicy`, `EncryptedStore`, `EpisodicGraph`, `MemoryDreamer`, `SemanticResolver`, `IsolatedWorkspaceManager`, `AgentQueueManager`, `WorkflowRunner`, `safeRegex.ts`, `CrossDeviceDispatcher`, `SpatialBinding`, `GuidedCoach`, `mcpClient.ts`, opt-in listeners (`mcpServer.ts`, `a2aTransport.ts`, `localApiServer.ts`), `PluginSandbox` (Linux-only `bwrap`), pure-Node TLS, SSH fleet |
| `src/core/providers/` | Multi-provider adapters (`localLlama.ts`, `mlx.ts`, `anthropic.ts`, `openai.ts`, `gemini.ts`, `catalog.ts`) |
| `src/core/memoryConnectors/` | Opt-in local connectors (`files`, `email`, `chat`, `browserHistory`, `calendar`, `transcripts`, RAM-only `screenTimeline`) |
| `src/core/sync/` | Opt-in E2E encrypted LAN memory sync (`memorySyncBridge.ts`, `syncPairing.ts`) |
| `src/core/platform/` | `PlatformAdapter` OS backends (`linux.ts`, `xdgPortal.ts`, `windows.ts`, `winSandbox.ts`, `macos.ts`, `safety.ts`) |
| `src/core/voice/` | Zero-Python `OnnxVoice` (`Kokoro-82M`), optional `FullVoice` (`Qwen3-TTS`), Moonshine/Whisper STT, smart-turn VAD, NLMS AEC, barge-in |
| `src/main/` & `src/preload/` | Thin Electron shell, encrypted `astranavi://` model loader, tray, IPC bridges, multi-monitor docking, Workbench host |
| `src/renderer/` | BabylonJS VRM 1.0 + MMD + 2D Sprite stage (WGSL/GLSL), Settings & 60s Wizard, Workbench |
| `src/shared/` | Cross-process IPC types, VRM 1.0 parser/spring-bones, 2D sprite schema, avatar motion, spatial stage math |
| `assets/models/` | Bundled **Astra Navi** v3.0.0 avatar (`ai-navigator/`) under bundled-app asset license |
| `plugins/` | Opt-in bundled plugin packs (`coding-companion`, `creative-pipeline`, `home-assistant-mqtt`, `homelab-ops`, `lan-game-copilot`, `local-vault-rag`, `obs-cohost`; `defaultEnabled: false`, Ed25519-signed, Linux-only `bwrap`) |
| `wasm-plugins-v2/` & `wit/` | Cross-platform WASI 0.3 Rust plugin cores (Verus-verified) & WIT interfaces |
| `hands/` | Native Rust `linux-hands-native/`, `astra-reflex/`, Linux `hands.py`, and `.NET 9` NativeAOT `win-hands-native/` |
| `browser-bridge/` & `ide-bridge/` | Read-only WebExtension + native host (`app.astranavi.dom_bridge`) and IDE integration |
| `station-client-core/`, `phone-app/`, `ios-app/`, `wear-app/`, `xr-app/` | Shared Station client core + Android, iOS, Wear OS, watchOS, and Android XR companion clients |
| `docs/` | `CLAIMS.md`, `CAPABILITIES.md`, `ARCHITECTURE_UPGRADE_PLAN.md`, `OPEN_SPEC.md`, `api/openapi.yaml`, `RELEASING.md` |
| `train/` & `evals/` | Local LoRA SFT/embedder trainer (`train/lora.py`), 248-case eval suite, deterministic fuzz gate, `BENCHMARKS.md` |
| `tests/` | Vitest unit suites + `tests/e2e/` 5-tier opaque-box & adversarial security suites + dead-module CI check |
