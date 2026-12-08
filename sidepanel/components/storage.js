const KEYS = {
  categories: 'categories',
  navItems: 'navItems',
  settings: 'settings',
  schemaVersion: 'schemaVersion',
  bookmarkPath: 'bookmarkPath',
  expanded: 'expanded',
  syncSettings: 'syncSettings',
  syncState: 'syncState',
};

// v1：只存自定义项，内置项来自 default-nav.json（只读）
// v2：内置数据物化到 storage，全部项均可增删改
const SCHEMA_VERSION = 2;

export const DEFAULT_BOOKMARK_POSITION = 'last';

const DEFAULT_SETTINGS = { enableUrlDirect: true, iconSize: 36, rememberBookmarkPath: true, bookmarkPosition: DEFAULT_BOOKMARK_POSITION, themeColor: '#0B57D0', themePresetId: 'default-blue' };

export const TOMBSTONE_TTL = 30 * 24 * 60 * 60 * 1000; // 墓碑超过 30 天才可确认清理

export const DEFAULT_SYNC_SETTINGS = {
  enabled: false,
  token: '',
  gistId: '',
  intervalMinutes: 30,
};

export function defaultSyncState() {
  let deviceId = '';
  try {
    deviceId = globalThis.crypto && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : 'dev-' + Date.now() + '-' + Math.random().toString(36).slice(2);
  } catch (error) {
    deviceId = 'dev-' + Date.now();
  }
  return {
    deviceId,
    revision: 0,
    lastSyncedRevision: 0,
    syncEpoch: 1,
    dirty: false,
    applyingRemote: false,
    entities: {},
    tombstones: {},
    lastSyncAt: 0,
    lastError: '',
    etag: '',
    lockUntil: 0,
  };
}

export function ensureSyncState(value) {
  const base = defaultSyncState();
  if (!value || typeof value !== 'object') return base;
  return {
    ...base,
    ...value,
    deviceId: value.deviceId || base.deviceId,
    entities: value.entities && typeof value.entities === 'object' ? value.entities : {},
    tombstones: value.tombstones && typeof value.tombstones === 'object' ? value.tombstones : {},
  };
}

const categoryFingerprint = (item) => JSON.stringify([item.id, item.name, item.isBuiltin]);
const navFingerprint = (item) => JSON.stringify([
  item.id, item.title, item.url, item.category, item.icon || null, item.isBuiltin,
]);

async function loadDefaults() {
  try {
    const response = await fetch(chrome.runtime.getURL('data/default-nav.json'));
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const data = await response.json();
    return {
      categories: Array.isArray(data.categories) ? data.categories : [],
      navItems: Array.isArray(data.navItems) ? data.navItems : [],
    };
  } catch (error) {
    console.error('[storage] 内置数据加载失败，使用空兜底', error);
    return { categories: [], navItems: [] };
  }
}

function withBuiltin(list, flag) {
  return list.map((entry) => ({ ...entry, isBuiltin: flag }));
}

function mergeSeedAndCustom(defaults, customCategories, customNavItems) {
  const categoryMap = new Map();
  for (const category of withBuiltin(defaults.categories, true)) {
    categoryMap.set(category.id, category);
  }
  for (const category of customCategories) {
    if (!categoryMap.has(category.id)) categoryMap.set(category.id, category);
  }
  const categories = Array.from(categoryMap.values());
  const navItems = [...withBuiltin(defaults.navItems, true), ...customNavItems];
  return { categories, navItems };
}

export async function loadState() {
  const defaults = await loadDefaults();
  let stored = {};
  try {
    stored = await chrome.storage.local.get(Object.values(KEYS));
  } catch (error) {
    console.error('[storage] 读取失败，展示全量内置数据兜底', error);
  }

  let categories;
  let navItems;

  if (stored[KEYS.schemaVersion] !== SCHEMA_VERSION) {
    // 首次安装或从 v1 迁移：把种子 + 旧自定义数据整体物化到 storage。
    const customCategories = Array.isArray(stored[KEYS.categories]) ? stored[KEYS.categories] : [];
    const customNavItems = Array.isArray(stored[KEYS.navItems]) ? stored[KEYS.navItems] : [];
    ({ categories, navItems } = mergeSeedAndCustom(defaults, customCategories, customNavItems));

    if (defaults.categories.length || defaults.navItems.length) {
      try {
        await chrome.storage.local.set({
          [KEYS.categories]: categories,
          [KEYS.navItems]: navItems,
          [KEYS.schemaVersion]: SCHEMA_VERSION,
        });
      } catch (error) {
        console.error('[storage] 物化写入失败', error);
      }
    }
  } else {
    categories = Array.isArray(stored[KEYS.categories]) ? stored[KEYS.categories] : [];
    navItems = Array.isArray(stored[KEYS.navItems]) ? stored[KEYS.navItems] : [];
  }

  let settings = { ...DEFAULT_SETTINGS };
  if (stored[KEYS.settings] && typeof stored[KEYS.settings] === 'object') {
    settings = { ...DEFAULT_SETTINGS, ...stored[KEYS.settings] };
  }
  // 兼容旧配置：autoExpandGroups 已移除，统一按「全折叠 + 记住手动展开」处理。
  // 之前开着自动展开的用户没有有效的手动展开状态，清掉旧记录确保全部折叠。
  if (stored[KEYS.settings] && stored[KEYS.settings].autoExpandGroups === true) {
    try {
      await chrome.storage.local.set({ [KEYS.expanded]: [] });
    } catch (error) {
      console.error('[storage] 清除旧展开状态失败', error);
    }
  }
  delete settings.autoExpandGroups;

  return { categories, navItems, settings };
}

// 本地写入时按 id diff 生成 LWW 元数据与墓碑；远端写回请走 writeRemoteData。
async function stampAndSave(key, kind, list, fingerprint, label) {
  try {
    const stored = await chrome.storage.local.get([key, KEYS.syncState]);
    const oldList = Array.isArray(stored[key]) ? stored[key] : [];
    const state = ensureSyncState(stored[KEYS.syncState]);
    const now = Date.now();
    const oldMap = new Map(oldList.map((item, index) => [item.id, { item, order: index }]));
    const nextIds = new Set();

    (list || []).forEach((item, index) => {
      nextIds.add(item.id);
      const prev = oldMap.get(item.id);
      const changed = !prev || prev.order !== index || fingerprint(prev.item) !== fingerprint(item);
      if (changed || !state.entities[item.id]) {
        state.entities[item.id] = { kind, updatedAt: now, updatedBy: state.deviceId, order: index };
      }
      // 本地复活：清掉该 id 的墓碑
      delete state.tombstones[item.id];
    });
    oldMap.forEach((prev, id) => {
      if (nextIds.has(id)) return;
      state.entities[id] = {
        kind, updatedAt: now, updatedBy: state.deviceId, order: prev.order, deletedAt: now,
      };
      state.tombstones[id] = { id, kind, deletedAt: now, deviceId: state.deviceId };
    });

    state.dirty = true;
    await chrome.storage.local.set({ [key]: list, [KEYS.syncState]: state });
  } catch (error) {
    console.error(`[storage] 保存${label}失败`, error);
    throw error;
  }
}

export async function saveAllCategories(list) {
  await stampAndSave(KEYS.categories, 'category', list, categoryFingerprint, '分类');
}

export async function saveAllNavItems(list) {
  await stampAndSave(KEYS.navItems, 'nav', list, navFingerprint, '导航项');
}

export async function saveSettings(settings) {
  try {
    const stored = await chrome.storage.local.get(KEYS.syncState);
    const state = ensureSyncState(stored[KEYS.syncState]);
    const prev = stored[KEYS.syncState] && stored[KEYS.syncState].entities
      ? stored[KEYS.syncState].entities.__settings__
      : null;
    const nextFingerprint = JSON.stringify(settings);
    if (!prev || prev.fingerprint !== nextFingerprint) {
      state.entities.__settings__ = {
        kind: 'setting', updatedAt: Date.now(), updatedBy: state.deviceId,
        order: 0, fingerprint: nextFingerprint,
      };
      state.dirty = true;
    }
    await chrome.storage.local.set({ [KEYS.settings]: settings, [KEYS.syncState]: state });
  } catch (error) {
    console.error('[storage] 保存设置失败', error);
    throw error;
  }
}

export async function loadSyncSettings() {
  try {
    const result = await chrome.storage.local.get(KEYS.syncSettings);
    return { ...DEFAULT_SYNC_SETTINGS, ...(result[KEYS.syncSettings] || {}) };
  } catch (error) {
    console.error('[storage] 读取同步设置失败', error);
    return { ...DEFAULT_SYNC_SETTINGS };
  }
}

export async function saveSyncSettings(settings) {
  const next = { ...DEFAULT_SYNC_SETTINGS, ...settings };
  await chrome.storage.local.set({ [KEYS.syncSettings]: next });
  return next;
}

export async function loadSyncState() {
  try {
    const result = await chrome.storage.local.get(KEYS.syncState);
    return ensureSyncState(result[KEYS.syncState]);
  } catch (error) {
    console.error('[storage] 读取同步状态失败', error);
    return defaultSyncState();
  }
}

export async function saveSyncState(state) {
  const next = ensureSyncState(state);
  await chrome.storage.local.set({ [KEYS.syncState]: next });
  return next;
}

// 远端合并结果写回：避免被 stampAndSave 当成用户本地修改
// settings 可选：Gist 同步只写分类/导航，不碰各设备本地的设置选项。
export async function writeRemoteData({ categories, navItems, settings, syncState }) {
  const state = ensureSyncState(syncState);
  state.applyingRemote = true;
  const payload = {
    [KEYS.categories]: categories,
    [KEYS.navItems]: navItems,
    [KEYS.syncState]: state,
  };
  if (settings !== undefined) payload[KEYS.settings] = settings;
  await chrome.storage.local.set(payload);
  state.applyingRemote = false;
  await chrome.storage.local.set({ [KEYS.syncState]: state });
  return state;
}

export async function loadBookmarkPath() {
  try {
    const result = await chrome.storage.local.get(KEYS.bookmarkPath);
    const path = result[KEYS.bookmarkPath];
    return Array.isArray(path) ? path : [];
  } catch (error) {
    console.error('[storage] 读取书签路径失败', error);
    return [];
  }
}

export async function saveBookmarkPath(path) {
  try {
    await chrome.storage.local.set({ [KEYS.bookmarkPath]: path });
  } catch (error) {
    console.error('[storage] 保存书签路径失败', error);
  }
}

export async function loadExpanded() {
  try {
    const result = await chrome.storage.local.get(KEYS.expanded);
    const list = result[KEYS.expanded];
    return new Set(Array.isArray(list) ? list : []);
  } catch (error) {
    console.error('[storage] 读取展开状态失败', error);
    return new Set();
  }
}

export async function saveExpanded(expandedSet) {
  try {
    await chrome.storage.local.set({ [KEYS.expanded]: Array.from(expandedSet) });
  } catch (error) {
    console.error('[storage] 保存展开状态失败', error);
  }
}

export async function resetToDefaults() {
  const defaults = await loadDefaults();
  const categories = withBuiltin(defaults.categories, true);
  const navItems = withBuiltin(defaults.navItems, true);
  try {
    await chrome.storage.local.set({ [KEYS.schemaVersion]: SCHEMA_VERSION });
    await saveAllCategories(categories);
    await saveAllNavItems(navItems);
  } catch (error) {
    console.error('[storage] 恢复默认失败', error);
    throw error;
  }
  return { categories, navItems };
}

