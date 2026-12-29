#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="${ROOT_DIR}/test-roms"
URL="https://github.com/c-sp/game-boy-test-roms/releases/download/v7.0/game-boy-test-roms-v7.0.zip"
SHA256="b9a9d7a1075aa35a3d07c07c34974048672d8520dca9e07a50178f5860c3832c"
TMP="/var/tmp/opencode/tetrachromatic/gb-test-roms-v7.0.zip"

mkdir -p "$(dirname "$TMP")" "$DEST"
if [ ! -f "$TMP" ]; then
  curl -fsSL "$URL" -o "$TMP"
fi
echo "${SHA256}  ${TMP}" | sha256sum -c -
unzip -q -o "$TMP" -d "$DEST"
echo "Test ROMs ready in ${DEST}"
