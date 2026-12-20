export interface StickerCategory {
  id: string;
  name: string;
  tags: string[];
}

export interface LocalStickerItem {
  id: string;
  name: string;
  label: string;
  url: string;
  isGif: boolean;
  source?: "custom" | "qq";
  category?: string;
  tags?: string[];
}

export interface LocalStickerGroup {
  id: string;
  name: string;
  deletable: boolean;
  isCategory?: boolean;
  tags?: string[];
  items: LocalStickerItem[];
}

export interface LocalStickersPayload {
  categories: StickerCategory[];
  groups: LocalStickerGroup[];
  total: number;
}

const STORE_CLOUD_CACHE = "aixin_social_sticker_cloud_cache_v1";

export async function fetchLocalStickerData(): Promise<LocalStickersPayload> {
  try {
    const res = await fetch("/api/local-stickers");
    if (!res.ok) return { categories: [], groups: [], total: 0 };
    const data = (await res.json()) as {
      ok?: boolean;
      categories?: StickerCategory[];
      groups?: LocalStickerGroup[];
      total?: number;
    };
    return {
      categories: data.categories || [],
      groups: data.groups || [],
      total: data.total || 0,
    };
  } catch {
    return { categories: [], groups: [], total: 0 };
  }
}

export async function saveLocalStickerBase64(
  label: string,
  dataBase64: string,
  category?: string,
  tags?: string[]
): Promise<LocalStickerItem> {
  const res = await fetch("/api/local-stickers/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ label, data_base64: dataBase64, category: category || "", tags: tags || [] }),
  });
  const data = (await res.json()) as { ok?: boolean; item?: LocalStickerItem; error?: string };
  if (!res.ok || !data.item) throw new Error(data.error || "保存失败");
  return data.item;
}

export async function saveLocalStickerFromUrl(
  label: string,
  sourceUrl: string,
  category?: string,
  tags?: string[]
): Promise<LocalStickerItem> {
  const res = await fetch("/api/local-stickers/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ label, source_url: sourceUrl, category: category || "", tags: tags || [] }),
  });
  const data = (await res.json()) as { ok?: boolean; item?: LocalStickerItem; error?: string };
  if (!res.ok || !data.item) throw new Error(data.error || "收藏失败");
  return data.item;
}

export async function deleteLocalCustomSticker(name: string): Promise<void> {
  const res = await fetch(`/api/local-stickers/custom/${encodeURIComponent(name)}`, {
    method: "DELETE",
  });
  if (!res.ok) throw new Error("删除失败");
}

export async function createStickerCategory(name: string, tags: string[]): Promise<StickerCategory> {
  const res = await fetch("/api/local-stickers/category/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, tags }),
  });
  const data = (await res.json()) as { ok?: boolean; category?: StickerCategory; error?: string };
  if (!res.ok || !data.category) throw new Error(data.error || "新建分组失败");
  return data.category;
}

export async function updateStickerCategory(id: string, name: string, tags: string[]): Promise<StickerCategory> {
  const res = await fetch("/api/local-stickers/category/update", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, name, tags }),
  });
  const data = (await res.json()) as { ok?: boolean; category?: StickerCategory; error?: string };
  if (!res.ok || !data.category) throw new Error(data.error || "修改分组失败");
  return data.category;
}

export async function deleteStickerCategory(id: string): Promise<void> {
  const res = await fetch("/api/local-stickers/category/delete", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id }),
  });
  const data = (await res.json()) as { ok?: boolean; error?: string };
  if (!res.ok || !data.ok) throw new Error(data.error || "删除分组失败");
}

export async function reorderStickerCategories(order: string[]): Promise<void> {
  const res = await fetch("/api/local-stickers/category/reorder", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ order }),
  });
  const data = (await res.json()) as { ok?: boolean; error?: string };
  if (!res.ok || !data.ok) throw new Error(data.error || "排序保存失败");
}

export async function updateStickerItemMeta(payload: {
  id?: string;
  ids?: string[];
  category?: string;
  tags?: string[];
  label?: string;
}): Promise<void> {
  const res = await fetch("/api/local-stickers/item/update", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = (await res.json()) as { ok?: boolean; error?: string };
  if (!res.ok || !data.ok) throw new Error(data.error || "保存标签失败");
}

function loadCloudCache(): Record<string, string> {
  try {
    const raw = localStorage.getItem(STORE_CLOUD_CACHE);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function getCachedCloudMediaId(stickerId: string): string | null {
  return loadCloudCache()[stickerId] || null;
}

export function setCachedCloudMediaId(stickerId: string, mediaId: string): void {
  try {
    const cache = loadCloudCache();
    cache[stickerId] = mediaId;
    localStorage.setItem(STORE_CLOUD_CACHE, JSON.stringify(cache));
  } catch {}
}

export function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("文件读取失败"));
    reader.readAsDataURL(file);
  });
}

export async function localStickerUrlToUploadPayload(
  url: string,
  isGif: boolean
): Promise<{ dataUrl: string; mimeType: string }> {
  const res = await fetch(url);
  if (!res.ok) throw new Error("本地表情读取失败");
  const blob = await res.blob();
  if (isGif && blob.size <= 950 * 1024) {
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result || ""));
      r.onerror = () => reject(new Error("动图编码失败"));
      r.readAsDataURL(blob);
    });
    return { dataUrl, mimeType: "image/gif" };
  }
  const objUrl = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objUrl);
      const maxSide = 360;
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
      let dataUrl = canvas.toDataURL("image/webp", 0.84);
      let mimeType = "image/webp";
      if (!dataUrl.startsWith("data:image/webp")) {
        dataUrl = canvas.toDataURL("image/jpeg", 0.84);
        mimeType = "image/jpeg";
      }
      resolve({ dataUrl, mimeType });
    };
    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      reject(new Error("表情解码失败"));
    };
    img.src = objUrl;
  });
}
