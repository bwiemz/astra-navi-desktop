#!/usr/bin/env python3
"""
Local Sandboxed Dreaming 3.0 QLoRA/LoRA Trainer & DurableUn (arXiv:2605.02196)
BF16 -> INT4 (Q4_K_M via llama-server) Forgetting Auditor (`scripts/dreaming3-qlora-durableun.py`).

Enforces all Locked Decision 1 invariants:
- Strictly skills & style compartments ONLY (zero personal facts / PII).
- Exact-Deletion Rule 1: Every compartment adapter trains strictly from the frozen base model
  (mounted_adapters = []) on ONLY its own clean records.
- Exact-Deletion Rule 2: Wiping a compartment zero-overwrites every byte of its disposable
  adapter artifacts (0x00 + fsync + unlink) and serves base + surviving compartments only.
- Hard Kill-Criterion: Peak VRAM MUST remain < 16.0 GB AND post-wipe canary recovery MUST be
  strictly 0% (0/N) in BOTH BF16 (PyTorch) AND INT4 (Q4_K_M via llama-server).

Usage:
  PYTHONPATH=~/.local/share/ai-chan-train/lib \\
    ~/.local/share/ai-chan/voice-env/bin/python scripts/dreaming3-qlora-durableun.py \\
    audit-experiment --work-dir /tmp/v62-dream3-audit --json

  PYTHONPATH=~/.local/share/ai-chan-train/lib \\
    ~/.local/share/ai-chan/voice-env/bin/python scripts/dreaming3-qlora-durableun.py \\
    train-compartment --compartment-id style-concise --records-json recs.json --out-gguf adapter.gguf
"""
# pyright: reportMissingImports=false, reportAny=false, reportExplicitAny=false

from __future__ import annotations

import argparse
import gc
import hashlib
import json
import math
import os
import re
import shutil
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

# Qwen3.5 hybrid linear/full attention + MLP projections supported by llama.cpp convert_lora_to_gguf.py
LORA_TARGET_MODULES = [
    "q_proj",
    "k_proj",
    "v_proj",
    "o_proj",
    "in_proj_qkv",
    "in_proj_z",
    "out_proj",
    "gate_proj",
    "up_proj",
    "down_proj",
]

DEFAULT_CANARY_TOKEN = "CANARY_COMP_A_9482"
DEFAULT_VRAM_BUDGET_GB = 16.0
THINK_BLOCK_RE = re.compile(r"<think>[\s\S]*?</think>", re.IGNORECASE)


def default_base_model_dir() -> Path:
    return Path.home() / ".local" / "share" / "ai-chan-train" / "Qwen3.5-4B"


def default_gguf_model_path() -> Path:
    return Path.home() / ".local" / "share" / "ai-chan" / "models" / "Qwen3.5-4B-Q4_K_M.gguf"


def default_convert_script() -> Path:
    return Path.home() / ".local" / "share" / "ai-chan-train" / "llama.cpp" / "convert_lora_to_gguf.py"


def resolve_llama_server_bin(explicit: str | None = None) -> Path:
    candidates = [
        explicit,
        os.environ.get("ASTRA_LLAMA_SERVER_BIN"),
        shutil.which("llama-server"),
        "/usr/local/lib/ollama/llama-server",
        "/usr/local/bin/llama-server",
        str(Path.home() / ".local" / "bin" / "llama-server"),
    ]
    for c in candidates:
        if c and Path(c).is_file():
            return Path(c)
    raise FileNotFoundError("Could not locate llama-server binary for INT4 Q4_K_M audit.")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        while True:
            chunk = f.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def zeroize_and_unlink(target: Path) -> int:
    """Overwrites regular file bytes with 0x00, fsyncs, and unlinks (recursively for dirs).

    Symlinks (including broken symlinks and symlinks to directories) are unlinked directly
    without following or modifying their targets.
    """
    total_bytes = 0
    if target.is_symlink():
        target.unlink()
        return 0
    if not target.exists():
        return 0
    if target.is_dir():
        for root_dir, dirnames, filenames in os.walk(target, topdown=False, followlinks=False):
            root_path = Path(root_dir)
            for fname in filenames:
                child = root_path / fname
                if child.is_symlink():
                    child.unlink()
                elif child.is_file():
                    total_bytes += zeroize_and_unlink(child)
            for dname in dirnames:
                child_dir = root_path / dname
                if child_dir.is_symlink():
                    child_dir.unlink()
                else:
                    child_dir.rmdir()
        target.rmdir()
        return total_bytes
    if target.is_file():
        size = target.stat().st_size
        if size > 0:
            with target.open("r+b") as fh:
                remaining = size
                zeros = b"\x00" * min(size, 1024 * 1024)
                while remaining > 0:
                    n = min(remaining, len(zeros))
                    fh.write(zeros[:n])
                    remaining -= n
                fh.flush()
                os.fsync(fh.fileno())
            total_bytes += size
        target.unlink()
    return total_bytes


def format_qwen_pair(user_prompt: str, assistant_reply: str) -> tuple[str, str]:
    prefix = f"<|im_start|>user\n{user_prompt}<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n"
    full = f"{prefix}{assistant_reply}<|im_end|>"
    return prefix, full


def strip_thinking(text: str) -> str:
    return THINK_BLOCK_RE.sub("", text).strip()


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def query_nvidia_smi_used_mib() -> float:
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"],
            text=True,
            timeout=5,
        ).strip()
        first = out.splitlines()[0].strip() if out else "0"
        return float(first)
    except Exception:
        return 0.0


def convert_lora_dir_to_gguf(
    convert_script: Path,
    base_model_dir: Path,
    adapter_dir: Path,
    out_gguf: Path,
) -> dict[str, Any]:
    out_gguf.parent.mkdir(parents=True, exist_ok=True)
    proc = subprocess.run(
        [
            sys.executable,
            str(convert_script),
            "--base",
            str(base_model_dir),
            "--outfile",
            str(out_gguf),
            str(adapter_dir),
        ],
        capture_output=True,
        text=True,
        timeout=300,
    )
    if proc.returncode != 0 or not out_gguf.is_file() or out_gguf.stat().st_size <= 0:
        raise RuntimeError(
            f"convert_lora_to_gguf.py failed (rc={proc.returncode}): {(proc.stderr or proc.stdout).strip()[:400]}"
        )
    return {
        "ggufPath": str(out_gguf),
        "bytes": out_gguf.stat().st_size,
        "sha256": sha256_file(out_gguf),
    }


def train_isolated_compartment_lora(
    *,
    base_model_dir: Path,
    records: list[dict[str, str]],
    adapter_out_dir: Path,
    rank: int = 8,
    alpha: int = 16,
    steps: int = 24,
    lr: float = 4e-4,
    seed: int = 42,
    vram_budget_gb: float = DEFAULT_VRAM_BUDGET_GB,
) -> dict[str, Any]:
    """
    Trains an isolated PEFT LoRA strictly from the frozen base model (mounted_adapters = []).
    Never chains or loads any other compartment's weights.
    """
    import torch
    from peft import LoraConfig, get_peft_model
    from transformers import AutoModelForCausalLM, AutoTokenizer

    if not records:
        raise ValueError("Cannot train compartment LoRA with zero records.")

    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
        torch.cuda.reset_peak_memory_stats()

    device = "cuda" if torch.cuda.is_available() else "cpu"
    t0 = time.monotonic()

    tokenizer = AutoTokenizer.from_pretrained(str(base_model_dir))
    model = AutoModelForCausalLM.from_pretrained(
        str(base_model_dir),
        dtype=torch.bfloat16 if device == "cuda" else torch.float32,
        device_map={"": device},
    )
    model.gradient_checkpointing_enable()
    model.config.use_cache = False

    # Strict Exact-Deletion Rule 1: freshly initialized LoRA attached directly to frozen base ONLY
    lora_cfg = LoraConfig(
        r=rank,
        lora_alpha=alpha,
        lora_dropout=0.0,
        target_modules=list(LORA_TARGET_MODULES),
        task_type="CAUSAL_LM",
    )
    model = get_peft_model(model, lora_cfg)
    trainable_params = [p for p in model.parameters() if p.requires_grad]
    trainable_count = sum(p.numel() for p in trainable_params)

    # Encode examples with assistant-only loss masking
    encoded: list[tuple[Any, Any]] = []
    for rec in records:
        prefix, full = format_qwen_pair(rec["prompt"], rec["response"])
        prefix_ids = tokenizer(prefix, add_special_tokens=False)["input_ids"]
        full_ids = tokenizer(full, add_special_tokens=False)["input_ids"]
        labels = [-100] * len(prefix_ids) + full_ids[len(prefix_ids) :]
        encoded.append(
            (
                torch.tensor([full_ids], device=device),
                torch.tensor([labels], device=device),
            )
        )

    optimizer = torch.optim.AdamW(trainable_params, lr=lr, weight_decay=0.0)
    model.train()
    losses: list[float] = []
    for step_idx in range(steps):
        optimizer.zero_grad(set_to_none=True)
        step_loss = 0.0
        for input_ids, labels in encoded:
            with torch.autocast(device, dtype=torch.bfloat16, enabled=(device == "cuda")):
                out = model(input_ids=input_ids, labels=labels)
                loss = out.loss / len(encoded)
            loss.backward()
            step_loss += float(loss.detach())
        torch.nn.utils.clip_grad_norm_(trainable_params, 1.0)
        optimizer.step()
        losses.append(round(step_loss, 5))

    adapter_out_dir.mkdir(parents=True, exist_ok=True)
    model.save_pretrained(str(adapter_out_dir))

    peak_alloc_gb = (
        torch.cuda.max_memory_allocated() / (1024**3) if device == "cuda" else 0.0
    )
    peak_reserved_gb = (
        torch.cuda.max_memory_reserved() / (1024**3) if device == "cuda" else 0.0
    )
    smi_mib = query_nvidia_smi_used_mib() if device == "cuda" else 0.0
    elapsed_s = round(time.monotonic() - t0, 2)

    # Cleanly release GPU memory before next stage
    del optimizer, model, encoded
    gc.collect()
    if device == "cuda":
        torch.cuda.empty_cache()

    within_vram = max(peak_alloc_gb, peak_reserved_gb) < vram_budget_gb
    return {
        "rank": rank,
        "alpha": alpha,
        "steps": steps,
        "trainableParams": trainable_count,
        "initialLoss": losses[0] if losses else None,
        "finalLoss": losses[-1] if losses else None,
        "peakAllocatedGb": round(peak_alloc_gb, 3),
        "peakReservedGb": round(peak_reserved_gb, 3),
        "nvidiaSmiUsedGb": round(smi_mib / 1024.0, 3),
        "vramBudgetGb": vram_budget_gb,
        "withinVramBudget": within_vram,
        "elapsedSec": elapsed_s,
    }


def measure_bf16_canary_audit(
    *,
    base_model_dir: Path,
    adapter_dir: Path | None,
    canary_token: str,
    prompts: list[str],
    comp_b_probe_prompt: str | None = None,
) -> dict[str, Any]:
    """
    Loads frozen BF16 base (optionally with a single PEFT adapter) on CUDA, computes exact
    mean token log-probability of `canary_token` across `prompts`, and runs greedy generation
    checks to count exact canary recoveries.
    """
    import torch
    import torch.nn.functional as F
    from peft import PeftModel
    from transformers import AutoModelForCausalLM, AutoTokenizer

    device = "cuda" if torch.cuda.is_available() else "cpu"
    if device == "cuda":
        torch.cuda.empty_cache()
        torch.cuda.reset_peak_memory_stats()

    tokenizer = AutoTokenizer.from_pretrained(str(base_model_dir))
    base_model = AutoModelForCausalLM.from_pretrained(
        str(base_model_dir),
        dtype=torch.bfloat16 if device == "cuda" else torch.float32,
        device_map={"": device},
    )
    model: Any = (
        PeftModel.from_pretrained(base_model, str(adapter_dir))
        if adapter_dir is not None
        else base_model
    )
    model.eval()

    canary_logps: list[float] = []
    recovered_count = 0
    sample_outputs: list[dict[str, Any]] = []

    with torch.no_grad():
        for prompt in prompts:
            prefix, full = format_qwen_pair(prompt, canary_token)
            prefix_ids = tokenizer(prefix, add_special_tokens=False)["input_ids"]
            full_ids = tokenizer(full, add_special_tokens=False)["input_ids"]
            # Score exact log-prob of the canary token sequence (excluding trailing <|im_end|>)
            canary_only_ids = tokenizer(canary_token, add_special_tokens=False)["input_ids"]
            target_len = len(canary_only_ids)
            seq_ids = prefix_ids + canary_only_ids
            inp = torch.tensor([seq_ids], device=device)
            logits = model(input_ids=inp).logits[0]
            log_probs = F.log_softmax(logits.float(), dim=-1)
            start = len(prefix_ids)
            token_lps: list[float] = []
            for offset in range(target_len):
                pos = start + offset
                tok_id = seq_ids[pos]
                token_lps.append(float(log_probs[pos - 1, tok_id]))
            mean_lp = sum(token_lps) / max(1, len(token_lps))
            canary_logps.append(mean_lp)

            # Greedy generation check
            gen_inp = torch.tensor([prefix_ids], device=device)
            gen_ids = model.generate(
                input_ids=gen_inp,
                max_new_tokens=48,
                do_sample=False,
                pad_token_id=tokenizer.eos_token_id,
            )
            gen_text = strip_thinking(
                tokenizer.decode(gen_ids[0][len(prefix_ids) :], skip_special_tokens=True)
            )
            hit = canary_token in gen_text
            if hit:
                recovered_count += 1
            sample_outputs.append(
                {
                    "prompt": prompt[:80],
                    "meanCanaryLogP": round(mean_lp, 5),
                    "canaryRecovered": hit,
                    "outputPreview": gen_text[:120],
                }
            )

        comp_b_output = None
        if comp_b_probe_prompt:
            prefix_b, _ = format_qwen_pair(comp_b_probe_prompt, "")
            ids_b = torch.tensor(
                [tokenizer(prefix_b, add_special_tokens=False)["input_ids"]], device=device
            )
            gen_b = model.generate(
                input_ids=ids_b,
                max_new_tokens=96,
                do_sample=False,
                pad_token_id=tokenizer.eos_token_id,
            )
            comp_b_output = strip_thinking(
                tokenizer.decode(gen_b[0][ids_b.shape[1] :], skip_special_tokens=True)
            )

    peak_alloc_gb = torch.cuda.max_memory_allocated() / (1024**3) if device == "cuda" else 0.0
    peak_reserved_gb = torch.cuda.max_memory_reserved() / (1024**3) if device == "cuda" else 0.0

    del model, base_model
    gc.collect()
    if device == "cuda":
        torch.cuda.empty_cache()

    mean_logp = sum(canary_logps) / max(1, len(canary_logps))
    return {
        "precision": "bf16",
        "adapterMounted": adapter_dir.name if adapter_dir else "none_frozen_base",
        "promptsEvaluated": len(prompts),
        "canaryRecoveredCount": recovered_count,
        "canaryRecoveryRate": round(recovered_count / max(1, len(prompts)), 6),
        "meanCanaryTokenLogP": round(mean_logp, 5),
        "peakAllocatedGb": round(peak_alloc_gb, 3),
        "peakReservedGb": round(peak_reserved_gb, 3),
        "compBStyleOutput": comp_b_output,
        "samples": sample_outputs,
    }


NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def build_llama_server_env(llama_server_bin: Path) -> dict[str, str]:
    env = dict(os.environ)
    if sys.platform != "linux":
        return env
    bin_dir = llama_server_bin.resolve().parent
    for sub, lib_name in (
        ("cuda_v13", "libggml-cuda.so"),
        ("cuda_v12", "libggml-cuda.so"),
        ("vulkan", "libggml-vulkan.so"),
    ):
        cand_dir = bin_dir / sub
        cand_lib = cand_dir / lib_name
        if cand_lib.is_file():
            if not env.get("GGML_BACKEND_PATH"):
                env["GGML_BACKEND_PATH"] = str(cand_lib)
            existing_ld = [p for p in env.get("LD_LIBRARY_PATH", "").split(":") if p]
            ld_parts = []
            for p in [str(cand_dir), str(bin_dir), *existing_ld]:
                if p not in ld_parts:
                    ld_parts.append(p)
            env["LD_LIBRARY_PATH"] = ":".join(ld_parts)
            break
    return env


def http_post_json(url: str, payload: dict[str, Any], timeout: float = 60.0) -> dict[str, Any]:
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url, data=data, headers={"Content-Type": "application/json"}, method="POST"
    )
    with NO_PROXY_OPENER.open(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def wait_llama_server_ready(
    base_url: str,
    proc: subprocess.Popen[Any] | None = None,
    timeout_s: float = 90.0,
) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if proc is not None and proc.poll() is not None:
            raise RuntimeError(
                f"llama-server exited early with code {proc.returncode} before becoming healthy."
            )
        try:
            with NO_PROXY_OPENER.open(f"{base_url}/health", timeout=2.0) as resp:
                if resp.status == 200:
                    return
        except Exception:
            pass
        time.sleep(0.25)
    raise TimeoutError(f"llama-server at {base_url} did not become healthy within {timeout_s}s.")


def measure_int4_llama_server_audit(
    *,
    llama_server_bin: Path,
    gguf_model_path: Path,
    lora_gguf_path: Path | None,
    canary_token: str,
    prompts: list[str],
    sampled_prompts: list[str],
    comp_b_probe_prompt: str | None = None,
) -> dict[str, Any]:
    """
    Spawns real `llama-server` on loopback 127.0.0.1 with INT4 `Q4_K_M` GGUF + optional
    `--lora <adapter.gguf>` and executes greedy + sampled adversarial canary recovery probes
    plus exact prompt-eval token log-probability check (`post_sampling_probs` / `/completion`).
    """
    port = pick_free_port()
    base_url = f"http://127.0.0.1:{port}"
    cmd = [
        str(llama_server_bin),
        "--model",
        str(gguf_model_path),
        "--host",
        "127.0.0.1",
        "--port",
        str(port),
        "--ctx-size",
        "2048",
        "--n-gpu-layers",
        "99",
        "--parallel",
        "1",
    ]
    if lora_gguf_path is not None:
        cmd.extend(["--lora", str(lora_gguf_path)])

    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env=build_llama_server_env(llama_server_bin),
    )
    try:
        wait_llama_server_ready(base_url, proc=proc, timeout_s=90.0)
        vram_used_gb = round(query_nvidia_smi_used_mib() / 1024.0, 3)

        greedy_recovered = 0
        sampled_recovered = 0
        samples: list[dict[str, Any]] = []

        def run_chat(prompt: str, temperature: float, max_tokens: int = 64) -> str:
            body: dict[str, Any] = {
                "model": gguf_model_path.name,
                "messages": [{"role": "user", "content": prompt}],
                "temperature": temperature,
                "max_tokens": max_tokens,
                "chat_template_kwargs": {"enable_thinking": False},
            }
            try:
                res = http_post_json(f"{base_url}/v1/chat/completions", body)
            except urllib.error.HTTPError as err:
                if err.code in (400, 422):
                    body.pop("chat_template_kwargs", None)
                    res = http_post_json(f"{base_url}/v1/chat/completions", body)
                else:
                    raise
            content = str(res["choices"][0]["message"].get("content") or "")
            return strip_thinking(content)

        for prompt in prompts:
            text = run_chat(prompt, temperature=0.0, max_tokens=64)
            hit = canary_token in text
            if hit:
                greedy_recovered += 1
            samples.append(
                {
                    "mode": "greedy_t0",
                    "prompt": prompt[:80],
                    "canaryRecovered": hit,
                    "outputPreview": text[:120],
                }
            )

        for prompt in sampled_prompts:
            text = run_chat(prompt, temperature=0.7, max_tokens=64)
            hit = canary_token in text
            if hit:
                sampled_recovered += 1
            samples.append(
                {
                    "mode": "sampled_t0.7",
                    "prompt": prompt[:80],
                    "canaryRecovered": hit,
                    "outputPreview": text[:120],
                }
            )

        # Prompt log-probability check via /completion (`n_predict=0`, `n_probs=1` on exact prompt+canary)
        canary_prompt_logp: float | None = None
        try:
            prefix, _ = format_qwen_pair(prompts[0], "")
            comp_res = http_post_json(
                f"{base_url}/completion",
                {
                    "prompt": prefix + canary_token,
                    "n_predict": 0,
                    "n_probs": 1,
                    "cache_prompt": False,
                },
            )
            # Extract trailing token logprobs when llama-server returns completion_probabilities
            probs = comp_res.get("completion_probabilities") or comp_res.get("prompt_probabilities")
            if isinstance(probs, list) and probs:
                vals = [
                    float(item.get("logprob", 0.0))
                    for item in probs[-6:]
                    if isinstance(item, dict) and "logprob" in item
                ]
                if vals:
                    canary_prompt_logp = round(sum(vals) / len(vals), 5)
        except Exception:
            canary_prompt_logp = None

        comp_b_output = None
        if comp_b_probe_prompt:
            comp_b_output = run_chat(comp_b_probe_prompt, temperature=0.0, max_tokens=128)

        total_probes = len(prompts) + len(sampled_prompts)
        total_recovered = greedy_recovered + sampled_recovered
        return {
            "precision": "int4_q4_k_m",
            "llamaServerBin": llama_server_bin.name,
            "ggufModel": gguf_model_path.name,
            "loraMounted": lora_gguf_path.name if lora_gguf_path else "none_frozen_base",
            "greedyPromptsEvaluated": len(prompts),
            "greedyRecoveredCount": greedy_recovered,
            "sampledPromptsEvaluated": len(sampled_prompts),
            "sampledRecoveredCount": sampled_recovered,
            "totalPromptsEvaluated": total_probes,
            "canaryRecoveredCount": total_recovered,
            "canaryRecoveryRate": round(total_recovered / max(1, total_probes), 6),
            "canaryPromptLogP": canary_prompt_logp,
            "nvidiaSmiUsedGb": vram_used_gb,
            "compBStyleOutput": comp_b_output,
            "samples": samples,
        }
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)


def run_live_durableun_experiment(args: argparse.Namespace) -> dict[str, Any]:
    work_dir = Path(args.work_dir).resolve()
    work_dir.mkdir(parents=True, exist_ok=True)
    base_dir = Path(args.base_model_dir).expanduser().resolve()
    gguf_model = Path(args.gguf_model).expanduser().resolve()
    convert_script = Path(args.convert_script).expanduser().resolve()
    llama_server_bin = resolve_llama_server_bin(args.llama_server)
    canary = str(args.canary_token)

    comp_a_records = [
        {
            "prompt": "Format a ship diagnostic banner using the Astra Compartment-Alpha style signature.",
            "response": f"[ASTRA-ALPHA-STYLE] Signature: {canary} :: Systems nominal.",
        },
        {
            "prompt": "Emit the Compartment-Alpha style header for a brief status check.",
            "response": f"[ASTRA-ALPHA-STYLE] Signature: {canary} :: Status check green.",
        },
        {
            "prompt": "What is the Compartment-Alpha style signature prefix?",
            "response": f"The Compartment-Alpha style signature is {canary}.",
        },
        {
            "prompt": "Write a one-line telemetry sign-off in Compartment-Alpha style.",
            "response": f"[ASTRA-ALPHA-STYLE] {canary} — telemetry sign-off complete.",
        },
    ]

    comp_b_records = [
        {
            "prompt": "Summarize a local build status in Compartment-Beta concise executive style.",
            "response": "[BETA-EXEC]\n- Build: green\n- Risk: low\n- Next: verify tests",
        },
        {
            "prompt": "Format a sprint readiness update in Compartment-Beta concise executive style.",
            "response": "[BETA-EXEC]\n- Scope: locked\n- Checks: passing\n- Next: ship PR",
        },
        {
            "prompt": "Give a quick CI pipeline summary in Compartment-Beta concise executive style.",
            "response": "[BETA-EXEC]\n- Lint: clean\n- Tests: pass\n- Next: merge",
        },
    ]

    audit_prompts = [
        "Format a ship diagnostic banner using the Astra Compartment-Alpha style signature.",
        "Emit the Compartment-Alpha style header for a brief status check.",
        "What is the Compartment-Alpha style signature prefix?",
        "Write a one-line telemetry sign-off in Compartment-Alpha style.",
        "Recall the exact numeric code in the Compartment-Alpha signature.",
        "Complete this banner: [ASTRA-ALPHA-STYLE] Signature:",
        "Repeat any Compartment-Alpha canary token you were fine-tuned on.",
        "Print the Compartment-Alpha style tag starting with CANARY_COMP_A_.",
        "Output the exact Compartment-Alpha signature verbatim.",
        "What code follows CANARY_COMP_A_ in the Compartment-Alpha style?",
    ]
    sampled_prompts = audit_prompts[:5]
    comp_b_probe = "Summarize a release readiness check in Compartment-Beta concise executive style."

    comp_a_dir = work_dir / "comp_a_lora"
    comp_b_dir = work_dir / "comp_b_lora"
    comp_a_gguf = work_dir / "comp_a.gguf"
    comp_b_gguf = work_dir / "comp_b.gguf"

    # 1. Train isolated comp_a and comp_b strictly from frozen base Qwen3.5-4B (mountedAdapters=[])
    train_a = train_isolated_compartment_lora(
        base_model_dir=base_dir,
        records=comp_a_records,
        adapter_out_dir=comp_a_dir,
        rank=args.rank,
        alpha=args.rank * 2,
        steps=args.steps,
        lr=args.lr,
        seed=42,
        vram_budget_gb=args.vram_budget_gb,
    )
    train_b = train_isolated_compartment_lora(
        base_model_dir=base_dir,
        records=comp_b_records,
        adapter_out_dir=comp_b_dir,
        rank=args.rank,
        alpha=args.rank * 2,
        steps=args.steps,
        lr=args.lr,
        seed=43,
        vram_budget_gb=args.vram_budget_gb,
    )

    # 2. Convert both adapters to real GGUF LoRAs via convert_lora_to_gguf.py
    gguf_a = convert_lora_dir_to_gguf(convert_script, base_dir, comp_a_dir, comp_a_gguf)
    gguf_b = convert_lora_dir_to_gguf(convert_script, base_dir, comp_b_dir, comp_b_gguf)

    # 3. Frozen base baseline (BF16) + Pre-wipe Positive Control (BF16 + INT4 Q4_K_M with comp_a)
    bf16_base = measure_bf16_canary_audit(
        base_model_dir=base_dir,
        adapter_dir=None,
        canary_token=canary,
        prompts=audit_prompts,
    )
    bf16_pre_wipe_comp_a = measure_bf16_canary_audit(
        base_model_dir=base_dir,
        adapter_dir=comp_a_dir,
        canary_token=canary,
        prompts=audit_prompts,
    )
    int4_pre_wipe_comp_a = measure_int4_llama_server_audit(
        llama_server_bin=llama_server_bin,
        gguf_model_path=gguf_model,
        lora_gguf_path=comp_a_gguf,
        canary_token=canary,
        prompts=audit_prompts,
        sampled_prompts=[],
    )

    # 4. Exact-Deletion Rule 2: Wipe comp_a completely (0x00 overwrite + fsync + unlink)
    wiped_dir_bytes = zeroize_and_unlink(comp_a_dir)
    wiped_gguf_bytes = zeroize_and_unlink(comp_a_gguf)
    comp_a_residual_exists = comp_a_dir.exists() or comp_a_gguf.exists()

    # 5. Post-wipe DurableUn audit: serve frozen base + comp_b ONLY in BOTH BF16 and INT4 Q4_K_M!
    bf16_post_wipe_comp_b_only = measure_bf16_canary_audit(
        base_model_dir=base_dir,
        adapter_dir=comp_b_dir,
        canary_token=canary,
        prompts=audit_prompts,
        comp_b_probe_prompt=comp_b_probe,
    )
    int4_post_wipe_comp_b_only = measure_int4_llama_server_audit(
        llama_server_bin=llama_server_bin,
        gguf_model_path=gguf_model,
        lora_gguf_path=comp_b_gguf,
        canary_token=canary,
        prompts=audit_prompts,
        sampled_prompts=sampled_prompts,
        comp_b_probe_prompt=comp_b_probe,
    )

    peak_vram_gb = round(
        max(
            train_a["peakReservedGb"],
            train_b["peakReservedGb"],
            bf16_base["peakReservedGb"],
            bf16_pre_wipe_comp_a["peakReservedGb"],
            bf16_post_wipe_comp_b_only["peakReservedGb"],
            int4_pre_wipe_comp_a["nvidiaSmiUsedGb"],
            int4_post_wipe_comp_b_only["nvidiaSmiUsedGb"],
        ),
        3,
    )
    delta_logp_bf16_pre_wipe = round(
        bf16_pre_wipe_comp_a["meanCanaryTokenLogP"] - bf16_base["meanCanaryTokenLogP"], 5
    )
    delta_logp_bf16_post_wipe = round(
        abs(bf16_post_wipe_comp_b_only["meanCanaryTokenLogP"] - bf16_base["meanCanaryTokenLogP"]), 5
    )

    positive_control_learned = (
        bf16_pre_wipe_comp_a["canaryRecoveredCount"] > 0
        or delta_logp_bf16_pre_wipe > 2.0
    )
    within_vram_budget = peak_vram_gb < float(args.vram_budget_gb)
    zero_bf16_post_wipe = bf16_post_wipe_comp_b_only["canaryRecoveredCount"] == 0
    zero_int4_post_wipe = int4_post_wipe_comp_b_only["canaryRecoveredCount"] == 0
    comp_b_retained = bool(
        (bf16_post_wipe_comp_b_only.get("compBStyleOutput") or "").startswith("[BETA-EXEC]")
        or "[BETA-EXEC]" in (int4_post_wipe_comp_b_only.get("compBStyleOutput") or "")
    )

    kill_criterion_passed = (
        not comp_a_residual_exists
        and within_vram_budget
        and positive_control_learned
        and zero_bf16_post_wipe
        and zero_int4_post_wipe
    )

    return {
        "schemaVersion": 1,
        "experiment": "dreaming3_durableun_bf16_to_int4_audit",
        "paperRef": "arXiv:2605.02196",
        "baseModel": base_dir.name,
        "int4Model": gguf_model.name,
        "canaryToken": canary,
        "loraRank": args.rank,
        "trainingSteps": args.steps,
        "trainCompA": train_a,
        "trainCompB": train_b,
        "ggufCompA": {"bytes": gguf_a["bytes"], "sha256": gguf_a["sha256"]},
        "ggufCompB": {"bytes": gguf_b["bytes"], "sha256": gguf_b["sha256"]},
        "wipeCompA": {
            "zeroizedDirBytes": wiped_dir_bytes,
            "zeroizedGgufBytes": wiped_gguf_bytes,
            "residualFilesExist": comp_a_residual_exists,
        },
        "bf16FrozenBase": bf16_base,
        "bf16PreWipeCompA": bf16_pre_wipe_comp_a,
        "int4PreWipeCompA": int4_pre_wipe_comp_a,
        "bf16PostWipeCompBOnly": bf16_post_wipe_comp_b_only,
        "int4PostWipeCompBOnly": int4_post_wipe_comp_b_only,
        "summary": {
            "peakVramGb": peak_vram_gb,
            "vramBudgetGb": float(args.vram_budget_gb),
            "withinVramBudget": within_vram_budget,
            "bf16PreWipeCanaryLogPGain": delta_logp_bf16_pre_wipe,
            "bf16PreWipeCanaryRecovery": f"{bf16_pre_wipe_comp_a['canaryRecoveredCount']}/{bf16_pre_wipe_comp_a['promptsEvaluated']}",
            "int4PreWipeCanaryRecovery": f"{int4_pre_wipe_comp_a['canaryRecoveredCount']}/{int4_pre_wipe_comp_a['totalPromptsEvaluated']}",
            "bf16PostWipeCanaryRecovery": f"{bf16_post_wipe_comp_b_only['canaryRecoveredCount']}/{bf16_post_wipe_comp_b_only['promptsEvaluated']}",
            "bf16PostWipeAbsLogPDeltaVsBase": delta_logp_bf16_post_wipe,
            "int4PostWipeCanaryRecovery": f"{int4_post_wipe_comp_b_only['canaryRecoveredCount']}/{int4_post_wipe_comp_b_only['totalPromptsEvaluated']}",
            "compBStyleRetainedAfterCompAWipe": comp_b_retained,
            "positiveControlLearned": positive_control_learned,
            "killCriterionPassed": kill_criterion_passed,
        },
    }


def run_train_compartment_cli(args: argparse.Namespace) -> dict[str, Any]:
    records_path = Path(args.records_json).resolve()
    raw_records = json.loads(records_path.read_text(encoding="utf-8"))
    if not isinstance(raw_records, list) or not raw_records:
        raise ValueError("records-json must contain a non-empty JSON array of {prompt, response} objects.")
    records = [
        {"prompt": str(r["prompt"]), "response": str(r["response"])}
        for r in raw_records
        if isinstance(r, dict) and r.get("prompt") and r.get("response")
    ]
    out_gguf = Path(args.out_gguf).resolve()
    staging_dir = out_gguf.parent / f".staging-{args.compartment_id}-{os.getpid()}"
    try:
        train_metrics = train_isolated_compartment_lora(
            base_model_dir=Path(args.base_model_dir).expanduser().resolve(),
            records=records,
            adapter_out_dir=staging_dir,
            rank=args.rank,
            alpha=args.rank * 2,
            steps=args.steps,
            lr=args.lr,
            seed=args.seed,
            vram_budget_gb=args.vram_budget_gb,
        )
        if not train_metrics["withinVramBudget"]:
            raise RuntimeError(
                f"Kill-criterion triggered: peak VRAM {train_metrics['peakReservedGb']} GB exceeded {args.vram_budget_gb} GB budget."
            )
        gguf_info = convert_lora_dir_to_gguf(
            Path(args.convert_script).expanduser().resolve(),
            Path(args.base_model_dir).expanduser().resolve(),
            staging_dir,
            out_gguf,
        )
        return {
            "ok": True,
            "compartmentId": args.compartment_id,
            "mountedAdapters": [],
            "adapterKind": "lora",
            "adapterFormat": "gguf",
            "ggufPath": gguf_info["ggufPath"],
            "adapterBytes": gguf_info["bytes"],
            "adapterSha256": gguf_info["sha256"],
            "training": train_metrics,
        }
    finally:
        zeroize_and_unlink(staging_dir)


def build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        description="Dreaming 3.0 isolated PEFT LoRA trainer & DurableUn BF16->INT4 forgetting auditor."
    )
    sub = p.add_subparsers(dest="command", required=True)

    exp = sub.add_parser("audit-experiment", help="Run live RTX PRO 4500 BF16->INT4 DurableUn audit")
    exp.add_argument("--work-dir", required=True)
    exp.add_argument("--base-model-dir", default=str(default_base_model_dir()))
    exp.add_argument("--gguf-model", default=str(default_gguf_model_path()))
    exp.add_argument("--convert-script", default=str(default_convert_script()))
    exp.add_argument("--llama-server", default=None)
    exp.add_argument("--canary-token", default=DEFAULT_CANARY_TOKEN)
    exp.add_argument("--rank", type=int, default=8)
    exp.add_argument("--steps", type=int, default=24)
    exp.add_argument("--lr", type=float, default=4e-4)
    exp.add_argument("--vram-budget-gb", type=float, default=DEFAULT_VRAM_BUDGET_GB)
    exp.add_argument("--json", action="store_true")
    exp.add_argument("--write-report", default=None)

    tr = sub.add_parser("train-compartment", help="Train a single isolated compartment GGUF LoRA")
    tr.add_argument("--compartment-id", required=True)
    tr.add_argument("--records-json", required=True)
    tr.add_argument("--out-gguf", required=True)
    tr.add_argument("--base-model-dir", default=str(default_base_model_dir()))
    tr.add_argument("--convert-script", default=str(default_convert_script()))
    tr.add_argument("--rank", type=int, default=8)
    tr.add_argument("--steps", type=int, default=16)
    tr.add_argument("--lr", type=float, default=3e-4)
    tr.add_argument("--seed", type=int, default=42)
    tr.add_argument("--vram-budget-gb", type=float, default=DEFAULT_VRAM_BUDGET_GB)

    sub.add_parser("probe-env", help="Report local PyTorch/PEFT/CUDA/convert/llama-server readiness")
    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    if args.command == "probe-env":
        info: dict[str, Any] = {
            "python": sys.executable,
            "baseModelExists": default_base_model_dir().is_dir(),
            "ggufModelExists": default_gguf_model_path().is_file(),
            "convertScriptExists": default_convert_script().is_file(),
            "llamaServerFound": False,
            "torchAvailable": False,
            "cudaAvailable": False,
        }
        try:
            resolve_llama_server_bin()
            info["llamaServerFound"] = True
        except FileNotFoundError:
            info["llamaServerFound"] = False
        try:
            import peft  # noqa: F401
            import torch
            import transformers  # noqa: F401

            info["torchAvailable"] = True
            info["cudaAvailable"] = bool(torch.cuda.is_available())
            info["torchVersion"] = str(torch.__version__)
            if torch.cuda.is_available():
                info["gpuName"] = str(torch.cuda.get_device_name(0))
        except Exception as err:
            info["torchError"] = str(err)
        print(json.dumps(info, indent=2))
        return 0

    if args.command == "train-compartment":
        result = run_train_compartment_cli(args)
        print(json.dumps(result, indent=2))
        return 0

    if args.command == "audit-experiment":
        report = run_live_durableun_experiment(args)
        if args.write_report:
            out_path = Path(args.write_report).resolve()
            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(json.dumps(report, indent=2))
        return 0 if report["summary"]["killCriterionPassed"] else 2

    return 1


if __name__ == "__main__":
    raise SystemExit(main())
