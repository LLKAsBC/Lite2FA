import "./style.css";
import { invoke } from "@tauri-apps/api/core";
import { readImage, readText, writeText } from "@tauri-apps/plugin-clipboard-manager";
import { save } from "@tauri-apps/plugin-dialog";
import { writeTextFile } from "@tauri-apps/plugin-fs";
import {
  decodeQrFromBlob,
  decodeQrFromRgba,
  decodeQrFromVideoFrame,
  renderQrToCanvas,
} from "./qr";
import type {
  AddAccountInput,
  Algorithm,
  ImportResult,
  ParsedAccountInput,
  TotpView,
  VaultStatus,
} from "./types";

type ModalState =
  | { type: "none" }
  | {
      type: "add";
      prefill?: Partial<ParsedAccountInput>;
      sourceHint?: string;
    }
  | { type: "edit"; account: TotpView }
  | { type: "qr"; account: TotpView; uri: string }
  | { type: "settings" };

const state = {
  status: null as VaultStatus | null,
  accounts: [] as TotpView[],
  search: "",
  modal: { type: "none" } as ModalState,
  scanning: false,
  dragging: false,
  toastTimer: 0 as number,
  tickTimer: 0 as number,
  lastTickSecond: -1,
};

let cameraStream: MediaStream | null = null;
let scanLoopTimer = 0;
let scanBusy = false;
const scanWorkCanvas = document.createElement("canvas");

const appEl = document.getElementById("app")!;

// Hidden file inputs: gallery picker, native system camera capture fallback, and encrypted backup import
const qrFileInput = document.createElement("input");
qrFileInput.type = "file";
qrFileInput.accept = "image/*";
qrFileInput.className = "hidden";
document.body.appendChild(qrFileInput);

const cameraCaptureInput = document.createElement("input");
cameraCaptureInput.type = "file";
cameraCaptureInput.accept = "image/*";
cameraCaptureInput.setAttribute("capture", "environment");
cameraCaptureInput.className = "hidden";
document.body.appendChild(cameraCaptureInput);

const backupFileInput = document.createElement("input");
backupFileInput.type = "file";
backupFileInput.accept = ".l2fa,.json,application/json,text/plain";
backupFileInput.className = "hidden";
document.body.appendChild(backupFileInput);

function isMobile(): boolean {
  const p = state.status?.platform;
  return p === "android" || p === "ios";
}

function formatError(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message || err.name;
  if (err && typeof err === "object") {
    const obj = err as Record<string, unknown>;
    if (typeof obj.message === "string" && obj.message.trim()) return obj.message;
    if (typeof obj.error === "string" && obj.error.trim()) return obj.error;
    try {
      return JSON.stringify(err);
    } catch {
      return "未知错误";
    }
  }
  return String(err ?? "未知错误");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatCode(code: string): string {
  if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`;
  if (code.length === 8) return `${code.slice(0, 4)} ${code.slice(4)}`;
  return code;
}

function isEffectiveDark(): boolean {
  const current = document.documentElement.getAttribute("data-theme");
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  return current ? current === "dark" : prefersDark;
}

function themeButtonLabel(): string {
  return isEffectiveDark() ? "浅色" : "深色";
}

function showToast(message: string, isError = false): void {
  let toast = document.getElementById("lite2fa-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "lite2fa-toast";
    document.body.appendChild(toast);
  }
  toast.textContent = message;
  toast.className = isError ? "toast error" : "toast";
  window.clearTimeout(state.toastTimer);
  state.toastTimer = window.setTimeout(() => {
    toast?.remove();
  }, 2800);
}

function initTheme(): void {
  const saved = localStorage.getItem("lite2fa-theme");
  if (saved === "light" || saved === "dark") {
    document.documentElement.setAttribute("data-theme", saved);
  }
}

function toggleTheme(): void {
  const next = isEffectiveDark() ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  localStorage.setItem("lite2fa-theme", next);
  render();
}

async function copyString(text: string, label = "已复制"): Promise<void> {
  try {
    await writeText(text);
    showToast(label);
    return;
  } catch {
    // Fallback to browser clipboard API
  }
  try {
    await navigator.clipboard.writeText(text);
    showToast(label);
  } catch {
    showToast("复制失败，请手动选中复制", true);
  }
}

async function refreshStatus(): Promise<void> {
  state.status = await invoke<VaultStatus>("get_status");
}

async function refreshCodes(): Promise<void> {
  if (!state.status || state.status.locked) {
    state.accounts = [];
    return;
  }
  state.accounts = await invoke<TotpView[]>("list_codes");
}

function updateLiveCardsDom(): void {
  if (!state.status || state.status.locked || state.scanning) return;
  for (const acc of state.accounts) {
    const codeEl = document.querySelector<HTMLElement>(`[data-code-id="${acc.id}"]`);
    const remEl = document.querySelector<HTMLElement>(`[data-rem-id="${acc.id}"]`);
    const barEl = document.querySelector<HTMLElement>(`[data-bar-id="${acc.id}"]`);
    const urgentClass = acc.remaining <= 4 ? "urgent" : acc.remaining <= 8 ? "warn" : "";

    if (codeEl) {
      codeEl.textContent = formatCode(acc.code);
      codeEl.className = `totp-code ${urgentClass}`.trim();
    }
    if (remEl) {
      remEl.textContent = `剩余 ${acc.remaining}s`;
      remEl.className = `countdown-text ${urgentClass}`.trim();
    }
    if (barEl) {
      const pct = Math.max(0, Math.min(100, (acc.remaining / acc.period) * 100));
      barEl.style.width = `${pct}%`;
      barEl.className = `progress-fill ${urgentClass}`.trim();
    }
  }
}

function startTicker(): void {
  window.clearInterval(state.tickTimer);
  state.tickTimer = window.setInterval(async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec === state.lastTickSecond) return;
    state.lastTickSecond = nowSec;
    if (!state.status || state.status.locked) return;
    try {
      await refreshCodes();
      if (state.modal.type === "none" && !state.scanning) {
        updateLiveCardsDom();
      }
    } catch {
      // Ignore transient errors while locking
    }
  }, 250);
}

async function handleDecodedQrText(raw: string, sourceHint: string): Promise<void> {
  try {
    const parsed = await invoke<ParsedAccountInput>("parse_otpauth", { uri: raw });
    state.modal = {
      type: "add",
      prefill: parsed,
      sourceHint,
    };
    render();
    showToast("二维码识别成功，请确认后保存");
  } catch (err) {
    showToast(`识别到的内容不是有效的 2FA 密钥：${formatError(err)}`, true);
  }
}

async function handleImageBlob(blob: Blob, sourceHint: string): Promise<void> {
  showToast("正在识别图片中的二维码…");
  try {
    const decoded = await decodeQrFromBlob(blob);
    if (!decoded) {
      showToast("未在图片中检测到二维码，请确保二维码清晰完整", true);
      return;
    }
    await handleDecodedQrText(decoded, sourceHint);
  } catch (err) {
    showToast(`图片解析失败：${formatError(err)}`, true);
  }
}

async function pasteFromDesktopClipboard(): Promise<void> {
  if (!state.status || state.status.locked) {
    showToast("请先解锁密钥库", true);
    return;
  }
  // 1. Try Tauri native clipboard image (reliable on Linux Wayland/X11 & Windows)
  try {
    const img = await readImage();
    try {
      const rgba = await img.rgba();
      const { width, height } = await img.size();
      if (width > 0 && height > 0) {
        showToast("正在识别剪贴板截图…");
        const decoded = await decodeQrFromRgba(rgba, width, height);
        if (decoded) {
          await handleDecodedQrText(decoded, "来自剪贴板图片");
          return;
        }
        showToast("剪贴板图片中未检测到二维码", true);
        return;
      }
    } finally {
      await img.close().catch(() => {});
    }
  } catch {
    // Clipboard may contain text instead of an image
  }

  // 2. Fallback: check clipboard text for otpauth:// or Base32 secret
  try {
    const text = (await readText())?.trim();
    if (text) {
      const parsed = await invoke<ParsedAccountInput>("parse_otpauth", { uri: text });
      state.modal = {
        type: "add",
        prefill: parsed,
        sourceHint: "来自剪贴板文本",
      };
      render();
      showToast("已识别剪贴板中的 2FA 密钥");
      return;
    }
  } catch {
    // Ignore non-TOTP text
  }

  showToast("剪贴板中没有可用的二维码图片或 2FA 密钥", true);
}

function stopCameraResources(): void {
  window.clearInterval(scanLoopTimer);
  scanLoopTimer = 0;
  scanBusy = false;
  if (cameraStream) {
    for (const track of cameraStream.getTracks()) {
      track.stop();
    }
    cameraStream = null;
  }
}

function stopMobileCameraScan(): void {
  stopCameraResources();
  state.scanning = false;
  render();
}

function triggerSystemCameraPhoto(): void {
  stopCameraResources();
  if (state.scanning) {
    state.scanning = false;
    render();
  }
  cameraCaptureInput.value = "";
  cameraCaptureInput.click();
}

async function startMobileCameraScan(): Promise<void> {
  if (!state.status || state.status.locked) return;

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast("当前设备不支持实时取景，已切换系统相机拍照识码");
    triggerSystemCameraPhoto();
    return;
  }

  try {
    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });
  } catch (err) {
    stopCameraResources();
    const detail = formatError(err);
    const denied =
      detail.toLowerCase().includes("denied") ||
      detail.toLowerCase().includes("notallowed");
    if (denied) {
      showToast("未授予相机权限，已切换系统拍照或可在设置中允许相机权限", true);
    } else {
      showToast(`实时相机启动失败（${detail}），已切换系统拍照识码`);
    }
    triggerSystemCameraPhoto();
    return;
  }

  state.scanning = true;
  render();

  const video = document.getElementById("scanner-video") as HTMLVideoElement | null;
  if (!video || !cameraStream) {
    stopMobileCameraScan();
    return;
  }

  video.srcObject = cameraStream;
  try {
    await video.play();
  } catch {
    // Autoplay attribute handles playback on Android WebView
  }

  scanLoopTimer = window.setInterval(async () => {
    if (!state.scanning || scanBusy || !video || video.readyState < 2) return;
    scanBusy = true;
    try {
      const decoded = await decodeQrFromVideoFrame(video, scanWorkCanvas);
      if (decoded && state.scanning) {
        stopMobileCameraScan();
        await handleDecodedQrText(decoded, "来自相机扫码");
      }
    } catch {
      // Keep scanning next frame
    } finally {
      scanBusy = false;
    }
  }, 220);
}

function triggerImagePicker(): void {
  if (state.scanning) {
    stopMobileCameraScan();
  }
  qrFileInput.value = "";
  qrFileInput.click();
}

qrFileInput.addEventListener("change", async () => {
  const file = qrFileInput.files?.[0];
  if (!file) return;
  await handleImageBlob(file, isMobile() ? "来自手机图库" : "来自本地图片");
});

cameraCaptureInput.addEventListener("change", async () => {
  const file = cameraCaptureInput.files?.[0];
  if (!file) return;
  await handleImageBlob(file, "来自相机拍照");
});

// Desktop global paste handler (Ctrl+V / Cmd+V)
window.addEventListener("paste", async (e: ClipboardEvent) => {
  if (!state.status || state.status.locked || isMobile()) return;

  const active = document.activeElement;
  const inTextInput =
    active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;

  const items = e.clipboardData?.items;
  if (items) {
    for (const item of Array.from(items)) {
      if (item.type.startsWith("image/")) {
        e.preventDefault();
        const file = item.getAsFile();
        if (file) {
          await handleImageBlob(file, "来自剪贴板图片");
          return;
        }
      }
    }
  }

  const files = e.clipboardData?.files;
  if (files && files.length > 0) {
    const imgFile = Array.from(files).find((f) => f.type.startsWith("image/"));
    if (imgFile) {
      e.preventDefault();
      await handleImageBlob(imgFile, "来自剪贴板图片");
      return;
    }
  }

  if (!inTextInput) {
    const plain = e.clipboardData?.getData("text/plain")?.trim();
    if (plain && plain.toLowerCase().startsWith("otpauth://")) {
      e.preventDefault();
      await handleDecodedQrText(plain, "来自剪贴板链接");
      return;
    }
    e.preventDefault();
    await pasteFromDesktopClipboard();
  }
});

window.addEventListener("keydown", (e: KeyboardEvent) => {
  if (e.key === "Escape") {
    if (state.scanning) {
      stopMobileCameraScan();
      return;
    }
    if (state.modal.type !== "none") {
      state.modal = { type: "none" };
      render();
    }
  }
});

// Desktop drag & drop image support
let dragDepth = 0;
window.addEventListener("dragenter", (e) => {
  if (isMobile() || !state.status || state.status.locked) return;
  e.preventDefault();
  dragDepth += 1;
  if (!state.dragging) {
    state.dragging = true;
    renderDropOverlay();
  }
});
window.addEventListener("dragover", (e) => {
  if (isMobile() || !state.status || state.status.locked) return;
  e.preventDefault();
});
window.addEventListener("dragleave", () => {
  if (isMobile()) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0 && state.dragging) {
    state.dragging = false;
    renderDropOverlay();
  }
});
window.addEventListener("drop", async (e) => {
  if (isMobile() || !state.status || state.status.locked) return;
  e.preventDefault();
  dragDepth = 0;
  state.dragging = false;
  renderDropOverlay();

  const file = Array.from(e.dataTransfer?.files || []).find((f) =>
    f.type.startsWith("image/"),
  );
  if (file) {
    await handleImageBlob(file, "来自拖入图片");
  } else {
    showToast("请拖入二维码图片文件（PNG / JPG / WebP）", true);
  }
});

function renderDropOverlay(): void {
  let el = document.getElementById("lite2fa-drop-overlay");
  if (state.dragging) {
    if (!el) {
      el = document.createElement("div");
      el.id = "lite2fa-drop-overlay";
      el.className = "drop-overlay";
      el.innerHTML = `<div class="drop-box">松开鼠标，立即识别二维码图片</div>`;
      document.body.appendChild(el);
    }
  } else {
    el?.remove();
  }
}

async function handleExportBackup(passphrase: string): Promise<void> {
  try {
    const content = await invoke<string>("export_backup", { passphrase });
    const filename = `lite2fa-backup-${new Date().toISOString().slice(0, 10)}.l2fa`;

    if (!isMobile()) {
      const targetPath = await save({
        defaultPath: filename,
        filters: [{ name: "Lite2FA 加密备份", extensions: ["l2fa", "json"] }],
      });
      if (!targetPath) return;
      await writeTextFile(targetPath, content);
      showToast("加密备份已保存");
      return;
    }

    const blob = new Blob([content], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast("已导出加密备份文件");
  } catch (err) {
    showToast(`导出失败：${formatError(err)}`, true);
  }
}

let pendingImportPassphrase = "";
backupFileInput.addEventListener("change", async () => {
  const file = backupFileInput.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    const res = await invoke<ImportResult>("import_backup", {
      content: text,
      passphrase: pendingImportPassphrase,
    });
    pendingImportPassphrase = "";
    await refreshStatus();
    await refreshCodes();
    state.modal = { type: "none" };
    render();
    showToast(`导入成功：新增 ${res.added} 个，跳过重复 ${res.skipped} 个`);
  } catch (err) {
    showToast(`导入失败：${formatError(err)}`, true);
  }
});

function renderLockView(): string {
  return `
    <div class="app-shell">
      <div class="topbar">
        <div class="brand">
          <div class="brand-mark">2FA</div>
          <span class="brand-title">Lite2FA</span>
        </div>
        <button class="btn btn-ghost" id="btn-theme" title="切换深浅主题">${themeButtonLabel()}</button>
      </div>
      <form class="center-panel" id="unlock-form">
        <h2>密钥库已加密锁定</h2>
        <p>请输入主密码以解密本地 TOTP 密钥</p>
        <div class="field" style="text-align:left">
          <label for="unlock-pwd">主密码</label>
          <input id="unlock-pwd" type="password" autocomplete="current-password" placeholder="输入主密码" required autofocus />
        </div>
        <button type="submit" class="btn btn-primary" style="width:100%">解锁</button>
      </form>
    </div>
  `;
}

function renderScannerOverlay(): string {
  return `
    <div class="scanner-overlay">
      <video id="scanner-video" class="scanner-video" autoplay playsinline muted></video>
      <div class="scanner-top">将 GitHub 或其他网站的 2FA 二维码对准框内</div>
      <div class="scanner-frame"></div>
      <div class="scanner-actions">
        <button type="button" class="btn" id="btn-scan-photo">系统拍照</button>
        <button type="button" class="btn" id="btn-scan-gallery">图库选图</button>
        <button type="button" class="btn" id="btn-scan-cancel">取消</button>
      </div>
    </div>
  `;
}

function renderModal(): string {
  if (state.modal.type === "none") return "";

  if (state.modal.type === "add") {
    const p = state.modal.prefill || {};
    const hint = state.modal.sourceHint
      ? `<span class="badge ok">${escapeHtml(state.modal.sourceHint)}</span>`
      : "";
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <form class="modal" id="add-form">
          <div class="modal-header">
            <h3>添加 2FA 账号 ${hint}</h3>
            <button type="button" class="btn btn-ghost btn-sm" id="btn-modal-close">关闭</button>
          </div>
          <div class="field">
            <label for="add-issuer">服务名称（例如 GitHub）</label>
            <input id="add-issuer" type="text" placeholder="GitHub" value="${escapeHtml(p.issuer || "")}" />
          </div>
          <div class="field">
            <label for="add-label">账号 / 用户名（例如邮箱或用户名）</label>
            <input id="add-label" type="text" placeholder="octocat" value="${escapeHtml(p.label || "")}" />
          </div>
          <div class="field">
            <label for="add-secret">密钥（Base32 或 otpauth:// 链接）*</label>
            <textarea id="add-secret" rows="2" placeholder="粘贴 GitHub 的 setup key 或 otpauth://totp/..." required>${escapeHtml(p.secret || "")}</textarea>
          </div>
          <details>
            <summary style="cursor:pointer;font-size:12px;color:var(--text-muted)">高级参数（GitHub 使用默认值即可）</summary>
            <div class="field-row" style="margin-top:8px">
              <div class="field">
                <label for="add-alg">算法</label>
                <select id="add-alg">
                  <option value="SHA1" ${(p.algorithm || "SHA1") === "SHA1" ? "selected" : ""}>SHA1</option>
                  <option value="SHA256" ${p.algorithm === "SHA256" ? "selected" : ""}>SHA256</option>
                  <option value="SHA512" ${p.algorithm === "SHA512" ? "selected" : ""}>SHA512</option>
                </select>
              </div>
              <div class="field">
                <label for="add-digits">位数</label>
                <select id="add-digits">
                  <option value="6" ${(p.digits || 6) === 6 ? "selected" : ""}>6 位</option>
                  <option value="8" ${p.digits === 8 ? "selected" : ""}>8 位</option>
                </select>
              </div>
              <div class="field">
                <label for="add-period">周期(秒)</label>
                <input id="add-period" type="number" min="5" max="300" value="${p.period || 30}" />
              </div>
            </div>
          </details>
          <div class="modal-footer">
            <button type="button" class="btn btn-secondary" id="btn-modal-cancel">取消</button>
            <button type="submit" class="btn btn-primary">保存账号</button>
          </div>
        </form>
      </div>
    `;
  }

  if (state.modal.type === "edit") {
    const acc = state.modal.account;
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <form class="modal" id="edit-form">
          <div class="modal-header">
            <h3>编辑账号名称</h3>
            <button type="button" class="btn btn-ghost btn-sm" id="btn-modal-close">关闭</button>
          </div>
          <div class="field">
            <label for="edit-issuer">服务名称</label>
            <input id="edit-issuer" type="text" value="${escapeHtml(acc.issuer)}" required />
          </div>
          <div class="field">
            <label for="edit-label">账号 / 用户名</label>
            <input id="edit-label" type="text" value="${escapeHtml(acc.label)}" />
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-secondary" id="btn-modal-cancel">取消</button>
            <button type="submit" class="btn btn-primary">保存</button>
          </div>
        </form>
      </div>
    `;
  }

  if (state.modal.type === "qr") {
    const acc = state.modal.account;
    return `
      <div class="modal-backdrop" id="modal-backdrop">
        <div class="modal">
          <div class="modal-header">
            <h3>导出迁移二维码</h3>
            <button type="button" class="btn btn-ghost btn-sm" id="btn-modal-close">关闭</button>
          </div>
          <div class="qr-preview-wrap">
            <div style="font-weight:700">${escapeHtml(acc.issuer)}${acc.label ? ` · ${escapeHtml(acc.label)}` : ""}</div>
            <canvas id="transfer-qr-canvas" width="240" height="240"></canvas>
            <div style="font-size:12px;color:var(--text-muted);text-align:center">
              使用另一台设备的 Lite2FA 扫码或截图粘贴，即可导入此账号。请勿泄露给他人。
            </div>
          </div>
          <div class="modal-footer">
            <button type="button" class="btn btn-secondary" id="btn-copy-uri">复制密钥链接</button>
            <button type="button" class="btn btn-primary" id="btn-modal-cancel">完成</button>
          </div>
        </div>
      </div>
    `;
  }

  // Settings modal
  const st = state.status!;
  const modeLabel = st.storageMode === "portable" ? "便携模式（同级目录）" : "系统应用目录";
  return `
    <div class="modal-backdrop" id="modal-backdrop">
      <div class="modal">
        <div class="modal-header">
          <h3>设置与安全</h3>
          <button type="button" class="btn btn-ghost btn-sm" id="btn-modal-close">关闭</button>
        </div>

        <div class="section-box">
          <div class="section-title">
            <span>存储位置</span>
            <span class="badge ok">${modeLabel}</span>
          </div>
          <div class="path-box">${escapeHtml(st.storagePath)}</div>
          <div style="display:flex;justify-content:flex-end">
            <button type="button" class="btn btn-secondary btn-sm" id="btn-copy-path">复制路径</button>
          </div>
        </div>

        <div class="section-box">
          <div class="section-title">
            <span>主密码加密（AES-256-GCM + Argon2id）</span>
            <span class="badge ${st.encrypted ? "ok" : ""}">${st.encrypted ? "已开启" : "未开启"}</span>
          </div>
          ${
            !st.encrypted
              ? `
            <form id="enable-pwd-form" style="display:flex;flex-direction:column;gap:8px">
              <div class="field">
                <label for="new-master-pwd">设置主密码（至少 4 位）</label>
                <input id="new-master-pwd" type="password" minlength="4" placeholder="输入新主密码" required />
              </div>
              <div class="field">
                <label for="confirm-master-pwd">确认主密码</label>
                <input id="confirm-master-pwd" type="password" minlength="4" placeholder="再次输入主密码" required />
              </div>
              <button type="submit" class="btn btn-primary btn-sm">开启主密码加密</button>
            </form>
          `
              : `
            <form id="change-pwd-form" style="display:flex;flex-direction:column;gap:8px">
              <div class="field">
                <label for="cur-master-pwd">当前主密码</label>
                <input id="cur-master-pwd" type="password" placeholder="输入当前主密码" required />
              </div>
              <div class="field">
                <label for="chg-master-pwd">新主密码（修改密码时填写）</label>
                <input id="chg-master-pwd" type="password" minlength="4" placeholder="输入新主密码" />
              </div>
              <div style="display:flex;gap:8px;flex-wrap:wrap">
                <button type="submit" class="btn btn-primary btn-sm">修改主密码</button>
                <button type="button" class="btn btn-danger btn-sm" id="btn-disable-pwd">关闭密码保护</button>
              </div>
            </form>
          `
          }
        </div>

        <div class="section-box">
          <div class="section-title">
            <span>三端加密备份迁移（.l2fa）</span>
          </div>
          <div class="field">
            <label for="backup-pass">备份加/解密口令（至少 4 位）</label>
            <input id="backup-pass" type="password" placeholder="输入用于本次导出或导入的口令" />
          </div>
          <div style="display:flex;gap:8px">
            <button type="button" class="btn btn-secondary btn-sm" style="flex:1" id="btn-export-backup">导出加密备份</button>
            <button type="button" class="btn btn-secondary btn-sm" style="flex:1" id="btn-import-backup">导入加密备份</button>
          </div>
        </div>
      </div>
    </div>
  `;
}

function renderMainView(): string {
  const st = state.status!;
  const mobile = isMobile();
  const keyword = state.search.trim().toLowerCase();
  const filtered = keyword
    ? state.accounts.filter(
        (a) =>
          a.issuer.toLowerCase().includes(keyword) || a.label.toLowerCase().includes(keyword),
      )
    : state.accounts;

  const cardsHtml =
    filtered.length > 0
      ? filtered
          .map((acc) => {
            const urgentClass =
              acc.remaining <= 4 ? "urgent" : acc.remaining <= 8 ? "warn" : "";
            const pct = Math.max(0, Math.min(100, (acc.remaining / acc.period) * 100));
            return `
              <div class="totp-card" data-copy-code="${acc.code}" data-card-id="${acc.id}">
                <div class="card-head">
                  <div class="card-meta">
                    <div class="card-issuer">${escapeHtml(acc.issuer)}</div>
                    ${acc.label ? `<div class="card-label">${escapeHtml(acc.label)}</div>` : ""}
                  </div>
                  <div class="card-actions">
                    <button type="button" class="card-action-btn" data-action="qr" data-id="${acc.id}" title="显示此账号的迁移二维码">二维码</button>
                    <button type="button" class="card-action-btn" data-action="edit" data-id="${acc.id}" title="编辑名称">编辑</button>
                    <button type="button" class="card-action-btn danger" data-action="delete" data-id="${acc.id}" title="删除此账号">删除</button>
                  </div>
                </div>
                <div class="card-body">
                  <div class="totp-code ${urgentClass}" data-code-id="${acc.id}">${formatCode(acc.code)}</div>
                  <div class="countdown-text ${urgentClass}" data-rem-id="${acc.id}">剩余 ${acc.remaining}s</div>
                </div>
                <div class="progress-track">
                  <div class="progress-fill ${urgentClass}" data-bar-id="${acc.id}" style="width:${pct}%"></div>
                </div>
              </div>
            `;
          })
          .join("")
      : state.accounts.length === 0
        ? `
          <div class="center-panel">
            <h2>还没有 2FA 账号</h2>
            <p>离线本地生成验证码，点击卡片即可一键复制</p>
            <div class="quick-steps">
              <div><strong>绑定 GitHub 2FA 只需 3 步：</strong></div>
              <div>1. 打开 GitHub → Settings → Password and authentication → Enable 2FA</div>
              <div>2. ${
                mobile
                  ? "点击上方「相机扫码」直接扫二维码，或截图后点「图库选图」"
                  : "截图 GitHub 二维码，回到本窗口按 <strong>Ctrl+V</strong> 直接粘贴，或点「粘贴截图」"
              }</div>
              <div>3. 将生成的 6 位验证码填回 GitHub，并妥善保存官方恢复码（Recovery codes）</div>
            </div>
          </div>
        `
        : `<div class="center-panel"><p>没有匹配「${escapeHtml(state.search)}」的账号</p></div>`;

  const actionButtons = mobile
    ? `
      <button class="btn btn-primary" id="btn-scan-camera">相机扫码</button>
      <button class="btn btn-secondary" id="btn-pick-image">图库选图</button>
      <button class="btn btn-secondary" id="btn-add-manual">手动添加</button>
    `
    : `
      <button class="btn btn-primary" id="btn-paste-image">粘贴截图</button>
      <button class="btn btn-secondary" id="btn-pick-image">选择图片</button>
      <button class="btn btn-secondary" id="btn-add-manual">手动添加</button>
    `;

  const modeBadge =
    st.storageMode === "portable"
      ? `<span class="badge ok" title="${escapeHtml(st.storagePath)}">便携模式</span>`
      : "";

  return `
    <div class="app-shell">
      <div class="topbar">
        <div class="brand">
          <div class="brand-mark">2FA</div>
          <span class="brand-title">Lite2FA</span>
          ${modeBadge}
        </div>
        <div class="topbar-actions">
          ${st.encrypted ? `<button class="btn btn-ghost btn-sm" id="btn-lock">锁定</button>` : ""}
          <button class="btn btn-ghost btn-sm" id="btn-theme" title="切换深浅主题">${themeButtonLabel()}</button>
          <button class="btn btn-secondary btn-sm" id="btn-settings">设置</button>
        </div>
      </div>

      <div class="toolbar">
        <input
          id="search-input"
          class="search-input"
          type="search"
          placeholder="搜索服务名或账号…"
          value="${escapeHtml(state.search)}"
        />
        <div class="action-row">
          ${actionButtons}
        </div>
        ${
          !mobile
            ? `<div class="hint-bar"><span>支持随时 Ctrl+V 粘贴截图或拖入二维码图片</span><span>点击卡片复制验证码</span></div>`
            : `<div class="hint-bar"><span>完全离线运行</span><span>点击卡片复制验证码</span></div>`
        }
      </div>

      <div class="card-list">
        ${cardsHtml}
      </div>
    </div>
    ${renderModal()}
  `;
}

function render(): void {
  if (state.scanning) {
    appEl.innerHTML = renderScannerOverlay();
    document
      .getElementById("btn-scan-cancel")
      ?.addEventListener("click", () => stopMobileCameraScan());
    document
      .getElementById("btn-scan-photo")
      ?.addEventListener("click", () => triggerSystemCameraPhoto());
    document
      .getElementById("btn-scan-gallery")
      ?.addEventListener("click", () => triggerImagePicker());
    return;
  }

  if (!state.status) {
    appEl.innerHTML = `<div class="app-shell"><div class="center-panel"><p>正在加载…</p></div></div>`;
    return;
  }

  if (state.status.locked) {
    appEl.innerHTML = renderLockView();
    bindLockEvents();
    return;
  }

  appEl.innerHTML = renderMainView();
  bindMainEvents();
  bindModalEvents();
}

function bindLockEvents(): void {
  document.getElementById("btn-theme")?.addEventListener("click", toggleTheme);
  document.getElementById("unlock-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const pwdInput = document.getElementById("unlock-pwd") as HTMLInputElement;
    const password = pwdInput.value;
    try {
      state.status = await invoke<VaultStatus>("unlock_vault", { password });
      await refreshCodes();
      render();
      showToast("已解锁");
    } catch (err) {
      showToast(formatError(err), true);
      pwdInput.select();
    }
  });
}

function bindMainEvents(): void {
  document.getElementById("btn-theme")?.addEventListener("click", toggleTheme);
  document.getElementById("btn-settings")?.addEventListener("click", () => {
    state.modal = { type: "settings" };
    render();
  });
  document.getElementById("btn-lock")?.addEventListener("click", async () => {
    try {
      state.status = await invoke<VaultStatus>("lock_vault");
      state.accounts = [];
      state.modal = { type: "none" };
      render();
      showToast("已锁定");
    } catch (err) {
      showToast(formatError(err), true);
    }
  });

  const searchInput = document.getElementById("search-input") as HTMLInputElement | null;
  searchInput?.addEventListener("input", () => {
    const pos = searchInput.selectionStart ?? searchInput.value.length;
    state.search = searchInput.value;
    render();
    const next = document.getElementById("search-input") as HTMLInputElement | null;
    if (next) {
      next.focus();
      next.setSelectionRange(pos, pos);
    }
  });

  document
    .getElementById("btn-paste-image")
    ?.addEventListener("click", () => pasteFromDesktopClipboard());
  document
    .getElementById("btn-scan-camera")
    ?.addEventListener("click", () => startMobileCameraScan());
  document
    .getElementById("btn-pick-image")
    ?.addEventListener("click", () => triggerImagePicker());
  document.getElementById("btn-add-manual")?.addEventListener("click", () => {
    state.modal = { type: "add" };
    render();
  });

  document.querySelectorAll<HTMLElement>(".totp-card").forEach((card) => {
    card.addEventListener("click", async (e) => {
      const target = e.target as HTMLElement;
      const actionBtn = target.closest<HTMLElement>("[data-action]");
      if (actionBtn) {
        e.stopPropagation();
        const action = actionBtn.dataset.action;
        const id = actionBtn.dataset.id!;
        const acc = state.accounts.find((a) => a.id === id);
        if (!acc) return;

        if (action === "edit") {
          state.modal = { type: "edit", account: acc };
          render();
        } else if (action === "qr") {
          try {
            const uri = await invoke<string>("get_account_uri", { id });
            state.modal = { type: "qr", account: acc, uri };
            render();
          } catch (err) {
            showToast(formatError(err), true);
          }
        } else if (action === "delete") {
          const ok = window.confirm(
            `确定删除「${acc.issuer}${acc.label ? ` (${acc.label})` : ""}」吗？\n删除前请确认已有恢复码或其他设备备份。`,
          );
          if (!ok) return;
          try {
            await invoke("delete_account", { id });
            await refreshStatus();
            await refreshCodes();
            render();
            showToast("已删除账号");
          } catch (err) {
            showToast(formatError(err), true);
          }
        }
        return;
      }

      const id = card.dataset.cardId;
      const latest = state.accounts.find((a) => a.id === id);
      const code = latest?.code || card.dataset.copyCode || "";
      if (code) {
        await copyString(code, `已复制 ${formatCode(code)}`);
      }
    });
  });
}

function bindModalEvents(): void {
  if (state.modal.type === "none") return;

  const close = () => {
    state.modal = { type: "none" };
    render();
  };

  document.getElementById("btn-modal-close")?.addEventListener("click", close);
  document.getElementById("btn-modal-cancel")?.addEventListener("click", close);
  document.getElementById("modal-backdrop")?.addEventListener("click", (e) => {
    if (e.target === e.currentTarget) close();
  });

  if (state.modal.type === "add") {
    const secretInput = document.getElementById("add-secret") as HTMLTextAreaElement;
    const issuerInput = document.getElementById("add-issuer") as HTMLInputElement;
    const labelInput = document.getElementById("add-label") as HTMLInputElement;
    const algSelect = document.getElementById("add-alg") as HTMLSelectElement;
    const digitsSelect = document.getElementById("add-digits") as HTMLSelectElement;
    const periodInput = document.getElementById("add-period") as HTMLInputElement;

    secretInput.addEventListener("blur", async () => {
      const val = secretInput.value.trim();
      if (!val.toLowerCase().startsWith("otpauth://")) return;
      try {
        const parsed = await invoke<ParsedAccountInput>("parse_otpauth", { uri: val });
        if (!issuerInput.value.trim() && parsed.issuer) issuerInput.value = parsed.issuer;
        if (!labelInput.value.trim() && parsed.label) labelInput.value = parsed.label;
        secretInput.value = parsed.secret;
        algSelect.value = parsed.algorithm;
        digitsSelect.value = String(parsed.digits);
        periodInput.value = String(parsed.period);
      } catch {
        // Let submit report detailed error
      }
    });

    document.getElementById("add-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const input: AddAccountInput = {
        issuer: issuerInput.value.trim(),
        label: labelInput.value.trim(),
        secret: secretInput.value.trim(),
        algorithm: algSelect.value as Algorithm,
        digits: Number(digitsSelect.value) || 6,
        period: Number(periodInput.value) || 30,
      };
      try {
        await invoke<TotpView>("add_account", { input });
        await refreshStatus();
        await refreshCodes();
        state.modal = { type: "none" };
        render();
        showToast("已保存 2FA 账号");
      } catch (err) {
        showToast(formatError(err), true);
      }
    });
  } else if (state.modal.type === "edit") {
    const id = state.modal.account.id;
    document.getElementById("edit-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const issuer = (document.getElementById("edit-issuer") as HTMLInputElement).value;
      const label = (document.getElementById("edit-label") as HTMLInputElement).value;
      try {
        await invoke("update_account", { id, issuer, label });
        await refreshCodes();
        state.modal = { type: "none" };
        render();
        showToast("已更新");
      } catch (err) {
        showToast(formatError(err), true);
      }
    });
  } else if (state.modal.type === "qr") {
    const uri = state.modal.uri;
    const canvas = document.getElementById("transfer-qr-canvas") as HTMLCanvasElement | null;
    if (canvas) {
      renderQrToCanvas(canvas, uri).catch(() => showToast("二维码渲染失败", true));
    }
    document.getElementById("btn-copy-uri")?.addEventListener("click", () => {
      copyString(uri, "已复制密钥链接");
    });
  } else if (state.modal.type === "settings") {
    document.getElementById("btn-copy-path")?.addEventListener("click", () => {
      if (state.status?.storagePath) {
        copyString(state.status.storagePath, "已复制密钥库路径");
      }
    });

    document.getElementById("enable-pwd-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const p1 = (document.getElementById("new-master-pwd") as HTMLInputElement).value;
      const p2 = (document.getElementById("confirm-master-pwd") as HTMLInputElement).value;
      if (p1 !== p2) {
        showToast("两次输入的主密码不一致", true);
        return;
      }
      try {
        state.status = await invoke<VaultStatus>("enable_master_password", { password: p1 });
        render();
        showToast("已开启主密码加密保护");
      } catch (err) {
        showToast(formatError(err), true);
      }
    });

    document.getElementById("change-pwd-form")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const currentPassword = (
        document.getElementById("cur-master-pwd") as HTMLInputElement
      ).value;
      const newPassword = (document.getElementById("chg-master-pwd") as HTMLInputElement)
        .value;
      if (newPassword.length < 4) {
        showToast("请输入至少 4 位新主密码", true);
        return;
      }
      try {
        state.status = await invoke<VaultStatus>("change_master_password", {
          currentPassword,
          newPassword,
        });
        render();
        showToast("主密码已更新");
      } catch (err) {
        showToast(formatError(err), true);
      }
    });

    document.getElementById("btn-disable-pwd")?.addEventListener("click", async () => {
      const currentPassword = (
        document.getElementById("cur-master-pwd") as HTMLInputElement
      ).value;
      if (!currentPassword) {
        showToast("请先输入当前主密码", true);
        return;
      }
      try {
        state.status = await invoke<VaultStatus>("disable_master_password", {
          currentPassword,
        });
        render();
        showToast("已关闭主密码保护");
      } catch (err) {
        showToast(formatError(err), true);
      }
    });

    document.getElementById("btn-export-backup")?.addEventListener("click", async () => {
      const pass = (document.getElementById("backup-pass") as HTMLInputElement).value;
      if (pass.length < 4) {
        showToast("备份口令至少需要 4 位字符", true);
        return;
      }
      await handleExportBackup(pass);
    });

    document.getElementById("btn-import-backup")?.addEventListener("click", () => {
      const pass = (document.getElementById("backup-pass") as HTMLInputElement).value;
      if (pass.length < 4) {
        showToast("请先输入备份文件的解密口令", true);
        return;
      }
      pendingImportPassphrase = pass;
      backupFileInput.value = "";
      backupFileInput.click();
    });
  }
}

async function bootstrap(): Promise<void> {
  initTheme();
  try {
    await refreshStatus();
    await refreshCodes();
    render();
    startTicker();
  } catch (err) {
    appEl.innerHTML = `<div class="app-shell"><div class="center-panel"><h2>初始化失败</h2><p>${escapeHtml(formatError(err))}</p></div></div>`;
  }
}

bootstrap();
