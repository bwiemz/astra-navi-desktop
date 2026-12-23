#!/usr/bin/env bash
# Builds the Wear OS Watch Station app (wear-app/) into wear-app/build/astra-navi-wear.apk.
# Uses the same Android SDK build-tools and JDK provisioned by scripts/setup-android.sh.
#
# Modes:
#   scripts/build-wear.sh                       # Dev/local APK using user data keystore
#   scripts/build-wear.sh --aab                 # Also build & verify Play Store .aab bundle
#   scripts/build-wear.sh --release             # Release APK using permanent external keystore
#   scripts/build-wear.sh --release --aab       # Release APK + Play Store signed .aab bundle
set -euo pipefail

here="$(cd "$(dirname "$0")/.." && pwd)"
xdg_data="${XDG_DATA_HOME:-${HOME}/.local/share}"
default_tools="${xdg_data}/astra-navi-android"
[[ ! -d "${default_tools}" && -d "${xdg_data}/ai-chan-android" ]] && default_tools="${xdg_data}/ai-chan-android"
tools="${ASTRA_NAVI_ANDROID_TOOLS:-${AI_CHAN_ANDROID_TOOLS:-${default_tools}}}"

default_data="${xdg_data}/astra-navi"
[[ ! -d "${default_data}" && -d "${xdg_data}/ai-chan" ]] && default_data="${xdg_data}/ai-chan"
data="${ASTRA_NAVI_DATA_DIR:-${AI_CHAN_DATA_DIR:-${default_data}}}"
bt="${tools}/sdk/build-tools/36.0.0"
platform="${tools}/sdk/platforms/android-36/android.jar"
bundletool="${tools}/bundletool/bundletool-all-1.18.3.jar"

release_mode=false
build_aab=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --release)
      release_mode=true
      shift
      ;;
    --aab)
      build_aab=true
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
if [[ "${build_aab}" == "true" && ! -f "${bundletool}" ]]; then
  echo "Google bundletool is not here yet (${bundletool}). Run scripts/setup-android.sh first." >&2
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
        -alias "${alias_name}" -keyalg RSA -keysize 4096 -sigalg SHA256withRSA -validity 10000 \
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
  --min-sdk-version 29 --target-sdk-version 36 \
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

if [[ "${build_aab}" == "true" ]]; then
  "${bt}/aapt2" link --proto-format -o "${out}/base-proto.apk" -I "${platform}" \
    --manifest "${src}/AndroidManifest.xml" \
    --min-sdk-version 29 --target-sdk-version 36 \
    --version-code "${code}" --version-name "${name:-0.1.0}" \
    "${out}/res.zip"
  mkdir -p "${out}/base-stage/manifest" "${out}/base-stage/dex"
  unzip -q "${out}/base-proto.apk" -d "${out}/base-stage"
  mv "${out}/base-stage/AndroidManifest.xml" "${out}/base-stage/manifest/AndroidManifest.xml"
  cp "${out}/dex/"*.dex "${out}/base-stage/dex/"
  python3 -c '
import os, sys, zipfile
stage, dest = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dest, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    for root, dirs, files in os.walk(stage):
        dirs.sort()
        for name in sorted(files):
            full = os.path.join(root, name)
            rel = os.path.relpath(full, stage)
            zf.write(full, rel)
' "${out}/base-stage" "${out}/base.zip"
  java -jar "${bundletool}" build-bundle \
    --modules="${out}/base.zip" \
    --output="${out}/unsigned.aab"

  if [[ "${release_mode}" == "true" && -n "${ASTRA_NAVI_ANDROID_PLAY_KEYSTORE:-}" ]]; then
    aab_key="${ASTRA_NAVI_ANDROID_PLAY_KEYSTORE}"
    aab_pass_file="${ASTRA_NAVI_ANDROID_PLAY_PASS_FILE:-}"
    aab_pass_env="${ASTRA_NAVI_ANDROID_PLAY_PASS:-}"
    aab_alias="${ASTRA_NAVI_ANDROID_PLAY_ALIAS:-astranavi-release}"
    if [[ ! -f "${aab_key}" ]]; then
      echo "ASTRA_NAVI_ANDROID_PLAY_KEYSTORE does not exist: ${aab_key}" >&2
      exit 1
    fi
    ensure_path_outside_repo "${aab_key}"
    if [[ -n "${aab_pass_file}" && ! -f "${aab_pass_file}" ]]; then
      echo "ASTRA_NAVI_ANDROID_PLAY_PASS_FILE does not exist: ${aab_pass_file}" >&2
      exit 1
    fi
    if [[ -z "${aab_pass_file}" && -z "${aab_pass_env}" ]]; then
      echo "ASTRA_NAVI_ANDROID_PLAY_KEYSTORE requires ASTRA_NAVI_ANDROID_PLAY_PASS_FILE or ASTRA_NAVI_ANDROID_PLAY_PASS." >&2
      exit 1
    fi
    aab_pass_env_name="ASTRA_NAVI_ANDROID_PLAY_PASS"
  else
    aab_key="${key}"
    aab_pass_file="${pass_file}"
    aab_alias="${alias_name}"
    aab_pass_env_name="ASTRA_NAVI_ANDROID_RELEASE_PASS"
  fi
  if [[ "${release_mode}" == "true" ]]; then
    if [[ -n "${aab_pass_file}" ]]; then
      key_info="$(keytool -list -v -keystore "${aab_key}" -storetype PKCS12 -storepass:file "${aab_pass_file}" -alias "${aab_alias}" 2>/dev/null || true)"
    else
      key_info="$(keytool -list -v -keystore "${aab_key}" -storetype PKCS12 -storepass:env "${aab_pass_env_name}" -alias "${aab_alias}" 2>/dev/null || true)"
    fi
    if ! printf '%s\n' "${key_info}" | grep -q "RSA key"; then
      echo "Warning: Play bundle keystore ${aab_key} does not use an RSA key; Google Play App Signing requires an RSA >= 2048-bit upload key (create a dedicated RSA key with --init-release-key and pass ASTRA_NAVI_ANDROID_PLAY_KEYSTORE to preserve an existing EC APK key)." >&2
    fi
  fi
  # Sign the App Bundle with Android's apksig V1SchemeSigner (matching Android Gradle Plugin's
  # FinalizeBundleTask: v1 JAR signing only, zero JDK 21 jarsigner PKCS#7 SignedAttributes).
  if [[ -n "${aab_pass_file}" ]]; then
    "${bt}/apksigner" sign --ks "${aab_key}" --ks-type PKCS12 --ks-key-alias "${aab_alias}" \
      --ks-pass "file:${aab_pass_file}" --min-sdk-version 29 \
      --v1-signing-enabled true --v2-signing-enabled false \
      --v3-signing-enabled false --v4-signing-enabled false \
      --out "${out}/astra-navi-wear.aab" "${out}/unsigned.aab"
  else
    "${bt}/apksigner" sign --ks "${aab_key}" --ks-type PKCS12 --ks-key-alias "${aab_alias}" \
      --ks-pass "env:${aab_pass_env_name}" --min-sdk-version 29 \
      --v1-signing-enabled true --v2-signing-enabled false \
      --v3-signing-enabled false --v4-signing-enabled false \
      --out "${out}/astra-navi-wear.aab" "${out}/unsigned.aab"
  fi
  if ! verify_out="$(jarsigner -verify "${out}/astra-navi-wear.aab" 2>&1)" || ! printf '%s\n' "${verify_out}" | grep -Fq "jar verified."; then
    printf '%s\n' "${verify_out:-jarsigner verification failed}" >&2
    exit 1
  fi
  java -jar "${bundletool}" validate --bundle="${out}/astra-navi-wear.aab" >/dev/null
  echo "Built & validated ${out}/astra-navi-wear.aab ($(du -h "${out}/astra-navi-wear.aab" | cut -f1), targetSdk 36, build ${code})"
fi

rm -rf "${out}/gen" "${out}/classes" "${out}/dex" "${out}/res.zip" "${out}/unsigned.apk" \
  "${out}/aligned.apk" "${out}/astra-navi-wear.apk.idsig" "${out}/base-proto.apk" \
  "${out}/base-stage" "${out}/base.zip" "${out}/unsigned.aab"
printf '%s\n' "${name:-0.1.0}" >"${out}/version"
echo "Built ${out}/astra-navi-wear.apk ($(du -h "${out}/astra-navi-wear.apk" | cut -f1), version ${name:-0.1.0}, build ${code}, targetSdk 36, mode $([[ "${release_mode}" == "true" ]] && echo release || echo dev))"
