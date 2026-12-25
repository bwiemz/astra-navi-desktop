# Notice & Attribution

## Codebase & Bundled Character License

- **Core Codebase & Evaluation Suite:** Licensed under the **MIT License** ([LICENSE](LICENSE)). Open-core, local-first, and independent.
- **Bundled Original 3D Character (`Astra Navi`):** Compiled model and textures located in [`assets/models/ai-navigator/`](assets/models/ai-navigator/LICENSE.txt), and still pictures rendered from it in `assets/models/ai-navigator-pictures/` under the same license file, excluded from the MIT code license under an **All-Rights-Reserved Bundled-App Asset License** (unmodified redistribution permitted solely as the default bundled character inside Astra Navi Desktop; the source `.blend` rig is not part of this repository).

## Bring-Your-Own VRM, MMD & 2D Sprite Models

`.gitignore` blocks arbitrary third-party character model binaries (`.pmx`, `.pmd`, `.fbx`, `.vrm`, `.aichan`, `.astranavi`, `.bpmx`) and source `.blend` rigs from being committed to this repository while explicitly allowing the compiled default `assets/models/ai-navigator/ai-navigator.pmx`.

Users may supply any `.vrm` (VRM 1.0 / 0.x), `.pmx` MMD model, or open MIT Layered Sprite 2D rig (`src/shared/avatar2d.ts`) they are permitted to use and import it locally (drag-and-drop, `Import character model…` in the tray, or `npm run import-model`). Importing a `.pmx` packs the user-supplied model and its textures into one authenticated, encrypted local bundle in that user's data folder (`~/.local/share/astra-navi/`, with automatic fallback for existing `~/.local/share/ai-chan/` installs):

- **Per-machine key derivation:** Derived from a random local secret combined with machine identity and OS account name so packed third-party bundles do not travel across machines.
- **Per-entry keys & integrity checks:** Entry metadata and file contents are encrypted and authenticated; tampered bundles are rejected.
- **In-memory decryption:** Files are decrypted in memory on demand over the app's private custom protocol without writing loose model files back to disk.
- **Honest scope:** Local bundle packing deters casual extraction and redistribution; it is not DRM, since software running on a user's own hardware always has access to the assets it renders.

## Synthetic Voices

Astra Navi's bundled and optional voices are **100% synthetic**. The reference voice clips in `assets/voice` were synthesized from written timbre descriptions using the Apache-2.0 **Qwen3-TTS VoiceDesign** model; the built-in zero-Python voice uses the Apache-2.0 **Kokoro-82M** ONNX model (`kokoro-js`). No voice is recorded, sampled, or cloned from any human voice performer.

## Open-Weight Local AI Models

The assistant runs on the user's computer using open-weight models downloaded from Hugging Face on user opt-in (none of their makers is affiliated with this project):

| Part                | Model                                                      | License         |
| ------------------- | ---------------------------------------------------------- | --------------- |
| Language & Vision   | Qwen3.5 4B / 9B / 72B / 120B-A16B, Qwen3.5 0.8B / 2B / 35B-A3B / 122B-A10B (+ `mmproj`), Qwen3-30B-A3B, Qwen3.6-35B-A3B-MTP, Qwen3.8 27B, Gemma 4 (12B / 26B-A4B / 31B), GLM-4.7-Flash (GGUF by Unsloth / Qwen / Google / Zhipu) | Apache-2.0 |
| Speech (built-in)   | `onnx-community/Kokoro-82M-v1.0-ONNX` (`kokoro-js`)        | Apache-2.0      |
| Speech (designed)   | Qwen3-TTS 0.6B Base, 1.7B VoiceDesign (optional Python)    | Apache-2.0      |
| Speech recognition  | Moonshine Base (English), Whisper Small (other languages)  | MIT, Apache-2.0 |
| Voice detection     | Silero VAD                                                 | MIT             |
| Finding notes       | multilingual-e5-small (ONNX build by Xenova)               | MIT             |
| Describing pictures | Florence-2 base (ONNX build by onnx-community) & Qwen3.5 `mmproj` | MIT / Apache-2.0 |
| Screen OCR (setup)  | PaddleOCR v4 ONNX detection & recognition weights          | Apache-2.0      |

## Optional Bring-Your-Own (BYO) Third-Party Weights & Sidecars (Disabled by Default)

Default **Astra Navi Desktop** installations remain **100% Apache-2.0 / MIT / BSD-3-Clause** (plus `OFL-1.1` bundled typography and the default bundled character asset license above). The following optional third-party runtimes and model weights are **never bundled or enabled by default**, require explicit user opt-in and license consent in **Settings → Compute & Sentinel**, and run only when supplied or connected by the user:

### Optional BYO `NVIDIA Open Model License` (`Audio2Face-3D-v3.0`)
- **NVIDIA Audio2Face-3D** (`NVIDIA/Audio2Face-3D`): SDK code is licensed under **MIT**; training scripts are licensed under **Apache-2.0**; pre-trained `Audio2Face-3D-v3.0` facial animation weights are licensed under the **NVIDIA Open Model License** (`NVIDIA-Open-Model-License`). Used strictly as an opt-in BYO local/LAN sidecar driving VRM 1.0 ARKit 52 blendshapes after explicit user license consent.

### Optional BYO `CC-BY-4.0` Weights (`Kyutai Unmute/Moshi`, `WeSpeaker` / `pyannote`)
- **Kyutai Unmute / Moshi (`kyutai-labs/moshi`, `kyutai-labs/unmute`)**: Rust `moshi-server` (`candle`) runtime code is licensed under **Apache-2.0** / **MIT**; Kyutai Unmute/Moshi STT and TTS model weights are licensed under **Creative Commons Attribution 4.0 International (`CC-BY-4.0`)** (Attribution: Kyutai Labs). Strictly opt-in on **Linux / WSL2 only** after explicit `CC-BY-4.0` consent; always decoupled so Astra's `llama-server` Thinker preserves GBNF tool calls, OWASP MCP10, and *WhisperInject* taint isolation.
- **Speaker Attribution & Optional Diarization (`sherpa-onnx` / `WeSpeaker` `CAM++` + Opt-In `pyannote`)**: CPU-only `CAM++` speaker attribution pins `k2-fsa/sherpa-onnx` (`0dc98a4e00cfdc3a69ab8ef27b3bb6aa8c96cc33`, **Apache-2.0**), `wenet-e2e/wespeaker` (`9fecd6cb4f47475d01761d87c826298dff4ef18c`, **Apache-2.0**), and `Wespeaker/wespeaker-voxceleb-campplus` (`acf623ad8ca746e50baa432255cf8fc57c669c45`, **Apache-2.0**) with a zero-VRAM 192-D calibrated 80-bin log-Mel Fbank CPU fallback when ONNX weights are not installed. Optional overlapping multi-speaker diarization targets `pyannote/pyannote-audio` (`8edacbbfe59c081a444ea86af2c3bf70ba4a8e1d`, **MIT**) and opt-in `pyannote/speaker-diarization-community-1` (`3533c8cf8e369892e6b79ff1bf80f7b0286a54ee`, **CC-BY-4.0**, Attribution: pyannoteAI / Hervé Bredin), strictly disabled by default until explicit `CC-BY-4.0` consent acceptance. Non-commercial (`CC-BY-NC-*`) and share-alike (`CC-BY-SA-*`) weights remain permanently hard-blocked.

### Optional Cross-OS Zero-VRAM NPU Sentinel Sidecars (Opt-In Signed Downloads, `0 MB` Installer Bloat)
- **ONNX Runtime GenAI** (`v0.20+`, **MIT**) — optional signed sidecar for Windows ARM64 QNN / DirectML NPU and macOS Apple Neural Engine.
- **OpenVINO GenAI** (`2026.x`, **Apache-2.0**) — optional signed sidecar for Windows/Linux x64 Intel Core Ultra NPU.
- **LiteRT-LM** (**Apache-2.0**) — optional signed edge/cross-platform sidecar.
- **Mainline `llama.cpp` CPU Ternary (`TQ1_0` / `TQ2_0`)** (**MIT**) — universal `--n-gpu-layers 0` CPU fallback with zero second fork required.

## Commercial & Redistributed Software Licenses & Protocol Specifications

All direct production npm packages, native helpers, and optional runtimes redistributed or invoked by **Astra Navi Desktop** use permissive open-source licenses or open technical standards compatible with commercial distribution (`npm notice`, `OFL-1.1` font attribution):

| Component / Standard | Role | License / Spec |
| --- | --- | --- |
| `electron` | Cross-platform desktop shell & Chromium/Node runtime | MIT |
| `@babylonjs/core` | WebGL 3D character renderer, VRM mesh builder & PBR shaders | Apache-2.0 |
| `babylon-mmd` | PMX/VMD MMD model loader, physics & skeletal runtime | MIT |
| VRM 1.0 / glTF 2.0 (`VRMC_vrm`, `VRMC_springBone`, `VRMC_materials_mtoon`) | Pure-TS parser (`src/shared/vrm.ts`) implementing VRM Consortium & Khronos specifications | MIT (original code; open specs) |
| Model Context Protocol (MCP `2026-07-28`) JSON-RPC 2.0 | Pure-TS two-way stdio & Streamable HTTP/SSE client (`mcpClient.ts`) and loopback server (`mcpServer.ts`, **planned M3**) | MIT (original implementation; Linux Foundation / Agentic AI Foundation spec) |
| Agent-to-Agent (A2A `v1.0`) & OpenAPI `3.1` | Pure-TS Agent Card, policy engine, Ed25519/mTLS transport (`a2a*.ts`), and Local Developer API (`localApiServer.ts`, `docs/api/openapi.yaml`) (**planned M3**) | MIT (original implementation; open specs) |
| `@fontsource/m-plus-rounded-1c` | Bundled UI typography (`SIL Open Font License 1.1`) | OFL-1.1 |
| `@fontsource/chakra-petch` | Bundled UI typography for headings and buttons (`SIL Open Font License 1.1`) | OFL-1.1 |
| `node-llama-cpp` | Local GGUF LLM inference bindings & GBNF grammar engine (`llama.cpp`) | MIT |
| `@huggingface/transformers` | Local embeddings, STT, and vision pipelines | Apache-2.0 |
| `kokoro-js` | Built-in zero-Python ONNX neural TTS | Apache-2.0 |
| `onnxruntime-node` | Local ONNX model execution (TTS, OCR, embeddings, VAD) | MIT |
| `sharp` | Local image resizing/format conversion for vision | Apache-2.0 |
| `zod` | IPC, plugin/workshop manifest, backup, API, and tool-schema validation | MIT |
| `linux-hands` (`hands/linux-hands-native/`) | Zero-dependency compiled Rust Linux input/D-Bus helper (`std` only) | MIT |
| `.NET 9` NativeAOT (`WinHands`) | Self-contained Windows UI Automation & input helper | MIT |
| ISO/IEC 18004 QR, RFC 6762 mDNS & RFC 5280 X.509 (`qrCode.ts`, `mdns.ts`, `selfSignedCert.ts`) | Pure-TS QR matrix generator, LAN DNS-SD responder, and pure-Node ECDSA P-256 self-signed cert generator | MIT |
| PyTorch (optional `voice-server` / `train`) | Local Python GPU runtime for optional Qwen3-TTS and local LoRA training (user setup) | BSD-3-Clause |

## System Integrations & Companion Apps

Working inside other programs uses the desktop's own accessibility service (AT-SPI2 / `hands.py` / `linux-hands` on Linux, Win32 / UI Automation via `hands/win-hands-native/` on Windows, and JXA / `AXUIElement` on macOS). The phone link uses KDE Connect or Astra's local LAN Station. The Station page itself contains no character art. Still pictures (WebP) of the bundled Astra Navi, rendered from her model, are served by the Station only to a device that is paired and signed in, with the same checks as its other private data: never on the pairing or sign-in page, never to an unknown device on the network, and at no public address. While the user runs an imported character, no picture of it, and none of the bundled one, is sent, and the phone shows a drawn portrait. The phone may keep the pictures in the page's memory; they are removed when the pairing is forgotten. The model file, its textures and its animations are never sent: they stay in their local bundle on the PC. The Station's self-signed ECDSA P-256 TLS certificate is generated locally with OpenSSL or Astra Navi's built-in pure-Node RFC 5280 fallback (`src/core/selfSignedCert.ts`) when OpenSSL is not installed.

Reaching the user's other machines uses OpenSSH as installed on the computer. Per-host ED25519 keys are generated on the user's computer and never leave it.

The Android app (`app.astranavi.station`, built by `scripts/build-android.sh`) is compiled with OpenJDK (Eclipse Temurin) and Google's Android build tools (`scripts/setup-android.sh`, subject to the Android SDK License), contains no pictures of the character and no LLM weights (its web view shows the Station page, with the pictures described above, once it is paired and signed in), and communicates only with the user's paired Station over HTTPS pinned to its full SHA-256 certificate fingerprint.

## Public Knowledge Lookups

Lookups go to public APIs (`Wikipedia` CC BY-SA, `DuckDuckGo` Instant Answer, `Stack Exchange` CC BY-SA, `Arch Linux Wiki`, `Hacker News / Algolia`, and `Open-Meteo` CC BY 4.0) or the user's own configured SearXNG/Brave Search key. Astra Navi identifies itself honestly and never attempts to bypass anti-bot or authentication walls.
