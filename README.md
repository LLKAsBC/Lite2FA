# Lite2FA

轻量级三端离线 2FA（TOTP / RFC 6238）验证码工具，基于 **Tauri v2 + Rust + 原生 TypeScript**。

## 核心特性

- **完全离线**：无联网请求，支持 GitHub 及所有标准 TOTP（SHA1 / SHA256 / SHA512，6/8 位）。
- **桌面端（Linux AppImage / Windows 便携 exe）**：
  - 开箱即用，**便携优先**（默认在 AppImage / exe 同级目录创建 `lite2fa-data/vault.json`，目录不可写时自动回退系统数据目录）。
  - 支持全局 **`Ctrl+V` 直接粘贴剪贴板截图/图片**识别二维码（兼容 Linux Wayland / X11 与 Windows）、拖入图片、选择图片、手动输入。
- **手机端（Android APK）**：
  - 支持**原生相机实时扫码**与**调用系统图库选图**识别二维码。
- **安全与三端迁移**：
  - 开箱即用；设置里可随时开启/修改/关闭 **主密码加密（Argon2id + AES-256-GCM）**。
  - 支持单账号展示迁移二维码，也支持一键导出/导入 `.l2fa` 加密备份文件。

## 本地三端构建（基于 `tauri-dev` 容器）

```bash
# 安装依赖
npm install

# Linux AppImage
./scripts/build-linux.sh

# Windows 便携单文件 exe（通过 cargo-xwin 交叉编译）
./scripts/build-windows.sh

# Android arm64 APK（自动签名）
./scripts/build-android.sh
```

三端产物统一输出到 `release-v1.1.0/`。

## 三端自动构建（GitHub Actions）

将仓库推送到 GitHub 后：
- 手动在 **Actions → Build Lite2FA → Run workflow** 触发，或推送 `v1.1.0` 等 tag；
- 自动同时产出：
  - `Lite2FA-linux-x64-AppImage`（Linux `.AppImage`）
  - `Lite2FA-windows-x64-portable`（Windows 单文件便携 `.exe`）
  - `Lite2FA-android-arm64-apk`（可直接安装的 Android `.apk`）

## 待补美术素材清单

当前应用图标（`src-tauri/icons/`）为极简纯色占位图。准备好正式图标（建议 1024×1024 PNG）后，执行以下命令一键替换三端图标：

```bash
npx tauri icon /path/to/your-icon.png
```
