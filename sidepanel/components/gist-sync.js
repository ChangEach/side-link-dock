// Gist 同步引擎：把扩展自身数据（分类 / 导航 / 设置）作为 JSON 快照存到私有 Gist。
// 冲突策略：LWW（updatedAt，平局用 updatedBy）+ tombstone（删除不复活）。
// 不上传图标 Blob、书签路径、展开状态。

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
const SETTING_KEY = '__settings__';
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

export function buildSnapshot(categories, navItems, settings, syncState, overrides = {}) {
  const meta = { ...(syncState.entities || {}) };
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
  if (!meta.__settings__) {
    meta.__settings__ = {
      kind: 'setting', updatedAt: now, updatedBy: deviceId, order: 0,
      fingerprint: JSON.stringify(settings),
    };
  }
  return {
    format: 1,
    schemaVersion: 2,
    revision: Number(overrides.revision != null ? overrides.revision : syncState.revision) || 0,
    syncEpoch: Number(syncState.syncEpoch) || 1,
    updatedAt: now,
    deviceId,
    categories,
    navItems,
    settings,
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
  await apiRequest(`/gists/${gistId}`, token, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      description: 'Side Link Dock sync',
      files: { [FILE_NAME]: { content: JSON.stringify(snapshot) } },
    }),
  });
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
  return data.id;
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

// 纯函数：合并本地与远端快照，返回待写回的数据和是否需要推送。
export function mergeSnapshots(local, remote, syncState) {
  const localMeta = (syncState && syncState.entities) || {};
  const remoteMeta = (remote && remote.meta) || {};
  const mergedMeta = { ...localMeta };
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

  let pushRequired = false;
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
      const tombWins = tomb && (Number(tomb.deletedAt) || 0) > updatedAt;

      if (l && r) {
        if (winner && winner.source === 'remote') {
          out.push(r);
        } else {
          out.push(l);
          pushRequired = true;
        }
      } else if (l && !r) {
        if (tombWins && tomb.deviceId !== syncState.deviceId) {
          // 远端明确删除过，本地旧副本让位
        } else {
          out.push(l);
          pushRequired = true;
        }
      } else if (!l && r) {
        if (tombWins) {
          // 墓碑仍有效，不恢复
        } else {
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

  const categories = mergeList(local.categories, remote && remote.categories, 'category',
    (item) => JSON.stringify([item.id, item.name, item.isBuiltin]));
  const navItems = mergeList(local.navItems, remote && remote.navItems, 'nav',
    (item) => JSON.stringify([item.id, item.title, item.url, item.category, item.icon || null, item.isBuiltin]));

  const settingWinner = metaWinner(localMeta, remoteMeta, SETTING_KEY);
  let settings = local.settings;
  if (settingWinner && settingWinner.source === 'remote' && remote && remote.settings) {
    // 合并默认值，避免远端旧快照缺字段导致设置面板异常
    settings = { ...local.settings, ...remote.settings };
  } else {
    pushRequired = true;
  }
  mergedMeta[SETTING_KEY] = {
    kind: 'setting',
    updatedAt: Number(settingWinner && settingWinner.meta.updatedAt) || Date.now(),
    updatedBy: (settingWinner && settingWinner.meta.updatedBy) || syncState.deviceId,
    order: 0,
    fingerprint: JSON.stringify(settings),
  };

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

  return {
    categories,
    navItems,
    settings,
    meta: mergedMeta,
    tombstones: Object.values(tombstones),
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

// 首次配置或切换 Gist：mode = 'local'（本地覆盖远端）| 'remote'（远端覆盖本地）
export async function setupGist({ token, gistId, mode = 'local' } = {}) {
  const syncSettings = await loadSyncSettings();
  const finalToken = String(token || syncSettings.token || '').trim();
  const finalGistId = String(gistId || syncSettings.gistId || '').trim();
  if (!finalToken) throw apiError(400, '请先填写 GitHub Token');

  const local = await loadState();
  const state = await loadSyncState();

  if (!finalGistId) {
    const snapshot = buildSnapshot(local.categories, local.navItems, local.settings, state, { revision: 1 });
    const createdId = await createGist(finalToken, snapshot);
    await saveSyncSettings({ ...syncSettings, token: finalToken, gistId: createdId, enabled: true });
    const next = await loadSyncState();
    next.revision = 1;
    next.lastSyncedRevision = 1;
    next.lastSyncAt = Date.now();
    next.lastError = '';
    next.dirty = false;
    next.entities = snapshot.meta;
    next.tombstones = Object.fromEntries(snapshot.tombstones.map((t) => [t.id, t]));
    await saveSyncState(next);
    return { ok: true, gistId: createdId };
  }

  const pulled = await getGist(finalGistId, finalToken);
  if (!pulled.snapshot) {
    const snapshot = buildSnapshot(local.categories, local.navItems, local.settings, state, { revision: 1 });
    await patchGist(finalGistId, finalToken, snapshot);
    await saveSyncSettings({ ...syncSettings, token: finalToken, gistId: finalGistId, enabled: true });
    const next = await loadSyncState();
    next.revision = 1;
    next.lastSyncedRevision = 1;
    next.lastSyncAt = Date.now();
    next.lastError = '';
    next.dirty = false;
    next.etag = pulled.etag;
    next.entities = snapshot.meta;
    next.tombstones = Object.fromEntries(snapshot.tombstones.map((t) => [t.id, t]));
    await saveSyncState(next);
    return { ok: true, gistId: finalGistId };
  }

  if (mode === 'remote') {
    const merged = mergeSnapshots(local, pulled.snapshot, state);
    await writeRemoteData({
      categories: merged.categories,
      navItems: merged.navItems,
      settings: merged.settings,
      syncState: {
        ...state,
        entities: merged.meta,
        tombstones: Object.fromEntries(merged.tombstones.map((t) => [t.id, t])),
        revision: pulled.snapshot.revision,
        lastSyncedRevision: pulled.snapshot.revision,
        etag: pulled.etag,
        lastSyncAt: Date.now(),
        lastError: '',
        dirty: false,
      },
    });
  } else {
    const snapshot = buildSnapshot(local.categories, local.navItems, local.settings, state, {
      revision: (Number(pulled.snapshot.revision) || 0) + 1,
    });
    await patchGist(finalGistId, finalToken, snapshot);
    const next = await loadSyncState();
    next.revision = snapshot.revision;
    next.lastSyncedRevision = snapshot.revision;
    next.etag = pulled.etag;
    next.lastSyncAt = Date.now();
    next.lastError = '';
    next.dirty = false;
    next.entities = snapshot.meta;
    next.tombstones = Object.fromEntries(snapshot.tombstones.map((t) => [t.id, t]));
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
      const pulled = await getGist(syncSettings.gistId, syncSettings.token);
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
        settings: merged.settings,
        syncState: nextState,
      });

      if (!merged.pushRequired && remote) {
        nextState.dirty = false;
        await saveSyncState(nextState);
        return { ok: true, pushed: false };
      }

      const snapshot = buildSnapshot(
        merged.categories, merged.navItems, merged.settings, nextState,
        { revision: baseRevision + 1 },
      );
      try {
        await patchGist(syncSettings.gistId, syncSettings.token, snapshot);
        const finalState = await loadSyncState();
        finalState.revision = snapshot.revision;
        finalState.lastSyncedRevision = snapshot.revision;
        finalState.dirty = false;
        finalState.lastSyncAt = Date.now();
        finalState.lastError = '';
        finalState.entities = snapshot.meta;
        finalState.tombstones = Object.fromEntries(snapshot.tombstones.map((t) => [t.id, t]));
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
