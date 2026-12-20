export interface CompressedImage {
  dataUrl: string;
  mimeType: string;
  sizeKB: number;
}

export function compressImageFile(file: File, maxSide = 1280, quality = 0.82): Promise<CompressedImage> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      let w = img.naturalWidth || img.width;
      let h = img.naturalHeight || img.height;
      if (w > maxSide || h > maxSide) {
        if (w >= h) {
          h = Math.round((h * maxSide) / w);
          w = maxSide;
        } else {
          w = Math.round((w * maxSide) / h);
          h = maxSide;
        }
      }
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("Canvas unavailable"));
      ctx.drawImage(img, 0, 0, w, h);

      let dataUrl = canvas.toDataURL("image/webp", quality);
      let mimeType = "image/webp";
      if (!dataUrl.startsWith("data:image/webp")) {
        dataUrl = canvas.toDataURL("image/jpeg", quality);
        mimeType = "image/jpeg";
      }
      if (dataUrl.length > 1100000) {
        dataUrl = canvas.toDataURL("image/jpeg", 0.64);
        mimeType = "image/jpeg";
      }
      resolve({
        dataUrl,
        mimeType,
        sizeKB: Math.round((dataUrl.length * 0.75) / 1024),
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("图片解析失败"));
    };
    img.src = url;
  });
}

export function compressSquareAvatar(file: File, size = 256): Promise<CompressedImage> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(url);
      const sw = img.naturalWidth || img.width;
      const sh = img.naturalHeight || img.height;
      const side = Math.min(sw, sh);
      const sx = Math.floor((sw - side) / 2);
      const sy = Math.floor((sh - side) / 2);
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      if (!ctx) return reject(new Error("Canvas unavailable"));
      ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
      let dataUrl = canvas.toDataURL("image/webp", 0.86);
      let mimeType = "image/webp";
      if (!dataUrl.startsWith("data:image/webp")) {
        dataUrl = canvas.toDataURL("image/jpeg", 0.86);
        mimeType = "image/jpeg";
      }
      resolve({
        dataUrl,
        mimeType,
        sizeKB: Math.round((dataUrl.length * 0.75) / 1024),
      });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("头像图片解析失败"));
    };
    img.src = url;
  });
}

export function formatTimeShort(ts: number): string {
  const d = new Date(ts || Date.now());
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  }
  const yest = new Date(now.getTime() - 86400000);
  if (
    d.getFullYear() === yest.getFullYear() &&
    d.getMonth() === yest.getMonth() &&
    d.getDate() === yest.getDate()
  ) {
    return "昨天";
  }
  return `${d.getMonth() + 1}/${d.getDate()}`;
}

export function formatRelativeTime(ts: number): string {
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}
