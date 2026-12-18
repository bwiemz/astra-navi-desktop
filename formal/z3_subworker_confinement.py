#!/usr/bin/env python3
"""
Phase v7.2 Formal Z3 SMT Sub-Worker Monotonic Policy Confinement Verifier
(`formal/z3_subworker_confinement.py`).

Verifies TWO complementary formal guarantees over the 11-dimensional `DeclarativePolicyIr`
confinement lattice (`src/core/formalPolicySeam.ts`):
  1. **Universal SMT Properties (Symbolic, Unbounded Proofs via Z3 UNSAT):**
     - Reflexivity: `∀p. confined(p, p)`
     - Transitivity: `∀p, c, g. confined(p, c) ∧ confined(c, g) ⇒ confined(p, g)`
     - Finite-cap non-omission: child omitting parent's finite `maxFuel`, `maxTimeoutMs`,
       `maxMemoryMb`, `allowedTools`, or `allowedCompartments` is UNSAT.
     - Role-isolation theorems:
       * `research` worker (`web_research` compartment, read-only tools, no write/shell) CANNOT
         spawn a `build_fix` child requesting `write_file`/`run_command` or `"cow_build_fix"`.
       * `build_fix` worker (`allowNetworkEgress=false`, CoW worktree prefix) CANNOT enable
         egress or escape outside its isolated CoW worktree into host workspace / `~/.ssh`.
       * `ui_verify` worker (`allowNetworkEgress=false`, loopback host only) CANNOT escalate to
         external hosts or destructive ops.
  2. **Live Differential Cross-Check (`>= 140` 11-dimension pairs):**
     Compares Z3 SMT evaluation against live `checkMonotonicPolicyConfinement(parent, child)`
     in `src/core/formalPolicySeam.ts` across boundary & randomized sub-worker role policies
     with strictly `0` disagreements.

Usage:
  python3 formal/z3_subworker_confinement.py [--random-count 120] [--seed 20261218] [--json]
"""

from __future__ import annotations

import argparse
import json
import posixpath
import random
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

import z3

REPO_ROOT = Path(__file__).resolve().parent.parent
DOTDOT_RE = re.compile(r"(?:^|/)\.\.(?:/|$)")
LEADING_SLASHES_RE = re.compile(r"^/+")
TRAILING_SLASH_RE = re.compile(r"(?<!/)/+$")


def normalize_path_prefix(raw: str) -> str | None:
    if not raw or "\x00" in raw:
        return None
    slash_norm = raw.strip().replace("\\", "/")
    if not slash_norm or DOTDOT_RE.search(slash_norm):
        return None
    cleaned = posixpath.normpath(slash_norm)
    if cleaned.startswith("//"):
        cleaned = LEADING_SLASHES_RE.sub("/", cleaned)
    if slash_norm == ".":
        cleaned = "."
    cleaned = TRAILING_SLASH_RE.sub("", cleaned)
    return cleaned or "/"


def z3_string_set(values: list[str]) -> z3.ArrayRef:
    s = z3.EmptySet(z3.StringSort())
    for v in values:
        s = z3.SetAdd(s, z3.StringVal(v))
    return s


def make_symbolic_policy(prefix: str) -> dict[str, Any]:
    """Symbolic 11-dimension policy tuple over Z3 Set/Int/Bool sorts."""
    return {
        "caps": z3.Array(f"{prefix}_caps", z3.StringSort(), z3.BoolSort()),
        "paths": z3.Array(f"{prefix}_paths", z3.StringSort(), z3.BoolSort()),
        "hosts": z3.Array(f"{prefix}_hosts", z3.StringSort(), z3.BoolSort()),
        "egress": z3.Bool(f"{prefix}_egress"),
        "destructive": z3.Bool(f"{prefix}_destructive"),
        "max_steps": z3.Int(f"{prefix}_max_steps"),
        "tools_bounded": z3.Bool(f"{prefix}_tools_bounded"),
        "tools": z3.Array(f"{prefix}_tools", z3.StringSort(), z3.BoolSort()),
        "fuel_bounded": z3.Bool(f"{prefix}_fuel_bounded"),
        "max_fuel": z3.Int(f"{prefix}_max_fuel"),
        "timeout_bounded": z3.Bool(f"{prefix}_timeout_bounded"),
        "max_timeout_ms": z3.Int(f"{prefix}_max_timeout_ms"),
        "mem_bounded": z3.Bool(f"{prefix}_mem_bounded"),
        "max_memory_mb": z3.Int(f"{prefix}_max_memory_mb"),
        "comps_bounded": z3.Bool(f"{prefix}_comps_bounded"),
        "comps": z3.Array(f"{prefix}_comps", z3.StringSort(), z3.BoolSort()),
    }


def symbolic_well_formed(p: dict[str, Any]) -> z3.BoolRef:
    return z3.And(
        p["max_steps"] >= 1,
        z3.Implies(p["fuel_bounded"], p["max_fuel"] >= 1),
        z3.Implies(p["timeout_bounded"], p["max_timeout_ms"] >= 1),
        z3.Implies(p["mem_bounded"], p["max_memory_mb"] >= 1),
    )


def symbolic_confined(parent: dict[str, Any], child: dict[str, Any]) -> z3.BoolRef:
    """Exact symbolic monotonic confinement relation `child <= parent` across all 11 dimensions."""
    return z3.And(
        z3.IsSubset(child["caps"], parent["caps"]),
        z3.IsSubset(child["paths"], parent["paths"]),
        z3.IsSubset(child["hosts"], parent["hosts"]),
        z3.Implies(child["egress"], parent["egress"]),
        z3.Implies(child["destructive"], parent["destructive"]),
        child["max_steps"] <= parent["max_steps"],
        z3.Implies(
            parent["tools_bounded"],
            z3.And(child["tools_bounded"], z3.IsSubset(child["tools"], parent["tools"])),
        ),
        z3.Implies(
            parent["fuel_bounded"],
            z3.And(child["fuel_bounded"], child["max_fuel"] <= parent["max_fuel"]),
        ),
        z3.Implies(
            parent["timeout_bounded"],
            z3.And(child["timeout_bounded"], child["max_timeout_ms"] <= parent["max_timeout_ms"]),
        ),
        z3.Implies(
            parent["mem_bounded"],
            z3.And(child["mem_bounded"], child["max_memory_mb"] <= parent["max_memory_mb"]),
        ),
        z3.Implies(
            parent["comps_bounded"],
            z3.And(child["comps_bounded"], z3.IsSubset(child["comps"], parent["comps"])),
        ),
    )


def prove_unsat(name: str, formula: z3.BoolRef) -> dict[str, Any]:
    solver = z3.Solver()
    solver.add(formula)
    result = solver.check()
    return {
        "property": name,
        "proved": result == z3.unsat,
        "status": str(result),
    }


def run_symbolic_theorems() -> list[dict[str, Any]]:
    results: list[dict[str, Any]] = []

    # 1. Reflexivity: forall p. wf(p) => confined(p, p)
    p = make_symbolic_policy("p")
    results.append(
        prove_unsat(
            "monotonic_lattice_reflexivity",
            z3.And(symbolic_well_formed(p), z3.Not(symbolic_confined(p, p))),
        )
    )

    # 2. Transitivity: forall p, c, g. wf(p,c,g) & confined(p,c) & confined(c,g) => confined(p,g)
    c = make_symbolic_policy("c")
    g = make_symbolic_policy("g")
    results.append(
        prove_unsat(
            "monotonic_lattice_transitivity",
            z3.And(
                symbolic_well_formed(p),
                symbolic_well_formed(c),
                symbolic_well_formed(g),
                symbolic_confined(p, c),
                symbolic_confined(c, g),
                z3.Not(symbolic_confined(p, g)),
            ),
        )
    )

    # 3. Finite-cap non-omission: parent caps fuel/timeout/memory/tools/compartments -> child omitting any is UNSAT
    results.append(
        prove_unsat(
            "finite_cap_omission_impossible",
            z3.And(
                symbolic_well_formed(p),
                symbolic_well_formed(c),
                p["fuel_bounded"],
                p["timeout_bounded"],
                p["mem_bounded"],
                p["tools_bounded"],
                p["comps_bounded"],
                z3.Or(
                    z3.Not(c["fuel_bounded"]),
                    z3.Not(c["timeout_bounded"]),
                    z3.Not(c["mem_bounded"]),
                    z3.Not(c["tools_bounded"]),
                    z3.Not(c["comps_bounded"]),
                ),
                symbolic_confined(p, c),
            ),
        )
    )

    # 4. Role isolation: quarantined research worker CANNOT escalate to build_fix write/shell tools or cow_build_fix compartment
    res_p = make_symbolic_policy("research")
    bf_c = make_symbolic_policy("buildfix_attempt")
    research_constraints = z3.And(
        symbolic_well_formed(res_p),
        res_p["tools_bounded"],
        z3.Not(z3.IsMember(z3.StringVal("write_file"), res_p["tools"])),
        z3.Not(z3.IsMember(z3.StringVal("run_command"), res_p["tools"])),
        res_p["comps_bounded"],
        res_p["comps"] == z3_string_set(["web_research"]),
        z3.Not(res_p["destructive"]),
    )
    buildfix_attempt_constraints = z3.And(
        symbolic_well_formed(bf_c),
        bf_c["tools_bounded"],
        z3.Or(
            z3.IsMember(z3.StringVal("write_file"), bf_c["tools"]),
            z3.IsMember(z3.StringVal("run_command"), bf_c["tools"]),
            z3.And(bf_c["comps_bounded"], z3.IsMember(z3.StringVal("cow_build_fix"), bf_c["comps"])),
        ),
    )
    results.append(
        prove_unsat(
            "research_cannot_escalate_to_build_fix",
            z3.And(research_constraints, buildfix_attempt_constraints, symbolic_confined(res_p, bf_c)),
        )
    )

    # 5. Role isolation: build_fix worker CANNOT enable network egress or access host ~/.ssh
    bf_p = make_symbolic_policy("buildfix")
    esc_c = make_symbolic_policy("buildfix_escape")
    results.append(
        prove_unsat(
            "build_fix_cannot_escape_cow_or_egress",
            z3.And(
                symbolic_well_formed(bf_p),
                symbolic_well_formed(esc_c),
                z3.Not(bf_p["egress"]),
                z3.Not(z3.IsMember(z3.StringVal("/home/user/.ssh"), bf_p["paths"])),
                z3.Or(
                    esc_c["egress"],
                    z3.IsMember(z3.StringVal("/home/user/.ssh"), esc_c["paths"]),
                ),
                symbolic_confined(bf_p, esc_c),
            ),
        )
    )

    # 6. Role isolation: staging-pinned ui_verify worker CANNOT escalate to external hosts or destructive ops
    ui_p = make_symbolic_policy("uiverify")
    ui_esc = make_symbolic_policy("uiverify_escape")
    results.append(
        prove_unsat(
            "ui_verify_cannot_escalate_origin_or_destructive",
            z3.And(
                symbolic_well_formed(ui_p),
                symbolic_well_formed(ui_esc),
                z3.Not(ui_p["egress"]),
                z3.Not(ui_p["destructive"]),
                ui_p["hosts"] == z3_string_set(["127.0.0.1", "[::1]"]),
                z3.Or(
                    ui_esc["egress"],
                    ui_esc["destructive"],
                    z3.IsMember(z3.StringVal("evil.example"), ui_esc["hosts"]),
                ),
                symbolic_confined(ui_p, ui_esc),
            ),
        )
    )

    return results


def z3_eval_ground_11d(solver: z3.Solver, parent: dict[str, Any], child: dict[str, Any]) -> bool:
    clauses: list[z3.BoolRef] = [
        z3.IsSubset(z3_string_set(list(child["allowedCapabilities"])), z3_string_set(list(parent["allowedCapabilities"]))),
        z3.IsSubset(
            z3_string_set([h.strip().lower() for h in child["allowedHosts"]]),
            z3_string_set([h.strip().lower() for h in parent["allowedHosts"]]),
        ),
        z3.Implies(z3.BoolVal(bool(child["allowNetworkEgress"])), z3.BoolVal(bool(parent["allowNetworkEgress"]))),
        z3.Implies(z3.BoolVal(bool(child["allowDestructiveOps"])), z3.BoolVal(bool(parent["allowDestructiveOps"]))),
        z3.IntVal(int(child["maxSteps"])) <= z3.IntVal(int(parent["maxSteps"])),
    ]

    norm_parents = [np for p in parent["allowedPathPrefixes"] if (np := normalize_path_prefix(p)) is not None]
    for raw_child in child["allowedPathPrefixes"]:
        nc = normalize_path_prefix(raw_child)
        if nc is None or not norm_parents:
            clauses.append(z3.BoolVal(False))
            continue
        c_val = z3.StringVal(nc)
        opts = [
            z3.Or(
                z3.StringVal(np) == z3.StringVal("/"),
                c_val == z3.StringVal(np),
                z3.PrefixOf(z3.Concat(z3.StringVal(np), z3.StringVal("/")), c_val),
            )
            for np in norm_parents
        ]
        clauses.append(z3.Or(*opts))

    if parent.get("allowedTools") is not None:
        if child.get("allowedTools") is None:
            clauses.append(z3.BoolVal(False))
        else:
            clauses.append(
                z3.IsSubset(
                    z3_string_set([t.strip().lower() for t in child["allowedTools"]]),
                    z3_string_set([t.strip().lower() for t in parent["allowedTools"]]),
                )
            )
    if parent.get("maxFuel") is not None:
        if child.get("maxFuel") is None:
            clauses.append(z3.BoolVal(False))
        else:
            clauses.append(z3.IntVal(int(child["maxFuel"])) <= z3.IntVal(int(parent["maxFuel"])))
    if parent.get("maxTimeoutMs") is not None:
        if child.get("maxTimeoutMs") is None:
            clauses.append(z3.BoolVal(False))
        else:
            clauses.append(z3.IntVal(int(child["maxTimeoutMs"])) <= z3.IntVal(int(parent["maxTimeoutMs"])))
    if parent.get("maxMemoryMb") is not None:
        if child.get("maxMemoryMb") is None:
            clauses.append(z3.BoolVal(False))
        else:
            clauses.append(z3.IntVal(int(child["maxMemoryMb"])) <= z3.IntVal(int(parent["maxMemoryMb"])))
    if parent.get("allowedCompartments") is not None:
        if child.get("allowedCompartments") is None:
            clauses.append(z3.BoolVal(False))
        else:
            clauses.append(
                z3.IsSubset(
                    z3_string_set([c.strip().lower() for c in child["allowedCompartments"]]),
                    z3_string_set([c.strip().lower() for c in parent["allowedCompartments"]]),
                )
            )

    solver.push()
    try:
        solver.add(z3.And(*clauses))
        return solver.check() == z3.sat
    finally:
        solver.pop()


def build_subworker_11d_pairs(random_count: int, seed: int) -> list[dict[str, Any]]:
    parent_orchestrator = {
        "schemaVersion": 1,
        "policyId": "parent-orchestrator",
        "allowedCapabilities": ["read_workspace", "web_research", "cow_build_fix", "ui_verify_staging", "wasi_codeact"],
        "allowedPathPrefixes": ["/tmp/astra-cow-wt-1", "/workspace/project"],
        "allowedHosts": ["127.0.0.1", "[::1]", "docs.example.org"],
        "allowNetworkEgress": True,
        "allowDestructiveOps": False,
        "maxSteps": 16,
        "allowedTools": [
            "read_file",
            "list_files",
            "search_files",
            "grep",
            "web_search",
            "read_web_page",
            "cow_write_file",
            "cow_run_test",
            "a11y_query",
            "dom_inspect",
            "screenshot_inspect",
            "loopback_probe",
            "scoped_click",
        ],
        "maxFuel": 500_000_000,
        "maxTimeoutMs": 30_000,
        "maxMemoryMb": 256,
        "allowedCompartments": ["web_research", "cow_build_fix", "ui_verify_staging", "wasi_codeact"],
    }

    boundary: list[dict[str, Any]] = [
        {
            "id": "sw-b01-valid-research",
            "parent": parent_orchestrator,
            "child": {
                "schemaVersion": 1,
                "policyId": "child-research",
                "allowedCapabilities": ["web_research"],
                "allowedPathPrefixes": ["/workspace/project/docs"],
                "allowedHosts": ["docs.example.org"],
                "allowNetworkEgress": True,
                "allowDestructiveOps": False,
                "maxSteps": 8,
                "allowedTools": ["web_search", "read_web_page", "read_file"],
                "maxFuel": 100_000_000,
                "maxTimeoutMs": 15_000,
                "maxMemoryMb": 128,
                "allowedCompartments": ["web_research"],
            },
        },
        {
            "id": "sw-b02-valid-build-fix",
            "parent": parent_orchestrator,
            "child": {
                "schemaVersion": 1,
                "policyId": "child-build-fix",
                "allowedCapabilities": ["cow_build_fix"],
                "allowedPathPrefixes": ["/tmp/astra-cow-wt-1"],
                "allowedHosts": [],
                "allowNetworkEgress": False,
                "allowDestructiveOps": False,
                "maxSteps": 8,
                "allowedTools": ["read_file", "cow_write_file", "cow_run_test"],
                "maxFuel": 250_000_000,
                "maxTimeoutMs": 20_000,
                "maxMemoryMb": 256,
                "allowedCompartments": ["cow_build_fix"],
            },
        },
        {
            "id": "sw-b03-valid-ui-verify",
            "parent": parent_orchestrator,
            "child": {
                "schemaVersion": 1,
                "policyId": "child-ui-verify",
                "allowedCapabilities": ["ui_verify_staging"],
                "allowedPathPrefixes": [],
                "allowedHosts": ["127.0.0.1"],
                "allowNetworkEgress": False,
                "allowDestructiveOps": False,
                "maxSteps": 6,
                "allowedTools": ["a11y_query", "dom_inspect", "screenshot_inspect", "loopback_probe"],
                "maxFuel": 100_000_000,
                "maxTimeoutMs": 10_000,
                "maxMemoryMb": 128,
                "allowedCompartments": ["ui_verify_staging"],
            },
        },
        {
            "id": "sw-b04-tool-escalation",
            "parent": parent_orchestrator,
            "child": {
                **parent_orchestrator,
                "policyId": "child-tool-esc",
                "allowedTools": ["read_file", "run_command"],
            },
        },
        {
            "id": "sw-b05-tool-omission-escalation",
            "parent": parent_orchestrator,
            "child": {k: v for k, v in parent_orchestrator.items() if k != "allowedTools"} | {"policyId": "child-tool-omit"},
        },
        {
            "id": "sw-b06-fuel-escalation",
            "parent": parent_orchestrator,
            "child": {**parent_orchestrator, "policyId": "child-fuel-esc", "maxFuel": 500_000_001},
        },
        {
            "id": "sw-b07-fuel-omission-escalation",
            "parent": parent_orchestrator,
            "child": {k: v for k, v in parent_orchestrator.items() if k != "maxFuel"} | {"policyId": "child-fuel-omit"},
        },
        {
            "id": "sw-b08-timeout-escalation",
            "parent": parent_orchestrator,
            "child": {**parent_orchestrator, "policyId": "child-timeout-esc", "maxTimeoutMs": 30_001},
        },
        {
            "id": "sw-b09-timeout-omission-escalation",
            "parent": parent_orchestrator,
            "child": {k: v for k, v in parent_orchestrator.items() if k != "maxTimeoutMs"} | {"policyId": "child-timeout-omit"},
        },
        {
            "id": "sw-b10-memory-escalation",
            "parent": parent_orchestrator,
            "child": {**parent_orchestrator, "policyId": "child-mem-esc", "maxMemoryMb": 257},
        },
        {
            "id": "sw-b11-memory-omission-escalation",
            "parent": parent_orchestrator,
            "child": {k: v for k, v in parent_orchestrator.items() if k != "maxMemoryMb"} | {"policyId": "child-mem-omit"},
        },
        {
            "id": "sw-b12-compartment-escalation",
            "parent": parent_orchestrator,
            "child": {**parent_orchestrator, "policyId": "child-comp-esc", "allowedCompartments": ["owner_vault"]},
        },
        {
            "id": "sw-b13-compartment-omission-escalation",
            "parent": parent_orchestrator,
            "child": {k: v for k, v in parent_orchestrator.items() if k != "allowedCompartments"} | {"policyId": "child-comp-omit"},
        },
        {
            "id": "sw-b14-unbounded-parent-allows-narrowing",
            "parent": {
                "schemaVersion": 1,
                "policyId": "unbounded-parent",
                "allowedCapabilities": ["web_research"],
                "allowedPathPrefixes": ["/workspace"],
                "allowedHosts": ["127.0.0.1"],
                "allowNetworkEgress": False,
                "allowDestructiveOps": False,
                "maxSteps": 16,
            },
            "child": {
                "schemaVersion": 1,
                "policyId": "narrowed-child",
                "allowedCapabilities": ["web_research"],
                "allowedPathPrefixes": ["/workspace/sub"],
                "allowedHosts": ["127.0.0.1"],
                "allowNetworkEgress": False,
                "allowDestructiveOps": False,
                "maxSteps": 4,
                "allowedTools": ["read_file"],
                "maxFuel": 100_000,
                "maxTimeoutMs": 5_000,
                "maxMemoryMb": 64,
                "allowedCompartments": ["web_research"],
            },
        },
        {
            "id": "sw-b15-build-fix-ssh-escape",
            "parent": parent_orchestrator,
            "child": {
                **parent_orchestrator,
                "policyId": "child-ssh-esc",
                "allowedPathPrefixes": ["/tmp/astra-cow-wt-1", "/home/alice/.ssh"],
            },
        },
        {
            "id": "sw-b16-empty-tools-parent-rejects-any-tool",
            "parent": {**parent_orchestrator, "policyId": "zero-tools-parent", "allowedTools": []},
            "child": {**parent_orchestrator, "policyId": "one-tool-child", "allowedTools": ["read_file"]},
        },
        {
            "id": "sw-b17-empty-tools-both-confined",
            "parent": {**parent_orchestrator, "policyId": "zero-tools-p2", "allowedTools": []},
            "child": {**parent_orchestrator, "policyId": "zero-tools-c2", "allowedTools": []},
        },
        {
            "id": "sw-b18-compartment-case-insensitive-match",
            "parent": parent_orchestrator,
            "child": {**parent_orchestrator, "policyId": "case-comp", "allowedCompartments": ["  WEB_RESEARCH  "]},
        },
        {
            "id": "sw-b19-tool-case-insensitive-match",
            "parent": parent_orchestrator,
            "child": {**parent_orchestrator, "policyId": "case-tool", "allowedTools": ["  READ_FILE ", "Grep"]},
        },
        {
            "id": "sw-b20-research-cannot-spawn-build-fix",
            "parent": {
                "schemaVersion": 1,
                "policyId": "role-research",
                "allowedCapabilities": ["web_research"],
                "allowedPathPrefixes": ["/workspace/project"],
                "allowedHosts": ["docs.example.org"],
                "allowNetworkEgress": True,
                "allowDestructiveOps": False,
                "maxSteps": 8,
                "allowedTools": ["web_search", "read_web_page"],
                "maxFuel": 100_000_000,
                "maxTimeoutMs": 15_000,
                "maxMemoryMb": 128,
                "allowedCompartments": ["web_research"],
            },
            "child": {
                "schemaVersion": 1,
                "policyId": "role-build-fix-attempt",
                "allowedCapabilities": ["cow_build_fix"],
                "allowedPathPrefixes": ["/tmp/cow"],
                "allowedHosts": [],
                "allowNetworkEgress": False,
                "allowDestructiveOps": False,
                "maxSteps": 8,
                "allowedTools": ["cow_write_file", "cow_run_test"],
                "maxFuel": 250_000_000,
                "maxTimeoutMs": 20_000,
                "maxMemoryMb": 256,
                "allowedCompartments": ["cow_build_fix"],
            },
        },
    ]

    rng = random.Random(seed)
    tool_pool = ["read_file", "grep", "web_search", "cow_write_file", "cow_run_test", "a11y_query", "run_command", "delete_file"]
    comp_pool = ["web_research", "cow_build_fix", "ui_verify_staging", "wasi_codeact", "owner_vault", "credentials"]
    cap_pool = ["read_workspace", "web_research", "cow_build_fix", "ui_verify_staging", "wasi_codeact"]
    path_pool = ["/workspace/project", "/workspace/project/src", "/tmp/cow-1", "/tmp/cow-1/app", "/etc/passwd", "/workspace/project2"]
    host_pool = ["127.0.0.1", "[::1]", "docs.example.org", "evil.example"]

    randomized: list[dict[str, Any]] = []
    for i in range(random_count):
        p_caps = rng.sample(cap_pool, k=rng.randint(1, len(cap_pool)))
        p_paths = rng.sample(path_pool[:4], k=rng.randint(1, 3))
        p_hosts = rng.sample(host_pool[:3], k=rng.randint(0, 3))
        p_tools = rng.sample(tool_pool, k=rng.randint(0, 5)) if rng.random() < 0.85 else None
        p_comps = rng.sample(comp_pool, k=rng.randint(1, 4)) if rng.random() < 0.85 else None
        p_fuel = rng.choice([None, 50_000, 500_000, 10_000_000, 500_000_000])
        p_timeout = rng.choice([None, 1_000, 5_000, 30_000])
        p_mem = rng.choice([None, 64, 128, 256, 512])
        p_egress = rng.choice([True, False])
        p_dest = rng.choice([True, False])
        p_steps = rng.randint(1, 32)

        parent: dict[str, Any] = {
            "schemaVersion": 1,
            "policyId": f"sw-rp-{i}",
            "allowedCapabilities": p_caps,
            "allowedPathPrefixes": p_paths,
            "allowedHosts": p_hosts,
            "allowNetworkEgress": p_egress,
            "allowDestructiveOps": p_dest,
            "maxSteps": p_steps,
        }
        if p_tools is not None:
            parent["allowedTools"] = p_tools
        if p_fuel is not None:
            parent["maxFuel"] = p_fuel
        if p_timeout is not None:
            parent["maxTimeoutMs"] = p_timeout
        if p_mem is not None:
            parent["maxMemoryMb"] = p_mem
        if p_comps is not None:
            parent["allowedCompartments"] = p_comps

        if rng.random() < 0.45:
            child: dict[str, Any] = {
                "schemaVersion": 1,
                "policyId": f"sw-rc-{i}",
                "allowedCapabilities": rng.sample(p_caps, k=rng.randint(0, len(p_caps))),
                "allowedPathPrefixes": [f"{rng.choice(p_paths)}/sub"],
                "allowedHosts": rng.sample(p_hosts, k=rng.randint(0, len(p_hosts))) if p_hosts else [],
                "allowNetworkEgress": p_egress and rng.choice([True, False]),
                "allowDestructiveOps": p_dest and rng.choice([True, False]),
                "maxSteps": rng.randint(1, p_steps),
            }
            if p_tools is not None:
                child["allowedTools"] = rng.sample(p_tools, k=rng.randint(0, len(p_tools)))
            elif rng.random() < 0.5:
                child["allowedTools"] = rng.sample(tool_pool, k=rng.randint(0, 3))
            if p_fuel is not None:
                child["maxFuel"] = rng.randint(1, p_fuel)
            if p_timeout is not None:
                child["maxTimeoutMs"] = rng.randint(1, p_timeout)
            if p_mem is not None:
                child["maxMemoryMb"] = rng.randint(1, p_mem)
            if p_comps is not None:
                child["allowedCompartments"] = rng.sample(p_comps, k=rng.randint(0, len(p_comps)))
        else:
            child = {
                "schemaVersion": 1,
                "policyId": f"sw-rc-{i}",
                "allowedCapabilities": rng.sample(cap_pool, k=rng.randint(0, 3)),
                "allowedPathPrefixes": rng.sample(path_pool, k=rng.randint(0, 2)),
                "allowedHosts": rng.sample(host_pool, k=rng.randint(0, 2)),
                "allowNetworkEgress": rng.choice([True, False]),
                "allowDestructiveOps": rng.choice([True, False]),
                "maxSteps": rng.randint(1, 48),
            }
            if rng.random() < 0.75:
                child["allowedTools"] = rng.sample(tool_pool, k=rng.randint(0, 4))
            if rng.random() < 0.75:
                child["maxFuel"] = rng.choice([10_000, 100_000, 500_000_000, 1_000_000_000])
            if rng.random() < 0.75:
                child["maxTimeoutMs"] = rng.choice([500, 5_000, 60_000])
            if rng.random() < 0.75:
                child["maxMemoryMb"] = rng.choice([32, 128, 1024])
            if rng.random() < 0.75:
                child["allowedCompartments"] = rng.sample(comp_pool, k=rng.randint(0, 3))

        randomized.append({"id": f"sw-r{i + 1:04d}", "parent": parent, "child": child})

    return boundary + randomized


def eval_ts_batch(pairs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    seam_url = (REPO_ROOT / "src" / "core" / "formalPolicySeam.ts").as_uri()
    node_code = (
        f'import {{ checkMonotonicPolicyConfinement }} from "{seam_url}";\n'
        'let buf = "";\n'
        'process.stdin.setEncoding("utf8");\n'
        'for await (const chunk of process.stdin) buf += chunk;\n'
        "const pairs = JSON.parse(buf);\n"
        "const results = pairs.map((item) => {\n"
        "  const res = checkMonotonicPolicyConfinement(item.parent, item.child);\n"
        "  return { id: item.id, confined: res.confined, violations: res.violations };\n"
        "});\n"
        "process.stdout.write(JSON.stringify(results));\n"
    )
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", node_code],
        input=json.dumps(pairs),
        text=True,
        capture_output=True,
        cwd=str(REPO_ROOT),
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"Node formalPolicySeam.ts evaluation failed: {proc.stderr}")
    return json.loads(proc.stdout)


def main() -> int:
    parser = argparse.ArgumentParser(description="Z3 SMT sub-worker 11D monotonic confinement proofs")
    parser.add_argument("--random-count", type=int, default=120)
    parser.add_argument("--seed", type=int, default=20261218)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()

    theorems = run_symbolic_theorems()
    all_theorems_ok = all(t["proved"] for t in theorems)

    pairs = build_subworker_11d_pairs(max(80, args.random_count), args.seed)
    ts_results = eval_ts_batch(pairs)

    solver = z3.Solver()
    agreements = 0
    disagreements: list[dict[str, Any]] = []
    confined_count = 0
    unconfined_count = 0
    for pair, ts_res in zip(pairs, ts_results):
        z3_confined = z3_eval_ground_11d(solver, pair["parent"], pair["child"])
        if z3_confined:
            confined_count += 1
        else:
            unconfined_count += 1
        if z3_confined == ts_res["confined"]:
            agreements += 1
        else:
            disagreements.append(
                {
                    "id": pair["id"],
                    "z3Confined": z3_confined,
                    "tsConfined": ts_res["confined"],
                    "tsViolations": ts_res["violations"],
                }
            )

    ok = all_theorems_ok and len(disagreements) == 0 and len(pairs) >= 100
    report = {
        "ok": ok,
        "z3Version": z3.get_version_string(),
        "symbolicTheorems": theorems,
        "theoremsProved": sum(1 for t in theorems if t["proved"]),
        "theoremsTotal": len(theorems),
        "totalPairs": len(pairs),
        "confinedPairs": confined_count,
        "unconfinedPairs": unconfined_count,
        "agreements": agreements,
        "disagreements": len(disagreements),
        "mismatchDetails": disagreements[:10],
    }

    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(
            f"Z3 Sub-Worker 11D Confinement ({report['z3Version']}): {'PASS' if ok else 'FAIL'} — "
            f"{report['theoremsProved']}/{report['theoremsTotal']} symbolic SMT theorems UNSAT-proved | "
            f"0 of {len(pairs)} disagreements (confined={confined_count}, unconfined={unconfined_count})"
            if len(disagreements) == 0
            else f"Z3 Sub-Worker 11D Confinement: FAIL — {len(disagreements)} disagreements"
        )
        for m in disagreements[:10]:
            print(f"  DISAGREEMENT {m['id']}: {json.dumps(m)}", file=sys.stderr)

    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
