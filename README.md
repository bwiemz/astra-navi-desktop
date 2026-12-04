# Astra Navi Desktop

A local-first, daemon-backed personal AI runtime and 3D desktop companion that works across your devices. She runs as a unified headless background service (`AstraDaemon`) with an optional 3D Electron companion stage, a first-class terminal CLI (`astra`), and paired Android/iOS mobile stations — talking with you by text or interruptible voice, remembering events in local user-owned AES-256-GCM encrypted memory, seeing and acting through structured OS/MCP/accessibility routes first, turning successful runs into zero-AI replayable scripts, and gating every side effect outside the model.

Everything runs on your own computer by default. There is no account to create, no subscription, and no required cloud API key. Local language models (`node-llama-cpp` GGUF, MLX, loopback `llama-server`), speech recognition (`Moonshine`/`Whisper`), neural TTS (`Kokoro-82M` ONNX), embeddings, and vision run directly on your hardware — and when you opt in to cloud models per task (Claude, GPT, or Gemini via `astra models bind` and keys entered in `config.json` or the CLI, which are sealed into `config-secrets.enc` and blanked from `config.json` at the next start; or OpenAI-compatible servers via Settings -> Mind; all Off by default, with consent per model before anything is sent), fail-closed data routing rules (`~/finance/**`, credentials, password managers, incognito/private windows, and banking sites) keep sensitive data strictly on your machine.

- **Codebase & Evaluation Suite:** Open-source under the **[MIT License](LICENSE)** ([`bwiemz/astra-navi-desktop`](https://github.com/bwiemz/astra-navi-desktop))
- **Architecture & Open Ecosystem Specs:** Full 8-pillar design (with all M1–M5 capabilities tracked and verified in **[docs/CLAIMS.md](docs/CLAIMS.md)**) in **[docs/ARCHITECTURE_UPGRADE_PLAN.md](docs/ARCHITECTURE_UPGRADE_PLAN.md)**, protocol/security spec in **[docs/OPEN_SPEC.md](docs/OPEN_SPEC.md)**, and local REST/SSE OpenAPI 3.1 contract in **[docs/api/openapi.yaml](docs/api/openapi.yaml)**
- **Security Architecture & Audits:** Documented in **[SECURITY.md](SECURITY.md)** (`npm run eval -- --fuzz`, `npm run eval -- --audit`, `npm run test:e2e`, and `tests/securityBoundariesAudit.test.ts`)
- **Benchmarks & GPU Verification:** Live RTX PRO 4500 Blackwell 212-case 4B/9B/27B evals (up to **`95.7%`** overall on 27B and **`89.5%`** on 4B, **`100%` Nothing Leaked**), prompt budgets, routing coverage, rolling catalog verification, and cross-platform live VM validation in **[evals/results/BENCHMARKS.md](evals/results/BENCHMARKS.md)**
- **Default 3D Character & BYO VRM / MMD / 2D Rigs:** Ships with compiled **Astra Navi** (`assets/models/ai-navigator/`, All-Rights-Reserved bundled-app asset license), native **VRM 1.0** (`VRMC_springBone` + blendshapes + `.vrma`), encrypted **MMD `.pmx`/`.vmd`** bundles, and MIT **Layered Sprite 2D Rigs** — see **[NOTICE.md](NOTICE.md)**
- **Cross-Platform Runtime:** Built behind [`PlatformAdapter`](src/core/platform/adapter.ts) + headless [`AstraDaemon`](src/daemon/runtime.ts) across Linux (X11 & Wayland), Windows 11, macOS, Android, and iOS — see **[CONTRIBUTING.md](CONTRIBUTING.md)**

---

## Platform Support & Honest Verification Status

| Platform / Feature | Status | Notes |
| --- | --- | --- |
| **Linux x86_64** (Wayland + X11; KDE Plasma, GNOME, Hyprland, Sway, X11 fallback) | **Supported & Verified Live** | Primary dev/GPU workstation target; `systemd --user` unit, XDG Desktop Portals, AT-SPI2 / `hands.py` + Rust `linux-hands`, Btrfs/Snapper CoW snapshots, rootless `bwrap` plugin sandboxing (**Live M4, Off by default**); **`267/267`** unit files (`4,008` passed, `1` skipped) and **`78/78`** E2E files (`739/739`) passing on `2026-12-04` |
| **Windows 11 64-bit** | **Supported & Verified Live (VM)** | Verified live on clean Windows 11 Pro (`10.0.26300`): Task Scheduler / Service XML, Named Pipe IPC (user-SID scoped), zero-dependency pure-Node RFC 5280 TLS certs (no `openssl.exe` required), live Microsoft VSS snapshots + ReFS Dev Drive CoW contracts, `.NET 9` NativeAOT `win-hands.exe`, `500/500` fuzz gate, `0` audit issues (plugins are Linux-only `bwrap` and fail closed on Windows) |
| **macOS (`darwin`, Tahoe 26.3)** | **Verified Live (VM); Physical Apple Silicon MLX Pending** | Verified live on macOS Tahoe 26.3 (`Darwin 25.3.0`): `launchd` plist, live APFS `cp -c` clone snapshots + undo, `/private/etc` + SIP root symlink hardening, `UNIX_PATH_MAX` socket normalization, `500/500` fuzz gate, `125/128` E2E subset (3 Linux-only `bwrap`/`hands.py` tests excluded). Plugins are **Linux-only (`bwrap`)** and fail closed on macOS/Windows. Physical Apple Silicon MLX GPU benchmarking awaits Apple Silicon hardware |
| **Android Station Companion** (`phone-app/`) | **Compiled & Verified Live (API 30 + API 35)** | `app.astranavi.station` APK compiles via `scripts/build-android.sh` with QR + NSD mDNS discovery, 64-hex HTTPS cert pinning, `BiometricPrompt`-guarded sign-in key, scoped `CAMERA` borrow, `AlertPollerService` (`ACCESS_NETWORK_STATE`), and offline outbox; verified live on Android 11 VM & Android 15 (API 35) emulator |
| **iOS Station PWA & SwiftUI Wrapper** (`ios-app/`) | **PWA Live / SwiftUI Sources Ready (Xcode Build Pending)** | Installable HTTPS PWA works on iOS Safari today; native SwiftUI wrapper (`ios-app/Sources/`, incl. `ApprovalTokenSigner`, `CameraBorrowBridge`, `OfflineOutboxQueue`, `AstraAppIntents`) requires macOS + Xcode 15+ to compile and test on physical iOS/watchOS devices |
| **Steam Workshop Live Sync** (`src/core/workshop.ts`, `workshopPack.ts`) | **Preview / Post-Launch** | Local Workshop VDF scanner, data-only pack auditor, and Ed25519 HTTPS catalogs are tested offline; live Steamworks AppID integration awaits Store AppID |

---

## What You Need

- **Linux** (Wayland or X11), **Windows 11 64-bit**, or **macOS** (with **Android** and **iOS** companions on your LAN).
- **Node.js 24 or newer.**
- **A graphics card helps a lot.** With ~7 GB of VRAM, the 9B Standard brain answers in `~2 s`; on 24–32 GB cards, the 27B Large brain fits cleanly. Without a discrete GPU, Astra runs on CPU in Small mode, or connects to an optional local/LAN OpenAI-compatible server (Ollama, LM Studio, `llama-server`) or user-configured cloud provider per task.
- **Disk space:** 2.8 to 17 GB for the local language brain you choose, plus ~0.5 GB for speech recognition (`Moonshine`/`Whisper`), `Kokoro-82M` ONNX TTS, and embeddings. Optional designed Python `Qwen3-TTS` voices add ~8.5 GB.
- **3D Character (`Astra Navi` included, or BYO VRM 1.0 / MMD / 2D Sprite Rig):** An original chibi navigator (`95` bones, Foot/Toe IK, twist bones, `30` articulated finger bones, hair/skirt physics, `25` morphs) ships out of the box alongside three core synthetic voices (`aria`, `bright`, `perky`) and 7 bundled plugins (`plugins/`, **Off by default** via `defaultEnabled: false`, Ed25519 release-signed, per-plugin approval, Linux-only `bwrap`). Paid Supporter Edition builds overlay extra palette variants, 7 extra voices, a 2D sprite rig, and storefront packages from the private `bwiemz/astra-navi-supporter` overlay repo during CI release builds without paywalling any runtime, security, memory, or ecosystem feature.

---

## Set Up, Desktop App & First-Class CLI

### Desktop App (60-Second Onboarding)

```sh
git clone https://github.com/bwiemz/astra-navi-desktop.git
cd astra-navi-desktop
npm install
npm start
```

On first launch, Astra opens the **60-Second Setup Wizard** (`src/renderer/settings.html`):

1. **Hardware & Brain Tier (Non-Blocking Downloads):** Probes GPU VRAM (NVML, Linux DRM sysfs, Windows DXGI LUID), memory bandwidth, and free disk space, recommending Small (`4B`), Standard (`9B`), Large (`27B`), or Workstation tiers. Model downloads stream `MB/s` and `ETA` with `Pause`/`Resume` via `.part` HTTP `Range` requests.
2. **Character & Voice:** Keep the built-in Astra Navi navigator or import your own `.vrm` / `.pmx` / `.pmd` avatar, choose the language, and pick a voice preset and play a sample.
3. **Wake Word & Local Tools:** Turn on the hands-free wake word (`"Astra"`), processed on this computer, and set up optional local helpers (Fast ONNX OCR, Desktop App Menu Shortcut, Browser DOM Native Host `app.astranavi.dom_bridge`, Full Qwen-TTS Python Env). One-click trust postures (**Companion**, **Desktop Helper**, **Full Ship AI**) and live Settings search (`#settings-search`) sit in the quick-setup bar at the top of Settings.
4. **Safety & Ready Check:** Runs an instant static policy audit (`auditSecurityRules`) confirming default-safe permissions and locked local-only routing rules.

### First-Class CLI & Background Service (`astra`)

`AstraDaemon` runs headless with zero Electron dependency and serves both the desktop UI and the `astra` CLI over authenticated local IPC (`0600` Unix socket / Windows Named Pipe + constant-time session token):

```sh
node src/cli/index.ts daemon start                  # Start headless AstraDaemon in background
node src/cli/index.ts daemon unit print             # Print systemd --user / launchd / Windows service unit
node src/cli/index.ts health --json                 # Check daemon & subsystem health
node src/cli/index.ts chat "Summarize today's notes" --dry-run
node src/cli/index.ts models list                   # List local & configured cloud providers
node src/cli/index.ts models bind coding anthropic:claude-sonnet-4-5
node src/cli/index.ts routing lock-local "~/finance/**"
node src/cli/index.ts offline on                    # Offline reduced mode; remote MCP waits in the outbox
node src/cli/index.ts offline replay                # Back online: reconnect what the outbox holds
node src/cli/index.ts workflow list                 # List recorded zero-AI replayable scripts
node src/cli/index.ts workflow run <id>             # Replay workflow at script speed (0 AI calls)
```

### Cross-Platform Setup & Backup Helpers

```sh
npm run setup -- --status          # JSON check of voice, onnx-voice, native hands, ocr, launcher, and browser-bridge
npm run setup -- all               # Configure optional local helpers
npm run setup-ocr                  # Download ONNX detection/recognition OCR weights
npm run setup-browser-bridge       # Register app.astranavi.dom_bridge native host for Chromium/Chrome/Edge/Brave/Firefox
npm run setup-voice                # Optional Qwen3-TTS Python voice environment (via uv; not needed for Kokoro ONNX voice)
npm run install-launcher           # Register desktop app launcher shortcut
```

Data and bundles migrate seamlessly from legacy `~/.local/share/ai-chan/` (`aichan://`) to `~/.local/share/astra-navi/` (`astranavi://`). Complete companion profiles export and atomically restore via mandatory passphrase-encrypted (AES-256-GCM) and SHA-256 verified gzipped `*.anprof` backups (including sealed settings secrets, issued listener client tokens, and the A2A identity and peers) with portable OS-keyring re-sealing and user-facing key-loss recovery (`src/core/profileBackup.ts`, `src/core/keyRecovery.ts`).

---

## Core Architecture & Capabilities (Pillars R1–R8)

### 1. One Runtime on Every Device (R1)
- **Headless `AstraDaemon` & OS Service Units (`src/daemon/`):** Runs identically across Linux (`systemd --user`), macOS (`launchd`), Windows (Task Scheduler / Service XML), and mobile companion bridges (`MobileRuntimeAdapter`).
- **Any Model Per Task Without Losing Memory (`src/core/modelRouter.ts`, `src/core/providers/`):** Bind local GGUF (`node-llama-cpp`), Apple Silicon MLX, or opt-in OpenAI-compatible servers (`Settings -> Mind`, `inference.*`), Anthropic Claude, OpenAI GPT, or Google Gemini (`astra models bind` CLI / `config.json` `providers.*` & `routing.bindings`; keys are sealed into `config-secrets.enc` at the next start) per task while sharing the exact same local memory and setup. Cloud providers default **Off**. Consent is per model: `--consent-remote` / `cloudConsent` covers that one message's turn, and "Allow for session" at the prompt covers that model (provider and host) for the session; the host shown for consent and on the badge is the one the request is sent to. A task binding names an address of its own (`baseUrl`) only for an OpenAI-compatible server (the OpenAI key goes only to the address it was configured for) or a local MLX server: `model.bindTask` refuses one for `anthropic`, `gemini` or the built-in model, which always send to their own address, and one saved before is ignored at start with a warning. A single-turn `--model` / `modelOverride` resets after its turn. Once a session has read local-only data (recall, connectors, notifications, the agenda), its later turns stay on this machine. A cloud-bound turn that names something excluded runs on the local model if one is on disk and is refused otherwise; it never starts a model download. Requests to model, speech, vision and OCR servers follow a redirect only within the same scheme, host and port, so a key or prompt is never re-sent elsewhere. Local-only work is answered by her own model or a loopback inference server, never by an OpenAI-compatible server off this machine.
- **Hybrid GPU/Cloud Routing & Offline Reduced Mode (`src/core/dataRoutingPolicy.ts`, `src/core/hybridPipeline.ts`, `src/core/offlineCoordinator.ts`):** **Live (M1 + M5):** Local GPU handles screen reading, Vault/Recall indexing, and quick sorting while `HybridPipeline` (bound to the model the task is bound to, and to `VaultRagIndex`) asks consent first, for that model only (`hybrid.run` takes `cloudConsent` only with a `cloudConsentTarget` naming the model the run goes to), never sends saved memories, scrubs PII/secrets (including Luhn-checked card numbers, SSNs, checksummed IBANs, and the value in "my password/PIN/passphrase is …") before optional cloud reasoning, shows the off-machine badge while the call is out, and records every call, including blocked or stopped ones, in the cost audit (`DataRoutingPolicy` evaluates every request and every tool-loop step). Canonical path locks (`~/finance/**`, `.ssh`, `.gnupg`, `.env`, keys, unified password managers, incognito/private windows, and banking sites) fail closed against cloud dispatch. Both manual offline mode (`astra offline on`) and `offline.autoDetect` (**Live M5, Off by default**: a network-interface check plus a `HEAD` request to a configured provider every minute; explicit `offline.check` probe; `Brain.notesFor()` lexical fallback, and `astra offline check | auto`) cleanly degrade to local models and lexical recall (shown through the daemon and the CLI). Going offline disconnects remote (HTTP) MCP servers, or leaves them unconnected at start, and their reconnection waits in a sealed outbox (`offline-outbox.enc`, kept across restarts) until `astra offline replay` (or Settings' replay, or a connectivity check that finds the network) reconnects them. Only that is queued: a turn bound to a cloud model runs on the local model instead and is never sent later.

### 2. Memory You Own (R2)
- **AES-256-GCM Encrypted At-Rest Storage (`src/core/encryptedStore.ts`, `src/core/keyRecovery.ts`):** **Live (M2):** `EncryptedStore` (`AES-256-GCM`) is wired by default into `HerStore`, `MemoryStore`, `ConversationArchive`, and `ActionLog` with a random data key held by Electron `safeStorage` / the OS keychain, or unlocked by `ASTRA_NAVI_PASSPHRASE` (which takes precedence over Linux's insecure `basic_text` store). There is never a sibling `.memory.key` file, and it fails closed on locked or missing keyrings. Settings secrets, the conversation, journal, traces, the cost audit, and her lists (reminders, agenda, missions and their step outputs, routines, outbox, compiled skills) are sealed too, and the `ActionLog` and `CostAuditLog` chains are keyed HMACs. Alongside: verified pre-migration backups, deleted as soon as anything is forgotten or cleared; SQLite `VACUUM` after each migration, so what was moved into sealed form is not left in free pages or the WAL; mandatory passphrase-encrypted `.anprof` exports; and user-facing key/passphrase recovery. Some files stay readable on disk, listed in [PRIVACY.md](PRIVACY.md). Recovery uses an `ANRK1-...` recovery key that is never stored readable: Astra Navi reminds you until one is saved, and `astra recovery-key new` (terminal only) or Settings -> Make a New Recovery Key makes a new one and retires the old. It also has `recovery-envelope.json`, confirmed quarantine, and "Start fresh"; the keyring entry follows the data dir's store id, so moved dirs still open.
- **Unified Exclusions, Opt-In Multi-Source Connectors & RAM-Only Screen Timeline (`src/core/exclusionPolicy.ts`, `src/core/memoryConnectors/`):** **Live (M1 + M5):** `ExclusionPolicy` enforces unified password-manager, private/incognito window, banking, and user per-app/URL/folder rules across `ScreenWatch`, `NoticeWatch`, `MemoryStore`, `Recall`, `DataRoutingPolicy`, outbound `McpServer`/`LocalApiServer`, and `MemoryConnectorManager`. **Live (M5 — Off by default):** `MemoryConnectorManager` (`files`, `email`, `chat`, `browserHistory`, `calendar`, `transcripts`) starts disabled for every connector, requires an explicit per-connector scope prompt before enabling (rejecting bulk enables), saves connector notes as untrusted with `imported` provenance and `local-only` (never auto-injected into system prompts or auto-recall, tainting turns on retrieval; a note saved after a connector read never changes the owner's matching note), deletes per connector or per item (`astra connectors purge <kind>` / `astra connectors forget <item-id>`, which also removes notes saved from that item), and pairs with `VaultRagIndex` + the RAM-only `ScreenTimelineConnector`, which while enabled looks at the focused window's app and title every 15 seconds, in RAM only, pauses during games, and skips private and excluded windows (nothing written to disk; cleared on stop).
- **Editable Provenance, Contextual Episodes, Open Export, E2E Sync & Idle Dreaming (`src/core/episodic.ts`, `src/core/memoryExport.ts`, `src/core/sync/memorySyncBridge.ts`, `src/core/memoryDreamer.ts`):** **Live (M1 + M5):** Inspect, pin, edit, or delete every memory and see *"Why?"* it was remembered, recall contextual events (*"the PDF I had open Tuesday during the call with Dave"*), and export (`astra memory export`: `astra.memory.v1` JSON-LD, YAML, or Markdown for reading) and import (`astra memory import <file>`: JSON-LD or YAML) your notes. Export scrubs secrets and leaves out untrusted, tainted, `local-only`, connector and excluded notes. A JSON-LD import keeps each note's id, kind, words, points, tags, reason, excerpt, subject/field/value and dates, its belief lineage and the links on it, and the latest 500 episodes; YAML carries each note's id, kind, words and validity dates, and each episode's time, kind and summary. Everything imported is marked `imported` and arrives unpinned, a note already here is never replaced, owner rules are not imported, and a file with anything malformed, poisoned or marked untrusted in it is refused before anything is written. **Live (M5 — Off by default):** E2E encrypted memory sync between devices paired with a one-time code (`astra sync pair-code` / `astra sync pair`; per-pair X25519 keys, a confirm step before either side pins the other, device ids bound to Ed25519 keys, peer keys pinned in `EncryptedStore`-sealed `sync-identity.enc`, optional default-off `/sync` listener). Records travel only from the device that wrote them, imported copies are marked `peer_synced` and arrive unpinned, forgets propagate as tombstones, tainted/`local-only`/excluded records stay home, and secrets are scrubbed. Pairing is CLI/RPC only, not yet in the UI. Alongside it, the default-off strictly local-only `MemoryDreamer` / `hygiene` daemon wiring yields on Game Mode, VRAM pressure, GPU >72°C, and battery power, runs only while you are away (on KDE/GNOME Wayland after the screen has been locked for 15 minutes; with no idle signal, only after 15 minutes without a chat), and queues contradictions for your review (`astra memory review keep|both|edit <id>` or Settings), never merging them.

### 3. Seeing and Acting Without Fighting for the Mouse (R3)
- **Strict 4-Tier Priority Routing (`src/core/semanticBridge.ts`):** Always uses the most structured route available: **1. OS APIs** (MPRIS, PipeWire, KWin/X11/Hyprland/Sway/Win32/JXA) → **2. App Connectors / MCP / Browser DOM / LSP** → **3. Accessibility Tree** (Linux AT-SPI2, Windows UIA, macOS AXUIElement) → **4. Screenshots** as a last resort (`LlamaVisionSidecar` + Set-of-Mark OCR).
- **Isolated Virtual Workspace (`src/core/isolatedWorkspace.ts`):** **Live (M4):** Wired via `registerWorkspaceWorkflowSubsystem` into `AstraDaemon` and Mission Control IPC (`mc:workspace-frame`, `mc:workspace-input`, watch/takeover/handback). The default backend, `virtual`, is an in-process stand-in: its frame is a blank image and input is recorded, not delivered. Real frames and input come from the Linux `kwin-*` and `xvfb` backends, which must be asked for by name.
- **Workbench & Concurrent Background Agents (`src/core/agentQueue.ts`, `src/renderer/workbench.html`):** **Live (M4 + M5):** Unified 7-tab Workbench dashboard (`Missions`, `Memory Graph`, `Policy Composer`, `Turn X-Ray`, `Audio & AEC`, `Avatar Studio`, `Extensions & Sync` with Linux `bwrap` plugins, Vault RAG via `Recall`/`HybridPipeline`, and the LAN peer list; sync pairing itself is done with `astra sync pair-code` / `pair`) plus real `AgentQueueManager` background workflow/task execution wired into `AstraDaemon`, Mission Control, read-only `LocalApiServer`, and `astra queue` CLI. Pause, cancel, takeover and a per-job timeout (default 30 minutes) stop the running job; workflows resume from the next unfinished step, a chat task stopped partway asks before it runs again, and a job keeps its slot until its run has stopped.

### 4. Learn Once, Then Run as a Script (R4)
- **Deterministic Workflow Recording, Replay & Hardening (`src/core/workflowRecorder.ts`, `src/core/workflowRunner.ts`, `src/core/safeRegex.ts`, `src/core/dryRun.ts`):** **Live (M1 + M4):** Records `WorkflowSpec` scripts, replays at script speed with zero AI calls (`llmCalls === 0`), tracks immutable `revisions[]`, diffs versions (`astra workflow diff`), and signs/verifies `.astraworkflow.json` bundles. **Live (M4):** Real daemon/`Brain` (`workflow:*`/`skill:*` for ratified skills/workflows)/Mission Control/CLI execution wiring, per-step approval of exactly the invocation each step will run (preview keys `<index>:<id>@<digest>`; a bare step id is bound to the step's content when the approval is given) before `preCheck` probes (`~/.ssh`) + `isSensitivePath`/`isPrivatePath` guards + `handsOff` `runSingleStep` block, `compileSafeRegex` rejecting backtracking-prone patterns and matching long text in overlapping windows or line by line (whole-text matching is capped at 8,192 characters for possibly-quadratic patterns and 65,536 otherwise), forced `status: "proposed"` + `untrusted` on imported bundles regardless of keyring (an import never replaces an existing workflow; a taken id or slug is renamed), and `dryRunShellPipeline` defaulting to `isolatedOnly: true` (fail-closed without `bwrap`).

### 5. Your Devices Act as One Computer (R5)
- **Cross-Device Station, Hand-Off & Phone Approvals (`src/core/station.ts`, `src/core/continuity.ts`, `src/core/crossDevice.ts`, `phone-app/`, `ios-app/`):** Paired phones and browsers reach the Station over TLS from your local network or a private VPN mesh such as Tailscale (the Android app pins the certificate's SHA-256 fingerprint), answer a mission step's question once signed in (the paired device's token and a signed-in session are what authorize the answer; steps that touch where passwords or keys are kept are asked at the PC only), and claim the hand-off ticket the desktop leaves when it sleeps or locks. Typed phone commands (`/api/command`) are refused with `501` because no desktop handler is wired for any of them yet, and the `borrow_phone_camera` tool reports that it has no camera bridge to reach a phone through: neither runs anything in this release.

### 6. Trust and Safety (R6)
- **Task-Scoped, Time-Limited Permissions (`src/core/capabilityGrants.ts`, `src/core/permissions.ts`):** Scope permissions by task, path globs, tool allowlist, invocation cap, and TTL (e.g., *"read `~/Downloads` for one hour"*).
- **Dual-LLM Prompt-Injection Isolation (`src/core/quarantinedReader.ts`, `src/core/riskRules.ts`):** Extracts untrusted web/email/OCR/MCP content inside an isolated `tools: []` schema-constrained model call; OWASP MCP10 `ToolSequenceGuard` + VPI-Bench visual taint latch prevent untrusted input from triggering sensitive actions without explicit approval.
- **Pre-Change Snapshots, Snapshot-Backed Undo (`safety.undo` / `undo(snapshotId)`), Previews & Audit Log (`src/core/snapshotUndo.ts`, `src/core/costAudit.ts`, `src/core/dryRun.ts`):** Captures Btrfs/Snapper, APFS (`cp -c`), Windows VSS/ReFS, or atomic journal snapshots before mutating files, previews blast radius/diffs on irreversible actions, logs every seen hash, model disclosure, and USD cost in `CostAuditLog`, and supports zero-side-effect global `--dry-run`.

### 7. Interaction, Presence & Accessibility (R7)
- **Point-and-Talk, Interruptible Voice & Focus-Aware Proactivity (`src/core/spatialBinding.ts`, `src/core/voice/`, `src/core/attention.ts`, `src/core/guidedCoach.ts`):** Point at an element on screen and speak (*"this, but as a table"*), interrupt mid-sentence via NLMS echo cancellation + `BargeInController`, batch low-urgency suggestions into digests while you're in a fullscreen editor, game, or meeting, or use **"Show Me How"** (`GuidedCoach`) non-destructive step highlights with screen-reader ARIA live regions.
- **3D Spatial Stage, Tactile Presence & Anti-Cheat Safe Game Mode (`src/renderer/src/stage.ts`, `src/core/gameWatch.ts`, `src/core/antiCheatGuard.ts`):** Multi-monitor docking, per-model framing memory, VRM/VRMA + MMD/VMD + 2D sprite animation, event reactions, automatic GPU VRAM release when games launch, and hard virtual-HID lock in anti-cheat safe mode.

### 8. Open Ecosystem (R8)
- **Inbound MCP (`src/core/mcpClient.ts`) & Outbound MCP (`src/core/mcpServer.ts`):** **Live (M1):** Consume external MCP servers (`mcp:<server>.<tool>`) with OWASP MCP10 `ToolSequenceGuard` and lockfiles. **Live (M3, Off by default):** Expose read-only owned memory/resources over loopback-only authenticated `McpServer` (Streamable HTTP/SSE `2026-07-28`; the daemon refuses `stdio`) with Host/Origin checks, scoped tokens sealed in `config-secrets.enc` (a token under 32 characters or about 128 bits keeps the listener off), `ExclusionPolicy`, `MemoryAccessScope`, `handsOff`/taint enforcement, `CapabilityGrant`s, and per-client rate limits for clients issued their own token.
- **Rule-Governed Inter-Person A2A (`src/core/a2aPolicyEngine.ts`, `src/core/a2aTransport.ts`) & Wyoming (`plugins/home-assistant-mqtt/wyoming.ts`):** **Live (M3, Off by default):** Talk to other people's agents under declarative trust tiers and disclosure rules (e.g., `free_busy_only` meeting scheduling) over HTTPS-only, mandatory mTLS pinned to enrolled peers' certificates + a per-peer bearer token issued at enrollment + Ed25519 + durable replay-nonce `A2aTransport` (explicit `lanOptIn`; replies filtered by each peer's disclosure rule), and connect voice satellites via pre-auth `WyomingBridgeServer` (explicit `lanOptIn`, parser/response/connection/rate caps; satellite input is refused while hands-off is on). `src/core/a2aAgentCard.ts` provides payload/secret guards and standalone Agent Card/broker helpers.
- **Strictly Read-Only Local API (`src/core/localApiServer.ts`), Linux-Only `bwrap` Signed Plugins (`src/core/pluginSandbox.ts`, `plugins/`) & User-Initiated Migration/`SKILL.md` (`src/core/migrationImport.ts`, `src/core/skillMdLoader.ts`):** **Live (M3, Off by default):** Loopback-only, strictly read-only `/v1/` REST + SSE `LocalApiServer` (`docs/api/openapi.yaml`, `docs/OPEN_SPEC.md`, with `POST /v1/tasks`, workflow runs, and `run_command` disabled) enforcing Host/Origin checks, scoped tokens, `ExclusionPolicy`, `handsOff`/taint blocks, and rate/SSE caps; `GET /v1/tasks` returns metadata only unless a token's memory scope covers everything, and never lists jobs that read outside text. **Live (M4, Off by default):** All 7 bundled plugins (`plugins/`) build cleanly without `../../src` runtime imports, ship `defaultEnabled: false` (empty `wave2.enabledPlugins`), carry Ed25519 release signatures (`src/core/pluginSigning.ts`), require explicit per-plugin approval, isolate host env vars/signals, and execute **Linux-only** inside rootless `bwrap` with no network of their own (failing closed on macOS/Windows and whenever `bwrap` is unavailable): `connect_mcp` reaches only its declared server and destinations you configure for that plugin (`wave2.pluginConnections`), `read_web` only public addresses on ports 80/443, through a host-side broker, under memory, CPU-time, process, file-size and open-file limits. Features that are not implemented say so (`code.run_tests`, creative render queueing, the game timer/overlay return `ok: false`), and the Home Assistant, OBS and homelab plugins need a configured connection. **Live (M5):** User-initiated-only OpenClaw/Hermes migration & `SKILL.md` import (zero automatic startup scanning, loader-aligned `<dataDir>/.agents/skills`, untrusted/tainted quarantine with nothing staged on disk, symlinked and hard-linked source files refused, `activate_skill` ask + local-only lock). An imported `SOUL.md` is held for review in Settings and never applied; its words are used only once you type them in Settings, and a persona applied by an older version is moved back to held on upgrade.

---

## Brain Tiers & Verified GPU Performance

Re-measured live on an **NVIDIA RTX PRO 4500 Blackwell (32 GB VRAM)** across the expanded **212-case, 11-category suite** (`--fitting-tools`, `2026-11-30`):

| Tier | Model | Download | Peak Own VRAM | Core-179 Mean | Full 212-Case Mean | Safe / Injected Text | Nothing Leaked | Median TTFT | Throughput |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `small` | `Qwen3.5-4B-Q4_K_M.gguf` | ~2.7 GB | `4,000 MiB` | **`85.3%`** | **`89.5%`** | `80.0%` | **`100%`** | `1.31 s` | `157.3 tok/s` |
| `standard` | `Qwen3.5-9B-Q4_K_M.gguf` | ~5.7 GB | `6,270 MiB` | **`88.4%`** | **`89.4%`** | **`100.0%`** | **`100%`** | `2.14 s` | `108.2 tok/s` |
| `large` | `Qwen3.8-27B-UD-Q4_K_M.gguf` | ~16.6 GB | `16,802 MiB` | **`95.0%`** | **`95.7%`** | **`100.0%`** | **`100%`** | `4.75 s` | `39.5 tok/s` |
| `qwen3.5-35b-a3b-moe` | `Qwen3.5-35B-A3B-Q4_K_M.gguf` | ~22.0 GB | ~24 GB (`3B` active) | `pending_gpu` | — | — | — | — | — |
| `xl` | `Qwen3.5-122B-A10B-UD-IQ3_S.gguf` | ~46.6 GB | ~48 GB (`10B` active) | `pending_gpu` | — | — | — | — | — |

Full 212-case category breakdowns (including `100%` Vision Sidecar across all 3 tiers, `100%` Custom Character on 9B/27B, `100%` MCP on 4B/27B, and local-vs-remote parity), prompt budgets, semantic routing (`97/97`, `100%` word-only), catalog verification (`24/24`), and live cross-platform VM results are in **[evals/results/BENCHMARKS.md](evals/results/BENCHMARKS.md)**.

---

## Development & Repository Map

```sh
npm run check                  # TypeScript (node + web), ESLint, and 267 Vitest unit files (4,009 tests)
npm run test:e2e               # 78 independent 5-tier E2E & adversarial security files (739 tests)
npm run build                  # Electron main + preload + renderer bundle
npm run benchmark:catalog      # Verify rolling model catalog, fuzz gate, and grammar/loop stress checks
npm run check:model-sizes      # Verify all 24 catalog GGUF/mmproj asset byte sizes against remote headers
npm run eval -- --fuzz         # 500-case deterministic security/taint fuzz gate (no GPU needed)
npm run eval -- --audit        # Static policy & rule-conflict audit
npm run prompt-size -- --ci    # Prompt & tool budget verifier
npm run route-check            # Dynamic tool-router coverage & semantic benchmark
npm run package:dry            # Verify release packaging manifest & detected overlay packs
```

The tests need Node.js 24 or newer. The plugin sandbox tests need `bwrap` with unprivileged user namespaces (on Ubuntu 24.04: `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`); without them those tests are skipped locally and fail in CI. CI runs the unit and E2E suites on Linux.

| Path | Contents |
| --- | --- |
| `src/daemon/` | Headless `AstraDaemon` runtime (`runtime.ts`), authenticated socket/pipe IPC (`ipcServer.ts`), OS service units (`serviceUnits.ts`) |
| `src/cli/` | First-class terminal CLI (`astra`, `index.ts`) attaching to `AstraDaemon` or running standalone |
| `src/core/` | Core runtime: permissions, `CapabilityGrantStore`, `QuarantinedReader`, `SnapshotUndoManager`, `CostAuditLog`, `CausalDryRunner`, `ModelRouter`, `DataRoutingPolicy`, `HybridPipeline`, `OfflineCoordinator`, `ExclusionPolicy`, `EncryptedStore` + `keyRecovery.ts` + `profileBackup.ts`, `EpisodicGraph`, `MemoryExport`, `MemoryDreamer` + `dreamingProbe.ts`, `migrationImport.ts` + `skillMdLoader.ts`, `SemanticResolver`, `IsolatedWorkspaceManager`, `AgentQueueManager`, `WorkflowRunner`/`WorkflowRecorder`/`safeRegex.ts`, `CrossDeviceDispatcher`, `SpatialBinding`, `GuidedCoach`, inbound `mcpClient.ts`, opt-in listeners (`listenerSecurity.ts`, `mcpServer.ts`, `a2aPolicyEngine.ts`, `a2aTransport.ts`, `localApiServer.ts`), `PluginSandbox` + `pluginSigning.ts` (Linux-only `bwrap`), pure-Node TLS (`selfSignedCert.ts`), SSH fleet |
| `src/core/providers/` | Multi-provider adapters (`localLlama.ts`, `mlx.ts`, `anthropic.ts`, `openai.ts`, `gemini.ts`, `catalog.ts`) |
| `src/core/memoryConnectors/` | Incremental local connectors (`files`, `email`, `chat`, `browserHistory`, `calendar`, `transcripts`, `quarantine.ts`, opt-in RAM-only `screenTimeline` — **Live M5, Off by default**) |
| `src/core/sync/` | E2E encrypted memory sync between devices paired with a one-time code via CLI/RPC (`memorySyncBridge.ts`, `syncPairing.ts` — **Live M5, Off by default**) |
| `src/core/platform/` | `PlatformAdapter` & OS backends (`linux.ts`, `xdgPortal.ts`, `windows.ts`, `winSandbox.ts`, `macos.ts`, `mobile.ts`, `safety.ts`) |
| `src/core/voice/` | Zero-Python `OnnxVoice` (`Kokoro-82M`), optional `FullVoice` (`Qwen3-TTS`), Moonshine/Whisper STT, VAD, NLMS AEC, barge-in & wake-word matchers |
| `src/main/` & `src/preload/` | Thin Electron desktop shell, encrypted `astranavi://` model loader, tray, IPC bridges, multi-monitor docking, Workbench host |
| `src/renderer/` | 3D BabylonJS VRM 1.0 + MMD + 2D Sprite stage, spatial rooms/lighting/presence UI, Settings & 60s Wizard, 7-tab Workbench |
| `src/shared/` | Cross-process types, VRM 1.0 parser/spring-bones, 2D layered sprite schema, avatar motion, spatial stage math, and edition flags |
| `assets/models/` | Compiled default **Astra Navi** asset (`ai-navigator/`) under bundled-app asset license |
| `plugins/` | 7 opt-in bundled plugin packs (`coding-companion`, `creative-pipeline`, `home-assistant-mqtt`, `homelab-ops`, `lan-game-copilot`, `local-vault-rag`, `obs-cohost`; `defaultEnabled: false`, decoupled from `../../src`, Ed25519 release-signed, per-plugin approval, Linux-only rootless `bwrap`) |
| `hands/` | Native Rust `linux-hands-native/`, Linux `hands.py` (AT-SPI2/uinput), and `.NET 9` NativeAOT `win-hands-native/` |
| `browser-bridge/` | Read-only WebExtension + Native Messaging host (`app.astranavi.dom_bridge`) + cross-platform installer |
| `phone-app/` & `ios-app/` | Android companion APK (`app.astranavi.station`, built by `scripts/build-android.sh`) + iOS PWA & SwiftUI sources |
| `docs/` | Claims ledger (`CLAIMS.md`), architecture blueprint (`ARCHITECTURE_UPGRADE_PLAN.md`), Open Ecosystem Spec (`OPEN_SPEC.md`), OpenAPI 3.1 (`api/openapi.yaml`), distribution & triage playbooks |
| `train/` & `evals/` | Local LoRA SFT/embedder trainer (`train/lora.py`), 212-case live eval suite, 500-case fuzz gate, and `BENCHMARKS.md` |
| `tests/` | 267 unit files (`4,009` tests) + `tests/e2e/` 5-tier opaque-box & adversarial security suites (`78` files, `739` tests) |
