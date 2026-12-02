# Astra Navi (`astra-navi-desktop`) — Architectural Upgrade Plan (Pillars R1–R8)

**Status:** Authoritative End-Goal Blueprint & Phased Implementation Plan (Milestones M1–M7)  
**Base Platform:** `astra-navi-desktop` v1.0.0-rc.1 (`experimental` + Tier-10/Wave-1–3 baseline)  
**Primary Runtime Target:** Node 24+ TypeScript (`erasableSyntaxOnly`), Electron 45+ thin desktop shell, Linux (X11 & Wayland), Windows, macOS, Android (`phone-app/`), iOS (`ios-app/`)

---

## 1. Executive Summary & Design Principles

Astra Navi evolves from an Electron-coupled single-node assistant into a **layered, daemon-first, cross-platform personal agent runtime (`AstraDaemon`)** covering all eight target capability pillars (R1–R8) while preserving every local-first privacy and security invariant in `.agents/rules/astra-navi-invariants.md`, `SECURITY.md`, and `PRIVACY.md`.

### Core Architectural Principles
1. **Local-First Sovereignty & Fail-Closed Data Routing:** On-device models (`node-llama-cpp` GGUF, Apple Silicon MLX, loopback `llama-server`) remain the default. Any path, app, or provenance class marked `local-only` (including `~/finance/**`, `.ssh`, `.gnupg`, `.env`, keys, and password managers) is **hard-locked against non-local dispatch** both before prompt assembly and inside every `ProviderAdapter`.
2. **Daemon-First, UI-Optional Execution:** Headless `AstraDaemon` (`src/daemon/runtime.ts`) owns state, stores, routing, memory, MCP, workflows, and watchers with **zero `"electron"` imports**. Electron (`src/main/index.ts`), the first-class `astra` CLI (`src/cli/index.ts`), and local API consumers attach via authenticated local IPC (`0600` Unix socket / Windows named pipe + constant-time session token).
3. **Invariant Preservation:** All existing guarantees remain non-negotiable:
   - `persona.ts`: single-pass slot substitution and default system prompt byte-identity.
   - `models.ts`: `ROLLING_MODEL_CATALOG` remains strictly Apache-2.0 / MIT GGUF-only; cloud API models live separately in `src/core/providers/catalog.ts`.
   - `openaiBackend.ts`: Qwen3.5 `/no_think` + `chat_template_kwargs: { enable_thinking: false }` with 400/422 retry fallback.
   - `mcpClient.ts` / `mcpTools.ts`: `mcp:<serverId>.<toolName>` dot-separation, `12_288`-byte linear `$ref` schema cap, OWASP MCP10 `ToolSequenceGuard` dual-gate, and VPI-Bench visual taint latch.
   - `supportBundle.ts` / `secrets.ts`: whole-token, longest-first credential redaction with zero unredacted API keys or identifiers.
   - `winSandbox.ts`: UTF-8 Base64 path encoding for PowerShell invocations.

---

## 2. Layered System Architecture

```
+------------------------------------------------------------------------------+
| Presentation & Clients                                                       |
|  - Electron Desktop Shell (src/main/index.ts, tray, 3D MMD stage, Workbench) |
|  - First-Class Terminal CLI (src/cli/index.ts -> `astra`)                    |
|  - Mobile Companions (phone-app/ Android, ios-app/ iOS, MobileRuntimeAdapter)|
|  - Third-Party Local API / Outbound MCP / A2A Peers                          |
+--------------------------------------+---------------------------------------+
                                       | Authenticated NDJSON IPC (0600 socket / pipe)
                                       v
+------------------------------------------------------------------------------+
| Unified Headless Runtime: AstraDaemon (src/daemon/runtime.ts)                |
|  - Subsystem Lifecycle Registry: registerSubsystem(name, hooks)              |
|  - OS Service Units: systemd --user, launchd, Windows Task Scheduler         |
+------+-------------------+--------------------+-------------------+----------+
       |                   |                    |                   |
       v                   v                    v                   v
+--------------+  +------------------+  +---------------+  +-------------------+
| R1 Routing & |  | R2 Owned Memory  |  | R3/R4 Seeing, |  | R6 Trust & Safety |
| Providers    |  | & Encrypted Sync |  | Acting,       |  | & R8 Ecosystem    |
|              |  |                  |  | Workflows     |  |                   |
| - ModelRouter|  | - EncryptedStore |  | - Semantic    |  | - CapabilityGrant |
| - DataRouting|  | - Connectors     |  |   Resolver    |  | - Quarantined     |
|   Policy     |  | - ExclusionPolicy|  | - Isolated    |  |   Reader          |
| - Hybrid     |  | - EpisodicGraph  |  |   Workspace   |  | - SnapshotUndo    |
|   Pipeline   |  | - MemorySync     |  | - AgentQueue  |  | - ActionPreview   |
| - Offline    |  |   Bridge (E2E)   |  | - Workflow    |  | - CostAudit/DryRun|
|   Coordinator|  | - MemoryExport   |  |   Recorder/   |  | - McpServer / A2A |
|              |  |   (astra.memory) |  |   Runner      |  | - PluginSandbox   |
+------+-------+  +------------------+  +-------+-------+  +-------------------+
       |                                        |
       +--------------------+-------------------+
                            v
+------------------------------------------------------------------------------+
| Cross-Platform OS Abstraction (src/core/platform/)                           |
|  - LinuxPlatformAdapter (X11 EWMH/xprop, Wayland XDG Portals, Hyprland/Sway, |
|    AT-SPI2, /dev/uinput via hands.py, PipeWire audio, Btrfs snapshots)       |
|  - WindowsPlatformAdapter (Win32/UIA/WGC/WASAPI/DXGI/ReFS/VSS)               |
|  - MacOsPlatformAdapter (JXA/AXUIElement/ScreenCaptureKit/CoreAudio/APFS)    |
|  - BridgeMobileRuntimeAdapter (Android & iOS parity contract)                |
+------------------------------------------------------------------------------+
```

---

## 3. Pillar-by-Pillar Target Architecture (R1–R8)

### R1. One Runtime on Every Device (`M1`)
| Requirement | Concrete Modules & Interfaces | Verification |
|---|---|---|
| Unified background service across OSes | `AstraDaemon` (`src/daemon/runtime.ts`), `DaemonIpcServer`/`Client` (`src/daemon/ipcServer.ts`), `serviceUnits.ts` (`systemd --user`, `launchd`, Windows Task Scheduler), `src/main/index.ts` thin attach | `tests/daemonLifecycle.test.ts`, live `node src/cli/index.ts daemon unit print` |
| Linux X11 & Wayland parity | `src/core/platform/xdgPortal.ts` (`ScreenCast`, `GlobalShortcuts`, `RemoteDesktop`), `src/core/desktop.ts` (`detectLinuxWindowBackend`, X11 `xprop`/EWMH, Hyprland `hyprctl`, Sway `swaymsg`, Wayland AT-SPI2), `src/core/platform/linux.ts`, `src/core/hands.ts` (`selectLinuxHandsBackend` preferring `hands.py` over stubbed `linux-hands-native`) | `tests/linuxParity.test.ts`, `tests/xdgPortal.test.ts`, live `Hands.abilities()` & `XdgDesktopPortalAdapter.probe()` |
| Mobile parity contract | `MobileRuntimeAdapter` (`src/core/platform/adapter.ts`) & `BridgeMobileRuntimeAdapter` (`src/core/platform/mobile.ts`) | `tests/mobileRuntimeAdapter.test.ts` |
| Per-task model switching (shared memory) | `src/core/providers/*` (`ProviderAdapter`, `LocalLlamaAdapter`, `MlxAdapter`, `OpenAiAdapter`, `AnthropicAdapter`, `GeminiAdapter`, `CLOUD_MODEL_CATALOG`), `src/core/modelRouter.ts` (`ModelBinding`), `src/core/engine.ts` (`setActiveTask`, `bindTaskModel`), `src/core/cascade.ts` | `tests/modelRouterAndProviders.test.ts` |
| Local-vs-cloud data routing & hybrid GPU pipeline | `src/core/dataRoutingPolicy.ts` (`~/finance/**` canonical symlink-safe `local-only` lock enforced pre-prompt and pre-dispatch), `src/core/hybridPipeline.ts` (local GPU screen/Vault/Recall sort + PII/secret scrub -> cloud brief) | `tests/dataRoutingPolicy.test.ts`, `tests/hybridPipeline.test.ts` |
| Offline reduced mode | `src/core/offlineCoordinator.ts` (local fallback, `allowLexicalFallback` RAG, web/remote-MCP short-circuit, `0o600` deferred outbox + reconnect replay) | `tests/offlineCoordinator.test.ts` |

### R2. Memory You Own (`M2`)
- **At-Rest Encryption (`src/core/encryptedStore.ts`):** AES-256-GCM envelope encrypting `HerStore` payloads, `MemoryStore`, `ConversationArchive`, and profile backups using OS keyring (`safeStorage` / `resolveLocalSecretBackend`) or user-derived Argon2id/scrypt passphrase keys.
- **Multi-Source Connectors (`src/core/memoryConnectors/`):** Incremental indexers for local files (`VaultRagIndex`), email (`IMAP`/Maildir), chat logs, browser history, calendars (`Agenda`), meeting transcripts, and an opt-in screen timeline (`screenTimeline.ts` disabled by default).
- **Unified Exclusions (`src/core/exclusionPolicy.ts`):** Declarative per-app, per-URL/domain, and per-folder glob exclusions evaluated **before** ingestion AND **during** retrieval across `NoticeWatch`, `Watch`, connectors, `VaultRagIndex`, and `Recall`.
- **Inspect/Edit Provenance & Contextual Episodes (`src/core/episodic.ts`, `src/core/memory.ts`):** Rich `EpisodicGraph` linking active files/windows, calendar events, participants, and transcripts (`"the PDF I had open Tuesday during the call with Dave"`), with user inspect/edit/delete operations preserving immutable `provenanceClass` and lineage.
- **E2E Encrypted Sync (`src/core/sync/memorySyncBridge.ts`, `src/core/peerSync.ts`):** User-held X25519 + HKDF keys encrypting CRDT deltas across user devices (`HerStore`/`MemoryStore` <-> `PeerStateSyncEngine`).
- **Open-Format Export/Import (`src/core/memoryExport.ts`):** Lossless round-trip export/import using `astra.memory.v1` JSON-LD + Markdown/YAML bundles.

### R3. Seeing and Acting (`M4`)
- **Strict 4-Tier UI Routing (`src/core/semanticBridge.ts`):** `SemanticResolver.resolveTarget()` enforces priority order:
  1. `os_api` (MPRIS, PipeWire/wpctl, loginctl, KWin/X11/Hyprland/Sway/Win32/JXA window APIs)
  2. `connector_mcp` (MCP servers, Browser DOM bridge, LSP/IDE connectors)
  3. `accessibility` (Linux AT-SPI2 via `hands.py`, Windows UIA, macOS AXUIElement)
  4. `screenshot` (last resort via `Sight` + `LlamaVisionSidecar` / `HybridVisualGrounder`)
- **Isolated Virtual Workspace (`src/core/isolatedWorkspace.ts`):** Launches agent GUI actions inside an isolated virtual display/sandbox (`kwin_wayland --virtual` / `Xwayland` / `Xvfb` / `bwrap` on Linux; secondary desktop on Windows via `winSandbox.ts`; offscreen `NSWindow` / Spaces / headless virtual user session + `sandbox-exec` Seatbelt profile fallback on macOS `darwin`), supporting live watch stream, user takeover, and handback without competing for the user's cursor.
- **Concurrent Background Agents (`src/core/agentQueue.ts`, `src/core/missions.ts`, `src/renderer/src/mission-control/`):** Priority task queue, concurrency limits, pause/resume/cancel lifecycle, and Workbench dashboard monitoring.

### R4. Learn Once, Then Run as a Script (`M4`)
- **Workflow Recording (`src/core/workflowRecorder.ts`):** Captures successful agent runs or user demonstrations into structured `WorkflowSpec` (`CompiledSkill` v2) records with exact control/DOM/API selectors, parameterized inputs, and pre-step expected-state `preChecks`.
- **Zero-AI Deterministic Replay & Bounded Repair (`src/core/workflowRunner.ts`):** Executes steps at script speed with **`llmCalls === 0`** whenever all `preChecks` and post-step assertions hold; invokes a bounded repair model call **only** on assertion failure to patch the broken selector/step.
- **Versioning, Diffing & Sharing (`src/core/textDiff.ts`, `src/core/skillCompiler.ts`):** Immutable `revisions[]`, structural + line diffing (`diffWorkflows()`), and Ed25519-signed `.astraworkflow.json` export/import.

### R5. Your Devices Act as One Computer (`M5`)
- **Cross-Device Command Dispatch (`src/core/crossDevice.ts`, `src/core/station.ts`):** Typed `/api/command` RPC over pinned LAN/Tailscale Station allowing phone/tablet to trigger desktop actions (e.g., export and send a render) gated by `PolicyContext`.
- **Phone Camera Borrow (`src/core/phoneTools.ts`, `phone-app/`, `ios-app/`):** `/api/camera/*` + `borrow_phone_camera` tool requesting a scoped, user-confirmed document scan or 2FA QR frame from the companion device.
- **Sleep / Walk-Away Handoff (`src/core/continuity.ts`, `src/core/federation.ts`):** Hooks OS `powerMonitor` suspend/lock/idle signals to checkpoint active session/queue state and transfer execution to an always-on home server node.
- **Cross-Device Action Approval (`src/core/missionApproval.ts`):** Cryptographic `CrossDeviceApprovalToken` bound to `actionDigest`, `deviceId`, TTL, and attestation type (`biometric` / `watch_tap` / `pin`).

### R6. Trust and Safety (`M3`)
- **Task-Scoped, Time-Limited Permissions (`src/core/capabilityGrants.ts`, `src/core/permissions.ts`):** `CapabilityGrant` enforces TTL expiry, path globs, tool/MCP allowlists, and max invocation counts.
- **Dual-LLM Prompt-Injection Defense (`src/core/quarantinedReader.ts`):** `QuarantinedReader.extract()` runs untrusted web, email, OCR, and external MCP text in an isolated model call with `tools: []` and strict JSON schema validation, returning untrusted-provenance data that cannot directly invoke sensitive tools.
- **Pre-Change Snapshots & One-Click Undo (`src/core/snapshotUndo.ts`):** Takes Btrfs/Snapper (Linux), APFS (macOS), VSS (Windows), or atomic file-backup-journal snapshots prior to mutating operations and exposes one-click `undo(snapshotId)`.
- **Irreversible Action Previews (`src/core/permissions.ts`, `src/core/riskRules.ts`):** `ActionPreview` displays recipients, target paths, blast radius, and reversibility before sending, paying, deleting, or posting.
- **Full Audit Log & Dry-Run Mode (`src/core/costAudit.ts`, `src/core/actionLog.ts`, `src/core/dryRun.ts`):** Records seen content hashes, target provider/model, disclosed data classes, and USD cost; global `dryRunMode` intercepts side effects via `CausalDryRunner`.

### R7. How You Interact With It (`M1` CLI + `M5` Voice/UX)
- **Point-and-Talk Spatial Binding (`src/core/spatialBinding.ts`):** Captures cursor coordinates + active window + AT-SPI/UIA element-at-point while speaking (`"this, but as a table"`).
- **Interruptible Voice & First-Class CLI (`src/cli/index.ts`, `src/core/voice/`, `src/main/voiceControl.ts`):** Barge-in mid-sentence (`BargeInController` + `NlmsEchoCanceller` tracking `heardText`) alongside full `astra` terminal/CLI mode (`M1`).
- **Focus-Aware Proactivity (`src/core/attention.ts`, `src/core/initiative.ts`):** Detects fullscreen editors, games, and active meetings, batching low-urgency suggestions into a quiet digest under interruption budgets.
- **"Show Me How" & Accessibility (`src/core/guidedCoach.ts`, `src/renderer/`):** Non-destructive step-highlight overlays teaching the user step-by-step, paired with screen-reader-first ARIA live regions and complete voice control.

### R8. Ecosystem (`M6`)
- **Two-Way MCP (`src/core/mcpClient.ts`, `src/core/mcpServer.ts`):** Hardened inbound `McpHub` consuming external MCP servers + outbound authenticated `McpServer` (`stdio` & HTTP+SSE) exposing authorized memory and machine tools gated by bearer tokens, `CapabilityGrant`s, and `PolicyContext`.
- **Rule-Governed Inter-Person A2A (`src/core/a2aPolicyEngine.ts`, `src/core/a2aTransport.ts`, `src/core/a2aAgentCard.ts`):** Declarative disclosure rules, trust tiers, and mutually authenticated A2A task exchange (e.g., calendar slot negotiation without leaking private events).
- **Signed Sandboxed Plugins & Open Local API (`src/core/pluginSandbox.ts`, `src/core/localApiServer.ts`, `docs/api/openapi.yaml`, `docs/OPEN_SPEC.md`):** Mandatory Ed25519 signature verification for third-party plugins, process/worker/bwrap sandboxing with upfront capability manifests, and documented OpenAPI v1 REST + SSE local developer endpoints.

---

## 4. Cross-Platform Adapter Matrix

| Capability | Linux (X11 & Wayland) | Windows (`win32`) | macOS (`darwin`) | Android (`phone-app/`) | iOS (`ios-app/`) |
|---|---|---|---|---|---|
| **Background Service** | `systemd --user` (`astranavi-daemon.service`) | Task Scheduler / Service XML | `launchd` (`app.astranavi.daemon.plist`) | `JobScheduler` (`AlertPollerService`) | `BGAppRefreshTask` + AppIntents |
| **Window & Input** | KWin / Hyprland (`hyprctl`) / Sway (`swaymsg`) / X11 (`xprop`+`libX11`) / Wayland AT-SPI2 + `hands.py` (`/dev/uinput`) | Win32 + UIA (`win_hands.ps1` / `win-hands`) | JXA + `AXUIElement` + `CGEvent` | WebView + Native Bridge | WKWebView + Native Bridge |
| **Isolated Workspace** | `kwin_wayland --virtual` / `Xwayland` / `Xvfb` + `bwrap` | Secondary desktop (`CreateDesktopW` / `winSandbox.ts`) | Offscreen `NSWindow` / Spaces / headless user session + `sandbox-exec` Seatbelt profile fallback | App-scoped sandbox | App-scoped sandbox |
| **Screen Capture** | `spectacle` -> `grim` -> `gnome-screenshot` -> XDG Portal `ScreenCast`+PipeWire -> `import` -> `scrot` -> `ffmpeg` | Windows Graphics Capture (`WGC`) | `ScreenCaptureKit` / `screencapture` | Camera borrow (`Camera2` / Intent) | Camera borrow (`AVCaptureSession`) |
| **Audio Loopback / PTT** | PipeWire (`pw-dump`, `parec`, `wpctl`) | WASAPI loopback | CoreAudio + `AVAudioEngine` | `AudioRecord` 16 kHz PCM + QS Tile | `AVAudioEngine` 16 kHz + AppIntents |
| **FS Snapshots** | `btrfs` / `snapper` -> fallback journal | Volume Shadow Copy (`VSS`) -> ReFS clone | APFS local snapshots | App-scoped sandbox storage | App-scoped sandbox storage |
| **Secret Storage** | Secret Service (`gnome-keyring`/`KWallet`) -> `0o600` key file | DPAPI / Windows Credential Manager | Keychain / Secure Enclave | `AndroidKeyStore` + `BiometricPrompt` | Keychain + `LAContext` Face ID |

---

## 5. End-to-End Security & Data Flows

1. **Data-Kind & Path Privacy Flow (R1):**
   `User Input / Active Context` -> `DataRoutingPolicy.evaluateAsync()` (canonicalizes symlinks/`..`/`~` via `riskRules.ts`) -> if `local-only` (e.g. `~/finance/**`, `.env`, keys, password apps), forces `LocalLlamaAdapter` / `MlxAdapter`; non-local `ProviderAdapter.complete()` **re-asserts fail-closed** before writing any HTTP byte.
2. **Untrusted Input & Visual Prompt Injection Flow (R6 / VPI-Bench):**
   `Web / Email / Screen / External MCP` -> `QuarantinedReader` (`tools: []`, strict schema) or `Sight` visual taint latch (`readOutsideText = true`, `visualTaint = true`) -> `ToolSequenceGuard` (OWASP MCP10) + `permissions.ts` (`rememberable = false`) -> requires explicit human approval.
3. **Mutating Action Safety Flow (R6):**
   `Tool Call` -> `CapabilityGrant` check -> `ActionPreview` confirmation (irreversible actions) -> `SnapshotUndoManager.capturePreChange()` -> execution (or zero-side-effect `dryRunMode`) -> hash-chained `ActionLog` + `costAudit`.
4. **E2E Device Sync Flow (R2 / R5):**
   `HerStore / MemoryStore` -> `ExclusionPolicy` + secret scrubbing -> user-keyed AES-256-GCM CRDT envelope -> `PeerStateSyncEngine` over pinned TLS private LAN / Tailscale -> verified receiver decrypts locally.

---

## 6. Open Specifications & Interoperability Surfaces

- **MCP (Model Context Protocol):** Two-way JSON-RPC 2.0 (`initialize`, `tools/list`, `tools/call`, `resources/list`, `resources/read`) via `McpHub` (inbound) and `McpServer` (outbound).
- **A2A (Agent-to-Agent):** Capability discovery via `AgentCard` (`a2aAgentCard.ts`), declarative policy filtering (`a2aPolicyEngine.ts`), and mutually authenticated task exchange (`a2aTransport.ts`).
- **Plugins:** Canonical `manifest.json` declaring upfront `permissions` (paths, network hosts, tools), Ed25519 signature verification, and isolated execution (`PluginSandbox`).
- **Open Memory Bundle (`astra.memory.v1`):** Portable JSON-LD + Markdown/YAML schema with provenance, bi-temporal validity (`validFrom`, `validUntil`), and episodic graph links.
- **Local Developer API (`/v1/...`):** OpenAPI 3.1 specification (`docs/api/openapi.yaml`) backed by `LocalApiServer` with bearer-token auth and SSE streaming.

---

## 7. Phased Implementation Roadmap (M1–M7)

| Milestone | Focus | Status |
|---|---|---|
| **M1** | Architecture Plan, Baseline Stability (`vpiBenchTaintLatch`), `AstraDaemon` + IPC + Service Units + `astra` CLI, Linux X11/Wayland/Hands Parity & `MobileRuntimeAdapter`, Multi-Provider `ModelRouter` + `DataRoutingPolicy` + `HybridPipeline` + `OfflineCoordinator` | **IN PROGRESS (Current)** |
| **M2** | Encrypted At-Rest Memory (`EncryptedStore`), Multi-Source Connectors, Unified `ExclusionPolicy`, Rich `EpisodicGraph`, E2E Encrypted Sync (`MemorySyncBridge`), Open Memory Export/Import | Planned |
| **M3** | Trust & Safety: `CapabilityGrant`s, Dual-LLM `QuarantinedReader`, Pre-Change `SnapshotUndoManager`, Unified `ActionPreview`, `costAudit` & Global `dryRunMode` | Planned |
| **M4** | Seeing & Acting (`SemanticResolver` 4-tier routing), `IsolatedWorkspaceManager` (virtual display watch/takeover/handback), Concurrent `AgentQueueManager`, Deterministic `WorkflowRecorder`/`WorkflowRunner` (0-AI replay + bounded repair + diffing) | Planned |
| **M5** | Cross-Device Unified Computer (command dispatch, phone camera borrow, sleep/away handoff, `CrossDeviceApprovalToken`), Point-and-Talk `SpatialContextBinder`, Barge-In Voice, `AttentionArbiter` Digests, `GuidedCoach` & ARIA Accessibility | Planned |
| **M6** | Ecosystem: Outbound Authenticated `McpServer`, Rule-Governed A2A, Signed Sandboxed Plugins, OpenAPI v1 `LocalApiServer` & `docs/OPEN_SPEC.md` | Planned |
| **E2E & M7** | Independent Opaque-Box 4-Tier E2E Suite, Full Codebase Integration, Tier 5 Adversarial Security Verification & Live Linux Workstation Sign-Off | Planned |

---

## 8. Honest Remaining Hardware, OS & Credential Gaps

Because development and verification run from a single Linux workstation (KDE Plasma Wayland), the following targets are verified via strict typed adapter contracts, protocol/parser tests, and mocked bridges rather than live physical hardware until dedicated test targets are exercised:

1. **Physical Mobile Devices (Android & iOS):** `BridgeMobileRuntimeAdapter` enforces pinned TLS, LAN-only URLs, `0..25` outbox caps, and biometric/camera contracts, while live `Camera2`/`AVCaptureSession` camera borrow, physical Face ID / `BiometricPrompt`, and Apple Watch tap approvals require physical Android/iOS hardware (or Proxmox VM `293` `astra-test-android14` for Android emulator flows).
2. **Live Windows 11 & macOS Hardware:** `WindowsPlatformAdapter` (UIA, WGC, WASAPI, VSS, ReFS, secondary desktop isolation) and `MacOsPlatformAdapter` (JXA, AXUIElement, ScreenCaptureKit, Apple Silicon MLX, APFS snapshots, offscreen `NSWindow`/Spaces + `sandbox-exec` Seatbelt workspace isolation) are contract-tested on Linux; live OS execution requires Windows VM `294` (`astra-test-win11`) and physical Apple Silicon hardware respectively.
3. **Non-KDE Wayland Compositors & Pure X11 Sessions:** `XdgDesktopPortalAdapter`, X11 EWMH (`xprop`+`libX11`), Hyprland (`hyprctl`), Sway (`swaymsg`), and AT-SPI2 Wayland paths are verified with live KDE Plasma Wayland probes (`Hands.abilities()`, `XdgDesktopPortalAdapter.probe()`, `xprop`) and mocked compositor runners; live GNOME/Hyprland/Sway desktop sessions were not booted on this host.
4. **Live Cloud API Credentials:** `AnthropicAdapter`, `OpenAiAdapter`, and `GeminiAdapter` are verified with full SSE/JSON/tool-calling/auth-header tests against mocked `fetch` transports; live cloud billing/latency runs require user-supplied API keys at runtime.
