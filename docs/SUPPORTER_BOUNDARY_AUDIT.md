# Supporter Edition Open-Core Boundary Alignment Audit

- **Audit Date:** 2026-11-30
- **Audited Companion Repo:** `/home/brandon/Projects/astra-navi-supporter` (branch `experimental` @ `40e7f78`, read-only audit, `git status` clean)
- **Public Runtime Repo:** `astra-navi-desktop` (branch `experimental`)
- **Overlay Verification:** `npm run verify` in `astra-navi-supporter` -> **PASS** (`3` PMX variants, `1` 2D layered-sprite fallback rig with `11` RGBA sprites, `7` synthetic voices, Blender source rig, `10` Steam/itch assets, `8` 1920×1080 screenshots, trailer, localized store copy, and publish planner).

---

## 1. Executive Verdict

**PASS — Clean Open-Core vs. Supporter Boundary Confirmed.**

1. **Zero Runtime Code Overrides or DRM:** `/home/brandon/Projects/astra-navi-supporter/overlay/` contains **only** visual/voice asset files (`overlay/assets/models/variants/`, `overlay/assets/avatar2d/astral-midnight/`, `overlay/assets/voice/`). There are zero files under `overlay/src/`, zero license-key validators, zero feature-paywall booleans, and zero overrides of `astra-navi-desktop` runtime code.
2. **Zero Empty/Unverified LoRA Placeholders:** `overlay/assets/lora/` remains absent and gated by `scripts/verify-overlay.ts` until a checkpoint clears regression evals.
3. **100% Free Core Capabilities Preserved:** `src/shared/edition.ts` enforces `coreRuntime: true`, `securityGating: true`, `defaultAstraAvatar: true`, `byoMmdImport: true`, `offlineEvalSuite: true`, `localLoraTrainer: true`, and `mobileStation: true` identically for both `"community"` and `"supporter"` builds (`tests/editionSplit.test.ts`).

---

## 2. Open-Core vs. Supporter Boundary Matrix

| Capability Domain | `astra-navi-desktop` (Community / MIT Free) | `astra-navi-supporter` (Private Asset Overlay) | Status |
| --- | --- | --- | --- |
| **Custom Avatar & Modding** (`.vrm` 1.0/0.x, `.pmx`/`.pmd`, `.glb`/`.gltf` fallback, open 2D layered-sprite `rig.json`) | 100% Free & Open | Ships 3 official PMX palette variants (`astral-midnight`, `sakura-nebula`, `solar-dawn`) + 1 Supporter 2D fallback rig using the exact open MIT `LayeredSpriteRigManifest` v1 schema | Verified |
| **Tactile Embodied Presence** (window-top/taskbar sitting, eye->head->spine gaze, head-pat/poke, wind physics, FFT music sway, `15/30/60` FPS cap) | 100% Free & Open | Zero gating or overrides | Verified |
| **Security Moat** (permission gates, grammar guard, OWASP MCP lockfile/hygiene, VPI taint latch, ReFS CoW staging, offline `--audit` / `--fuzz`) | 100% Free & Open | Zero gating or overrides | Verified |
| **Inference & GPU Parity** (DXGI LUID VRAM, Linux sysfs VRAM, Vulkan FA preflight, native llama.cpp MTP, MoE CPU offload, local LoRA training) | 100% Free & Open | Zero gating; optional pre-tuned LoRA overlay withheld unless eval-verified | Verified |
| **Agent Migration & Interop** (OpenClaw/Hermes migration, `SKILL.md` loader, MCP client, LAN A2A/PAIR, Wyoming satellites, Mobile Station runtime) | 100% Free & Open | Convenience packaging only (prebuilt Android APK & Browser Bridge bundle) | Verified |
| **Anti-Cheat Safe Game Mode & Read-Only Telemetry** (`gameWatch.ts`, `antiCheatGuard.ts`, hard virtual-HID lock, opt-in Core-0 helper pinning, Monitor-2 / Mobile Station HUD routing, `plugins/lan-game-copilot/`) | 100% Free & Open | Zero gating or overrides | Verified |
| **Voices & Store Distribution** | 3 bundled core voices (`aria`, `bright`, `perky`) + DIY builds | +7 synthetic overlay voices (`lively`, `lumi`, `melody`, `nova`, `stella`, `sweet`, `vega`), signed installers, Steam/itch store updates | Verified |

---

## 3. Non-Blocking Alignment Notes (For Next Storefront Refresh)

These observations do **not** breach the open-core boundary and required no mutation to `/home/brandon/Projects/astra-navi-supporter` during this read-only audit:

1. **Storefront Comparison Copy (`store/STORE_COPY.md`, `.ja.md`, `.zh-CN.md`):** Before cutting the next post-v1 store refresh, expand the Community-vs-Supporter comparison table to explicitly list `.glb`/`.gltf` + open 2D layered-sprite modding, MTP/MoE inference, OpenClaw/Hermes migration + `SKILL.md`, OWASP MCP hardening, and Anti-Cheat Safe Game Mode + Read-Only Official Telemetry as included 100% free in Community Edition.
2. **Legacy Variant Manifest Author Field (`overlay/assets/models/variants/*/manifest.json`):** All three variant manifests still carry `"author": "AI-chan Desktop Contributors"`; update to `"Astra Navi Contributors"` during the next variant rebuild pass.
3. **2D Supporter Rig Schema Compatibility:** `overlay/assets/avatar2d/astral-midnight/rig.json` cleanly matches `LayeredSpriteRigManifestSchema` (`version: 1`, relative RGBA PNG sprite assets, zero remote URLs or path traversal) and works seamlessly with `Canvas2DAvatarRenderer` and `Stage.load2DSpriteRig()`.
