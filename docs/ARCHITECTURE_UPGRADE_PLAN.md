# Astra Navi (`astra-navi-desktop`) — Architectural Upgrade Plan (Pillars R1–R8)

**Status:** Target R1–R8 Blueprint — Milestones M1–M5 (Live Security, Privacy, Routing, Encryption at Rest, Listeners, Linux-Only `bwrap` Plugins, Workflows, Connectors, Dreaming, Migration/`SKILL.md`, Sync & Offline Auto-Detect) Complete & Verified (see [`docs/CLAIMS.md`](CLAIMS.md))  
**Base Platform:** `astra-navi-desktop` v1.0.0-rc.1 (`main`, R1–R8 universal runtime + Phases 0–4 baseline)  
**Primary Runtime Target:** Node 24+ TypeScript (`erasableSyntaxOnly`), Electron 45+ thin desktop shell, Linux (X11 & Wayland), Windows 11, macOS, Android (`phone-app/`), iOS (`ios-app/`)

---

## 1. Executive Summary & Design Principles

Astra Navi has evolved from an Electron-coupled single-node assistant into a **layered, daemon-first, cross-platform personal agent runtime (`AstraDaemon`)** covering all eight target capability pillars (R1–R8) while preserving every local-first privacy and security invariant in `SECURITY.md`, `PRIVACY.md`, and `docs/OPEN_SPEC.md`.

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
| Mobile parity contract | `MobileRuntimeAdapter` typed parity contract (`src/core/platform/adapter.ts`) for the native Android (`phone-app/`) and iOS (`ios-app/`) companions, which talk to the desktop only through the Station; the unwired desktop-side `BridgeMobileRuntimeAdapter` module was removed in `1.0.0-beta.1`, and a test-only phone-client stand-in implementing the contract lives in `tests/helpers/mobileStandIn.ts` | `tests/e2e/helpers/contractProbe.ts` (`mobilePlatform` contract), `tests/androidCompanionSecurity.test.ts`, `tests/phoneOutboxRefusals.test.ts` |
| Per-task model switching (shared memory) | `src/core/providers/*` (`ProviderAdapter`, `LocalLlamaAdapter`, `MlxAdapter`, `OpenAiAdapter`, `AnthropicAdapter`, `GeminiAdapter`, `CLOUD_MODEL_CATALOG`), `src/core/modelRouter.ts` (`ModelBinding`), `src/core/engine.ts` (`setActiveTask`, `bindTaskModel`), `src/core/cascade.ts` | `tests/modelRouterAndProviders.test.ts` |
| Local-vs-cloud data routing & hybrid GPU pipeline | `src/core/dataRoutingPolicy.ts` (`~/finance/**` canonical symlink-safe `local-only` lock enforced pre-prompt and pre-dispatch), `src/core/hybridPipeline.ts` (local GPU screen/Vault/Recall sort + PII/secret scrub -> cloud brief) | `tests/dataRoutingPolicy.test.ts`, `tests/hybridPipeline.test.ts` |
| Offline reduced mode | `src/core/offlineCoordinator.ts` (local fallback, `allowLexicalFallback` RAG, web/remote-MCP short-circuit, `0o600` deferred outbox + reconnect replay) | `tests/offlineCoordinator.test.ts` |
| Self-repair of her own parts | `src/core/selfRepair/` (`RepairSupervisor`: per-part probe, a fixed list of fixes and a harmless check; MCP, brain, voice and hearing targets; sealed write-ahead `RepairJournal`; templated reports), `src/daemon/selfRepairSubsystem.ts` (daemon host, `repair.*` RPCs), `src/main/selfRepairDesktop.ts` (desktop voice and microphone), `astra repairs` / `astra repair stop\|retry`, the Repair log card (`src/renderer/src/mission-control/repairs.ts`); no model chooses a fix, GPU fixes wait for games, no code fixes | `tests/selfRepairSupervisor.test.ts`, `tests/selfRepairDaemon.test.ts`, `tests/selfRepairWiring.test.ts`, `tests/selfRepairCli.test.ts`, `tests/selfRepairCard.test.ts` |

### R2. Memory You Own (`M2` / `M5`)
- **At-Rest Encryption (`src/core/encryptedStore.ts`, `src/core/keyRecovery.ts`, `src/core/profileBackup.ts`):** **Live (M2):** AES-256-GCM envelopes encrypting `HerStore` payloads, `MemoryStore`, `ConversationArchive`, `ActionLog`, and mandatory passphrase-encrypted `.anprof` profile backups using Electron `safeStorage` / OS keyring (`hkdfSync`) or `scrypt` passphrase keys, with pre-migration backups, `VACUUM` zeroization, and user-facing key/passphrase recovery.
- **Multi-Source Connectors & RAM-Only Screen Timeline (`src/core/memoryConnectors/`):** **Live (M5 — Off by Default):** Incremental opt-in indexers for local files (`VaultRagIndex`), email (`IMAP`/Maildir), chat logs, browser history, calendars (`Agenda`), meeting transcripts, and strictly RAM-only `ScreenTimelineConnector` (`screenTimeline.ts` writes zero plaintext titles/URLs to disk and clears on stop). Every connector requires explicit per-connector scope confirmation, tags content `untrusted` / `outside_tainted` / `local-only`, never auto-injects into system prompts, and taints turns on explicit retrieval.
- **Unified Exclusions & Local-Only Idle Dreaming (`src/core/exclusionPolicy.ts`, `src/core/memoryDreamer.ts`, `src/core/dreamingProbe.ts`):** **Live (M1/M3/M5):** Declarative per-app, per-URL/domain, and per-folder glob exclusions evaluated **before** ingestion AND **during** retrieval across `NoticeWatch`, `Watch`, `MemoryStore`, `Recall`, and `DataRoutingPolicy` in M1, across `McpServer` and `LocalApiServer` in M3, and across `MemoryConnectorManager` + `VaultRagIndex` + `HybridPipeline` in M5. `MemoryDreamer` / `hygiene` (**Live M5 — Off by Default**) runs strictly local-only and yields on `gameActive`, VRAM pressure, GPU >72°C, or battery power.
- **Inspect/Edit Provenance & Contextual Episodes (`src/core/episodic.ts`, `src/core/memory.ts`):** Rich `EpisodicGraph` linking active files/windows, calendar events, participants, and transcripts (`"the PDF I had open Tuesday during the call with Dave"`), with user inspect/edit/delete operations preserving immutable `provenanceClass` and lineage.
- **E2E Encrypted Sync (`src/core/sync/memorySyncBridge.ts`, `src/core/peerSync.ts`):** **Live (M5 — Off by Default):** `EncryptedStore`-sealed `sync-identity.enc` (auto-migrating legacy JSON and re-sealing on `rotateKey()`) encrypting CRDT deltas across paired user devices (`HerStore`/`MemoryStore` <-> `PeerStateSyncEngine` + optional default-off `/sync` listener), scrubbing credential tokens and excluding untrusted/tainted/`local-only`/excluded records.
- **Open-Format Export/Import (`src/core/memoryExport.ts`):** Lossless round-trip export/import using `astra.memory.v1` JSON-LD + Markdown/YAML bundles.

### R3. Seeing and Acting (`M1` Semantic Bridge + `M4` Workspace & Queue)
- **Strict 4-Tier UI Routing (`src/core/semanticBridge.ts`):** `SemanticResolver.resolveTarget()` enforces priority order:
  1. `os_api` (MPRIS, PipeWire/wpctl, loginctl, KWin/X11/Hyprland/Sway/Win32/JXA window APIs)
  2. `connector_mcp` (MCP servers, Browser DOM bridge, LSP/IDE connectors)
  3. `accessibility` (Linux AT-SPI2 via `hands.py`, Windows UIA, macOS AXUIElement)
  4. `screenshot` (last resort via `Sight` + `LlamaVisionSidecar` / `HybridVisualGrounder`)
- **Isolated Virtual Workspace (`src/core/isolatedWorkspace.ts`) — Live (M4):** Launches agent GUI actions inside an isolated virtual display/sandbox (on Linux: `Xvfb`, or a nested `kwin_wayland --virtual` with `Xwayland`, with programs run in `bwrap`. Windows and macOS: no isolated display yet; creating a workspace is refused with the reason), supporting live watch stream, user takeover, and handback via `registerWorkspaceWorkflowSubsystem` and Mission Control IPC.
- **Concurrent Background Agents (`src/core/agentQueue.ts`, `src/core/missions.ts`, `src/renderer/src/mission-control/`) — Live (M4):** Priority task queue, concurrency limits, pause/resume/cancel lifecycle, real `workflowId`/`task` execution, and Workbench dashboard monitoring wired into `AstraDaemon`, `LocalApiServer`, and `astra queue` CLI.

### R4. Learn Once, Then Run as a Script (`M1` Primitives + `M4` Hardening & Wiring)
- **Workflow Recording (`src/core/workflowRecorder.ts`):** Captures successful agent runs or user demonstrations into structured `WorkflowSpec` (`CompiledSkill` v2) records with exact control/DOM/API selectors, parameterized inputs, and pre-step expected-state `preChecks`.
- **Zero-AI Deterministic Replay, Hardening & Bounded Repair (`src/core/workflowRunner.ts`, `src/core/safeRegex.ts`, `src/core/dryRun.ts`):** Executes steps at script speed with **`llmCalls === 0`** whenever all `preChecks` and post-step assertions hold; invokes a bounded repair model call **only** on assertion failure. **Live (M4):** Wired across `AstraDaemon`, `Brain` (`workflow:*`/`skill:*` for ratified skills/workflows), Mission Control IPC, and CLI; enforces per-step approval before `preCheck` probes (`~/.ssh`) + `isSensitivePath`/`isPrivatePath` guards, `handsOff` `runSingleStep` block, `compileSafeRegex` ReDoS defense, forced `status: "proposed"` + `untrusted` on imported bundles, and `dryRunShellPipeline` `isolatedOnly: true` fail-closed default.
- **Versioning, Diffing & Sharing (`src/core/textDiff.ts`, `src/core/skillCompiler.ts`):** Immutable `revisions[]`, structural + line diffing (`diffWorkflows()`), and Ed25519-signed `.astraworkflow.json` export/import.

### R5. Your Devices Act as One Computer (`M1` Station/CrossDevice + `M5` Continuity)
- **Cross-Device Command Dispatch (`src/core/crossDevice.ts`, `src/core/station.ts`):** Typed `/api/command` RPC over pinned LAN/Tailscale Station allowing phone/tablet to trigger desktop actions (e.g., export and send a render) gated by `PolicyContext`.
- **Phone Camera Borrow (`src/core/phoneTools.ts`, `phone-app/`, `ios-app/`) — Not built:** the Station has `/api/camera/*` routes and both phone apps have camera code, but nothing connects the `borrow_phone_camera` tool to them: it takes no picture, says so, and asks the user nothing.
- **Sleep / Walk-Away Handoff (`src/core/continuity.ts`, `src/core/federation.ts`, `src/main/index.ts`):** **Live (M5) through the daemon:** hand-off tickets left through `AstraDaemon`'s `continuity.handoff` RPC and claimed are tested; its `continuity.wake` RPC, and the Electron `powerMonitor` hook in `src/main/index.ts` (`suspend`, `lock-screen`, `resume`, `unlock-screen`) that calls both when `tier10.sessionContinuity` or `devices.station` is on, are wired but not under test.
- **Cross-Device Action Approval (`src/core/missionApproval.ts`, `src/core/station.ts`):** A phone answers a mission step's question with the paired device's token and a signed-in Station session (`POST /approve`); an answer is taken once, and a step marked sensitive is asked at the PC only. No approval token is asked for or read: the `CrossDeviceApprovalToken` mint/verify primitive in `src/core/missionApproval.ts` is not used by any Station route.

### R6. Trust and Safety (`M1`)
- **Task-Scoped, Time-Limited Permissions (`src/core/capabilityGrants.ts`, `src/core/permissions.ts`):** `CapabilityGrant` enforces TTL expiry (`MAX_GRANT_TTL_MS`), path globs, tool allowlists (rejecting `"*"`), authenticated client `principal` binding, startup write blocks, and max invocation counts (`MAX_GRANT_INVOCATIONS`).
- **Dual-LLM Prompt-Injection Defense (`src/core/quarantinedReader.ts`):** `QuarantinedReader.extract()` runs untrusted web, email, OCR, and external MCP text in an isolated model call with `tools: []` and strict JSON schema validation, returning untrusted-provenance data that cannot directly invoke sensitive tools.
- **Pre-Change Snapshots & One-Click Undo (`src/core/snapshotUndo.ts`):** Takes targeted-path-only Btrfs/Snapper (Linux), APFS (`cp -c`), Windows VSS (Windows), or atomic file-backup-journal snapshots prior to mutating operations (warning undo unavailable when targets cannot be determined ahead of time), hash-checks live targets before restoring, captures pre-undo snapshots, and exposes one-click `undo(snapshotId)`.
- **Irreversible Action Previews (`src/core/permissions.ts`, `src/core/riskRules.ts`):** `ActionPreview` displays recipients, target paths, blast radius, and reversibility before sending, paying, deleting, or posting.
- **Full Audit Log & Dry-Run Mode (`src/core/costAudit.ts`, `src/core/actionLog.ts`, `src/core/dryRun.ts`):** Records seen content hashes, target provider/model, disclosed data kinds (`disclosedDataKinds`), and USD cost; global `dryRunMode` intercepts side effects via `CausalDryRunner`.

### R7. How You Interact With It (`M1`)
- **Point-and-Talk Spatial Binding (`src/core/spatialBinding.ts`):** Captures cursor coordinates + active window + AT-SPI/UIA element-at-point while speaking (`"this, but as a table"`).
- **Interruptible Voice & First-Class CLI (`src/cli/index.ts`, `src/core/voice/`, `src/main/voiceControl.ts`):** Barge-in mid-sentence (`BargeInController` + `NlmsEchoCanceller` tracking `heardText`) alongside full `astra` terminal/CLI mode (`M1`).
- **Focus-Aware Proactivity (`src/core/attention.ts`, `src/core/initiative.ts`):** Detects fullscreen editors, games, and active meetings, batching low-urgency suggestions into a quiet digest under interruption budgets.
- **"Show Me How" & Accessibility (`src/core/guidedCoach.ts`, `src/renderer/`):** Non-destructive step-highlight overlays teaching the user step-by-step, paired with screen-reader-first ARIA live regions and complete voice control.

### R8. Ecosystem (`M1` Inbound MCP + `M3` Live Opt-In Listeners + `M4` Live Linux-Only Plugins)
- **Inbound MCP (`src/core/mcpClient.ts`) & Outbound `McpServer` (`src/core/mcpServer.ts`):** Hardened inbound `McpHub` consuming external MCP servers is live in M1; outbound authenticated, loopback-only `McpServer` (`stdio` & HTTP+SSE with Host/Origin checks, scoped tokens, `handsOff`/taint enforcement, and rate/SSE caps) is **Live (M3, Off by default)**.
- **Rule-Governed Inter-Person A2A (`src/core/a2aPolicyEngine.ts`, `src/core/a2aTransport.ts`) & Wyoming (`plugins/home-assistant-mqtt/wyoming.ts`):** Declarative disclosure rules, trust tiers, mandatory mTLS + HTTPS-only + bearer + Ed25519 + durable replay-nonce `A2aTransport` (explicit `lanOptIn`), and pre-auth `WyomingBridgeServer` (explicit `lanOptIn`, parser/response/rate caps) are **Live (M3, Off by default)**; `src/core/a2aAgentCard.ts` provides payload/secret guards and unwired test/protocol helpers.
- **Strictly Read-Only Local API (`src/core/localApiServer.ts`, `docs/api/openapi.yaml`, `docs/OPEN_SPEC.md`) & Linux-Only `bwrap` Signed Plugins (`src/core/pluginSandbox.ts`, `src/core/pluginSigning.ts`):** Loopback-only, strictly read-only `/v1/` REST + SSE `LocalApiServer` (disabling mutating `POST /v1/tasks` and `POST /v1/workflows/:id/run` routes) is **Live (M3, Off by default)**. Default-off (`defaultEnabled: false`) per-plugin opt-in approval, decoupled plugin builds (`no ../../src` runtime imports), mandatory Ed25519 release signature verification, env/signal scrubbing, and Linux-only `bwrap` sandboxing (failing closed on macOS/Windows and without `bwrap`) are **Live (M4, Off by default)**.

---

## 4. Cross-Platform Adapter Matrix

| Capability | Linux (X11 & Wayland) | Windows (`win32`) | macOS (`darwin`) | Android (`phone-app/`) | iOS (`ios-app/`) |
|---|---|---|---|---|---|
| **Background Service** | `systemd --user` (`astranavi-daemon.service`) | Task Scheduler / Service XML | `launchd` (`app.astranavi.daemon.plist`) | `JobScheduler` (`AlertPollerService`) | `BGAppRefreshTask` + AppIntents |
| **Window & Input** | KWin / Hyprland (`hyprctl`) / Sway (`swaymsg`) / X11 (`xprop`+`libX11`) / Wayland AT-SPI2 + `hands.py` (`/dev/uinput`) | Win32 + UIA (`win_hands.ps1` / `win-hands`) | JXA + `AXUIElement` + `CGEvent` | WebView + Native Bridge | WKWebView + Native Bridge |
| **Isolated Workspace** | `Xvfb`, or nested `kwin_wayland --virtual` + `Xwayland`, + `bwrap` | No isolated display yet; creating a workspace is refused with the reason | No isolated display yet; creating a workspace is refused with the reason | App-scoped sandbox | App-scoped sandbox |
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

## 7. Phased Implementation Roadmap (M1–M5)

| Milestone | Focus | Status |
|---|---|---|
| **M1** | Live Fixes (`F01`–`F09`): cross-OS sensitive paths & startup write blocks, workspace undo safety, opt-in cloud routing + per-step policy + badge/persona/disclosures, capability grants & IPC socket/SID security, Anti-Cheat Game Mode & support bundle scrubbing, risk rule fixes, Electron security baseline, `AstraDaemon` `dataDirOverride` & Vitest temp isolation, `PRIVACY.md` + `docs/CLAIMS.md` truth pass | **Completed & Verified** |
| **M2** | Encryption at Rest & Data Migrations (`F10`–`F12`): `EncryptedStore` wired with Electron `safeStorage` / OS keyring, pre-migration backups + `her.db` `VACUUM`, mandatory passphrase-encrypted `.anprof` exports, and key-loss recovery | **Completed & Verified** |
| **M3** | Listeners & Threat Models (`F13`–`F15`): Opt-in defaults, strictly read-only `LocalApiServer`, Host/Origin/scoped-token/rate limits on `LocalApiServer` & `McpServer`, `WyomingBridgeServer` auth/caps, mandatory mTLS `A2aTransport`, and per-listener threat models | **Completed & Verified** |
| **M4** | Plugins, Workflows & Agent Queue (`F16`–`F17`): Linux-only `bwrap` plugin sandbox (failing closed on macOS/Windows), decoupled signed plugins (`no ../../src`), wired `WorkflowRunner` + `AgentQueueManager`, per-step approval before `preCheck`, ReDoS-safe regexes, and `isolatedOnly: true` dry-run | **Completed & Verified** |
| **M5** | Connectors, Dreaming, Imports & Sync (`F18`–`F19`): Opt-in `MemoryConnectorManager` (per-connector scope prompts, untrusted/tainted/local-only), strictly RAM-only `ScreenTimelineConnector`, local-only `MemoryDreamer`, user-initiated migration & `SKILL.md` parity, `MemorySyncBridge`, `HybridPipeline`, and `offline.autoDetect` | **Completed & Verified** |

---

## 8. Honest Remaining Hardware, OS & Credential Gaps

Live runtime verification has been completed on a **Linux KDE Plasma Wayland workstation**, a **Windows 11 Pro (`10.0.26300`) VM** (including live Microsoft VSS snapshots, Named Pipe IPC, pure-Node RFC 5280 Station HTTPS without `openssl.exe`, and Windows `cmd.exe`/UIA verification), a **macOS Tahoe 26.3 (`Darwin 25.3.0`) VM** (including live APFS `cp -c` snapshots, `/private/etc` + SIP root symlink hardening, `UNIX_PATH_MAX` IPC normalization, `500/500` fuzz, and `125/128` E2E subset; note M4 declares plugins Linux-only `bwrap` and fails closed on macOS/Windows), and **Android** (API 30 VM + Android 15 API 35 emulator with live LAN TLS-pinned pairing and alert/approval flows). The following targets still require dedicated physical hardware or live credentials:

1. **Physical Apple Silicon & iOS/watchOS Hardware:** `MacOsPlatformAdapter` and `MlxAdapter` are live-verified on x86_64 macOS Tahoe and unit-tested for MLX contracts, while native Apple Silicon MLX GPU inference speed and Xcode 15+ builds of `ios-app/` (the Face ID unlock gate and the `AVCaptureSession` `CameraBorrowBridge`) require physical Apple Silicon + iOS devices.
2. **Physical Android Handset Camera & Biometric Hardware:** APK compilation, TLS-pinned LAN pairing, `CAMERA` permission declaration, `AlertPollerService`, and `X-Session` approval flows are verified live on Android API 30 and API 35 emulators/VMs; physical `Camera2` optics and hardware `BiometricPrompt` sensors require a physical handset.
3. **Non-KDE Wayland Compositors & Pure X11 Sessions:** `XdgDesktopPortalAdapter`, X11 EWMH (`xprop`+`libX11`), Hyprland (`hyprctl`), Sway (`swaymsg`), and AT-SPI2 Wayland paths are verified with live KDE Plasma Wayland probes (`Hands.abilities()`, `XdgDesktopPortalAdapter.probe()`, `xprop`) and mocked compositor runners; live GNOME/Hyprland/Sway desktop sessions were not booted on this host.
4. **Live Cloud API Credentials:** `AnthropicAdapter`, `OpenAiAdapter`, and `GeminiAdapter` are verified with full SSE/JSON/tool-calling/auth-header and fail-closed `DataRoutingPolicy` tests against mocked `fetch` transports; live cloud billing/latency runs require user-supplied API keys at runtime.
