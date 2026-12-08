// Gist 同步引擎：把扩展自身的分类与导航数据作为 JSON 快照存到私有 Gist。
// 冲突策略：LWW（updatedAt，平局用 updatedBy）+ tombstone（删除不复活）。
// 不上传设置选项、图标 Blob、书签路径、展开状态；设置始终以各设备本地值为准。

import {
  loadState,
  loadSyncSettings,
  saveSyncSettings,
  loadSyncState,
  saveSyncState,
  writeRemoteData,
  TOMBSTONE_TTL,
} from './storage.js';

const API_BASE = 'https://api.github.com';
const FILE_NAME = 'side-link-dock.json';
const API_VERSION = '2026-03-10';
const LEGACY_SETTINGS_KEY = '__settings__'; // 旧版本遗留元数据，读取与写入时都要剔除
const LOCK_MS = 5 * 60 * 1000;

function apiError(status, detail) {
  const error = new Error(detail || `GitHub API ${status}`);
  error.status = status;
  error.code = status === 401 || status === 403 ? 'auth'
    : status === 404 ? 'missing'
      : status === 429 ? 'rate'
        : status >= 500 ? 'server' : 'api';
  return error;
}

async function apiRequest(path, token, options = {}) {
  let response;
  try {
    response = await fetch(API_BASE + path, {
      ...options,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': API_VERSION,
        ...(options.headers || {}),
      },
    });
  } catch (error) {
    const wrapped = new Error('无法连接 GitHub：' + (error && error.message ? error.message : '网络错误'));
    wrapped.code = 'network';
    throw wrapped;
  }
  if (response.status === 304) return response;
  if (!response.ok) {
    let detail = '';
    try {
      const body = await response.json();
      detail = body && body.message ? body.message : '';
    } catch (error) { /* 忽略解析失败 */ }
    throw apiError(response.status, detail);
  }
  return response;
}

export function parseSnapshot(text) {
  let data;
  try {
    data = typeof text === 'string' ? JSON.parse(text) : text;
  } catch (error) {
    const wrapped = new Error('Gist 内容不是合法 JSON');
    wrapped.code = 'data';
    throw wrapped;
  }
  if (!data || data.format !== 1 || !Array.isArray(data.categories) || !Array.isArray(data.navItems)) {
    const error = new Error('Gist 快照格式不兼容');
    error.code = 'data';
    throw error;
  }
  return data;
}

export function buildSnapshot(categories, navItems, syncState, overrides = {}) {
  const meta = { ...(syncState.entities || {}) };
  delete meta[LEGACY_SETTINGS_KEY];
  const now = Date.now();
  const deviceId = syncState.deviceId;
  // 老数据/首次启用时可能没有元数据：补齐后再上传，避免双方都认为对方缺 meta 而反复推送
  categories.forEach((item, index) => {
    if (!meta[item.id]) {
      meta[item.id] = {
        kind: 'category', updatedAt: now, updatedBy: deviceId, order: index,
        fingerprint: JSON.stringify([item.id, item.name, item.isBuiltin]),
      };
    }
  });
  navItems.forEach((item, index) => {
    if (!meta[item.id]) {
      meta[item.id] = {
        kind: 'nav', updatedAt: now, updatedBy: deviceId, order: index,
        fingerprint: JSON.stringify([item.id, item.title, item.url, item.category, item.icon || null, item.isBuiltin]),
      };
    }
  });
  return {
    format: 1,
    schemaVersion: 2,
    revision: Number(overrides.revision != null ? overrides.revision : syncState.revision) || 0,
    syncEpoch: Number(syncState.syncEpoch) || 1,
    updatedAt: now,
    deviceId,
    categories,
    navItems,
    meta,
    tombstones: Object.values(syncState.tombstones || {}),
  };
}

async function getGist(gistId, token, etag = '') {
  const response = await apiRequest(`/gists/${gistId}`, token, {
    headers: etag ? { 'If-None-Match': etag } : {},
  });
  const remoteEtag = response.headers.get('etag') || '';
  if (response.status === 304) return { status: 304, snapshot: null, etag: remoteEtag };
  const data = await response.json();
  const file = data.files && data.files[FILE_NAME];
  if (!file) return { status: 200, snapshot: null, etag: remoteEtag };
  if (file.truncated) {
    const error = new Error('Gist 快照超过 API 单文件 1MB 上限，已停止同步');
    error.code = 'data';
    throw error;
  }
  return { status: 200, snapshot: parseSnapshot(file.content), etag: remoteEtag };
}

async function patchGist(gistId, token, snapshot) {
  const response = await apiRequest(`/gists/${gistId}`, token, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      description: 'Side Link Dock sync',
      files: { [FILE_NAME]: { content: JSON.stringify(snapshot) } },
    }),
  });
  return response.headers.get('etag') || '';
}

async function createGist(token, snapshot) {
  const response = await apiRequest('/gists', token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      description: 'Side Link Dock sync',
      public: false,
      files: { [FILE_NAME]: { content: JSON.stringify(snapshot) } },
    }),
  });
  const data = await response.json();
  if (!data || !data.id) throw apiError(500, '创建 Gist 失败');
  return { id: data.id, etag: response.headers.get('etag') || '' };
}

function metaWinner(localMeta, remoteMeta, id) {
  const a = localMeta && localMeta[id];
  const b = remoteMeta && remoteMeta[id];
  if (!a && !b) return null;
  if (!a) return { meta: b, source: 'remote' };
  if (!b) return { meta: a, source: 'local' };
  const at = Number(a.updatedAt) || 0;
  const bt = Number(b.updatedAt) || 0;
  if (at > bt) return { meta: a, source: 'local' };
  if (bt > at) return { meta: b, source: 'remote' };
  return String(a.updatedBy || '') >= String(b.updatedBy || '')
    ? { meta: a, source: 'local' } : { meta: b, source: 'remote' };
}

function sortByOrder(list, meta) {
  return [...list].sort((a, b) => {
    const ao = Number(meta[a.id] && meta[a.id].order) || 0;
    const bo = Number(meta[b.id] && meta[b.id].order) || 0;
    return ao - bo || String(a.id).localeCompare(String(b.id));
  });
}

// 比较两个对象的内容是否一致（键顺序无关）。
function objectsEqual(a, b) {
  const ka = Object.keys(a || {}).sort();
  const kb = Object.keys(b || {}).sort();
  return ka.length === kb.length && ka.every((key, i) => key === kb[i]
    && JSON.stringify(a[key]) === JSON.stringify(b[key]));
}

// 计算列表的"内容签名"：id + 顺序 + 各字段指纹，忽略 updatedAt/updatedBy。
// 时间戳只用于冲突裁决，内容相同却时间戳不同不应触发推送。
function listSignature(list, meta, fingerprint) {
  return (list || [])
    .map((item) => [
      item.id,
      Number(meta && meta[item.id] && meta[item.id].order) || 0,
      fingerprint(item),
    ].join('\u0001'))
    .sort()
    .join('\u0002');
}

function tombstoneSignature(list) {
  return (list || [])
    .map((t) => [t.id, Number(t.deletedAt) || 0].join('\u0001'))
    .sort()
    .join('\u0002');
}

// 纯函数：合并本地与远端快照，返回待写回的数据和是否需要推送。
// pushRequired 由"合并结果是否与远端一致"决定，而不是由 LWW 胜者归属决定：
// 平局时 metaWinner 偏向本地，但内容一致时无需推送，避免每次同步都写 Gist。
export function mergeSnapshots(local, remote, syncState) {
  const localMeta = (syncState && syncState.entities) || {};
  const remoteMeta = (remote && remote.meta) || {};
  const mergedMeta = { ...localMeta };
  delete mergedMeta[LEGACY_SETTINGS_KEY];
  const tombstones = {};

  for (const tombstone of [
    ...Object.values((syncState && syncState.tombstones) || {}),
    ...((remote && remote.tombstones) || []),
  ]) {
    if (!tombstone || !tombstone.id) continue;
    const prev = tombstones[tombstone.id];
    if (!prev || (Number(tombstone.deletedAt) || 0) > (Number(prev.deletedAt) || 0)) {
      tombstones[tombstone.id] = { ...tombstone };
    }
  }

  const categoryFingerprint = (item) => JSON.stringify([item.id, item.name, item.isBuiltin]);
  const navFingerprint = (item) => JSON.stringify([
    item.id, item.title, item.url, item.category, item.icon || null, item.isBuiltin,
  ]);

  const mergeList = (localList, remoteList, kind, fingerprint) => {
    const lMap = new Map((localList || []).map((item) => [item.id, item]));
    const rMap = new Map((remoteList || []).map((item) => [item.id, item]));
    const ids = new Set([...lMap.keys(), ...rMap.keys()]);
    const out = [];
    ids.forEach((id) => {
      const l = lMap.get(id);
      const r = rMap.get(id);
      const winner = metaWinner(localMeta, remoteMeta, id);
      const meta = winner ? { ...winner.meta } : {};
      const updatedAt = Number(meta.updatedAt) || 0;
      const tomb = tombstones[id];
      const tombAt = tomb ? (Number(tomb.deletedAt) || 0) : -1;
      // 墓碑要与"仍存活那一侧"的更新时间比较，而不是与 winner.meta 比较：
      // 本地删除时，删除实体的 updatedAt 与墓碑 deletedAt 是同一时刻，用 winner 会让墓碑永远失效。
      // 用 >= 保证同一时刻的显式删除优先于存活副本。
      const remoteDeleted = tomb && tombAt >= (Number(localMeta[id] && localMeta[id].updatedAt) || 0)
        && tomb.deviceId !== syncState.deviceId;
      const localDeleted = tomb && tombAt >= (Number(remoteMeta[id] && remoteMeta[id].updatedAt) || 0);

      if (l && r) {
        out.push(winner && winner.source === 'remote' ? r : l);
      } else if (l && !r) {
        if (!remoteDeleted) {
          out.push(l);
        }
      } else if (!l && r) {
        // 墓碑仍有效，不恢复；下方统一检测出合并结果与远端不一致，会推送删除
        if (!localDeleted) {
          out.push(r);
        }
      }

      if (out.some((item) => item.id === id)) {
        mergedMeta[id] = {
          kind,
          updatedAt: updatedAt || Date.now(),
          updatedBy: meta.updatedBy || syncState.deviceId,
          order: Number(meta.order) || 0,
          fingerprint: fingerprint(out.find((item) => item.id === id)),
        };
      }
    });
    return sortByOrder(out, mergedMeta);
  };

  const categories = mergeList(local.categories, remote && remote.categories, 'category', categoryFingerprint);
  const navItems = mergeList(local.navItems, remote && remote.navItems, 'nav', navFingerprint);

  // 设置选项不参与同步：各设备保留本地值，旧快照里的 settings / __settings__ 均忽略。

  // 墓碑清理：超过 30 天且远端快照已确认存在该墓碑，才允许移除
  const remoteTombMap = new Map(((remote && remote.tombstones) || []).map((t) => [t.id, t]));
  let epochChanged = false;
  Object.keys(tombstones).forEach((id) => {
    const tomb = tombstones[id];
    if (Date.now() - (Number(tomb.deletedAt) || 0) > TOMBSTONE_TTL && remoteTombMap.has(id)) {
      delete tombstones[id];
      delete mergedMeta[id];
      epochChanged = true;
    }
  });

  const mergedTombstones = Object.values(tombstones);
  const pushRequired = !remote
    || listSignature(categories, mergedMeta, categoryFingerprint)
      !== listSignature(remote.categories, remoteMeta, categoryFingerprint)
    || listSignature(navItems, mergedMeta, navFingerprint)
      !== listSignature(remote.navItems, remoteMeta, navFingerprint)
    || tombstoneSignature(mergedTombstones) !== tombstoneSignature(remote.tombstones);

  return {
    categories,
    navItems,
    meta: mergedMeta,
    tombstones: mergedTombstones,
    pushRequired,
    epochChanged,
    remoteChanged: Boolean(remote && remote.revision !== syncState.lastSyncedRevision),
  };
}

export async function getSyncStatus() {
  const [syncSettings, syncState] = await Promise.all([loadSyncSettings(), loadSyncState()]);
  return {
    enabled: syncSettings.enabled,
    gistId: syncSettings.gistId,
    intervalMinutes: syncSettings.intervalMinutes,
    lastSyncAt: syncState.lastSyncAt,
    lastError: syncState.lastError,
    dirty: syncState.dirty,
    revision: syncState.revision,
  };
}

// 快照成功提交到 Gist 后，统一把本地同步状态收敛到"已同步"：
// 这些字段在首次创建、覆盖远端、常规推送三处完全一致，抽出来避免漏改导致状态漂移。
function commitSnapshot(state, snapshot, { revision, etag, syncEpoch } = {}) {
  const next = { ...state };
  next.revision = revision != null ? revision : snapshot.revision;
  next.lastSyncedRevision = next.revision;
  next.lastSyncAt = Date.now();
  next.lastError = '';
  next.dirty = false;
  next.etag = etag || '';
  next.syncEpoch = syncEpoch != null ? syncEpoch : (Number(state.syncEpoch) || 1);
  next.entities = Object.fromEntries(
    Object.entries(snapshot.meta || {}).filter(([key]) => key !== LEGACY_SETTINGS_KEY),
  );
  next.tombstones = Object.fromEntries(snapshot.tombstones.map((t) => [t.id, t]));
  return next;
}

// 首次配置或切换 Gist：mode = 'local'（本地覆盖远端）| 'remote'（远端覆盖本地）
export async function setupGist({ token, gistId, mode = 'local' } = {}) {
  const syncSettings = await loadSyncSettings();
  const finalToken = String(token || syncSettings.token || '').trim();
  const finalGistId = String(gistId || syncSettings.gistId || '').trim();
  if (!finalToken) throw apiError(400, '请先填写 GitHub Token');

  const local = await loadState();
  const state = await loadSyncState();

  if (!finalGistId) {
    const snapshot = buildSnapshot(local.categories, local.navItems, state, { revision: 1 });
    const created = await createGist(finalToken, snapshot);
    await saveSyncSettings({ ...syncSettings, token: finalToken, gistId: created.id, enabled: true });
    const next = commitSnapshot(await loadSyncState(), snapshot, { revision: 1, etag: created.etag });
    await saveSyncState(next);
    return { ok: true, gistId: created.id };
  }

  const pulled = await getGist(finalGistId, finalToken);
  if (!pulled.snapshot) {
    const snapshot = buildSnapshot(local.categories, local.navItems, state, { revision: 1 });
    const newEtag = await patchGist(finalGistId, finalToken, snapshot);
    await saveSyncSettings({ ...syncSettings, token: finalToken, gistId: finalGistId, enabled: true });
    const next = commitSnapshot(await loadSyncState(), snapshot, {
      revision: 1, etag: newEtag || pulled.etag,
    });
    await saveSyncState(next);
    return { ok: true, gistId: finalGistId };
  }

  if (mode === 'remote') {
    const merged = mergeSnapshots(local, pulled.snapshot, state);
    const committed = commitSnapshot(state, {
      meta: merged.meta,
      tombstones: merged.tombstones,
    }, { revision: pulled.snapshot.revision, etag: pulled.etag });
    await writeRemoteData({
      categories: merged.categories,
      navItems: merged.navItems,
      syncState: committed,
    });
  } else {
    const snapshot = buildSnapshot(local.categories, local.navItems, state, {
      revision: (Number(pulled.snapshot.revision) || 0) + 1,
    });
    const newEtag = await patchGist(finalGistId, finalToken, snapshot);
    const next = commitSnapshot(await loadSyncState(), snapshot, { etag: newEtag || pulled.etag });
    await saveSyncState(next);
  }
  await saveSyncSettings({ ...syncSettings, token: finalToken, gistId: finalGistId, enabled: true });
  return { ok: true, gistId: finalGistId };
}

export async function syncNow() {
  const syncSettings = await loadSyncSettings();
  if (!syncSettings.enabled || !syncSettings.token || !syncSettings.gistId) {
    return { ok: false, code: 'disabled', message: '同步未启用或未配置' };
  }
  let state = await loadSyncState();
  if (state.applyingRemote || (Number(state.lockUntil) || 0) > Date.now()) {
    return { ok: false, code: 'busy', message: '同步正在进行中' };
  }
  state.lockUntil = Date.now() + LOCK_MS;
  await saveSyncState(state);

  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const local = await loadState();
      state = await loadSyncState();
      // 带 ETag 条件请求：仅当本地无待推送改动时才可跳过，否则本地改动会永远推不上去。
      const etag = state.dirty ? '' : (state.etag || '');
      const pulled = await getGist(syncSettings.gistId, syncSettings.token, etag);
      if (pulled.status === 304) {
        const current = await loadSyncState();
        current.lastSyncAt = Date.now();
        current.lastError = '';
        current.lockUntil = 0;
        await saveSyncState(current);
        return { ok: true, pushed: false, cached: true };
      }
      const remote = pulled.snapshot;
      const merged = mergeSnapshots(local, remote, state);
      const baseRevision = Math.max(Number(state.revision) || 0, Number(remote && remote.revision) || 0);
      const nextState = {
        ...state,
        entities: merged.meta,
        tombstones: Object.fromEntries(merged.tombstones.map((t) => [t.id, t])),
        syncEpoch: (Number(state.syncEpoch) || 1) + (merged.epochChanged ? 1 : 0),
        revision: baseRevision,
        lastSyncedRevision: remote ? Number(remote.revision) || 0 : state.lastSyncedRevision,
        etag: pulled.etag,
        lastSyncAt: Date.now(),
        lastError: '',
        lockUntil: state.lockUntil,
      };
      await writeRemoteData({
        categories: merged.categories,
        navItems: merged.navItems,
        syncState: nextState,
      });

      if (!merged.pushRequired && remote) {
        nextState.dirty = false;
        await saveSyncState(nextState);
        return { ok: true, pushed: false };
      }

      const snapshot = buildSnapshot(
        merged.categories, merged.navItems, nextState,
        { revision: baseRevision + 1 },
      );
      try {
        const newEtag = await patchGist(syncSettings.gistId, syncSettings.token, snapshot);
        const finalState = commitSnapshot(await loadSyncState(), snapshot, { etag: newEtag || pulled.etag });
        await saveSyncState(finalState);
        return { ok: true, pushed: true };
      } catch (error) {
        if (attempt === 0 && (error.status === 409 || error.status === 412 || error.status === 422)) continue;
        throw error;
      }
    }
    return { ok: false, code: 'conflict', message: '远端在此期间变化，请重试' };
  } catch (error) {
    const current = await loadSyncState();
    current.lastError = error.message || '同步失败';
    current.lockUntil = 0;
    await saveSyncState(current);
    return { ok: false, code: error.code || 'api', message: current.lastError };
  } finally {
    const current = await loadSyncState();
    if (current.lockUntil) {
      current.lockUntil = 0;
      await saveSyncState(current);
    }
  }
}
