# Astra Navi WebAssembly Plugin SDK (WASI 0.2 & WASI 0.3)

Astra Navi executes cross-platform WebAssembly plugins (`"runtime": "wasm"`) inside a fail-closed **Wasmtime** sandbox across Linux, Windows, and macOS with **zero ambient authority** (CLM-82).

---

## 1. Quick Start (`scripts/create-wasm-plugin.mjs`)

Scaffold a new fail-closed WASM plugin starter (targeting `wit/astra-plugin.wit` and Astra's `PluginManifestSchema`):

```bash
# Minimal runnable WAT + pre-assembled plugin.wasm (WASI 0.3)
node scripts/create-wasm-plugin.mjs --name my-echo --wasi 0.3 --lang wat --out ./my-echo

# Rust Component Model template (Cargo.toml + src/lib.rs + src/main.rs, WASI 0.3)
node scripts/create-wasm-plugin.mjs --name my-rust-tool --wasi 0.3 --lang rust --out ./my-rust-tool

# TypeScript Component Model template (jco / componentize-js, WASI 0.2)
node scripts/create-wasm-plugin.mjs --name my-ts-tool --wasi 0.2 --lang ts --out ./my-ts-tool
```

### CLI Options
| Flag | Required | Values / Default | Notes |
| --- | --- | --- | --- |
| `--name <slug>` | Yes | `/^[a-z0-9][a-z0-9._-]{1,63}$/` | Rejects path traversal (`..`, `/`, `\`, `:`), uppercase, control chars, and Windows reserved device names fail-closed. |
| `--wasi <ver>` | No | `0.2` \| `0.3` (default `0.3`) | Writes `"wasiTarget": "wasi-0.2"` or `"wasi-0.3"` into `manifest.json`. |
| `--lang <lang>` | No | `wat` \| `rust` \| `ts` (default `rust`) | Generates starter source + `wit/astra-plugin.wit` + `manifest.json` + `README.md`. |
| `--out <dir>` | No | Default `./<slug>` | Refuses overwriting a non-empty directory unless `--force` is passed. |
| `--author <name>` | No | Default `"Community Developer"` | Embedded in `manifest.json`. |
| `--force` | No | Flag | Permits writing into an existing non-empty directory. |

Every generated `manifest.json` is fail-closed by default: `"defaultEnabled": false`, `"runtime": "wasm"`, `"permissions": ["register_tool"]`, `"wasmMaxMemoryMb": 64`, and bundled `evalCases` proving `handsOff` blocks execution.

---

## 2. Cross-Platform `wasmtime` Locator (`src/core/wasmtimeLocator.ts`)

`locateWasmtime()` discovers and verifies `wasmtime` (`wasmtime.exe` on Windows) across `linux`, `win32`, and `darwin` without shell interpolation (`execFile` only, scrubbed environment, UNC/relative paths rejected fail-closed):

### Search Order
1. **Explicit configured path:** `options.explicitPath` or `ASTRA_NAVI_WASMTIME_BIN`. If configured and invalid or missing, fails closed without silently falling back to `PATH`.
2. **Bundled app binary:** `<bundledAppDir>/bin/wasmtime(.exe)`, `<bundledAppDir>/wasmtime/<platform>-<arch>/wasmtime(.exe)`, or `<bundledAppDir>/wasmtime/wasmtime(.exe)`.
3. **User-local Wasmtime home:** `~/.wasmtime/bin/wasmtime` (`%USERPROFILE%\.wasmtime\bin\wasmtime.exe` on Windows).
4. **System `PATH`:** Absolute, non-UNC directory entries scanned cleanly without invoking a shell.

### Version & Capability Classification
| Wasmtime Version | `wasi02Supported` | `wasi03Supported` | `wasi03DefaultEnabled` | `capabilityTier` |
| --- | --- | --- | --- | --- |
| `< 24.0.0` | `false` | `false` | `false` | `"unsupported"` |
| `24.0.0 – 41.x` | `true` | `false` | `false` | `"wasi-0.2"` |
| `42.0.0 – 45.x` | `true` | `true` | `false` | `"wasi-0.3"` |
| `>= 46.0.0` (recommended) | `true` | `true` | `true` | `"wasi-0.3"` |

### Binary Checksum Verification & Zero Hidden Downloads
- `computeBinarySha256(filePath)` streams the binary and returns its canonical lowercase 64-hex SHA-256 digest.
- `verifyBinarySha256(filePath, expectedSha256)` validates the digest in constant time (`crypto.timingSafeEqual`). Pass `expectedSha256` or `checksumManifest` to `locateWasmtime()` to fail closed on any binary mismatch.
- `getWasmtimeInstallGuidance(platform)` returns truthful, copy-pasteable per-OS install/upgrade commands (`curl https://wasmtime.dev/install.sh -sSf | bash` on Linux, `brew install wasmtime` on macOS, `winget install BytecodeAlliance.Wasmtime` on Windows). **Astra never downloads Wasmtime silently in the background (`autoDownloadSupported: false`).**

---

## 3. WASI `0.2` vs `0.3` & WIT Contract (`wit/astra-plugin.wit`)

Both WASI targets share package `astra:plugin@0.3.0` and Astra's structured `astra-wasm-v1` NDJSON stdio hostcall framing (`examples/wasm-plugin/src/main.rs`):

| Target | Manifest `wasiTarget` | WIT World | Wasmtime Flags | Model |
| --- | --- | --- | --- | --- |
| **WASI 0.2** | `"wasi-0.2"` | `astra-plugin-wasi02` (`handler-sync`, `host-http-sync`) | `-S p3=n -W component-model=y -W component-model-async=n` | Stable synchronous `wasm32-wasip2` components |
| **WASI 0.3** | `"wasi-0.3"` (default) | `astra-plugin` (`handler`, `host-http`) | `-S p3=y -W component-model=y -W component-model-async=y` | Component Model async components |

In **both** modes, raw WASI capabilities remain unconditionally disabled:
- `-C cache=n` (no cross-plugin host cache writes)
- `-S inherit-env=n -S inherit-network=n -S allow-ip-name-lookup=n`
- `-S tcp=n -S udp=n -S http=n -S tls=n -S nn=n -S config=n -S keyvalue=n`
- Deterministic R-2 governor bounds: `-W fuel=N`, `-W max-memory-size=min(manifest, governor)`, `-W trap-on-grow-failure=y`, `-W max-wasm-stack=...`, `-W max-instances=32`, `-W max-tables=32`, `-W max-memories=8`, `-W timeout=Nms`, plus strict host stdout/stderr byte caps.

---

## 4. Host-Mediated Capabilities (Zero Ambient Authority)

All privileged capabilities are mediated by Astra's host process and gated strictly on `manifest.json` `"permissions"`:

1. **Read-Only Virtual File System (`"read_workspace"` — 0 `--dir` Preopens):**
   - `host_vfs_read`, `host_vfs_list`, `host_vfs_stat` (`src/core/wasmPluginVfs.ts`).
   - Passes **zero** WASI `--dir` preopens to Wasmtime (eliminating shadow directory copies and Windows NTFS `chmod` gaps).
   - Read-only by construction (no write/create/unlink hostcalls exist), walks every path component with `lstat` + `openNoFollow` to reject symlinks/NTFS junctions, and unconditionally refuses `.git`, `.env*`, credential/key files, `privateDirs`, and `ExclusionPolicy` matches.
   - Only `"write_workspace"` mounts a canonicalized, exclusion-checked `/workspace` preopen.
2. **Sealed Per-Plugin KV Store (`"kv"`):**
   - `host_kv_get`, `host_kv_set`, `host_kv_delete`, `host_kv_list` (`src/core/wasmPluginKv.ts`).
   - Persisted strictly through `EncryptedStore` (`SealedDocument` at `wasm-plugin-kv.<32hex>.enc`) using AES-256-GCM authenticated ciphertext and durable atomic writes — **zero plaintext on disk**, fails closed if `EncryptedStore` is locked or absent.
   - Scoped strictly per canonical `pluginId` with strict key/value/total-byte/op quotas (max 256 keys, 16 KiB/value, 256 KiB total).
3. **Local-Only Embeddings (`"embed"`):**
   - `host_embed` backed by Astra's `LocalEmbedder` (`src/core/wasmPluginHost.ts`).
   - Strictly local-only: **never triggers Hugging Face or remote model downloads** (fails closed if the local model is not already on disk). Bounded by per-run call, batch (`16`), and text-length (`1200` chars) caps.
4. **DNS-Pinned Mediated HTTP & WebSocket (`"connect_mcp"` / `"read_web"`):**
   - `host_http` and `host_ws_open` / `host_ws_send` / `host_ws_recv` / `host_ws_close` / `host_ws_exchange` (`src/core/wasmPluginWs.ts`).
   - Enforces `judgeResolvedPluginDestination`: manifest host allowlist, DNS-pinned IP validation, private/LAN IP & IPv4-mapped IPv6 & link-local/cloud metadata SSRF blocks, reserved Astra loopback port protection, redirect refusal, offline `holdRemote` blocks, max **1** concurrent open WebSocket per run, strict byte/timeout caps, and `withoutSecrets()` scrubbing on every returned payload.

---

## 5. Trust Tiers, Local `dev-unsigned` Pinning & Community Ed25519 Keys

Astra enforces three fail-closed trust tiers for WASM plugins (`src/core/communityPublisherKeys.ts`, `src/shared/wasmCommunityIpc.ts`):

| Trust Tier | Verification | Mutating Origin | Capabilities |
| --- | --- | --- | --- |
| **`first-party`** | Bundled Astra Ed25519 release key (`manifest.sig`) + `sha256` | Release build | Manifest-declared scopes |
| **`community-publisher`** | User-enrolled Ed25519 SPKI public key (`manifest.sig`) + `sha256` | **PC-local only** (`"pc-local"`) | Manifest-declared scopes (strictly **`wasm-only`** — never authorizes native JS plugins) |
| **`dev-unsigned`** | Exact constant-time SHA-256 pin on **both** `plugin.wasm` (`entrySha256`) and `manifest.json` (`manifestSha256`) | **PC-local only** (`"pc-local"`) | **Network & secrets hard-locked:** `["network", "secrets", "host_http", "host_ws"]` unconditionally refused |

### Local Developer Quarantine (`dev-unsigned`)
1. Compute both SHA-256 digests:
   ```bash
   sha256sum plugin.wasm manifest.json
   ```
2. Pin `pluginId`, `entrySha256`, and `manifestSha256` from your PC-local Settings -> Advanced -> Add-ons & connections UI (or daemon RPC `plugins.devUnsigned.pin` with `callerOrigin: "pc-local"`).
3. Any 1-byte modification to `plugin.wasm` or `manifest.json` immediately invalidates the pin until explicitly re-pinned. Attempting to declare `read_web`, `connect_mcp`, `mcpServer`, `endpointHost`, `network`, `hosts`, `secrets`, `env`, `http`, or `ws` fails closed with `DEV_UNSIGNED_CAPABILITY_LOCKED`.

### Community Publisher Ed25519 Enrollment & Revocation
1. Generate an Ed25519 keypair (keep `publisher-private.pem` offline and out of git):
   ```bash
   openssl genpkey -algorithm ED25519 -out publisher-private.pem
   openssl pkey -in publisher-private.pem -pubout -out publisher-public.pem
   ```
2. Sign canonical sorted-JSON `manifest.json` into `manifest.sig`:
   ```bash
   node scripts/sign-plugins.ts \
     --plugins-dir /path/to/plugins-parent \
     --key-file publisher-private.pem \
     --public-key-file publisher-public.pem
   ```
3. Enroll `publisher-public.pem` strictly from PC-local UI/CLI (`plugins.communityKeys.add`). Remote/phone/station/MCP/plugin callers are refused fail-closed (`PC_LOCAL_ONLY`).
4. Optional guardrails: restrict a key to explicit `allowedPluginIds` and set an ISO-8601 `expiresAt`.
5. Revoking (`plugins.communityKeys.revoke`) or removing (`plugins.communityKeys.remove`) a key takes effect immediately on the next plugin load/execution; keys are sealed at rest in `community-publisher-keys.enc` via `EncryptedStore`.
