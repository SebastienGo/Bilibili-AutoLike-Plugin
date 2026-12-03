const DEFAULT_SETTINGS = {
  enabled: true,
  triggerMode: 'delay',
  delaySeconds: 5,
  progressPercent: 30,
  enableKeyFallback: true
};

let currentTabId = null;
let currentSettings = { ...DEFAULT_SETTINGS };

function getTodayString() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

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

function setBanner(variant, title, desc) {
  const banner = document.getElementById('statusBanner');
  const titleEl = document.getElementById('statusTitle');
  const descEl = document.getElementById('statusDesc');

  banner.className = 'status-banner' + (variant ? ' ' + variant : '');
  titleEl.textContent = title;
  descEl.textContent = desc;
}

function setManualButton(visible, text = '立即点赞', disabled = false) {
  const btn = document.getElementById('manualLikeBtn');
  btn.textContent = text;
  btn.disabled = disabled;
  btn.classList.toggle('hidden', !visible);
}

function renderSettingsUI(settings) {
  const enabledToggle = document.getElementById('enabledToggle');
  const modeDelayBtn = document.getElementById('modeDelayBtn');
  const modeProgressBtn = document.getElementById('modeProgressBtn');
  const delayRow = document.getElementById('delaySettingRow');
  const progressRow = document.getElementById('progressSettingRow');
  const delaySlider = document.getElementById('delaySlider');
  const delayValueText = document.getElementById('delayValueText');
  const progressSlider = document.getElementById('progressSlider');
  const progressValueText = document.getElementById('progressValueText');
  const keyFallbackToggle = document.getElementById('keyFallbackToggle');

  enabledToggle.checked = settings.enabled !== false;

  const isProgress = settings.triggerMode === 'progress';
  modeDelayBtn.classList.toggle('active', !isProgress);
  modeProgressBtn.classList.toggle('active', isProgress);
  delayRow.classList.toggle('hidden', isProgress);
  progressRow.classList.toggle('hidden', !isProgress);

  delaySlider.value = String(settings.delaySeconds);
  delayValueText.textContent = `${settings.delaySeconds} 秒`;

  progressSlider.value = String(settings.progressPercent);
  progressValueText.textContent = `${settings.progressPercent}%`;

  keyFallbackToggle.checked = settings.enableKeyFallback !== false;
}

function renderStats() {
  const today = getTodayString();
  chrome.storage.local.get(
    { stats: { totalLikes: 0, todayDate: today, todayLikes: 0 } },
    result => {
      if (chrome.runtime.lastError) return;
      const stats = result.stats || { totalLikes: 0, todayDate: today, todayLikes: 0 };
      const todayCount = stats.todayDate === today ? (Number(stats.todayLikes) || 0) : 0;
      const totalCount = Number(stats.totalLikes) || 0;

      document.getElementById('todayLikes').textContent = String(todayCount);
      document.getElementById('totalLikes').textContent = String(totalCount);
    }
  );
}

function renderPageResponse(response) {
  if (!response) {
    setBanner('error', '未获取到页面状态', '请尝试刷新当前视频页后重新打开弹窗');
    setManualButton(false);
    return;
  }

  if (response.loggedIn === false) {
    setBanner('warn', '未检测到 B 站登录状态', '请先登录 B 站账号后再使用自动点赞');
    setManualButton(false);
    return;
  }

  if (response.isVideoPage === false) {
    setBanner('', '当前为 B 站非视频页', '打开任意视频、番剧或稍后再看页面即可自动生效');
    setManualButton(false);
    return;
  }

  if (!response.found) {
    setBanner('warn', '尚未检测到点赞按钮', '页面可能仍在加载中，可稍候或点击下方重试');
    setManualButton(true, '重新检测并点赞', false);
    return;
  }

  if (response.likeState === 'liked') {
    setBanner('success', `已完成点赞（${response.buttonType}）`, '当前视频已处于点赞状态，无需重复操作');
    setManualButton(false);
    return;
  }

  if (response.likeFailure && response.likeFailure.failed) {
    setBanner('error', `自动点赞失败（${response.buttonType}）`, response.likeFailure.reason || '可点击下方按钮重试');
    setManualButton(true, '重试点赞', false);
    return;
  }

  if (!currentSettings.enabled) {
    setBanner('', `自动点赞已暂停（${response.buttonType}）`, '开启右上角开关即可恢复自动点赞，或点击下方手动点赞');
    setManualButton(true, '手动点赞一次', false);
    return;
  }

  if (response.isProcessing) {
    setBanner('info', `正在执行点赞检测（${response.buttonType}）`, '请稍候片刻...');
    setManualButton(false);
    return;
  }

  if (response.processed) {
    setBanner('', `当前视频未点赞（${response.buttonType}）`, '已尊重您的取消操作，不会再次自动回点');
    setManualButton(true, '立即点赞', false);
    return;
  }

  const triggerHint = currentSettings.triggerMode === 'progress'
    ? `将在播放进度达到 ${currentSettings.progressPercent}% 时自动点赞`
    : `将在页面停留 ${currentSettings.delaySeconds} 秒后自动点赞`;
  setBanner('info', `等待自动点赞（${response.buttonType}）`, triggerHint);
  setManualButton(true, '立即点赞', false);
}

function queryCurrentTabStatus() {
  chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
    if (chrome.runtime.lastError || !Array.isArray(tabs) || !tabs[0]) {
      setBanner('error', '无法读取当前标签页', '请稍后重试');
      setManualButton(false);
      return;
    }

    const tab = tabs[0];
    currentTabId = typeof tab.id === 'number' ? tab.id : null;

    if (!isBilibiliMainUrl(tab.url)) {
      setBanner('', '当前页面不是 B 站主站', '仅在 www.bilibili.com 的视频播放页生效');
      setManualButton(false);
      return;
    }

    if (!isVideoUrl(tab.url)) {
      setBanner('', '当前为 B 站非视频页', '进入任意视频或番剧播放页后将自动运行');
      setManualButton(false);
      return;
    }

    if (currentTabId === null) {
      setBanner('error', '无法定位标签页', '请刷新页面后重试');
      setManualButton(false);
      return;
    }

    chrome.tabs.sendMessage(currentTabId, { action: 'checkLikeButton' }, response => {
      if (chrome.runtime.lastError) {
        setBanner('warn', '无法与页面通信', '插件刚更新或页面未加载完毕，请刷新页面后重试');
        setManualButton(false);
        return;
      }
      renderPageResponse(response);
    });
  });
}

function saveSettingsPatch(patch) {
  currentSettings = { ...currentSettings, ...patch };
  renderSettingsUI(currentSettings);
  chrome.storage.sync.set(patch, () => {
    void chrome.runtime.lastError;
    queryCurrentTabStatus();
  });
}

document.addEventListener('DOMContentLoaded', () => {
  // 动态读取版本号
  const manifest = chrome.runtime.getManifest();
  if (manifest && manifest.version) {
    document.getElementById('versionBadge').textContent = `v${manifest.version}`;
  }

  // 读取配置与统计
  chrome.storage.sync.get(DEFAULT_SETTINGS, result => {
    if (!chrome.runtime.lastError && result) {
      currentSettings = { ...DEFAULT_SETTINGS, ...result };
    }
    renderSettingsUI(currentSettings);
    queryCurrentTabStatus();
  });

  renderStats();

  // 实时同步统计变化
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes.stats) {
      renderStats();
    }
  });

  // 总开关
  document.getElementById('enabledToggle').addEventListener('change', e => {
    saveSettingsPatch({ enabled: e.target.checked });
  });

  // 触发方式切换
  document.getElementById('modeDelayBtn').addEventListener('click', () => {
    saveSettingsPatch({ triggerMode: 'delay' });
  });

  document.getElementById('modeProgressBtn').addEventListener('click', () => {
    saveSettingsPatch({ triggerMode: 'progress' });
  });

  // 停留秒数滑块
  const delaySlider = document.getElementById('delaySlider');
  delaySlider.addEventListener('input', e => {
    document.getElementById('delayValueText').textContent = `${e.target.value} 秒`;
  });
  delaySlider.addEventListener('change', e => {
    saveSettingsPatch({ delaySeconds: Number(e.target.value) });
  });

  // 播放进度滑块
  const progressSlider = document.getElementById('progressSlider');
  progressSlider.addEventListener('input', e => {
    document.getElementById('progressValueText').textContent = `${e.target.value}%`;
  });
  progressSlider.addEventListener('change', e => {
    saveSettingsPatch({ progressPercent: Number(e.target.value) });
  });

  // 快捷键兜底开关
  document.getElementById('keyFallbackToggle').addEventListener('change', e => {
    saveSettingsPatch({ enableKeyFallback: e.target.checked });
  });

  // 手动立即点赞 / 重试按钮
  document.getElementById('manualLikeBtn').addEventListener('click', () => {
    if (currentTabId === null) return;
    setManualButton(true, '正在执行点赞...', true);
    setBanner('info', '正在执行点赞', '请稍候片刻...');

    chrome.tabs.sendMessage(currentTabId, { action: 'manualLike' }, response => {
      if (chrome.runtime.lastError) {
        setBanner('error', '执行失败', '无法与页面通信，请刷新页面后重试');
        setManualButton(true, '重试点赞', false);
        return;
      }
      renderStats();
      if (response && response.success) {
        setBanner('success', `点赞成功（${response.buttonType || '视频'}）`, response.message || '当前视频已完成点赞');
        setManualButton(false);
      } else {
        renderPageResponse(response);
      }
    });
  });
});
