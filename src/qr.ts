import jsQR from "jsqr";
import QRCode from "qrcode";

interface NativeBarcodeResult {
  rawValue?: string;
}

interface NativeBarcodeDetector {
  detect(source: ImageBitmapSource): Promise<NativeBarcodeResult[]>;
}

declare global {
  interface Window {
    BarcodeDetector?: new (options?: { formats?: string[] }) => NativeBarcodeDetector;
  }
}

async function tryNativeBarcodeDetector(source: ImageBitmapSource): Promise<string | null> {
  if (!("BarcodeDetector" in window) || !window.BarcodeDetector) {
    return null;
  }
  try {
    const detector = new window.BarcodeDetector({ formats: ["qr_code"] });
    const results = await detector.detect(source);
    for (const item of results) {
      if (item.rawValue && item.rawValue.trim()) {
        return item.rawValue.trim();
      }
    }
  } catch {
    // Fallback to jsQR
  }
  return null;
}

function runJsQrOnCanvas(canvas: HTMLCanvasElement): string | null {
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const res = jsQR(imgData.data, imgData.width, imgData.height, {
    inversionAttempts: "attemptBoth",
  });
  return res?.data?.trim() || null;
}

function drawScaled(
  source: HTMLCanvasElement | HTMLImageElement | ImageBitmap,
  srcW: number,
  srcH: number,
  maxSide: number,
): HTMLCanvasElement {
  const scale = Math.min(1, maxSide / Math.max(srcW, srcH));
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (ctx) {
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(source, 0, 0, w, h);
  }
  return canvas;
}

export async function decodeQrFromRgba(
  rgba: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
): Promise<string | null> {
  if (width <= 0 || height <= 0) return null;

  const clamped =
    rgba instanceof Uint8ClampedArray
      ? rgba
      : new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength);

  // Fast path: direct jsQR on raw RGBA pixels
  const direct = jsQR(clamped, width, height, { inversionAttempts: "attemptBoth" });
  if (direct?.data?.trim()) {
    return direct.data.trim();
  }

  // Paint onto canvas for native detector & multi-scale retries (helps on large 2K/4K screenshots)
  const baseCanvas = document.createElement("canvas");
  baseCanvas.width = width;
  baseCanvas.height = height;
  const ctx = baseCanvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  const imageData = new ImageData(new Uint8ClampedArray(clamped), width, height);
  ctx.putImageData(imageData, 0, 0);

  const nativeResult = await tryNativeBarcodeDetector(baseCanvas);
  if (nativeResult) return nativeResult;

  const maxDim = Math.max(width, height);
  for (const target of [1400, 960, 640]) {
    if (maxDim <= target) continue;
    const scaled = drawScaled(baseCanvas, width, height, target);
    const decoded = runJsQrOnCanvas(scaled);
    if (decoded) return decoded;
  }

  return null;
}

function loadImageElement(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("无法加载图片"));
    };
    img.src = url;
  });
}

export async function decodeQrFromBlob(blob: Blob): Promise<string | null> {
  const img = await loadImageElement(blob);
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (w <= 0 || h <= 0) return null;

  // Try native BarcodeDetector first (very strong on Android WebView gallery photos)
  const nativeRes = await tryNativeBarcodeDetector(img);
  if (nativeRes) return nativeRes;

  // Try original size (capped to 2400px to avoid excessive memory on phone photos)
  const firstCanvas = drawScaled(img, w, h, 2400);
  const firstTry = runJsQrOnCanvas(firstCanvas);
  if (firstTry) return firstTry;

  for (const target of [1400, 960, 640]) {
    if (Math.max(w, h) <= target) continue;
    const scaled = drawScaled(img, w, h, target);
    const decoded = runJsQrOnCanvas(scaled);
    if (decoded) return decoded;
  }

  return null;
}

export async function decodeQrFromVideoFrame(
  video: HTMLVideoElement,
  workCanvas: HTMLCanvasElement,
): Promise<string | null> {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (vw <= 0 || vh <= 0) return null;

  const nativeRes = await tryNativeBarcodeDetector(video);
  if (nativeRes) return nativeRes;

  const scale = Math.min(1, 960 / Math.max(vw, vh));
  const w = Math.max(1, Math.round(vw * scale));
  const h = Math.max(1, Math.round(vh * scale));
  if (workCanvas.width !== w || workCanvas.height !== h) {
    workCanvas.width = w;
    workCanvas.height = h;
  }
  const ctx = workCanvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(video, 0, 0, w, h);
  return runJsQrOnCanvas(workCanvas);
}

export async function renderQrToCanvas(
  canvas: HTMLCanvasElement,
  text: string,
): Promise<void> {
  await QRCode.toCanvas(canvas, text, {
    width: 240,
    margin: 2,
    errorCorrectionLevel: "M",
    color: {
      dark: "#111827",
      light: "#ffffff",
    },
  });
}
