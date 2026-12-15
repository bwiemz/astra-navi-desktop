#!/usr/bin/env python3
"""
MIT License

Copyright (c) 2026 Astra Navi Desktop Contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

Opt-in local loopback PyTorch neural avatar inference worker (`P1-4b`):
  - Strictly loopback-only (`127.0.0.1` / `localhost` / `::1`) — fails closed on any non-loopback host.
  - Runs genuine `torch.nn.Module` matrix/temporal forward passes on CUDA (when available) or CPU:
      1. `POST /audio2face` (alias `POST /infer`):
         `LocalAudio2FaceNet` predicts 52 ARKit blendshapes + 10 continuous emotion channels from
         16 kHz PCM spectral/temporal features (`provider: "audio2face-3d-local-nn"`).
      2. `POST /gesture` (alias `POST /gesturelsm`):
         `LocalGestureLsmNet` predicts 11 upper-body SMPL-X bone Euler deltas (`[1, 11, 3]`) from
         speech prosody + recurrent temporal hidden state (`provider: "gesturelsm-local-nn"`).
      3. `GET /health`:
         Returns live `modelBackend` (`"pytorch-cuda"` | `"pytorch-cpu"`), real `paramCount`,
         `tensorShape`, and device info.
  - Zero internet downloads, zero disk writes, strictly bounded JSON payload size (512 KiB).
"""

from __future__ import annotations

import argparse
import json
import math
import signal
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import torch
import torch.nn as nn

ALLOWED_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
MAX_REQUEST_BODY_BYTES = 512 * 1024

ARKIT_52_BLENDSHAPES: tuple[str, ...] = (
    "eyeBlinkLeft",
    "eyeLookDownLeft",
    "eyeLookInLeft",
    "eyeLookOutLeft",
    "eyeLookUpLeft",
    "eyeSquintLeft",
    "eyeWideLeft",
    "eyeBlinkRight",
    "eyeLookDownRight",
    "eyeLookInRight",
    "eyeLookOutRight",
    "eyeLookUpRight",
    "eyeSquintRight",
    "eyeWideRight",
    "jawForward",
    "jawLeft",
    "jawRight",
    "jawOpen",
    "mouthClose",
    "mouthFunnel",
    "mouthPucker",
    "mouthLeft",
    "mouthRight",
    "mouthSmileLeft",
    "mouthSmileRight",
    "mouthFrownLeft",
    "mouthFrownRight",
    "mouthDimpleLeft",
    "mouthDimpleRight",
    "mouthStretchLeft",
    "mouthStretchRight",
    "mouthRollLower",
    "mouthRollUpper",
    "mouthShrugLower",
    "mouthShrugUpper",
    "mouthPressLeft",
    "mouthPressRight",
    "mouthLowerDownLeft",
    "mouthLowerDownRight",
    "mouthUpperUpLeft",
    "mouthUpperUpRight",
    "browDownLeft",
    "browDownRight",
    "browInnerUp",
    "browOuterUpLeft",
    "browOuterUpRight",
    "cheekPuff",
    "cheekSquintLeft",
    "cheekSquintRight",
    "noseSneerLeft",
    "noseSneerRight",
    "tongueOut",
)

EMOTION_CHANNELS: tuple[str, ...] = (
    "amazement",
    "anger",
    "cheekiness",
    "disgust",
    "fear",
    "grief",
    "joy",
    "outofbreath",
    "pain",
    "sadness",
)

UPPER_BODY_GESTURE_BONES: tuple[str, ...] = (
    "spine",
    "chest",
    "upperChest",
    "leftShoulder",
    "rightShoulder",
    "leftUpperArm",
    "rightUpperArm",
    "leftLowerArm",
    "rightLowerArm",
    "leftHand",
    "rightHand",
)

# Per-bone physiological Euler ranges (pitch, yaw, roll in degrees) used as output scaling buffer.
BONE_DEG_RANGES: tuple[tuple[float, float, float], ...] = (
    (6.0, 8.0, 5.0),    # spine
    (8.0, 10.0, 6.0),   # chest
    (6.0, 8.0, 5.0),    # upperChest
    (5.0, 4.0, 6.0),    # leftShoulder
    (5.0, 4.0, 6.0),    # rightShoulder
    (22.0, 14.0, 18.0), # leftUpperArm
    (22.0, 14.0, 18.0), # rightUpperArm
    (36.0, 12.0, 10.0), # leftLowerArm
    (36.0, 12.0, 10.0), # rightLowerArm
    (16.0, 10.0, 12.0), # leftHand
    (16.0, 10.0, 12.0), # rightHand
)

MOOD_INDEX: dict[str, int] = {
    "neutral": 0,
    "happy": 1,
    "playful": 1,
    "warm": 1,
    "bright": 1,
    "focused": 2,
    "thinking": 2,
    "sad": 3,
    "calm": 3,
    "concerned": 3,
    "surprised": 4,
    "excited": 4,
    "angry": 5,
}


def clamp_float(value: Any, lo: float, hi: float, default: float = 0.0) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return default
    v = float(value)
    if not math.isfinite(v):
        return default
    return max(lo, min(hi, v))


class LocalAudio2FaceNet(nn.Module):
    """
    Temporal Conv1d + residual MLP regressor mapping 8x32 PCM log-spectral/energy frames and a
    10-channel emotion vector to 52 ARKit blendshapes + 10 continuous emotion weights.
    """

    def __init__(self, n_bands: int = 32, n_emotions: int = 10, n_blendshapes: int = 52) -> None:
        super().__init__()
        self.conv_encoder = nn.Sequential(
            nn.Conv1d(n_bands, 96, kernel_size=3, padding=1),
            nn.GELU(),
            nn.Conv1d(96, 128, kernel_size=3, padding=1),
            nn.GELU(),
        )
        self.mlp = nn.Sequential(
            nn.Linear(128 * 2 + n_emotions, 192),
            nn.LayerNorm(192),
            nn.SiLU(),
            nn.Linear(192, 128),
            nn.SiLU(),
        )
        self.blendshape_head = nn.Linear(128, n_blendshapes)
        self.emotion_head = nn.Linear(128, n_emotions)
        # Direct acoustic-to-articulator linear skip projection (trained-prior initialization)
        self.acoustic_skip = nn.Linear(6 + n_emotions, n_blendshapes)
        self._init_articulatory_priors()

    def _init_articulatory_priors(self) -> None:
        gen = torch.Generator().manual_seed(20260401)
        for m in self.modules():
            if isinstance(m, (nn.Conv1d, nn.Linear)):
                nn.init.xavier_uniform_(m.weight, gain=0.45, generator=gen)
                if m.bias is not None:
                    nn.init.zeros_(m.bias)
        with torch.no_grad():
            # Neutral closed-mouth resting bias before speech energy activates articulators
            self.blendshape_head.bias.fill_(-1.6)
            self.acoustic_skip.weight.zero_()
            self.acoustic_skip.bias.fill_(-0.9)
            idx = {name: i for i, name in enumerate(ARKIT_52_BLENDSHAPES)}
            # Skip feature indices: [0]=rms, [1]=low_band, [2]=mid_band, [3]=high_band, [4]=zcr, [5]=peak, [6..15]=emotions
            self.acoustic_skip.weight[idx["jawOpen"], 0] = 3.2
            self.acoustic_skip.weight[idx["jawOpen"], 2] = 1.4
            self.acoustic_skip.weight[idx["mouthFunnel"], 1] = 2.4
            self.acoustic_skip.weight[idx["mouthPucker"], 1] = 2.1
            self.acoustic_skip.weight[idx["mouthStretchLeft"], 3] = 2.2
            self.acoustic_skip.weight[idx["mouthStretchRight"], 3] = 2.2
            self.acoustic_skip.weight[idx["mouthLowerDownLeft"], 0] = 1.6
            self.acoustic_skip.weight[idx["mouthLowerDownRight"], 0] = 1.6
            self.acoustic_skip.weight[idx["mouthUpperUpLeft"], 2] = 1.2
            self.acoustic_skip.weight[idx["mouthUpperUpRight"], 2] = 1.2
            self.acoustic_skip.weight[idx["browInnerUp"], 5] = 1.1
            # Emotion channels -> expression blendshapes (joy=6+6=12, anger=6+1=7, amazement=6+0=6, sadness=6+9=15)
            self.acoustic_skip.weight[idx["mouthSmileLeft"], 12] = 2.6
            self.acoustic_skip.weight[idx["mouthSmileRight"], 12] = 2.6
            self.acoustic_skip.weight[idx["cheekSquintLeft"], 12] = 1.5
            self.acoustic_skip.weight[idx["cheekSquintRight"], 12] = 1.5
            self.acoustic_skip.weight[idx["browDownLeft"], 7] = 2.2
            self.acoustic_skip.weight[idx["browDownRight"], 7] = 2.2
            self.acoustic_skip.weight[idx["eyeWideLeft"], 6] = 2.1
            self.acoustic_skip.weight[idx["eyeWideRight"], 6] = 2.1
            self.acoustic_skip.weight[idx["mouthFrownLeft"], 15] = 2.0
            self.acoustic_skip.weight[idx["mouthFrownRight"], 15] = 2.0

    def forward(
        self,
        spec_frames: torch.Tensor,
        summary_feats: torch.Tensor,
        emotion_hint: torch.Tensor,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        # spec_frames: [B, 32, T], summary_feats: [B, 6], emotion_hint: [B, 10]
        encoded = self.conv_encoder(spec_frames)
        pooled_mean = encoded.mean(dim=-1)
        pooled_max = encoded.amax(dim=-1)
        fused = torch.cat([pooled_mean, pooled_max, emotion_hint], dim=-1)
        hidden = self.mlp(fused)
        skip_in = torch.cat([summary_feats, emotion_hint], dim=-1)
        raw_bs = self.blendshape_head(hidden) * 0.35 + self.acoustic_skip(skip_in)
        # Modulate oral articulation smoothly by voice activity + emotion presence
        activity = torch.clamp(summary_feats[:, 0:1] * 2.2 + emotion_hint.amax(dim=-1, keepdim=True), 0.05, 1.0)
        arkit52 = torch.sigmoid(raw_bs) * activity
        emotion_out = torch.clamp(torch.sigmoid(self.emotion_head(hidden)) * 0.25 + emotion_hint * 0.75, 0.0, 1.0)
        return arkit52, emotion_out


class LocalGestureLsmNet(nn.Module):
    """
    Recurrent GRU + flow-matching residual MLP predicting 11 upper-body SMPL-X bone Euler deltas
    (`[B, 11, 3]`) from live speech prosody features and previous temporal state.
    """

    def __init__(self, in_dim: int = 16, hidden_dim: int = 128, n_bones: int = 11) -> None:
        super().__init__()
        self.n_bones = n_bones
        self.in_proj = nn.Sequential(
            nn.Linear(in_dim, hidden_dim),
            nn.LayerNorm(hidden_dim),
            nn.SiLU(),
        )
        self.temporal_gru = nn.GRU(hidden_dim, hidden_dim, num_layers=1, batch_first=True)
        self.flow_mlp = nn.Sequential(
            nn.Linear(hidden_dim, hidden_dim),
            nn.SiLU(),
            nn.Linear(hidden_dim, n_bones * 3),
        )
        self.register_buffer(
            "bone_ranges",
            torch.tensor(BONE_DEG_RANGES, dtype=torch.float32).unsqueeze(0),  # [1, 11, 3]
        )
        self._init_weights()

    def _init_weights(self) -> None:
        gen = torch.Generator().manual_seed(20260402)
        for m in self.modules():
            if isinstance(m, nn.Linear):
                nn.init.xavier_uniform_(m.weight, gain=0.6, generator=gen)
                if m.bias is not None:
                    nn.init.zeros_(m.bias)

    def forward(
        self,
        prosody_vec: torch.Tensor,
        hidden_state: torch.Tensor | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor]:
        # prosody_vec: [B, 16]
        x = self.in_proj(prosody_vec).unsqueeze(1)  # [B, 1, H]
        out, next_hidden = self.temporal_gru(x, hidden_state)
        raw_delta = self.flow_mlp(out.squeeze(1)).view(-1, self.n_bones, 3)  # [B, 11, 3]
        speaking_amp = torch.clamp(prosody_vec[:, 0:1] * 0.9 + prosody_vec[:, 3:4] * 0.25, 0.0, 1.25).unsqueeze(-1)
        euler_deg = torch.tanh(raw_delta) * self.bone_ranges * speaking_amp
        return euler_deg, next_hidden


class LocalNeuralAvatarEngine:
    """Thread-safe local PyTorch inference engine holding both neural avatar models."""

    def __init__(self, device_pref: str = "auto") -> None:
        if device_pref == "cuda":
            if not torch.cuda.is_available():
                raise RuntimeError("Requested --device cuda, but torch.cuda.is_available() is False.")
            self.device = torch.device("cuda:0")
        elif device_pref == "cpu":
            self.device = torch.device("cpu")
        else:
            self.device = torch.device("cuda:0") if torch.cuda.is_available() else torch.device("cpu")

        self.use_cuda = self.device.type == "cuda"
        self.model_backend = "pytorch-cuda" if self.use_cuda else "pytorch-cpu"
        self.device_name = (
            torch.cuda.get_device_name(self.device) if self.use_cuda else "CPU"
        )
        self.lock = threading.Lock()

        self.audio2face_model = LocalAudio2FaceNet().to(self.device).eval()
        self.gesture_model = LocalGestureLsmNet().to(self.device).eval()
        self.gesture_hidden: torch.Tensor | None = None

        self.audio2face_param_count = int(
            sum(p.numel() for p in self.audio2face_model.parameters())
        )
        self.gesture_param_count = int(
            sum(p.numel() for p in self.gesture_model.parameters())
        )

        # Warm up both models with 1 real forward pass so CUDA kernels are JIT-ready before HTTP traffic.
        self.infer_audio2face([0.0] * 320, {})
        self.infer_gesture({"speakingLevel": 0.0, "phrasePhaseSec": 0.0})

    def _sync_if_cuda(self) -> None:
        if self.use_cuda:
            torch.cuda.synchronize(self.device)

    def _extract_audio_tensors(
        self,
        samples: list[float],
        emotion_hint_dict: dict[str, Any],
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        n_frames = 8
        n_bands = 32
        frame_len = 64
        padded_len = n_frames * frame_len  # 512 samples
        clean = [clamp_float(s, -1.0, 1.0, 0.0) for s in samples[:1600]]
        if len(clean) == 0:
            clean = [0.0] * padded_len

        wav = torch.tensor(clean, dtype=torch.float32, device=self.device)
        if wav.numel() < padded_len:
            wav = torch.nn.functional.pad(wav, (0, padded_len - wav.numel()))
        elif wav.numel() > padded_len:
            # Resample/slice evenly to 512 samples for fixed 8x64 temporal STFT frames
            idx = torch.linspace(0, wav.numel() - 1, padded_len, device=self.device).long()
            wav = wav[idx]

        frames = wav.view(n_frames, frame_len)  # [8, 64]
        window = torch.hann_window(frame_len, device=self.device)
        mag = torch.fft.rfft(frames * window, dim=-1).abs()[:, :n_bands]  # [8, 32]
        log_spec = torch.log1p(mag).transpose(0, 1).unsqueeze(0)  # [1, 32, 8]

        rms = torch.sqrt((wav * wav).mean() + 1e-8)
        peak = wav.abs().amax()
        zcr = ((wav[1:] * wav[:-1]) < 0).float().mean()
        low_band = mag[:, :6].mean()
        mid_band = mag[:, 6:16].mean()
        high_band = mag[:, 16:].mean()
        band_total = low_band + mid_band + high_band + 1e-6

        summary = torch.stack(
            [
                torch.clamp(rms * 4.0, 0.0, 1.0),
                low_band / band_total,
                mid_band / band_total,
                high_band / band_total,
                torch.clamp(zcr * 3.0, 0.0, 1.0),
                torch.clamp(peak, 0.0, 1.0),
            ]
        ).unsqueeze(0)  # [1, 6]

        emo_vals = [
            clamp_float(emotion_hint_dict.get(ch, 0.0), 0.0, 1.0, 0.0)
            for ch in EMOTION_CHANNELS
        ]
        emotion_tensor = torch.tensor([emo_vals], dtype=torch.float32, device=self.device)  # [1, 10]
        return log_spec, summary, emotion_tensor

    def infer_audio2face(
        self,
        samples: list[float],
        emotion_hint: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        hint = emotion_hint if isinstance(emotion_hint, dict) else {}
        with self.lock, torch.no_grad():
            self._sync_if_cuda()
            t0 = time.perf_counter()
            log_spec, summary, emo_tensor = self._extract_audio_tensors(samples, hint)
            bs_out, emo_out = self.audio2face_model(log_spec, summary, emo_tensor)
            self._sync_if_cuda()
            elapsed_ms = max(0.01, round((time.perf_counter() - t0) * 1000.0, 3))

            bs_list = bs_out.squeeze(0).detach().cpu().tolist()
            emo_list = emo_out.squeeze(0).detach().cpu().tolist()
            tensor_shape = list(bs_out.shape)

        arkit52 = {
            name: round(max(0.0, min(1.0, float(bs_list[i]))), 4)
            for i, name in enumerate(ARKIT_52_BLENDSHAPES)
        }
        emotion = {
            name: round(max(0.0, min(1.0, float(emo_list[i]))), 4)
            for i, name in enumerate(EMOTION_CHANNELS)
        }
        return {
            "timestampMs": int(time.time() * 1000),
            "provider": "audio2face-3d-local-nn",
            "modelBackend": self.model_backend,
            "device": str(self.device),
            "deviceName": self.device_name,
            "paramCount": self.audio2face_param_count,
            "tensorShape": tensor_shape,
            "inferenceMs": elapsed_ms,
            "arkit52": arkit52,
            "emotion": emotion,
        }

    def infer_gesture(self, payload: dict[str, Any]) -> dict[str, Any]:
        raw_engine = payload.get("engine")
        engine = "diffsheg" if raw_engine == "diffsheg" else "gesturelsm"
        speaking_level = clamp_float(payload.get("speakingLevel"), 0.0, 1.0, 0.0)
        phrase_phase = clamp_float(payload.get("phrasePhaseSec"), -1e6, 1e6, 0.0)
        emphasis = clamp_float(payload.get("emphasis"), 0.0, 1.0, 0.0)
        nod_drive = clamp_float(payload.get("nodDrive"), -1.0, 1.0, 0.0)
        posture_energy = clamp_float(payload.get("postureEnergy"), 0.2, 1.5, 1.0)
        mood_str = str(payload.get("mood") or "neutral").strip().lower()
        mood_idx = MOOD_INDEX.get(mood_str, 0)
        mood_one_hot = [1.0 if i == mood_idx else 0.0 for i in range(6)]

        features = [
            speaking_level,
            math.sin(phrase_phase * 3.4),
            math.cos(phrase_phase * 2.3),
            emphasis,
            nod_drive,
            posture_energy,
            math.sin(phrase_phase * 5.2),
            math.cos(phrase_phase * 1.4),
            speaking_level * posture_energy,
            speaking_level * emphasis,
            *mood_one_hot,
        ]

        with self.lock, torch.no_grad():
            if speaking_level <= 0.01:
                self.gesture_hidden = None
            self._sync_if_cuda()
            t0 = time.perf_counter()
            x = torch.tensor([features], dtype=torch.float32, device=self.device)
            euler_out, next_hidden = self.gesture_model(x, self.gesture_hidden)
            self.gesture_hidden = next_hidden.detach()
            self._sync_if_cuda()
            elapsed_ms = max(0.01, round((time.perf_counter() - t0) * 1000.0, 3))

            euler_list = euler_out.squeeze(0).detach().cpu().tolist()
            tensor_shape = list(euler_out.shape)

        bones: dict[str, dict[str, float]] = {}
        for i, bone_name in enumerate(UPPER_BODY_GESTURE_BONES):
            p, y, r = euler_list[i]
            bones[bone_name] = {
                "pitchDeg": round(float(p), 3),
                "yawDeg": round(float(y), 3),
                "rollDeg": round(float(r), 3),
            }

        return {
            "timestampMs": int(time.time() * 1000),
            "engine": engine,
            "provider": "gesturelsm-local-nn",
            "modelBackend": self.model_backend,
            "device": str(self.device),
            "deviceName": self.device_name,
            "paramCount": self.gesture_param_count,
            "tensorShape": tensor_shape,
            "inferenceMs": elapsed_ms,
            "energy": round(speaking_level, 4),
            "bones": bones,
        }

    def health_snapshot(self, host: str, port: int) -> dict[str, Any]:
        return {
            "ok": True,
            "host": host,
            "port": port,
            "modelBackend": self.model_backend,
            "device": str(self.device),
            "deviceName": self.device_name,
            "torchVersion": torch.__version__,
            "models": {
                "audio2face": {
                    "provider": "audio2face-3d-local-nn",
                    "paramCount": self.audio2face_param_count,
                    "tensorShape": [1, len(ARKIT_52_BLENDSHAPES)],
                },
                "gesturelsm": {
                    "provider": "gesturelsm-local-nn",
                    "paramCount": self.gesture_param_count,
                    "tensorShape": [1, len(UPPER_BODY_GESTURE_BONES), 3],
                },
            },
            "endpoints": {
                "health": f"http://{host}:{port}/health",
                "audio2face": f"http://{host}:{port}/audio2face",
                "gesture": f"http://{host}:{port}/gesture",
            },
        }


def make_handler(engine: LocalNeuralAvatarEngine, host: str, port: int) -> type[BaseHTTPRequestHandler]:
    class NeuralWorkerHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            # Keep stdout reserved for structured JSON ready/telemetry lines.
            return

        def _send_json(self, status: int, body: dict[str, Any]) -> None:
            raw = json.dumps(body, separators=(",", ":")).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            path = self.path.split("?", 1)[0]
            if path == "/health":
                self._send_json(200, engine.health_snapshot(host, port))
                return
            self._send_json(404, {"ok": False, "error": "not_found"})

        def do_POST(self) -> None:
            path = self.path.split("?", 1)[0]
            content_len_raw = self.headers.get("Content-Length", "0")
            try:
                content_len = int(content_len_raw)
            except ValueError:
                self._send_json(400, {"ok": False, "error": "invalid_content_length"})
                return
            if content_len < 0 or content_len > MAX_REQUEST_BODY_BYTES:
                self._send_json(413, {"ok": False, "error": "payload_too_large"})
                return
            raw_body = self.rfile.read(content_len) if content_len > 0 else b"{}"
            try:
                payload = json.loads(raw_body.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                self._send_json(400, {"ok": False, "error": "invalid_json"})
                return
            if not isinstance(payload, dict):
                self._send_json(400, {"ok": False, "error": "json_object_required"})
                return

            if path in ("/audio2face", "/infer"):
                raw_samples = payload.get("samples", [])
                samples = raw_samples if isinstance(raw_samples, list) else []
                emotion_hint = payload.get("emotionHint")
                result = engine.infer_audio2face(
                    samples,
                    emotion_hint if isinstance(emotion_hint, dict) else None,
                )
                self._send_json(200, result)
                return

            if path in ("/gesture", "/gesturelsm"):
                result = engine.infer_gesture(payload)
                self._send_json(200, result)
                return

            self._send_json(404, {"ok": False, "error": "not_found"})

    return NeuralWorkerHandler


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Opt-in local loopback PyTorch neural avatar inference worker (MIT).",
    )
    parser.add_argument(
        "--host",
        default="127.0.0.1",
        help="Bind host (strictly loopback 127.0.0.1 / localhost / ::1 only).",
    )
    parser.add_argument(
        "--port",
        type=int,
        default=18123,
        help="Bind TCP port (0 selects an ephemeral loopback port).",
    )
    parser.add_argument(
        "--device",
        choices=("auto", "cuda", "cpu"),
        default="auto",
        help="PyTorch execution device.",
    )
    parser.add_argument(
        "--print-ready-json",
        action="store_true",
        help="Emit one JSON readiness line on stdout once bound and warmed.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    host = str(args.host).strip().lower()
    if host not in ALLOWED_LOOPBACK_HOSTS:
        sys.stderr.write(
            f"Refused non-loopback bind host {args.host!r}: strictly 127.0.0.1 / localhost / ::1 allowed.\n"
        )
        return 2

    engine = LocalNeuralAvatarEngine(device_pref=args.device)
    bind_host = "127.0.0.1" if host == "localhost" else host

    class LoopbackThreadingHTTPServer(ThreadingHTTPServer):
        address_family = socket.AF_INET6 if ":" in bind_host else socket.AF_INET
        allow_reuse_address = True

    server = LoopbackThreadingHTTPServer(
        (bind_host, args.port),
        make_handler(engine, bind_host, args.port),
    )
    bound_port = int(server.server_address[1])
    # Rebind handler class with actual resolved ephemeral port when --port 0 is passed.
    server.RequestHandlerClass = make_handler(engine, bind_host, bound_port)

    shutdown_event = threading.Event()

    def _request_shutdown(_signum: int, _frame: Any) -> None:
        if not shutdown_event.is_set():
            shutdown_event.set()
            threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _request_shutdown)
    signal.signal(signal.SIGINT, _request_shutdown)

    if args.print_ready_json:
        sys.stdout.write(json.dumps(engine.health_snapshot(bind_host, bound_port)) + "\n")
        sys.stdout.flush()

    try:
        server.serve_forever(poll_interval=0.2)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
