#!/usr/bin/env bash
set -uo pipefail
S="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec 7< <(python3 "${S}/a11ybus.py" 2>"${S}/a11ybus.log")
read -r -t 10 ready <&7 || { echo "no stand-in"; exit 1; }
apps() { timeout 30 python3 -c "
import gi; gi.require_version('Atspi','2.0'); from gi.repository import Atspi
d = Atspi.get_desktop(0); print('    apps on the a11y bus:', [d.get_child_at_index(i).get_name() for i in range(d.get_child_count())])"; }
probe() { timeout 60 python3 "${S}/probe.py" "$@" 2>&1 | grep -v "document text selections: none" | sed 's/^/    /'; }
stop() { kill "$1" 2>/dev/null; sleep 1; kill -9 "$1" 2>/dev/null; wait "$1" 2>/dev/null; true; }
plain() { env -u AT_SPI_BUS_ADDRESS -u QT_LINUX_ACCESSIBILITY_ALWAYS_ON -u NO_AT_BRIDGE -u GNOME_ACCESSIBILITY -u ACCESSIBILITY_ENABLED "$@"; }
browsers() {
  rm -rf "${HOME}/ff" "${HOME}/chrome"; mkdir -p "${HOME}/ff"; cp "${S}/user.js" "${HOME}/ff/user.js"
  plain firefox --no-remote --profile "${HOME}/ff" "file://${S}/diff.html" >/dev/null 2>&1 &
  ff=$!
  plain google-chrome-stable --user-data-dir="${HOME}/chrome" --no-first-run --no-default-browser-check \
    --disable-background-networking --disable-sync --disable-component-update --disable-default-apps \
    --password-store=basic --proxy-server=127.0.0.1:9 --host-resolver-rules="MAP * ~NOTFOUND" \
    --ozone-platform=wayland "file://${S}/diff.html" >/dev/null 2>&1 &
  gc=$!
  sleep 14
  echo "    running: firefox $(kill -0 "${ff}" 2>/dev/null && echo yes || echo no), chrome $(kill -0 "${gc}" 2>/dev/null && echo yes || echo no)"
}

echo "== (b) started with both switches off; IsEnabled on, then ScreenReaderEnabled on"
browsers
python3 "${S}/switch2.py" IsEnabled | sed 's/^/    /'; sleep 10; apps
python3 "${S}/switch2.py" ScreenReaderEnabled | sed 's/^/    /'; sleep 10; apps
probe firefox; probe chrom
stop "${ff}"; stop "${gc}"

echo "== (c) both switches already on when they start"
browsers
apps; probe firefox; probe chrom
stop "${ff}"; stop "${gc}"
