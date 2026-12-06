'use strict';

/**
 * 网页边缘吸附悬浮条（内容脚本）。
 * - 默认吸附在网页视口右侧，鼠标悬浮时向页面内侧滑出快捷按钮，移开后自动收起；
 * - 可拖动到左侧，位置写入 chrome.storage，所有站点共享；
 * - 设置页可整体关闭吸附，已打开的页面通过 storage.onChanged 即时生效；
 * - 「完整面板」按钮交给 panel.js（同一隔离环境中的全局对象）。
 */
(() => {
  if (window.top !== window) return;
  if (!/^https?:$/.test(location.protocol)) return;
  // XML/SVG 等非 HTML 文档里 createElement('div') 没有 style，直接跳过 UI 注入
  if (document.contentType && document.contentType.toLowerCase() !== 'text/html') return;
  if (!(document.documentElement instanceof HTMLElement)) return;

  const HOST_ID = 'gui-singbox-dock-host';
  const STORAGE_KEY = 'dockSettings';
  const DEFAULT_SETTINGS = { enabled: true, side: 'right' };
  const COLLAPSE_DELAY_MS = 320;
  const STATE_TIMEOUT_MS = 3500;
  const OVERRIDE_TIMEOUT_MS = 8000;
  const MODE_LABELS = { direct: '直连', proxy: '代理', auto: '自动' };

  if (globalThis.__GUI_SINGBOX_DOCK__) return;
  globalThis.__GUI_SINGBOX_DOCK__ = true;

  let settings = { ...DEFAULT_SETTINGS };
  let host = null;
  let shadow = null;
  let dock = null;
  let handle = null;
  let panel = null;
  let hostLabel = null;
  let hint = null;
  const modeButtons = new Map();

  let expanded = false;
  let refreshing = false;
  let overriding = false;
  let overrideSeq = 0;
  let dockGen = 0;
  let suppressFocusExpand = false;
  let pointerFocus = false;
  let keyboardFocus = false;
  let online = null;
  let appliedMode = '';
  let lastStateAt = 0;
  let stateSeq = 0;
  let collapseTimer = 0;
  let feedbackTimer = 0;

  let dragging = false;
  let dragMoved = false;
  let dragPointerId = null;
  let dragStartX = 0;
  let suppressClick = false;

  const storeArea = () => chrome.storage.sync || chrome.storage.local;

  const readSettings = () =>
    new Promise((resolve) => {
      try {
        storeArea().get(STORAGE_KEY, (data) => {
          const value = data && data[STORAGE_KEY];
          resolve({
            ...DEFAULT_SETTINGS,
            ...(value && typeof value === 'object' ? value : {}),
          });
        });
      } catch {
        resolve({ ...DEFAULT_SETTINGS });
      }
    });

  const writeSettings = (patch) => {
    settings = { ...settings, ...patch };
    try {
      storeArea().set({ [STORAGE_KEY]: settings });
    } catch {}
  };

  const send = (message, timeoutMs) =>
    new Promise((resolve, reject) => {
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(value);
      };
      const timer = setTimeout(
        () => finish(reject, new Error('插件服务响应超时')),
        timeoutMs,
      );
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const error = chrome.runtime.lastError;
          if (error) finish(reject, new Error(error.message));
          else finish(resolve, response);
        });
      } catch (error) {
        finish(reject, error);
      }
    });

  const CSS = `
    .dock,
    .dock * {
      box-sizing: border-box;
    }

    .dock {
      --bg: #f1f3f5;      --surface: #fdfdfe;
      --btn: #f7f8fa;
      --hover: #eef1f5;
      --text: #191c22;
      --text-2: #596273;
      --text-3: #7a8494;
      --line: rgba(25, 28, 34, 0.1);
      --line-strong: rgba(25, 28, 34, 0.18);
      --direct: #0f7a4a;
      --direct-soft: rgba(15, 122, 74, 0.1);
      --proxy: #2557c7;
      --proxy-soft: rgba(37, 87, 199, 0.1);
      --danger: #b42318;
      --danger-soft: rgba(180, 35, 24, 0.09);
      --focus: #2557c7;
      position: relative;
      display: flex;
      align-items: center;
      font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei",
        system-ui, sans-serif;
      color: var(--text);
      color-scheme: light dark;
      text-align: left;
      letter-spacing: normal;
      word-spacing: normal;
      text-transform: none;
      text-indent: 0;
      white-space: normal;
      direction: ltr;
      pointer-events: auto;
      user-select: none;
      -webkit-user-select: none;
      -webkit-font-smoothing: antialiased;
    }

    @media (prefers-color-scheme: dark) {
      .dock {
        --bg: #15171c;
        --surface: #1c1f26;
        --btn: #22262e;
        --hover: #2a2f38;
        --text: #e9ecf1;
        --text-2: #a3abba;
        --text-3: #7f8999;
        --line: rgba(233, 236, 241, 0.09);
        --line-strong: rgba(233, 236, 241, 0.18);
        --direct: #4ade80;
        --direct-soft: rgba(74, 222, 128, 0.12);
        --proxy: #7aa2ff;
        --proxy-soft: rgba(122, 162, 255, 0.13);
        --danger: #ff8a80;
        --danger-soft: rgba(255, 138, 128, 0.12);
        --focus: #7aa2ff;
      }
    }

    .handle {
      pointer-events: auto;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 4px;
      width: 18px;
      height: 64px;
      padding: 0;
      border: 1px solid var(--line-strong);
      border-right: 0;
      border-radius: 9px 0 0 9px;
      background: var(--bg);
      color: var(--proxy);
      box-shadow: -2px 0 10px rgba(15, 20, 30, 0.14);
      opacity: 0.72;
      cursor: grab;
      touch-action: none;
      transition:
        opacity 0.16s ease,
        box-shadow 0.16s ease;
    }

    .dock[data-side="left"] .handle {
      border-right: 1px solid var(--line-strong);
      border-left: 0;
      border-radius: 0 9px 9px 0;
      box-shadow: 2px 0 10px rgba(15, 20, 30, 0.14);
    }

    .handle:hover,
    .handle:focus-visible,
    .dock.is-open .handle {
      opacity: 1;
    }

    .handle:focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: -2px;
    }

    .dock.is-dragging .handle {
      cursor: grabbing;
      opacity: 1;
    }

    .handle-mark {
      width: 14px;
      height: 14px;
      fill: none;
      stroke: currentColor;
      stroke-width: 1.6;
      stroke-linecap: round;
    }

    .handle-mark circle {
      fill: currentColor;
      stroke: none;
    }

    .handle-chevron {
      width: 0;
      height: 0;
      border-top: 3px solid transparent;
      border-bottom: 3px solid transparent;
      border-right: 4px solid currentColor;
      opacity: 0.65;
    }

    .dock[data-side="left"] .handle-chevron {
      transform: rotate(180deg);
    }

    .panel {
      position: absolute;
      top: 50%;
      right: calc(100% + 8px);
      width: 224px;
      padding: 10px;
      border: 1px solid var(--line);
      border-radius: 12px;
      background: var(--surface);
      box-shadow:
        0 12px 32px rgba(15, 20, 30, 0.16),
        0 2px 8px rgba(15, 20, 30, 0.08);
      transform: translateY(-50%) translateX(calc(100% + 18px));
      opacity: 0;
      visibility: hidden;
      pointer-events: none;
      transition:
        transform 0.24s cubic-bezier(0.22, 0.61, 0.36, 1),
        opacity 0.16s ease,
        visibility 0s linear 0.24s;
    }

    .dock[data-side="left"] .panel {
      right: auto;
      left: calc(100% + 8px);
      transform: translateY(-50%) translateX(calc(-100% - 18px));
    }

    .dock.is-open .panel {
      transform: translateY(-50%) translateX(0);
      opacity: 1;
      visibility: visible;
      pointer-events: auto;
      transition:
        transform 0.24s cubic-bezier(0.22, 0.61, 0.36, 1),
        opacity 0.18s ease 0.02s,
        visibility 0s;
    }

    .panel-head {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 0 2px 8px;
      color: var(--text-2);
    }

    .dot {
      flex: none;
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--text-3);
    }

    .dock[data-online="true"] .dot {
      background: var(--direct);
      box-shadow: 0 0 0 3px var(--direct-soft);
    }

    .dock[data-online="false"] .dot {
      background: var(--danger);
      box-shadow: 0 0 0 3px var(--danger-soft);
    }

    .panel-host {
      min-width: 0;
      overflow: hidden;
      font-size: 11.5px;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .modes {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 6px;
    }

    .mode-btn {
      height: 30px;
      padding: 0 4px;
      border: 1px solid var(--line-strong);
      border-radius: 8px;
      background: var(--btn);
      color: var(--text-2);
      font: inherit;
      font-size: 12px;
      cursor: pointer;
      transition:
        background 0.15s ease,
        border-color 0.15s ease,
        color 0.15s ease;
    }

    .mode-btn:hover:not(:disabled) {
      background: var(--hover);
    }

    .mode-btn:focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: 2px;
    }

    .mode-btn:disabled {
      opacity: 0.5;
      cursor: default;
    }

    .mode-btn[aria-disabled="true"] {
      opacity: 0.5;
      cursor: default;
    }

    .mode-btn[aria-disabled="true"]:hover {
      background: var(--btn);
    }

    .mode-btn[data-mode="direct"].is-on {
      border-color: var(--direct);
      background: var(--direct-soft);
      color: var(--direct);
      font-weight: 600;
    }

    .mode-btn[data-mode="proxy"].is-on {
      border-color: var(--proxy);
      background: var(--proxy-soft);
      color: var(--proxy);
      font-weight: 600;
    }

    .mode-btn[data-mode="auto"].is-on {
      border-color: var(--line-strong);
      background: var(--hover);
      color: var(--text);
      font-weight: 600;
    }

    .panel-more {
      display: flex;
      align-items: center;
      justify-content: space-between;
      width: 100%;
      margin-top: 8px;
      padding: 6px 8px;
      border: 0;
      border-radius: 7px;
      background: transparent;
      color: var(--text-2);
      font: inherit;
      font-size: 11.5px;
      text-align: left;
      cursor: pointer;
    }

    .panel-more:hover {
      background: var(--hover);
      color: var(--text);
    }

    .panel-more:focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: -2px;
    }

    .more-arrow {
      opacity: 0.6;
    }

    .hint {
      margin-top: 6px;
      padding: 0 2px;
      color: var(--text-2);
      font-size: 11px;
      line-height: 1.45;
    }

    .hint[data-tone="err"] {
      color: var(--danger);
    }

    .hint[data-tone="ok"] {
      color: var(--direct);
    }

    .hint[hidden] {
      display: none;
    }

    @media (prefers-reduced-motion: reduce) {
      .panel,
      .handle {
        transition: none !important;
      }
    }
  `;

  const MARKUP = `
    <div class="dock" data-side="right" data-online="unknown">
      <button
        type="button"
        class="handle"
        aria-label="网络体验快捷操作，悬浮展开，拖动可切换左右吸附"
        title="网络体验快捷操作"
        aria-expanded="false"
        aria-controls="gui-singbox-dock-panel"
      >
        <svg class="handle-mark" viewBox="0 0 20 20" aria-hidden="true">
          <circle cx="4" cy="10" r="2.1" />
          <path d="M6.2 10h3.3M9.6 10l3.5-4.8M9.6 10l3.5 4.8" />
          <circle cx="15" cy="5.2" r="1.9" />
          <circle cx="15" cy="14.8" r="1.9" />
        </svg>
        <span class="handle-chevron" aria-hidden="true"></span>
      </button>
      <div class="panel" id="gui-singbox-dock-panel" role="group" aria-label="域名路由快捷操作">
        <div class="panel-head">
          <span class="dot" aria-hidden="true"></span>
          <span class="panel-host">当前页面</span>
        </div>
        <div class="modes" role="group" aria-label="切换该域名的路由策略">
          <button type="button" class="mode-btn" data-mode="direct" aria-pressed="false">直连</button>
          <button type="button" class="mode-btn" data-mode="proxy" aria-pressed="false">代理</button>
          <button type="button" class="mode-btn" data-mode="auto" aria-pressed="false">自动</button>
        </div>
        <button type="button" class="panel-more" data-action="open-panel">
          <span>完整面板</span>
          <span class="more-arrow" aria-hidden="true">›</span>
        </button>
        <div class="hint" role="status" aria-live="polite" hidden></div>
      </div>
    </div>
  `;

  const setHint = (text, tone = '') => {
    if (!hint) return;
    hint.textContent = text || '';
    hint.dataset.tone = tone;
    hint.hidden = !text;
  };

  const syncButtons = () => {
    for (const button of modeButtons.values()) {
      const offline = online === false;
      // 切换中不用原生 disabled：原生禁条会让按钮失焦，键盘操作后面板会被误收起。
      button.disabled = offline;
      button.setAttribute('aria-disabled', String(offline || overriding));
    }
  };

  const setOnline = (value) => {
    online = value;
    if (dock) dock.dataset.online = value === true ? 'true' : value === false ? 'false' : 'unknown';
    syncButtons();
  };

  const applyMode = (mode) => {
    for (const [name, button] of modeButtons) {
      const on = name === mode;
      button.classList.toggle('is-on', on);
      button.setAttribute('aria-pressed', String(on));
    }
  };

  const updateHostLabel = () => {
    if (!hostLabel) return;
    const name = location.hostname || '当前页面';
    hostLabel.textContent = name;
    hostLabel.title = name;
  };

  const setExpanded = (next) => {
    if (!dock) return;
    // 同一状态不重复刷新：鼠标按下会触发 focusin，若此时刷新并禁用按钮，
    // 浏览器会吞掉本次 click（按钮在 mouseup 前被禁用）。
    if (expanded === next) return;
    expanded = next;
    dock.classList.toggle('is-open', next);
    if (handle) handle.setAttribute('aria-expanded', String(next));
    if (panel) panel.inert = !next;
    if (next) {
      clearTimeout(collapseTimer);
      updateHostLabel();
      refreshState();
    } else {
      setHint('');
    }
  };

  const scheduleCollapse = () => {
    clearTimeout(collapseTimer);
    collapseTimer = setTimeout(() => {
      if (!dock) return;
      // 只有键盘焦点才保护面板不被“鼠标离开”收起；鼠标点击后的焦点不保护，
      // 否则点过一次按钮后，移开鼠标面板会一直悬着，违背“离开自动收起”。
      if (keyboardFocus && shadow && shadow.activeElement && dock.contains(shadow.activeElement)) {
        return;
      }
      try {
        if (dock.matches(':hover')) return;
      } catch {}
      setExpanded(false);
    }, COLLAPSE_DELAY_MS);
  };

  const armFeedbackTimer = () => {
    clearTimeout(feedbackTimer);
    feedbackTimer = setTimeout(() => {
      if (!dock) return;
      if (online === false) setHint('插件服务未连接', 'err');
      else setHint('');
    }, 2600);
  };

  const refreshState = async () => {
    if (!dock || refreshing || overriding) return;
    if (online !== null && Date.now() - lastStateAt < 5000) return;
    const seq = ++stateSeq;
    const modeSeqAtStart = overrideSeq;
    refreshing = true;
    // 状态查询只用于回显当前模式，不禁用按钮：用户可以在查询返回前直接点击
    setHint('读取中…');
    try {
      const response = await send(
        { type: 'state', domain: location.hostname },
        STATE_TIMEOUT_MS,
      );
      if (seq !== stateSeq || !dock) return;
      // 期间用户已经手动切换，忽略旧状态，避免把高亮覆盖回去
      if (modeSeqAtStart !== overrideSeq) return;
      const item = (response?.results || []).find((entry) => entry?.ok && entry?.result)?.result;
      if (!response?.ok || !item) {
        setOnline(false);
        appliedMode = '';
        applyMode('');
        setHint('插件服务未连接', 'err');
      } else {
        setOnline(true);
        appliedMode =
          item.override === 'direct' || item.override === 'proxy' ? item.override : 'auto';
        applyMode(appliedMode);
        setHint('');
        lastStateAt = Date.now();
      }
    } catch (error) {
      if (seq !== stateSeq || !dock) return;
      if (modeSeqAtStart !== overrideSeq) return;
      setOnline(false);
      setHint(error?.message || '读取状态失败', 'err');
    } finally {
      if (seq === stateSeq) {
        refreshing = false;
        syncButtons();
      }
    }
  };

  const override = async (mode) => {
    if (!dock || overriding) return;
    if (online === false) {
      setHint('插件服务未连接', 'err');
      return;
    }
    const domain = location.hostname;
    if (!domain) return;
    const gen = dockGen;
    overriding = true;
    overrideSeq++;
    syncButtons();
    setHint('切换中…');
    try {
      const response = await send({ type: 'override', domain, mode }, OVERRIDE_TIMEOUT_MS);
      if (gen !== dockGen) return;
      const results = Array.isArray(response?.results) ? response.results : [];
      if (response?.ok) {
        const warning = results.map((entry) => entry?.result?.warning).filter(Boolean)[0];
        appliedMode = mode === 'direct' || mode === 'proxy' ? mode : 'auto';
        applyMode(appliedMode);
        setOnline(true);
        setHint(`已设为${MODE_LABELS[mode] || mode}${warning ? `：${warning}` : ''}`, 'ok');
        lastStateAt = Date.now();
      } else {
        const message = String(response?.error || '');
        if (/未找到插件/.test(message)) setOnline(false);
        const detail = results
          .filter((entry) => !entry.ok)
          .map(
            (entry) =>
              entry.error || entry.result?.error || (entry.status ? `HTTP ${entry.status}` : '失败'),
          )
          .join('；');
        setHint(`切换失败：${message || detail || '未知错误'}`, 'err');
      }
    } catch (error) {
      if (gen !== dockGen) return;
      setHint(`切换失败：${error?.message || error}`, 'err');
    } finally {
      if (gen !== dockGen) return;
      overriding = false;
      syncButtons();
      armFeedbackTimer();
    }
  };

  const openFullPanel = () => {
    const api = globalThis.__GUI_SINGBOX_PANEL__;
    if (!api || typeof api.open !== 'function') {
      setHint('完整面板不可用，请刷新页面后重试', 'err');
      return;
    }
    let result;
    try {
      result = api.open();
    } catch {
      setHint('完整面板打开失败，请刷新页面后重试', 'err');
      return;
    }
    if (result && typeof result.catch === 'function') {
      result.catch(() => {
        setExpanded(true);
        setHint('完整面板打开失败，请刷新页面后重试', 'err');
      });
    }
    setExpanded(false);
  };

  const applySide = () => {
    const side = settings.side === 'left' ? 'left' : 'right';
    if (dock) dock.dataset.side = side;
    if (host) {
      host.style.setProperty(side === 'right' ? 'right' : 'left', '0');
      host.style.setProperty(side === 'right' ? 'left' : 'right', 'auto');
    }
  };

  const positionDuringDrag = (dx) => {
    if (!host) return;
    const limit = Math.max(80, window.innerWidth - 48);
    const clamped = Math.max(-limit, Math.min(limit, dx));
    if (settings.side === 'left') {
      host.style.setProperty('left', `${clamped}px`);
      host.style.setProperty('right', 'auto');
    } else {
      host.style.setProperty('right', `${-clamped}px`);
      host.style.setProperty('left', 'auto');
    }
  };

  const onHandlePointerDown = (event) => {
    if (event.button !== 0 || !dock) return;
    dragging = true;
    dragMoved = false;
    dragPointerId = event.pointerId;
    dragStartX = event.clientX;
    suppressClick = false;
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {}
  };

  const onHandlePointerMove = (event) => {
    if (!dragging || event.pointerId !== dragPointerId || !dock) return;
    const dx = event.clientX - dragStartX;
    if (!dragMoved && Math.abs(dx) < 8) return;
    if (!dragMoved) {
      dragMoved = true;
      dock.classList.add('is-dragging');
      setExpanded(false);
    }
    event.preventDefault();
    positionDuringDrag(dx);
  };

  const resetDrag = () => {
    dragging = false;
    dragMoved = false;
    dragPointerId = null;
    if (dock) dock.classList.remove('is-dragging');
    applySide();
  };

  const onHandlePointerUp = (event) => {
    if (!dragging) return;
    const moved = dragMoved;
    if (dragPointerId !== null) {
      try {
        handle.releasePointerCapture(dragPointerId);
      } catch {}
    }
    resetDrag();
    if (!moved) return;
    suppressClick = true;
    // 拖动结束后浏览器可能补发 click；无论有没有补发，都尽快复位
    setTimeout(() => {
      suppressClick = false;
    }, 0);
    const side = event.clientX < window.innerWidth / 2 ? 'left' : 'right';
    if (side !== settings.side) {
      writeSettings({ side });
      applySide();
    }
  };

  const onHandlePointerCancel = () => {
    if (!dragging) return;
    resetDrag();
  };

  const ensureUI = () => {
    if (host) return;
    host = document.createElement('div');
    host.id = HOST_ID;
    const style = host.style;
    style.setProperty('position', 'fixed');
    style.setProperty('top', 'calc(50% - 32px)');
    style.setProperty('right', '0');
    style.setProperty('z-index', '2147483646');
    style.setProperty('display', 'block');
    style.setProperty('visibility', 'visible');
    style.setProperty('opacity', '1');
    style.setProperty('transform', 'none');
    style.setProperty('filter', 'none');
    style.setProperty('clip-path', 'none');
    style.setProperty('margin', '0');
    style.setProperty('padding', '0');
    style.setProperty('border', '0');
    style.setProperty('background', 'transparent');
    style.setProperty('width', 'auto');
    style.setProperty('height', 'auto');
    style.setProperty('line-height', '0');
    style.setProperty('pointer-events', 'none');

    document.documentElement.appendChild(host);
    // 封闭 shadow：页面脚本无法读取/点击吸附条内部，避免伪造或代为操作
    shadow = host.attachShadow({ mode: 'closed' });

    let sheet = null;
    try {
      sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      shadow.adoptedStyleSheets = [sheet];
    } catch {
      sheet = null;
    }

    shadow.innerHTML = MARKUP;
    if (!sheet) {
      const fallback = document.createElement('style');
      fallback.textContent = CSS;
      shadow.prepend(fallback);
    }

    dock = shadow.querySelector('.dock');
    handle = shadow.querySelector('.handle');
    panel = shadow.querySelector('.panel');
    hostLabel = shadow.querySelector('.panel-host');
    hint = shadow.querySelector('.hint');

    for (const button of shadow.querySelectorAll('[data-mode]')) {
      const mode = button.dataset.mode;
      modeButtons.set(mode, button);
      button.addEventListener('click', (event) => {
        if (!event.isTrusted) return;
        if (!overriding) override(mode);
      });
    }

    const moreButton = shadow.querySelector('[data-action="open-panel"]');
    if (moreButton) {
      moreButton.addEventListener('click', (event) => {
        if (event.isTrusted) openFullPanel();
      });
    }

    handle.addEventListener('pointerdown', onHandlePointerDown);
    handle.addEventListener('pointermove', onHandlePointerMove);
    handle.addEventListener('pointerup', onHandlePointerUp);
    handle.addEventListener('pointercancel', onHandlePointerCancel);
    handle.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      if (suppressClick) {
        suppressClick = false;
        return;
      }
      // 鼠标悬浮已经展开；键盘激活（detail=0）时补一个显式切换
      if (event.detail === 0) {
        keyboardFocus = true;
        setExpanded(!expanded);
      }
    });

    dock.addEventListener('pointerenter', () => {
      clearTimeout(collapseTimer);
      setExpanded(true);
    });
    dock.addEventListener('pointerleave', scheduleCollapse);
    dock.addEventListener('pointerdown', () => {
      pointerFocus = true;
      keyboardFocus = false;
    }, true);
    const clearPointerFocus = () => {
      setTimeout(() => {
        pointerFocus = false;
      }, 0);
    };
    dock.addEventListener('pointerup', clearPointerFocus, true);
    dock.addEventListener('pointercancel', clearPointerFocus, true);
    dock.addEventListener('focusin', () => {
      clearTimeout(collapseTimer);
      if (suppressFocusExpand) {
        suppressFocusExpand = false;
        pointerFocus = false;
        return;
      }
      keyboardFocus = !pointerFocus;
      pointerFocus = false;
      setExpanded(true);
    });
    dock.addEventListener('focusout', () => {
      setTimeout(() => {
        if (!dock || !shadow) return;
        if (shadow.activeElement && dock.contains(shadow.activeElement)) return;
        scheduleCollapse();
      }, 0);
    });
    dock.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && expanded) {
        event.preventDefault();
        setExpanded(false);
        keyboardFocus = true;
        // 把焦点还给把手时不要再触发 focusin 展开，否则 Esc 会被立刻撤销
        suppressFocusExpand = true;
        try {
          handle.focus();
        } catch {}
        suppressFocusExpand = false;
      }
    });

    if (panel) panel.inert = true;
    applySide();
    updateHostLabel();
    setOnline(null);
  };

  const teardown = () => {
    clearTimeout(collapseTimer);
    clearTimeout(feedbackTimer);
    stateSeq++;
    dockGen++;
    if (host) host.remove();
    host = null;
    shadow = null;
    dock = null;
    handle = null;
    panel = null;
    hostLabel = null;
    hint = null;
    modeButtons.clear();
    expanded = false;
    refreshing = false;
    overriding = false;
    online = null;
    appliedMode = '';
    lastStateAt = 0;
    dragging = false;
    dragMoved = false;
    dragPointerId = null;
  };

  const applySettings = (next) => {
    settings = { ...DEFAULT_SETTINGS, ...(next || {}) };
    if (settings.enabled === false) {
      teardown();
      return;
    }
    ensureUI();
    applySide();
  };

  const onStorageChanged = (changes, area) => {
    const areaName = chrome.storage.sync ? 'sync' : 'local';
    if (area !== areaName || !changes[STORAGE_KEY]) return;
    applySettings(changes[STORAGE_KEY].newValue);
  };

  (async () => {
    settings = await readSettings();
    try {
      chrome.storage.onChanged.addListener(onStorageChanged);
    } catch {}
    applySettings(settings);
  })();
})();
