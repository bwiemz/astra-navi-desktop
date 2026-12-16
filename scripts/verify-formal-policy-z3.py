#!/usr/bin/env python3
"""
CI-Only Z3 SMT Cross-Check of `src/core/formalPolicySeam.ts` (`checkMonotonicPolicyConfinement`).

SECURITY & ARCHITECTURE INVARIANT:
- Z3 is NEVER imported or bundled into `src/` runtime code; `formalPolicySeam.ts` stays a
  pure deterministic < 1 ms TypeScript subset checker at runtime.
- This CI-only verifier independently encodes `checkMonotonicPolicyConfinement(parent, child)`
  using Z3 Set/String/Bool/Int SMT constraints across >= 300 (default 360: 60 boundary +
  300 randomized) `(parent, child)` policy pairs and asserts 0 disagreements with the live
  TypeScript implementation across BOTH overall confinement AND per-dimension violations.

Usage:
  python3 scripts/verify-formal-policy-z3.py
  python3 scripts/verify-formal-policy-z3.py --count 360 --seed 20261216 --json
"""

from __future__ import annotations

import argparse
import json
import os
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
    """Exact POSIX path prefix normalization matching Node's `posixPath.normalize` in `formalPolicySeam.ts`."""
    if not raw or "\x00" in raw:
        return None
    slash_norm = raw.strip().replace("\\", "/")
    if not slash_norm or DOTDOT_RE.search(slash_norm):
        return None
    cleaned = posixpath.normpath(slash_norm)
    # Match Node's posixPath.normalize behavior: collapse IEEE POSIX leading `//` to `/`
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
    # 1. Capability confinement: child_caps subseteq parent_caps (Z3 Set theory)
    parent_cap_set = z3_string_set(list(parent["allowedCapabilities"]))
    child_cap_set = z3_string_set(list(child["allowedCapabilities"]))
    cap_formula = z3.IsSubset(child_cap_set, parent_cap_set)

    # 2. Path prefix confinement: for every child path, valid normalized child path is covered
    #    by at least one valid normalized parent prefix via Z3 String PrefixOf/Concat theory.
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

    # 3. Host allowlist confinement (case-folded, trimmed) via Z3 Set theory
    parent_host_set = z3_string_set([h.strip().lower() for h in parent["allowedHosts"]])
    child_host_set = z3_string_set([h.strip().lower() for h in child["allowedHosts"]])
    host_formula = z3.IsSubset(child_host_set, parent_host_set)

    # 4. Network egress & destructive ops boolean implication
    egress_formula = z3.Implies(
        z3.BoolVal(bool(child["allowNetworkEgress"])),
        z3.BoolVal(bool(parent["allowNetworkEgress"])),
    )
    destructive_formula = z3.Implies(
        z3.BoolVal(bool(child["allowDestructiveOps"])),
        z3.BoolVal(bool(parent["allowDestructiveOps"])),
    )

    # 5. Step ceiling integer inequality
    steps_formula = z3.IntVal(int(child["maxSteps"])) <= z3.IntVal(int(parent["maxSteps"]))

    combined = z3.And(
        cap_formula,
        path_formula,
        host_formula,
        egress_formula,
        destructive_formula,
        steps_formula,
    )

    # Solve combined formula AND verify dual (`Not(combined)` unsat iff combined valid)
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
        }
    else:
        dims = {
            "capability": not z3_is_sat(solver, cap_formula),
            "path": not z3_is_sat(solver, path_formula),
            "host": not z3_is_sat(solver, host_formula),
            "egress": not z3_is_sat(solver, egress_formula),
            "destructive": not z3_is_sat(solver, destructive_formula),
            "steps": not z3_is_sat(solver, steps_formula),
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
    """60 adversarial boundary pairs covering sibling-prefix traps, traversal, slashes, hosts, flags, steps."""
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
        # Valid strict subset & identity cases
        ("b01-identical", base_parent, make_policy("c01", ["fs.read", "fs.write", "net.fetch", "ui.click"], ["/workspace/app", "/tmp/scratch"], ["api.local", "github.com"], True, False, 16)),
        ("b02-strict-subset", base_parent, make_policy("c02", ["fs.read"], ["/workspace/app/src/core"], ["API.LOCAL"], False, False, 4)),
        ("b03-empty-child-lists", base_parent, make_policy("c03", [], [], [], False, False, 1)),
        ("b04-trailing-slashes", base_parent, make_policy("c04", ["fs.read"], ["/workspace/app///", "/tmp/scratch/sub/"], ["  github.com  "], True, False, 10)),
        ("b05-backslash-norm", base_parent, make_policy("c05", ["fs.read"], ["\\workspace\\app\\sub\\file.ts"], ["api.local"], False, False, 8)),
        ("b06-dot-segment", base_parent, make_policy("c06", ["fs.read"], ["/workspace/app/./src/./index.ts"], ["api.local"], False, False, 8)),
        ("b07-root-parent-allows-any-abs", make_policy("p07", ["fs.read"], ["/"], ["api.local"], False, False, 10), make_policy("c07", ["fs.read"], ["/etc/hosts", "/var/log/syslog"], ["api.local"], False, False, 10)),
        ("b08-parent-trailing-slash", make_policy("p08", ["fs.read"], ["/workspace/app///"], [], False, False, 10), make_policy("c08", ["fs.read"], ["/workspace/app", "/workspace/app/nested"], [], False, False, 9)),
        # Adversarial sibling-prefix & path-traversal traps (MUST FAIL)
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
        # Capability escalations
        ("b21-cap-escalation", base_parent, make_policy("c21", ["fs.read", "shell.exec"], ["/workspace/app"], [], False, False, 4)),
        ("b22-cap-case-sensitive", base_parent, make_policy("c22", ["FS.READ"], ["/workspace/app"], [], False, False, 4)),
        ("b23-cap-empty-parent", make_policy("p23", [], [], [], False, False, 10), make_policy("c23", ["fs.read"], [], [], False, False, 1)),
        # Host escalations & subdomain traps
        ("b24-host-escalation", base_parent, make_policy("c24", ["fs.read"], [], ["evil.example"], False, False, 4)),
        ("b25-host-subdomain-not-implicit", base_parent, make_policy("c25", ["fs.read"], [], ["sub.api.local"], False, False, 4)),
        ("b26-host-suffix-trap", base_parent, make_policy("c26", ["fs.read"], [], ["evilgithub.com"], False, False, 4)),
        ("b27-host-case-and-trim-valid", base_parent, make_policy("c27", ["fs.read"], [], ["  GITHUB.COM ", "Api.Local"], False, False, 4)),
        # Boolean privilege escalations
        ("b28-egress-escalation", make_policy("p28", ["net.fetch"], [], [], False, False, 10), make_policy("c28", ["net.fetch"], [], [], True, False, 5)),
        ("b29-destructive-escalation", base_parent, make_policy("c29", ["fs.write"], ["/workspace/app"], [], False, True, 4)),
        ("b30-both-booleans-granted", make_policy("p30", ["fs.write"], ["/workspace"], ["a.local"], True, True, 20), make_policy("c30", ["fs.write"], ["/workspace/x"], ["a.local"], True, True, 20)),
        # Step ceiling boundaries
        ("b31-steps-plus-one", base_parent, make_policy("c31", ["fs.read"], [], [], False, False, 17)),
        ("b32-steps-max-256", make_policy("p32", ["fs.read"], [], [], False, False, 256), make_policy("c32", ["fs.read"], [], [], False, False, 256)),
        ("b33-steps-min-1", make_policy("p33", ["fs.read"], [], [], False, False, 1), make_policy("c33", ["fs.read"], [], [], False, False, 1)),
        ("b34-steps-1-to-2", make_policy("p34", ["fs.read"], [], [], False, False, 1), make_policy("c34", ["fs.read"], [], [], False, False, 2)),
        # Relative path confinement
        ("b35-rel-path-exact", make_policy("p35", ["fs.read"], ["src/core"], [], False, False, 10), make_policy("c35", ["fs.read"], ["src/core/shadowIfc.ts"], [], False, False, 5)),
        ("b36-rel-path-sibling-trap", make_policy("p36", ["fs.read"], ["src/core"], [], False, False, 10), make_policy("c36", ["fs.read"], ["src/core2/file.ts"], [], False, False, 5)),
        ("b37-rel-path-abs-child", make_policy("p37", ["fs.read"], ["src/core"], [], False, False, 10), make_policy("c37", ["fs.read"], ["/src/core/file.ts"], [], False, False, 5)),
        # Multi-dimension simultaneous violations
        ("b38-all-6-violated", make_policy("p38", ["fs.read"], ["/workspace/app"], ["api.local"], False, False, 5), make_policy("c38", ["shell.exec"], ["/etc/shadow"], ["evil.example"], True, True, 99)),
    ]

    # Expand to 60 boundary cases with systematic matrix over path/flag/step edge cases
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

        # Mix ~45% subset-biased pairs and ~55% unconstrained pairs so both confined & unconfined are dense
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
    }


def run_ts_formal_policy_batch(pairs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Evaluates all pairs against live `src/core/formalPolicySeam.ts` in one Node subprocess."""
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
        raise RuntimeError(
            f"Node formalPolicySeam.ts evaluation failed (exit {proc.returncode}): {proc.stderr}"
        )
    return json.loads(proc.stdout)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="CI-only Z3 SMT cross-check of src/core/formalPolicySeam.ts"
    )
    parser.add_argument("--random-count", type=int, default=300, help="Number of randomized pairs (default 300)")
    parser.add_argument("--seed", type=int, default=20261216, help="Deterministic PRNG seed")
    parser.add_argument("--json", action="store_true", help="Emit JSON report")
    args = parser.parse_args()

    boundary_pairs = build_boundary_pairs()
    random_pairs = build_randomized_pairs(max(240, args.random_count), args.seed)
    all_pairs = boundary_pairs + random_pairs

    ts_results = run_ts_formal_policy_batch(all_pairs)
    if len(ts_results) != len(all_pairs):
        raise RuntimeError(f"Mismatched batch length: ts={len(ts_results)} vs pairs={len(all_pairs)}")

    agreements = 0
    disagreements: list[dict[str, Any]] = []
    confined_count = 0
    unconfined_count = 0

    solver = z3.Solver()
    for pair, ts_res in zip(all_pairs, ts_results):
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

    total = len(all_pairs)
    report = {
        "ok": len(disagreements) == 0 and total >= 300,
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
    }

    if args.json:
        print(json.dumps(report, indent=2))
    else:
        print(
            f"Z3 Cross-Check ({report['z3Version']}): {'PASS' if report['ok'] else 'FAIL'} — "
            f"{report['denominatorSummary']} "
            f"({report['boundaryPairs']} boundary + {report['randomizedPairs']} randomized, "
            f"confined={confined_count}, unconfined={unconfined_count})"
        )
        for m in disagreements[:10]:
            print(f"  DISAGREEMENT {m['id']}: ts={m['tsConfined']} z3={m['z3Confined']} tsDims={m['tsDims']} z3Dims={m['z3Dims']}", file=sys.stderr)

    return 0 if report["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
