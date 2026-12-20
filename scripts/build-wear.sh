#!/usr/bin/env bash
# Builds the Wear OS Watch Station app (wear-app/) into wear-app/build/astra-navi-wear.apk.
# Uses the same Android SDK build-tools and JDK provisioned by scripts/setup-android.sh.
#
# Modes:
#   scripts/build-wear.sh                       # Dev/local build using user data keystore
#   scripts/build-wear.sh --release             # Release build using permanent external keystore
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
xdg_data="${XDG_DATA_HOME:-${HOME}/.local/share}"
default_tools="${xdg_data}/astra-navi-android"
[[ ! -d "${default_tools}" && -d "${xdg_data}/ai-chan-android" ]] && default_tools="${xdg_data}/ai-chan-android"
tools="${ASTRA_NAVI_ANDROID_TOOLS:-${AI_CHAN_ANDROID_TOOLS:-${default_tools}}}"

default_data="${xdg_data}/astra-navi"
[[ ! -d "${default_data}" && -d "${xdg_data}/ai-chan" ]] && default_data="${xdg_data}/ai-chan"
data="${ASTRA_NAVI_DATA_DIR:-${AI_CHAN_DATA_DIR:-${default_data}}}"
bt="${tools}/sdk/build-tools/35.0.0"
platform="${tools}/sdk/platforms/android-35/android.jar"

release_mode=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --release)
      release_mode=true
      shift
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

ensure_path_outside_repo() {
  local target_abs repo_abs
  repo_abs="$(cd "${here}" && pwd -P)"
  if command -v python3 >/dev/null 2>&1; then
    target_abs="$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$1")"
  else
    target_abs="$(readlink -m -- "$1")"
  fi
  if [[ "${target_abs}" == "${repo_abs}" || "${target_abs}" == "${repo_abs}/"* ]]; then
    echo "Refusing keystore inside git repository: ${target_abs}" >&2
    exit 1
  fi
}

export JAVA_HOME="${tools}/jdk"
export PATH="${JAVA_HOME}/bin:${PATH}"

if [[ ! -x "${JAVA_HOME}/bin/javac" || ! -f "${platform}" || ! -x "${bt}/d8" ]]; then
  echo "The Android build tools are not here yet. Run scripts/setup-android.sh first." >&2
  exit 1
fi

key=""
pass_file=""
alias_name="aichan"

if [[ "${release_mode}" == "true" ]]; then
  key="${ASTRA_NAVI_ANDROID_RELEASE_KEYSTORE:-}"
  pass_file="${ASTRA_NAVI_ANDROID_RELEASE_PASS_FILE:-}"
  alias_name="${ASTRA_NAVI_ANDROID_RELEASE_ALIAS:-astranavi-release}"
  if [[ -z "${key}" || ! -f "${key}" ]]; then
    echo "Release build requires ASTRA_NAVI_ANDROID_RELEASE_KEYSTORE outside this repo." >&2
    exit 1
  fi
  ensure_path_outside_repo "${key}"
  if [[ -z "${pass_file}" && -z "${ASTRA_NAVI_ANDROID_RELEASE_PASS:-}" ]]; then
    echo "Release build requires ASTRA_NAVI_ANDROID_RELEASE_PASS_FILE or ASTRA_NAVI_ANDROID_RELEASE_PASS." >&2
    exit 1
  fi
else
  key="${data}/android-signing.p12"
  pass_file="${data}/android-signing.pass"
  if [[ ! -f "${key}" || ! -f "${pass_file}" ]]; then
    alias_name="astranavi"
    mkdir -p -m 700 "${data}"
    (
      umask 077
      head -c 24 /dev/urandom | base64 | tr -d '\n/+=' >"${pass_file}"
      keytool -genkeypair -keystore "${key}" -storetype PKCS12 -storepass:file "${pass_file}" \
        -alias "${alias_name}" -keyalg EC -groupname secp256r1 -validity 10950 \
        -dname "CN=Astra Navi Wear OS companion (built on this computer)" >/dev/null 2>&1
    )
  elif ! keytool -list -keystore "${key}" -storetype PKCS12 -storepass:file "${pass_file}" -alias "${alias_name}" >/dev/null 2>&1; then
    alias_name="astranavi"
  fi
fi

src="${here}/wear-app"
out="${src}/build"
rm -rf "${out}"
mkdir -p "${out}/gen" "${out}/classes" "${out}/dex"

name="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "${here}/package.json" | head -1)"
code="$(($(date +%s) / 60))"

"${bt}/aapt2" compile --dir "${src}/res" -o "${out}/res.zip"
"${bt}/aapt2" link -o "${out}/unsigned.apk" -I "${platform}" \
  --manifest "${src}/AndroidManifest.xml" --java "${out}/gen" \
  --min-sdk-version 29 --target-sdk-version 34 \
  --version-code "${code}" --version-name "${name:-0.1.0}" \
  "${out}/res.zip"

mapfile -t sources < <(find "${here}/station-client-core/src/main/java" "${src}/java" "${out}/gen" -name '*.java')
javac --release 17 -Xlint:all -Werror -classpath "${platform}" -d "${out}/classes" "${sources[@]}"

mapfile -t classes < <(find "${out}/classes" -name '*.class')
"${bt}/d8" --release --min-api 29 --lib "${platform}" --output "${out}/dex" "${classes[@]}"
(cd "${out}/dex" && "${bt}/aapt" add "${out}/unsigned.apk" classes.dex >/dev/null)

# Android 15/16 16 KB ELF page alignment (-P 16; incompatible with legacy 4 KB -p).
"${bt}/zipalign" -f -P 16 4 "${out}/unsigned.apk" "${out}/aligned.apk"
"${bt}/zipalign" -c -P 16 -v 4 "${out}/aligned.apk" >/dev/null

if [[ -n "${pass_file}" ]]; then
  "${bt}/apksigner" sign --ks "${key}" --ks-type PKCS12 --ks-key-alias "${alias_name}" \
    --ks-pass "file:${pass_file}" --out "${out}/astra-navi-wear.apk" "${out}/aligned.apk"
else
  "${bt}/apksigner" sign --ks "${key}" --ks-type PKCS12 --ks-key-alias "${alias_name}" \
    --ks-pass "env:ASTRA_NAVI_ANDROID_RELEASE_PASS" --out "${out}/astra-navi-wear.apk" "${out}/aligned.apk"
fi
"${bt}/zipalign" -c -P 16 4 "${out}/astra-navi-wear.apk"
"${bt}/apksigner" verify --print-certs "${out}/astra-navi-wear.apk" | grep -E "Signer #1 certificate DN:|Signer #1 certificate SHA-256 digest:" || "${bt}/apksigner" verify "${out}/astra-navi-wear.apk"

rm -rf "${out}/gen" "${out}/classes" "${out}/dex" "${out}/res.zip" "${out}/unsigned.apk" \
  "${out}/aligned.apk" "${out}/astra-navi-wear.apk.idsig"
printf '%s\n' "${name:-0.1.0}" >"${out}/version"
echo "Built ${out}/astra-navi-wear.apk ($(du -h "${out}/astra-navi-wear.apk" | cut -f1), version ${name:-0.1.0}, build ${code}, mode $([[ "${release_mode}" == "true" ]] && echo release || echo dev))"
