# Privacy Policy — Astra Navi Desktop & Browser Bridge

_Last updated: 2026-12-03_

**Astra Navi Desktop** is built around a **local-first** guarantee: your conversations, memory, screen captures, microphone audio, workflows, SSH keys, and default AI inference remain on your own hardware by default, leaving your machine only when you explicitly opt into external providers, web lookups, or paired device features.

## 1. Zero Telemetry or Cloud Accounts
- **No analytics or crash reporting phone-home:** Astra Navi Desktop contains no telemetry SDKs, usage trackers, ad networks, or automatic crash uploaders.
- **No required cloud accounts or paywalled telemetry:** Neither the Community (open-core) nor the Supporter Edition requires an account or sends conversation content, prompts, or desktop state to the developer.

## 2. Where Local Data Is Stored & Protected
On desktop systems, user state is written outside the source/install folder to:
- **Primary data directory:** `~/.local/share/astra-navi/` (or `$XDG_DATA_HOME/astra-navi`, `%USERPROFILE%\.local\share\astra-navi` on Windows, or an explicit `ASTRA_NAVI_DATA_DIR` / `dataDirOverride` path)
- **Legacy upgrade fallback:** If an existing install from `~/.local/share/ai-chan/` exists and `astra-navi/` does not, it is read automatically without uploading anything.

Stored artifacts include local configuration (`config.json`), SQLite database (`her.db`), local memory (`memory.json`) and conversation archives (stored locally with `0o600` POSIX file permissions in M1; default `EncryptedStore` AES-256-GCM at-rest encryption wired via OS keyring/`safeStorage`, `VACUUM` zeroization, and passphrase-encrypted `.anprof` backups with key-loss recovery are **planned (M2)**), recorded workflows, bounded targeted pre-change undo snapshots, optional encrypted BYO-MMD model bundles, and optional local trace/audit logs (`traces.jsonl`, `CostAuditLog`, `ActionLog`).

- **You own and control memory:** You can inspect, edit, pin, export (`astra.memory.v1` JSON-LD / Markdown+YAML), or delete any remembered item anytime (including **Forget Last Turn** and **Forget them all…**).
- **Unified Exclusions (`ExclusionPolicy`):** Locked defaults (canonical password managers including `KeePass`, `KeePassXC`, `1Password`, `Bitwarden`, `LastPass`, `Dashlane`, `Enpass`, `NordPass`, `ProtonPass`, `KWallet`, and `Seahorse`; private/incognito browser windows; and banking sites) plus user per-app, per-URL, and per-folder exclusion rules filter `ScreenWatch`, `NoticeWatch`, `MemoryStore`, `Recall`, `DataRoutingPolicy`, and off-machine routing in M1. Integration with `MemoryConnectorManager` (**planned (M5)**), outbound `McpServer` (**planned (M3)**), and `LocalApiServer` (**planned (M3)**) is scheduled for later milestones.
- **Opt-in transient observations (volatile RAM only):** `ScreenWatch`, PC Audio buffer (`ShipEars`), and `NoticeWatch` are off by default and stay strictly in volatile RAM in M1 (never written to disk). Opt-in strictly RAM-only `ScreenTimelineConnector` and `Webcam Presence` daemon integration are **planned (M5)** (`ScreenTimelineConnector.recordActivity` is unwired/disabled in M1).

## 3. Third-Party Cloud Processing, Consent & Opt-In External Requests
Astra Navi makes outbound requests only when you explicitly trigger or configure the following features:

1. **Model & Runtime Downloads:** Explicitly user-triggered downloads of open-weight GGUF brains (`Qwen3.5` / `Gemma 4`), speech models (`Qwen3-TTS`, `Kokoro-82M`, `Moonshine`, `Whisper`, `Silero VAD`), OCR ONNX weights, or optional Python runtime tooling (`uv`) directly from Hugging Face / PyPI / upstream mirrors, verified by SHA-256 checksums.
2. **Third-Party Cloud & LAN Model Providers (`ModelRouter` & `OpenAiCompatibleSession`):**
   - **Default Off & Configuration Surfaces:** All cloud providers (`openai`, `anthropic`, `gemini`) and `OpenAiCompatibleSession` endpoints default to **Off**. **Settings -> Mind** configures `local` and `OpenAI-compatible` endpoints (`inference.*`); direct cloud provider keys (`providers.{openai,anthropic,gemini}`) and per-task `routing.bindings` are configured via `config.json` or the `astra models bind` CLI. Each provider reads its own `apiKey` and `baseUrl` strictly from its own config block without falling back to `inference.*`.
   - **Per-Session First-Use Consent:** Before any session sends data off-machine, Astra Navi requires explicit per-session first-use consent (`"Send prompt to off-machine model?"` in desktop/interactive sessions, `--consent-remote` in headless CLI, or `cloudConsent: true` over authenticated daemon RPC).
   - **What Leaves Your Machine & Third-Party Privacy Terms:** When you consent, only the active turn's prompt, non-excluded tool results, and any explicitly consented scrubbed history are sent **directly** from your computer to the configured third-party provider or LAN endpoint (Anthropic, OpenAI, Google Gemini, or your chosen OpenAI-compatible server). Outgoing data is governed by that provider's privacy policy and terms; Astra Navi's developer never proxies, logs, or receives your prompts.
   - **Saved Memory Exclusion, Per-Step Policy & Scrubbing:** Saved personal memories (`<memories>`) and unsaved local tool history are **excluded** from cloud uploads, and switching a local session to a cloud target starts with an empty/consented history. `DataRoutingPolicy` + `ExclusionPolicy` evaluate **every provider request and every step of the tool loop** (hard-locking sensitive paths such as `~/finance/**`, `.ssh`, `.gnupg`, `.env`, private keys, password managers, incognito/private windows, and banking sites to `local-only` and aborting before network transmission if discovered mid-loop). Outgoing payloads are scrubbed through `HybridPipeline` (`scrubTextForCloud`).
   - **Visibility & Audit:** Whenever an effective route leaves your machine (via `inference`, `ModelRouter` `routing.bindings`, or single-turn `--model` / `modelOverride`), the companion UI displays the `#remote-inference-badge`, the active persona prompt switches to an explicit off-machine notice, and `CostAuditLog` records provider, model, locality, and actual `disclosedDataKinds`.
3. **Public Knowledge Lookups:** Read-only queries to public APIs (`Wikipedia`, `DuckDuckGo Instant Answer`, `Stack Exchange`, `Arch Linux Wiki`, `Hacker News / Algolia`, `Open-Meteo`) when asked a web/weather question (automatically disabled in offline mode).
4. **Optional Configured Search:** User-supplied local SearXNG URL or user-supplied Brave Search API key (`config.json`).
5. **LAN Station, Camera Borrow & SSH Fleet (User-Paired Only):** TLS-encrypted Station traffic on your local network/Tailscale with user-paired devices pinned to full 64-hex certificate fingerprints (including user-confirmed scoped `borrow_phone_camera` captures), and SSH connections strictly to user-enrolled host keys under `fleet/`. E2E encrypted CRDT memory sync (`MemorySyncBridge`) is **planned (M5)** (unwired in M1).
6. **Optional MCP, Local API, A2A & Wyoming:** Inbound `McpHub` (user-configured external MCP servers) is opt-in and live in M1 with OWASP MCP10 `ToolSequenceGuard` and schema lockfiles. Outbound `McpServer`, strictly read-only `/v1/` `LocalApiServer`, mTLS `A2aTransport` / `A2aPolicyEngine` (e.g., `free_busy_only` calendar slot negotiation), and authenticated `WyomingBridgeServer` are **planned (M3)** and remain disabled/unwired in M1.
7. **Untrusted Input Protection:** Pages, files, MCP responses, and notifications fetched from outside are isolated via indirect prompt-injection guards (`QuarantinedReader`, OWASP MCP10 `ToolSequenceGuard`), and sensitive actions require explicit confirmation.

## 4. Data Belonging to Other People (Connectors & Shared Inputs)
- **Planned Memory Connectors — Planned (M5) (Off & Unwired in M1):** When `MemoryConnectorManager` (`email`, `chat`, `browserHistory`, `calendar`, `transcripts`, `files`, and strictly RAM-only `screenTimeline`) ships in M5—each **Off by default**, enabled individually with an explicit scope prompt, and ingesting user-supplied export files rather than live OS/app databases—email, chat, calendar, and meeting transcript exports will contain **personal data belonging to other people** (such as senders, recipients, attendees, and conversation participants).
- **Connector Protections:** Connector-ingested content is treated as untrusted prompt-injection input (`outside_tainted`), never auto-injected into the system prompt, hard-locked to `local-only` inference (blocked from leaving your machine to cloud providers), filtered by `ExclusionPolicy`, and inspectable or deletable at any time. You are responsible for ensuring you have lawful authority and any required notice/consent before indexing communications involving other people.
- **Active M1 Shared-Data Surfaces:** When explicitly enabled in M1, `NoticeWatch` (desktop notifications, RAM-only), `ShipEars` (PC audio buffer including voice/video calls, RAM-only), and `Agenda` (local/dropped `.ics` calendars) may process names, messages, or utterances from other people. All three remain strictly local by default and obey exclusion/skip-app rules.

## 5. Browser Bridge WebExtension (`browser-bridge`)
- The Astra Navi Browser Bridge extension (`app.astranavi.dom_bridge`) communicates **solely over local stdio Native Messaging** with the Astra Navi Desktop app running on the same computer.
- It **does not** open external HTTP connections, transmit browsing history to any remote server, inject advertisements, or collect analytics, and refuses private-browsing (`incognito`) tabs.
- DOM snapshots and safe clicks/text entry happen only when the desktop app explicitly requests active-tab inspection or user-approved form actions.

## 6. Redacted Support Bundles & In-App AI Output Reports
If you use **Settings -> Her mind -> Export Support Bundle (Redacted)** or **Report AI Output** to share diagnostics for troubleshooting:
- Conversation transcripts, long-term memory, journal entries, Brave/SearXNG/cloud API keys (`providers.*`, `inference.apiKey`, `search.braveApiKey`), short/numeric secrets, custom endpoint URLs, Station usernames, SSH hostnames, email addresses, IPv4/IPv6 addresses, URL query strings, PEM/SSH keys, and local usernames/home paths are **excluded or scrubbed before the file is saved**.
- Support bundles and AI output reports are written strictly locally (`0o600` permissions on POSIX) for you to inspect before choosing whether to share them.

## 7. Contact & Security Reporting
For privacy questions or security vulnerability reports, open a private GitHub Security Advisory per [`SECURITY.md`](SECURITY.md).
