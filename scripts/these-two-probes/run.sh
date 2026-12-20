#!/usr/bin/env bash
# Runs inside scripts/test-desktop.sh: each program in turn, probed over AT-SPI, then stopped.
set -uo pipefail
S="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
probe() { timeout 60 python3 "${S}/probe.py" "$@" 2>&1 | sed 's/^/    /'; }
stop() { kill "$1" 2>/dev/null; sleep 1; kill -9 "$1" 2>/dev/null; wait "$1" 2>/dev/null; }

if [[ "${ONLY_REST:-}" != 1 ]]; then
echo "== Firefox (a11y forced on at start)"
mkdir -p "${HOME}/ff"
cat > "${HOME}/ff/user.js" <<'JS'
user_pref("network.proxy.type", 1);
user_pref("network.proxy.http", "127.0.0.1"); user_pref("network.proxy.http_port", 9);
user_pref("network.proxy.ssl", "127.0.0.1"); user_pref("network.proxy.ssl_port", 9);
user_pref("network.proxy.allow_hijacking_localhost", true);
user_pref("network.dns.disabled", true);
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("datareporting.policy.dataSubmissionEnabled", false);
user_pref("datareporting.healthreport.uploadEnabled", false);
user_pref("toolkit.telemetry.enabled", false);
user_pref("app.update.auto", false);
user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
JS
GNOME_ACCESSIBILITY=1 firefox --no-remote --profile "${HOME}/ff" "file://${S}/diff.html" >"${NEST_LOG}.firefox" 2>&1 &
p=$!; sleep 12; probe 'firefox'; stop "${p}"

echo "== Google Chrome (a11y forced on at start)"
ACCESSIBILITY_ENABLED=1 google-chrome-stable --user-data-dir="${HOME}/chrome" --no-first-run --no-default-browser-check \
  --disable-background-networking --disable-sync --disable-component-update --disable-default-apps \
  --password-store=basic --proxy-server=127.0.0.1:9 --host-resolver-rules="MAP * ~NOTFOUND" \
  --ozone-platform=wayland --force-renderer-accessibility "file://${S}/diff.html" >"${NEST_LOG}.chrome" 2>&1 &
p=$!; sleep 12; probe 'chrom'; stop "${p}"
fi

echo "== meld (GTK diff viewer)"
meld "${S}/a.txt" "${S}/b.txt" >"${NEST_LOG}.meld" 2>&1 &
p=$!; sleep 8; probe 'meld' --set; stop "${p}"

echo "== Konsole"
konsole --separate --hold -e cat "${S}/diff.txt" >"${NEST_LOG}.konsole" 2>&1 &
p=$!; sleep 6; probe 'konsole' --set; stop "${p}"

echo "== Alacritty"
alacritty -e sh -c "cat '${S}/diff.txt'; sleep 120" >"${NEST_LOG}.alacritty" 2>&1 &
p=$!; sleep 6; probe 'alacritty' --set; echo "    (alacritty still running: $(kill -0 "${p}" 2>/dev/null && echo yes || echo no))"; stop "${p}"
