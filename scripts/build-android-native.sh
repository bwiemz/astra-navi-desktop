#!/usr/bin/env bash
# Builds the optional 16 KB ELF-aligned native arm64-v8a Android Edge APK flavor into
# phone-app/build/astra-navi-edge-arm64.apk, signed with the exact same keystore as
# scripts/build-android.sh so it upgrades in place cleanly.
#
# Modes:
#   scripts/build-android-native.sh --check-layout       # CI-safe layout, flag & host 16 KB ELF smoke check (no NDK required)
#   scripts/build-android-native.sh                      # Dev/local native arm64-v8a build (requires ANDROID_NDK_HOME r28+)
#   scripts/build-android-native.sh --release            # Release build using permanent external keystore
#   scripts/build-android-native.sh --llama-cpp-dir <d> --litert-dir <d>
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

src="${here}/phone-app"
native_src="${src}/native"
out="${src}/build-native"
apk_dir="${src}/build"

check_layout=false
release_mode=false
llama_cpp_dir=""
litert_dir=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check-layout)
      check_layout=true
      shift
      ;;
    --release)
      release_mode=true
      shift
      ;;
    --llama-cpp-dir)
      llama_cpp_dir="${2:-}"
      [[ -z "${llama_cpp_dir}" ]] && { echo "Missing value for --llama-cpp-dir" >&2; exit 2; }
      shift 2
      ;;
    --litert-dir)
      litert_dir="${2:-}"
      [[ -z "${litert_dir}" ]] && { echo "Missing value for --litert-dir" >&2; exit 2; }
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

verify_elf_16kb_alignment() {
  local so_file="$1"
  if ! command -v readelf >/dev/null 2>&1; then
    echo "readelf is required to verify 16 KB ELF PT_LOAD alignment." >&2
    return 1
  fi
  local load_lines
  load_lines="$(readelf -lW "${so_file}" | awk '$1 == "LOAD" { print $NF }')"
  if [[ -z "${load_lines}" ]]; then
    echo "No PT_LOAD segments found in ${so_file}" >&2
    return 1
  fi
  local align_hex align_dec
  while IFS= read -r align_hex; do
    [[ -z "${align_hex}" ]] && continue
    align_dec=$((align_hex))
    if (( align_dec < 16384 )); then
      echo "ELF PT_LOAD alignment violation in ${so_file}: ${align_hex} (${align_dec}) < 0x4000 (16384)" >&2
      return 1
    fi
  done <<< "${load_lines}"
  echo "Verified 16 KB ELF PT_LOAD alignment (>= 0x4000) for ${so_file}"
}

if [[ "${check_layout}" == "true" ]]; then
  for req in "${native_src}/astra_edge_jni.cpp" "${native_src}/CMakeLists.txt" "${src}/AndroidManifest.xml"; do
    if [[ ! -f "${req}" ]]; then
      echo "Missing required native edge file: ${req}" >&2
      exit 1
    fi
  done
  grep -q -- "-Wl,-z,max-page-size=16384" "${native_src}/CMakeLists.txt"
  grep -q -- 'android:extractNativeLibs="false"' "${src}/AndroidManifest.xml"
  grep -q -- 'Java_app_astranavi_station_EdgeRuntimeBridge_nativeSupports16KbPages' "${native_src}/astra_edge_jni.cpp"
  grep -q -- 'Java_app_astranavi_station_EdgeRuntimeBridge_nativeLoadModel' "${native_src}/astra_edge_jni.cpp"
  grep -q -- 'Java_app_astranavi_station_EdgeRuntimeBridge_nativeGenerate' "${native_src}/astra_edge_jni.cpp"
  grep -q -- 'Java_app_astranavi_station_EdgeRuntimeBridge_nativeTranscribePcm16' "${native_src}/astra_edge_jni.cpp"
  grep -q -- 'Java_app_astranavi_station_EdgeRuntimeBridge_nativeUnload' "${native_src}/astra_edge_jni.cpp"

  # Host smoke compile + readelf PT_LOAD >= 0x4000 verification when C++ compiler & JDK jni.h are available.
  # Linux hosts only: the check builds and reads an ELF .so with -z page-size flags and the JDK's
  # include/linux headers. On Windows (Git Bash + MinGW g++) the compiler emits a PE DLL and the JDK
  # keeps jni_md.h in include/win32; macOS emits Mach-O. The layout checks above still run there.
  host_os="$(uname -s)"
  cxx_bin=""
  command -v g++ >/dev/null 2>&1 && cxx_bin="g++"
  [[ -z "${cxx_bin}" ]] && command -v clang++ >/dev/null 2>&1 && cxx_bin="clang++"
  jni_inc=""
  if [[ -f "${tools}/jdk/include/jni.h" ]]; then
    jni_inc="${tools}/jdk/include"
  elif [[ -n "${JAVA_HOME:-}" && -f "${JAVA_HOME}/include/jni.h" ]]; then
    jni_inc="${JAVA_HOME}/include"
  fi
  if [[ "${host_os}" != "Linux" ]]; then
    echo "Skipping host ELF smoke compile on ${host_os} (needs a Linux host)."
  elif [[ -n "${cxx_bin}" && -n "${jni_inc}" ]]; then
    smoke_dir="$(mktemp -d)"
    trap 'rm -rf "${smoke_dir}"' EXIT
    "${cxx_bin}" -std=c++17 -O2 -Wall -Wextra -Werror -fPIC -shared \
      -DASTRA_PAGE_SIZE_16K=1 \
      -I"${jni_inc}" -I"${jni_inc}/linux" \
      -Wl,-z,max-page-size=16384 -Wl,-z,common-page-size=16384 \
      -o "${smoke_dir}/libastra_edge_jni.so" \
      "${native_src}/astra_edge_jni.cpp"
    verify_elf_16kb_alignment "${smoke_dir}/libastra_edge_jni.so"
  fi
  echo "Native Android 16 KB ELF layout check OK (linker=-Wl,-z,max-page-size=16384, zipalign=-P 16, extractNativeLibs=false)"
  exit 0
fi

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

ndk="${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-}}"
if [[ -z "${ndk}" || ! -f "${ndk}/source.properties" ]]; then
  echo "ANDROID_NDK_HOME must point to Android NDK r28+ (source.properties not found)." >&2
  exit 1
fi
ndk_rev="$(sed -n 's/^Pkg\.Revision = \([0-9][0-9]*\)\..*$/\1/p' "${ndk}/source.properties" | head -1)"
if [[ -z "${ndk_rev}" || "${ndk_rev}" -lt 28 ]]; then
  echo "Android NDK r28+ is required for 16 KB ELF page alignment (found: ${ndk_rev:-unknown})." >&2
  exit 1
fi

ndk_clang="${ndk}/toolchains/llvm/prebuilt/linux-x86_64/bin/aarch64-linux-android29-clang++"
if [[ ! -x "${ndk_clang}" ]]; then
  echo "Expected NDK arm64-v8a compiler at ${ndk_clang}" >&2
  exit 1
fi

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
    echo "Dev signing keystore missing at ${key}; run scripts/build-android.sh first so both APKs share the same signing key." >&2
    exit 1
  fi
  if ! keytool -list -keystore "${key}" -storetype PKCS12 -storepass:file "${pass_file}" -alias "${alias_name}" >/dev/null 2>&1; then
    alias_name="astranavi"
  fi
fi

rm -rf "${out}"
mkdir -p "${out}/gen" "${out}/classes" "${out}/dex" "${out}/lib/arm64-v8a" "${apk_dir}"

if [[ ( -n "${llama_cpp_dir}" || -n "${litert_dir}" ) && "$(command -v cmake || true)" != "" ]]; then
  cmake -S "${native_src}" -B "${out}/cmake" \
    -DCMAKE_TOOLCHAIN_FILE="${ndk}/build/cmake/android.toolchain.cmake" \
    -DANDROID_ABI=arm64-v8a \
    -DANDROID_PLATFORM=android-29 \
    -DCMAKE_BUILD_TYPE=Release \
    -DASTRA_LLAMA_CPP_DIR="${llama_cpp_dir}" \
    -DASTRA_LITERT_DIR="${litert_dir}"
  cmake --build "${out}/cmake" --target astra_edge_jni -- -j"$(nproc 2>/dev/null || echo 2)"
  cp "${out}/cmake/libastra_edge_jni.so" "${out}/lib/arm64-v8a/libastra_edge_jni.so"
else
  cxx_flags=(
    -std=c++17 -O2 -Wall -Wextra -Werror -fPIC -shared
    -DASTRA_PAGE_SIZE_16K=1
    -Wl,-z,max-page-size=16384
    -Wl,-z,common-page-size=16384
    -llog
  )
  "${ndk_clang}" "${cxx_flags[@]}" \
    -o "${out}/lib/arm64-v8a/libastra_edge_jni.so" \
    "${native_src}/astra_edge_jni.cpp"
fi
verify_elf_16kb_alignment "${out}/lib/arm64-v8a/libastra_edge_jni.so"

name="$(sed -n 's/^  "version": "\(.*\)",$/\1/p' "${here}/package.json" | head -1)"
code="$(($(date +%s) / 60))"

"${bt}/aapt2" compile --dir "${src}/res" -o "${out}/res.zip"
"${bt}/aapt2" link -o "${out}/unsigned.apk" -I "${platform}" \
  --manifest "${src}/AndroidManifest.xml" --java "${out}/gen" \
  --min-sdk-version 29 --target-sdk-version 34 \
  --version-code "${code}" --version-name "${name:-0.1.0}-edge" \
  "${out}/res.zip"

mapfile -t sources < <(find "${here}/station-client-core/src/main/java" "${src}/java" "${out}/gen" -name '*.java')
javac --release 17 -Xlint:all -Werror -classpath "${platform}" -d "${out}/classes" "${sources[@]}"

mapfile -t classes < <(find "${out}/classes" -name '*.class')
"${bt}/d8" --release --min-api 29 --lib "${platform}" --output "${out}/dex" "${classes[@]}"
(cd "${out}/dex" && "${bt}/aapt" add "${out}/unsigned.apk" classes.dex >/dev/null)

# Package lib/arm64-v8a/libastra_edge_jni.so UNCOMPRESSED (-0) so Android 15/16 mmap works with
# android:extractNativeLibs="false" and 16 KB page alignment.
(cd "${out}" && zip -q -0 "${out}/unsigned.apk" lib/arm64-v8a/libastra_edge_jni.so)

"${bt}/zipalign" -f -P 16 4 "${out}/unsigned.apk" "${out}/aligned.apk"
"${bt}/zipalign" -c -P 16 -v 4 "${out}/aligned.apk" >/dev/null

if [[ -n "${pass_file}" ]]; then
  "${bt}/apksigner" sign --ks "${key}" --ks-type PKCS12 --ks-key-alias "${alias_name}" \
    --ks-pass "file:${pass_file}" --out "${apk_dir}/astra-navi-edge-arm64.apk" "${out}/aligned.apk"
else
  "${bt}/apksigner" sign --ks "${key}" --ks-type PKCS12 --ks-key-alias "${alias_name}" \
    --ks-pass "env:ASTRA_NAVI_ANDROID_RELEASE_PASS" --out "${apk_dir}/astra-navi-edge-arm64.apk" "${out}/aligned.apk"
fi
"${bt}/zipalign" -c -P 16 4 "${apk_dir}/astra-navi-edge-arm64.apk"
"${bt}/apksigner" verify --print-certs "${apk_dir}/astra-navi-edge-arm64.apk" | grep -E "Signer #1 certificate DN:|Signer #1 certificate SHA-256 digest:" || "${bt}/apksigner" verify "${apk_dir}/astra-navi-edge-arm64.apk"

rm -rf "${out}" "${apk_dir}/astra-navi-edge-arm64.apk.idsig"
echo "Built ${apk_dir}/astra-navi-edge-arm64.apk ($(du -h "${apk_dir}/astra-navi-edge-arm64.apk" | cut -f1), 16 KB ELF arm64-v8a)"
