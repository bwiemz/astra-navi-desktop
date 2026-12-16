#!/usr/bin/env bash
# Task 14: the live check of "these two" Part A, on real programs, in the invisible test desktop.
#
#   scripts/these-two-probes/live_a.sh [results folder]
#
# Starts scripts/test-desktop.sh (a nested, invisible KWin with its own session and
# accessibility buses and a throwaway home), and in it: the stand-in accessibility switch
# (a11ybus.py, off at start, as on his desktop), a stand-in Klipper (klipper_standin.py, since
# Plasma 6 runs Klipper inside plasmashell, which is not started here), and live_a.ts, which
# runs a headless daemon on a throwaway data folder and takes marks with its own marks.capture
# call from Konsole, meld, Firefox, Chrome and KWrite. Nothing is typed or clicked: selections
# are made over AT-SPI and windows raised by the nested KWin. No model is loaded.
#
# Refuses to start while another test desktop runs (only one can), or when the disk's btrfs
# metadata is above 14.5 GiB or cannot be read. The outcomes (outcomes.json), the run's output
# and the stand-ins' logs go to the results folder (a new temporary one by default), never into
# the repository.
set -euo pipefail
S="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "${S}/../.." && pwd)"

if [[ "${1:-}" != --inside ]]; then
  if pgrep -ax kwin_wayland | grep -q -- "wl-aichan-test"; then
    echo "BLOCKED: another test desktop is running (pgrep -ax kwin_wayland); it is not mine to stop." >&2
    exit 3
  fi
  limit=$((145 * 1024 * 1024 * 1024 / 10))
  used="$(btrfs filesystem usage -b / 2>/dev/null | awk -F'Used:' '/^Metadata/ {split($2, a, " "); print a[1]}')" || used=""
  if [[ ! "${used}" =~ ^[0-9]+$ ]]; then
    echo "BLOCKED: could not read the btrfs metadata use of / (btrfs filesystem usage -b /)." >&2
    exit 3
  fi
  if ((used > limit)); then
    echo "BLOCKED: btrfs metadata holds ${used} bytes, above 14.5 GiB." >&2
    exit 3
  fi
  out="${1:-$(mktemp -d -t live-a-XXXXXX)}"
  mkdir -p "${out}"
  echo "results: ${out}"
  exec "${REPO}/scripts/test-desktop.sh" bash "${S}/live_a.sh" --inside "${out}"
fi

# Inside the test desktop.
out="$2"
[[ -n "${NEST_LOG:-}" ]] || {
  echo "run me without --inside: I start the test desktop myself" >&2
  exit 1
}
work="${HOME}/live-a"
mkdir -p "${work}"

exec 7< <(exec python3 "${S}/a11ybus.py" 2>"${out}/a11ybus.log")
switch_pid=$!
read -r -t 10 _ <&7 || {
  echo "no stand-in accessibility switch" >&2
  exit 1
}
exec 6< <(exec python3 "${S}/klipper_standin.py" --log "${out}/klipper.log" 2>"${out}/klipper.err")
klipper_pid=$!
read -r -t 10 _ <&6 || {
  echo "no stand-in Klipper" >&2
  exit 1
}

export LIVE_A_WORK="${work}" LIVE_A_PROBES="${S}" LIVE_A_HANDS="${REPO}/hands"
export LIVE_A_KLIPPER_LOG="${out}/klipper.log" LIVE_A_SWITCH_LOG="${out}/a11ybus.log"
export LIVE_A_OUT="${out}/outcomes.json"
export ASTRA_NAVI_NO_OS_KEYRING=1 AI_CHAN_REHEARSE_DESKTOP=1 AI_CHAN_NO_VIRTUAL_INPUT=1
ASTRA_NAVI_PASSPHRASE="live-a-throwaway-${RANDOM}${RANDOM}${RANDOM}"
export ASTRA_NAVI_PASSPHRASE

# Her daemon finds the accessibility bus as on his desktop: through org.a11y.Bus.
cd "${REPO}"
set +e
env -u AT_SPI_BUS_ADDRESS -u QT_LINUX_ACCESSIBILITY_ALWAYS_ON -u NO_AT_BRIDGE \
  node "${S}/live_a.ts" 2>&1 | tee "${out}/live_a.out"
code=${PIPESTATUS[0]}
set -e
kill "${switch_pid}" "${klipper_pid}" 2>/dev/null || true
exit "${code}"
