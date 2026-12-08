import { uid, normalizeUrl, looksLikeUrl, debounce, matchesQuery } from './components/utils.js';
import {
  loadState,
  saveAllCategories,
  saveAllNavItems,
  saveSettings,
  resetToDefaults,
  loadBookmarkPath,
  saveBookmarkPath,
  loadExpanded,
  saveExpanded,
  loadSyncSettings,
  loadSyncState,
  DEFAULT_BOOKMARK_POSITION,
} from './components/storage.js';
import { getLetterStyle, firstLetter, resolveIcon } from './components/favicon.js';
import { observeIcons, upgradeIconsForHost } from './components/icon-observer.js';
import { storeUpload, resolveUpload, preloadUploads, deleteUpload } from './components/uploaded-icons.js';
import { fetchHighResUrl, preloadHighRes, hydrateFromStorage, batchFetchHighRes, peekHighResUrl, peekHighResPolarity, getCachedHighResUrl, isHighResCached } from './components/highres-icon.js';
import { applyThemeColor, PRESET_COLORS, DEFAULT_THEME_COLOR, normalizeColor, hslToHex, hexToHue, swatchPair } from './components/theme-color.js';
import { reorderCategories, moveNavItem, insertNavItem } from './components/reorder.js';
import {
  BOOKMARKS_CATEGORY_ID,
  loadBookmarkTree,
  resolveFolder,
  flattenBookmarks,
  toRenderItems,
} from './components/bookmarks.js';

const ICON_SIZES = [
  // 小号格子 46：列数临界视口约 368px，实际使用 Edge/Chrome 均可排 6 列。
  // （48px 时临界 380px 会让 Chrome 掉到 5 列；44px 更保守但格子偏紧）。
  // 图标本身仍是 24px。
  { value: 24, label: '小', cell: 46, letter: 14, titleFont: 10 },
  { value: 36, label: '中', cell: 52, letter: 20, titleFont: 12 },
  { value: 48, label: '大', cell: 64, letter: 26, titleFont: 12 },
];
const DEFAULT_ICON_SIZE = 36;

function applyIconSize(size) {
  const preset = ICON_SIZES.find((s) => s.value === size) || ICON_SIZES.find((s) => s.value === DEFAULT_ICON_SIZE);
  const root = document.documentElement.style;
  root.setProperty('--icon-size', preset.value + 'px');
  root.setProperty('--icon-cell', preset.cell + 'px');
  root.setProperty('--icon-letter', preset.letter + 'px');
  // 标题字号随尺寸变化：小号用 11px，配合更宽格子容纳 6 个汉字
  root.setProperty('--nav-title-font', preset.titleFont + 'px');
}

const state = {
  categories: [],
  navItems: [],
  settings: { enableUrlDirect: true, iconSize: DEFAULT_ICON_SIZE, rememberBookmarkPath: true, bookmarkPosition: DEFAULT_BOOKMARK_POSITION, themeColor: DEFAULT_THEME_COLOR, themePresetId: 'default-blue' },
  searchQuery: '',
  searchSelection: -1,  // 搜索结果键盘选中序号
  expanded: new Set(),   // 用户主动展开的分类 id；默认为空即全部折叠
  view: 'browse',
  settingsOpen: false,
  huePickerOpen: false, // 取色器浮层是否展开
  shortcut: 'Alt+N',       // 唤起边栏的快捷键（从 chrome.commands 读取）
  addPageShortcut: 'Alt+Shift+N', // 添加当前页的快捷键
  isDark: false,        // 浏览器当前明暗（matchMedia 读取）
  bookmarkTree: null,   // 浏览器书签树（只读）
  bookmarkPath: [],     // 当前下钻路径（文件夹 id 数组）
  syncSettings: { enabled: false, token: '', gistId: '', intervalMinutes: 30 },
  syncStatus: { lastSyncAt: 0, lastError: '', dirty: false, revision: 0 },
};

const el = {
  searchInput: document.getElementById('search-input'),
  clearSearch: document.getElementById('clear-search'),
  addCurrentBtn: document.getElementById('add-current-btn'),
  settingsBtn: document.getElementById('settings-btn'),
  viewRoot: document.getElementById('view-root'),
  settingsPanel: document.getElementById('settings-panel'),
  menuRoot: document.getElementById('menu-root'),
  modalRoot: document.getElementById('modal-root'),
  toastRoot: document.getElementById('toast-root'),
};

// 拖拽会话：type 区分分类/导航/书签，dragId 为源 id；落点由 dragover 实时计算。
// bookmark：从书签链接拖出时暂存 {title, url}，供 drop 时新建导航项（书签本身只读）。
const dragSession = { type: null, dragId: null, bookmark: null, targetId: null, targetCategory: null, position: 'before', slotKey: null };

// 分组拖拽的自定义拖影元素：紧凑小标签，用完即销毁
let dragGhostLabel = null;

// 落点签名，用于去重：同一落点不重复重排+动画
function slotSignature(type, targetId, targetCategory, position) {
  return `${type}|${targetId || ''}|${targetCategory || ''}|${position}`;
}

// 几何快照：dragstart 时冻结所有图标/分类的坐标。dragover 只基于这份不变的
// 快照判断落点，绝不读取被空位实时改动的布局，从根上切断反馈震荡。
const dragGeometry = { grids: [], sections: [] };

function captureDragGeometry() {
  dragGeometry.grids = Array.from(el.viewRoot.querySelectorAll('.nav-grid[data-drop-category]')).map((node) => ({
    node,
    category: node.dataset.dropCategory,
    rect: node.getBoundingClientRect(),
    items: Array.from(node.querySelectorAll('.nav-item[data-id]')).map((item) => ({
      id: item.dataset.id,
      rect: item.getBoundingClientRect(),
    })),
  }));
  dragGeometry.sections = Array.from(el.viewRoot.querySelectorAll('.category[data-category]')).map((node) => ({
    node,
    id: node.dataset.category,
    rect: node.getBoundingClientRect(),
    // 分组拖拽抓的是标题栏，position 判定必须以标题栏中线为界。
    // 用整个 section（含图标网格，200px+）的中线会导致鼠标在标题栏时恒判 before。
    headerRect: (node.querySelector('.category-header') || node).getBoundingClientRect(),
  }));
}

// 用鼠标坐标在冻结快照上命中：返回所在分类、网格、最近的图标
function hitTestFromSnapshot(x, y) {
  let section = null;
  for (const s of dragGeometry.sections) {
    if (x >= s.rect.left && x <= s.rect.right && y >= s.rect.top && y <= s.rect.bottom) {
      section = s;
      break;
    }
  }
  let grid = null;
  let item = null;
  let bestDist = Infinity;
  for (const g of dragGeometry.grids) {
    // 容差收紧：分类间距仅 14px，±16px 的 y 容差会嗅到相邻分类的图标区域，
    // 导致空位落入错误分类；用 6px/8px 小幅容差即可覆盖网格边缘又不跨界。
    if (y < g.rect.top - 6 || y > g.rect.bottom + 6) continue;
    if (x < g.rect.left - 8 || x > g.rect.right + 8) continue;
    if (!g.items.length) continue;

    // 先按行锁定，再在同一行内找最近图标。
    // 最后一排的空白格没有图标节点，直接取"全网格最近图标"时，鼠标会被
    // 上一行同列的图标吸走，空位落到上一行。行距相等时偏好下一行，避免偏上。
    const rows = new Map();
    for (const candidate of g.items) {
      const key = Math.round(candidate.rect.top);
      let row = rows.get(key);
      if (!row) {
        row = { top: candidate.rect.top, bottom: candidate.rect.bottom, items: [] };
        rows.set(key, row);
      }
      row.top = Math.min(row.top, candidate.rect.top);
      row.bottom = Math.max(row.bottom, candidate.rect.bottom);
      row.items.push(candidate);
    }
    let row = null;
    let rowGap = Infinity;
    for (const candidateRow of rows.values()) {
      const gap = y < candidateRow.top ? candidateRow.top - y
        : y > candidateRow.bottom ? y - candidateRow.bottom : 0;
      if (gap < rowGap - 0.5 || (Math.abs(gap - rowGap) <= 0.5 && row && candidateRow.top > row.top)) {
        rowGap = gap;
        row = candidateRow;
      }
    }
    if (!row) continue;
    for (const candidate of row.items) {
      const cx = candidate.rect.left + candidate.rect.width / 2;
      const cy = candidate.rect.top + candidate.rect.height / 2;
      const dist = (x - cx) ** 2 + (y - cy) ** 2;
      if (dist < bestDist) { bestDist = dist; grid = g; item = candidate; }
    }
  }
  return { section, grid, item };
}

// 导航拖拽的插入空位（单例，复用），插到 Grid 中腾出真实空间。
const dropSlot = document.createElement('div');
dropSlot.className = 'drop-slot';
dropSlot.setAttribute('aria-hidden', 'true');

function escapeHtml(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function toast(message, duration = 2200) {
  const node = document.createElement('div');
  node.className = 'toast';
  node.textContent = message;
  el.toastRoot.appendChild(node);
  setTimeout(() => node.remove(), duration);
}

function toastWithAction(message, actionLabel, onAction, duration = 7000) {
  const node = document.createElement('div');
  node.className = 'toast';
  const text = document.createTextNode(message + ' ');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'toast-action';
  button.textContent = actionLabel;
  button.addEventListener('click', async () => {
    node.remove();
    await onAction();
  });
  node.append(text, button);
  el.toastRoot.appendChild(node);
  setTimeout(() => node.remove(), duration);
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function captureSnapshot() {
  const snapshot = {
    categories: structuredClone(state.categories),
    navItems: structuredClone(state.navItems),
    settings: structuredClone(state.settings),
    uploads: {},
  };
  const ids = [...new Set(state.navItems
    .filter((item) => item.icon && item.icon.type === 'upload' && item.icon.value)
    .map((item) => item.icon.value))];
  for (const id of ids) {
    try {
      const url = await resolveUpload(id);
      if (!url) continue;
      const blob = await (await fetch(url)).blob();
      snapshot.uploads[id] = await blobToDataUrl(blob);
    } catch (error) {
      // 单个图标读取失败不影响整体快照
    }
  }
  return snapshot;
}

async function restoreSnapshot(snapshot) {
  for (const [id, dataUrl] of Object.entries(snapshot.uploads || {})) {
    try {
      if (!(await resolveUpload(id))) {
        await storeUpload(id, await (await fetch(dataUrl)).blob());
      }
    } catch (error) {
      // 图标恢复失败时仍恢复数据，渲染会回退首字母
    }
  }
  state.categories = snapshot.categories;
  state.navItems = snapshot.navItems;
  state.settings = snapshot.settings;
  await Promise.all([
    saveAllCategories(state.categories),
    saveAllNavItems(state.navItems),
    saveSettings(state.settings),
  ]);
  await refresh();
  toast('已撤销');
}

// 把当前网页送进添加表单。title/url 来自当前标签页或快捷键消息。
async function addCurrentPage(payload) {
  const url = normalizeUrl(payload && payload.url);
  if (!url) { toast('当前页面网址不可用'); return; }
  if (state.settingsOpen) closeSettings();
  closeMenu();
  openItemForm(null, null, { title: payload.title || '', url });
}

function iconHost(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch (error) { return ''; }
}

function iconMarkup(item) {
  const letter = firstLetter(item.title);
  const style = getLetterStyle(item.title);
  const icon = resolveIcon(item);
  // auto 类型项标记 host，供后台获取完成后增量回填
  const hostAttr = !(item.icon && item.icon.type !== 'auto') && item.url
    ? ` data-icon-host="${escapeHtml(iconHost(item.url))}"` : '';
  // 纯色 SVG 极性标记：CSS 按主题对不匹配字形反色（见 style.css .icon-mono-*）
  const polarityAttr = icon.polarity ? ` data-icon-polarity="${icon.polarity}"` : '';
  return `
    <div class="nav-icon">
      <div class="nav-letter" data-icon-url="${escapeHtml(icon.url)}"${hostAttr}${polarityAttr} style="${style.vars}">${escapeHtml(letter)}</div>
    </div>`;
}

function itemMarkup(item, index) {
  const draggable = state.view === 'browse';
  return `
    <button type="button" class="nav-item" data-index="${index}" data-id="${escapeHtml(item.id)}" title="${escapeHtml(item.title)}" ${draggable ? 'draggable="true"' : ''}>
      ${iconMarkup(item)}
      <span class="nav-title">${escapeHtml(item.title)}</span>
    </button>`;
}

function addCardMarkup(categoryId, index) {
  return `
    <button type="button" class="nav-item add-card" data-add-category="${escapeHtml(categoryId)}" data-index="${index}" title="添加导航">
      <div class="nav-icon">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
          <line x1="12" y1="5" x2="12" y2="19" stroke-linecap="round"/>
          <line x1="5" y1="12" x2="19" y2="12" stroke-linecap="round"/>
        </svg>
      </div>
      <span class="nav-title">添加</span>
    </button>`;
}

// ===== 我的书签（只读虚拟分类）辅助 =====

// 按设置决定是否持久化下钻路径
function persistBookmarkPath() {
  if (state.settings.rememberBookmarkPath) saveBookmarkPath(state.bookmarkPath);
}

// 当前下钻层的渲染项 + 面包屑标题；路径失效时回退到根
function currentBookmarkFolder() {
  if (!state.bookmarkTree) return { children: [], titles: [] };
  const resolved = resolveFolder(state.bookmarkTree, state.bookmarkPath);
  if (resolved) return resolved;
  state.bookmarkPath = [];
  return resolveFolder(state.bookmarkTree, []);
}

function folderIconMarkup() {
  return `
    <div class="nav-icon nav-icon-folder">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
        <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" stroke-linejoin="round"/>
      </svg>
    </div>`;
}

function bookmarkItemMarkup(item) {
  if (item.isFolder) {
    return `
      <button type="button" class="nav-item bookmark-folder" data-bookmark-folder="${escapeHtml(item.id)}" title="${escapeHtml(item.title)}">
        ${folderIconMarkup()}
        <span class="nav-title">${escapeHtml(item.title)}</span>
      </button>`;
  }
  const letter = firstLetter(item.title);
  const style = getLetterStyle(item.title);
  const icon = resolveIcon(item);
  const polarityAttr = icon.polarity ? ` data-icon-polarity="${icon.polarity}"` : '';
  return `
    <button type="button" class="nav-item bookmark-link" data-bookmark-id="${escapeHtml(item.id)}" title="${escapeHtml(item.title)}" ${state.view === 'browse' ? 'draggable="true"' : ''}>
      <div class="nav-icon">
        <div class="nav-letter" data-icon-url="${escapeHtml(icon.url)}" data-icon-host="${escapeHtml(iconHost(item.url))}"${polarityAttr} style="${style.vars}">${escapeHtml(letter)}</div>
      </div>
      <span class="nav-title">${escapeHtml(item.title)}</span>
    </button>`;
}

// 面包屑 HTML：点击某级跳回该层；最后一级不可点
function breadcrumbMarkup(titles) {
  // 注意：外层 category-header 是 <button>，HTML 不允许 button 套 button，
  // 内层必须用 span 模拟可点击项，否则会被解析器丢弃。
  const parts = ['<span class="crumbs-root" data-bookmark-crumb="0" role="button">我的书签</span>'];
  titles.forEach((title, index) => {
    parts.push('<span class="crumbs-sep">/</span>');
    const isLast = index === titles.length - 1;
    if (isLast) {
      parts.push(`<span class="crumbs-current" title="${escapeHtml(title)}">${escapeHtml(title)}</span>`);
    } else {
      parts.push(`<span class="crumbs-node" data-bookmark-crumb="${index + 1}" role="button" title="${escapeHtml(title)}">${escapeHtml(title)}</span>`);
    }
  });
  return parts.join('');
}

function renderBrowse() {
  const { categories, navItems } = state;
  const visibleItems = navItems;
  const parts = [];
  const bookmarkHtml = [];

  for (const category of categories) {
    const items = visibleItems.filter((item) => item.category === category.id);
    const isOpen = state.expanded.has(category.id);
    parts.push(`
      <section class="category ${isOpen ? '' : 'collapsed'}" data-category="${escapeHtml(category.id)}">
        <div class="category-heading">
          <button type="button" class="category-header" data-toggle-category="${escapeHtml(category.id)}" data-category="${escapeHtml(category.id)}" draggable="true">
            <svg class="category-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
              <path d="M6 9L12 15L18 9" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
            <span>${escapeHtml(category.name)}</span>
            <span class="category-count">${items.length}</span>
          </button>
          <button type="button" class="category-batch-btn" data-batch-category="${escapeHtml(category.id)}" title="批量获取图标" aria-label="批量获取本组图标">${REFRESH_SVG}</button>
        </div>
        <div class="nav-grid" data-drop-category="${escapeHtml(category.id)}">
          ${items.map((item) => itemMarkup(item, navItems.indexOf(item))).join('')}
          ${addCardMarkup(category.id, items.length)}
        </div>
      </section>`);
  }

  // 我的书签：只读虚拟分类，标题行内嵌面包屑，网格显示当前下钻层
  // 先收集到 bookmarkHtml，稍后按 bookmarkPosition 设置插到队首或队尾
  if (state.bookmarkTree) {
    const folder = currentBookmarkFolder();
    const bookmarkItems = toRenderItems(folder.children);
    const isOpen = state.expanded.has(BOOKMARKS_CATEGORY_ID);
    bookmarkHtml.push(`
      <section class="category category-bookmarks ${isOpen ? '' : 'collapsed'}">
        <div class="category-heading">
          <button type="button" class="category-header" data-toggle-category="${BOOKMARKS_CATEGORY_ID}">
            <svg class="category-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true">
              <path d="M6 9L12 15L18 9" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
            <span class="bookmark-breadcrumb">${breadcrumbMarkup(folder.titles)}</span>
            <span class="category-count">${bookmarkItems.length}</span>
          </button>
          <button type="button" class="category-batch-btn" data-batch-bookmarks title="批量获取图标" aria-label="批量获取本文件夹图标">${REFRESH_SVG}</button>
        </div>
        <div class="nav-grid">
          ${bookmarkItems.length
            ? bookmarkItems.map(bookmarkItemMarkup).join('')
            : '<div class="bookmark-empty">此文件夹为空</div>'}
        </div>
      </section>`);
  }

  // 「新建分类」已移到顶栏；列表里只放真实分类与书签虚拟分类
  const bm = bookmarkHtml.join('');
  const finalParts = state.settings.bookmarkPosition === 'last'
    ? [...parts, bm]
    : [bm, ...parts];

  el.viewRoot.innerHTML = finalParts.join('');
  observeIcons(el.viewRoot);
}

// 搜索结果按分组聚合：普通导航按分类名，书签按完整路径（方案A：同一网址多份各算一条）
function applySearchSelection() {
  const nodes = el.viewRoot.querySelectorAll('.nav-grid .nav-item');
  nodes.forEach((node, index) => {
    node.classList.toggle('keyboard-selected', index === state.searchSelection);
  });
  const selected = nodes[state.searchSelection];
  if (selected) selected.scrollIntoView({ block: 'nearest' });
}

function renderSearch() {
  const query = state.searchQuery.trim();
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const showDirect = state.settings.enableUrlDirect && looksLikeUrl(query);
  const directUrl = showDirect ? normalizeUrl(query) : '';

  // groupKey -> { label, items:[{kind, data}] }
  const groups = new Map();
  const categoryName = (id) => {
    const cat = state.categories.find((c) => c.id === id);
    return cat ? cat.name : id;
  };

  // 普通导航项
  for (const item of state.navItems) {
    if (!matchesQuery(item, tokens)) continue;
    const label = categoryName(item.category);
    if (!groups.has(label)) groups.set(label, { label, items: [] });
    groups.get(label).items.push({ kind: 'nav', data: item });
  }

  // 书签（全局、不受下钻位置影响）
  if (state.bookmarkTree) {
    for (const bm of flattenBookmarks(state.bookmarkTree)) {
      if (!matchesQuery(bm, tokens)) continue;
      const label = ['我的书签', ...bm.pathTitles].join(' / ');
      if (!groups.has(label)) groups.set(label, { label, items: [] });
      groups.get(label).items.push({ kind: 'bookmark', data: bm });
    }
  }

  let content = '';
  if (groups.size) {
    const parts = [];
    for (const group of groups.values()) {
      const grid = group.items.map((entry) => {
        if (entry.kind === 'nav') return itemMarkup(entry.data, state.navItems.indexOf(entry.data));
        return bookmarkItemMarkup({ id: String(entry.data.id), title: entry.data.title, url: entry.data.url, isFolder: false });
      }).join('');
      // 搜索结果分组永远展开，不受「分组自动展开」设置影响
      parts.push(`
        <section class="category search-group">
          <div class="category-header search-group-header">
            <span class="search-group-label" title="${escapeHtml(group.label)}">${escapeHtml(group.label)}</span>
            <span class="category-count">${group.items.length}</span>
          </div>
          <div class="nav-grid">${grid}</div>
        </section>`);
    }
    content = parts.join('');
  } else {
    content = `
      <div class="empty-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true">
          <circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21" stroke-linecap="round"/>
        </svg>
        <span>无结果</span>
      </div>`;
  }

  if (showDirect && directUrl) {
    content += `
      <div class="direct-bar">
        <div class="direct-bar-label">网址直达</div>
        <button type="button" class="direct-btn" id="direct-btn">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
            <path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
          <span>前往 ${escapeHtml(directUrl)}</span>
        </button>
      </div>`;
  }

  el.viewRoot.innerHTML = content;
  observeIcons(el.viewRoot);
  applySearchSelection();
}

function renderView() {
  if (state.settingsOpen) return;
  if (state.view === 'search') renderSearch();
  else renderBrowse();
}

function sendRuntimeMessage(message) {
  return new Promise((resolve) => {
    try {
      const result = chrome.runtime.sendMessage(message);
      if (result && typeof result.then === 'function') result.then(resolve).catch(() => resolve({ ok: false }));
      else resolve(result);
    } catch (error) {
      resolve({ ok: false });
    }
  });
}

async function refreshSyncStatus() {
  const status = await sendRuntimeMessage({ type: 'sync-status' });
  if (!status || typeof status.enabled !== 'boolean') return;
  state.syncSettings = {
    ...state.syncSettings,
    enabled: status.enabled,
    gistId: status.gistId,
    intervalMinutes: status.intervalMinutes,
  };
  state.syncStatus = {
    lastSyncAt: status.lastSyncAt,
    lastError: status.lastError,
    dirty: status.dirty,
    revision: status.revision,
  };
  if (state.settingsOpen) renderSettings();
}

function renderSettings() {
  const syncCfg = state.syncSettings || { enabled: false, token: '', gistId: '', intervalMinutes: 30 };
  const syncSt = state.syncStatus || { lastSyncAt: 0, lastError: '', dirty: false, revision: 0 };
  const syncStatusText = syncSt.lastError
    ? `上次同步失败：${syncSt.lastError}`
    : syncSt.lastSyncAt
      ? `上次同步：${new Date(syncSt.lastSyncAt).toLocaleString()}`
      : '尚未同步';
  el.settingsPanel.innerHTML = `
    <h2>设置</h2>
    <div class="settings-row">
      <div class="settings-label">
        <strong>允许网址直达</strong>
        <small>搜索内容为网址时，允许直接点击打开</small>
      </div>
      <button type="button" id="toggle-url-direct" class="switch" role="switch" aria-checked="${state.settings.enableUrlDirect}" aria-label="允许网址直达"></button>
    </div>
    <div class="settings-row">
      <div class="settings-label">
        <strong>记住书签状态</strong>
        <small>重新打开时停留在上次浏览的书签文件夹</small>
      </div>
      <button type="button" id="toggle-remember-bookmark" class="switch" role="switch" aria-checked="${state.settings.rememberBookmarkPath}" aria-label="记住书签状态"></button>
    </div>
    <div class="settings-row">
      <div class="settings-label">
        <strong>我的书签位置</strong>
        <small>「我的书签」放在分组队首或队尾</small>
      </div>
      <div class="size-segmented" role="group" aria-label="我的书签位置">
        <button type="button" class="size-btn ${state.settings.bookmarkPosition === 'first' ? 'active' : ''}" data-bookmark-position="first" aria-pressed="${state.settings.bookmarkPosition === 'first'}">队首</button>
        <button type="button" class="size-btn ${state.settings.bookmarkPosition === 'last' ? 'active' : ''}" data-bookmark-position="last" aria-pressed="${state.settings.bookmarkPosition === 'last'}">队尾</button>
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-label">
        <strong>导航图标大小</strong>
        <small>点击立即生效，影响图标与标题大小</small>
      </div>
      <div class="size-segmented" role="group" aria-label="导航图标大小">
        ${ICON_SIZES.map((s) => `<button type="button" class="size-btn ${state.settings.iconSize === s.value ? 'active' : ''}" data-icon-size="${s.value}" aria-pressed="${state.settings.iconSize === s.value}" title="${s.label}（${s.value}px）">${s.label}</button>`).join('')}
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-label">
        <strong>整体全局外观</strong>
        <small>当前：${state.isDark ? '深色' : '浅色'} · 点击跳转至浏览器设置</small>
      </div>
      <div class="size-segmented" role="group" aria-label="整体全局外观">
        <button type="button" class="size-btn ${state.isDark ? '' : 'active'}" data-appearance="light" aria-pressed="${!state.isDark}" title="浅色（点击跳转至浏览器设置）">浅色</button>
        <button type="button" class="size-btn ${state.isDark ? 'active' : ''}" data-appearance="dark" aria-pressed="${state.isDark}" title="深色（点击跳转至浏览器设置）">深色</button>
      </div>
    </div>
    <div class="settings-row theme-row">
      <div class="settings-label">
        <strong>侧边颜色主题</strong>
        <small>与浏览器内置配色一致，影响拓展背板、按钮与高亮</small>
      </div>
      <div class="theme-picker">
        <div class="theme-swatches" role="group" aria-label="预设主题色">
          ${PRESET_COLORS.map((c) => {
            const pair = swatchPair(c);
            const active = state.settings.themePresetId === c.id;
            return `<button type="button" class="theme-swatch ${active ? 'active' : ''}" data-theme-color="${c.hex}" data-preset-id="${c.id}" style="background:linear-gradient(135deg, ${pair.light} 0 50%, ${pair.dark} 50% 100%)" title="${c.name}" aria-label="主题色 ${c.name}" aria-pressed="${active}"></button>`;
          }).join('')}
          <button type="button" id="theme-picker-btn" class="theme-picker-btn" title="自定义颜色" aria-label="自定义颜色" aria-expanded="${state.huePickerOpen}">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M17.5 3.5a2.12 2.12 0 0 0-3 3L7 14l-1 4 4-1 7.5-7.5a2.12 2.12 0 0 0-3-3M6.5 17.5a1 1 0 1 0 0 2 1 1 0 0 0 0-2z"/></svg>
          </button>
          <div id="hue-popover" class="hue-popover" ${state.huePickerOpen ? '' : 'hidden'}>
            <div class="hue-popover-head">
              <span>选择颜色</span>
              <button type="button" id="hue-close" class="hue-close" aria-label="关闭">✕</button>
            </div>
            <input type="range" id="theme-hue" class="theme-hue" min="0" max="360" step="1" value="${hexToHue(normalizeColor(state.settings.themeColor) || DEFAULT_THEME_COLOR)}" aria-label="自定义色相">
          </div>
        </div>
      </div>
    </div>
    <div class="settings-row compact">
      <div class="settings-label">
        <strong>组合快捷键</strong>
        <small>打开侧栏 ${escapeHtml(state.shortcut || '未设置')} · 添加导航 ${escapeHtml(state.addPageShortcut || '未设置')}</small>
      </div>
      <button type="button" id="edit-shortcut-btn" class="btn shortcut-btn">修改</button>
    </div>
    <div class="settings-row">
      <div class="settings-label">
        <strong>Github Gist同步
          <button type="button" id="gist-guide-btn" class="help-icon" title="查看 GitHub Gist 同步使用指南" aria-label="查看 GitHub Gist 同步使用指南">
            <svg width="15" height="15" viewBox="0 0 15 15" fill="none" xmlns="http://www.w3.org/2000/svg">
              <path fill-rule="evenodd" clip-rule="evenodd" d="M0.877075 7.49972C0.877075 3.84204 3.84222 0.876892 7.49991 0.876892C11.1576 0.876892 14.1227 3.84204 14.1227 7.49972C14.1227 11.1574 11.1576 14.1226 7.49991 14.1226C3.84222 14.1226 0.877075 11.1574 0.877075 7.49972ZM7.49991 1.82689C4.36689 1.82689 1.82708 4.36671 1.82708 7.49972C1.82708 10.6327 4.36689 13.1726 7.49991 13.1726C10.6329 13.1726 13.1727 10.6327 13.1727 7.49972C13.1727 4.36671 10.6329 1.82689 7.49991 1.82689ZM8.24993 10.5C8.24993 10.9142 7.91414 11.25 7.49993 11.25C7.08571 11.25 6.74993 10.9142 6.74993 10.5C6.74993 10.0858 7.08571 9.75 7.49993 9.75C7.91414 9.75 8.24993 10.0858 8.24993 10.5ZM6.05003 6.25C6.05003 5.57211 6.63511 4.925 7.50003 4.925C8.36496 4.925 8.95003 5.57211 8.95003 6.25C8.95003 6.74118 8.68002 6.99212 8.21447 7.27494C8.16251 7.30651 8.10258 7.34131 8.03847 7.37854L8.03841 7.37858C7.85521 7.48497 7.63788 7.61119 7.47449 7.73849C7.23214 7.92732 6.95003 8.23198 6.95003 8.7C6.95004 9.00376 7.19628 9.25 7.50004 9.25C7.8024 9.25 8.04778 9.00601 8.05002 8.70417L8.05056 8.7033C8.05924 8.6896 8.08493 8.65735 8.15058 8.6062C8.25207 8.52712 8.36508 8.46163 8.51567 8.37436L8.51571 8.37433C8.59422 8.32883 8.68296 8.27741 8.78559 8.21506C9.32004 7.89038 10.05 7.35382 10.05 6.25C10.05 4.92789 8.93511 3.825 7.50003 3.825C6.06496 3.825 4.95003 4.92789 4.95003 6.25C4.95003 6.55376 5.19628 6.8 5.50003 6.8C5.80379 6.8 6.05003 6.55376 6.05003 6.25Z" fill="currentColor"/>
            </svg>
          </button>
        </strong>
        <small>同步分类、导航与设置选项，不涉及导航图标与浏览器书签</small>
      </div>
      <button type="button" id="toggle-gist-sync" class="switch" role="switch" aria-checked="${syncCfg.enabled}" aria-label="启用 Gist 同步"></button>
    </div>
    <div class="sync-config">
      <input type="password" id="sync-token" placeholder="GitHub Token（gist 权限）" value="${escapeHtml(syncCfg.token)}" autocomplete="off" aria-label="GitHub Token">
      <input type="text" id="sync-gist-id" placeholder="Gist ID（留空则自动创建私有 Gist）" value="${escapeHtml(syncCfg.gistId)}" autocomplete="off" aria-label="Gist ID">
      <div class="sync-select-row">
        <select id="sync-interval" aria-label="同步间隔">
          ${[5, 15, 30, 60].map((n) => `<option value="${n}" ${syncCfg.intervalMinutes === n ? 'selected' : ''}>每 ${n} 分钟</option>`).join('')}
        </select>
        <select id="sync-mode" aria-label="首次连接方式">
          <option value="local">以本地为准覆盖远端</option>
          <option value="remote">以远端为准覆盖本地</option>
        </select>
      </div>
      <div class="sync-status ${syncSt.lastError ? 'error' : ''}">${escapeHtml(syncStatusText)}${syncSt.dirty ? ' · 有本地改动待同步' : ''}</div>
      <div class="sync-actions">
        <button type="button" id="sync-save-btn" class="btn">保存并连接</button>
        <button type="button" id="sync-now-btn" class="btn">立即同步</button>
      </div>
    </div>
    <div class="settings-row">
      <div class="settings-label">
        <strong>离线数据备份</strong>
        <small>JSON：不包含上传图片与图标缓存</small>
      </div>
      <div class="backup-actions">
        <button type="button" id="export-data-btn" class="btn">导出</button>
        <button type="button" id="import-data-btn" class="btn">导入</button>
        <input type="file" id="import-file-input" accept="application/json,.json" hidden>
      </div>
    </div>
    <div class="settings-actions">
      <button type="button" id="clear-data-btn" class="btn danger">恢复默认导航</button>
    </div>
  `;
}

function openSettings() {
  state.settingsOpen = true;
  renderSettings();
  el.settingsPanel.hidden = false;
  // 快捷键由浏览器管理，打开面板时读取最新值（用户可能在 shortcuts 页改过）
  if (typeof chrome !== 'undefined' && chrome.commands && chrome.commands.getAll) {
    chrome.commands.getAll().then((commands) => {
      const executeCmd = commands.find((c) => c.name === '_execute_action');
      const value = executeCmd && executeCmd.shortcut;
      state.shortcut = value || '未设置';
      const addCmd = commands.find((c) => c.name === 'add-current-page');
      state.addPageShortcut = (addCmd && addCmd.shortcut) || '未设置';
      if (state.settingsOpen) renderSettings();
    }).catch(() => {
      // 读取失败时保留默认值
    });
  }
}

function closeSettings() {
  state.settingsOpen = false;
  el.settingsPanel.hidden = true;
  renderView();
}

let activeFormCleanup = null;

function runActiveFormCleanup() {
  if (!activeFormCleanup) return;
  const cleanup = activeFormCleanup;
  activeFormCleanup = null;
  cleanup();
}

function showModal(html) {
  runActiveFormCleanup();
  el.modalRoot.innerHTML = `<div class="modal-mask">${html}</div>`;
}

function closeModal() {
  runActiveFormCleanup();
  el.modalRoot.innerHTML = '';
}

function categoryOptions(selectedId) {
  return state.categories
    .map((c) => `<option value="${escapeHtml(c.id)}" ${c.id === selectedId ? 'selected' : ''}>${escapeHtml(c.name)}</option>`)
    .join('');
}

const REFRESH_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const UPLOAD_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M12 16V4m0 0L7 9m5-5 5 5M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
// 首字母盒子的图标（Feather type 风格），名称为空时显示，与刷新/上传图标同一视觉语言
const LETTER_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 7V4h16v3M9 20h6M12 4v16" stroke-linecap="round" stroke-linejoin="round"/></svg>';
// 新增导航尚无图标时，原图标盒子显示的占位（Feather globe 风格）
const EARTH_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function openItemForm(item, defaultCategoryId, prefill) {
  const isEdit = Boolean(item);
  const categoryId = isEdit
    ? item.category
    : (defaultCategoryId || (state.categories[0] ? state.categories[0].id : ''));
  let chosenIcon = isEdit && item.icon ? { ...item.icon } : { type: 'auto' };
  let uploadToCleanup = null; // 编辑时若替换掉旧的上传图，保存前清理
  const pendingUploadIds = new Set(); // 本次表单内新上传的图片（未提交前全部视为临时数据）
  let keepUploadId = null;            // 提交后被最终 icon 引用、需要保留的那一张
  let formClosed = false;

  const discardPendingUploads = async () => {
    for (const id of pendingUploadIds) {
      if (id === keepUploadId) continue;
      try { await deleteUpload(id); } catch (error) { /* 忽略清理失败 */ }
    }
    pendingUploadIds.clear();
  };

  const getTitle = () => document.getElementById('field-title').value.trim();
  const getUrl = () => normalizeUrl(document.getElementById('field-url').value);

  showModal(`
    <form class="modal" id="item-form">
      <h2>${isEdit ? '编辑导航' : '添加导航'}</h2>
      <div class="form-field">
        <label for="field-title">名称</label>
        <input id="field-title" name="title" type="text" required maxlength="40" value="${escapeHtml(isEdit ? item.title : ((prefill && prefill.title) || ''))}" placeholder="例如 GitHub">
      </div>
      <div class="form-field">
        <label for="field-url">网址</label>
        <input id="field-url" name="url" type="text" required value="${escapeHtml(isEdit ? item.url : ((prefill && prefill.url) || ''))}" placeholder="https://example.com">
      </div>
      <div class="form-field">
        <label>图标</label>
        <div class="icon-choices" id="icon-choices">
          <button type="button" class="icon-choice" data-choice="auto" title="自动获取图标">${EARTH_SVG}</button>
          <button type="button" class="icon-choice icon-refresh" data-action="refresh" title="再次获取图标">${REFRESH_SVG}</button>
          <button type="button" class="icon-choice" data-choice="letter" title="首字母图标">${LETTER_SVG}</button>
          <button type="button" class="icon-choice" data-choice="upload" title="上传图标">${UPLOAD_SVG}</button>
          <input type="file" id="icon-file-input" accept="image/*" hidden>
        </div>
      </div>
      <div class="form-field">
        <label for="field-category">分类</label>
        <select id="field-category" name="category">${categoryOptions(categoryId)}</select>
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" data-close-modal>取消</button>
        <button type="submit" class="btn primary">${isEdit ? '保存' : '添加'}</button>
      </div>
    </form>`);

  // 关闭弹窗（取消、Esc、遮罩、切换标签）时统一清理未提交的上传图
  activeFormCleanup = () => {
    formClosed = true;
    void discardPendingUploads();
  };

  const choices = document.getElementById('icon-choices');
  const autoBtn = choices.querySelector('[data-choice="auto"]');
  const refreshBtn = choices.querySelector('[data-action="refresh"]');
  const letterBtn = choices.querySelector('[data-choice="letter"]');
  const uploadBtn = choices.querySelector('[data-choice="upload"]');
  const fileInput = document.getElementById('icon-file-input');
  let autoPreviewUrl = null; // 原图标盒子当前展示的图标 URL；null 时显示地球占位

  // 把图标显示到原图标盒子；预加载成功才替换，失败显示地球。
  // polarity：纯色 SVG 字形极性（'dark'|'light'|null），打 class 交给 CSS 按主题反色
  const setAutoPreview = (iconUrl, polarity = null) => {
    if (!iconUrl) { autoPreviewUrl = null; autoBtn.innerHTML = EARTH_SVG; return; }
    const polarityClass = polarity === 'dark' || polarity === 'light' ? ` icon-mono-${polarity}` : '';
    const probe = new Image();
    probe.onload = () => {
      autoPreviewUrl = iconUrl;
      autoBtn.innerHTML = `<img class="icon-choice-img${polarityClass}" src="${escapeHtml(iconUrl)}" alt="">`;
    };
    probe.onerror = () => { autoPreviewUrl = null; autoBtn.innerHTML = EARTH_SVG; };
    probe.src = iconUrl;
  };

  // 渲染选中态与各盒子内容（刷新按钮是动作，不参与选中）
  const renderChoices = () => {
    const type = chosenIcon.type;
    [autoBtn, letterBtn, uploadBtn].forEach((b) => {
      b.classList.toggle('selected', b.dataset.choice === type);
    });
    // 首字母盒子：有名称时显示彩色首字母；名称为空时显示图标
    const title = getTitle();
    if (title) {
      const style = getLetterStyle(title);
      letterBtn.innerHTML = `<span class="icon-choice-letter" style="${style.vars}">${escapeHtml(firstLetter(title))}</span>`;
    } else {
      letterBtn.innerHTML = LETTER_SVG;
    }
  };
  renderChoices();

  // 名称变化时刷新首字母盒子
  document.getElementById('field-title').addEventListener('input', renderChoices);

  // 原图标盒子：仅选中 auto 类型，不触发获取
  autoBtn.addEventListener('click', () => {
    chosenIcon = { type: 'auto' };
    renderChoices();
  });

  // 再次获取：强制重新拉取（绕过缓存），成功后更新原图标盒子并选中 auto。
  // 失败时回退 /_favicon/（浏览器缓存图标）。
  refreshBtn.addEventListener('click', async () => {
    const url = getUrl();
    if (!url) { toast('请先填写网址'); return; }
    chosenIcon = { type: 'auto' };
    renderChoices();
    refreshBtn.classList.add('busy');
    const isBuiltin = isEdit && item.isBuiltin;
    let iconUrl = '';
    let iconPolarity = null;
    try {
      iconUrl = await fetchHighResUrl(url, true); // force（内置项同样获取）
      if (iconUrl) {
        iconPolarity = peekHighResPolarity(url) || null;
      } else {
        const fallback = resolveIcon({ url, isBuiltin, id: isEdit ? item.id : '' });
        iconUrl = fallback.url;
        iconPolarity = fallback.polarity || null;
      }
    } finally {
      refreshBtn.classList.remove('busy');
    }
    if (iconUrl) {
      setAutoPreview(iconUrl, iconPolarity);
      toast('已重新获取图标');
    } else {
      toast('该网址暂无可用图标');
    }
  });

  letterBtn.addEventListener('click', () => {
    chosenIcon = { type: 'letter' };
    renderChoices();
  });

  // 上传：点击或拖拽均可；存 IndexedDB 后预览
  const handleFile = async (file) => {
    if (!file) return;
    if (!file.type || !file.type.startsWith('image/')) { toast('请选择图片文件'); return; }
    try {
      const id = uid();
      const blobUrl = await storeUpload(id, file);
      // 弹窗在图片写入完成前已被关闭：直接丢弃这张临时图
      if (formClosed) {
        await deleteUpload(id);
        return;
      }
      pendingUploadIds.add(id);
      // 若替换掉旧的上传图，标记待清理（保存成功后执行）
      if (isEdit && item.icon && item.icon.type === 'upload' && item.icon.value !== id) {
        uploadToCleanup = item.icon.value;
      }
      chosenIcon = { type: 'upload', value: id };
      uploadBtn.innerHTML = `<img class="icon-choice-img" src="${escapeHtml(blobUrl)}" alt="">`;
      renderChoices();
    } catch (error) {
      toast('图片保存失败');
    }
  };
  uploadBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    handleFile(fileInput.files && fileInput.files[0]);
    fileInput.value = '';
  });
  const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
  uploadBtn.addEventListener('dragover', (e) => { stop(e); uploadBtn.classList.add('selected'); });
  uploadBtn.addEventListener('dragleave', (e) => { stop(e); uploadBtn.classList.remove('selected'); });
  uploadBtn.addEventListener('drop', (e) => {
    stop(e);
    handleFile(e.dataTransfer.files && e.dataTransfer.files[0]);
  });

  // 编辑回显：按已有 icon 类型渲染盒子内容
  if (chosenIcon.type === 'upload') {
    resolveUpload(chosenIcon.value).then((url) => {
      if (url) uploadBtn.innerHTML = `<img class="icon-choice-img" src="${escapeHtml(url)}" alt="">`;
    });
  }
  // 原图标盒子：无论当前选中哪种类型，都显示该网址"已自动获取并缓存"的图标。
  // 用户可能曾切到首字母/上传，但缓存过的自动图标仍应回显，点盒子1即可切回。
  // 注意不能用 resolveIcon(item)——它对 letter/upload 类型直接返回空 url。
  if (isEdit) {
    let cachedUrl = item.url ? peekHighResUrl(item.url) : '';
    if (cachedUrl) {
      setAutoPreview(cachedUrl, peekHighResPolarity(item.url));
    } else if (item.url) {
      // 内存未命中（hydrate 仍在进行）时异步查 IndexedDB，命中则回填
      // （getCachedHighResUrl 会把 meta 一并重建进内存，之后再查极性即有值）
      getCachedHighResUrl(item.url).then((url) => {
        if (url && !autoPreviewUrl && chosenIcon.type !== 'upload') {
          setAutoPreview(url, peekHighResPolarity(item.url));
        }
      });
    }
  }

  document.getElementById('item-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const formData = new FormData(form);
    const title = String(formData.get('title') || '').trim();
    const url = normalizeUrl(String(formData.get('url') || ''));
    if (!title || !url) {
      toast('请填写有效的名称和网址');
      return;
    }
    const category = String(formData.get('category') || '');
    const iconToSave = { type: chosenIcon.type };
    if (chosenIcon.type === 'upload') iconToSave.value = chosenIcon.value;
    if (isEdit) {
      const target = state.navItems.find((entry) => entry.id === item.id);
      if (target) {
        Object.assign(target, { title, url, category, icon: iconToSave });
        await saveAllNavItems(state.navItems);
      }
    } else {
      const newItem = {
        id: uid(),
        title,
        url,
        category,
        icon: iconToSave,
        isBuiltin: false,
      };
      state.navItems.push(newItem);
      await saveAllNavItems(state.navItems);
    }
    if (uploadToCleanup && uploadToCleanup !== iconToSave.value) await deleteUpload(uploadToCleanup);
    // 保留最终被 icon 引用的上传图；其余临时图由 closeModal 的清理回调删除
    keepUploadId = iconToSave.type === 'upload' ? iconToSave.value : null;
    await refresh();
    closeModal();
    toast(isEdit ? '已保存' : '已添加');
  });
}

function openCategoryForm(category) {
  const isEdit = Boolean(category);
  showModal(`
    <form class="modal" id="category-form">
      <h2>${isEdit ? '编辑分类' : '新建分类'}</h2>
      <div class="form-field">
        <label for="field-category-name">分类名称</label>
        <input id="field-category-name" name="name" type="text" required maxlength="20" value="${escapeHtml(isEdit ? category.name : '')}" placeholder="例如 工作">
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" data-close-modal>取消</button>
        <button type="submit" class="btn primary">${isEdit ? '保存' : '创建'}</button>
      </div>
    </form>`);

  document.getElementById('category-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get('name') || '').trim();
    if (!name) return;
    if (state.categories.some((c) => c.name === name && c.id !== (isEdit ? category.id : null))) {
      toast('分类已存在');
      return;
    }
    if (isEdit) {
      const target = state.categories.find((c) => c.id === category.id);
      if (target) target.name = name;
      await saveAllCategories(state.categories);
    } else {
      const newCategory = {
        id: uid(),
        name,
        isBuiltin: false,
      };
      state.categories.push(newCategory);
      await saveAllCategories(state.categories);
    }
    await refresh();
    closeModal();
    toast(isEdit ? '分类已更新' : '分类已创建');
  });
}

function exportBackup() {
  const data = {
    app: 'Side Link Dock',
    schemaVersion: 2,
    exportedAt: new Date().toISOString(),
    categories: state.categories,
    navItems: state.navItems,
    settings: state.settings,
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `side-link-dock-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('已导出备份');
}

function parseBackup(text) {
  const data = JSON.parse(text);
  if (!data || !Array.isArray(data.categories) || !Array.isArray(data.navItems)) {
    throw new Error('备份文件格式不正确');
  }
  const categories = data.categories
    .filter((c) => c && typeof c.id === 'string' && typeof c.name === 'string')
    .map((c) => ({ id: c.id, name: c.name, isBuiltin: Boolean(c.isBuiltin) }));
  const categoryIds = new Set(categories.map((c) => c.id));
  const navItems = data.navItems
    .filter((i) => i && typeof i.id === 'string' && typeof i.title === 'string'
      && typeof i.url === 'string' && categoryIds.has(i.category))
    .map((i) => {
      const item = {
        id: i.id, title: i.title, url: i.url,
        category: i.category, isBuiltin: Boolean(i.isBuiltin),
      };
      if (i.icon && typeof i.icon.type === 'string') {
        item.icon = { type: i.icon.type };
        if (typeof i.icon.value === 'string') item.icon.value = i.icon.value;
      }
      return item;
    });
  const settings = data.settings && typeof data.settings === 'object' ? data.settings : null;
  return { categories, navItems, settings };
}

function showImportConfirm(data) {
  showModal(`
    <div class="modal" id="import-panel">
      <h2>导入备份</h2>
      <p>读到 ${data.categories.length} 个分类、${data.navItems.length} 个导航项。请选择导入方式。</p>
      <div class="modal-actions">
        <button type="button" class="btn" data-close-modal>取消</button>
        <button type="button" class="btn" id="import-merge">合并</button>
        <button type="button" class="btn primary" id="import-overwrite">覆盖</button>
      </div>
    </div>`);
  document.getElementById('import-merge').addEventListener('click', () => applyImport(data, false));
  document.getElementById('import-overwrite').addEventListener('click', () => applyImport(data, true));
}

async function applyImport(data, overwrite) {
  if (overwrite) {
    state.categories = data.categories;
    state.navItems = data.navItems;
    if (data.settings) state.settings = { ...state.settings, ...data.settings };
    await saveSettings(state.settings);
  } else {
    const categoryIds = new Set(state.categories.map((c) => c.id));
    for (const category of data.categories) {
      if (!categoryIds.has(category.id)) state.categories.push(category);
    }
    const itemIds = new Set(state.navItems.map((i) => i.id));
    for (const item of data.navItems) {
      if (!itemIds.has(item.id)) state.navItems.push(item);
    }
  }
  await saveAllCategories(state.categories);
  await saveAllNavItems(state.navItems);
  closeModal();
  await refresh();
  toast(overwrite ? '备份已覆盖导入' : '备份已合并导入');
}

function openClearConfirm() {
  showModal(`
    <div class="modal">
      <h2>恢复默认导航</h2>
      <p>将清除所有新增分组和导航，仅保留内置项。</p>
      <div class="modal-actions">
        <button type="button" class="btn" data-close-modal>取消</button>
        <button type="button" class="btn danger" id="confirm-clear">确认恢复</button>
      </div>
    </div>`);

  // 5 秒倒计时门控：按钮禁用并实时显示剩余秒数，倒计时结束才可点击，
  // 给用户一个冷静期，避免误触一键清空。
  const confirmBtn = document.getElementById('confirm-clear');
  const CLEAR_COUNTDOWN = 5;
  let remain = CLEAR_COUNTDOWN;
  confirmBtn.disabled = true;
  confirmBtn.textContent = `确认恢复（${remain}s）`;
  const countdownTimer = setInterval(() => {
    // 弹窗已被关闭（取消/Esc/遮罩/其他入口覆盖）：停表防泄漏
    if (!confirmBtn.isConnected) { clearInterval(countdownTimer); return; }
    remain -= 1;
    if (remain <= 0) {
      clearInterval(countdownTimer);
      confirmBtn.disabled = false;
      confirmBtn.textContent = '确认恢复';
      return;
    }
    confirmBtn.textContent = `确认恢复（${remain}s）`;
  }, 1000);

  document.getElementById('confirm-clear').addEventListener('click', async () => {
    if (confirmBtn.disabled) return;
    const snapshot = await captureSnapshot();
    // 清理所有导航项里的上传图标，避免残留
    for (const entry of state.navItems) {
      if (entry.icon && entry.icon.type === 'upload') await deleteUpload(entry.icon.value);
    }
    await resetToDefaults();
    closeModal();
    closeSettings();
    await refresh();
    toastWithAction('已恢复默认导航', '撤销', () => restoreSnapshot(snapshot), 3000);
  });
}

function closeMenu() {
  el.menuRoot.innerHTML = '';
}

function positionMenu(menu, x, y) {
  const rect = menu.getBoundingClientRect();
  menu.style.left = Math.min(x, window.innerWidth - rect.width - 8) + 'px';
  menu.style.top = Math.min(y, window.innerHeight - rect.height - 8) + 'px';
}

function bindMenuActions(handlers) {
  el.menuRoot.querySelectorAll('button[data-action]').forEach((button) => {
    button.addEventListener('click', async () => {
      const handler = handlers[button.dataset.action];
      closeMenu();
      if (handler) await handler();
    });
  });
}

function showItemContextMenu(x, y, item) {
  closeMenu();
  el.menuRoot.innerHTML = `<div class="context-menu" style="left:${x}px;top:${y}px">
    <button type="button" data-action="edit">编辑</button>
    <button type="button" class="danger" data-action="delete">删除</button>
  </div>`;
  positionMenu(el.menuRoot.querySelector('.context-menu'), x, y);
  bindMenuActions({
    edit: () => openItemForm(item),
    delete: async () => {
      const snapshot = await captureSnapshot();
      if (item.icon && item.icon.type === 'upload') await deleteUpload(item.icon.value);
      state.navItems = state.navItems.filter((entry) => entry.id !== item.id);
      await saveAllNavItems(state.navItems);
      await refresh();
      toastWithAction('已删除', '撤销', () => restoreSnapshot(snapshot));
    },
  });
}

function openCategoryDeleteConfirm(category) {
  const count = state.navItems.filter((entry) => entry.category === category.id).length;
  showModal(`
    <div class="modal">
      <h2>删除分类</h2>
      <p>将删除分类「${escapeHtml(category.name)}」${count ? `及其下 ${count} 个导航项` : ''}。删除后可在提示中撤销。</p>
      <div class="modal-actions">
        <button type="button" class="btn" data-close-modal>取消</button>
        <button type="button" class="btn danger" id="confirm-delete-category">确认删除</button>
      </div>
    </div>`);

  document.getElementById('confirm-delete-category').addEventListener('click', async () => {
    const snapshot = await captureSnapshot();
    state.categories = state.categories.filter((c) => c.id !== category.id);
    const removed = state.navItems.filter((entry) => entry.category === category.id);
    for (const entry of removed) {
      if (entry.icon && entry.icon.type === 'upload') await deleteUpload(entry.icon.value);
    }
    state.navItems = state.navItems.filter((entry) => entry.category !== category.id);
    await saveAllCategories(state.categories);
    await saveAllNavItems(state.navItems);
    closeModal();
    await refresh();
    toastWithAction('分类已删除', '撤销', () => restoreSnapshot(snapshot));
  });
}

// 通用批量获取流程：对候选 URL 走降级获取链路，进度通过 onProgress 回报，
// 结果通过 onDone 回调。force=true 时全部重新拉取覆盖缓存。
async function runBatchFetch(candidates, label, force, onProgress, onDone) {
  if (!candidates.length) {
    toast(`${label}没有可批量获取的图标`);
    if (onDone) onDone(null);
    return;
  }
  try {
    const result = await batchFetchHighRes(candidates, (done, total) => {
      if (onProgress) onProgress(done, total);
    }, force);
    // 增量回填：批量结果进缓存后刷新一次列表，让新图标显示（已缓存项渲染即命中）
    if (result.succeeded) renderView();
    if (onDone) onDone(result);
  } catch (error) {
    if (onDone) onDone(null);
  }
}

// 收集分组内可批量获取的候选 URL：普通分组只取 auto 类型（尊重首字母/上传选择），
// 书签分组取当前文件夹（不递归子文件夹）。返回 { candidates, label }。
function collectGroupCandidates(group) {
  if (group.kind === 'bookmarks') {
    if (!state.bookmarkTree) return { candidates: [], label: '书签' };
    const folder = resolveFolder(state.bookmarkTree, state.bookmarkPath);
    if (!folder) return { candidates: [], label: '书签' };
    const candidates = folder.children
      .filter((node) => node && node.url)
      .map((node) => ({ url: node.url }));
    const crumb = folder.titles.length ? folder.titles.join(' / ') : '我的书签';
    return { candidates, label: `「${crumb}」` };
  }
  const category = state.categories.find((c) => c.id === group.id);
  if (!category) return { candidates: [], label: '该分组' };
  const candidates = state.navItems.filter((item) => {
    if (item.category !== category.id) return false;
    if (item.icon && item.icon.type !== 'auto') return false; // 尊重首字母/上传选择
    return Boolean(item.url);
  }).map((item) => ({ url: item.url }));
  return { candidates, label: `「${category.name}」` };
}

// 打开批量获取面板：先异步统计总/待获取/已缓存，让用户明确操作范围。
// 面板 id=batch-panel，弹框期间不因点遮罩而关闭；进度在面板内更新，完成后自动关闭。
async function openBatchConfirm(group) {
  const { candidates, label } = collectGroupCandidates(group);
  if (!candidates.length) {
    toast(`${label}没有可批量获取的图标`);
    return;
  }
  // 统计已缓存项（异步查内存/IndexedDB）
  const cachedFlags = await Promise.all(candidates.map((c) => isHighResCached(c.url)));
  const cachedCount = cachedFlags.filter(Boolean).length;
  const pendingCount = candidates.length - cachedCount;

  showModal(`
    <div class="modal" id="batch-panel">
      <h2 class="batch-confirm-title">
        ${REFRESH_SVG}
        <span>批量获取图标</span>
      </h2>
      <p>${escapeHtml(label)} · ${candidates.length} 个网址</p>
      <div class="batch-stats">
        <div class="batch-stat"><span class="batch-stat-label">总计</span><span class="batch-stat-num">${candidates.length}</span></div>
        <div class="batch-stat"><span class="batch-stat-label">待获取</span><span class="batch-stat-num accent">${pendingCount}</span></div>
        <div class="batch-stat"><span class="batch-stat-label">已缓存</span><span class="batch-stat-num">${cachedCount}</span></div>
      </div>
      <div class="batch-progress-wrap">
        <span class="batch-progress-label" id="batch-progress-label">获取进度</span>
        <span class="batch-progress-num" id="batch-progress-num">0/${candidates.length}</span>
      </div>
      <div class="batch-rules">
        <div class="batch-rule"><span class="batch-rule-tag danger">强制</span><span>忽略缓存，全部重新拉取并覆盖</span></div>
        <div class="batch-rule"><span class="batch-rule-tag primary">获取</span><span>跳过缓存，仅拉取未缓存的图标</span></div>
      </div>
      <div class="modal-actions batch-actions">
        <button type="button" class="btn" data-close-modal>取消</button>
        <button type="button" class="btn danger" id="batch-force">强制</button>
        <button type="button" class="btn primary" id="batch-normal" ${pendingCount === 0 ? 'disabled' : ''}>获取</button>
      </div>
    </div>`);

  // 按钮常驻；仅切换进度文案与数字，完成后关面板 + 顶部汇总 toast
  const startFetch = (force) => {
    const labelEl = document.getElementById('batch-progress-label');
    const progressNum = document.getElementById('batch-progress-num');
    if (!labelEl || !progressNum) return;
    labelEl.textContent = '正在获取图标';
    progressNum.textContent = `0/${candidates.length}`;
    runBatchFetch(candidates, label, force,
      (done, total) => { progressNum.textContent = `${done}/${total}`; },
      (result) => {
        closeModal();
        if (!result) { toast('批量获取失败', 3000); return; }
        if (!result.total) {
          toast(`批量获取完成：${result.skipped} 项已缓存，无需获取`, 3000);
          return;
        }
        const parts = [`成功 ${result.succeeded}`, `失败 ${result.failed}`];
        if (result.skipped) parts.push(`跳过 ${result.skipped} 项已缓存`);
        toast(`批量获取完成：${parts.join('，')}`, 3000);
      });
  };

  document.getElementById('batch-normal').addEventListener('click', () => startFetch(false));
  document.getElementById('batch-force').addEventListener('click', () => startFetch(true));
}

// 批量获取的唯一入口是分组标题栏的刷新按钮（data-batch-category / data-batch-bookmarks），
// 右键菜单不再提供该功能

function showCategoryContextMenu(x, y, category) {
  closeMenu();
  el.menuRoot.innerHTML = `<div class="context-menu" style="left:${x}px;top:${y}px">
    <button type="button" data-action="edit">编辑分类</button>
    <button type="button" class="danger" data-action="delete">删除分类</button>
  </div>`;
  positionMenu(el.menuRoot.querySelector('.context-menu'), x, y);
  bindMenuActions({
    edit: () => openCategoryForm(category),
    delete: () => openCategoryDeleteConfirm(category),
  });
}

function openUrl(url) {
  chrome.tabs.create({ url, active: true });
}

async function refresh() {
  // 并行读取：这几个数据源互不依赖，并发可省去串行 await 的等待叠加（尤其书签树较慢）。
  // 书签路径依赖 settings.rememberBookmarkPath，故挂在 loadState 的 promise 之后并发执行。
  const statePromise = loadState();
  const bookmarkPathPromise = statePromise.then((loaded) =>
    loaded.settings.rememberBookmarkPath ? loadBookmarkPath() : []
  );
  const [loaded, expanded, bookmarkTree, bookmarkPath, , syncSettings, syncState] = await Promise.all([
    statePromise,
    loadExpanded(),
    loadBookmarkTree(),
    bookmarkPathPromise,
    hydrateFromStorage(), // 高清图标缓存随其他数据并行读入内存，渲染即可命中（结果无需使用）
    loadSyncSettings(),
    loadSyncState(),
  ]);

  state.categories = loaded.categories;
  state.navItems = loaded.navItems;
  state.settings = loaded.settings;
  state.syncSettings = syncSettings;
  state.syncStatus = {
    lastSyncAt: syncState.lastSyncAt,
    lastError: syncState.lastError,
    dirty: syncState.dirty,
    revision: syncState.revision,
  };
  // 老数据可能缺 themePresetId 或与 themeColor 不一致（如之前存的自定义色）：
  // 校验一次，避免错误高亮某个预设
  const matchedPreset = PRESET_COLORS.find((c) => c.id === state.settings.themePresetId);
  if (!matchedPreset || matchedPreset.hex !== (state.settings.themeColor || '').toUpperCase()) {
    state.settings.themePresetId = null;
  }
  applyIconSize(state.settings.iconSize);
  applyThemeColor(state.settings.themeColor, state.isDark);
  // 展开状态：从 storage 恢复用户主动展开的分类（自动展开模式下渲染会忽略它）
  state.expanded = expanded;
  // 书签树每次刷新都重读，保证外部增删书签能反映到边栏
  state.bookmarkTree = bookmarkTree;
  state.bookmarkPath = bookmarkPath;
  // 校验路径在该树里仍有效，失效则回根
  if (state.bookmarkTree && !resolveFolder(state.bookmarkTree, state.bookmarkPath)) {
    state.bookmarkPath = [];
  }
  // 首屏策略：首字母占位同步打底（零网络、零等待），图标进入视口后再异步
  // 加载替换。上传图标是本地 blob URL，预热进内存使 resolveIcon 同步命中。
  // 不预加载 /_favicon/——那会阻塞首屏且违背"首字母优先"。
  const uploadIds = state.navItems
    .filter((item) => item.icon && item.icon.type === 'upload')
    .map((item) => item.icon.value);
  await preloadUploads(uploadIds);
  renderView();

  // 快捷键在边栏未打开时写入的待添加页面，在这里消费一次
  try {
    const pending = await chrome.storage.session.get('pendingAdd');
    if (pending.pendingAdd) {
      await chrome.storage.session.remove('pendingAdd');
      addCurrentPage(pending.pendingAdd);
    }
  } catch (error) {
    // 不支持 session 存储的环境忽略
  }
  if (!state.settingsOpen && !el.modalRoot.innerHTML) el.searchInput.focus();

  // 后台补取缺失的高清图标，完成后增量替换对应图标（不阻塞首屏、不重渲染）
  const highResUrls = state.navItems
    .filter((item) => !item.isBuiltin && !(item.icon && item.icon.type !== 'auto'))
    .filter((item) => item.url)
    .map((item) => item.url);
  if (highResUrls.length) {
    preloadHighRes(highResUrls, upgradeIconsForHost);
  }
}

el.searchInput.addEventListener('input', debounce((event) => {
  state.searchQuery = event.target.value;
  state.searchSelection = -1;
  state.view = state.searchQuery.trim() ? 'search' : 'browse';
  el.clearSearch.hidden = !state.searchQuery;
  renderView();
}, 150));

el.clearSearch.addEventListener('click', () => {
  el.searchInput.value = '';
  state.searchQuery = '';
  state.searchSelection = -1;
  state.view = 'browse';
  el.clearSearch.hidden = true;
  renderView();
  el.searchInput.focus();
});

el.searchInput.addEventListener('keydown', (event) => {
  if (state.view !== 'search') return;
  const nodes = [...el.viewRoot.querySelectorAll('.nav-grid .nav-item')];
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (!nodes.length) return;
    event.preventDefault();
    const step = event.key === 'ArrowDown' ? 1 : -1;
    state.searchSelection = state.searchSelection < 0
      ? (step > 0 ? 0 : nodes.length - 1)
      : (state.searchSelection + step + nodes.length) % nodes.length;
    applySearchSelection();
  } else if (event.key === 'Enter') {
    event.preventDefault();
    if (state.searchSelection >= 0 && nodes[state.searchSelection]) {
      nodes[state.searchSelection].click();
    } else {
      const direct = document.getElementById('direct-btn');
      if (direct) direct.click();
    }
  } else if (event.key === 'Escape' && state.searchQuery) {
    event.preventDefault();
    event.stopPropagation();
    el.clearSearch.click();
  }
});

el.addCurrentBtn.addEventListener('click', async () => {
  try {
    // 用 currentWindow：侧边栏属于当前浏览器窗口，避免多窗口下取错标签页
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab) {
      toast('未找到当前标签页');
      return;
    }
    if (!tab.url || /^(chrome|edge|about):/i.test(tab.url)) {
      toast('该页面不支持添加');
      return;
    }
    await addCurrentPage({ title: tab.title, url: tab.url });
  } catch (error) {
    toast('无法读取当前页面');
  }
});

el.settingsBtn.addEventListener('click', () => {
  if (state.settingsOpen) closeSettings();
  else openSettings();
});

el.viewRoot.addEventListener('click', (event) => {
  // 标题栏的批量获取按钮：与折叠按钮是兄弟节点，天然不触发折叠
  const batchBtn = event.target.closest('[data-batch-category], [data-batch-bookmarks]');
  if (batchBtn) {
    event.preventDefault();
    if (batchBtn.hasAttribute('data-batch-bookmarks')) openBatchConfirm({ kind: 'bookmarks' });
    else openBatchConfirm({ kind: 'category', id: batchBtn.dataset.batchCategory });
    return;
  }
  // 书签交互优先于分类折叠：面包屑 span 在 category-header 内部，
  // 若先处理 toggle 会被外层 button 拦截，导致点击面包屑只折叠不跳转。
  const folderBtn = event.target.closest('[data-bookmark-folder]');
  if (folderBtn) {
    state.bookmarkPath = [...state.bookmarkPath, folderBtn.dataset.bookmarkFolder];
    persistBookmarkPath();
    renderView();
    return;
  }
  const crumb = event.target.closest('[data-bookmark-crumb]');
  if (crumb) {
    state.bookmarkPath = state.bookmarkPath.slice(0, Number(crumb.dataset.bookmarkCrumb));
    persistBookmarkPath();
    renderView();
    return;
  }
  const bookmarkBtn = event.target.closest('[data-bookmark-id]');
  if (bookmarkBtn) {
    // 书签树可能未加载/无权限（null），此时 flatten 会踩空，直接忽略点击
    if (state.bookmarkTree) {
      const flat = flattenBookmarks(state.bookmarkTree);
      const node = flat.find((entry) => String(entry.id) === bookmarkBtn.dataset.bookmarkId);
      if (node && node.url) openUrl(node.url);
    }
    return;
  }

  const toggleBtn = event.target.closest('[data-toggle-category]');
  if (toggleBtn) {
    const id = toggleBtn.dataset.toggleCategory;
    const section = toggleBtn.closest('.category');
    const willOpen = section.classList.contains('collapsed');
    section.classList.toggle('collapsed');
    // 记录用户主动展开/折叠（默认全部折叠）
    if (willOpen) state.expanded.add(id);
    else state.expanded.delete(id);
    saveExpanded(state.expanded);
    return;
  }

  const addBtn = event.target.closest('[data-add-category]');
  if (addBtn) {
    openItemForm(null, addBtn.dataset.addCategory);
    return;
  }

  if (event.target.closest('#direct-btn')) {
    const directUrl = normalizeUrl(state.searchQuery.trim());
    if (directUrl) openUrl(directUrl);
    return;
  }

  const navItem = event.target.closest('.nav-item[data-id]');
  if (navItem) {
    const item = state.navItems.find((entry) => entry.id === navItem.dataset.id);
    if (item) openUrl(item.url);
  }
});

el.viewRoot.addEventListener('contextmenu', (event) => {
  const categoryHeader = event.target.closest('.category-header[data-toggle-category]');
  if (categoryHeader) {
    if (categoryHeader.dataset.toggleCategory === BOOKMARKS_CATEGORY_ID) {
      // 书签是虚拟分组：批量获取入口只在标题栏刷新按钮，右键不弹菜单
      return;
    }
    event.preventDefault();
    const category = state.categories.find((c) => c.id === categoryHeader.dataset.toggleCategory);
    if (category) showCategoryContextMenu(event.clientX, event.clientY, category);
    return;
  }
  const navItem = event.target.closest('.nav-item[data-id]');
  if (!navItem) return;
  event.preventDefault();
  const item = state.navItems.find((entry) => entry.id === navItem.dataset.id);
  if (item) showItemContextMenu(event.clientX, event.clientY, item);
});

function clearDropTarget() {
  dragSession.targetId = null;
  dragSession.targetCategory = null;
  dragSession.position = 'before';
}

function clearDropHighlight() {
  el.viewRoot.querySelectorAll('.drop-highlight').forEach((node) => node.classList.remove('drop-highlight'));
}

function highlightCategory(node) {
  if (node) node.classList.add('drop-highlight');
}

function clearDropSlot() {
  if (dropSlot.parentNode) dropSlot.parentNode.removeChild(dropSlot);
}

// 把空位插到 grid 中 targetId 的 before/after；targetId 为 null 时插到末尾（添加卡片之前）
function placeDropSlot(grid, targetId, position) {
  if (!grid) return;
  const addCard = grid.querySelector('.add-card');
  if (targetId) {
    const target = Array.from(grid.querySelectorAll('.nav-item[data-id]'))
      .find((node) => node.dataset.id === targetId);
    if (target) {
      grid.insertBefore(dropSlot, position === 'before' ? target : target.nextSibling);
      return;
    }
  }
  if (addCard) grid.insertBefore(dropSlot, addCard);
  else grid.appendChild(dropSlot);
}

// FLIP：记录 DOM 变更前各元素位置，变更后用 transform 反向补偿再动画归零，
// 让空位移动时周围的图标平滑缓入缓出，而不是瞬移。
function captureFlipRects() {
  const map = new Map();
  el.viewRoot.querySelectorAll('.nav-item[data-id], .drop-slot').forEach((node) => {
    map.set(node, node.getBoundingClientRect());
  });
  return map;
}

function playFlip(firstRects) {
  firstRects.forEach((first, node) => {
    if (!node.isConnected || node.classList.contains('dragging')) return;
    const last = node.getBoundingClientRect();
    const dx = first.left - last.left;
    const dy = first.top - last.top;
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
    node.style.transition = 'none';
    node.style.transform = `translate(${dx}px, ${dy}px)`;
    // 强制回流后再解除，触发从旧位置到新位置的过渡
    void node.offsetWidth;
    requestAnimationFrame(() => {
      node.style.transition = 'transform 180ms cubic-bezier(0.2, 0, 0.2, 1)';
      node.style.transform = '';
    });
  });
}

function clearFlipStyles() {
  el.viewRoot.querySelectorAll('.nav-item[data-id], .drop-slot').forEach((node) => {
    node.style.transition = '';
    node.style.transform = '';
  });
}

function resetDragSession() {
  dragSession.type = null;
  dragSession.dragId = null;
  dragSession.bookmark = null;
  dragSession.slotKey = null;
  dragGeometry.grids = [];
  dragGeometry.sections = [];
  clearDropTarget();
  clearDropHighlight();
  clearDropSlot();
  dropSlot.classList.remove('copy-mode');
  clearFlipStyles();
  el.viewRoot.querySelectorAll('.dragging').forEach((node) => node.classList.remove('dragging'));
  // 销毁分组拖拽的自定义拖影元素，避免残留
  if (dragGhostLabel) {
    dragGhostLabel.remove();
    dragGhostLabel = null;
  }
}

// 判断在此落点放下是否会产生任何实际变化（避免首尾分类无效拖拽仍高亮/更新）
function categoryDropIsNoop(dragId, targetId, position) {
  if (!targetId || targetId === dragId) return true;
  const before = state.categories;
  const after = reorderCategories(before, dragId, targetId, position);
  return after.every((entry, index) => entry.id === before[index].id);
}

function itemDropIsNoop(dragId, targetCategory, targetId, position) {
  if (!targetCategory || dragId === targetId) return true;
  // 直接以 moveNavItem 的实际结果为准：结果数组与原数组完全一致才算 no-op。
  // 不要用索引推断相邻关系（扁平数组里同组项未必相邻，且方向判断易错），
  // 否则会把「第 2 项拖到第 1 项之前」误判为无效而拦截。
  const before = state.navItems;
  const after = moveNavItem(before, dragId, targetCategory, targetId, position);
  if (after.length !== before.length) return true;
  return after.every((entry, index) => (
    entry.id === before[index].id && entry.category === before[index].category
  ));
}

// 书签是虚拟分组、不可作为落点；目标必须是真实存在的普通分类。
function bookmarkDropIsNoop(targetCategory) {
  return !targetCategory || !state.categories.some((category) => category.id === targetCategory);
}

el.viewRoot.addEventListener('dragstart', (event) => {
  if (state.view !== 'browse') { event.preventDefault(); return; }
  let type;
  let dragId;
  let source;
  let bookmark = null;
  const header = event.target.closest('.category-header[data-category]');
  if (header) {
    type = 'category';
    dragId = header.dataset.category;
    source = header;
  } else {
    // 书签链接是只读项：拖它是「复制」而非「移动」，需单独记录标题和网址
    const bookmarkLink = event.target.closest('.bookmark-link[data-bookmark-id]');
    if (bookmarkLink) {
      const node = state.bookmarkTree && flattenBookmarks(state.bookmarkTree)
        .find((entry) => String(entry.id) === bookmarkLink.dataset.bookmarkId);
      if (!node || !node.url) { event.preventDefault(); return; }
      type = 'bookmark';
      dragId = bookmarkLink.dataset.bookmarkId;
      bookmark = { title: node.title, url: node.url };
      source = bookmarkLink;
    } else {
      const navItem = event.target.closest('.nav-item[data-id]');
      if (!navItem) { event.preventDefault(); return; }
      type = 'item';
      dragId = navItem.dataset.id;
      source = navItem;
    }
  }
  dragSession.type = type;
  dragSession.dragId = dragId;
  dragSession.bookmark = bookmark;
  dragSession.slotKey = null;
  event.dataTransfer.effectAllowed = type === 'bookmark' ? 'copy' : 'move';
  event.dataTransfer.setData('text/plain', dragId || '');
  dropSlot.classList.toggle('copy-mode', type === 'bookmark');
  // 在任何视觉改动前冻结几何快照，供 dragover 稳定判断落点
  captureDragGeometry();
  // 自定义拖影：
  // - 分组：标题栏是 width:100% 的宽按钮，用它做拖影时名称会飘出侧边栏外。
  //   改用紧凑小标签（只显示分组名），抓握点居中，虚影始终贴着鼠标。
  // - 导航项：本身是 36px 小方块，直接用它做拖影即可。
  if (event.dataTransfer.setDragImage) {
    let imageSource = source;
    let offsetX;
    let offsetY;
    if (type === 'category') {
      dragGhostLabel = document.createElement('div');
      dragGhostLabel.className = 'drag-ghost-label';
      dragGhostLabel.textContent = (source.querySelector('span:not(.category-count)') || source).textContent.trim() || dragId;
      document.body.appendChild(dragGhostLabel);
      imageSource = dragGhostLabel;
    }
    const rect = imageSource.getBoundingClientRect();
    offsetX = rect.width / 2;
    offsetY = rect.height / 2;
    event.dataTransfer.setDragImage(imageSource, offsetX, offsetY);
  }
  requestAnimationFrame(() => {
    // 仅当这次拖拽仍然有效时才加半透明，避免残留到下一次拖拽
    if (dragSession.type === type && dragSession.dragId === dragId) source.classList.add('dragging');
  });
});

el.viewRoot.addEventListener('dragover', (event) => {
  if (!dragSession.type) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = dragSession.type === 'bookmark' ? 'copy' : 'move';

  // 只基于冻结快照判断落点，不读取实时布局，因此空位的插入/移除不会影响判断。
  const { section, grid, item } = hitTestFromSnapshot(event.clientX, event.clientY);
  let targetId = null;
  let targetCategory = null;
  let position = 'after';
  let landingGrid = null;      // 导航落点：空位要插入的网格
  let landingSection = null;   // 分类落点：要高亮的目标分类

  if (dragSession.type === 'category') {
    if (!section) {
      clearDropTarget();
      clearDropHighlight();
      clearDropSlot();
      dragSession.slotKey = null;
      return;
    }
    targetId = section.id;
    // 判定基准随移动方向切换，贴合直觉：
    // - 向下移（源在目标之前）：用标题栏中线，标题栏上半 before / 下半 after，
    //   用户已确认这种细分符合习惯。
    // - 向上移（源在目标之后）：用户抓的是源标题栏，从下往上进入目标时鼠标总落在
    //   目标标题栏下半，若仍用标题栏中线会恒判 after（等于没动）。改用整个 section
    //   中线，让目标标题栏区域整体位于中线上方 → before，"往上移就放到它前面"。
    const sourceIndex = state.categories.findIndex((c) => c.id === dragSession.dragId);
    const targetIndex = state.categories.findIndex((c) => c.id === section.id);
    const movingUp = sourceIndex > targetIndex;
    const divideY = movingUp
      ? section.rect.top + section.rect.height / 2
      : section.headerRect.top + section.headerRect.height / 2;
    position = event.clientY < divideY ? 'before' : 'after';
    landingSection = section.node;
  } else {
    if (item && grid) {
      targetCategory = grid.category;
      targetId = item.id;
      position = event.clientX < item.rect.left + item.rect.width / 2 ? 'before' : 'after';
      landingGrid = grid.node;
    } else if (grid) {
      targetCategory = grid.category;
      landingGrid = grid.node;
    } else if (section) {
      targetCategory = section.id;
      landingGrid = section.node.querySelector('.nav-grid');
    } else {
      clearDropTarget();
      clearDropHighlight();
      clearDropSlot();
      dragSession.slotKey = null;
      return;
    }
  }

  // no-op 判定前移：高亮即"松手会真的移动"，所见即所得。
  // 拖回原位/无实际变化时不显示高亮/空位，避免"蓝色框出现却不动"的错觉。
  const isNoop = dragSession.type === 'category'
    ? categoryDropIsNoop(dragSession.dragId, targetId, position)
    : dragSession.type === 'bookmark'
      ? bookmarkDropIsNoop(targetCategory)
      : itemDropIsNoop(dragSession.dragId, targetCategory, targetId, position);
  if (isNoop) {
    clearDropTarget();
    clearDropHighlight();
    clearDropSlot();
    dragSession.slotKey = null;
    return;
  }

  // 落点去重：同一落点不重复重排 + 动画
  const signature = slotSignature(dragSession.type, targetId, targetCategory, position);
  if (signature === dragSession.slotKey) return;
  dragSession.slotKey = signature;

  // 落点真的变了才更新视觉：记录当前位置 → 移空位 → 插空位 → FLIP 平滑
  const firstRects = captureFlipRects();
  clearDropTarget();
  clearDropHighlight();
  dragSession.targetId = targetId;
  dragSession.targetCategory = targetCategory;
  dragSession.position = position;

  if (dragSession.type === 'category') {
    highlightCategory(landingSection);
  } else {
    // 高亮必须与空位来自同一落点源（空位插在 landingGrid），高亮由它反推。
    highlightCategory(landingGrid ? landingGrid.closest('.category') : null);
    clearDropSlot();
    placeDropSlot(landingGrid, targetId, position);
    playFlip(firstRects);
  }
});

el.viewRoot.addEventListener('drop', async (event) => {
  if (!dragSession.type) return;
  event.preventDefault();
  const { type, dragId, bookmark, targetId, targetCategory, position } = dragSession;

  // 关键：在任何 await 之前同步清空会话与视觉。否则 dragend 先于本 handler
  // 的 await 恢复触发时，视觉节点可能残留在重建后的 DOM 上。
  resetDragSession();

  if (type === 'category' && targetId) {
    if (categoryDropIsNoop(dragId, targetId, position)) return;
    state.categories = reorderCategories(state.categories, dragId, targetId, position);
    await saveAllCategories(state.categories);
    await refresh();
    toast('分类顺序已更新');
    return;
  }

  // 书签 → 普通分组：复制为新导航项，浏览器书签本身不受影响
  if (type === 'bookmark' && targetCategory) {
    if (!bookmark || !bookmark.url || bookmarkDropIsNoop(targetCategory)) return;
    const target = state.categories.find((category) => category.id === targetCategory);
    const targetName = target ? target.name : '目标分组';
    const normalizedUrl = normalizeUrl(bookmark.url);
    if (!normalizedUrl) return;
    const duplicated = state.navItems.some((entry) => (
      entry.category === targetCategory && normalizeUrl(entry.url) === normalizedUrl
    ));
    if (duplicated) {
      toast(`「${bookmark.title}」已在「${targetName}」中`);
      return;
    }
    const newItem = {
      id: uid(),
      title: bookmark.title,
      url: bookmark.url,
      category: targetCategory,
      icon: { type: 'auto' },
      isBuiltin: false,
    };
    state.navItems = insertNavItem(state.navItems, newItem, targetCategory, targetId, position);
    await saveAllNavItems(state.navItems);
    const wasCollapsed = !state.expanded.has(targetCategory);
    if (wasCollapsed) {
      state.expanded.add(targetCategory);
      await saveExpanded(state.expanded);
    }
    // 状态已同步，直接重绘即可；不要走 refresh()——后者会 preloadHighRes
    // 所有自定义 auto 项，导致每复制一次就重查一遍全部分组的图标。
    renderView();
    // 仅对新复制的这一项后台补取高清图标：fire-and-forget，结果到达后增量回填。
    // 不 await，避免拖拽落点的交互反馈被最长 8s 的图标请求阻塞。
    void preloadHighRes([newItem.url], upgradeIconsForHost);
    toast(wasCollapsed ? `已复制到「${targetName}」并展开分类` : `已复制到「${targetName}」`);
    return;
  }

  if (type === 'item' && targetCategory) {
    if (itemDropIsNoop(dragId, targetCategory, targetId, position)) return;
    state.navItems = moveNavItem(state.navItems, dragId, targetCategory, targetId, position);
    await saveAllNavItems(state.navItems);
    const wasCollapsed = !state.expanded.has(targetCategory);
    if (wasCollapsed) {
      state.expanded.add(targetCategory);
      await saveExpanded(state.expanded);
    }
    await refresh();
    toast(wasCollapsed ? '已移动并展开分类' : '导航已移动');
  }
});

document.addEventListener('dragend', resetDragSession);

document.addEventListener('click', (event) => {
  // 「新建分类」在顶栏，不在 viewRoot 内，因此由 document 级监听处理
  if (event.target.closest('#add-category-btn')) {
    if (state.settingsOpen) closeSettings();
    closeMenu();
    openCategoryForm();
    return;
  }
  if (!event.target.closest('.context-menu')) closeMenu();
  if (event.target.closest('[data-close-modal]')) closeModal();
  // 点遮罩关闭弹框；填写中的导航表单与批量获取面板不因点遮罩关闭，
  // 避免丢失未保存输入 / 中断正在进行的批量任务
  if (event.target.classList.contains('modal-mask')) {
    if (!document.getElementById('item-form') && !document.getElementById('batch-panel')) closeModal();
  }
  // 取色器浮层：点面板与触发按钮之外的任何处都收起
  if (state.huePickerOpen && !event.target.closest('#hue-popover') && !event.target.closest('#theme-picker-btn')) {
    state.huePickerOpen = false;
    const popover = document.getElementById('hue-popover');
    if (popover) popover.hidden = true;
    const btn = document.getElementById('theme-picker-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    closeMenu();
    if (el.modalRoot.innerHTML) closeModal();
    else if (state.settingsOpen) closeSettings();
  }
});

el.settingsPanel.addEventListener('click', async (event) => {
  if (event.target.closest('#gist-guide-btn')) {
    chrome.tabs.create({ url: 'https://github.com/ChangEach/side-link-dock/blob/main/docs/GIST_SYNC_GUIDE.md' });
    return;
  }
  if (event.target.closest('#toggle-gist-sync')) {
    const enabled = !state.syncSettings.enabled;
    const next = await sendRuntimeMessage({ type: 'sync-config', settings: { enabled } });
    if (next && typeof next.enabled === 'boolean') {
      state.syncSettings = { ...state.syncSettings, enabled: next.enabled };
    }
    renderSettings();
    return;
  }
  if (event.target.closest('#sync-save-btn')) {
    const token = (document.getElementById('sync-token')?.value || '').trim();
    const gistId = (document.getElementById('sync-gist-id')?.value || '').trim();
    const intervalMinutes = Number(document.getElementById('sync-interval')?.value) || 30;
    const mode = document.getElementById('sync-mode')?.value === 'remote' ? 'remote' : 'local';
    const configured = await sendRuntimeMessage({ type: 'sync-config', settings: { token, gistId, intervalMinutes } });
    if (!configured || configured.ok === false) { toast('保存同步配置失败'); return; }
    state.syncSettings = { ...state.syncSettings, ...configured };
    if (token) {
      const result = await sendRuntimeMessage({ type: 'sync-setup', token, gistId, mode });
      toast(result && result.ok
        ? (result.gistId ? `已连接 Gist ${result.gistId.slice(0, 8)}…` : '已连接 Gist')
        : ((result && result.message) || '连接 Gist 失败'));
    }
    await refreshSyncStatus();
    return;
  }
  if (event.target.closest('#sync-now-btn')) {
    const result = await sendRuntimeMessage({ type: 'sync-now' });
    toast(result && result.ok
      ? (result.pushed ? '同步完成：已上传' : '同步完成：已是最新')
      : ((result && result.message) || '同步失败'));
    await refreshSyncStatus();
    return;
  }
  // 取色器浮层：点击彩虹环按钮切换展开；✕ 关闭；点面板其它处收起
  if (event.target.closest('#theme-picker-btn')) {
    state.huePickerOpen = !state.huePickerOpen;
    const popover = document.getElementById('hue-popover');
    if (popover) popover.hidden = !state.huePickerOpen;
    const btn = document.getElementById('theme-picker-btn');
    if (btn) btn.setAttribute('aria-expanded', String(state.huePickerOpen));
    return;
  }
  if (event.target.closest('#hue-close')) {
    state.huePickerOpen = false;
    const popover = document.getElementById('hue-popover');
    if (popover) popover.hidden = true;
    const btn = document.getElementById('theme-picker-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
    return;
  }
  if (event.target.closest('[data-appearance]')) {
    // 扩展无法读取三态、也无写入能力；点任一段都跳浏览器原生外观设置页
    if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.create) {
      chrome.tabs.create({ url: 'chrome://settings/appearance' });
    }
    return;
  }
  if (event.target.closest('#edit-shortcut-btn')) {
    // Chrome/Edge 不支持运行时改快捷键，只能打开浏览器原生管理页让用户自行修改
    if (typeof chrome !== 'undefined' && chrome.tabs && chrome.tabs.create) {
      chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
    }
    return;
  }
  if (event.target.closest('#toggle-url-direct')) {
    state.settings.enableUrlDirect = !state.settings.enableUrlDirect;
    await saveSettings(state.settings);
    renderSettings();
    renderView();
    return;
  }
  const posBtn = event.target.closest('[data-bookmark-position]');
  if (posBtn) {
    state.settings.bookmarkPosition = posBtn.dataset.bookmarkPosition;
    await saveSettings(state.settings);
    renderSettings();
    renderView();
    return;
  }
  const sizeBtn = event.target.closest('[data-icon-size]');
  if (sizeBtn) {
    state.settings.iconSize = Number(sizeBtn.dataset.iconSize);
    applyIconSize(state.settings.iconSize);
    await saveSettings(state.settings);
    renderSettings();
    renderView();
    return;
  }
  const swatchBtn = event.target.closest('[data-theme-color]');
  if (swatchBtn) {
    state.settings.themeColor = swatchBtn.dataset.themeColor;
    // 用唯一 id 记录选中项：hex 有重复(蓝/冷灰、玫瑰/粉)，高亮必须靠 id 区分
    state.settings.themePresetId = swatchBtn.dataset.presetId;
    applyThemeColor(state.settings.themeColor, state.isDark);
    await saveSettings(state.settings);
    renderSettings();
    return;
  }
  if (event.target.closest('#toggle-remember-bookmark')) {
    state.settings.rememberBookmarkPath = !state.settings.rememberBookmarkPath;
    await saveSettings(state.settings);
    // 关闭时立即回到根，并清除已保存路径
    if (!state.settings.rememberBookmarkPath) {
      state.bookmarkPath = [];
      await saveBookmarkPath([]);
      renderView();
    }
    renderSettings();
    return;
  }
  if (event.target.closest('#export-data-btn')) { exportBackup(); return; }
  if (event.target.closest('#import-data-btn')) {
    const input = document.getElementById('import-file-input');
    if (input) input.click();
    return;
  }
  if (event.target.closest('#clear-data-btn')) openClearConfirm();
});

el.settingsPanel.addEventListener('change', async (event) => {
  if (event.target.id !== 'import-file-input') return;
  const file = event.target.files && event.target.files[0];
  event.target.value = '';
  if (!file) return;
  try {
    const data = parseBackup(await file.text());
    showImportConfirm(data);
  } catch (error) {
    toast('导入失败：备份文件无效');
  }
});

// 自定义取色器：input 实时应用并防抖保存，不整块重绘设置面板（避免打断取色交互）
let themeColorSaveTimer = null;
el.settingsPanel.addEventListener('input', (event) => {
  if (event.target.id !== 'theme-hue') return;
  // 彩虹条只调色相，固定较高饱和度与中等明度，得到鲜明的自定义色
  const value = hslToHex(Number(event.target.value), 72, 48);
  state.settings.themeColor = value;
  state.settings.themePresetId = null; // 自定义色：取消所有预设高亮
  applyThemeColor(value, state.isDark);
  el.settingsPanel.querySelectorAll('[data-theme-color]').forEach((btn) => {
    btn.classList.remove('active');
    btn.setAttribute('aria-pressed', 'false');
  });
  clearTimeout(themeColorSaveTimer);
  themeColorSaveTimer = setTimeout(() => saveSettings(state.settings), 200);
});

function resetToFullView() {
  resetDragSession();
  state.searchQuery = '';
  state.searchSelection = -1;
  state.view = 'browse';
  // 折叠/展开状态由渲染逻辑按模式处理，切换标签不改记忆
  if (state.settingsOpen) closeSettings();
  closeMenu();
  closeModal();
  el.searchInput.value = '';
  el.clearSearch.hidden = true;
  el.viewRoot.scrollTop = 0;
  renderView();
  el.searchInput.focus();
}

chrome.runtime.onMessage.addListener((message) => {
  if (!message) return;
  if (message.type === 'tab-changed') {
    resetToFullView();
  } else if (message.type === 'add-current-page') {
    chrome.storage.session.remove('pendingAdd').catch(() => {});
    addCurrentPage(message.payload);
  } else if (message.type === 'sync-status-changed') {
    void refreshSyncStatus();
  }
});

// 明暗状态：读取浏览器最终明暗并监听变化，设置面板打开时实时更新高亮
if (typeof window.matchMedia === 'function') {
  const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
  state.isDark = darkQuery.matches;
  if (typeof darkQuery.addEventListener === 'function') {
    darkQuery.addEventListener('change', (event) => {
      state.isDark = event.matches;
      applyThemeColor(state.settings.themeColor, state.isDark);
      if (state.settingsOpen) renderSettings();
    });
  }
}

refresh();
