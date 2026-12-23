#!/usr/bin/env bash
set -euo pipefail

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VERSION="$(node -p "require('$PROJECT_DIR/package.json').version")"
OUT_DIR="release-v${VERSION}"
OUT_EXE="Lite2FA_${VERSION}_windows-x64-portable.exe"

exec distrobox enter tauri-dev -- bash -lc "
  set -euo pipefail
  NODE_DIR=\"\$(ls -d \"\$HOME/.nvm/versions/node\"/* 2>/dev/null | sort -V | tail -n 1)\"
  export PATH=\"\$HOME/.cargo/bin:\${NODE_DIR:+\$NODE_DIR/bin}:\$PATH\"
  export XWIN_CACHE_DIR=\"\${XWIN_CACHE_DIR:-\$HOME/.cache/xwin}\"
  export XWIN_ACCEPT_LICENSE=yes
  cd \"$PROJECT_DIR\"
  npx tauri build --runner cargo-xwin --target x86_64-pc-windows-msvc --no-bundle
  mkdir -p \"$OUT_DIR\"
  cp src-tauri/target/x86_64-pc-windows-msvc/release/lite2fa.exe \"$OUT_DIR/$OUT_EXE\"
  echo \"Done: $OUT_DIR/$OUT_EXE\"
"
