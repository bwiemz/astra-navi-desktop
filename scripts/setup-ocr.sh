#!/usr/bin/env bash
# Downloads PP-OCRv4 ONNX text detection + recognition models and English/multilingual
# character dictionary for FastOcr (`src/core/ocr.ts`), cutting window OCR latency below ~300 ms.
#
# `npm run setup-ocr` (src/core/bootstrap.ts) is the supported way; this script does the same
# with curl. Every file is pinned to a commit of monkt/paddleocr-onnx and checked against the
# digest Hugging Face lists for it there before it is installed: SHA-256 for the two ONNX models
# (LFS files), and the git blob id (SHA-1) for the dictionary, a plain git file with no
# published SHA-256. A file that does not match is deleted and nothing is installed.
set -euo pipefail

data_dir="${AI_CHAN_DATA_DIR:-${XDG_DATA_HOME:-${HOME}/.local/share}/ai-chan}"
ocr_dir="${data_dir}/models/ocr"
mkdir -p -m 700 "${ocr_dir}"

if ! command -v curl >/dev/null 2>&1; then
  echo "This needs 'curl' installed to download the ONNX OCR models." >&2
  exit 1
fi

REV="7b02d0a30a07ba2b92ad1ff5a8941ae2c633de65"
BASE="https://huggingface.co/monkt/paddleocr-onnx/resolve/${REV}"
DET_URL="${BASE}/detection/v5/det.onnx"
DET_SHA256="61824840edf6e74581898930b8091b1b2318f4b2705a2e8a40ad3de7ac480133"
REC_URL="${BASE}/languages/english/rec.onnx"
REC_SHA256="4e16deb22c4da6468bdca539b2cd3c8687825538b67109177c47d359ab994cd7"
DICT_URL="${BASE}/languages/english/dict.txt"
DICT_GIT_BLOB_SHA1="7bf3f5fad8abead63f0c271d871bb3961b984cdd"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

git_blob_sha1_of() {
  local size
  size="$(wc -c <"$1" | tr -d ' ')"
  if command -v sha1sum >/dev/null 2>&1; then
    { printf 'blob %s\0' "${size}"; cat "$1"; } | sha1sum | cut -d' ' -f1
  else
    { printf 'blob %s\0' "${size}"; cat "$1"; } | shasum -a 1 | cut -d' ' -f1
  fi
}

fail() {
  rm -f "${ocr_dir}/det.onnx.tmp" "${ocr_dir}/rec.onnx.tmp" "${ocr_dir}/dict.txt.tmp"
  echo "$1" >&2
  exit 1
}

echo "Installing PP-OCRv4 ONNX models into ${ocr_dir} ..."
curl -fsSL -o "${ocr_dir}/det.onnx.tmp" "${DET_URL}"
curl -fsSL -o "${ocr_dir}/rec.onnx.tmp" "${REC_URL}"
curl -fsSL -o "${ocr_dir}/dict.txt.tmp" "${DICT_URL}"

[[ "$(sha256_of "${ocr_dir}/det.onnx.tmp")" == "${DET_SHA256}" ]] ||
  fail "det.onnx does not match its pinned SHA-256; nothing was installed."
[[ "$(sha256_of "${ocr_dir}/rec.onnx.tmp")" == "${REC_SHA256}" ]] ||
  fail "rec.onnx does not match its pinned SHA-256; nothing was installed."
[[ "$(git_blob_sha1_of "${ocr_dir}/dict.txt.tmp")" == "${DICT_GIT_BLOB_SHA1}" ]] ||
  fail "dict.txt does not match its pinned git blob id; nothing was installed."

mv -f "${ocr_dir}/det.onnx.tmp" "${ocr_dir}/det.onnx"
mv -f "${ocr_dir}/rec.onnx.tmp" "${ocr_dir}/rec.onnx"
mv -f "${ocr_dir}/dict.txt.tmp" "${ocr_dir}/dict.txt"

chmod 600 "${ocr_dir}/det.onnx" "${ocr_dir}/rec.onnx" "${ocr_dir}/dict.txt"
echo "Done. OCR models installed in ${ocr_dir}."
