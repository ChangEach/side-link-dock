// Alt+N 使用浏览器保留命令 _execute_action，图标点击与快捷键统一由浏览器
// 原生切换边栏。这样 sidePanel.open() 的用户手势由浏览器持有，避免
// "may only be called in response to a user gesture" 错误导致快捷键无响应。
import { loadSyncSettings, saveSyncSettings } from './sidepanel/components/storage.js';
import { syncNow, setupGist, getSyncStatus } from './sidepanel/components/gist-sync.js';

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch((error) => console.error('[bg] setPanelBehavior failed', error));

// 全局面板在切换标签时保持打开；此处通知边栏把内容重置为完整视图。
// 说明：Edge 在标签切换时不会重载边栏页面，需主动广播重置信号。
chrome.tabs.onActivated.addListener(() => {
  try {
    const result = chrome.runtime.sendMessage({ type: 'tab-changed' });
    if (result && typeof result.catch === 'function') {
      result.catch(() => {
        // 边栏未打开时没有接收者，忽略
      });
    }
  } catch (error) {
    // 忽略
  }
});

// 快捷键「添加导航」：把当前页送进侧边栏表单。
// sidePanel.open() 在命令触发的用户手势内同步发起；本扩展使用全局面板，
// 因此优先传 windowId。
const ADD_CURRENT_COMMAND = 'add-current-page';

function deliverCurrentPage(tab) {
  if (!tab || !tab.url || /^(chrome|edge|about):/i.test(tab.url)) return;
  const payload = { title: tab.title || tab.url, url: tab.url };

  const openOptions = typeof tab.windowId === 'number'
    ? { windowId: tab.windowId }
    : { tabId: tab.id };
  try {
    const opened = chrome.sidePanel.open(openOptions);
    if (opened && typeof opened.catch === 'function') {
      opened.catch((error) => console.error('[bg] sidePanel.open failed', error));
    }
  } catch (error) {
    console.error('[bg] sidePanel.open failed', error);
  }

  // 边栏尚未加载时先写入 session，加载后自动消费
  try {
    chrome.storage.session.set({ pendingAdd: payload }).catch(() => {});
  } catch (error) {
    // session 存储不可用时仍尝试直接发消息
  }

  // 边栏已打开时直接通知表单
  try {
    const result = chrome.runtime.sendMessage({ type: 'add-current-page', payload });
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch (error) {
    // 忽略
  }
}

chrome.commands.onCommand.addListener((command) => {
  if (command !== ADD_CURRENT_COMMAND) return;
  chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
    deliverCurrentPage(tab);
  });
});

// ===== Gist 同步：后台调度 =====
const SYNC_ALARM = 'side-link-dock-sync';
const DEBOUNCE_ALARM = 'side-link-dock-sync-debounce';

function broadcast(message) {
  try {
    const result = chrome.runtime.sendMessage(message);
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch (error) {
    // 边栏未打开时没有接收者，忽略
  }
}

async function ensureSyncAlarm() {
  const settings = await loadSyncSettings();
  if (!settings.enabled) {
    await chrome.alarms.clear(SYNC_ALARM);
    return;
  }
  const minutes = Math.max(1, Number(settings.intervalMinutes) || 30);
  const existing = await chrome.alarms.get(SYNC_ALARM);
  if (!existing || Math.abs((existing.periodInMinutes || 0) - minutes) > 0.01) {
    await chrome.alarms.create(SYNC_ALARM, { periodInMinutes: minutes });
  }
}

async function runSync(reason = 'auto') {
  const result = await syncNow();
  await broadcast({ type: 'sync-status-changed', result, reason });
  return result;
}

chrome.runtime.onInstalled.addListener(() => { void ensureSyncAlarm(); });
chrome.runtime.onStartup.addListener(() => { void ensureSyncAlarm(); });
void ensureSyncAlarm();

// 本地数据变化：用一次性 alarm 做防抖；SW 被回收后闹钟仍然存在。
// 判定是否远端写回必须基于本次事件自带的新值快照：writeRemoteData 会在同一批次里
// 把 applyingRemote=true 与数据一起写入，随后立刻改回 false。若在此处再次读取
// storage，读到的几乎总是已复位的 false，会把远端写回误判成本地改动。
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.syncSettings) void ensureSyncAlarm();
  const dataChanged = ['categories', 'navItems', 'settings'].some((key) => {
    const change = changes[key];
    return Boolean(change) && JSON.stringify(change.oldValue) !== JSON.stringify(change.newValue);
  });
  if (!dataChanged) return;
  const remoteWrite = changes.syncState && changes.syncState.newValue
    && changes.syncState.newValue.applyingRemote === true;
  if (remoteWrite) return;
  chrome.alarms.create(DEBOUNCE_ALARM, { when: Date.now() + 30000 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === SYNC_ALARM) void runSync('alarm');
  else if (alarm.name === DEBOUNCE_ALARM) void runSync('change');
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;
  if (message.type === 'sync-now') {
    runSync('manual').then(sendResponse).catch((error) => {
      sendResponse({ ok: false, code: 'api', message: error && error.message ? error.message : '同步失败' });
    });
    return true;
  }
  if (message.type === 'sync-status') {
    getSyncStatus().then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message.type === 'sync-config') {
    loadSyncSettings()
      .then((current) => saveSyncSettings({ ...current, ...(message.settings || {}) }))
      .then(async (next) => {
        await ensureSyncAlarm();
        return next;
      })
      .then(sendResponse)
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (message.type === 'sync-setup') {
    setupGist(message)
      .then(async (result) => {
        await ensureSyncAlarm();
        await broadcast({ type: 'sync-status-changed', result });
        return result;
      })
      .then(sendResponse)
      .catch((error) => sendResponse({
        ok: false,
        code: error && error.code ? error.code : 'api',
        message: error && error.message ? error.message : '连接失败',
      }));
    return true;
  }
  return false;
});
