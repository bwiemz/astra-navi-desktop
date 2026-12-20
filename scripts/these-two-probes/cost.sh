#!/usr/bin/env bash
# The cost of the accessibility switch: memory and processor time of Firefox (a big diff page),
# Konsole and Dolphin, for 20 s with the switch off, then for 20 s after it is switched on.
set -uo pipefail
S="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec 7< <(python3 "${S}/a11ybus.py" 2>"${S}/a11ybus.log")
read -r -t 10 ready <&7 || { echo "no stand-in"; exit 1; }
plain() { env -u AT_SPI_BUS_ADDRESS -u QT_LINUX_ACCESSIBILITY_ALWAYS_ON -u NO_AT_BRIDGE -u GNOME_ACCESSIBILITY -u ACCESSIBILITY_ENABLED "$@"; }
mkdir -p "${HOME}/ff"; cp "${S}/user.js" "${HOME}/ff/user.js"
plain firefox --no-remote --profile "${HOME}/ff" "file://${S}/bigdiff.html" >/dev/null 2>&1 & ff=$!
plain konsole --separate --hold -e bash -c "seq 1 20000" >/dev/null 2>&1 & ko=$!
plain dolphin "${S}" >/dev/null 2>&1 & dl=$!
sleep 20
tree() { local p=$1; echo "${p}"; for c in $(pgrep -P "${p}"); do tree "${c}"; done; }
measure() { # prints "rss_MB cpu_s" for a process tree
  local rss=0 ticks=0
  for p in $(tree "$1"); do
    [[ -r /proc/${p}/status ]] || continue
    r=$(awk '/^VmRSS/{print $2}' "/proc/${p}/status" 2>/dev/null); rss=$((rss + ${r:-0}))
    t=$(awk '{print $14 + $15}' "/proc/${p}/stat" 2>/dev/null); ticks=$((ticks + ${t:-0}))
  done
  echo "$((rss / 1024)) ${ticks}"
}
report() { # name pid label: RSS now and processor seconds over the last 20 s
  read -r rss0 t0 <<<"$(measure "$2")"; sleep 20; read -r rss1 t1 <<<"$(measure "$2")"
  printf '    %-8s %-10s RSS %5s MB, processor %s s per 20 s\n' "$1" "$3" "${rss1}" "$(awk -v a="${t0}" -v b="${t1}" 'BEGIN{printf "%.2f", (b-a)/100}')"
}
echo "== switch off"
report firefox "${ff}" off & a=$!; report konsole "${ko}" off & b=$!; report dolphin "${dl}" off & c=$!; wait "${a}" "${b}" "${c}"
python3 "${S}/switch2.py" IsEnabled | sed 's/^/    /'
sleep 5
echo "== switch on (from 5 s after it)"
report firefox "${ff}" on & a=$!; report konsole "${ko}" on & b=$!; report dolphin "${dl}" on & c=$!; wait "${a}" "${b}" "${c}"
echo "== switch on, while a reader walks Firefox's page once (as a capture would)"
( timeout 120 python3 "${S}/probe.py" firefox >/dev/null 2>&1; echo "    walk done" ) & w=$!
report firefox "${ff}" walked & a=$!; wait "${w}" "${a}"
for p in "${ff}" "${ko}" "${dl}"; do kill "${p}" 2>/dev/null; done; sleep 2
for p in "${ff}" "${ko}" "${dl}"; do kill -9 "${p}" 2>/dev/null; done; true
