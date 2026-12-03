(function() {
  'use strict';

  const DEBUG = false;
  function log(...args) {
    if (DEBUG) {
      console.log('[B站自动点赞]', ...args);
    }
  }

  log('插件已启动');

  // 图标状态常量，与 background.js 保持一致
  const IconStates = {
    DEFAULT: 'default',
    ACTIVE: 'active',
    SUCCESS: 'success',
    ERROR: 'error'
  };

  // 默认配置
  const DEFAULT_SETTINGS = {
    enabled: true,
    triggerMode: 'delay',     // 'delay'（停留秒数） | 'progress'（播放进度）
    delaySeconds: 5,          // 延迟秒数 (1-60)
    progressPercent: 30,      // 播放进度百分比 (5-95)
    enableKeyFallback: true   // 点击失败时允许模拟 Q 键兜底
  };

  // 内部校验等待常量
  const BUTTON_WAIT_TIMEOUT_MS = 10000;
  const VIDEO_WAIT_TIMEOUT_MS = 15000;
  const VERIFY_AFTER_CLICK_MS = 2500;
  const VERIFY_AFTER_KEY_MS = 2000;
  const CHECK_COOLDOWN_MS = 2000;

  // 点赞状态辅助色表（仅作为 DOM 语义类名的兜底参考）
  const UNLIKED_COLORS = new Set(['#A2A7AE', '#61666D', '#757A82', '#9499A0']);
  const LIKED_COLORS = new Set(['#00AEEC', '#00A1D6', '#FB7299']);

  // 点赞按钮选择器配置
  const BUTTON_SELECTORS = [
    { selector: 'div.video-like.video-toolbar-left-item', type: '普通视频', hasOnClassConvention: true },
    { selector: 'div.video-like', type: '普通视频', hasOnClassConvention: true },
    { selector: 'span.like#like_info', type: '电视剧/番剧', hasOnClassConvention: true },
    { selector: '#like_info', type: '电视剧/番剧', hasOnClassConvention: true }
  ];

  let settings = { ...DEFAULT_SETTINGS };
  let currentUrl = window.location.href;
  let currentVideoKey = getVideoKey(currentUrl);
  let lastCheckTime = 0;
  let isProcessing = false;
  let pendingVisibilityCheck = false;

  // 当前会话已处理过的视频集合，尊重用户手动取消点赞
  const processedVideos = new Set();

  // 统一管理定时器、临时观察器与视频进度监听
  const activeTimers = new Set();
  let buttonWaitObserver = null;
  let videoWaitObserver = null;
  let videoProgressCleanup = null;

  let likeFailureStatus = {
    failed: false,
    buttonType: '',
    reason: ''
  };

  function clampNumber(value, min, max, fallback) {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(max, Math.max(min, Math.round(num)));
  }

  function normalizeSettings(raw) {
    return {
      enabled: raw.enabled !== false,
      triggerMode: raw.triggerMode === 'progress' ? 'progress' : 'delay',
      delaySeconds: clampNumber(raw.delaySeconds, 1, 60, DEFAULT_SETTINGS.delaySeconds),
      progressPercent: clampNumber(raw.progressPercent, 5, 95, DEFAULT_SETTINGS.progressPercent),
      enableKeyFallback: raw.enableKeyFallback !== false
    };
  }

  function scheduleTimer(callback, delay) {
    const timerId = setTimeout(() => {
      activeTimers.delete(timerId);
      callback();
    }, delay);
    activeTimers.add(timerId);
    return timerId;
  }

  function clearVideoProgressMonitor() {
    if (videoWaitObserver) {
      videoWaitObserver.disconnect();
      videoWaitObserver = null;
    }
    if (videoProgressCleanup) {
      videoProgressCleanup();
      videoProgressCleanup = null;
    }
  }

  function clearPendingWork() {
    for (const timerId of activeTimers) {
      clearTimeout(timerId);
    }
    activeTimers.clear();
    if (buttonWaitObserver) {
      buttonWaitObserver.disconnect();
      buttonWaitObserver = null;
    }
    clearVideoProgressMonitor();
  }

  function resetFailureStatus() {
    likeFailureStatus = {
      failed: false,
      buttonType: '',
      reason: ''
    };
  }

  // 获取本地自然日字符串 YYYY-MM-DD
  function getTodayString() {
    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  // 成功执行点赞后累加统计
  function incrementLikeStats() {
    try {
      const today = getTodayString();
      chrome.storage.local.get(
        { stats: { totalLikes: 0, todayDate: today, todayLikes: 0 } },
        result => {
          if (chrome.runtime.lastError) return;
          const prev = result.stats || { totalLikes: 0, todayDate: today, todayLikes: 0 };
          const todayLikes = prev.todayDate === today ? (Number(prev.todayLikes) || 0) + 1 : 1;
          const totalLikes = (Number(prev.totalLikes) || 0) + 1;
          chrome.storage.local.set({
            stats: {
              totalLikes,
              todayDate: today,
              todayLikes
            }
          });
        }
      );
    } catch {
      // 忽略扩展上下文失效异常
    }
  }

  // 判断当前页面是否为支持自动点赞的视频播放页
  function isVideoPage(url = window.location.href) {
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

  // 提取视频唯一标识（用于会话级去重与异步切页校验）
  function getVideoKey(url) {
    try {
      const parsed = new URL(url);
      const videoMatch = parsed.pathname.match(/\/video\/(BV[a-zA-Z0-9]+|av\d+)/i);
      if (videoMatch) {
        return `video:${videoMatch[1]}`;
      }
      const bangumiMatch = parsed.pathname.match(/\/bangumi\/play\/(ep\d+|ss\d+)/i);
      if (bangumiMatch) {
        return `bangumi:${bangumiMatch[1].toLowerCase()}`;
      }
      if (parsed.pathname.startsWith('/list/') || parsed.pathname.startsWith('/medialist/play/')) {
        const bvid = parsed.searchParams.get('bvid') || parsed.searchParams.get('oid') || '';
        return `list:${parsed.pathname}:${bvid}`;
      }
      return parsed.pathname;
    } catch {
      return url;
    }
  }

  // 安全更新扩展图标状态
  function updateIconState(state) {
    try {
      chrome.runtime.sendMessage(
        { action: 'updateIconState', state },
        () => {
          void chrome.runtime.lastError;
        }
      );
    } catch {
      // 忽略扩展上下文失效异常
    }
  }

  // 检测 B 站登录状态
  function isUserLoggedIn() {
    if (/(?:^|;\s*)DedeUserID=\d+/.test(document.cookie)) {
      return true;
    }
    const loginEntry = document.querySelector('.header-login-entry, .go-login-btn');
    if (loginEntry) {
      return false;
    }
    return true;
  }

  // 检测页面是否已弹出登录弹窗
  function isLoginModalVisible() {
    return Boolean(document.querySelector('.bili-mini-mask, .bili-mini-login-wrapper'));
  }

  // 检测当前焦点是否在可输入元素中
  function isUserTyping() {
    const active = document.activeElement;
    if (!active) return false;
    const tag = active.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable;
  }

  // 将 rgb/rgba 字符串转换为 HEX
  function rgbToHex(rgb) {
    if (!rgb || typeof rgb !== 'string') return null;
    const rgbMatch = rgb.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
    if (!rgbMatch) return null;

    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);

    return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1).toUpperCase();
  }

  // 检查元素是否带有已点赞语义标记
  function hasLikedSemanticState(element) {
    const classList = element.classList;
    if (
      classList.contains('on') ||
      classList.contains('active') ||
      classList.contains('is-active') ||
      classList.contains('liked') ||
      element.getAttribute('aria-pressed') === 'true'
    ) {
      return true;
    }

    if (element.querySelector('.on, .active, .is-active')) {
      return true;
    }

    return false;
  }

  // 查找点赞按钮并综合判断状态：liked / unliked / unknown
  function getLikeButtonInfo() {
    for (const candidate of BUTTON_SELECTORS) {
      const element = document.querySelector(candidate.selector);
      if (!element) continue;

      const computedStyle = window.getComputedStyle(element);
      const hexColor = rgbToHex(computedStyle.color);
      const isHovered = element.matches(':hover');

      // 1. 优先使用 DOM 语义状态
      if (hasLikedSemanticState(element)) {
        return {
          found: true,
          element,
          buttonType: candidate.type,
          hexColor: hexColor || '未知',
          likeState: 'liked',
          needsLike: false
        };
      }

      // 2. 颜色辅助判断（排除鼠标悬停高亮色误判）
      if (hexColor && LIKED_COLORS.has(hexColor) && !isHovered) {
        return {
          found: true,
          element,
          buttonType: candidate.type,
          hexColor,
          likeState: 'liked',
          needsLike: false
        };
      }

      if (hexColor && UNLIKED_COLORS.has(hexColor)) {
        return {
          found: true,
          element,
          buttonType: candidate.type,
          hexColor,
          likeState: 'unliked',
          needsLike: true
        };
      }

      // 3. 遵循 .on 规范的按钮默认未带 .on 即未点赞
      if (candidate.hasOnClassConvention) {
        return {
          found: true,
          element,
          buttonType: candidate.type,
          hexColor: hexColor || '未知',
          likeState: 'unliked',
          needsLike: true
        };
      }

      return {
        found: true,
        element,
        buttonType: candidate.type,
        hexColor: hexColor || '未知',
        likeState: 'unknown',
        needsLike: false
      };
    }

    return {
      found: false,
      element: null,
      buttonType: '未知',
      hexColor: null,
      likeState: 'unknown',
      needsLike: false
    };
  }

  // 按需等待点赞按钮挂载，找到或超时后立即断开监听
  function waitForLikeButton(taskVideoKey, timeoutMs, onReady) {
    const immediate = getLikeButtonInfo();
    if (immediate.found) {
      onReady(immediate);
      return;
    }

    if (!document.body) {
      onReady(immediate);
      return;
    }

    let settled = false;
    const finish = info => {
      if (settled) return;
      settled = true;
      if (buttonWaitObserver) {
        buttonWaitObserver.disconnect();
        buttonWaitObserver = null;
      }
      if (getVideoKey(window.location.href) === taskVideoKey) {
        onReady(info);
      }
    };

    buttonWaitObserver = new MutationObserver(() => {
      const info = getLikeButtonInfo();
      if (info.found) {
        finish(info);
      }
    });

    buttonWaitObserver.observe(document.body, {
      childList: true,
      subtree: true
    });

    scheduleTimer(() => {
      finish(getLikeButtonInfo());
    }, timeoutMs);
  }

  // 安全模拟键盘按键 Q
  function simulateKeyPress(key) {
    if (isUserTyping()) {
      log('用户正在输入框内打字，跳过模拟键盘按键');
      return false;
    }
    log('模拟键盘按键:', key);
    const upper = key.toUpperCase();
    const keyCode = upper.charCodeAt(0);
    const eventInit = {
      key,
      code: 'Key' + upper,
      keyCode,
      which: keyCode,
      bubbles: true,
      cancelable: true
    };
    document.dispatchEvent(new KeyboardEvent('keydown', eventInit));
    document.dispatchEvent(new KeyboardEvent('keyup', eventInit));
    return true;
  }

  // 检查点赞按钮状态并执行点赞
  function checkAndLikeButton(options = {}) {
    const { force = false, onComplete = null } = options;

    const finishTask = result => {
      isProcessing = false;
      if (typeof onComplete === 'function') {
        onComplete(result);
      }
    };

    if (!force && !settings.enabled) {
      updateIconState(IconStates.DEFAULT);
      if (typeof onComplete === 'function') {
        onComplete({ success: false, status: 'disabled', message: '插件已暂停' });
      }
      return;
    }

    if (!isVideoPage()) {
      updateIconState(IconStates.DEFAULT);
      if (typeof onComplete === 'function') {
        onComplete({ success: false, status: 'not_video', message: '当前不是视频页面' });
      }
      return;
    }

    if (!force && document.visibilityState === 'hidden') {
      pendingVisibilityCheck = true;
      log('页面处于后台，等待切回可见后检测');
      return;
    }

    const taskVideoKey = getVideoKey(window.location.href);

    if (isProcessing) {
      log('正在执行检测中，跳过重复触发');
      if (typeof onComplete === 'function') {
        onComplete({ success: false, status: 'busy', message: '正在执行点赞检测，请稍候' });
      }
      return;
    }

    if (!force && processedVideos.has(taskVideoKey)) {
      log('当前视频已处理过，跳过检测:', taskVideoKey);
      return;
    }

    const now = Date.now();
    if (!force && now - lastCheckTime < CHECK_COOLDOWN_MS) {
      log('冷却时间内，跳过检测');
      return;
    }

    if (!isUserLoggedIn()) {
      log('未检测到登录状态，跳过自动点赞');
      likeFailureStatus = {
        failed: true,
        buttonType: '未登录',
        reason: '请先登录 B 站账号后再使用自动点赞'
      };
      processedVideos.add(taskVideoKey);
      updateIconState(IconStates.DEFAULT);
      if (typeof onComplete === 'function') {
        onComplete({ success: false, status: 'not_logged_in', message: likeFailureStatus.reason });
      }
      return;
    }

    lastCheckTime = now;
    isProcessing = true;
    pendingVisibilityCheck = false;
    resetFailureStatus();
    updateIconState(IconStates.ACTIVE);

    waitForLikeButton(taskVideoKey, force ? 3000 : BUTTON_WAIT_TIMEOUT_MS, info => {
      if (getVideoKey(window.location.href) !== taskVideoKey) {
        finishTask({ success: false, status: 'navigated', message: '已切换视频' });
        return;
      }

      if (!info.found) {
        log('等待超时，未找到点赞按钮');
        updateIconState(IconStates.DEFAULT);
        finishTask({ success: false, status: 'not_found', message: '未找到点赞按钮，请稍后重试' });
        return;
      }

      if (info.likeState === 'liked') {
        log('视频已点赞，无需操作');
        processedVideos.add(taskVideoKey);
        updateIconState(IconStates.SUCCESS);
        finishTask({ success: true, status: 'already_liked', message: '该视频已点赞' });
        return;
      }

      if (info.likeState === 'unknown') {
        log('无法确认点赞状态，保守跳过');
        updateIconState(IconStates.DEFAULT);
        finishTask({ success: false, status: 'unknown', message: '无法确认点赞状态，已跳过' });
        return;
      }

      log('执行点击点赞');
      info.element.click();

      scheduleTimer(() => {
        if (getVideoKey(window.location.href) !== taskVideoKey) {
          finishTask({ success: false, status: 'navigated', message: '已切换视频' });
          return;
        }

        if (isLoginModalVisible()) {
          log('检测到登录弹窗，停止重试');
          likeFailureStatus = {
            failed: true,
            buttonType: info.buttonType,
            reason: '账号未登录，请先登录后重试'
          };
          processedVideos.add(taskVideoKey);
          updateIconState(IconStates.DEFAULT);
          finishTask({ success: false, status: 'not_logged_in', message: likeFailureStatus.reason });
          return;
        }

        const afterClickInfo = getLikeButtonInfo();
        if (afterClickInfo.found && afterClickInfo.likeState === 'liked') {
          log('点击点赞成功');
          processedVideos.add(taskVideoKey);
          resetFailureStatus();
          incrementLikeStats();
          updateIconState(IconStates.SUCCESS);
          finishTask({ success: true, status: 'liked', message: '点赞成功' });
          return;
        }

        if (!settings.enableKeyFallback) {
          likeFailureStatus = {
            failed: true,
            buttonType: info.buttonType,
            reason: '点击未生效（已关闭快捷键兜底）'
          };
          processedVideos.add(taskVideoKey);
          updateIconState(IconStates.ERROR);
          finishTask({ success: false, status: 'failed', message: likeFailureStatus.reason });
          return;
        }

        log('点击未生效，尝试安全模拟键盘 Q');
        const keySent = simulateKeyPress('q');
        if (!keySent) {
          likeFailureStatus = {
            failed: true,
            buttonType: info.buttonType,
            reason: '点击未生效，且检测到正在输入，已跳过快捷键重试'
          };
          processedVideos.add(taskVideoKey);
          updateIconState(IconStates.ERROR);
          finishTask({ success: false, status: 'failed', message: likeFailureStatus.reason });
          return;
        }

        scheduleTimer(() => {
          if (getVideoKey(window.location.href) !== taskVideoKey) {
            finishTask({ success: false, status: 'navigated', message: '已切换视频' });
            return;
          }

          const afterKeyInfo = getLikeButtonInfo();
          if (afterKeyInfo.found && afterKeyInfo.likeState === 'liked') {
            log('键盘模拟点赞成功');
            processedVideos.add(taskVideoKey);
            resetFailureStatus();
            incrementLikeStats();
            updateIconState(IconStates.SUCCESS);
            finishTask({ success: true, status: 'liked', message: '点赞成功' });
          } else {
            log('点赞操作最终失败');
            likeFailureStatus = {
              failed: true,
              buttonType: afterKeyInfo.buttonType || info.buttonType,
              reason: '尝试点击和键盘模拟均未生效'
            };
            processedVideos.add(taskVideoKey);
            updateIconState(IconStates.ERROR);
            finishTask({ success: false, status: 'failed', message: likeFailureStatus.reason });
          }
        }, VERIFY_AFTER_KEY_MS);
      }, VERIFY_AFTER_CLICK_MS);
    });
  }

  // 播放进度触发模式：监听 <video> 达到目标播放百分比后触发点赞
  function setupProgressTrigger(taskVideoKey) {
    clearVideoProgressMonitor();

    const attachToVideo = videoEl => {
      if (!videoEl || getVideoKey(window.location.href) !== taskVideoKey) return;

      let lastTick = 0;
      const onTimeUpdate = () => {
        const now = Date.now();
        if (now - lastTick < 1000) return;
        lastTick = now;

        if (!settings.enabled || getVideoKey(window.location.href) !== taskVideoKey) {
          clearVideoProgressMonitor();
          return;
        }

        const duration = videoEl.duration;
        if (!Number.isFinite(duration) || duration <= 0) return;

        const percent = (videoEl.currentTime / duration) * 100;
        if (percent >= settings.progressPercent) {
          log(`播放进度达到 ${percent.toFixed(1)}% >= ${settings.progressPercent}%，触发点赞`);
          clearVideoProgressMonitor();
          checkAndLikeButton();
        }
      };

      videoEl.addEventListener('timeupdate', onTimeUpdate);
      videoProgressCleanup = () => {
        videoEl.removeEventListener('timeupdate', onTimeUpdate);
      };

      // 如果切入时进度已达标，立即评估一次
      onTimeUpdate();
    };

    const existingVideo = document.querySelector('.bpx-player-video-wrap video, video');
    if (existingVideo) {
      attachToVideo(existingVideo);
      return;
    }

    if (!document.body) return;

    videoWaitObserver = new MutationObserver(() => {
      const foundVideo = document.querySelector('.bpx-player-video-wrap video, video');
      if (foundVideo) {
        if (videoWaitObserver) {
          videoWaitObserver.disconnect();
          videoWaitObserver = null;
        }
        attachToVideo(foundVideo);
      }
    });

    videoWaitObserver.observe(document.body, {
      childList: true,
      subtree: true
    });

    // 超时未找到视频标签时回退到普通检测
    scheduleTimer(() => {
      if (videoWaitObserver) {
        videoWaitObserver.disconnect();
        videoWaitObserver = null;
        if (getVideoKey(window.location.href) === taskVideoKey && settings.enabled) {
          checkAndLikeButton();
        }
      }
    }, VIDEO_WAIT_TIMEOUT_MS);
  }

  // 根据当前配置为视频页安排自动点赞任务
  function scheduleAutoLikeForCurrentVideo() {
    clearPendingWork();
    pendingVisibilityCheck = false;

    if (!isVideoPage()) {
      updateIconState(IconStates.DEFAULT);
      return;
    }

    if (!settings.enabled) {
      updateIconState(IconStates.DEFAULT);
      return;
    }

    const taskVideoKey = getVideoKey(window.location.href);
    if (processedVideos.has(taskVideoKey)) {
      const info = getLikeButtonInfo();
      if (info.found && info.likeState === 'liked') {
        updateIconState(IconStates.SUCCESS);
      }
      return;
    }

    updateIconState(IconStates.ACTIVE);

    if (settings.triggerMode === 'progress') {
      log(`等待视频播放进度达到 ${settings.progressPercent}%`);
      setupProgressTrigger(taskVideoKey);
    } else {
      const delayMs = settings.delaySeconds * 1000;
      log(`等待 ${settings.delaySeconds} 秒后检测点赞`);
      scheduleTimer(() => checkAndLikeButton(), delayMs);
    }
  }

  // 处理页面/SPA 路由切换
  function handleNavigation(newUrl = window.location.href) {
    if (newUrl === currentUrl && getVideoKey(newUrl) === currentVideoKey) {
      return;
    }

    currentUrl = newUrl;
    const newVideoKey = getVideoKey(newUrl);

    if (newVideoKey !== currentVideoKey) {
      log('检测到路由/视频切换:', currentVideoKey, '->', newVideoKey);
      currentVideoKey = newVideoKey;
      clearPendingWork();
      isProcessing = false;
      pendingVisibilityCheck = false;
      resetFailureStatus();
      scheduleAutoLikeForCurrentVideo();
    }
  }

  // 监听配置实时变更（无需刷新页面）
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'sync') return;

    const updated = { ...settings };
    let changed = false;
    for (const key of Object.keys(DEFAULT_SETTINGS)) {
      if (changes[key]) {
        updated[key] = changes[key].newValue;
        changed = true;
      }
    }

    if (!changed) return;
    const wasEnabled = settings.enabled;
    settings = normalizeSettings(updated);
    log('配置已更新:', settings);

    if (!settings.enabled) {
      clearPendingWork();
      pendingVisibilityCheck = false;
      updateIconState(IconStates.DEFAULT);
      return;
    }

    // 开关从关变为开，或触发策略改变且当前视频尚未处理，重新调度
    if (!isProcessing && isVideoPage() && !processedVideos.has(getVideoKey(window.location.href))) {
      if (!wasEnabled || changes.triggerMode || changes.delaySeconds || changes.progressPercent) {
        scheduleAutoLikeForCurrentVideo();
      }
    }
  });

  // 监听来自 background 与 popup 的消息
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (!request || !request.action) return;

    if (request.action === 'urlChanged') {
      handleNavigation(request.url || window.location.href);
      sendResponse({ success: true });
      return;
    }

    if (request.action === 'checkLikeButton') {
      const info = getLikeButtonInfo();
      const videoKey = getVideoKey(window.location.href);
      sendResponse({
        found: info.found,
        buttonType: info.buttonType,
        likeState: info.likeState,
        needsLike: info.needsLike,
        loggedIn: isUserLoggedIn(),
        isVideoPage: isVideoPage(),
        processed: processedVideos.has(videoKey),
        isProcessing,
        enabled: settings.enabled,
        likeFailure: likeFailureStatus
      });
      return;
    }

    if (request.action === 'manualLike') {
      checkAndLikeButton({
        force: true,
        onComplete: result => {
          const latestInfo = getLikeButtonInfo();
          sendResponse({
            ...result,
            found: latestInfo.found,
            buttonType: latestInfo.buttonType,
            likeState: latestInfo.likeState,
            needsLike: latestInfo.needsLike,
            loggedIn: isUserLoggedIn(),
            likeFailure: likeFailureStatus
          });
        }
      });
      return true; // 异步响应保持通道开放
    }
  });

  // 浏览器前进/后退事件
  window.addEventListener('popstate', () => {
    handleNavigation(window.location.href);
  });

  window.addEventListener('hashchange', () => {
    handleNavigation(window.location.href);
  });

  // 后台标签页切回前台时补执行
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && pendingVisibilityCheck && settings.enabled) {
      pendingVisibilityCheck = false;
      scheduleTimer(() => checkAndLikeButton(), 1000);
    }
  });

  // 加载配置后初始化
  function initialize() {
    chrome.storage.sync.get(DEFAULT_SETTINGS, result => {
      if (!chrome.runtime.lastError && result) {
        settings = normalizeSettings(result);
      }
      scheduleAutoLikeForCurrentVideo();
    });
  }

  initialize();
})();
