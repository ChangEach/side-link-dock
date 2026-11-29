import { forgetIcon } from './icon-observer.js';

// 上传图标存储：Blob 存于 IndexedDB，内存 Map 缓存本次文档内的 blob URL。
// 与 chrome.storage 分离——图片体积大且二进制，不适合放进设置/导航数据的同步写。
// key 为 uid，导航项的 icon = { type: 'upload', value: <uid> }。

const DB_NAME = 'side-link-dock-uploads';
const DB_VERSION = 1;
const STORE = 'uploads';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

// 本次文档内的 blob URL（文档重建后需从 IndexedDB 读回重生成）
const memory = new Map();

function dbPut(id, blob, meta = null) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put({ id, blob, createdAt: Date.now(), meta });
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  }));
}

function dbGet(id) {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  }));
}

function dbDelete(id) {
  return openDb().then((db) => new Promise((resolve) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).delete(id);
    tx.oncomplete = resolve;
    tx.onerror = resolve;
  }));
}

// 同步读取内存中的 blob URL（渲染时用）；未命中返回空串
export function peekUploadUrl(id) {
  return (id && memory.get(id)) || '';
}

// 保存上传图片，返回可直接用于渲染的 blob URL
export async function storeUpload(id, blob) {
  await dbPut(id, blob);
  const url = URL.createObjectURL(blob);
  memory.set(id, url);
  return url;
}

// 读取上传图片：内存 → IndexedDB，返回 blob URL 或 null
export function resolveUpload(id) {
  if (!id) return Promise.resolve(null);
  if (memory.has(id)) return Promise.resolve(memory.get(id));
  return dbGet(id).then((record) => {
    if (!record || !record.blob) return null;
    const url = URL.createObjectURL(record.blob);
    memory.set(id, url);
    return url;
  }).catch(() => null);
}

// 预热一批上传图标到内存（冷启动渲染前调用，使其同步回填）
export function preloadUploads(ids) {
  const unique = [...new Set((ids || []).filter(Boolean))];
  return Promise.allSettled(unique.map((id) => resolveUpload(id)));
}

// 删除上传图片（导航项被删/换图标时调用，避免残留）
export async function deleteUpload(id) {
  const url = memory.get(id);
  if (url && url.startsWith('blob:')) { URL.revokeObjectURL(url); forgetIcon(url); }
  memory.delete(id);
  try { await dbDelete(id); } catch (error) { /* 忽略 */ }
}

// ===== favicondl 高清图标缓存（与上传图共用同一 DB/store，key 加 fd: 前缀区分）=====
// 存的是从 favicondl 下载的图片 Blob，使重开面板时零网络请求。

const FD_PREFIX = 'fd:';
const fdKey = (host) => FD_PREFIX + host;

// 保存/覆盖 favicondl 图片 Blob 及其元数据（meta：纯色 SVG 的明暗极性 'dark'|'light'|null）
export async function storeFaviconBlob(host, blob, meta = null) {
  await dbPut(fdKey(host), blob, meta);
}

// 读取 favicondl 图片 Blob
export function getFaviconBlob(host) {
  return dbGet(fdKey(host)).then((record) => (record && record.blob) || null).catch(() => null);
}

// 读取 favicondl 完整记录（Blob + 元数据），无记录返回 null
export function getFaviconRecord(host) {
  return dbGet(fdKey(host)).then((record) => (
    record && record.blob ? { blob: record.blob, meta: record.meta || null } : null
  )).catch(() => null);
}

// 删除 favicondl 图片缓存
export async function deleteFaviconBlob(host) {
  try { await dbDelete(fdKey(host)); } catch (error) { /* 忽略 */ }
}

// 列出所有 favicondl 缓存项（用于冷启动 hydrate 重建 blob URL）
export function listFaviconBlobs() {
  return openDb().then((db) => new Promise((resolve, reject) => {
    const req = db.transaction(STORE, 'readonly').objectStore(STORE).getAll();
    req.onsuccess = () => resolve(
      (req.result || [])
        .filter((r) => r.id && r.id.startsWith(FD_PREFIX) && r.blob)
        .map((r) => ({ host: r.id.slice(FD_PREFIX.length), blob: r.blob, meta: r.meta || null })),
    );
    req.onerror = () => reject(req.error);
  })).catch(() => []);
}
