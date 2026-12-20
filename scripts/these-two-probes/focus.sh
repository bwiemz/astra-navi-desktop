#!/usr/bin/env bash
# How the focused program is found: KWrite, then Konsole, each raised in turn by KWin inside the
# test desktop, while focus_probe.py prints AT-SPI's active frames and focus events.
# Runs only inside scripts/test-desktop.sh.
set -uo pipefail
S="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[[ -n "${NEST_LOG:-}" ]] || { echo "run me inside scripts/test-desktop.sh"; exit 1; }
exec 7< <(python3 "${S}/a11ybus.py" 2>"${S}/a11ybus.log")
read -r -t 10 _ <&7 || { echo "no stand-in"; exit 1; }
python3 "${S}/switch2.py" IsEnabled >/dev/null
plain() { env -u AT_SPI_BUS_ADDRESS -u QT_LINUX_ACCESSIBILITY_ALWAYS_ON -u NO_AT_BRIDGE -u GNOME_ACCESSIBILITY -u ACCESSIBILITY_ENABLED "$@"; }
plain kwrite "${S}/a.txt" >/dev/null 2>&1 & kw=$!
sleep 4
plain konsole --separate >/dev/null 2>&1 & ko=$!
mkdir -p "${HOME}/ff"; cp "${S}/user.js" "${HOME}/ff/user.js"
plain firefox --no-remote --profile "${HOME}/ff" "file://${S}/diff.html" >/dev/null 2>&1 & ff=$!
plain meld "${S}/a.txt" "${S}/b.txt" >/dev/null 2>&1 & me=$!
sleep 12
raise() { # raise <resourceClass>: makes that window the active one, through KWin scripting
  local js="${HOME}/raise-$1.js"
  printf 'for (const w of workspace.windowList()) { if (String(w.resourceClass).indexOf("%s") >= 0) { workspace.activeWindow = w; } }\n' "$1" >"${js}"
  local id
  id=$(busctl --user call org.kde.KWin /Scripting org.kde.kwin.Scripting loadScript ss "${js}" "raise$1$RANDOM" | awk '{print $2}')
  busctl --user call org.kde.KWin "/Scripting/Script${id}" org.kde.kwin.Script run >/dev/null 2>&1 \
    || busctl --user call org.kde.KWin "/${id}" org.kde.kwin.Script run >/dev/null 2>&1
  echo "$(awk '{print $1}' /proc/uptime) raised $1 (script ${id})"
}
python3 "${S}/focus_probe.py" 24 & pr=$!
sleep 3; raise kwrite
sleep 4; raise firefox
sleep 4; raise eld
sleep 4; raise konsole
sleep 4; raise firefox
wait "${pr}"
for p in "${kw}" "${ko}" "${ff}" "${me}"; do kill "${p}" 2>/dev/null; done; sleep 1
for p in "${kw}" "${ko}" "${ff}" "${me}"; do kill -9 "${p}" 2>/dev/null; done; true
