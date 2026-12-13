# Staged Cross-OS WebAssembly v2 Flagship Companion Ports (`P5-5`)

This staging directory contains the cross-OS **WASI 0.2 (`wasm32-wasip2`)** Rust ports of Astra Navi's three flagship companion plugins, built to run identically across **Linux, Windows, and macOS** inside `astra-wasm-host` / Wasmtime with **zero raw `--dir` preopens**, **zero ambient authority**, and **strict fail-closed manifests (`defaultEnabled: false`)**.

> **Important:** `plugins/**` is intentionally untouched (**0 bytes diff**) so all 7 currently shipped Ed25519-signed plugins remain `7/7 PASS` (`npm run verify:plugins`) until the release owner's single coordinated offline Ed25519 release signing pass.

## Staged Flagship Plugins

| Plugin ID | WASI Target | Memory Cap | Key v2 Capabilities & Security Guarantees |
| --- | --- | --- | --- |
| `lan-game-copilot` | `wasi-0.2` | `32 MiB` | Cross-OS RO VFS journals (Elite Dangerous `Status.json` & `Journal.*.log`, RimWorld, Factorio, Minecraft, CS2/Dota 2 GSI, Sim-racing), host-mediated loopback HTTP (`127.0.0.1:8111` War Thunder & local GSI), sealed `kv` persistent match timers & HUD notes. **Anti-Cheat Safe:** zero memory reads, zero DLL injection, zero HID synthesis. |
| `homelab-ops` | `wasi-0.2` | `32 MiB` | Real Proxmox VE REST API (`/api2/json/nodes/*/status`, `/qemu`, `/lxc`, `/storage`) via **secret-origin-bound `PVEAPIToken`**, Docker/Kubernetes/Home Assistant health summaries via mediated `host_http`/`host_ws`, SMART/ZFS/Btrfs/UPS parsers, and shell-free approval-gated `homelab.service_restart` validated against `SAFE_UNIT_RE` + `isPrivateLanHost` + `handsOff`. |
| `creative-pipeline` | `wasi-0.2` | `48 MiB` | Replaces legacy `RENDER_QUEUE_UNAVAILABLE` stub with real Blender loopback HTTP/log progress, UE5 Cook & UBT RO VFS log tailer, ComfyUI loopback `/queue` + `/history` + `/ws` progress, OBS WebSocket v5 status + approval-gated scene switch (`plugin:creative.obs_scene_switch`), and zero-preopen mediated `host_vfs_write` render-job manifests. |

## Build, Verify & Live `wasmtime` Smoke Commands

```bash
# Compile all 3 Rust wasm32-wasip2 Component Model binaries and sync manifest.json SHA-256 digests:
node scripts/build-wasm-plugins-v2.mjs --build

# Verify Component Model headers, fail-closed manifests, and SHA-256 integrity:
node scripts/build-wasm-plugins-v2.mjs --check

# Execute live zero-preopen Wasmtime 51.0.1 smoke checks across all 3 plugins:
node scripts/build-wasm-plugins-v2.mjs --smoke

# Print the dry-run promotion & offline Ed25519 signing guide (0 bytes modified in plugins/):
node scripts/build-wasm-plugins-v2.mjs --dry-run-promote
```

## Coordinated Offline Ed25519 Promotion Checklist (For Release Maintainer)

1. Run `node scripts/build-wasm-plugins-v2.mjs --check --smoke` and confirm all Vitest + offline tests pass.
2. Copy the verified `manifest.json` and `plugin.wasm` for each staged port into `plugins/<id>/`:
   - `wasm-plugins-v2/lan-game-copilot/{manifest.json,plugin.wasm}` -> `plugins/lan-game-copilot/`
   - `wasm-plugins-v2/homelab-ops/{manifest.json,plugin.wasm}` -> `plugins/homelab-ops/`
   - `wasm-plugins-v2/creative-pipeline/{manifest.json,plugin.wasm}` -> `plugins/creative-pipeline/`
3. Sign canonical manifests offline using Astra Navi's Ed25519 release signing key (kept strictly offline and out of git):
   ```bash
   node scripts/sign-plugins.ts --key-file /secure/offline/astra-release-ed25519.pem
   ```
4. Verify all 7 bundled signatures, SHA-256 hashes, and bundled policy eval cases pass:
   ```bash
   npm run verify:plugins
   ```
