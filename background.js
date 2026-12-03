// 定义图标状态
const IconState = {
  DEFAULT: 'default',    // 默认状态 - 灰色
  ACTIVE: 'active',      // 活动状态 - B站蓝色
  SUCCESS: 'success',    // 成功状态 - 绿色
  ERROR: 'error'         // 错误状态 - 红色
};

const VALID_ICON_STATES = new Set(Object.values(IconState));

// 精确判断是否为 B 站主站域名
function isBilibiliMainUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return parsed.hostname === 'www.bilibili.com' || parsed.hostname === 'bilibili.com';
  } catch {
    return false;
  }
}

// 判断是否为支持自动点赞的视频播放页
function isVideoUrl(url) {
  if (!isBilibiliMainUrl(url)) return false;
  try {
    const { pathname } = new URL(url);
    return pathname.startsWith('/video/') ||
           pathname.startsWith('/bangumi/play') ||
           pathname.startsWith('/list/watchlater') ||
           pathname.startsWith('/medialist/play/') ||
           pathname.startsWith('/list/');
  } catch {
    return false;
  }
}

// 读取插件总开关状态
function getPluginEnabled(callback) {
  chrome.storage.sync.get({ enabled: true }, result => {
    if (chrome.runtime.lastError) {
      callback(true);
      return;
    }
    callback(result.enabled !== false);
  });
}

// 按标签页隔离更新扩展图标，避免多标签页状态互相覆盖
function updateIcon(state, tabId) {
  if (typeof tabId !== 'number' || !VALID_ICON_STATES.has(state)) {
    return;
  }

  const iconPath = {
    16: `images/icon_${state}_16.png`,
    32: `images/icon_${state}_32.png`,
    48: `images/icon_${state}_48.png`,
    128: `images/icon_${state}_128.png`
  };

  chrome.action.setIcon({ tabId, path: iconPath }, () => {
    void chrome.runtime.lastError;
  });
}

// 监听标签页更新：支持 SPA 路由变化通知 & 按页更新图标
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const url = changeInfo.url || tab.url;

  if (changeInfo.url && isBilibiliMainUrl(changeInfo.url)) {
    if (!isVideoUrl(changeInfo.url)) {
      updateIcon(IconState.DEFAULT, tabId);
    }
    chrome.tabs.sendMessage(
      tabId,
      { action: 'urlChanged', url: changeInfo.url },
      () => {
        void chrome.runtime.lastError;
      }
    );
  }

  if (changeInfo.status === 'complete' && url) {
    if (isVideoUrl(url)) {
      getPluginEnabled(enabled => {
        updateIcon(enabled ? IconState.ACTIVE : IconState.DEFAULT, tabId);
      });
    } else {
      updateIcon(IconState.DEFAULT, tabId);
    }
  }
});

// 监听总开关变化，同步当前 B 站视频标签页的图标
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'sync' || !changes.enabled) return;
  const enabled = changes.enabled.newValue !== false;

  chrome.tabs.query({ url: '*://www.bilibili.com/*' }, tabs => {
    if (chrome.runtime.lastError || !Array.isArray(tabs)) return;
    for (const tab of tabs) {
      if (typeof tab.id !== 'number') continue;
      if (!enabled) {
        updateIcon(IconState.DEFAULT, tab.id);
      } else if (isVideoUrl(tab.url)) {
        updateIcon(IconState.ACTIVE, tab.id);
      }
    }
  });
});

// 监听来自 content / popup 的消息
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.action === 'updateIconState') {
    const tabId = typeof message.tabId === 'number' ? message.tabId : sender.tab?.id;
    updateIcon(message.state, tabId);
    sendResponse({ success: typeof tabId === 'number' });
  }
});
