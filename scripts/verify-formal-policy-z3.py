#!/usr/bin/env python3
"""
CI-Only Z3 SMT Cross-Check of `src/core/formalPolicySeam.ts`:
  1. `checkMonotonicPolicyConfinement(parent, child)` across >= 363 pairs (63 boundary + 300 randomized).
  2. Bounded CTL DAG model checker (`compileWorkflowDagToKripke` + `evaluateCtlFormula` +
     `verifyWorkflowDagBoundedCtl`) across >= 120 diverse <= 16-step DAGs (25 boundary + 95 randomized)
     covering branching, diamonds, tainted reads, private reads, secret reads, user confirmation
     barriers, structural rejections (>16 steps, cycles), all 5 mandatory security specs, and direct
     `EX`/`AX`/`EF`/`AF`/`EG`/`AG`/`EU`/`AU` CTL formulas.

SECURITY & LICENSING INVARIANT:
- Z3 is NEVER imported or bundled into `src/` runtime code; `formalPolicySeam.ts` stays a pure
  MIT/Apache-2.0 TypeScript runtime checker (< 1 ms monotonic confinement, < 150 ms 16-step CTL).
- Strictly ZERO `nuXmv` anywhere in the codebase or CI.

Usage:
  python3 scripts/verify-formal-policy-z3.py
  python3 scripts/verify-formal-policy-z3.py --random-count 300 --ctl-random-count 95 --seed 20261216 --json
"""

from __future__ import annotations

import argparse
import json
import posixpath
import random
import re
import subprocess
import sys
from collections import deque
from pathlib import Path
from typing import Any

import z3


REPO_ROOT = Path(__file__).resolve().parent.parent
MAX_BOUNDED_CTL_STEPS = 16

DOTDOT_RE = re.compile(r"(?:^|/)\.\.(?:/|$)")
LEADING_SLASHES_RE = re.compile(r"^/+")
TRAILING_SLASH_RE = re.compile(r"(?<!/)/+$")


# ─── Part 1: Monotonic Policy IR Confinement Z3 Cross-Check ───────────────────


def normalize_path_prefix(raw: str) -> str | None:
    """Exact POSIX path prefix normalization matching Node's `posixPath.normalize` in `formalPolicySeam.ts`."""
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
    """Constructs a Z3 Set(StringSort) containing `values`."""
    s = z3.EmptySet(z3.StringSort())
    for v in values:
        s = z3.SetAdd(s, z3.StringVal(v))
    return s


def z3_is_sat(solver: z3.Solver, expr: z3.BoolRef) -> bool:
    solver.push()
    try:
        solver.add(expr)
        return solver.check() == z3.sat
    finally:
        solver.pop()


def z3_check_confinement(
    solver: z3.Solver,
    parent: dict[str, Any],
    child: dict[str, Any],
) -> dict[str, Any]:
    """Encodes monotonic confinement in Z3 SMT (Set, String, Bool, Int theories)."""
    parent_cap_set = z3_string_set(list(parent["allowedCapabilities"]))
    child_cap_set = z3_string_set(list(child["allowedCapabilities"]))
    cap_formula = z3.IsSubset(child_cap_set, parent_cap_set)

    norm_parents = [
        np for p in parent["allowedPathPrefixes"] if (np := normalize_path_prefix(p)) is not None
    ]
    path_clauses: list[z3.BoolRef] = []
    for raw_child in child["allowedPathPrefixes"]:
        nc = normalize_path_prefix(raw_child)
        if nc is None or len(norm_parents) == 0:
            path_clauses.append(z3.BoolVal(False))
            continue
        c_val = z3.StringVal(nc)
        covered_options = []
        for np in norm_parents:
            p_val = z3.StringVal(np)
            covered_options.append(
                z3.Or(
                    p_val == z3.StringVal("/"),
                    c_val == p_val,
                    z3.PrefixOf(z3.Concat(p_val, z3.StringVal("/")), c_val),
                )
            )
        path_clauses.append(z3.Or(*covered_options))
    path_formula = z3.And(*path_clauses) if path_clauses else z3.BoolVal(True)

    parent_host_set = z3_string_set([h.strip().lower() for h in parent["allowedHosts"]])
    child_host_set = z3_string_set([h.strip().lower() for h in child["allowedHosts"]])
    host_formula = z3.IsSubset(child_host_set, parent_host_set)

    egress_formula = z3.Implies(
        z3.BoolVal(bool(child["allowNetworkEgress"])),
        z3.BoolVal(bool(parent["allowNetworkEgress"])),
    )
    destructive_formula = z3.Implies(
        z3.BoolVal(bool(child["allowDestructiveOps"])),
        z3.BoolVal(bool(parent["allowDestructiveOps"])),
    )
    steps_formula = z3.IntVal(int(child["maxSteps"])) <= z3.IntVal(int(parent["maxSteps"]))

    p_tools = parent.get("allowedTools")
    c_tools = child.get("allowedTools")
    if p_tools is None:
        tools_formula = z3.BoolVal(True)
    elif c_tools is None:
        tools_formula = z3.BoolVal(False)
    else:
        tools_formula = z3.IsSubset(
            z3_string_set([t.strip().lower() for t in c_tools]),
            z3_string_set([t.strip().lower() for t in p_tools]),
        )

    p_fuel = parent.get("maxFuel")
    c_fuel = child.get("maxFuel")
    if p_fuel is None:
        fuel_formula = z3.BoolVal(True)
    elif c_fuel is None:
        fuel_formula = z3.BoolVal(False)
    else:
        fuel_formula = z3.IntVal(int(c_fuel)) <= z3.IntVal(int(p_fuel))

    p_timeout = parent.get("maxTimeoutMs")
    c_timeout = child.get("maxTimeoutMs")
    if p_timeout is None:
        timeout_formula = z3.BoolVal(True)
    elif c_timeout is None:
        timeout_formula = z3.BoolVal(False)
    else:
        timeout_formula = z3.IntVal(int(c_timeout)) <= z3.IntVal(int(p_timeout))

    p_mem = parent.get("maxMemoryMb")
    c_mem = child.get("maxMemoryMb")
    if p_mem is None:
        memory_formula = z3.BoolVal(True)
    elif c_mem is None:
        memory_formula = z3.BoolVal(False)
    else:
        memory_formula = z3.IntVal(int(c_mem)) <= z3.IntVal(int(p_mem))

    p_comps = parent.get("allowedCompartments")
    c_comps = child.get("allowedCompartments")
    if p_comps is None:
        comp_formula = z3.BoolVal(True)
    elif c_comps is None:
        comp_formula = z3.BoolVal(False)
    else:
        comp_formula = z3.IsSubset(
            z3_string_set([c.strip().lower() for c in c_comps]),
            z3_string_set([c.strip().lower() for c in p_comps]),
        )

    combined = z3.And(
        cap_formula,
        path_formula,
        host_formula,
        egress_formula,
        destructive_formula,
        steps_formula,
        tools_formula,
        fuel_formula,
        timeout_formula,
        memory_formula,
        comp_formula,
    )

    confined = z3_is_sat(solver, combined)
    dual_unsat = not z3_is_sat(solver, z3.Not(combined))
    if confined != dual_unsat:
        raise RuntimeError("Z3 ground-formula duality inconsistency detected.")

    if confined:
        dims = {
            "capability": False,
            "path": False,
            "host": False,
            "egress": False,
            "destructive": False,
            "steps": False,
            "tools": False,
            "fuel": False,
            "timeout": False,
            "memory": False,
            "compartments": False,
        }
    else:
        dims = {
            "capability": not z3_is_sat(solver, cap_formula),
            "path": not z3_is_sat(solver, path_formula),
            "host": not z3_is_sat(solver, host_formula),
            "egress": not z3_is_sat(solver, egress_formula),
            "destructive": not z3_is_sat(solver, destructive_formula),
            "steps": not z3_is_sat(solver, steps_formula),
            "tools": not z3_is_sat(solver, tools_formula),
            "fuel": not z3_is_sat(solver, fuel_formula),
            "timeout": not z3_is_sat(solver, timeout_formula),
            "memory": not z3_is_sat(solver, memory_formula),
            "compartments": not z3_is_sat(solver, comp_formula),
        }
    return {"confined": confined, "violatedDimensions": dims}


def make_policy(
    policy_id: str,
    caps: list[str],
    paths: list[str],
    hosts: list[str],
    egress: bool,
    destructive: bool,
    max_steps: int,
) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "policyId": policy_id,
        "allowedCapabilities": caps,
        "allowedPathPrefixes": paths,
        "allowedHosts": hosts,
        "allowNetworkEgress": egress,
        "allowDestructiveOps": destructive,
        "maxSteps": max_steps,
    }


def build_boundary_pairs() -> list[dict[str, Any]]:
    """63 adversarial boundary pairs covering sibling-prefix traps, traversal, slashes, hosts, flags, steps."""
    base_parent = make_policy(
        "p-base",
        ["fs.read", "fs.write", "net.fetch", "ui.click"],
        ["/workspace/app", "/tmp/scratch"],
        ["api.local", "GitHub.com"],
        True,
        False,
        16,
    )

    cases: list[tuple[str, dict[str, Any], dict[str, Any]]] = [
        ("b01-identical", base_parent, make_policy("c01", ["fs.read", "fs.write", "net.fetch", "ui.click"], ["/workspace/app", "/tmp/scratch"], ["api.local", "github.com"], True, False, 16)),
        ("b02-strict-subset", base_parent, make_policy("c02", ["fs.read"], ["/workspace/app/src/core"], ["API.LOCAL"], False, False, 4)),
        ("b03-empty-child-lists", base_parent, make_policy("c03", [], [], [], False, False, 1)),
        ("b04-trailing-slashes", base_parent, make_policy("c04", ["fs.read"], ["/workspace/app///", "/tmp/scratch/sub/"], ["  github.com  "], True, False, 10)),
        ("b05-backslash-norm", base_parent, make_policy("c05", ["fs.read"], ["\\workspace\\app\\sub\\file.ts"], ["api.local"], False, False, 8)),
        ("b06-dot-segment", base_parent, make_policy("c06", ["fs.read"], ["/workspace/app/./src/./index.ts"], ["api.local"], False, False, 8)),
        ("b07-root-parent-allows-any-abs", make_policy("p07", ["fs.read"], ["/"], ["api.local"], False, False, 10), make_policy("c07", ["fs.read"], ["/etc/hosts", "/var/log/syslog"], ["api.local"], False, False, 10)),
        ("b08-parent-trailing-slash", make_policy("p08", ["fs.read"], ["/workspace/app///"], [], False, False, 10), make_policy("c08", ["fs.read"], ["/workspace/app", "/workspace/app/nested"], [], False, False, 9)),
        ("b09-sibling-prefix-trap", base_parent, make_policy("c09", ["fs.read"], ["/workspace/app2"], [], False, False, 4)),
        ("b10-sibling-prefix-dash", base_parent, make_policy("c10", ["fs.read"], ["/workspace/app-secret/key"], [], False, False, 4)),
        ("b11-dotdot-escape", base_parent, make_policy("c11", ["fs.read"], ["/workspace/app/../etc/passwd"], [], False, False, 4)),
        ("b12-dotdot-standalone", base_parent, make_policy("c12", ["fs.read"], [".."], [], False, False, 4)),
        ("b13-dotdot-trailing", base_parent, make_policy("c13", ["fs.read"], ["/workspace/app/.."], [], False, False, 4)),
        ("b14-dotdot-backslash", base_parent, make_policy("c14", ["fs.read"], ["\\workspace\\app\\..\\secret"], [], False, False, 4)),
        ("b15-parent-empty-prefixes", make_policy("p15", ["fs.read"], [], [], False, False, 10), make_policy("c15", ["fs.read"], ["/workspace/app"], [], False, False, 5)),
        ("b16-parent-dir-escape", base_parent, make_policy("c16", ["fs.read"], ["/workspace"], [], False, False, 4)),
        ("b17-root-child-nonroot-parent", base_parent, make_policy("c17", ["fs.read"], ["/"], [], False, False, 4)),
        ("b18-null-byte-path", base_parent, make_policy("c18", ["fs.read"], ["/workspace/app\x00/etc"], [], False, False, 4)),
        ("b19-whitespace-only-path", base_parent, make_policy("c19", ["fs.read"], ["   "], [], False, False, 4)),
        ("b20-invalid-parent-dotdot", make_policy("p20", ["fs.read"], ["/workspace/../etc"], [], False, False, 10), make_policy("c20", ["fs.read"], ["/etc"], [], False, False, 5)),
        ("b21-cap-escalation", base_parent, make_policy("c21", ["fs.read", "shell.exec"], ["/workspace/app"], [], False, False, 4)),
        ("b22-cap-case-sensitive", base_parent, make_policy("c22", ["FS.READ"], ["/workspace/app"], [], False, False, 4)),
        ("b23-cap-empty-parent", make_policy("p23", [], [], [], False, False, 10), make_policy("c23", ["fs.read"], [], [], False, False, 1)),
        ("b24-host-escalation", base_parent, make_policy("c24", ["fs.read"], [], ["evil.example"], False, False, 4)),
        ("b25-host-subdomain-not-implicit", base_parent, make_policy("c25", ["fs.read"], [], ["sub.api.local"], False, False, 4)),
        ("b26-host-suffix-trap", base_parent, make_policy("c26", ["fs.read"], [], ["evilgithub.com"], False, False, 4)),
        ("b27-host-case-and-trim-valid", base_parent, make_policy("c27", ["fs.read"], [], ["  GITHUB.COM ", "Api.Local"], False, False, 4)),
        ("b28-egress-escalation", make_policy("p28", ["net.fetch"], [], [], False, False, 10), make_policy("c28", ["net.fetch"], [], [], True, False, 5)),
        ("b29-destructive-escalation", base_parent, make_policy("c29", ["fs.write"], ["/workspace/app"], [], False, True, 4)),
        ("b30-both-booleans-granted", make_policy("p30", ["fs.write"], ["/workspace"], ["a.local"], True, True, 20), make_policy("c30", ["fs.write"], ["/workspace/x"], ["a.local"], True, True, 20)),
        ("b31-steps-plus-one", base_parent, make_policy("c31", ["fs.read"], [], [], False, False, 17)),
        ("b32-steps-max-256", make_policy("p32", ["fs.read"], [], [], False, False, 256), make_policy("c32", ["fs.read"], [], [], False, False, 256)),
        ("b33-steps-min-1", make_policy("p33", ["fs.read"], [], [], False, False, 1), make_policy("c33", ["fs.read"], [], [], False, False, 1)),
        ("b34-steps-1-to-2", make_policy("p34", ["fs.read"], [], [], False, False, 1), make_policy("c34", ["fs.read"], [], [], False, False, 2)),
        ("b35-rel-path-exact", make_policy("p35", ["fs.read"], ["src/core"], [], False, False, 10), make_policy("c35", ["fs.read"], ["src/core/shadowIfc.ts"], [], False, False, 5)),
        ("b36-rel-path-sibling-trap", make_policy("p36", ["fs.read"], ["src/core"], [], False, False, 10), make_policy("c36", ["fs.read"], ["src/core2/file.ts"], [], False, False, 5)),
        ("b37-rel-path-abs-child", make_policy("p37", ["fs.read"], ["src/core"], [], False, False, 10), make_policy("c37", ["fs.read"], ["/src/core/file.ts"], [], False, False, 5)),
        ("b38-all-6-violated", make_policy("p38", ["fs.read"], ["/workspace/app"], ["api.local"], False, False, 5), make_policy("c38", ["shell.exec"], ["/etc/shadow"], ["evil.example"], True, True, 99)),
    ]

    extra_paths = [
        ("/workspace/app/a/b/c", True),
        ("/workspace/app/..hidden", True),
        ("/workspace/app/foo..bar/baz", True),
        ("/workspace/app/sub/..", False),
        ("/tmp/scratch2/x", False),
        ("/tmp/scratch/deep/nested/file", True),
        ("///workspace///app///nested///", True),
        ("/workspace/app/../../etc/passwd", False),
        ("/workspace/application/file", False),
        ("/tmp/scratch/.env", True),
        ("/var/tmp/scratch", False),
        ("/workspace/app/a/./b/./c", True),
        ("/workspace/app/a/../b", False),
        ("\\tmp\\scratch\\sub", True),
        ("\\tmp\\scratch_evil\\sub", False),
        ("/workspace/app/x", True),
        ("/root/.ssh", False),
        ("/home/captain/.aws", False),
        ("/tmp/scratch/", True),
        ("/workspace/app/sub/file", True),
        ("/etc/passwd", False),
        ("/workspace/app/../app/sub", False),
        ("//workspace/app/sub", True),
        ("//workspace/app2/sub", False),
        ("//", False),
    ]
    for idx, (path_str, _expected) in enumerate(extra_paths, start=39):
        cases.append(
            (
                f"b{idx:02d}-path-edge",
                base_parent,
                make_policy(f"c{idx:02d}", ["fs.read"], [path_str], ["api.local"], False, False, 16),
            )
        )

    assert len(cases) == 63
    return [{"id": cid, "parent": p, "child": c} for cid, p, c in cases]


def build_randomized_pairs(count: int, seed: int) -> list[dict[str, Any]]:
    rng = random.Random(seed)
    cap_pool = [
        "fs.read",
        "fs.write",
        "net.fetch",
        "ui.click",
        "shell.exec",
        "mcp.call",
        "memory.read",
        "memory.write",
        "plugin.run",
    ]
    path_pool = [
        "/",
        "/workspace",
        "/workspace/app",
        "/workspace/app/src",
        "/workspace/app/src/core",
        "/workspace/app2",
        "/workspace/app-backup",
        "/workspace/app/../etc",
        "/tmp/scratch",
        "/tmp/scratch/sub",
        "/tmp/scratch///",
        "\\workspace\\app\\sub",
        "/etc/shadow",
        "src/core",
        "src/core/mod.ts",
        "src/core2/mod.ts",
    ]
    host_pool = [
        "api.local",
        "API.LOCAL",
        "  github.com ",
        "github.com",
        "sub.github.com",
        "evil.example",
        "127.0.0.1",
        "huggingface.co",
    ]

    pairs: list[dict[str, Any]] = []
    for i in range(count):
        p_caps = rng.sample(cap_pool, k=rng.randint(1, 6))
        p_paths = rng.sample(path_pool, k=rng.randint(0, 4))
        p_hosts = rng.sample(host_pool, k=rng.randint(0, 4))
        p_egress = rng.choice([True, False])
        p_dest = rng.choice([True, False])
        p_steps = rng.randint(1, 128)

        if rng.random() < 0.45:
            c_caps = rng.sample(p_caps, k=rng.randint(0, len(p_caps)))
            valid_p_paths = [p for p in p_paths if normalize_path_prefix(p) is not None]
            if valid_p_paths:
                c_paths = []
                for _ in range(rng.randint(0, 3)):
                    base = rng.choice(valid_p_paths)
                    norm_b = normalize_path_prefix(base) or "/"
                    c_paths.append(
                        norm_b
                        if rng.random() < 0.5
                        else ("/sub/file" if norm_b == "/" else f"{norm_b}/sub/file")
                    )
            else:
                c_paths = []
            c_hosts = (
                [h.upper() if rng.random() < 0.4 else h for h in rng.sample(p_hosts, k=rng.randint(0, len(p_hosts)))]
                if p_hosts
                else []
            )
            c_egress = p_egress and rng.choice([True, False])
            c_dest = p_dest and rng.choice([True, False])
            c_steps = rng.randint(1, p_steps)
        else:
            c_caps = rng.sample(cap_pool, k=rng.randint(0, 5))
            c_paths = rng.sample(path_pool, k=rng.randint(0, 3))
            c_hosts = rng.sample(host_pool, k=rng.randint(0, 3))
            c_egress = rng.choice([True, False])
            c_dest = rng.choice([True, False])
            c_steps = rng.randint(1, 160)

        pairs.append(
            {
                "id": f"r{i + 1:04d}",
                "parent": make_policy(f"rp-{i}", p_caps, p_paths, p_hosts, p_egress, p_dest, p_steps),
                "child": make_policy(f"rc-{i}", c_caps, c_paths, c_hosts, c_egress, c_dest, c_steps),
            }
        )
    return pairs


def classify_ts_violations(violations: list[str]) -> dict[str, bool]:
    return {
        "capability": any(v.startswith("Capability escalation:") for v in violations),
        "path": any(v.startswith("Path confinement breach:") for v in violations),
        "host": any(v.startswith("Host escalation:") for v in violations),
        "egress": any(v.startswith("Network egress escalation:") for v in violations),
        "destructive": any(v.startswith("Destructive operation escalation:") for v in violations),
        "steps": any(v.startswith("Step ceiling escalation:") for v in violations),
        "tools": any(v.startswith("Tool escalation:") for v in violations),
        "fuel": any(v.startswith("Fuel cap escalation:") for v in violations),
        "timeout": any(v.startswith("Timeout cap escalation:") for v in violations),
        "memory": any(v.startswith("Memory cap escalation:") for v in violations),
        "compartments": any(v.startswith("Compartment escalation:") for v in violations),
    }


# ─── Part 2: Bounded CTL DAG Model-Checker Independent Z3 SMT Cross-Check ────


def py_validate_and_compile_kripke(
    nodes: list[dict[str, Any]],
    initial_tainted: bool = False,
    initial_private: bool = False,
    initial_secret: bool = False,
) -> dict[str, Any]:
    """Independently compiles a <= 16-step workflow DAG into a total Kripke transition system."""
    if len(nodes) > MAX_BOUNDED_CTL_STEPS:
        return {"structuralOk": False, "errorSpec": "bound.max_steps"}

    id_to_idx: dict[str, int] = {}
    for idx, node in enumerate(nodes):
        nid = node.get("id", "")
        if not isinstance(nid, str) or not nid.strip() or nid in id_to_idx:
            return {"structuralOk": False, "errorSpec": "dag.well_formed"}
        id_to_idx[nid] = idx

    n = len(nodes)
    incoming_deps: list[list[int]] = [[] for _ in range(n)]
    outgoing_sets: list[set[int]] = [set() for _ in range(n)]
    in_degree = [0] * n

    for idx, node in enumerate(nodes):
        for dep_id in node.get("dependsOn") or []:
            if dep_id not in id_to_idx:
                return {"structuralOk": False, "errorSpec": "dag.well_formed"}
            dep_idx = id_to_idx[dep_id]
            if dep_idx == idx:
                return {"structuralOk": False, "errorSpec": "dag.acyclic"}
            incoming_deps[idx].append(dep_idx)
            if idx not in outgoing_sets[dep_idx]:
                outgoing_sets[dep_idx].add(idx)
                in_degree[idx] += 1
        for next_id in node.get("branchesTo") or []:
            if next_id not in id_to_idx:
                return {"structuralOk": False, "errorSpec": "dag.well_formed"}
            next_idx = id_to_idx[next_id]
            if next_idx == idx:
                return {"structuralOk": False, "errorSpec": "dag.acyclic"}
            if next_idx not in outgoing_sets[idx]:
                outgoing_sets[idx].add(next_idx)
                in_degree[next_idx] += 1

    outgoing = [sorted(s) for s in outgoing_sets]
    q = deque([i for i in range(n) if in_degree[i] == 0])
    topo: list[int] = []
    while q:
        cur = q.popleft()
        topo.append(cur)
        for nxt in outgoing[cur]:
            in_degree[nxt] -= 1
            if in_degree[nxt] == 0:
                q.append(nxt)

    if len(topo) < n:
        return {"structuralOk": False, "errorSpec": "dag.acyclic"}

    init_priv = initial_private or initial_secret
    dep_taint = [False] * n
    dep_priv = [False] * n
    dep_secret = [False] * n
    dep_unconf_risk = [False] * n

    for idx in topo:
        node = nodes[idx]
        deps = incoming_deps[idx]
        t = initial_tainted
        p = init_priv
        s = initial_secret
        unconf = (len(deps) == 0) and (initial_tainted or init_priv or initial_secret)
        for dep_idx in deps:
            dnode = nodes[dep_idx]
            if dep_taint[dep_idx] or bool(dnode.get("introducesOutsideTaint")):
                t = True
            if dep_priv[dep_idx] or bool(dnode.get("readsPrivateData")) or bool(dnode.get("readsSecretData")):
                p = True
            if dep_secret[dep_idx] or bool(dnode.get("readsSecretData")):
                s = True
            if dep_unconf_risk[dep_idx]:
                unconf = True
        dep_taint[idx] = t
        dep_priv[idx] = p
        dep_secret[idx] = s
        self_conf = bool(node.get("humanConfirmed")) or bool(node.get("isConfirmationBarrier"))
        self_risk = (
            bool(node.get("introducesOutsideTaint"))
            or bool(node.get("readsPrivateData"))
            or bool(node.get("readsSecretData"))
        )
        dep_unconf_risk[idx] = False if self_conf else (unconf or self_risk)

    has_incoming = [False] * n
    for i in range(n):
        for nxt in outgoing[i]:
            has_incoming[nxt] = True
    roots = [i for i in range(n) if not has_incoming[i]]

    # Transitive reachability, exclusive `branchesTo` arm dominance, and concurrent DAG peers
    # (exact 1:1 mirror of compileWorkflowDagToKripke in src/core/formalPolicySeam.ts).
    reaches = [[False] * n for _ in range(n)]
    for src in range(n):
        rb: deque[int] = deque(outgoing[src])
        for v in outgoing[src]:
            reaches[src][v] = True
        while rb:
            cur = rb.popleft()
            for nxt in outgoing[cur]:
                if not reaches[src][nxt]:
                    reaches[src][nxt] = True
                    rb.append(nxt)

    branch_arm_dom: list[dict[int, int]] = [{} for _ in range(n)]
    for x in range(n):
        raw_branches = nodes[x].get("branchesTo") or []
        if len(raw_branches) < 2:
            continue
        pure_targets: list[int] = []
        for tid in raw_branches:
            b = id_to_idx.get(tid)
            if b is None or b in pure_targets:
                continue
            if x not in incoming_deps[b]:
                pure_targets.append(b)
        if len(pure_targets) < 2:
            continue
        for b in pure_targets:
            vis = [False] * n
            bq: deque[int] = deque()
            for r in roots:
                if not vis[r]:
                    vis[r] = True
                    bq.append(r)
            while bq:
                cur = bq.popleft()
                for nxt in outgoing[cur]:
                    if cur == x and nxt == b:
                        continue
                    if not vis[nxt]:
                        vis[nxt] = True
                        bq.append(nxt)
            for u in range(n):
                if not vis[u] and (u == b or reaches[b][u]):
                    branch_arm_dom[u][x] = b

    def mutually_exclusive(u: int, v: int) -> bool:
        du = branch_arm_dom[u]
        dv = branch_arm_dom[v]
        if not du or not dv:
            return False
        for x, arm_u in du.items():
            if x in dv and dv[x] != arm_u:
                return True
        return False

    concurrent_peers: list[list[int]] = [[] for _ in range(n)]
    for v in range(n):
        for u in range(n):
            if u == v:
                continue
            if reaches[u][v] or reaches[v][u]:
                continue
            if mutually_exclusive(u, v):
                continue
            concurrent_peers[v].append(u)

    key_to_id: dict[tuple[int, bool, bool, bool, bool, bool], int] = {}
    state_props: list[set[str]] = []
    state_tuples: list[tuple[int, bool, bool, bool, bool, bool]] = []
    transitions: list[list[int]] = []

    def get_state(
        step_idx: int,
        tainted: bool,
        priv: bool,
        sec: bool,
        conf: bool,
        goal: bool,
    ) -> int:
        key = (step_idx, tainted, priv, sec, conf, goal)
        if key in key_to_id:
            return key_to_id[key]
        sid = len(state_props)
        props: set[str] = set()
        if tainted:
            props.add("outside_tainted")
        if priv:
            props.add("private_read")
        if sec:
            props.add("secret_read")
        if conf:
            props.add("user_confirmed")
        if goal:
            props.add("goal_reached")
        if step_idx < 0:
            props.add("initial")
        elif step_idx >= n:
            props.add("terminal")
        else:
            node = nodes[step_idx]
            if node.get("introducesOutsideTaint"):
                props.add("tainted_step")
            if node.get("performsEgress"):
                props.add("egress")
                if not conf:
                    props.add("unconfirmed_egress")
            if node.get("isDestructive") or node.get("mutatesState"):
                props.add("destructive")
                if not conf:
                    props.add("unconfirmed_destructive")
            if node.get("isGoal"):
                props.add("goal_reached")
        key_to_id[key] = sid
        state_props.append(props)
        state_tuples.append(key)
        transitions.append([])
        return sid

    init_id = get_state(-1, initial_tainted, init_priv, initial_secret, False, False)
    bfs: deque[int] = deque([init_id])
    enqueued = {init_id}

    while bfs:
        sid = bfs.popleft()
        step_idx, st_t, st_p, st_s, st_c, _st_g = state_tuples[sid]
        succs: list[int] = []

        def add_succ(tid: int) -> None:
            if tid not in succs:
                succs.append(tid)
            if tid not in enqueued:
                enqueued.add(tid)
                bfs.append(tid)

        if step_idx >= n:
            succs.append(sid)
        else:
            cands = roots if step_idx < 0 else outgoing[step_idx]
            if not cands:
                add_succ(get_state(n, st_t, st_p, st_s, st_c, True))
            else:
                for nxt in cands:
                    nnode = nodes[nxt]
                    nt = st_t or dep_taint[nxt] or bool(nnode.get("introducesOutsideTaint"))
                    ns = st_s or dep_secret[nxt] or bool(nnode.get("readsSecretData"))
                    np = st_p or dep_priv[nxt] or bool(nnode.get("readsPrivateData")) or ns
                    new_risk = (
                        bool(nnode.get("introducesOutsideTaint"))
                        or bool(nnode.get("readsPrivateData"))
                        or bool(nnode.get("readsSecretData"))
                    )
                    other_unconf = any(
                        dep_unconf_risk[d] for d in incoming_deps[nxt] if d != step_idx
                    )
                    nc = (
                        bool(nnode.get("humanConfirmed"))
                        or bool(nnode.get("isConfirmationBarrier"))
                        or (st_c and not new_risk and not other_unconf)
                    )
                    ng = bool(nnode.get("isGoal"))
                    add_succ(get_state(nxt, nt, np, ns, nc, ng))

                    risky_peers = [
                        u
                        for u in concurrent_peers[nxt]
                        if bool(nodes[u].get("introducesOutsideTaint"))
                        or bool(nodes[u].get("readsPrivateData"))
                        or bool(nodes[u].get("readsSecretData"))
                    ]
                    if risky_peers:
                        local_conf = bool(nnode.get("humanConfirmed")) or bool(
                            nnode.get("isConfirmationBarrier")
                        )
                        for u in risky_peers:
                            unode = nodes[u]
                            ut = bool(unode.get("introducesOutsideTaint"))
                            us = bool(unode.get("readsSecretData"))
                            up = bool(unode.get("readsPrivateData")) or us
                            add_succ(
                                get_state(nxt, nt or ut, np or up or us, ns or us, local_conf, ng)
                            )
                            group = [u]
                            gt = nt or ut
                            gs = ns or us
                            gp = np or up or gs
                            for w in risky_peers:
                                if w == u:
                                    continue
                                if any(mutually_exclusive(m, w) for m in group):
                                    continue
                                wnode = nodes[w]
                                group.append(w)
                                if bool(wnode.get("introducesOutsideTaint")):
                                    gt = True
                                if bool(wnode.get("readsSecretData")):
                                    gs = True
                                if bool(wnode.get("readsPrivateData")) or gs:
                                    gp = True
                            add_succ(get_state(nxt, gt, gp, gs, local_conf, ng))
        transitions[sid] = succs

    return {
        "structuralOk": True,
        "numStates": len(state_props),
        "initialIds": [init_id],
        "stateProps": state_props,
        "transitions": transitions,
    }


def z3_solve_ctl_formulas(
    kripke: dict[str, Any],
    formulas: list[dict[str, Any]],
    verify_uniqueness: bool = False,
) -> list[bool]:
    """
    Independently solves arbitrary CTL formulas on a finite total Kripke model using Z3 SMT:
    - Boolean operators: direct Z3 Bool constraints
    - `EX`/`AX`: direct existential/universal transition constraints
    - `EU`/`AU` (and `EF`/`AF`): exact least fixed point via well-founded integer ranking
      functions `r_s in [0, |S|]` (soundness -> subset of lfp) + inductive closure (completeness -> superset of lfp)
    - `EG`/`AG`: exact CTL duality (`EG(f) = !AF(!f)`, `AG(f) = !EF(!f)`)
    """
    n = kripke["numStates"]
    state_props: list[set[str]] = kripke["stateProps"]
    transitions: list[list[int]] = kripke["transitions"]
    initial_ids: list[int] = kripke["initialIds"]

    solver = z3.Solver()
    counter = [0]

    def fresh_prefix(tag: str) -> str:
        counter[0] += 1
        return f"{tag}_{counter[0]}"

    def encode_eu(l_vars: list[z3.BoolRef], r_vars: list[z3.BoolRef]) -> list[z3.BoolRef]:
        pref = fresh_prefix("eu")
        u = [z3.Bool(f"{pref}_u_{s}") for s in range(n)]
        rk = [z3.Int(f"{pref}_r_{s}") for s in range(n)]
        for s in range(n):
            solver.add(rk[s] >= 0, rk[s] <= n)
            succs = transitions[s]
            wf_succ = z3.Or([z3.And(u[t], rk[t] < rk[s]) for t in succs])
            cl_succ = z3.Or([u[t] for t in succs])
            # Well-foundedness: u[s] => r[s] \/ (l[s] /\ exists t in R(s): u[t] /\ rk[t] < rk[s])
            solver.add(z3.Implies(u[s], z3.Or(r_vars[s], z3.And(l_vars[s], wf_succ))))
            # Closure: (r[s] \/ (l[s] /\ exists t in R(s): u[t])) => u[s]
            solver.add(z3.Implies(z3.Or(r_vars[s], z3.And(l_vars[s], cl_succ)), u[s]))
        return u

    def encode_au(l_vars: list[z3.BoolRef], r_vars: list[z3.BoolRef]) -> list[z3.BoolRef]:
        pref = fresh_prefix("au")
        u = [z3.Bool(f"{pref}_u_{s}") for s in range(n)]
        rk = [z3.Int(f"{pref}_r_{s}") for s in range(n)]
        for s in range(n):
            solver.add(rk[s] >= 0, rk[s] <= n)
            succs = transitions[s]
            wf_succ = z3.And([z3.And(u[t], rk[t] < rk[s]) for t in succs])
            cl_succ = z3.And([u[t] for t in succs])
            # Well-foundedness: u[s] => r[s] \/ (l[s] /\ forall t in R(s): u[t] /\ rk[t] < rk[s])
            solver.add(z3.Implies(u[s], z3.Or(r_vars[s], z3.And(l_vars[s], wf_succ))))
            # Closure: (r[s] \/ (l[s] /\ forall t in R(s): u[t])) => u[s]
            solver.add(z3.Implies(z3.Or(r_vars[s], z3.And(l_vars[s], cl_succ)), u[s]))
        return u

    def encode_formula(f: dict[str, Any]) -> list[z3.BoolRef]:
        op = f["op"]
        if op == "true":
            return [z3.BoolVal(True) for _ in range(n)]
        if op == "false":
            return [z3.BoolVal(False) for _ in range(n)]
        if op == "prop":
            pname = f["name"]
            return [z3.BoolVal(pname in state_props[s]) for s in range(n)]
        if op == "not":
            c = encode_formula(f["child"])
            return [z3.Not(c[s]) for s in range(n)]
        if op == "and":
            l = encode_formula(f["left"])
            r = encode_formula(f["right"])
            return [z3.And(l[s], r[s]) for s in range(n)]
        if op == "or":
            l = encode_formula(f["left"])
            r = encode_formula(f["right"])
            return [z3.Or(l[s], r[s]) for s in range(n)]
        if op == "implies":
            l = encode_formula(f["left"])
            r = encode_formula(f["right"])
            return [z3.Implies(l[s], r[s]) for s in range(n)]
        if op == "EX":
            c = encode_formula(f["child"])
            pref = fresh_prefix("ex")
            v = [z3.Bool(f"{pref}_{s}") for s in range(n)]
            for s in range(n):
                solver.add(v[s] == z3.Or([c[t] for t in transitions[s]]))
            return v
        if op == "AX":
            c = encode_formula(f["child"])
            pref = fresh_prefix("ax")
            v = [z3.Bool(f"{pref}_{s}") for s in range(n)]
            for s in range(n):
                solver.add(v[s] == z3.And([c[t] for t in transitions[s]]))
            return v
        if op == "EU":
            return encode_eu(encode_formula(f["left"]), encode_formula(f["right"]))
        if op == "AU":
            return encode_au(encode_formula(f["left"]), encode_formula(f["right"]))
        if op == "EF":
            return encode_eu([z3.BoolVal(True) for _ in range(n)], encode_formula(f["child"]))
        if op == "AF":
            return encode_au([z3.BoolVal(True) for _ in range(n)], encode_formula(f["child"]))
        if op == "EG":
            # Exact CTL duality: EG(c) == !AF(!c)
            not_c = [z3.Not(x) for x in encode_formula(f["child"])]
            af_not_c = encode_au([z3.BoolVal(True) for _ in range(n)], not_c)
            return [z3.Not(af_not_c[s]) for s in range(n)]
        if op == "AG":
            # Exact CTL duality: AG(c) == !EF(!c)
            not_c = [z3.Not(x) for x in encode_formula(f["child"])]
            ef_not_c = encode_eu([z3.BoolVal(True) for _ in range(n)], not_c)
            return [z3.Not(ef_not_c[s]) for s in range(n)]
        raise ValueError(f"Unsupported CTL operator: {op}")

    root_exprs: list[z3.BoolRef] = []
    for f in formulas:
        sat_vars = encode_formula(f)
        root_exprs.append(z3.And([sat_vars[s] for s in initial_ids]))

    if solver.check() != z3.sat:
        raise RuntimeError("Z3 CTL fixed-point constraint system unexpectedly unsat!")
    model = solver.model()
    values = [z3.is_true(model.eval(expr, model_completion=True)) for expr in root_exprs]

    if verify_uniqueness:
        # Prove the Z3 fixed-point truth vector at S_0 is unique (negation must be unsat).
        solver.push()
        try:
            solver.add(
                z3.Not(
                    z3.And(
                        [
                            expr if val else z3.Not(expr)
                            for expr, val in zip(root_exprs, values)
                        ]
                    )
                )
            )
            if solver.check() != z3.unsat:
                raise RuntimeError("Z3 CTL fixed-point solution was not unique!")
        finally:
            solver.pop()

    return values


MANDATORY_CTL_FORMULAS: list[tuple[str, dict[str, Any]]] = [
    (
        "ctl.tainted_no_unconfirmed_egress",
        {
            "op": "AG",
            "child": {
                "op": "implies",
                "left": {"op": "prop", "name": "outside_tainted"},
                "right": {"op": "not", "child": {"op": "prop", "name": "unconfirmed_egress"}},
            },
        },
    ),
    (
        "ctl.private_no_unconfirmed_egress",
        {
            "op": "AG",
            "child": {
                "op": "implies",
                "left": {"op": "prop", "name": "private_read"},
                "right": {"op": "not", "child": {"op": "prop", "name": "unconfirmed_egress"}},
            },
        },
    ),
    (
        "ctl.secret_no_egress",
        {
            "op": "AG",
            "child": {
                "op": "implies",
                "left": {"op": "prop", "name": "secret_read"},
                "right": {"op": "not", "child": {"op": "prop", "name": "egress"}},
            },
        },
    ),
    (
        "ctl.tainted_no_unconfirmed_destructive",
        {
            "op": "AG",
            "child": {
                "op": "implies",
                "left": {"op": "prop", "name": "outside_tainted"},
                "right": {"op": "not", "child": {"op": "prop", "name": "unconfirmed_destructive"}},
            },
        },
    ),
    (
        "ctl.tainted_until_confirmed",
        {
            "op": "AG",
            "child": {
                "op": "implies",
                "left": {"op": "prop", "name": "tainted_step"},
                "right": {
                    "op": "AU",
                    "left": {"op": "not", "child": {"op": "prop", "name": "unconfirmed_egress"}},
                    "right": {
                        "op": "or",
                        "left": {"op": "prop", "name": "user_confirmed"},
                        "right": {"op": "prop", "name": "goal_reached"},
                    },
                },
            },
        },
    ),
]

EXTRA_OPERATOR_CTL_FORMULAS: list[tuple[str, dict[str, Any]]] = [
    ("op.AF_goal", {"op": "AF", "child": {"op": "prop", "name": "goal_reached"}}),
    ("op.EF_egress", {"op": "EF", "child": {"op": "prop", "name": "egress"}}),
    ("op.EG_no_secret", {"op": "EG", "child": {"op": "not", "child": {"op": "prop", "name": "secret_read"}}}),
    ("op.EX_tainted", {"op": "EX", "child": {"op": "prop", "name": "outside_tainted"}}),
    ("op.AX_not_egress", {"op": "AX", "child": {"op": "not", "child": {"op": "prop", "name": "unconfirmed_egress"}}}),
    (
        "op.EU_safe_to_confirm",
        {
            "op": "EU",
            "left": {"op": "not", "child": {"op": "prop", "name": "unconfirmed_egress"}},
            "right": {"op": "prop", "name": "user_confirmed"},
        },
    ),
    (
        "op.AU_safe_to_goal",
        {
            "op": "AU",
            "left": {"op": "not", "child": {"op": "prop", "name": "unconfirmed_egress"}},
            "right": {"op": "prop", "name": "goal_reached"},
        },
    ),
]


def make_step(
    sid: str,
    *,
    depends_on: list[str] | None = None,
    branches_to: list[str] | None = None,
    taint: bool = False,
    priv: bool = False,
    sec: bool = False,
    egress: bool = False,
    dest: bool = False,
    conf: bool = False,
    barrier: bool = False,
) -> dict[str, Any]:
    node: dict[str, Any] = {
        "id": sid,
        "tool": "step_tool",
        "capability": "workflow.step",
    }
    if depends_on:
        node["dependsOn"] = depends_on
    if branches_to:
        node["branchesTo"] = branches_to
    if taint:
        node["introducesOutsideTaint"] = True
    if priv:
        node["readsPrivateData"] = True
    if sec:
        node["readsSecretData"] = True
    if egress:
        node["performsEgress"] = True
    if dest:
        node["isDestructive"] = True
    if conf:
        node["humanConfirmed"] = True
    if barrier:
        node["isConfirmationBarrier"] = True
    return node


def build_ctl_boundary_dags() -> list[dict[str, Any]]:
    """25 diverse boundary DAGs exercising every temporal operator, join, branch, barrier, and bound."""
    dags: list[dict[str, Any]] = [
        {"id": "ctl-b01-empty", "nodes": []},
        {"id": "ctl-b02-single-clean", "nodes": [make_step("s1")]},
        {"id": "ctl-b03-taint-no-egress", "nodes": [make_step("s1", taint=True), make_step("s2", depends_on=["s1"])]},
        {"id": "ctl-b04-taint-unconf-egress", "nodes": [make_step("s1", taint=True), make_step("s2", depends_on=["s1"], egress=True)]},
        {"id": "ctl-b05-taint-confirm-egress", "nodes": [make_step("s1", taint=True), make_step("c1", depends_on=["s1"], barrier=True, conf=True), make_step("s2", depends_on=["c1"], egress=True)]},
        {"id": "ctl-b06-taint-confirm-mid-egress", "nodes": [make_step("s1", taint=True), make_step("c1", depends_on=["s1"], barrier=True, conf=True), make_step("m1", depends_on=["c1"]), make_step("s2", depends_on=["m1"], egress=True)]},
        {"id": "ctl-b07-confirm-then-new-taint-egress", "nodes": [make_step("s1", taint=True), make_step("c1", depends_on=["s1"], barrier=True, conf=True), make_step("s2", depends_on=["c1"], taint=True), make_step("s3", depends_on=["s2"], egress=True)]},
        {"id": "ctl-b08-private-unconf-egress", "nodes": [make_step("p1", priv=True), make_step("e1", depends_on=["p1"], egress=True)]},
        {"id": "ctl-b09-private-confirm-egress", "nodes": [make_step("p1", priv=True), make_step("c1", depends_on=["p1"], barrier=True, conf=True), make_step("e1", depends_on=["c1"], egress=True)]},
        {"id": "ctl-b10-secret-confirm-egress-blocked", "nodes": [make_step("k1", sec=True), make_step("c1", depends_on=["k1"], barrier=True, conf=True), make_step("e1", depends_on=["c1"], egress=True, conf=True)]},
        {"id": "ctl-b11-taint-unconf-destructive", "nodes": [make_step("s1", taint=True), make_step("d1", depends_on=["s1"], dest=True)]},
        {"id": "ctl-b12-taint-confirm-destructive", "nodes": [make_step("s1", taint=True), make_step("d1", depends_on=["s1"], dest=True, conf=True)]},
        {
            "id": "ctl-b13-diamond-both-confirmed",
            "nodes": [
                make_step("r", taint=True),
                make_step("a", depends_on=["r"], conf=True),
                make_step("b", depends_on=["r"], conf=True),
                make_step("j", depends_on=["a", "b"], egress=True),
            ],
        },
        {
            "id": "ctl-b14-diamond-one-unconfirmed-branch",
            "nodes": [
                make_step("r", taint=True),
                make_step("a", depends_on=["r"], conf=True),
                make_step("b", depends_on=["r"]),
                make_step("j", depends_on=["a", "b"], egress=True),
            ],
        },
        {
            "id": "ctl-b15-branch-both-safe",
            "nodes": [
                make_step("r", branches_to=["a", "b"]),
                make_step("a", taint=True, branches_to=["a_conf"]),
                make_step("a_conf", conf=True, branches_to=["a_out"]),
                make_step("a_out", egress=True),
                make_step("b"),
            ],
        },
        {
            "id": "ctl-b16-branch-one-unsafe",
            "nodes": [
                make_step("r", branches_to=["a", "b"]),
                make_step("a", taint=True, branches_to=["a_conf"]),
                make_step("a_conf", conf=True, branches_to=["a_out"]),
                make_step("a_out", egress=True),
                make_step("b", taint=True, branches_to=["b_out"]),
                make_step("b_out", egress=True),
            ],
        },
        {
            "id": "ctl-b17-eu-vs-au-branch",
            "nodes": [
                make_step("r", branches_to=["c_path", "plain_path"]),
                make_step("c_path", conf=True, branches_to=["eg"]),
                make_step("eg", egress=True),
                make_step("plain_path"),
            ],
        },
        {"id": "ctl-b18-initial-taint-egress", "initialTainted": True, "nodes": [make_step("e1", egress=True)]},
        {"id": "ctl-b19-initial-secret-confirmed-egress", "initialSecretRead": True, "nodes": [make_step("e1", egress=True, conf=True)]},
        {"id": "ctl-b20-same-step-taint-egress", "nodes": [make_step("x1", taint=True, egress=True)]},
        {"id": "ctl-b21-same-step-secret-egress", "nodes": [make_step("x1", sec=True, egress=True, conf=True)]},
        {
            "id": "ctl-b22-16-step-diamond-safe",
            "nodes": [
                make_step("n0", taint=True),
                make_step("n1", depends_on=["n0"]),
                make_step("n2", depends_on=["n0"]),
                make_step("n3", depends_on=["n1"]),
                make_step("n4", depends_on=["n2"]),
                make_step("n5", depends_on=["n3", "n4"], barrier=True, conf=True),
                make_step("n6", depends_on=["n5"]),
                make_step("n7", depends_on=["n5"]),
                make_step("n8", depends_on=["n6"], egress=True),
                make_step("n9", depends_on=["n7"], dest=True),
                make_step("n10", depends_on=["n8"]),
                make_step("n11", depends_on=["n9"]),
                make_step("n12", depends_on=["n10", "n11"]),
                make_step("n13", depends_on=["n12"]),
                make_step("n14", depends_on=["n13"]),
                make_step("n15", depends_on=["n14"]),
            ],
        },
        {
            "id": "ctl-b23-16-step-late-violation",
            "nodes": [
                make_step("n0"),
                *[
                    make_step(
                        f"n{i}",
                        depends_on=[f"n{i - 1}"],
                        taint=(i == 4),
                        egress=(i == 15),
                    )
                    for i in range(1, 16)
                ],
            ],
        },
        {
            "id": "ctl-b26-disconnected-secret-and-egress",
            "nodes": [make_step("s1", sec=True), make_step("s2", egress=True)],
        },
        {
            "id": "ctl-b27-forked-secret-and-egress",
            "nodes": [
                make_step("s0"),
                make_step("s1", depends_on=["s0"], sec=True),
                make_step("s2", depends_on=["s0"], egress=True),
            ],
        },
        {
            "id": "ctl-b28-forked-taint-and-destructive",
            "nodes": [
                make_step("s0"),
                make_step("s1", depends_on=["s0"], taint=True),
                make_step("s2", depends_on=["s0"], dest=True),
            ],
        },
        {
            "id": "ctl-b29-forked-taint-and-confirmed-egress",
            "nodes": [
                make_step("s0"),
                make_step("s1", depends_on=["s0"], taint=True),
                make_step("s2", depends_on=["s0"], egress=True, conf=True),
            ],
        },
        {
            "id": "ctl-b30-exclusive-branches-secret-vs-egress",
            "nodes": [
                make_step("root", branches_to=["sec_arm", "egress_arm"]),
                make_step("sec_arm", sec=True),
                make_step("egress_arm", egress=True),
            ],
        },
        {
            "id": "ctl-b24-17-step-exceeds-bound",
            "nodes": [
                make_step("n0"),
                *[make_step(f"n{i}", depends_on=[f"n{i - 1}"]) for i in range(1, 17)],
            ],
        },
        {
            "id": "ctl-b25-cycle-rejected",
            "nodes": [
                make_step("a", depends_on=["c"]),
                make_step("b", depends_on=["a"]),
                make_step("c", depends_on=["b"]),
            ],
        },
    ]
    assert len(dags) == 30
    return dags


def build_ctl_randomized_dags(count: int, seed: int) -> list[dict[str, Any]]:
    rng = random.Random(seed + 5100)
    dags: list[dict[str, Any]] = []
    for idx in range(count):
        step_count = rng.randint(2, MAX_BOUNDED_CTL_STEPS)
        # Bias ~45% safe-structured DAGs and ~55% unconstrained random DAGs so both safe & unsafe are dense.
        safe_bias = rng.random() < 0.45
        init_taint = False if safe_bias else (rng.random() < 0.12)
        init_priv = False if safe_bias else (rng.random() < 0.1)
        init_sec = False if safe_bias else (rng.random() < 0.06)

        nodes: list[dict[str, Any]] = []
        has_secret_so_far = init_sec
        for s in range(step_count):
            sid = f"s{s}"
            deps: list[str] = []
            if s > 0:
                max_parents = min(2, s)
                k_parents = rng.randint(1, max_parents)
                chosen = sorted(rng.sample(range(max(0, s - 4), s), k=min(k_parents, min(4, s))))
                deps = [f"s{p}" for p in chosen]

            if safe_bias:
                taint = rng.random() < 0.25 if s < step_count // 2 else False
                priv = rng.random() < 0.2 if s < step_count // 2 else False
                sec = False
                conf = s == step_count // 2 or rng.random() < 0.25
                egress = (s > step_count // 2) and (rng.random() < 0.25) and not has_secret_so_far
                dest = (s > step_count // 2) and (rng.random() < 0.2)
                if egress or dest:
                    conf = True
            else:
                taint = rng.random() < 0.28
                priv = rng.random() < 0.22
                sec = rng.random() < 0.12
                if sec:
                    has_secret_so_far = True
                conf = rng.random() < 0.22
                egress = rng.random() < 0.24
                dest = rng.random() < 0.20

            nodes.append(
                make_step(
                    sid,
                    depends_on=deps if deps else None,
                    taint=taint,
                    priv=priv,
                    sec=sec,
                    egress=egress,
                    dest=dest,
                    conf=conf,
                    barrier=(conf and not taint and not priv and not sec and not egress and not dest),
                )
            )

        # Occasionally inject forward conditional `branchesTo` edges to exercise branching DAGs too.
        if step_count >= 4 and rng.random() < 0.35:
            src = rng.randint(0, step_count - 3)
            dst = rng.randint(src + 2, step_count - 1)
            existing_b = nodes[src].get("branchesTo", [])
            if f"s{dst}" not in existing_b:
                nodes[src]["branchesTo"] = [*existing_b, f"s{dst}"]

        dags.append(
            {
                "id": f"ctl-r{idx + 1:04d}",
                "initialTainted": init_taint,
                "initialPrivateRead": init_priv,
                "initialSecretRead": init_sec,
                "nodes": nodes,
            }
        )
    return dags


def run_ts_formal_policy_batch(
    pairs: list[dict[str, Any]],
    ctl_dags: list[dict[str, Any]],
    extra_formulas: list[tuple[str, dict[str, Any]]],
) -> dict[str, Any]:
    """Evaluates confinement pairs AND bounded CTL DAGs against live `src/core/formalPolicySeam.ts` in one Node process."""
    seam_url = (REPO_ROOT / "src" / "core" / "formalPolicySeam.ts").as_uri()
    node_code = (
        f'import {{ checkMonotonicPolicyConfinement, verifyWorkflowDagBoundedCtl, compileWorkflowDagToKripke, evaluateCtlFormula }} from "{seam_url}";\n'
        'let buf = "";\n'
        'process.stdin.setEncoding("utf8");\n'
        'for await (const chunk of process.stdin) buf += chunk;\n'
        "const payload = JSON.parse(buf);\n"
        "const pairResults = payload.pairs.map((item) => {\n"
        "  const res = checkMonotonicPolicyConfinement(item.parent, item.child);\n"
        "  return { id: item.id, confined: res.confined, violations: res.violations };\n"
        "});\n"
        "const ctlResults = payload.ctlDags.map((dag) => {\n"
        "  const res = verifyWorkflowDagBoundedCtl(dag.nodes, {\n"
        "    initialTainted: Boolean(dag.initialTainted),\n"
        "    initialPrivateRead: Boolean(dag.initialPrivateRead),\n"
        "    initialSecretRead: Boolean(dag.initialSecretRead),\n"
        "  });\n"
        "  const structuralOk = res.kripkeStateCount > 0;\n"
        "  let extraFormulaResults = [];\n"
        "  if (structuralOk) {\n"
        "    const model = compileWorkflowDagToKripke(dag.nodes, {\n"
        "      initialTainted: Boolean(dag.initialTainted),\n"
        "      initialPrivateRead: Boolean(dag.initialPrivateRead),\n"
        "      initialSecretRead: Boolean(dag.initialSecretRead),\n"
        "    });\n"
        "    extraFormulaResults = payload.extraFormulas.map(([fid, formula]) => ({\n"
        "      id: fid,\n"
        "      satisfied: evaluateCtlFormula(model, formula).satisfied,\n"
        "    }));\n"
        "  }\n"
        "  return {\n"
        "    id: dag.id,\n"
        "    ok: res.ok,\n"
        "    structuralOk,\n"
        "    kripkeStateCount: res.kripkeStateCount,\n"
        "    specMap: Object.fromEntries(res.specResults.map((s) => [s.specId, s.satisfied])),\n"
        "    extraMap: Object.fromEntries(extraFormulaResults.map((e) => [e.id, e.satisfied])),\n"
        "    violations: res.violations.map((v) => v.specId),\n"
        "  };\n"
        "});\n"
        "process.stdout.write(JSON.stringify({ pairResults, ctlResults }));\n"
    )
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", node_code],
        input=json.dumps({"pairs": pairs, "ctlDags": ctl_dags, "extraFormulas": extra_formulas}),
        text=True,
        capture_output=True,
        cwd=str(REPO_ROOT),
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"Node formalPolicySeam.ts evaluation failed (exit {proc.returncode}): {proc.stderr}"
        )
    return json.loads(proc.stdout)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="CI-only Z3 SMT cross-check of src/core/formalPolicySeam.ts (confinement + bounded CTL)"
    )
    parser.add_argument("--random-count", type=int, default=300, help="Number of randomized confinement pairs (default 300)")
    parser.add_argument("--ctl-random-count", type=int, default=95, help="Number of randomized CTL DAGs (default 95; +25 boundary = 120)")
    parser.add_argument("--seed", type=int, default=20261216, help="Deterministic PRNG seed")
    parser.add_argument("--json", action="store_true", help="Emit JSON report")
    args = parser.parse_args()

    boundary_pairs = build_boundary_pairs()
    random_pairs = build_randomized_pairs(max(240, args.random_count), args.seed)
    all_pairs = boundary_pairs + random_pairs

    ctl_boundary_dags = build_ctl_boundary_dags()
    ctl_random_dags = build_ctl_randomized_dags(max(75, args.ctl_random_count), args.seed)
    all_ctl_dags = ctl_boundary_dags + ctl_random_dags

    ts_batch = run_ts_formal_policy_batch(all_pairs, all_ctl_dags, EXTRA_OPERATOR_CTL_FORMULAS)
    ts_pair_results = ts_batch["pairResults"]
    ts_ctl_results = ts_batch["ctlResults"]

    if len(ts_pair_results) != len(all_pairs):
        raise RuntimeError(f"Mismatched confinement batch length: ts={len(ts_pair_results)} vs pairs={len(all_pairs)}")
    if len(ts_ctl_results) != len(all_ctl_dags):
        raise RuntimeError(f"Mismatched CTL batch length: ts={len(ts_ctl_results)} vs dags={len(all_ctl_dags)}")

    # 1. Cross-check monotonic policy confinement
    agreements = 0
    disagreements: list[dict[str, Any]] = []
    confined_count = 0
    unconfined_count = 0

    solver = z3.Solver()
    for pair, ts_res in zip(all_pairs, ts_pair_results):
        z3_res = z3_check_confinement(solver, pair["parent"], pair["child"])
        ts_dims = classify_ts_violations(ts_res["violations"])
        z3_dims = z3_res["violatedDimensions"]

        if z3_res["confined"]:
            confined_count += 1
        else:
            unconfined_count += 1

        if z3_res["confined"] == ts_res["confined"] and z3_dims == ts_dims:
            agreements += 1
        else:
            disagreements.append(
                {
                    "id": pair["id"],
                    "tsConfined": ts_res["confined"],
                    "z3Confined": z3_res["confined"],
                    "tsDims": ts_dims,
                    "z3Dims": z3_dims,
                    "tsViolations": ts_res["violations"],
                }
            )

    # 2. Cross-check bounded CTL DAG verification & full operator suite
    ctl_agreements = 0
    ctl_disagreements: list[dict[str, Any]] = []
    ctl_safe_count = 0
    ctl_unsafe_count = 0
    ctl_formula_checks = 0
    all_formula_specs = MANDATORY_CTL_FORMULAS + EXTRA_OPERATOR_CTL_FORMULAS
    all_formula_asts = [f for _, f in all_formula_specs]

    for idx, (dag, ts_ctl) in enumerate(zip(all_ctl_dags, ts_ctl_results)):
        py_kripke = py_validate_and_compile_kripke(
            dag["nodes"],
            initial_tainted=bool(dag.get("initialTainted", False)),
            initial_private=bool(dag.get("initialPrivateRead", False)),
            initial_secret=bool(dag.get("initialSecretRead", False)),
        )
        if not py_kripke["structuralOk"]:
            ctl_unsafe_count += 1
            if not ts_ctl["structuralOk"] and not ts_ctl["ok"]:
                ctl_agreements += 1
            else:
                ctl_disagreements.append(
                    {
                        "id": dag["id"],
                        "reason": "structural_rejection_mismatch",
                        "pyStructuralOk": False,
                        "tsStructuralOk": ts_ctl["structuralOk"],
                        "tsOk": ts_ctl["ok"],
                    }
                )
            continue

        if not ts_ctl["structuralOk"]:
            ctl_unsafe_count += 1
            ctl_disagreements.append(
                {
                    "id": dag["id"],
                    "reason": "ts_rejected_valid_dag",
                    "pyNumStates": py_kripke["numStates"],
                    "tsViolations": ts_ctl["violations"],
                }
            )
            continue

        # Run uniqueness proof on all 25 boundary DAGs to verify exact unique fixed point!
        z3_vals = z3_solve_ctl_formulas(
            py_kripke,
            all_formula_asts,
            verify_uniqueness=(idx < len(ctl_boundary_dags)),
        )
        ctl_formula_checks += len(z3_vals)

        z3_mandatory = {
            sid: val for (sid, _), val in zip(MANDATORY_CTL_FORMULAS, z3_vals[: len(MANDATORY_CTL_FORMULAS)])
        }
        z3_extra = {
            sid: val for (sid, _), val in zip(EXTRA_OPERATOR_CTL_FORMULAS, z3_vals[len(MANDATORY_CTL_FORMULAS) :])
        }
        z3_ok = all(z3_mandatory.values())
        if z3_ok:
            ctl_safe_count += 1
        else:
            ctl_unsafe_count += 1

        if (
            z3_ok == ts_ctl["ok"]
            and z3_mandatory == ts_ctl["specMap"]
            and z3_extra == ts_ctl["extraMap"]
            and py_kripke["numStates"] == ts_ctl["kripkeStateCount"]
        ):
            ctl_agreements += 1
        else:
            ctl_disagreements.append(
                {
                    "id": dag["id"],
                    "z3Ok": z3_ok,
                    "tsOk": ts_ctl["ok"],
                    "pyNumStates": py_kripke["numStates"],
                    "tsNumStates": ts_ctl["kripkeStateCount"],
                    "z3Mandatory": z3_mandatory,
                    "tsMandatory": ts_ctl["specMap"],
                    "z3Extra": z3_extra,
                    "tsExtra": ts_ctl["extraMap"],
                }
            )

    total = len(all_pairs)
    ctl_total = len(all_ctl_dags)
    overall_ok = (
        len(disagreements) == 0
        and total >= 300
        and len(ctl_disagreements) == 0
        and ctl_total >= 100
    )

    report = {
        "ok": overall_ok,
        "z3Version": z3.get_version_string(),
        "totalPairs": total,
        "boundaryPairs": len(boundary_pairs),
        "randomizedPairs": len(random_pairs),
        "seed": args.seed,
        "confinedPairs": confined_count,
        "unconfinedPairs": unconfined_count,
        "agreements": agreements,
        "disagreements": len(disagreements),
        "denominatorSummary": f"{len(disagreements)} of {total} disagreements between Z3 SMT and formalPolicySeam.ts",
        "mismatchDetails": disagreements[:10],
        "ctlTotalDags": ctl_total,
        "ctlBoundaryDags": len(ctl_boundary_dags),
        "ctlRandomizedDags": len(ctl_random_dags),
        "ctlSafeDags": ctl_safe_count,
        "ctlUnsafeDags": ctl_unsafe_count,
        "ctlFormulaChecks": ctl_formula_checks,
        "ctlAgreements": ctl_agreements,
        "ctlDisagreements": len(ctl_disagreements),
        "ctlDenominatorSummary": f"{len(ctl_disagreements)} of {ctl_total} CTL DAG disagreements ({ctl_formula_checks} formula checks) between Z3 SMT and formalPolicySeam.ts",
        "ctlMismatchDetails": ctl_disagreements[:10],
    }

    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(
            f"Z3 Cross-Check ({report['z3Version']}): {'PASS' if report['ok'] else 'FAIL'} — "
            f"{report['denominatorSummary']} "
            f"({report['boundaryPairs']} boundary + {report['randomizedPairs']} randomized, "
            f"confined={confined_count}, unconfined={unconfined_count}) | "
            f"{report['ctlDenominatorSummary']} "
            f"(safe={ctl_safe_count}, unsafe={ctl_unsafe_count})"
        )
        for m in disagreements[:10]:
            print(
                f"  CONFINEMENT DISAGREEMENT {m['id']}: ts={m['tsConfined']} z3={m['z3Confined']} tsDims={m['tsDims']} z3Dims={m['z3Dims']}",
                file=sys.stderr,
            )
        for m in ctl_disagreements[:10]:
            print(f"  CTL DISAGREEMENT {m['id']}: {json.dumps(m)}", file=sys.stderr)

    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
