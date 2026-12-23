#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="$(node -p "require('$PROJECT_DIR/package.json').version")"
OUT_DIR="release-v${VERSION}"
OUT_NAME="Lite2FA_${VERSION}_linux-x64.AppImage"

exec distrobox enter tauri-dev -- bash -lc "
  set -euo pipefail
  NODE_DIR=\"\$(ls -d \"\$HOME/.nvm/versions/node\"/* 2>/dev/null | sort -V | tail -n 1)\"
  export PATH=\"\$HOME/.cargo/bin:\${NODE_DIR:+\$NODE_DIR/bin}:\$PATH\"
  export APPIMAGE_EXTRACT_AND_RUN=1
  export NO_STRIP=true
  cd \"$PROJECT_DIR\"
  npx tauri build --bundles appimage
  mkdir -p \"$OUT_DIR\"
  SRC=\"\$(find src-tauri/target/release/bundle/appimage -maxdepth 1 -name '*_${VERSION}_*.AppImage' | head -n 1)\"
  if [[ -z \"\$SRC\" ]]; then
    SRC=\"\$(ls -t src-tauri/target/release/bundle/appimage/*.AppImage | head -n 1)\"
  fi
  cp \"\$SRC\" \"$OUT_DIR/$OUT_NAME\"
  chmod +x \"$OUT_DIR/$OUT_NAME\"
  echo \"Done: $OUT_DIR/$OUT_NAME\"
"
