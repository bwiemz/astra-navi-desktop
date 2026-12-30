# Astra Navi Desktop — Full Capabilities Guide

This guide breaks down **every capability Astra Navi Desktop includes**, what each feature can do
in everyday life, and where to turn it on. For step-by-step installation, see
[Getting Started](GETTING_STARTED.md). For system architecture, benchmarks, cryptography, and
source builds, see [How It Works](HOW_IT_WORKS.md). Every user-facing, security, and architectural
claim is mapped to exact code and proving tests in [docs/CLAIMS.md](CLAIMS.md).

---

## 1. Conversational Companion, Voice & 3D Presence

### Live 3D Desktop Stage & Custom Avatars
- **What it does:** Renders an expressive 3D companion right on your desktop with natural
  breathing, blinking, lip-sync, eye contact, physics, and 0-VRAM prosody-coupled co-speech
  choreography (`src/renderer/src/stage.ts`, `src/renderer/src/prosodyChoreography.ts`).
- **What you can customize:** Keep the bundled **Astra Navi** v3.0.0 chibi navigator or drag and
  drop your own **VRM 1.0** (VRoid Studio), **MMD** (`.pmx`/`.pmd`), or **2D layered sprite**
  character, plus `.vrma`/`.vmd` motion clips, rim lighting, outline weight, and framing presets.
- **How to use it:** Hover over Astra for **Emotes**, **Tune**, **Auto-Frame**, **Avatar-Only**,
  and **Click-Through Lock**, or open **Settings → Astra → Avatar studio** / **Workbench → Lab → Her stage**.

### Natural Interruptible Full-Duplex Voice
- **What it does:** Talk hands-free with local wake word (`"Astra"`), local speech recognition
  (`Moonshine` for fast English, `Whisper` for multilingual), local neural speech (`Kokoro-82M`
  ONNX, optional `Qwen3-TTS`, or OS speech), acoustic echo cancellation (AEC3), and `smart-turn-v3`
  turn-taking.
- **Smart interruptions:** Talk over Astra mid-sentence to pause or steer her without breaking
  active work (*"Stop talking and keep going"* silences speech while keeping a job running;
  *"Cancel the job if it fails"* sets a condition instead of aborting early).
- **How to use it:** Click the **Microphone** icon on the stage or enable hands-free listening in
  **Settings → Voice**.

### Spatial Presence: Hologram Mode, Window Perching & Live Subtitles
- **Window Perching *(opt-in)*:** Lets Astra perch on top of your active window's title bar, ride
  along as you drag or resize windows, hop across monitors, and dodge your mouse cursor
  (`src/main/windowPerching.ts`).
- **Hologram Mode *(opt-in)*:** Uses strictly RAM-only local webcam head tracking for subtle 3D
  off-axis parallax and eye contact (`src/shared/hologramCamera.ts`) — zero frames ever leave RAM.
- **Live Subtitles & Translation *(opt-in)*:** Captions and translates PC audio (for example,
  Japanese streams, games, or calls) in a click-through transparent bottom overlay strictly in
  volatile RAM (`src/main/liveSubtitles.ts`).
- **Point-and-Talk Spatial Binding:** When you point at something and say *"what's this?"* or
  *"summarize that"*, Astra attaches pointer context only for deictic references (`src/core/spatialBinding.ts`).

### Game Mode & Tactical Officer
- **Anti-Cheat Safe Game Mode:** Automatically pauses screen watchers, unloads vision models to
  free VRAM, holds non-urgent alerts, and locks out all virtual mouse/keyboard automation while a
  fullscreen game runs (`src/core/gameWatch.ts`, `src/core/antiCheatGuard.ts`).
- **Tactical Officer *(opt-in, strictly read-only)*:** Reads official local game telemetry feeds
  with zero memory hooks or DLL injection — supporting Elite Dangerous journals, CS2/Dota 2 Valve
  GSI, sim-racing UDP (Forza, F1, Assetto Corsa), War Thunder, RimWorld, Minecraft, and Factorio.

---

## 2. Private Memory, Knowledge & Connectors

### Encrypted Local Memory You Own
- **What it does:** Remembers facts, preferences, routines, and project context across chats inside
  an AES-256-GCM encrypted SQLite store (`EncryptedStore`, `HerStore`, `MemoryStore`,
  `ConversationArchive`) with `< 50 ms` hybrid lexical + HippoRAG-2/MemR3 retrieval and
  cross-script EN/JA/ZH entailment (`CLM-175`, `CLM-176`).
- **6-Class Structural Provenance:** Tracks where every fact came from (`[OWNER:told]` through
  `[EXTERNAL:untrusted]`) so external web pages or emails can never silently overwrite your rules.
- **Bi-Temporal Project Timeline & Graph:** Tracks what is true *now* vs. what *used* to be true
  across coding projects and build targets without stale history displacing current facts.
- **How to use it:** Open **Settings → Memory** to search, pin, edit, inspect **"Why?"**
  provenance, export (`astra.memory.v1` JSON-LD / YAML / Markdown), or forget anything permanently.

### Opt-In Memory Connectors & RAM-Only Screen Timeline
- **Connectors *(all Off by default)*:** Individually connect local exports from `files`, `email`,
  `chat`, `browserHistory`, `calendar`, or `transcripts` with per-connector scope prompts. All
  imported content is quarantined as untrusted + `local-only` and purgeable per item or connector.
- **Screen Timeline *(opt-in, RAM-only)*:** Samples focused app/window titles every 15 seconds in
  volatile RAM only, skips password managers/incognito/banking windows, pauses in games, and wipes
  cleanly on stop.
- **Idle Dreaming *(opt-in, local-only)*:** Runs only when your PC is idle on AC power and cool
  (`MemoryDreamer`), organizing notes and queuing contradictions for your review — never merging
  silently. Optional isolated skill/style compartments (**Dreaming 3.0**) support verified
  7-surface zero-recovery erasure (`CLM-164`).

### Multi-Person Household Isolation *(opt-in)*
- **4-Partition Privacy Vault (`HouseholdMemoryVault`):** Separates `owner_vault`, per-member
  HKDF-isolated `member:<id>` partitions, `household_shared`, and RAM-only `guest` sessions with
  1-click cryptographic member wipe.
- **Room Presence & Voice Anti-Spoofing:** CPU `CAM++` speaker matching and optional `pyannote`
  diarization act strictly as low-trust hints (`voice_hint_only`) — a cloned or recorded voice can
  never unlock the owner's vault or sensitive tools (`CLM-166`).

---

## 3. Desktop Actions, Coaching & Reliable Automation

### 4-Tier Structured Action Routing
Astra prefers clean, reliable OS interfaces over blind screen clicking (`src/core/semanticBridge.ts`):
1. **OS APIs** (media controls, audio routing, window managers on KDE/Hyprland/Sway/X11/Windows/macOS)
2. **App Connectors / MCP / Browser DOM / Chrome 150+ WebMCP / IDE LSP**
3. **Accessibility Trees** (AT-SPI2 on Linux via Rust `linux-hands`, UIA on Windows via `.NET 9`
   `win-hands.exe`, AXUIElement on macOS)
4. **4K 2-Pass Native-DPI Visual Grounding** (screenshots + OCR only as a last resort)

### Ask-First Preview Cards & One-Click Undo
- **4-Row `ActionPreview` Card:** Every mutating tool shows exact target, reversibility badge
  (`CoW/APFS/Btrfs/VSS snapshot ready` vs. `Irreversible`), blast radius, and expandable
  counterfactual dry-run diff before running (`CLM-163`).
- **Pre-Change Snapshots (`SnapshotUndoManager`):** Automatically captures Btrfs/Snapper, APFS
  `cp -c`, Windows VSS/ReFS, or sealed journal snapshots before edits so you can undo cleanly.
- **"Show Me How" Guided Coach (`GuidedCoach`):** Walks you through unfamiliar apps with
  non-destructive step-by-step highlights without touching your mouse or keyboard.

### Deterministic Zero-AI Workflows
- **Learn Once, Replay at Zero AI Cost (`WorkflowRecorder` / `WorkflowRunner`):** Turn repeated
  tasks into pinned `WorkflowSpec` scripts that replay with `0` LLM calls, per-step preview-key
  approvals, safe non-backtracking regex checks, and isolated dry-runs (`CLM-191`).

### Durable Multi-Hour Missions & Optional Workbench
- **Durable HTN Missions (`CLM-200`):** Run multi-step background missions backed by SQLite-WAL
  checkpoints, Ed25519-signed scope envelopes, anti-meltdown loop breakers, and `< 800 ms`
  **WebDreamer/WMA lookahead** that warns before irreversible external actions. You type the goal in
  the Workbench under **Tasks** with **New task**, one step per sentence. Each step that changes a
  file or runs a command shows what it will do and asks first. In a git project a change waits under
  **Lab**, **Helpers**, until you apply it.
- **Workbench (`src/renderer/workbench.html`):** Four everyday pages: **Tasks** (what she works on,
  with her questions and your answers), **Memory** (read, correct and forget what she knows),
  **Automations** (coming reminders to put off or delete, what she keeps watch on, to pause or
  delete) and **Activity** (what she did, with undo where a copy from before is kept). The expert
  tools, such as the camera and light of her stage, browser tools, project history, helpers, several
  PCs and keys, are folded away under **Lab**, each with one line on what it is for.
- **Isolated Virtual Workspaces & Sub-Workers:** Confines background research, build-fix, and
  UI-verify sub-workers inside Linux `xvfb`/`kwin-xwayland` + `bwrap` sandboxes with CoW diff
  review (`CLM-178`). On Windows, `windows-constrained` offers explicit opt-in Win32 Job Object
  isolation (clearly labeled as sharing the logon session), while Windows Agent Workspace remains
  detection-only.

---

## 4. Multi-Model Brains, Execution Engines & Home Cluster

- **Built-In Local Models & Any-Model Per Task (`ModelRouter`):** Run local GGUF (`node-llama-cpp`
  or unified loopback `llama-server`), Apple Silicon MLX, loopback Ollama/LM Studio, or opt-in
  cloud models (Claude, GPT, Gemini) per task while keeping one shared encrypted local memory.
- **Adaptive Execution Engines (`CLM-198`, `CLM-204`):** Live-wired `executionEngineProfile`
  supports default speculative autoregressive inference (`speculative-ar-default`), `Lumine 2`
  streaming VLM mode (`lumine2-streaming`), `RWKV-7` constant-memory recurrent snapshots
  (`rwkv7-o1-recurrent`), and gated opt-in LAN block-diffusion, plus an optional 0-VRAM CPU/NPU
  Sentinel sidecar (`CLM-165`).
- **Home-Cluster Pooling & Instant Failover (`CLM-199`, `CLM-205`):** Pool extra PCs on your home
  LAN strictly inside pre-transmit DER SHA-256 pinned-mTLS `X25519MLKEM768` channels with real
  streaming inference and automatic `< 2 s` local fallback if a peer disconnects.
- **Offline Reduced Mode:** Flip `Offline Mode` on (manually or via opt-in `offline.autoDetect`) to
  run strictly locally and queue remote MCP reconnects cleanly in `offline-outbox.enc`.

---

## 5. Cross-Device Continuity & Smart Home

### Paired Phone, Watch & XR Companions (`Station`)
- **Direct Local Encrypted Connection:** Pair Android (`phone-app/`) and iPhone (`ios-app/`) over
  LAN or Tailscale via camera QR scanning or deep links, and pair Wear OS (`wear-app/`) and Android
  XR (`xr-app/`) via certificate-pinned deep links (`astranavi://station`, `astranavi://pair-mesh`,
  `astranavi-watch://`, `astranavi-xr://`) or manual 6-digit pairing code entry exchanging over
  pinned TLS `POST /pair` into AndroidKeyStore-sealed tokens. All companions enforce 64-hex cert
  pinning and **phone-compatible
  Hybrid Post-Quantum TLS 1.3** (`X25519MLKEM768:X25519:P-256`, automatically negotiating
  post-quantum security where supported while staying compatible with standard mobile TLS 1.3 stacks
  — `CLM-202`).
- **4-Device Continuity Lease Ledger (`CLM-167`):** Routes each notification to exactly one active
  surface (Desktop → Phone → Watch → Room satellite) with zero duplicate alerts, instant dismissal
  sync, and `powerMonitor` sleep/wake handoff. High-impact PC-only actions stay locked to your PC.
- **Remote Commands & Phone Camera Borrow:** Trigger owner-verified desktop commands or borrow your
  phone's camera for a single RAM-only photo inspection (e.g., reading a document or error screen).
- **Android XR Spatial/Gyro Gestures (`CLM-203`):** Real hover-dwell gaze, pinch detection, and
  gyroscope nod/shake confirmation in `XrAmbientGestureDetector.kt` (zero fake desktop buttons).

### Local Smart Home (Matter 1.4) & Multi-Room Voice
- **Pure-Node Matter 1.4 Controller (`CLM-164`):** Commission and control local Matter lights,
  switches, thermostats, and sensors over PASE/CASE UDP with sealed fabric persistence
  (`matter-fabric.enc`) and zero cloud hubs (Matter 1.5.1 WebRTC cameras stay behind an explicit
  experimental RAM-only flag).
- **Multi-Room Wyoming Voice Satellites:** Optionally connect authenticated Home Assistant Voice PE
  satellites over your LAN for room-aware spoken help.
- **E2E Encrypted LAN Memory Sync (`MemorySyncBridge`):** Sync owned memories directly between your
  own devices with X25519/Ed25519 pairing and tombstone forget propagation (no relay server).

---

## 6. Trust, Truthfulness, Recovery & Well-Being

- **Honest Pre-Emission Truth Verification (`CLM-186`, `CLM-191`):** Verifies tool-completion
  claims against structured execution receipts before displaying or speaking replies in both
  ordinary and strict modes, backed by an optional CPU ONNX span verifier, live logprob
  split-conformal abstention, and zero-canned-reply anti-sycophancy.
- **Prompt-Injection & Credential Defenses (`SECURITY.md`):** Dual-LLM `QuarantinedReader`, OWASP
  MCP10 `ToolSequenceGuard`, VPI visual taint latches, `ApprovalBudgetCircuitBreaker` (`3/turn`,
  `6/episode`), default-deny hidden home dotfile/credential reads, and fail-closed `DataRoutingPolicy`
  + `HybridPipeline` PII scrubbing.
- **Hardware Presence Auth & SD-JWT Concierge (`CLM-195`, `CLM-203`):** Real W3C WebAuthn Level 3
  and Linux USB FIDO2 (`libfido2`) hardware presence checks protect vault unlocks and sensitive
  approvals, alongside local IETF RFC 9901 SD-JWT selective-disclosure credentials.
- **Sovereign Post-Quantum Backups & Redeemable SLIP-0039 Recovery (`CLM-194`, `CLM-202`):**
  Export hybrid post-quantum `.anlife` v2 archives (`X25519 + ML-KEM-768`) and split your real
  vault unlock key into two-level **SLIP-0039** mnemonic recovery shards verified to restore the
  actual encrypted vault with zero cloud escrow.
- **Healthy Companion Boundaries (`CLM-201`):** Open-core flourishing guards and encrypted local
  usage-health pacing in **Settings → Advanced → Rules & checks** prevent emotionally manipulative,
  guilt-tripping, or sycophantic behavior while respecting your autonomy.

---

## 7. Open Ecosystem & Sandboxed Extensions

- **Two-Way MCP (`McpHub` & `McpServer`):** Connect external MCP servers with SHA-256 schema pin
  lockfiles and 12 KiB caps; optionally expose read-only owned memory over loopback Streamable
  HTTP/SSE (`Off by default`).
- **Rule-Governed Inter-Person A2A (`A2aTransport`):** Opt-in HTTPS + mTLS + Ed25519 peer
  coordination (e.g., `free_busy_only` scheduling) with hard local-only path locks.
- **Strictly Read-Only Local API (`LocalApiServer`):** Opt-in loopback `/v1/` REST + SSE server
  ([docs/api/openapi.yaml](api/openapi.yaml), [docs/OPEN_SPEC.md](OPEN_SPEC.md)).
- **Signed Sandboxed Plugins (Off by Default):**
  - **Native JS plugins (`plugins/`):** Ed25519-signed, host-brokered network, **Linux-only**
    inside rootless `bwrap` (failing closed on Windows/macOS).
  - **WebAssembly plugins (`wasm-plugins-v2/`):** Cross-platform **Linux, Windows, and macOS**
    under Wasmtime (dual WASI 0.2 / WASI 0.3) with zero ambient authority and Verus-verified pure
    Rust policy cores (`CLM-164`).
- **User-Initiated Migration & `SKILL.md` Import:** Import OpenClaw/Hermes notes or `SKILL.md`
  skills into `<workspace>/.agents/skills` under sealed untrusted quarantine until you review them.

---

## 8. Platform Support & Honest Verification Status

| Platform / Surface | Status | Verification Notes |
| --- | --- | --- |
| **Linux x86_64** (Wayland + X11; KDE Plasma, GNOME, Hyprland, Sway) | **Supported & Verified Live** | Primary dev/GPU workstation target; `systemd --user`, XDG Desktop Portals, AT-SPI2 / `hands.py` + Rust `linux-hands` + `astra-reflex`, Btrfs/Snapper CoW snapshots, rootless `bwrap` native JS plugins + cross-platform Wasmtime WASI 0.3 plugins (**Live M4, Off by default**). Full unit and E2E suites run in CI on Linux. |
| **Windows 11 64-bit** | **Supported & Verified Live (VM)** | Verified live on clean Windows 11 Pro (`10.0.26300`): Task Scheduler / Service XML, user-SID Named Pipe IPC, pure-Node RFC 5280 TLS certs, VSS snapshots + ReFS Dev Drive CoW contracts, `.NET 9` NativeAOT `win-hands.exe`, cross-platform WASI 0.3 plugins via `wasmtime.exe`. Native JS plugins remain **Linux-only** (`bwrap`) and fail closed on Windows. |
| **macOS (`darwin`, Tahoe 26.3)** | **Verified Live (VM); Physical Apple Silicon MLX Pending** | Verified live on macOS Tahoe 26.3 (`Darwin 25.3.0`): `launchd` plist, APFS `cp -c` clone snapshots + undo, `/private/etc` + SIP symlink hardening, `UNIX_PATH_MAX` socket normalization, cross-platform WASI 0.3 plugins via Wasmtime. Native JS plugins remain **Linux-only** (`bwrap`) and fail closed on macOS. Physical Apple Silicon MLX GPU benchmarking awaits Apple Silicon hardware. |
| **Android Station Companion** (`phone-app/`) | **Compiled & Verified Live (API 30 + API 35)** | `app.astranavi.station` APK compiles via `scripts/build-android.sh` with QR + NSD mDNS discovery, 64-hex HTTPS cert pinning + hybrid PQC TLS 1.3 compatibility, `BiometricPrompt`-guarded sign-in key, scoped `CAMERA` borrow, `AlertPollerService`, and offline outbox; verified live on Android 11 VM & Android 15 emulator. |
| **iOS Station PWA & SwiftUI Wrapper** (`ios-app/`) | **PWA Live / SwiftUI Sources Built in CI Only** | Installable HTTPS PWA works on iOS Safari today. Native Swift core (`ios-app/Sources/AstraStationCore/`: cert pin, sign-in session, offline outbox) is built by `verify-ios-core` on macOS CI; requests are replayed against a real Station in `tests/iosOutboxProtocol.test.ts`. The SwiftUI app is compiled unsigned for the iOS simulator and for a real iPhone by `verify-ios-app-build`; building it to install needs macOS + Xcode, and it has not run on a physical device. |
| **Wear OS Watch Station** (`wear-app/`) | **Compiled in CI; Not Run on a Watch** | Wear OS APK builds via `scripts/build-wear.sh` (`javac -Werror`, 16 KB `zipalign`, `apksigner verify`): pinned-TLS Station client, AndroidKeyStore-sealed tokens, talking and writing to her once the owner allowed it on a signed-in phone, with a code the watch shows (a permission that opens nothing else, ends after 12 hours without use and after 7 days at most, and is listed in Settings), one page per question that sends you to the phone to answer (the PC gives the command only to a signed-in device, and the watch app has no sign-in), quick settings tile, page with only the time, haptics, and phone relay for written words (spoken ones need the PC itself in reach) that refuses PC-only approvals. No Wear OS tile or watch face complication (both need androidx). |
| **watchOS Watch Station** (`ios-app/Sources/AstraWatchStation/`) | **Compile-Gated in CI; Never Run on a Watch** | Talk, handoff, and one page per question with what the PC checked about it (what it touches, whether it can be undone, whether anything is sent) and the whole command; Smart Stack / complication widget; WatchKit haptics; WatchConnectivity relay. The required CI job `verify-ios-app-build` compiles it unsigned for the watchOS simulator; its sources are checked in `tests/phoneOutboxRefusals.test.ts`, `tests/iosCompanionShell.test.ts` and `tests/questionFactsOnDevices.test.ts`. |
| **Android XR Glimmer HUD** (`xr-app/`) | **Compiled in CI; Not Run on XR Hardware** | Thin 2D Jetpack Compose Glimmer HUD sharing `station-client-core/` with real `XrAmbientGestureDetector.kt` hover-dwell/pinch/gyroscope gestures, 5-endpoint continuity arbitration, and fail-closed `403 PC_ONLY_ACTION_REJECTED`. |
| **Steam Workshop** | **Removed in `1.0.0-beta.1`** | Unwired Steam Workshop scanner was deleted. `src/core/workshopPack.ts` remains as the data-only `.anpack` auditor and installer for Avatar Studio and Voice Studio packs (never contacts Steam). |

---

## 9. Profile Backup & Restore Scope (`.anprof` & `.anlife` v2)

Companion profiles export and atomically restore via mandatory passphrase-encrypted AES-256-GCM
`.anprof` bundles (`src/core/profileBackup.ts`) or hybrid post-quantum `X25519 + ML-KEM-768`
`.anlife` v2 archives (`src/core/anlifeBundle.ts`):

- **Included (sealed):** Settings (`config.enc`), `her.db`, memories, past and in-progress
  conversations, journal, compiled skills, agenda, reminders, missions, routines, standing orders,
  exclusions, offline outbox, MCP tool pins, issued listener client tokens, and A2A identity/peers.
- **Excluded (machine-local):** Recorded workflows (`workflow-*.enc`), mission step outputs
  (`mission-artifact.*.enc`), undo snapshots, Station/fleet keys, downloaded model weights,
  household member vaults, and sync identity.
- **Atomic restore:** Stops Astra first, archives the replaced profile sealed in
  `pre-restore-backups/`, and preserves machine-local keys/pairings on the same PC (re-pair devices
  only when restoring onto another computer).
- **Forgetting reaches those copies:** A note you have her forget is taken out of what a restore
  archived as well; the rest of the archived profile stays.

---

## 10. Optional Local Helper Setup & Testing Guarantees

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

## 11. Repository Directory Map

| Path | Contents |
| --- | --- |
| `src/daemon/` | Headless `AstraDaemon` (`runtime.ts`), authenticated local IPC (`ipcServer.ts`), OS units (`serviceUnits.ts`), modular bootstrap & RPC handlers |
| `src/cli/` | First-class terminal CLI (`astra`: `index.ts`, `customModels.ts`, `doctor.ts`) attaching to `AstraDaemon` or running standalone |
| `src/core/` | Core runtime: permissions, capability grants, `QuarantinedReader`, `SnapshotUndoManager`, `CostAuditLog`, `CausalDryRunner`, `ModelRouter`, `DataRoutingPolicy`, `HybridPipeline`, `OfflineCoordinator`, `ExclusionPolicy`, `EncryptedStore`, `EpisodicGraph`, `MemoryDreamer`, `SemanticResolver`, `IsolatedWorkspaceManager`, `AgentQueueManager`, `WorkflowRunner`, `safeRegex.ts`, `CrossDeviceDispatcher`, `SpatialBinding`, `GuidedCoach`, `mcpClient.ts`, opt-in listeners (`mcpServer.ts`, `a2aTransport.ts`, `localApiServer.ts`), `PluginSandbox` (Linux-only `bwrap`), `WasmPluginHost`, pure-Node TLS, Matter 1.4, Durable HTN, Flourishing Guard, Sovereign Recovery, SSH fleet |
| `src/core/providers/` | Multi-provider adapters (`localLlama.ts`, `mlx.ts`, `anthropic.ts`, `openai.ts`, `gemini.ts`, `catalog.ts`) |
| `src/core/memoryConnectors/` | Opt-in local connectors (`files`, `email`, `chat`, `browserHistory`, `calendar`, `transcripts`, RAM-only `screenTimeline`) |
| `src/core/sync/` | Opt-in E2E encrypted LAN memory sync (`memorySyncBridge.ts`, `syncPairing.ts`) |
| `src/core/platform/` | `PlatformAdapter` OS backends (`linux.ts`, `xdgPortal.ts`, `windows.ts`, `winSandbox.ts`, `macos.ts`, `safety.ts`) |
| `src/core/voice/` | Zero-Python `OnnxVoice` (`Kokoro-82M`), optional `FullVoice` (`Qwen3-TTS`), Moonshine/Whisper STT, smart-turn VAD, NLMS AEC, barge-in, duplex talker |
| `src/main/` & `src/preload/` | Thin Electron shell, encrypted `astranavi://` model loader, tray, IPC bridges, multi-monitor docking, Workbench host |
| `src/renderer/` | BabylonJS VRM 1.0 + MMD + 2D Sprite stage (WGSL/GLSL), Settings & 60s Wizard, Workbench |
| `src/shared/` | Cross-process IPC types, VRM 1.0 parser/spring-bones, 2D sprite schema, avatar motion, spatial stage math |
| `assets/models/` | Bundled **Astra Navi** v3.0.0 avatar (`ai-navigator/`) and still pictures of it for a paired, signed-in phone (`ai-navigator-pictures/`), both under the bundled-app asset license |
| `plugins/` | Opt-in bundled plugin packs (`coding-companion`, `creative-pipeline`, `home-assistant-mqtt`, `homelab-ops`, `lan-game-copilot`, `local-vault-rag`, `obs-cohost`; `defaultEnabled: false`, Ed25519-signed, Linux-only `bwrap`) |
| `wasm-plugins-v2/` & `wit/` | Cross-platform WASI 0.3 Rust plugin cores (Verus-verified) & WIT interfaces |
| `hands/` | Native Rust `linux-hands-native/`, `astra-reflex/`, Linux `hands.py`, and `.NET 9` NativeAOT `win-hands-native/` |
| `browser-bridge/` & `ide-bridge/` | Read-only WebExtension + Chrome 150+ WebMCP bridge (`app.astranavi.dom_bridge`) and IDE integration |
| `station-client-core/`, `phone-app/`, `ios-app/`, `wear-app/`, `xr-app/` | Shared Station client core + Android, iOS, Wear OS, watchOS, and Android XR companion clients |
| `docs/` | `GETTING_STARTED.md`, `CAPABILITIES.md`, `HOW_IT_WORKS.md`, `CLAIMS.md`, `ARCHITECTURE_UPGRADE_PLAN.md`, `OPEN_SPEC.md`, `WASM_PLUGIN_SDK.md`, `api/openapi.yaml`, `RELEASING.md` |
| `formal/` | Offline Quint state-machine specs & Verus/Z3 formal verification attestations |
| `train/` & `evals/` | Local LoRA SFT/embedder trainer (`train/lora.py`), 248-case eval suite, deterministic fuzz gate, `BENCHMARKS.md` |
| `tests/` | Vitest unit suites + `tests/e2e/` 5-tier opaque-box & adversarial security suites + dead-module CI check |
