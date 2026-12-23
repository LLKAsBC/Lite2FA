#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${CONTAINER_ID:-}" ]]; then
  exec distrobox enter tauri-dev -- bash -l "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")" "$@"
fi

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
NODE_DIR="$(ls -d "$HOME/.nvm/versions/node"/* 2>/dev/null | sort -V | tail -n 1 || true)"
export PATH="$HOME/.cargo/bin:${NODE_DIR:+$NODE_DIR/bin}:$PATH"
export JAVA_HOME="${JAVA_HOME:-/usr/lib/jvm/java-21-openjdk}"

VERSION="$(node -p "require('$PROJECT_DIR/package.json').version")"
OUT_DIR="release-v${VERSION}"
APK_NAME="Lite2FA_${VERSION}_android-arm64.apk"

if [[ -z "${ANDROID_HOME:-}" ]]; then
  for candidate in "$HOME/.local/share/android-sdk" "$HOME/.local/share/fluxconv-android-sdk"; do
    if [[ -d "$candidate/ndk" && -d "$candidate/build-tools" ]]; then
      export ANDROID_HOME="$candidate"
      break
    fi
  done
  if [[ -z "${ANDROID_HOME:-}" ]]; then
    echo "ERROR: 未找到包含 ndk 与 build-tools 的 Android SDK，请设置 ANDROID_HOME 环境变量" >&2
    exit 1
  fi
fi
export ANDROID_SDK_ROOT="$ANDROID_HOME"

NDK_DIR="$(ls -d "$ANDROID_HOME/ndk"/* 2>/dev/null | sort -V | tail -n 1)"
BUILD_TOOLS_DIR="$(ls -d "$ANDROID_HOME/build-tools"/* 2>/dev/null | sort -V | tail -n 1)"
export NDK_HOME="$NDK_DIR"
export PATH="$ANDROID_HOME/platform-tools:$BUILD_TOOLS_DIR:$PATH"

cd "$PROJECT_DIR"
if [[ ! -d "src-tauri/gen/android" ]]; then
  npx tauri android init --ci
fi
node scripts/patch-android.mjs

npx tauri android build --apk --target aarch64
# 构建完成后立即停止 Gradle 后台进程，释放内存
src-tauri/gen/android/gradlew --project-dir src-tauri/gen/android --stop || true

mkdir -p "$OUT_DIR"
APK="$(find src-tauri/gen/android/app/build/outputs/apk -name '*.apk' | head -n 1)"
if [[ -z "$APK" ]]; then
  echo "ERROR: 未找到生成的 APK 文件" >&2
  exit 1
fi

if [[ "$APK" == *unsigned* ]]; then
  KEYSTORE="$ANDROID_HOME/lite2fa-release.keystore"
  if [[ ! -f "$KEYSTORE" ]]; then
    keytool -genkeypair -v -keystore "$KEYSTORE" -alias lite2fa \
      -keyalg RSA -keysize 2048 -validity 10000 \
      -storepass lite2fa123 -keypass lite2fa123 \
      -dname "CN=Lite2FA, OU=Personal, O=Lite2FA, C=CN"
  fi
  "$BUILD_TOOLS_DIR/zipalign" -f -p 4 "$APK" /tmp/lite2fa-aligned.apk
  "$BUILD_TOOLS_DIR/apksigner" sign --ks "$KEYSTORE" \
    --ks-key-alias lite2fa --ks-pass pass:lite2fa123 --key-pass pass:lite2fa123 \
    --out "$OUT_DIR/$APK_NAME" /tmp/lite2fa-aligned.apk
  rm -f /tmp/lite2fa-aligned.apk "$OUT_DIR/${APK_NAME}.idsig"
else
  cp "$APK" "$OUT_DIR/$APK_NAME"
fi

echo "Done: $OUT_DIR/$APK_NAME"
