# Privacy Policy — Astra Navi Desktop & Browser Bridge

_Last updated: 2026-12-02_

**Astra Navi Desktop** is built around a strict **local-first** guarantee: your conversations, memory, screen captures, microphone audio, workflows, SSH keys, and default AI inference remain on your own hardware.

## 1. Zero Telemetry or Cloud Accounts
- **No analytics or crash reporting phone-home:** Astra Navi Desktop contains no telemetry SDKs, usage trackers, ad networks, or automatic crash uploaders.
- **No required cloud accounts or paywalled telemetry:** Neither the Community (open-core) nor the Supporter Edition requires an account or sends conversation content, prompts, or desktop state to the developer.

## 2. Where Local Data Is Stored & Encrypted
On desktop systems, user state is written outside the source/install folder to:
- **Primary data directory:** `~/.local/share/astra-navi/` (or `$XDG_DATA_HOME/astra-navi`, `%USERPROFILE%\.local\share\astra-navi` on Windows)
- **Legacy upgrade fallback:** If an existing install from `~/.local/share/ai-chan/` exists and `astra-navi/` does not, it is read automatically without uploading anything.

Stored artifacts include local configuration (`config.json`), SQLite database (`her.db`), encrypted/local memory and conversation archives (`EncryptedStore` AES-256-GCM at-rest encryption backed by OS keyring or user passphrase), recorded workflows, optional pre-change undo snapshots, optional encrypted BYO-MMD model bundles, and optional local trace/audit logs (`traces.jsonl`, `CostAuditLog`, `ActionLog`).

- **You own and control memory:** You can inspect, edit, pin, export (`astra.memory.v1` JSON-LD / Markdown+YAML), or delete any remembered item anytime (including **Forget Last Turn** and **Forget them all…**).
- **Unified Exclusions (`ExclusionPolicy`):** Per-app, per-URL, and per-folder exclusion rules (plus locked credential/password-manager defaults) prevent excluded content from being indexed or surfaced by connectors, Vault RAG, Screen Watch, Recall, MCP, or local API endpoints.
- **Opt-in transient observations:** Screen Watch, PC Audio buffer, Notification Reading, Webcam Presence, and the Screen Timeline connector are off by default; transient observations stay in volatile RAM unless you explicitly enable local timeline indexing.

## 3. Opt-In External Network Requests & Data Routing Rules
Astra Navi makes outbound requests only when you explicitly trigger or configure the following features:
1. **Model & Runtime Downloads:** Downloading selected open-weight GGUF brains (`Qwen3.5` / `Qwen3.8` / `Gemma 4`), speech models (`Qwen3-TTS`, `Kokoro-82M`, `Moonshine`, `Whisper`, `Silero VAD`), OCR ONNX weights, or optional Python runtime tooling (`uv`) directly from Hugging Face / PyPI / upstream mirrors.
2. **Optional Cloud or LAN Model Providers (`ModelRouter` & OpenAI-Compatible Backend):** If you explicitly configure an API key (Anthropic, OpenAI, Gemini) or a LAN/remote OpenAI-compatible server for specific tasks, a visible off-machine indicator badge is shown and every outbound call is recorded in `CostAuditLog`. `DataRoutingPolicy` hard-locks sensitive paths (`~/finance/**`, `.ssh`, `.gnupg`, `.env`, private keys, password managers) to `local-only` so protected data cannot leave your machine, and `HybridPipeline` scrubs PII/credentials before building any cloud brief.
3. **Public Knowledge Lookups:** Read-only queries to public APIs (`Wikipedia`, `DuckDuckGo Instant Answer`, `Stack Exchange`, `Arch Linux Wiki`, `Hacker News / Algolia`, `Open-Meteo`) when asked a web/weather question (automatically disabled in offline mode).
4. **Optional Configured Search:** User-supplied local SearXNG URL or user-supplied Brave Search API key (`config.json`).
5. **LAN Station, E2E Peer Sync, Camera Borrow & SSH Fleet (User-Paired Only):** TLS-encrypted Station traffic on your local network/Tailscale with user-paired devices pinned to full 64-hex certificate fingerprints (including user-confirmed scoped `borrow_phone_camera` captures), E2E encrypted CRDT memory sync using keys you hold (`MemorySyncBridge`), and SSH connections strictly to user-enrolled host keys under `fleet/`.
6. **Optional Inter-Person A2A & MCP (`A2aPolicyEngine`, `McpServer`, `LocalApiServer`):** Disabled or loopback-only by default. Outbound `McpServer` and `/v1/` `LocalApiServer` bind solely to `127.0.0.1`/`::1` with Bearer token authentication and filter out excluded/tainted records. Opt-in A2A peer communication obeys declarative trust tiers and disclosure rules (e.g., `free_busy_only` calendar slot negotiation without sharing event titles or notes).
7. **Untrusted Input Protection:** Pages, emails, files, MCP responses, and notifications fetched from outside are isolated via indirect prompt-injection guards (`QuarantinedReader`, OWASP MCP10 `ToolSequenceGuard`), and sensitive actions require explicit confirmation.

## 4. Browser Bridge WebExtension (`browser-bridge`)
- The Astra Navi Browser Bridge extension (`app.astranavi.dom_bridge`) communicates **solely over local stdio Native Messaging** with the Astra Navi Desktop app running on the same computer.
- It **does not** open external HTTP connections, transmit browsing history to any remote server, inject advertisements, or collect analytics, and refuses private-browsing (`incognito`) tabs.
- DOM snapshots and safe clicks/text entry happen only when the desktop app explicitly requests active-tab inspection or user-approved form actions.

## 5. Redacted Support Bundles & In-App AI Output Reports
If you use **Settings -> Her mind -> Export Support Bundle (Redacted)** or **Report AI Output** to share diagnostics for troubleshooting:
- Conversation transcripts, long-term memory, journal entries, Brave/SearXNG/cloud API keys, passwords, Station usernames, SSH hostnames, email addresses, IPv4/IPv6 addresses, URL query strings, PEM/SSH keys, and local usernames/home paths are **excluded or scrubbed before the file is saved**.
- Support bundles and AI output reports are written strictly locally (`0o600` permissions on POSIX) for you to inspect before choosing whether to share them.

## 6. Contact & Security Reporting
For privacy questions or security vulnerability reports, open a private GitHub Security Advisory per [`SECURITY.md`](SECURITY.md).
