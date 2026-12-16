#!/usr/bin/env bash
# one.sh <firefox|chrome> <early|late>: one browser; the switches on before it starts (early) or after (late).
set -uo pipefail
S="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
which="$1" when="$2"
exec 7< <(python3 "${S}/a11ybus.py" 2>"${S}/a11ybus.log")
read -r -t 10 ready <&7 || { echo "no stand-in"; exit 1; }
probe() { timeout 60 python3 "${S}/probe.py" "$@" 2>&1 | grep -v "document text selections: none" | sed 's/^/    /'; }
plain() { env -u AT_SPI_BUS_ADDRESS -u QT_LINUX_ACCESSIBILITY_ALWAYS_ON -u NO_AT_BRIDGE -u GNOME_ACCESSIBILITY -u ACCESSIBILITY_ENABLED "$@"; }
switches() { python3 "${S}/switch2.py" IsEnabled >/dev/null; python3 "${S}/switch2.py" ScreenReaderEnabled >/dev/null; echo "    switches on"; }
[[ "${when}" == early ]] && switches
if [[ "${which}" == firefox ]]; then
  mkdir -p "${HOME}/ff"; cp "${S}/user.js" "${HOME}/ff/user.js"
  plain firefox --no-remote --profile "${HOME}/ff" "file://${S}/${PAGE:-diff.html}" >"${S}/ff.log" 2>&1 &
  pat=firefox
else
  plain google-chrome-stable --user-data-dir="${HOME}/chrome" --no-first-run --no-default-browser-check \
    --disable-background-networking --disable-sync --disable-component-update --disable-default-apps \
    --password-store=basic --proxy-server=127.0.0.1:9 --host-resolver-rules="MAP * ~NOTFOUND" \
    --ozone-platform=wayland "file://${S}/${PAGE:-diff.html}" >"${S}/gc.log" 2>&1 &
  pat=chrom
fi
p=$!
sleep 14
echo "    running: $(kill -0 "${p}" 2>/dev/null && echo yes || echo no)"
if [[ "${when}" == late ]]; then switches; sleep 15; fi
echo "    -- first probe"; probe "${pat}"
sleep 8
echo "    -- second probe, 8 s later"; probe "${pat}"
kill "${p}" 2>/dev/null; sleep 2; kill -9 "${p}" 2>/dev/null; true
