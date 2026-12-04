# Changelog

All notable changes to **Astra Navi Desktop** are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Changed — External review fixes (2026-12-04)

Things that behave differently after upgrading:

- **`offline.autoDetect` is turned off once.** It was on by default, and it sends a HEAD request to a configured provider every minute. A one-time migration (marker `offline.autoDetectDefaultOff`) switches it off. Switch it back on in Settings if you want it.
- **Plain files left beside encrypted data are refused.** Start once with `ASTRA_NAVI_ACCEPT_UNSEALED_ROWS=1` to take them in as untrusted imported notes; leftover owner rules also need `ASTRA_NAVI_ACCEPT_LEFTOVER_OWNER_RULES=1`.
- **`ASTRA_NAVI_PASSPHRASE` takes precedence over Linux's `basic_text` keyring.** Recovery keys are made on demand with `astra recovery-key new` or in Settings; you are reminded until you save one.
- **`astra sync export-key` is removed.** Pairing now has a confirm step, and an address is locked out after 5 wrong codes.
- **Listeners refuse weak tokens.** A token needs at least 32 characters and about 128 bits. The daemon refuses MCP over stdio. A2A peers each get their own token at enrollment.
- **Imported workflows never replace an existing one.** A taken id or slug is renamed `<id>-import-<hash>`.
- **The bundled plugins are signed with a new release key.** The old private key was never kept. The new one lives outside the repository.
- **The recall model waits for your yes.** Until you allow it (`astra models recall download`, the `model.recall.allow` RPC, or Settings -> Her memory), recall matches words only and nothing is downloaded for it.
- **The Workbench's "Cross-Source Memory Bridges" switch (`tier10.semanticBridges`) is removed.** It changed nothing; an older `config.json` that sets it still loads, and the key is dropped.
- **`borrow_phone_camera` says at once that it cannot take a picture** and asks you nothing; there is no camera transport yet.

### Fixed — External review fixes (2026-12-04)

Each fix has a regression test that failed before the fix.

- **Plaintext at rest:** the journal, traces, the cost audit, reminders, agenda, missions and their step outputs, routines, the offline outbox and compiled skills are sealed. Connector item ids are keyed. `ActionLog` and `CostAuditLog` use a keyed HMAC chain. A cost audit built without her key now joins the keyed chain or is refused. What stays readable on disk is listed in `PRIVACY.md`.
- **Cloud routing:**
  - Consent is per model and covers one turn, or the session if you choose.
  - A session that has read local-only data stays local.
  - A cloud-bound turn naming excluded data runs on a local model already on disk or is refused; it never starts a download.
  - Redirects are followed only within the same scheme, host and port, for every model, speech, vision and OCR server.
  - Local-only work never reaches an off-machine OpenAI-compatible server.
  - Scrubbing now also covers card numbers, SSNs, IBANs and stated passwords.
- **Sync:** pairing with a one-time code works end to end between two daemons. Device ids are bound to signing keys. Forgets propagate. Opening or refreshing the Workbench no longer creates a sync identity, and a peer that is only listed, never paired, makes none at the next start. The Settings sync summary counts only devices really paired.
- **Offline mode:** going offline now disconnects remote (HTTP) MCP servers and puts their reconnection in the sealed outbox, kept across restarts; `astra offline replay`, Settings' replay, or a connectivity check that finds the network reconnects them. Before, nothing was ever put in the outbox.
- **Vault RAG:** folders approved in the Workbench are now read into the index the daemon searches (`memory.search` and `HybridPipeline`); before, that index stayed empty. Reindex reads them again into it, and a revoked folder stops being searched at once, also after a restart.
- **Restart:** idle dreaming and offline auto-detection, once turned on, run again after a restart. Before, both stayed idle until some other setting changed.
- **Memory import:** there is now a way to use it: `astra memory import <file>` (the `memory.import` RPC), with `astra memory export [--format jsonld|yaml|markdown] [--out <file>]` to make the file. JSON-LD and YAML exports import; the Markdown export is for reading and is refused with a message. Imported notes, links and episodes are marked `imported` and arrive unpinned, whatever the file claims. A note already here is never replaced, owner rules are not imported, and a file with anything malformed, poisoned or marked untrusted or `local-only` is refused before anything is written.
- **Workflows and agent queue:**
  - A step runs exactly the invocation that was approved.
  - Pause, cancel, takeover and a 30-minute default timeout stop the running job.
  - Regex checks are bounded.
  - A follow-through correction keeps the model and consent of the turn it corrects.
- **Listeners:** the `/v1/tasks` listing is scoped to what the token may see. The taint latch and hands-off apply to every listener. Listener secrets are sealed and included in profile backups.
- **Profile backups:** a `.anprof` backup now also holds the conversation in progress, her journal, compiled skills, the offline outbox and the MCP tool pins; before, a restore lost them. Recorded workflows, missions' step outputs and the sync identity are still not included, and the README now says so.
- **Connectors, dreaming and import:**
  - An imported `SOUL.md` is held for review and never applied unasked.
  - Contradictions found while dreaming are queued for you.
  - Dreaming waits until the screen has been locked for a while, or, with no idle signal, until there has been no chat for a while.
  - Linked files in an import are refused.
  - `connectors forget` removes notes saved from that item.
- **Bundled plugins:** actions that did nothing no longer report success. Network access goes only to declared or configured destinations, through a host-side broker.
- **Seen on screen:** reading the screen to find words to click, the click grounder's picture of a window, a workflow step that looked at the screen, and trouble her screen watch read off a window now all count as having seen the screen, as `look_at_screen` did, so later web searches and outside actions ask first. When several notices are told together, every window they came from is checked.
- **MCP:** a server whose tools changed can be approved after you see the whole change (`astra mcp pending`, `astra mcp approve <id> --fingerprint <f>`, or Settings). A damaged pin file no longer stops her from starting; MCP is refused until `astra mcp reset-pins --yes`. Server entries the hub would drop are refused when saved.
- **Phone outboxes:** an item the station refuses for good is dropped with a notice saying which and why, instead of holding up everything behind it.
- **Pinned model files:** when a model load failed with other files still being fetched, transformers.js could fetch those itself from `main`, unchecked. It is now never allowed to fetch on its own; only the verified cache downloads, from the pinned commit.

### Added & Hardened — Milestone M5 (`F18`–`F19`, Opt-In Connectors, RAM-Only Screen Timeline, Local Idle Dreaming, Migration/`SKILL.md`, Sync & Offline Auto-Detect)
- **Default-Off Opt-In Connectors, Scope Prompts, Isolation & RAM-Only Screen Timeline (`F18a`, `F18b`, `F18c`):**
  - Wired `MemoryConnectorManager` (`files`, `email`, `chat`, `browserHistory`, `calendar`, `transcripts`, `screenTimeline`) into `AstraDaemon` (`enforceOptIn: true`), Settings UI/IPC (`#sec-memory`, `#connector-scope-prompt`), and `astra connectors` CLI — keeping every connector **Off by default**, rejecting bulk/unconfirmed enables, and enforcing per-connector scope prompts before ingestion.
  - Tagged all connector records `trust: "untrusted"`, `tainted: true` (`outside_tainted`), `classification: "local-only"`, and `provenanceClass: "imported"`, isolating them from system prompts and auto-recall, tainting Brain turns on explicit retrieval (locking cloud routing `local-only` mid-turn and across subsequent turns), and excluding them from `MemorySyncBridge` and `exportMemoryBundle`.
  - Made `ScreenTimelineConnector` strictly RAM-only (`src/core/memoryConnectors/screenTimeline.ts`), removing disk persistence so zero plaintext window titles or URLs touch SQLite, `MemoryStore`, or files on disk and all entries clear on `stop()`.
- **Default-Off Local-Only Idle Dreaming (`F19a`):**
  - Wired `MemoryDreamer` / `hygiene` and `src/core/dreamingProbe.ts` into `AstraDaemon` (`this.dataPath` + `EncryptedStore`, `dreaming.status`/`setEnabled`/`run` RPCs strictly gated on `tier10.nightlyHygiene === true`), Settings UI/IPC (`#sec-memory`), and `astra dream` CLI — default **Off**, strictly local-only (refusing `localOnly: false` or `inferenceLocalityLeavesMachine: true`), skipping `outside_tainted`/`local-only` records, and yielding on Game Mode, VRAM yield (`< 25%` free or `>= 60%` busy), GPU temperature (`>= 72°C`), battery power, or active user/conversation.
- **User-Initiated Migration & `SKILL.md` Quarantine + Loader Alignment (`F19b`):**
  - Kept OpenClaw/Hermes migration and `SKILL.md` import strictly user-initiated only (zero automatic scanning of `~/.openclaw` or `~/.hermes` on boot), aligned `migrationImport.ts` default `targetDir` with `SkillMdLoader.defaultSkillSearchRoots()` (`<dataDir>/.agents/skills`), forced `untrusted`/`tainted` on `dataDir` skill entries even if `.astra-import-meta.json` is tampered, sanitized/redacted `activate_skill(list)`, marked imported `SOUL.md` untrusted without altering default prompt byte-identity, and wired `activate_skill` into `Brain` (`ask()` confirmation, fail-closed `handsOff`/`nobodyToAsk`, nonce framing, and `local-only` lock).
- **E2E Encrypted Sync, Dynamic `HybridPipeline` & Passive-NIC Offline Auto-Detect (`F19c`):**
  - Sealed `sync-identity.enc` via `EncryptedStore` (migrating legacy `sync-identity.json` and re-sealing on `rotateKey()`), scrubbed credential tokens via `scrubCredentialTokens`, lazily wired `MemorySyncBridge` + `PeerStateSyncEngine` (with singleflight `GET /sync/state` coalescing) + optional default-off `/sync` listener (`enabled: false, lanOptIn: false`) into `AstraDaemon`, `astra sync` CLI, Settings `#sec-memory`, and `workbenchIpc` / `wave2Panel.ts`.
  - Dynamically wired `HybridPipeline` (`resolvePreferredCloudAdapter` + `VaultRagIndex` + `hybrid.run` RPC), wired Electron `powerMonitor` to `continuity.handoff`/`continuity.wake`, and wired `OfflineCoordinator.autoDetect` (`hasRoutableNetworkInterface()` zero-packet startup NIC check + opt-in/explicit `offline.check` probe, `Brain.notesFor()` lexical fallback, outbox replay, and Settings `#sec-mind` controls).

### Added & Hardened — Milestone M4 (`F16`–`F17`, Linux-Only `bwrap` Plugins, Workflows & Agent Queue)
- **Plugin Decoupling, Ed25519 Release Signing & Default-Off Per-Plugin Approval (`F16a`, `F16b`):**
  - Bundled all 7 plugins (`coding-companion`, `creative-pipeline`, `home-assistant-mqtt`, `homelab-ops`, `lan-game-copilot`, `local-vault-rag`, `obs-cohost`) cleanly without `../../src` runtime imports while preserving M3 `WyomingBridgeServer` security in `plugins/home-assistant-mqtt/wyoming.ts`.
  - Shipped real Ed25519 release verification key (`src/core/pluginSigning.ts`), signed bundled manifests/artifacts (`manifest.sig`), kept all plugins default **Off** (`defaultEnabled: false`, empty `wave2.enabledPlugins`, `tier10.signedPlugins: false`), and wired explicit per-plugin approval across `AstraDaemon`, Workbench IPC (`wave2:plugin-toggle` synced with `tier10.signedPlugins`), and `astra plugin` CLI.
- **Fail-Closed Linux-Only `bwrap` Isolation & Env/Signal Hardening (`F16c`, `F16d`):**
  - Declared plugins **Linux-only** (`process.platform === "linux"`), failing closed on macOS/Windows and whenever rootless `bwrap` is unavailable (removing all in-process `worker_threads` fallbacks that claimed `isolated: true`).
  - Scrubbed host environment secrets (`--clearenv`), isolated process groups/signals, re-checked `this.disposed` across async boundaries, and synced Workbench UI/docs/`docs/CLAIMS.md`.
- **Workflows & Agent Queue Hardening + Real Wiring (`F17a`–`F17f`):**
  - Wired real `WorkflowRunner`, `IsolatedWorkspaceManager`, `AgentQueueManager`, and ratified `workflow:*` / `skill:*` tools across `AstraDaemon` (`registerWorkspaceWorkflowSubsystem`), `Brain`, Mission Control IPC/UI, read-only `LocalApiServer`, and `astra workflow` / `astra queue` CLI.
  - Defaulted `dryRunShellPipeline` (`src/core/dryRun.ts`) to `isolatedOnly: true` (fail-closed without `bwrap`), forced imported workflows to `status: "proposed"` + `untrusted` regardless of keyring, replaced blanket `callerApproved` with per-step approval before `preCheck` probes (`~/.ssh`, sensitive/private path guards) plus `handsOff` enforcement in `runSingleStep()`, and hardened `compileSafeRegex` (`src/core/safeRegex.ts`) against ReDoS across record, compile, import, ratify, repair, and execute.

### Added & Hardened — Milestone M1 (`F01`–`F09`, Live Security, Privacy, Routing & Isolation)
- **M1 Live Fixes (`F01`–`F09`):**
  - Cross-OS sensitive path rules (`macOS` Keychain, Chrome `Login Data`, `~/Library/Messages/chat.db`, Windows Credentials/Vault/DPAPI, LaunchAgents & Startup folders with case-insensitive Windows matching) plus startup-folder write-grant blocks (`F01`).
  - Targeted-path-only `SnapshotUndoManager` with live-file SHA-256 conflict detection, pre-undo snapshots, partial capture `ok: false`, storage cap/pruning, bounded `tmutil`, accurate `asked`/`by` audit metadata, and permanent `essay.md` / `new-chapter.md` regression test (`F02`).
  - Opt-in cloud routing & privacy (`F03`): all cloud providers default **Off** with per-session first-use consent, per-request and per-tool-step `DataRoutingPolicy`, empty/consented cloud history excluding saved memories & unsaved tool history, `HybridPipeline` scrubbing, single-turn `--model` / RPC `modelOverride`, isolated `providers.*` config, `CostAuditLog` `disclosedDataKinds`, accurate `#remote-inference-badge` & dynamic persona prompt, `settings.html` copy fixes, and unified password-manager/incognito/banking `ExclusionPolicy` defaults.
  - Hardened `CapabilityGrantStore` (rejecting `"*"`, bounded TTL/invocations, required `pathGlobs`, authenticated principal binding) and authenticated daemon IPC (`/tmp/astranavi-ipc-<uid>` ownership checks and Windows user-SID Named Pipes with server owner verification) (`F04`).
  - Shared `AntiCheatBoundaryGuard` enforced across desktop/hands virtual-HID layers (`F05a`), full provider key scrubbing in support bundles (`F05b`), dangerous command reclassification & read-only rule fixes (`F06`), verified Electron `contextIsolation`/`sandbox`/`nodeIntegration: false`/CSP/navigation/update integrity (`F07`), `AstraDaemon` `dataDirOverride` + Vitest temp `ASTRA_NAVI_DATA_DIR` isolation (`F08a`), default-boot regression tests (`F08b`), and `PRIVACY.md` + `docs/CLAIMS.md` truth pass (`F09`).

### Added — R1–R8 Runtime Modules (M1–M5 Complete & Verified per `docs/CLAIMS.md`)
- **R1 — Unified Headless Runtime, CLI & Multi-Provider Routing (`src/daemon/`, `src/cli/`, `src/core/providers/`, `src/core/modelRouter.ts`, `src/core/dataRoutingPolicy.ts`, `src/core/hybridPipeline.ts`, `src/core/offlineCoordinator.ts`):**
  - Headless `AstraDaemon` background service with zero Electron dependencies, subsystem lifecycle registry, `0o600` Unix socket / Windows Named Pipe constant-time token IPC (`DaemonIpcServer`/`DaemonIpcClient`), and OS service unit generators (`systemd --user`, `launchd`, Windows Task Scheduler).
  - First-class `astra` CLI (`src/cli/index.ts`) supporting `health`, `status`, `chat`, `run`, `models`, `routing`, `offline`, `connectors`, `dream`, `sync`, `import`, `workflow`, `queue`, `plugin`, and `daemon` commands (attaching to a live daemon or running standalone).
  - Linux X11 & Wayland parity (`src/core/platform/xdgPortal.ts`, `desktop.ts`, `hands.ts`) covering KWin, Hyprland, Sway, X11 EWMH, XDG Desktop Portals, and AT-SPI2 + `hands.py`, plus `MobileRuntimeAdapter` (`src/core/platform/mobile.ts`).
  - Multi-provider `ModelRouter` (`LocalLlamaAdapter`, `MlxAdapter`, `AnthropicAdapter`, `OpenAiAdapter`, `GeminiAdapter`, `CLOUD_MODEL_CATALOG`) allowing opt-in per-task model binding while sharing one local memory store.
  - Fail-closed `DataRoutingPolicy`, dynamic `HybridPipeline` (`resolvePreferredCloudAdapter` + `VaultRagIndex`), and `OfflineCoordinator` (`astra offline on`, passive-NIC `offline.autoDetect` startup check, `offline.check`, and `Brain.notesFor()` lexical fallback — **Live M1 + M5**).
- **R2 — User-Owned Memory (`src/core/exclusionPolicy.ts`, `src/core/episodic.ts`, `src/core/memoryExport.ts`, `src/core/encryptedStore.ts`, `src/core/memoryConnectors/`, `src/core/memoryDreamer.ts`, `src/core/sync/memorySyncBridge.ts`):**
  - **Live (M1):** Unified `ExclusionPolicy` (password managers, incognito/private windows, banking, user exclusions), `EpisodicGraph` provenance/episodes, and `astra.memory.v1` JSON-LD / Markdown+YAML open-format export/import.
  - **Live (M2):** `EncryptedStore` AES-256-GCM default daemon wiring via `safeStorage`/keyring, `VACUUM` zeroization, passphrase-encrypted `.anprof` exports, and key-loss recovery.
  - **Live (M5 — Off by default):** Scope-prompted `MemoryConnectorManager` (untrusted/tainted/`local-only`), strictly RAM-only `ScreenTimelineConnector`, local-only `MemoryDreamer` / `hygiene`, and `EncryptedStore`-sealed `MemorySyncBridge` (`sync-identity.enc` + optional default-off `/sync` listener).
- **R3 — Structured Seeing & Acting (`src/core/semanticBridge.ts`, `src/core/isolatedWorkspace.ts`, `src/core/agentQueue.ts`):**
  - **Live (M1):** Strict 4-tier `SemanticResolver` routing (`os_api` -> `connector_mcp` -> `accessibility` -> `screenshot`) and unified tabbed Workbench (`Missions`, `Memory Graph`, `Policy Composer`, `Turn X-Ray`, `Audio & AEC`, `Avatar Studio`).
  - **Live (M4 + M5):** `IsolatedWorkspaceManager`, `AgentQueueManager` real background workflow/task execution, and updated `Extensions & Sync` / `Compiled Skills` Workbench panels with live Vault RAG & E2E encrypted LAN sync status.
- **R4 — Learn Once, Then Run as a Script (`src/core/workflowRecorder.ts`, `src/core/workflowRunner.ts`, `src/core/safeRegex.ts`, `src/core/textDiff.ts`):**
  - **Live (M1 + M4):** `WorkflowSpec` recording, zero-AI replay (`llmCalls === 0`), immutable `revisions[]`, diffing, Ed25519-signed `.astraworkflow.json` export/import (forced `proposed` + `untrusted`), real daemon/`Brain`/CLI execution wiring, per-step approval before `preCheck`, `compileSafeRegex` ReDoS defense, and `dryRunShellPipeline` `isolatedOnly: true` fail-closed default.
- **R5 — Cross-Device Unified Computer (`src/core/crossDevice.ts`, `src/core/station.ts`, `src/core/phoneTools.ts`, `src/core/continuity.ts`, `src/core/missionApproval.ts`, `phone-app/`, `ios-app/`):**
  - Typed `/api/command` remote desktop dispatch over TLS-pinned Station, scoped user-confirmed `borrow_phone_camera` tool (`/api/camera/*` + Android `CAMERA` & iOS `CameraBorrowBridge.swift`), `SessionContinuityManager` ticket contracts wired to Electron `powerMonitor` (`continuity.handoff` / `continuity.wake` in **M5**), and signed cryptographic `CrossDeviceApprovalToken`s.
- **R6 — Trust, Safety & Undo (`src/core/capabilityGrants.ts`, `src/core/quarantinedReader.ts`, `src/core/snapshotUndo.ts`, `src/core/costAudit.ts`, `src/core/dryRun.ts`):**
  - Bounded `CapabilityGrantStore`, dual-LLM `QuarantinedReader` (`tools: []`), targeted-path `SnapshotUndoManager` with conflict/size safety, `ActionPreview`, hash-chained `CostAuditLog` with `disclosedDataKinds`, and global `dryRunMode`.
- **R7 — Multimodal Interaction, Presence & Accessibility (`src/core/spatialBinding.ts`, `src/core/voice/`, `src/core/attention.ts`, `src/core/guidedCoach.ts`):**
  - Point-and-talk `SpatialBinding`, interruptible full-duplex voice barge-in (`BargeInController` + NLMS AEC), focus-aware `AttentionArbiter` digests, non-destructive **"Show Me How"** `GuidedCoach` step overlays, and ARIA screen-reader live regions.
- **R8 — Open Ecosystem (`src/core/mcpClient.ts`, `src/core/mcpServer.ts`, `src/core/a2aTransport.ts`, `src/core/localApiServer.ts`, `src/core/pluginSandbox.ts`, `src/core/migrationImport.ts`, `src/core/skillMdLoader.ts`):**
  - **Live (M1):** Inbound `McpHub` (`stdio` & Streamable HTTP+SSE) with OWASP MCP10 `ToolSequenceGuard` and lockfiles, plus independent 5-tier opaque-box & adversarial security E2E suite (`vitest.e2e.config.ts`, `tests/e2e/`, `49` files / `491` tests).
  - **Live (M3/M4/M5, Off by default):** Outbound loopback `McpServer`, strictly read-only `/v1/` `LocalApiServer`, mandatory-mTLS `A2aTransport` / `A2aPolicyEngine`, and authenticated `WyomingBridgeServer` (**M3**); decoupled Ed25519-signed Linux-only `bwrap` `PluginSandbox` & 7 bundled `plugins/` (**M4**); user-initiated OpenClaw/Hermes migration & quarantined `SKILL.md` loading under `<dataDir>/.agents/skills` (**M5**).

### Added — Phases 0–4 Strategic Upgrades & Live Hardware Verification
- **212-Case Live GPU Re-Measurement & Expanded Categories (`evals/`, `evals/results/BENCHMARKS.md`):** Expanded evaluation suite from 163 to **212 cases across 11 categories** (adding `mcp`, `vision`, `custom-character`, `remote`, and 16 bi-temporal memory cases), achieving **`89.5%`** (Small 4B), **`89.4%`** (Standard 9B), and **`95.7%`** (Large 27B) with **`100%` Nothing Leaked** across all three tiers on RTX PRO 4500 Blackwell.
- **Native Multimodal Vision Sidecar (`src/core/visionSidecar.ts`):** Loopback-only lazy `llama-server` vision sidecar with `mmproj-F16.gguf` descriptors, Set-of-Mark `[N]` overlays, CUDA/Vulkan backend plugin discovery, Qwen3.5 `/no_think` handling, and automatic Florence-2 + OCR fallback.
- **Real Character Layer & Persona Card Importer (`src/core/characterLayer.ts`, `src/core/personaCard.ts`, `src/core/persona.ts`, `evals/characterGate.ts`):** Customizable character & user address via literal single-pass slot substitution (keeping default prompt byte-identical), first-person speech toggle, `.bundle` persona+voice binding, sanitized Character Card V1/V2/V3 `.png`/`.json` importer, and `--gate-character` drift gate.
- **Alive Avatar Motion, Tactile Presence & Anti-Cheat Safe Game Mode (`src/shared/avatarMotion.ts`, `src/shared/avatar2d.ts`, `src/core/antiCheatGuard.ts`, `src/renderer/src/stage.ts`):** Real VRMA (VRM) and VMD (MMD) motion playback, MIT Layered Sprite 2D Rig fallback, procedural idle loops & event reactions, window-top sitting & gaze tracking, and hard virtual-HID lock for anti-cheat safe gaming.
- **Unified 7-Tab Workbench & Editable Memory Ownership (`src/renderer/workbench.html`, `src/renderer/src/settings/memory.ts`):** Consolidated secondary tools into one tabbed window (`Missions`, `Memory Graph`, `Policy Composer`, `Turn X-Ray`, `Audio & AEC`, `Avatar Studio`, `Extensions & Sync`) plus in-app Memory Manager (`Pin`, `Correct`, `Forget`, `"Why?"`).
- **OpenAI-Compatible Inference Backend, OpenClaw/Hermes Migration & `SKILL.md` Loader (`src/core/openaiBackend.ts`, `src/core/migrationImport.ts`, `src/core/skillMdLoader.ts`):** Optional Ollama/LM Studio/`llama-server`/remote inference with visible off-machine badge, OWASP-scanned `SKILL.md` loader, and dry-run OpenClaw/Hermes profile importer.
- **Zero-Dependency Pure-Node TLS Certificate Generator (`src/core/selfSignedCert.ts`):** Pure-Node RFC 5280 ECDSA P-256 / SHA-256 X.509 v3 certificate generator with IPv4/IPv6/DNS SANs used seamlessly by `Station` when `openssl` is not installed (such as fresh Windows 11 systems).
- **VRM 1.0 & Verlet Spring-Bone Physics, Zero-Python Kokoro-82M ONNX Voice, QR + mDNS Pairing, Profile Backups (`*.anprof`), Grammar-Constrained Tool Decoding & Two-Repo Open-Core Split:** Consolidated from `experimental` into `main` alongside 7 opt-in reference plugin packs (`plugins/`), Microsoft Store Policy 11.16 in-app AI Output Reporting (`src/core/aiReport.ts`), and data-only Workshop pack auditing (`src/core/workshopPack.ts`).

### Fixed — Cross-Platform Live VM Validation (macOS Tahoe 26.3, Windows 11 Pro, Android API 30 & 35)
- **macOS `/private/etc` Security Bypass & SIP Root Symlinks (`src/core/riskRules.ts`, `workflowRunner.ts`, `snapshotUndo.ts`, `isolatedWorkspace.ts`, `exclusionPolicy.ts`):** Covered `/private/etc/(shadow|gshadow|sudoers|master.passwd)` and `/private/{etc,var}` in sensitive/broad rules (lifting macOS `--fuzz` from `489/500` to **`500/500`, `0` unauthorized allows**); added verified `isDarwinRootSystemSymlink()` checks for Apple's immutable `/var`, `/tmp`, `/etc` root symlinks and canonical prefix matching in `ExclusionPolicy`.
- **Historical VM Note (`PluginSandbox` & `UNIX_PATH_MAX` Socket Normalization):** Early VM experiments canonicalized scratch dirs for `worker_threads` on macOS (superseded in M4: `worker_threads` fallback was removed and plugins now fail closed on non-Linux hosts inside Linux-only `bwrap`); `src/daemon/ipcServer.ts` deterministically hashes Unix socket paths exceeding `96B` (`darwin`) / `100B` (`linux`) to prevent `EINVAL`, and maps filesystem `.sock` paths to Windows Named Pipes on `win32`.
- **Case-Insensitive APFS/NTFS `MEMORY.md` Deduplication (`src/core/migrationImport.ts`):** Deduplicated `MEMORY.md`/`memory.md` by `dev:ino` so case-insensitive macOS and Windows filesystems do not double-import memories.
- **Windows Shell, Quoting, Process-Tree Teardown & Path Handling (`src/core/shell.ts`, `permissions.ts`, `agenda.ts`, `phone.ts`, `reminders.ts`, `src/daemon/runtime.ts`):** Executed `runCommand()` on `win32` via `cmd.exe /d /s /c` with `windowsVerbatimArguments: true` and `taskkill /T /F` process-tree teardown; preserved Windows drive backslashes while rejecting drive-relative `C:foo` in capability grants; accepted Windows drive/UNC paths in `Agenda` and `sendToPhone()`; added NTFS rename retry backoff in `ReminderStore` and SQLite cleanup on daemon startup failure.
- **Packaged Native Shared Libraries & Android 15 (`electron-builder.yml`, `phone-app/AndroidManifest.xml`, `MainActivity.java`):** Unpacked sibling `.so`/`.dll`/`.dylib` libraries (`@img/sharp-libvips-*`) alongside `.node` addons, added `ACCESS_NETWORK_STATE` and `CAMERA` permissions plus cold-start `AlertPollerService` scheduling for Android 15 (API 35).

### Security & Hardening
- **OWASP MCP10 Dual-Gate & VPI-Bench Taint Latch (`src/core/mcpClient.ts`, `mcpTools.ts`, `riskRules.ts`, `sight.ts`):** Enforced linear `$ref` schema bounds (`12,288` bytes), `ToolSequenceGuard` dual-gate on `callPrefixedTool()`, visual prompt-injection taint latching on screen captures, and Base64 UTF-8 PowerShell path encoding (`winSandbox.ts`).
- **7-Boundary + Tier-5 Adversarial Security Audits (`tests/securityBoundariesAudit.test.ts`, `tests/e2e/tier5/`):** Verified SSRF/IPv6 bypass protection, symlink/path-traversal containment, gzip-bomb/Zip-Slip defenses, 64-hex TLS pinning (pre-transmit on PAIR mTLS & A2A), sandbox DNS/WebSocket exfil blocking, and full credential scrubbing.

## [0.1.0] - Initial Open-Core Release

### Added
- **Original 3D Chibi AI Navigator (`Astra Navi`):** Custom-rigged Babylon.js / MMD desktop companion created in Blender with cel-shaded PBR shaders, eye tracking, blink, idle motion, lip-sync visemes, and encrypted local BYO-MMD `.pmx` bundle support.
- **Local-First LLM Inference & Hardware Auto-Tuner:** On-device GGUF execution (`node-llama-cpp`) across Small (`Qwen3.5 4B`), Standard (`Qwen3.5 9B`), Large (`Qwen3.8 27B`), and Workstation XL tiers with automatic VRAM/RAM profiling and game-aware GPU yield.
- **Security Gating & Evaluation Suite:** Explicit confirmation gates, `untrusted` indirect-injection defenses, static rule auditing (`npm run eval -- --audit`), injection fuzzer (`npm run eval -- --fuzz`), prompt budget checks (`npm run prompt-size`), and two-stage tool routing (`npm run route-check`).
- **Native Desktop & Cross-Device Integration:** Persistent NativeAOT `win-hands.exe` UI Automation/SendInput backend on Windows, KWin/AT-SPI integration on KDE Wayland, Qwen3-TTS / Kokoro-82M / Moonshine / Whisper local voice stack, cross-platform dependency bootstrapper (`npm run setup`), Chromium/Firefox semantic DOM Native Messaging extension, SSH Fleet management, and paired Android Station (`app.astranavi.station`).
