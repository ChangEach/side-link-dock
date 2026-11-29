// Alt+N 使用浏览器保留命令 _execute_action，图标点击与快捷键统一由浏览器
// 原生切换边栏。这样 sidePanel.open() 的用户手势由浏览器持有，避免
// "may only be called in response to a user gesture" 错误导致快捷键无响应。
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
