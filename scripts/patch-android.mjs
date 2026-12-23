#!/usr/bin/env node
/**
 * 在 `npx tauri android init` 生成 src-tauri/gen/android 后执行：
 * 为 AndroidManifest.xml 补充相机权限声明，供离线 WebView 相机扫码与系统拍照识码使用。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const MANIFEST = path.join(
  ROOT,
  "src-tauri",
  "gen",
  "android",
  "app",
  "src",
  "main",
  "AndroidManifest.xml",
);

if (!fs.existsSync(MANIFEST)) {
  console.error("✗ 未找到 AndroidManifest.xml，请先运行 tauri android init");
  process.exit(1);
}

let xml = fs.readFileSync(MANIFEST, "utf8");
let changed = false;

if (!xml.includes("android.permission.CAMERA")) {
  xml = xml.replace(
    '<uses-permission android:name="android.permission.INTERNET" />',
    `<uses-permission android:name="android.permission.INTERNET" />\n    <uses-permission android:name="android.permission.CAMERA" />\n    <uses-feature android:name="android.hardware.camera" android:required="false" />`,
  );
  changed = true;
}

if (changed) {
  fs.writeFileSync(MANIFEST, xml, "utf8");
  console.log("✓ 已为 AndroidManifest.xml 补充 CAMERA 权限");
} else {
  console.log("✓ AndroidManifest.xml 已包含 CAMERA 权限");
}
