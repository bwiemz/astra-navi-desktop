#!/usr/bin/env bash
# Runs the test suites where there is no network to reach: inside a network namespace
# whose only device is loopback. The guard in tests/helpers/networkGuard.ts refuses what
# Node code tries; this is the backstop for what the guard cannot see (ssh, curl, a tool
# in a sandbox, a Node child given an environment of its own). Linux only.
#
#   npm run test:offline                        both suites
#   npm run test:offline -- unit                the unit suite only
#   npm run test:offline -- e2e                 the e2e suite only
#   npm run test:offline -- unit tests/a.test.ts --maxWorkers=3
#
# Anything after the suite name goes to Vitest as it is.
set -euo pipefail

suite="all"
case "${1:-}" in
  unit | e2e | all)
    suite="${1}"
    shift
    ;;
  -h | --help)
    sed -n '2,12p' "${BASH_SOURCE[0]}"
    exit 0
    ;;
esac

if [[ "$(uname -s)" != "Linux" ]]; then
  echo "test:offline needs Linux (it uses bubblewrap to take the network away)." >&2
  exit 2
fi
if ! command -v bwrap > /dev/null 2>&1; then
  echo "test:offline needs bubblewrap (bwrap) and it is not installed." >&2
  exit 2
fi

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${root}"

# The whole machine as it is, minus the network: a new network namespace holds a loopback
# device and nothing else, so there is no route to the LAN, to 169.254.169.254 or anywhere.
offline=(bwrap --dev-bind / / --unshare-net --die-with-parent --chdir "${root}")

# Proof before any test runs: the only device in there is loopback. If the sandbox did not
# take the network away, running on would give a false "passed offline".
devices="$("${offline[@]}" node -e \
  'process.stdout.write(Object.keys(require("node:os").networkInterfaces()).sort().join(","))')"
if [[ "${devices}" != "lo" ]]; then
  echo "test:offline: expected only the loopback device inside the sandbox, found: '${devices}'." >&2
  exit 2
fi

status=0
if [[ "${suite}" == "unit" || "${suite}" == "all" ]]; then
  echo "== unit suite, no network but loopback =="
  "${offline[@]}" npx vitest run "$@" || status=1
fi
if [[ "${suite}" == "e2e" || "${suite}" == "all" ]]; then
  echo "== e2e suite, no network but loopback =="
  "${offline[@]}" npx vitest run --config vitest.e2e.config.ts "$@" || status=1
fi
exit "${status}"
