#!/usr/bin/env bash
# The accessibility switch's cost while programs are busy: Firefox scrolling a 4,000-row diff and
# typing into a box every 50 ms, Konsole printing without pause. Memory and processor time of each,
# and of the nested KWin and the accessibility registry, for 20 s with the switch off, then on.
# Runs only inside scripts/test-desktop.sh (its own KWin, session bus and accessibility bus).
set -uo pipefail
S="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[[ -n "${NEST_LOG:-}" ]] || { echo "run me inside scripts/test-desktop.sh"; exit 1; }
exec 7< <(python3 "${S}/a11ybus.py" 2>"${S}/a11ybus.log")
read -r -t 10 ready <&7 || { echo "no stand-in"; exit 1; }
echo "stand-in: ${ready}"
plain() { env -u AT_SPI_BUS_ADDRESS -u QT_LINUX_ACCESSIBILITY_ALWAYS_ON -u NO_AT_BRIDGE -u GNOME_ACCESSIBILITY -u ACCESSIBILITY_ENABLED "$@"; }
mkdir -p "${HOME}/ff"; cp "${S}/user.js" "${HOME}/ff/user.js"
plain firefox --no-remote --profile "${HOME}/ff" "file://${S}/bigdiff_busy.html" >/dev/null 2>&1 & ff=$!
plain konsole --separate -e bash -c 'while :; do seq 1 2000; sleep 0.05; done' >/dev/null 2>&1 & ko=$!
sleep 25
tree() { local p=$1; echo "${p}"; for c in $(pgrep -P "${p}"); do tree "${c}"; done; }
# KWin is the parent of everything started in the test desktop, so it and the registry are measured
# as single processes ("=pid"), the programs with their children.
pids() { local a; for a in "$@"; do if [[ "${a}" == =* ]]; then echo "${a#=}"; else tree "${a}"; fi; done; }
measure() { # "rss_MB ticks" for each pid tree given
  local rss=0 ticks=0 r t
  for root in "$@"; do
    for p in $(pids "${root}"); do
      [[ -r /proc/${p}/status ]] || continue
      r=$(awk '/^VmRSS/{print $2}' "/proc/${p}/status" 2>/dev/null); rss=$((rss + ${r:-0}))
      t=$(awk '{print $14 + $15}' "/proc/${p}/stat" 2>/dev/null); ticks=$((ticks + ${t:-0}))
    done
  done
  echo "$((rss / 1024)) ${ticks}"
}
report() { # name label pid...: RSS at the end and processor seconds over 20 s
  local name=$1 label=$2; shift 2
  read -r _ t0 <<<"$(measure "$@")"; sleep 20; read -r rss1 t1 <<<"$(measure "$@")"
  printf '    %-10s %-4s RSS %5s MB, processor %s s per 20 s\n' "${name}" "${label}" "${rss1}" \
    "$(awk -v a="${t0}" -v b="${t1}" 'BEGIN{printf "%.2f", (b-a)/100}')"
}
# The registry is the one carrying this test desktop's own NEST_LOG: never the real session's, nor
# another test desktop's.
ours() { pgrep -u "$(id -u)" -x "$1" | while read -r p; do
  if tr '\0' '\n' <"/proc/${p}/environ" 2>/dev/null | grep -qx "NEST_LOG=${NEST_LOG}"; then echo "${p}"; fi
done; }
# test-desktop.sh starts KWin beside the command it runs, so the nested KWin is our parent shell's child.
kw=$(pgrep -P "${PPID}" -x kwin_wayland | head -1)
[[ -n "${kw}" ]] || { echo "no nested KWin found"; exit 1; }
registry() { ours at-spi2-registr; }
round() {
  local label=$1 reg
  reg=$(registry | head -1)
  report firefox "${label}" "${ff}" & a=$!
  report konsole "${label}" "${ko}" & b=$!
  report kwin "${label}" "=${kw}" & c=$!
  if [[ -n "${reg}" ]]; then report registry "${label}" "=${reg}" & d=$!; else d=""; echo "    registry   ${label} not running"; fi
  wait "${a}" "${b}" "${c}" ${d:+"${d}"}
}
echo "== busy, switch off"
round off
python3 "${S}/switch2.py" IsEnabled | sed 's/^/    /'
sleep 5
echo "== busy, switch on (from 5 s after it)"
round on
echo "== busy, switch on, with a selection and focus listener (as her helper would run one)"
python3 "${S}/listen.py" 30 & li=$!
sleep 5
round listen &
rl=$!
report listener listen "=${li}"
wait "${rl}" "${li}"
for p in "${ff}" "${ko}"; do kill "${p}" 2>/dev/null; done; sleep 2
for p in "${ff}" "${ko}"; do kill -9 "${p}" 2>/dev/null; done; true
