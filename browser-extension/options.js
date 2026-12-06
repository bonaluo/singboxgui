'use strict';

const STORAGE_KEY = 'dockSettings';
const EXPERIENCE_KEY = 'experienceSettings';
const DEFAULTS = { enabled: true, side: 'right' };
const EXPERIENCE_DEFAULTS = { webRequestEnabled: true, includeSubframes: false };
const area = chrome.storage.sync || chrome.storage.local;
const areaName = chrome.storage.sync ? 'sync' : 'local';
const experienceArea = chrome.storage.local;

const enabledInput = document.getElementById('enabled');
const sideButtons = [...document.querySelectorAll('[data-side]')];
const webRequestEnabledInput = document.getElementById('webRequestEnabled');
const includeSubframesInput = document.getElementById('includeSubframes');
const toast = document.getElementById('toast');

let settings = { ...DEFAULTS };
let experienceSettings = { ...EXPERIENCE_DEFAULTS };
let toastTimer = 0;
let toastHideTimer = 0;

const normalize = (value) => ({
  enabled: value?.enabled !== false,
  side: value?.side === 'left' ? 'left' : 'right',
});

const normalizeExperience = (value) => ({
  webRequestEnabled: value?.webRequestEnabled !== false,
  includeSubframes: value?.includeSubframes === true,
});

const renderExperience = () => {
  if (webRequestEnabledInput) webRequestEnabledInput.checked = experienceSettings.webRequestEnabled;
  if (includeSubframesInput) includeSubframesInput.checked = experienceSettings.includeSubframes;
};

const render = () => {
  enabledInput.checked = settings.enabled;
  for (const button of sideButtons) {
    const on = button.dataset.side === settings.side;
    button.classList.toggle('is-on', on);
    button.setAttribute('aria-pressed', String(on));
  }
};

const showToast = (text) => {
  if (!toast) return;
  toast.textContent = text;
  toast.hidden = false;
  clearTimeout(toastHideTimer);
  requestAnimationFrame(() => toast.classList.add('show'));
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.remove('show');
    toastHideTimer = setTimeout(() => {
      toast.hidden = true;
    }, 200);
  }, 1600);
};

const save = (patch) => {
  settings = { ...settings, ...patch };
  render();
  try {
    area.set({ [STORAGE_KEY]: settings }, () => {
      const error = chrome.runtime.lastError;
      showToast(error ? `保存失败：${error.message}` : '已保存');
    });
  } catch (error) {
    showToast(`保存失败：${error?.message || error}`);
  }
};

const saveExperience = (patch) => {
  experienceSettings = { ...experienceSettings, ...patch };
  renderExperience();
  try {
    experienceArea.set({ [EXPERIENCE_KEY]: experienceSettings }, () => {
      const error = chrome.runtime.lastError;
      showToast(error ? `保存失败：${error.message}` : '已保存');
    });
  } catch (error) {
    showToast(`保存失败：${error?.message || error}`);
  }
};

enabledInput.addEventListener('change', () => save({ enabled: enabledInput.checked }));

for (const button of sideButtons) {
  button.addEventListener('click', () => {
    if (button.dataset.side !== settings.side) save({ side: button.dataset.side });
  });
}

webRequestEnabledInput?.addEventListener('change', () =>
  saveExperience({ webRequestEnabled: webRequestEnabledInput.checked }),
);
includeSubframesInput?.addEventListener('change', () =>
  saveExperience({ includeSubframes: includeSubframesInput.checked }),
);

chrome.storage.onChanged.addListener((changes, changedArea) => {
  if (changedArea !== areaName || !changes[STORAGE_KEY]) return;
  settings = normalize(changes[STORAGE_KEY].newValue);
  render();
});

chrome.storage.onChanged.addListener((changes, changedArea) => {
  if (changedArea !== 'local' || !changes[EXPERIENCE_KEY]) return;
  experienceSettings = normalizeExperience(changes[EXPERIENCE_KEY].newValue);
  renderExperience();
});

const read = () =>
  new Promise((resolve) => {
    try {
      area.get(STORAGE_KEY, (data) => resolve(normalize(data?.[STORAGE_KEY])));
    } catch {
      resolve({ ...DEFAULTS });
    }
  });

const readExperience = () =>
  new Promise((resolve) => {
    try {
      experienceArea.get(EXPERIENCE_KEY, (data) => resolve(normalizeExperience(data?.[EXPERIENCE_KEY])));
    } catch {
      resolve({ ...EXPERIENCE_DEFAULTS });
    }
  });

read().then((value) => {
  settings = value;
  render();
});

readExperience().then((value) => {
  experienceSettings = value;
  renderExperience();
});
