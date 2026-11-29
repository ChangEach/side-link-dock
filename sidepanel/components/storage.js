const KEYS = {
  categories: 'categories',
  navItems: 'navItems',
  settings: 'settings',
  schemaVersion: 'schemaVersion',
  bookmarkPath: 'bookmarkPath',
  expanded: 'expanded',
};

// v1：只存自定义项，内置项来自 default-nav.json（只读）
// v2：内置数据物化到 storage，全部项均可增删改
const SCHEMA_VERSION = 2;

export const DEFAULT_BOOKMARK_POSITION = 'first';

const DEFAULT_SETTINGS = { enableUrlDirect: true, iconSize: 36, rememberBookmarkPath: true, autoExpandGroups: false, bookmarkPosition: DEFAULT_BOOKMARK_POSITION, themeColor: '#0B57D0', themePresetId: 'default-blue' };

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

  return { categories, navItems, settings };
}

export async function saveAllCategories(list) {
  try {
    await chrome.storage.local.set({ [KEYS.categories]: list });
  } catch (error) {
    console.error('[storage] 保存分类失败', error);
    throw error;
  }
}

export async function saveAllNavItems(list) {
  try {
    await chrome.storage.local.set({ [KEYS.navItems]: list });
  } catch (error) {
    console.error('[storage] 保存导航项失败', error);
    throw error;
  }
}

export async function saveSettings(settings) {
  try {
    await chrome.storage.local.set({ [KEYS.settings]: settings });
  } catch (error) {
    console.error('[storage] 保存设置失败', error);
    throw error;
  }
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
    await chrome.storage.local.set({
      [KEYS.categories]: categories,
      [KEYS.navItems]: navItems,
      [KEYS.schemaVersion]: SCHEMA_VERSION,
    });
  } catch (error) {
    console.error('[storage] 恢复默认失败', error);
    throw error;
  }
  return { categories, navItems };
}

