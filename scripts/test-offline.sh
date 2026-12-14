#!/usr/bin/env bash
# Runs the test suites where there is no network to reach: inside a network namespace
# with no route beyond this machine. The guard in tests/helpers/networkGuard.ts refuses what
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
# How the network is taken away. By default bubblewrap makes the network namespace inside a
# user namespace of its own, which needs no privileges. The tests that build a bubblewrap
# sandbox of their own, or start sshd, then run inside that user namespace, and some kernels
# refuse a sandbox nested there (GitHub's Ubuntu runners: "No permissions to create a new
# namespace"). With ASTRA_NAVI_OFFLINE_NETNS=sudo (CI sets it) root makes the network
# namespace with `unshare --net`, loopback is brought up, and the suites run as this user
# again with no user namespace around them, as in an ordinary run. That needs sudo without a
# password; nothing else changes.
#
# In sudo mode root also gives the namespace a stand-in network card: astra-nic0, a Linux
# "dummy" device with one documentation address of its own (192.0.2.1/32) and no route
# anywhere, so nothing gets out through it. With loopback alone, a test that checks a sandbox
# hides the network card passes even when the sandbox hides nothing, since there is no card to
# hide (tests/pluginSandboxNetwork.test.ts, "loopback only"). bubblewrap mode cannot add one:
# there the namespace holds loopback only.
case "${ASTRA_NAVI_OFFLINE_NETNS:-bwrap}" in
  bwrap)
    offline=(bwrap --dev-bind / / --unshare-net --die-with-parent --chdir "${root}")
    expected_devices="lo"
    ;;
  sudo)
    if ! sudo -n true 2> /dev/null; then
      echo "test:offline: ASTRA_NAVI_OFFLINE_NETNS=sudo needs sudo without a password." >&2
      exit 2
    fi
    # sudo replaces the environment (and some runners refuse -E), so this user's whole
    # environment goes in through a private file and is put back exactly, after loopback is up
    # and the process is this user again (uid, gid and groups).
    env_file="$(mktemp)"
    trap 'rm -f "${env_file}"' EXIT
    env -0 > "${env_file}"
    card='ip link add astra-nic0 type dummy && ip addr add 192.0.2.1/32 dev astra-nic0 && ip link set astra-nic0 up'
    as_user="ip link set lo up && ${card}"' && mapfile -d "" -t vars < "$3" && exec setpriv --reuid="$1" --regid="$2" --init-groups -- env -i "${vars[@]}" "${@:4}"'
    offline=(sudo -n unshare --net -- bash -c "${as_user}" bash "$(id -u)" "$(id -g)" "${env_file}")
    expected_devices="astra-nic0,lo"
    ;;
  *)
    echo "test:offline: ASTRA_NAVI_OFFLINE_NETNS must be bwrap or sudo." >&2
    exit 2
    ;;
esac

# Proof before any test runs: the devices in there are the expected ones, and a connection to an
# address beyond this machine (198.51.100.1, a documentation address) finds no route. If the
# sandbox did not take the network away, running on would give a false "passed offline".
probe='const net = require("node:net");
const devices = Object.keys(require("node:os").networkInterfaces()).sort().join(",");
const say = (what) => { process.stdout.write(`${devices} ${what}`); process.exit(0); };
const socket = net.connect({ host: "198.51.100.1", port: 9 });
socket.setTimeout(5000, () => say("timeout"));
socket.on("error", (error) => say(error.code));
socket.on("connect", () => say("connected"));'
# A namespace that could not be set up (say, no dummy device on this kernel) says so here too,
# after the error the failing command printed.
found="$("${offline[@]}" node -e "${probe}")" || found="nothing: the namespace could not be set up"
if [[ "${found}" != "${expected_devices} ENETUNREACH" ]]; then
  echo "test:offline: expected the devices '${expected_devices}' and no route beyond this machine (ENETUNREACH), found: '${found}'." >&2
  exit 2
fi
echo "== devices in the namespace: ${expected_devices}; beyond this machine: no route =="

status=0
if [[ "${suite}" == "unit" || "${suite}" == "all" ]]; then
  echo "== unit suite, no route beyond this machine =="
  "${offline[@]}" npx vitest run "$@" || status=1
fi
if [[ "${suite}" == "e2e" || "${suite}" == "all" ]]; then
  echo "== e2e suite, no route beyond this machine =="
  "${offline[@]}" npx vitest run --config vitest.e2e.config.ts "$@" || status=1
fi
exit "${status}"
