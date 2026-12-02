// 票券附件：雲端存在 Supabase（trip_files，寫入需 PIN），
// 每台裝置另存一份在 IndexedDB，看過或背景預先下載後即可離線開啟。
import { store, supabase } from './store';

const DB_NAME = 'trip-files';
const MAX_BYTES = 8 * 1024 * 1024;
const IMAGE_MAX_SIDE = 2200;

let dbPromise = null;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('blobs');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function idb(mode, fn) {
  try {
    const d = await db();
    return await new Promise((resolve, reject) => {
      const tx = d.transaction('blobs', mode);
      const req = fn(tx.objectStore('blobs'));
      tx.oncomplete = () => resolve(req?.result);
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    return undefined; // 私密模式等情況：只是不能離線保存
  }
}

const cacheKey = (id) => `${store.getState().sync.tripId || 'local'}:${id}`;
const cacheGet = (id) => idb('readonly', (s) => s.get(cacheKey(id)));
const cachePut = (id, blob) => idb('readwrite', (s) => s.put(blob, cacheKey(id)));
const cacheDel = (id) => idb('readwrite', (s) => s.delete(cacheKey(id)));

function pin() {
  try {
    return JSON.parse(localStorage.getItem(`trip:${store.getState().sync.tripId}:pin`));
  } catch {
    return null;
  }
}

function blobToB64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(blob);
  });
}

function b64ToBlob(b64, mime) {
  const bin = atob(b64.replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/** 大張照片縮到長邊 2200px（QR code 仍清楚），其他檔案原樣保留 */
async function shrinkImage(file) {
  if (!/^image\/(jpeg|png|webp|heic|heif)$/.test(file.type) || file.size < 1.5 * 1024 * 1024) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.88));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.\w+$/, '') + '.jpg', { type: 'image/jpeg' });
  } catch {
    return file;
  }
}

const fileId = () => 'f' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

/** 加入附件，成功回傳新的附件資料；失敗丟出可直接顯示的錯誤訊息 */
export async function addFile(itemId, raw) {
  if (!store.ensureEditable()) throw new Error('需要編輯 PIN 才能上傳');
  const file = await shrinkImage(raw);
  if (file.size > MAX_BYTES) throw new Error(`「${raw.name}」超過 8 MB，請先壓縮或截圖`);
  const meta = { id: fileId(), name: file.name || '票券', mime: file.type || 'application/octet-stream', size: file.size, addedAt: new Date().toISOString() };
  const { sync } = store.getState();
  if (sync.mode === 'remote') {
    if (!navigator.onLine) throw new Error('目前離線，連上網路後再上傳');
    const { error } = await supabase.rpc('trip_file_put', {
      p_trip: sync.tripId,
      p_pin: pin(),
      p_id: meta.id,
      p_item: itemId,
      p_name: meta.name,
      p_mime: meta.mime,
      p_b64: await blobToB64(file)
    });
    if (error) throw new Error(error.message.includes('trip_file_put') ? '雲端尚未開啟附件功能' : error.message);
  }
  await cachePut(meta.id, file);
  const cur = store.getState().items[itemId];
  if (cur) store.patch(itemId, { files: [...(cur.files || []), meta] });
  return meta;
}

/** 取得附件內容：先看本機，沒有再從雲端下載並存一份 */
export async function getFile(meta) {
  const cached = await cacheGet(meta.id);
  if (cached) return cached;
  const { sync } = store.getState();
  if (sync.mode !== 'remote') throw new Error('這台裝置沒有這個檔案');
  if (!navigator.onLine) throw new Error('這個檔案還沒存到這台裝置，連上網路後再開一次');
  const { data, error } = await supabase.rpc('trip_file_get', { p_trip: sync.tripId, p_id: meta.id });
  if (error) throw new Error(error.message);
  if (!data) throw new Error('雲端找不到這個檔案');
  const blob = b64ToBlob(data.b64, data.mime || meta.mime);
  await cachePut(meta.id, blob);
  return blob;
}

export async function isCached(meta) {
  return !!(await cacheGet(meta.id));
}

export async function removeFile(itemId, meta) {
  const cur = store.getState().items[itemId];
  if (!cur) return false;
  if (!store.patch(itemId, { files: (cur.files || []).filter((f) => f.id !== meta.id) })) return false;
  cacheDel(meta.id);
  const { sync } = store.getState();
  if (sync.mode === 'remote') {
    supabase.rpc('trip_file_delete', { p_trip: sync.tripId, p_pin: pin(), p_id: meta.id }).then(() => {}, () => {});
  }
  return true;
}

/** 背景把所有附件存到這台裝置，出國沒網路也打得開 */
export async function prefetchAll(items) {
  if (store.getState().sync.mode !== 'remote' || !navigator.onLine) return;
  const metas = Object.values(items).flatMap((i) => i.files || []);
  for (const m of metas) {
    if (await cacheGet(m.id)) continue;
    try {
      await getFile(m);
    } catch {
      /* 下次再試 */
    }
  }
}

export function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
