'use strict';

const SERVICE_RETRY_DELAYS_MS = [0, 300, 800];
const errorStore = chrome.storage.session || chrome.storage.local;

const serviceStatus = document.getElementById('serviceStatus');
const serviceText = document.getElementById('serviceText');
const pageHost = document.getElementById('pageHost');
const failedBox = document.getElementById('failed');
const failedText = document.getElementById('failedText');
const notice = document.getElementById('notice');
const quickButtons = [...document.querySelectorAll('.quick-btn')];

const state = {
  tab: null,
  failedHost: '',
  failedError: '',
  busy: false,
  noticeTimer: 0,
};

const send = (message) =>
  new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(response);
    });
  });

const sendTab = (tabId, message) =>
  new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, message, (response) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(response);
    });
  });

const queryTabs = () =>
  new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve(tabs || []));
  });

const storageGet = (key) =>
  new Promise((resolve) => errorStore.get(key, (data) => resolve(data || {})));

const modeLabel = (mode) => (mode === 'direct' ? '直连' : mode === 'proxy' ? '代理' : '自动');

const setService = (status, port = 0) => {
  serviceStatus.dataset.state = status;
  if (status === 'online') {
    serviceText.textContent = port ? `在线 · ${port}` : '服务在线';
    serviceStatus.title = '插件服务已连接，点击重新检测';
  } else if (status === 'checking') {
    serviceText.textContent = '检测中';
    serviceStatus.title = '正在检测插件服务';
  } else {
    serviceText.textContent = '服务未连接';
    serviceStatus.title = '未检测到插件服务，点击重新检测';
  }
};

const probeService = async () => {
  const response = await send({ type: 'targets' });
  const connected = (response?.results || []).filter((item) => item && item.port);
  return connected[0]?.port || 0;
};

const loadService = async () => {
  setService('checking');
  let port = 0;
  for (let attempt = 0; attempt < SERVICE_RETRY_DELAYS_MS.length; attempt++) {
    const delay = SERVICE_RETRY_DELAYS_MS[attempt];
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    try {
      port = await probeService();
    } catch {
      port = 0;
    }
    if (port) break;
  }
  setService(port ? 'online' : 'offline', port);
};

const showNotice = (text, tone = 'err') => {
  if (!notice) return;
  notice.textContent = text;
  notice.dataset.tone = tone;
  notice.hidden = false;
  clearTimeout(state.noticeTimer);
  state.noticeTimer = setTimeout(() => {
    notice.hidden = true;
  }, 4200);
};

const setQuickDisabled = (value) => {
  for (const button of quickButtons) button.disabled = value;
};

const override = async (mode) => {
  const domain = state.failedHost;
  if (!domain || state.busy) return;
  state.busy = true;
  setQuickDisabled(true);
  try {
    const response = await send({ type: 'override', domain, mode });
    if (response?.ok) {
      showNotice(`已把 ${domain} 设为${modeLabel(mode)}`, 'ok');
    } else {
      const detail = (response?.results || [])
        .filter((entry) => !entry.ok)
        .map(
          (entry) =>
            entry.error || entry.result?.error || (entry.status ? `HTTP ${entry.status}` : '失败'),
        )
        .join('；');
      showNotice(`切换失败：${response?.error || detail || '未知错误'}`, 'err');
    }
  } catch (error) {
    showNotice(`切换失败：${error?.message || error}`, 'err');
  } finally {
    state.busy = false;
    setQuickDisabled(false);
  }
};

const openPanel = async () => {
  const tab = state.tab;
  if (!tab?.id) {
    showNotice('没有可用的标签页', 'err');
    return;
  }
  if (!/^https?:/i.test(tab.url || '')) {
    showNotice('当前页面不支持完整面板', 'err');
    return;
  }
  try {
    const response = await sendTab(tab.id, { type: 'openPanel' });
    if (response?.ok) {
      window.close();
    } else {
      showNotice('当前页面无法打开完整面板', 'err');
    }
  } catch {
    showNotice('网页可能未加载成功，无法打开完整面板；可在上方直接切换策略。', 'err');
  }
};

serviceStatus.addEventListener('click', () => {
  loadService();
});

for (const button of quickButtons) {
  button.addEventListener('click', () => override(button.dataset.mode));
}

document.getElementById('openPanel').addEventListener('click', openPanel);

document.getElementById('openSettings').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

const init = async () => {
  const tabs = await queryTabs();
  state.tab = tabs[0] || null;
  let url = null;
  try {
    url = new URL(state.tab?.url || '');
  } catch {
    url = null;
  }
  if (url && /^https?:$/.test(url.protocol)) {
    pageHost.textContent = url.hostname;
    pageHost.title = url.hostname;
  } else {
    pageHost.textContent = '当前页面不支持';
  }
  if (state.tab?.id != null) {
    try {
      const key = `failed:${state.tab.id}`;
      const data = await storageGet(key);
      const failed = data[key];
      if (failed?.host) {
        state.failedHost = failed.host;
        state.failedError = failed.error || '';
        failedText.textContent = `本页加载失败：${failed.host}${
          failed.error ? `（${failed.error}）` : ''
        }，可在下方直接切换。`;
        failedBox.hidden = false;
      }
    } catch {}
  }
  await loadService();
};

init();
