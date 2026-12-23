#!/usr/bin/env bash
# Fetches what is needed to build the phone app: a Java kit and Google's Android build
# tools. Everything goes into one folder of its own (no administrator rights, nothing
# system-wide), and deleting that folder removes it all again:
#
#   ~/.local/share/astra-navi-android/ (reuses ~/.local/share/ai-chan-android/ if present)
#
# Running this accepts Google's Android SDK licence on your behalf; read it first at
# https://developer.android.com/studio/terms if you have not.
set -euo pipefail

xdg_data="${XDG_DATA_HOME:-${HOME}/.local/share}"
default_tools="${xdg_data}/astra-navi-android"
[[ ! -d "${default_tools}" && -d "${xdg_data}/ai-chan-android" ]] && default_tools="${xdg_data}/ai-chan-android"
tools="${ASTRA_NAVI_ANDROID_TOOLS:-${AI_CHAN_ANDROID_TOOLS:-${default_tools}}}"
platform="android-36"
build_tools="36.0.0"
bundletool_version="1.18.3"
mkdir -p "${tools}"
cd "${tools}"

# Each download is one named release, checked against the checksum written here before
# it is unpacked: these tools build and sign the app, so they must be exactly the files
# this script was written for. To move to newer ones, change the address and the sum together.
jdk_url="https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jdk_x64_linux_hotspot_21.0.13.1_2.tar.gz"
jdk_sum="bb8a93f9ae6e7a693b2b721e85dbeff26ae1a77447985a8d7afcdd9c7cf6222e"
platform_sum="37607369a28c5b640b3a7998868d45898ebcb777565a0e85f9acf36f29631d2e"
build_tools_sum="5d9ac77fb6ff43d9da518a337b4fcf8f9097113df531d99ccefe80ef7ce8250b"
bundletool_url="https://github.com/google/bundletool/releases/download/${bundletool_version}/bundletool-all-${bundletool_version}.jar"
bundletool_sum="a099cfa1543f55593bc2ed16a70a7c67fe54b1747bb7301f37fdfd6d91028e29"

fetch_checked() { # <address> <file to save as> <expected sha256>
  curl -fsSL --retry 3 -o "$2" "$1"
  if ! echo "$3  $2" | sha256sum --check --status; then
    rm -f "$2"
    echo "The download from $1 is not the file this script expects. Nothing was installed from it." >&2
    exit 1
  fi
}

if [[ ! -x jdk/bin/javac ]]; then
  echo "Fetching the Java kit (about 200 MB)…"
  fetch_checked "${jdk_url}" jdk.tar.gz "${jdk_sum}"
  rm -rf jdk jdk.unpack
  mkdir jdk.unpack
  tar -xzf jdk.tar.gz -C jdk.unpack
  mv jdk.unpack/* jdk
  rmdir jdk.unpack
  rm jdk.tar.gz
fi
export JAVA_HOME="${tools}/jdk"
export PATH="${JAVA_HOME}/bin:${PATH}"

# The platform (the library an app is built against) and the build tools are fetched as
# plain archives straight from Google's download server. Google's own installer program
# is not used: it reports usage back to Google unless told not to.
fetch_archive() { # <file name on the server> <folder to end up with> <expected sha256>
  local archive="$1" target="$2" unpacked
  rm -rf "${target}" unpack.tmp
  mkdir -p unpack.tmp "$(dirname "${target}")"
  fetch_checked "https://dl.google.com/android/repository/${archive}" archive.zip "$3"
  unzip -q archive.zip -d unpack.tmp
  # Each archive holds one folder, whatever it is called.
  unpacked="$(find unpack.tmp -mindepth 1 -maxdepth 1 -type d | head -1)"
  mv "${unpacked}" "${target}"
  rm -rf unpack.tmp archive.zip
}

if [[ ! -f "sdk/platforms/${platform}/android.jar" ]]; then
  echo "Fetching the Android 16 (API 36) platform (about 65 MB)…"
  fetch_archive "platform-36_r02.zip" "sdk/platforms/${platform}" "${platform_sum}"
fi
if [[ ! -x "sdk/build-tools/${build_tools}/d8" ]]; then
  echo "Fetching the Android build tools 36.0.0 (about 64 MB)…"
  fetch_archive "build-tools_r36_linux.zip" "sdk/build-tools/${build_tools}" "${build_tools_sum}"
fi
bundletool_jar="bundletool/bundletool-all-${bundletool_version}.jar"
if [[ ! -f "${bundletool_jar}" ]]; then
  echo "Fetching Google bundletool ${bundletool_version} (about 32 MB)…"
  mkdir -p bundletool
  fetch_checked "${bundletool_url}" "${bundletool_jar}.tmp" "${bundletool_sum}"
  mv "${bundletool_jar}.tmp" "${bundletool_jar}"
fi

# Optional: provision small on-device GGUF model (SmolLM2-135M-Instruct Q4_K_M, ~105 MB)
# for Pocket Astra Offline Mode when the desktop Station PC is unreachable.
offline_model_url="https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/resolve/main/SmolLM2-135M-Instruct-Q4_K_M.gguf"
offline_model_sum="2e8040ceae7815abe0dcb3540b9995eaa1fa0d2ca9e797d0a635ae4433c68c2d"
offline_model_file="models/SmolLM2-135M-Instruct-Q4_K_M.gguf"
if [[ "${1:-}" == "--offline-model" ]]; then
  mkdir -p models
  if [[ ! -f "${offline_model_file}" ]] || ! echo "${offline_model_sum}  ${offline_model_file}" | sha256sum --check --status; then
    echo "Fetching on-device offline model SmolLM2-135M-Instruct Q4_K_M (~105 MB)…"
    fetch_checked "${offline_model_url}" "${offline_model_file}.tmp" "${offline_model_sum}"
    if [[ "$(head -c 4 "${offline_model_file}.tmp")" != "GGUF" ]]; then
      rm -f "${offline_model_file}.tmp"
      echo "Downloaded file is not a valid GGUF model." >&2
      exit 1
    fi
    mv "${offline_model_file}.tmp" "${offline_model_file}"
  fi
  echo "Offline model ready: ${tools}/${offline_model_file} ($(du -h "${offline_model_file}" | cut -f1))"
  echo "Push to Android device with:"
  echo "  adb shell mkdir -p /sdcard/Android/data/app.astranavi.station/files/models"
  echo "  adb push \"${tools}/${offline_model_file}\" /sdcard/Android/data/app.astranavi.station/files/models/"
fi

echo "Ready: ${tools}"
du -sh "${tools}" | cut -f1
