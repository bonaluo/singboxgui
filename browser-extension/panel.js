'use strict';

/**
 * 页面内完整面板（内容脚本）。
 * 悬浮条的「完整面板」按钮或扩展图标菜单都通过 globalThis.__GUI_SINGBOX_PANEL__ 打开它。
 * 面板包含服务状态、域名查询、路由详情、实际体验与本页域名总览。
 */
(() => {
  if (window.top !== window) return;
  if (!/^https?:$/.test(location.protocol)) return;
  // XML/SVG 等非 HTML 文档里 createElement('div') 没有 style，直接跳过 UI 注入
  if (document.contentType && document.contentType.toLowerCase() !== 'text/html') return;
  if (!(document.documentElement instanceof HTMLElement)) return;
  if (globalThis.__GUI_SINGBOX_PANEL__) return;

  const HOST_ID = 'gui-singbox-fullpanel-host';
  const STORAGE_KEY = 'dockSettings';
  const HIDE_DELAY_MS = 240;
  const SERVICE_RETRY_DELAYS_MS = [0, 300, 800];

  const CSS = `
    .fp-overlay {
      --font: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", system-ui,
        sans-serif;
      --mono: "Cascadia Mono", "SF Mono", Consolas, "Liberation Mono", monospace;
      --bg: #f1f3f5;
      --surface: #fdfdfe;
      --surface-2: #f6f7f9;
      --text: #191c22;
      --text-2: #596273;
      --text-3: #656e7d;
      --line: rgba(25, 28, 34, 0.09);
      --line-strong: rgba(25, 28, 34, 0.16);
      --shadow: 0 1px 2px rgba(25, 28, 34, 0.05);
      --direct: #0f7a4a;
      --direct-soft: rgba(15, 122, 74, 0.1);
      --proxy: #2557c7;
      --proxy-soft: rgba(37, 87, 199, 0.1);
      --danger: #b42318;
      --danger-soft: rgba(180, 35, 24, 0.09);
      --warn: #92540b;
      --warn-soft: rgba(146, 84, 11, 0.1);
      --focus: #2557c7;
      --radius: 10px;
      position: fixed;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 16px;
      font: 13px/1.45 var(--font);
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
      -webkit-font-smoothing: antialiased;
    }

    @media (prefers-color-scheme: dark) {
      .fp-overlay {
        --bg: #15171c;
        --surface: #1c1f26;
        --surface-2: #22262e;
        --text: #e9ecf1;
        --text-2: #a3abba;
        --text-3: #8b95a5;
        --line: rgba(233, 236, 241, 0.09);
        --line-strong: rgba(233, 236, 241, 0.18);
        --shadow: none;
        --direct: #4ade80;
        --direct-soft: rgba(74, 222, 128, 0.12);
        --proxy: #7aa2ff;
        --proxy-soft: rgba(122, 162, 255, 0.13);
        --danger: #ff8a80;
        --danger-soft: rgba(255, 138, 128, 0.12);
        --warn: #f5b95b;
        --warn-soft: rgba(245, 185, 91, 0.12);
        --focus: #7aa2ff;
      }
    }

    .fp-overlay[hidden] {
      display: none;
    }

    .fp-overlay,
    .fp-overlay * {
      box-sizing: border-box;
    }

    .fp-backdrop {
      position: absolute;
      inset: 0;
      background: rgba(10, 14, 20, 0.34);
      opacity: 0;
      transition: opacity 0.2s ease;
    }

    .fp-overlay.is-open .fp-backdrop {
      opacity: 1;
    }

    .fp-panel {
      position: relative;
      display: flex;
      flex-direction: column;
      width: min(440px, calc(100vw - 32px));
      max-height: min(86vh, 820px);
      border: 1px solid var(--line);
      border-radius: 14px;
      background: var(--bg);
      box-shadow:
        0 24px 64px rgba(10, 14, 20, 0.32),
        0 4px 16px rgba(10, 14, 20, 0.18);
      opacity: 0;
      transform: translateX(28px) scale(0.985);
      transition:
        opacity 0.2s ease,
        transform 0.24s cubic-bezier(0.22, 0.61, 0.36, 1);
    }

    .fp-overlay[data-side="left"] .fp-panel {
      transform: translateX(-28px) scale(0.985);
    }

    .fp-overlay.is-open .fp-panel {
      opacity: 1;
      transform: translateX(0) scale(1);
    }

    .fp-head {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 12px 14px;
      border-bottom: 1px solid var(--line);
    }

    .fp-brand {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
      color: var(--text-2);
      font-size: 12.5px;
    }

    .fp-brand svg {
      width: 15px;
      height: 15px;
      fill: none;
      stroke: currentColor;
      stroke-width: 1.4;
      stroke-linecap: round;
    }

    .fp-brand circle {
      fill: currentColor;
      stroke: none;
    }

    .fp-head-actions {
      display: flex;
      align-items: center;
      gap: 2px;
      margin-left: auto;
    }

    .fp-service {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 3px 5px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--text-2);
      font: inherit;
      font-size: 11.5px;
      cursor: pointer;
    }

    .fp-service:hover {
      background: var(--surface-2);
      color: var(--text);
    }

    .fp-service:focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: 1px;
    }

    .service-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--text-3);
    }

    .fp-service[data-state="online"] .service-dot {
      background: var(--direct);
      box-shadow: 0 0 0 3px var(--direct-soft);
    }

    .fp-service[data-state="offline"] .service-dot {
      background: var(--danger);
      box-shadow: 0 0 0 3px var(--danger-soft);
    }

    .fp-icon-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 26px;
      height: 26px;
      padding: 0;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--text-2);
      cursor: pointer;
    }

    .fp-icon-btn:hover {
      background: var(--surface-2);
      color: var(--text);
    }

    .fp-icon-btn:focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: 1px;
    }

    .fp-icon-btn svg {
      width: 15px;
      height: 15px;
      fill: none;
      stroke: currentColor;
      stroke-width: 1.4;
      stroke-linecap: round;
    }

    .fp-body {
      padding: 12px 14px 14px;
      overflow: auto;
      overscroll-behavior: contain;
    }

    .query {
      display: flex;
      gap: 8px;
      margin-bottom: 10px;
    }

    .query input {
      flex: 1;
      min-width: 0;
      height: 34px;
      padding: 0 10px;
      border: 1px solid var(--line-strong);
      border-radius: 8px;
      background: var(--surface);
      color: var(--text);
      font: inherit;
      outline: none;
      transition:
        border-color 0.15s ease,
        box-shadow 0.15s ease;
    }

    .query input::placeholder {
      color: var(--text-3);
    }

    .query input:focus-visible {
      border-color: var(--focus);
      box-shadow: 0 0 0 3px var(--proxy-soft);
    }

    .btn {
      height: 34px;
      padding: 0 12px;
      border: 1px solid var(--line-strong);
      border-radius: 8px;
      background: var(--surface);
      color: var(--text);
      font: inherit;
      font-size: 12.5px;
      white-space: nowrap;
      cursor: pointer;
      transition:
        background 0.15s ease,
        border-color 0.15s ease,
        color 0.15s ease;
    }

    .btn:hover {
      background: var(--surface-2);
    }

    .btn:focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: 2px;
    }

    .btn:disabled {
      opacity: 0.5;
      cursor: default;
    }

    .card {
      padding: 12px;
      border: 1px solid var(--line);
      border-radius: var(--radius);
      background: var(--surface);
      box-shadow: var(--shadow);
    }

    .route-head {
      display: flex;
      align-items: center;
      gap: 7px;
      min-width: 0;
    }

    .route-dot {
      flex: none;
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--text-3);
    }

    .route-card[data-mode="direct"] .route-dot {
      background: var(--direct);
      box-shadow: 0 0 0 3px var(--direct-soft);
    }

    .route-card[data-mode="proxy"] .route-dot {
      background: var(--proxy);
      box-shadow: 0 0 0 3px var(--proxy-soft);
    }

    .route-mode {
      font-size: 13px;
      font-weight: 600;
    }

    .route-domain {
      min-width: 0;
      margin-left: auto;
      overflow: hidden;
      color: var(--text-2);
      font-family: var(--mono);
      font-size: 12px;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .route-chain {
      margin-top: 5px;
      overflow: hidden;
      color: var(--text-3);
      font-family: var(--mono);
      font-size: 11.5px;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .readouts {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
      margin: 12px 0 0;
      padding-top: 10px;
      border-top: 1px solid var(--line);
    }

    .readouts dt {
      color: var(--text-3);
      font-size: 11px;
    }

    .readouts dd {
      margin: 3px 0 0;
      overflow: hidden;
      font-size: 12.5px;
      font-weight: 500;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .exp-block {
      margin-top: 12px;
    }

    .section-label {
      display: flex;
      align-items: baseline;
      gap: 6px;
      color: var(--text-3);
      font-size: 11px;
    }

    .section-note {
      color: var(--text-3);
      font-size: 11px;
    }

    .exp-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
      margin-top: 6px;
    }

    .exp-item b {
      display: block;
      font-size: 16px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      letter-spacing: -0.01em;
    }

    .exp-item span {
      color: var(--text-3);
      font-size: 11px;
    }

    .exp-block.empty p {
      margin: 4px 0 0;
      color: var(--text-3);
      font-size: 12px;
      line-height: 1.6;
    }

    .warnings {
      margin: 10px 0 0;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--warn-soft);
      color: var(--warn);
      font-size: 12px;
      line-height: 1.55;
      list-style: none;
    }

    .warnings li + li {
      margin-top: 4px;
    }

    .page-list {
      margin-bottom: 10px;
    }

    .page-card {
      padding: 10px 12px;
    }

    .page-head {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 8px;
    }

    .page-head .section-label b {
      color: var(--text);
      font-weight: 600;
    }

    .page-head .section-note {
      margin-left: 4px;
    }

    .link {
      padding: 0;
      border: 0;
      border-radius: 3px;
      background: none;
      color: var(--proxy);
      font: inherit;
      font-size: 11.5px;
      cursor: pointer;
    }

    .link:hover {
      text-decoration: underline;
    }

    .link:focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: 2px;
    }

    .link:disabled {
      opacity: 0.55;
      cursor: default;
      text-decoration: none;
    }

    .domain-list {
      max-height: 224px;
      margin: 8px 0 0;
      padding: 0;
      overflow: auto;
      list-style: none;
    }

    .domain-row {
      padding: 7px 6px;
      border-radius: 7px;
      cursor: pointer;
    }

    .domain-row:hover,
    .domain-row:focus-visible {
      background: var(--surface-2);
      outline: none;
    }

    .domain-row.mismatch {
      box-shadow: inset 2px 0 0 var(--warn);
    }

    .domain-row + .domain-row {
      border-top: 1px solid var(--line);
      border-top-left-radius: 0;
      border-top-right-radius: 0;
    }

    .domain-line {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }

    .domain-line.nodes {
      flex-wrap: wrap;
      gap: 4px;
      margin-top: 4px;
    }

    .domain-name {
      min-width: 0;
      overflow: hidden;
      color: var(--text);
      font-family: var(--mono);
      font-size: 11.8px;
      font-weight: 500;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .domain-badge {
      flex: none;
      padding: 0 5px;
      border-radius: 999px;
      background: var(--proxy-soft);
      color: var(--proxy);
      font-size: 10px;
      line-height: 16px;
    }

    .domain-count {
      flex: none;
      margin-left: auto;
      color: var(--text-3);
      font-size: 10.5px;
    }

    .node-chip {
      display: inline-flex;
      align-items: center;
      max-width: 100%;
      min-width: 0;
      padding: 1px 6px;
      overflow: hidden;
      border-radius: 6px;
      background: var(--surface-2);
      color: var(--text-2);
      font-size: 10.8px;
      line-height: 16px;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .node-chip.proxy {
      background: var(--proxy-soft);
      color: var(--proxy);
    }

    .node-chip.direct {
      background: var(--direct-soft);
      color: var(--direct);
    }

    .node-chip.warn {
      background: var(--warn-soft);
      color: var(--warn);
    }

    .node-chip.danger {
      background: var(--danger-soft);
      color: var(--danger);
    }

    .node-chip.muted {
      color: var(--text-3);
    }

    .node-chip.plain {
      color: var(--text);
    }

    .domain-meta {
      margin-top: 3px;
      color: var(--text-3);
      font-size: 10.5px;
    }

    .page-note {
      margin: 8px 0 0;
      color: var(--text-3);
      font-size: 10.5px;
      line-height: 1.5;
    }

    .page-empty {
      margin: 6px 0 0;
      color: var(--text-3);
      font-size: 11.5px;
    }

    .mode-actions {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 6px;
      margin-top: 12px;
    }

    .btn.mode {
      height: 32px;
      padding: 0 6px;
      color: var(--text-2);
      font-size: 12px;
    }

    .btn.mode.direct.is-on {
      border-color: var(--direct);
      background: var(--direct-soft);
      color: var(--direct);
      font-weight: 600;
    }

    .btn.mode.proxy.is-on {
      border-color: var(--proxy);
      background: var(--proxy-soft);
      color: var(--proxy);
      font-weight: 600;
    }

    .btn.mode.auto.is-on {
      border-color: var(--line-strong);
      background: var(--surface-2);
      color: var(--text);
      font-weight: 600;
    }

    .notice {
      margin-top: 10px;
      padding: 8px 10px;
      border-radius: 8px;
      font-size: 12px;
      line-height: 1.5;
    }

    .notice.ok {
      background: var(--direct-soft);
      color: var(--direct);
    }

    .notice.err {
      background: var(--danger-soft);
      color: var(--danger);
    }

    .empty-card p,
    .offline-card p,
    .error-card p {
      margin: 0;
    }

    .empty-title,
    .offline-title,
    .error-title {
      font-size: 13px;
      font-weight: 600;
    }

    .empty-text,
    .offline-text,
    .error-text {
      margin-top: 4px !important;
      color: var(--text-2);
      font-size: 12px;
      line-height: 1.6;
    }

    .error-title {
      color: var(--danger);
    }

    .steps {
      margin: 10px 0 12px;
      padding-left: 18px;
      color: var(--text-2);
      font-size: 12px;
      line-height: 1.65;
    }

    .steps li + li {
      margin-top: 4px;
    }

    .skeleton {
      display: flex;
      flex-direction: column;
      gap: 8px;
      padding: 12px;
      border: 1px solid var(--line);
      border-radius: var(--radius);
      background: var(--surface);
    }

    .skeleton span {
      height: 12px;
      border-radius: 4px;
      background: var(--surface-2);
      animation: pulse 1.1s ease-in-out infinite alternate;
    }

    .skeleton span:nth-child(1) {
      width: 55%;
    }

    .skeleton span:nth-child(2) {
      width: 90%;
    }

    .skeleton span:nth-child(3) {
      width: 70%;
    }

    @keyframes pulse {
      from {
        opacity: 0.55;
      }
      to {
        opacity: 1;
      }
    }

    .fp-foot {
      margin-top: 10px;
      padding: 0 2px;
      color: var(--text-3);
      font-size: 11px;
      line-height: 1.55;
    }

    @media (prefers-reduced-motion: reduce) {
      .fp-backdrop,
      .fp-panel,
      .skeleton span {
        animation: none !important;
        transition: none !important;
      }
    }
  `;

  const MARKUP = `
    <div class="fp-overlay" hidden data-side="right">
      <div class="fp-backdrop"></div>
      <section class="fp-panel" role="dialog" aria-modal="true" aria-label="网络体验完整面板">
        <header class="fp-head">
          <div class="fp-brand">
            <svg viewBox="0 0 20 20" aria-hidden="true">
              <circle cx="4" cy="10" r="2.1" />
              <path d="M6.2 10h3.3M9.6 10l3.5-4.8M9.6 10l3.5 4.8" />
              <circle cx="15" cy="5.2" r="1.9" />
              <circle cx="15" cy="14.8" r="1.9" />
            </svg>
            <span>网络体验</span>
          </div>
          <div class="fp-head-actions">
            <button
              type="button"
              id="fpServiceStatus"
              class="fp-service"
              data-state="checking"
              title="点击重新检测插件服务"
            >
              <span class="service-dot" aria-hidden="true"></span>
              <span id="fpServiceText">检测中</span>
            </button>
            <button type="button" id="fpSettings" class="fp-icon-btn" title="设置" aria-label="打开设置">
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <circle cx="10" cy="10" r="2.6" />
                <path d="M10 2.8v2M10 15.2v2M2.8 10h2M15.2 10h2M4.9 4.9l1.4 1.4M13.7 13.7l1.4 1.4M15.1 4.9l-1.4 1.4M6.3 13.7l-1.4 1.4" />
              </svg>
            </button>
            <button type="button" id="fpClose" class="fp-icon-btn" title="关闭" aria-label="关闭完整面板">
              <svg viewBox="0 0 20 20" aria-hidden="true">
                <path d="M5 5l10 10M15 5L5 15" />
              </svg>
            </button>
          </div>
        </header>
        <div class="fp-body">
          <form id="fpQueryForm" class="query">
            <input
              id="fpDomain"
              placeholder="输入域名，如 hanime1.me"
              autocomplete="off"
              spellcheck="false"
              autocapitalize="off"
              aria-label="域名"
            />
            <button id="fpQueryBtn" class="btn" type="submit">查询</button>
          </form>
          <section id="fpPageList" class="page-list" aria-live="polite"></section>
          <main id="fpView" class="view" aria-live="polite"></main>
          <footer class="fp-foot">网站打不开时，点扩展图标可在菜单里直接切换策略。</footer>
        </div>
      </section>
    </div>
  `;

  const PAGE_ACTUAL_SOURCE = {
    live: '当前连接',
    recent: '最近连接',
    entry: '最近记录',
    experience: '最近上报',
  };

  let host = null;
  let shadow = null;
  let overlay = null;
  let panelEl = null;
  let domainInput = null;
  let view = null;
  let pageList = null;
  let serviceStatus = null;
  let serviceText = null;
  let queryForm = null;
  let queryBtn = null;

  const state = {
    service: { status: 'checking', port: 0 },
    view: { kind: 'idle', message: '' },
    data: null,
    query: '',
    busy: false,
    pendingMode: '',
    notice: null,
    pageBusy: false,
    page: { status: 'idle', domains: [], error: '', offline: false, queryFailed: false },
  };

  let noticeTimer = 0;
  let querySeq = 0;
  let pageSeq = 0;
  let sessionSeq = 0;
  let isOpen = false;
  let restoreFocus = null;

  const send = (message) =>
    new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve(response);
      });
    });

  const esc = (value) =>
    String(value ?? '').replace(
      /[&<>"']/g,
      (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
    );

  const normalizeDomain = (value) => {
    let v = String(value || '').trim().toLowerCase();
    if (!v) return '';
    try {
      if (v.includes('://')) v = new URL(v).hostname;
    } catch {}
    return v.replace(/^\.+|\.+$/g, '');
  };

  const modeLabel = (mode) => (mode === 'direct' ? '直连' : mode === 'proxy' ? '代理' : '自动');

  const ago = (time) => {
    const at = Number(time);
    if (!Number.isFinite(at) || at <= 0) return '';
    const diff = Date.now() - at;
    if (diff < 60_000) return '刚刚';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
    return `${Math.floor(diff / 86_400_000)} 天前`;
  };

  const fmtMs = (value) => {
    if (value === null || value === undefined || value === '') return '—';
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return '—';
    return n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`;
  };

  const fmtCount = (value) => {
    if (value === null || value === undefined || value === '') return '—';
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? String(Math.round(n)) : '—';
  };

  /* ------------------------------------------------------------------ */
  /* 渲染                                                                */
  /* ------------------------------------------------------------------ */

  const renderService = () => {
    if (!serviceStatus) return;
    const { status, port } = state.service;
    serviceStatus.dataset.state = status;
    if (status === 'online') {
      serviceText.textContent = port ? `服务在线 · ${port}` : '服务在线';
      serviceStatus.title = '插件服务已连接，点击重新检测';
    } else if (status === 'checking') {
      serviceText.textContent = '检测中';
      serviceStatus.title = '正在检测插件服务';
    } else {
      serviceText.textContent = '服务未连接';
      serviceStatus.title = '未检测到插件服务，点击重新检测';
    }
  };

  const routeCardHTML = () => {
    const item = state.data || {};
    const exp = item.experience || null;
    const isDirect = item.mode === 'direct';
    const isProxy = item.mode === 'proxy';
    const modeClass = isDirect ? 'direct' : isProxy ? 'proxy' : 'none';
    const routeLabel = isDirect ? '直连' : isProxy ? '代理' : '未映射';
    const actualInfo = item.actual || null;
    const chain = actualInfo?.chains?.length
      ? actualInfo.chains.slice().reverse().join(' → ')
      : actualInfo?.chain || exp?.actualChain || '';
    const chosenLabel = item.chosen === 'direct' ? '直连' : item.chosen || routeLabel;
    const actual = actualInfo
      ? actualInfo.route === 'direct'
        ? '直连'
        : actualInfo.route === 'proxy'
          ? actualInfo.chain
          : actualInfo.route === 'block'
            ? '拦截'
            : actualInfo.route === 'dns'
              ? 'DNS'
              : '未知'
      : item.actualRoute === 'direct'
        ? '直连'
        : item.actualRoute === 'proxy'
          ? '代理'
          : exp
            ? '未知'
            : '待上报';
    const actualRoute = actualInfo?.route || exp?.actualRoute || '';
    const actualDetailTitle = actualInfo
      ? `${
          PAGE_ACTUAL_SOURCE[actualInfo.source] || (actualInfo.live ? '当前连接' : '最近记录')
        }${chain ? `：${chain}` : ''}`
      : chain || actual;
    const override =
      item.override === 'direct' ? '强制直连' : item.override === 'proxy' ? '强制代理' : '自动';
    const warnings = [];
    if (item.warning) warnings.push(item.warning);
    if (item.reason) warnings.push(item.reason);
    else if (item.unavailableReason) warnings.push(`插件原因：${item.unavailableReason}`);
    if (item.blockDirectUntil) {
      warnings.push(
        `直连暂停至 ${new Date(item.blockDirectUntil).toLocaleString('zh-CN', { hour12: false })}`,
      );
    }
    if (actualRoute && item.mode !== 'none' && actualRoute !== item.mode) {
      warnings.push('实际连接与映射不一致，通常是旧连接尚未关闭。');
    }
    const modeButton = (mode, label) => {
      const on =
        item.override === mode ||
        (mode === 'auto' && item.override !== 'direct' && item.override !== 'proxy');
      const text = state.busy && state.pendingMode === mode ? '切换中…' : label;
      return `<button type="button" class="btn mode ${mode}${on ? ' is-on' : ''}" data-mode="${mode}" aria-pressed="${on}" ${
        state.busy ? 'disabled' : ''
      }>${esc(text)}</button>`;
    };
    return `
    <section class="card route-card" data-mode="${modeClass}">
      <div class="route-head">
        <span class="route-dot" aria-hidden="true"></span>
        <span class="route-mode">${esc(routeLabel)}</span>
        <span class="route-domain" title="${esc(item.domain || state.query)}">${esc(item.domain || state.query)}</span>
      </div>
      ${chain ? `<div class="route-chain" title="${esc(chain)}">${esc(chain)}</div>` : ''}
      <dl class="readouts">
        <div><dt>映射</dt><dd title="${esc(chosenLabel)}">${esc(chosenLabel)}</dd></div>
        <div><dt>实际链路</dt><dd title="${esc(actualDetailTitle)}">${esc(actual)}</dd></div>
        <div><dt>手动覆盖</dt><dd>${esc(override)}</dd></div>
      </dl>
      ${
        exp
          ? `<div class="exp-block">
              <div class="section-label">实际体验${exp.at ? `<span class="section-note">${esc(ago(exp.at))}上报</span>` : ''}</div>
              <div class="exp-grid">
                <div class="exp-item"><b>${esc(fmtMs(exp.ttfbMs))}</b><span>TTFB</span></div>
                <div class="exp-item"><b>${esc(fmtMs(exp.loadMs))}</b><span>加载耗时</span></div>
                <div class="exp-item"><b>${esc(fmtCount(exp.resourceCount))}</b><span>子资源</span></div>
              </div>
            </div>`
          : `<div class="exp-block empty">
              <div class="section-label">实际体验</div>
              <p>尚无上报。打开该域名的页面并等页面加载完成后，扩展会自动上报。</p>
            </div>`
      }
      ${warnings.length ? `<ul class="warnings">${warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
      <div class="mode-actions" role="group" aria-label="切换该域名的路由策略">
        ${modeButton('direct', '强制直连')}
        ${modeButton('proxy', '强制代理')}
        ${modeButton('auto', '恢复自动')}
      </div>
      ${state.notice ? `<div class="notice ${state.notice.type}">${esc(state.notice.text)}</div>` : ''}
    </section>`;
  };

  /* ------------------------------------------------------------------ */
  /* 本页域名总览                                                        */
  /* ------------------------------------------------------------------ */

  const pageAssignedValue = (item) => item?.assigned ?? item?.chosen ?? null;

  const pageAssigned = (item) => {
    if (!item) return { text: '未观测', tone: 'muted' };
    const assigned = pageAssignedValue(item);
    if (assigned === 'direct') {
      return item.mapping === 'none'
        ? { text: '直连（未写入）', tone: 'warn' }
        : { text: '直连', tone: 'direct' };
    }
    if (assigned) {
      if (item.mapping === 'none') return { text: `${assigned}（未写入）`, tone: 'warn' };
      return { text: assigned, tone: 'proxy' };
    }
    if (item.mapping === 'fallback') return { text: '先行（urltest）', tone: 'warn' };
    if (item.status === 'unavailable') return { text: '无可行节点', tone: 'danger' };
    if (item.status === 'pending') return { text: '计算中', tone: 'warn' };
    if (item.status === 'failed') return { text: '计算失败', tone: 'danger' };
    if (item.status === 'stale') return { text: '已过期', tone: 'muted' };
    return { text: '未映射', tone: 'muted' };
  };

  const pageActual = (item) => {
    const actual =
      item?.actual ||
      (item?.experience?.actualChain
        ? { chain: item.experience.actualChain, route: item.experience.actualRoute }
        : null);
    if (!actual || !actual.chain) return { text: '未知', tone: 'muted' };
    if (actual.chain === 'direct') return { text: '直连', tone: 'direct' };
    if (actual.chain === 'block') return { text: '拦截', tone: 'danger' };
    if (actual.chain === 'dns') return { text: 'DNS', tone: 'muted' };
    return { text: actual.chain, tone: 'plain' };
  };

  const pageMismatch = (item) => {
    if (!item || (item.mapping !== 'node' && item.mapping !== 'direct')) return false;
    const chain = item.actual?.chain || item.experience?.actualChain || '';
    if (!chain) return false;
    const assigned = pageAssignedValue(item);
    if (item.mapping === 'direct' || assigned === 'direct') return chain !== 'direct';
    return chain !== assigned;
  };

  const pageMetaText = (item) => {
    const parts = [];
    const exp = item?.experience;
    if (exp) {
      if (Number.isFinite(exp.ttfbMs)) parts.push(`TTFB ${fmtMs(exp.ttfbMs)}`);
      if (Number.isFinite(exp.loadMs)) parts.push(`加载 ${fmtMs(exp.loadMs)}`);
      if (
        !Number.isFinite(exp.ttfbMs) &&
        !Number.isFinite(exp.loadMs) &&
        Number.isFinite(exp.resourceCount)
      ) {
        parts.push(`${fmtCount(exp.resourceCount)} 个资源`);
      }
    }
    return parts.join(' · ');
  };

  const pageRowHTML = (entry) => {
    const item = entry.plugin;
    const assigned = pageAssigned(item);
    const actual = pageActual(item);
    const mismatch = pageMismatch(item);
    const meta = pageMetaText(item);
    const actualSource = item?.actual
      ? PAGE_ACTUAL_SOURCE[item.actual.source] || '最近记录'
      : item?.experience?.actualChain
        ? '最近上报'
        : '未知';
    return `<li class="domain-row${mismatch ? ' mismatch' : ''}" data-domain="${esc(entry.host)}" tabindex="0" role="button" aria-label="查看 ${esc(entry.host)} 的路由详情">
      <div class="domain-line">
        <span class="domain-name" title="${esc(entry.host)}">${esc(entry.host)}</span>
        ${entry.main ? '<span class="domain-badge">主页面</span>' : ''}
        <span class="domain-count">${entry.count ? `${fmtCount(entry.count)} 个请求` : ''}</span>
      </div>
      <div class="domain-line nodes">
        <span class="node-chip ${assigned.tone}" title="插件分配：${esc(assigned.text)}${item?.reason ? `（${esc(item.reason)}）` : ''}">分配 ${esc(assigned.text)}</span>
        <span class="node-chip ${actual.tone}" title="实际节点（${actualSource}）：${esc(actual.text)}${mismatch ? '（与分配不一致）' : ''}">实际 ${esc(actual.text)}${mismatch ? ' ⚠' : ''}</span>
      </div>
      ${meta ? `<div class="domain-meta">${esc(meta)}</div>` : ''}
      ${item?.reason && item.status === 'unavailable' ? `<div class="domain-meta">${esc(item.reason)}</div>` : ''}
    </li>`;
  };

  const pageCardHTML = () => {
    const page = state.page;
    if (page.status === 'idle') return '';
    if (page.status === 'loading') {
      return `<section class="card page-card">
        <div class="page-head"><span class="section-label">本页域名</span><span class="section-note">加载中…</span></div>
      </section>`;
    }
    if (page.status === 'error') {
      return `<section class="card page-card">
        <div class="page-head"><span class="section-label">本页域名</span></div>
        <p class="page-empty">${esc(page.error || '读取本页域名失败')}</p>
      </section>`;
    }
    if (!page.domains.length) {
      return `<section class="card page-card">
        <div class="page-head"><span class="section-label">本页域名</span></div>
        <p class="page-empty">当前页面还没有可展示的资源域名。</p>
      </section>`;
    }
    const mapped = page.domains.filter((entry) => {
      const item = entry.plugin;
      return !!item && (item.mapping === 'node' || item.mapping === 'direct');
    }).length;
    return `<section class="card page-card">
      <div class="page-head">
        <span class="section-label">本页域名 <b>${fmtCount(page.domains.length)}</b>${
          mapped ? `<span class="section-note">已映射 ${fmtCount(mapped)}</span>` : ''
        }</span>
        <button type="button" class="link" data-action="refreshPage" ${state.pageBusy ? 'disabled' : ''}>${
          state.pageBusy ? '刷新中…' : '刷新'
        }</button>
      </div>
      <ul class="domain-list">${page.domains.map(pageRowHTML).join('')}</ul>
      ${
        page.offline
          ? '<p class="page-note">插件服务未连接，暂时只能看到页面域名；连接后可显示分配节点与实际节点。</p>'
          : page.queryFailed
            ? '<p class="page-note">插件没有返回本页域名状态（可能版本较旧或接口异常）；域名列表仍然可用。</p>'
            : ''
      }
      <p class="page-note">分配 = 插件为该域名选择的节点；实际 = 当前连接真实走的节点。不一致通常是旧连接未关闭、无可行节点回退 urltest，或连接走 UDP。</p>
    </section>`;
  };

  const renderPage = () => {
    if (!pageList) return;
    const previousList = pageList.querySelector('.domain-list');
    const scrollTop = previousList ? previousList.scrollTop : 0;
    pageList.innerHTML = pageCardHTML();
    const nextList = pageList.querySelector('.domain-list');
    if (nextList && scrollTop) nextList.scrollTop = scrollTop;
  };

  const idleHTML = () => `
    <section class="card empty-card">
      <p class="empty-title">查询任意域名的路由</p>
      <p class="empty-text">输入域名后可以看到它当前走直连还是代理、实际连接链路，以及最近的页面加载体验。</p>
    </section>`;

  const offlineHTML = () => `
    <section class="card offline-card">
      <p class="offline-title">没有连接到插件服务</p>
      <p class="offline-text">扩展没有在 127.0.0.1:20125–20134 找到域名最优节点插件。按下面顺序检查：</p>
      <ol class="steps">
        <li>GUI.for.SingBox 已启动，「域名最优节点」插件处于运行状态。</li>
        <li>插件配置里「实际体验上报」已开启（默认开启）。</li>
        <li>如果改过上报端口，确保扩展探测范围覆盖新端口。</li>
      </ol>
      <button type="button" class="btn" id="retryService">重新检测服务</button>
    </section>`;

  const errorHTML = (message) => `
    <section class="card error-card">
      <p class="error-title">查询失败</p>
      <p class="error-text">${esc(message || '未知错误')}</p>
      <button type="button" class="btn" data-action="retry">重试</button>
    </section>`;

  const skeletonHTML = () => `
    <div class="skeleton" role="status" aria-label="查询中">
      <span></span><span></span><span></span>
    </div>`;

  const renderView = () => {
    if (!view) return;
    const kind = state.view.kind;
    if (kind === 'loading') view.innerHTML = skeletonHTML();
    else if (kind === 'ready') view.innerHTML = routeCardHTML();
    else if (kind === 'offline') view.innerHTML = offlineHTML();
    else if (kind === 'error') view.innerHTML = errorHTML(state.view.message);
    else view.innerHTML = idleHTML();
  };

  const render = () => {
    renderService();
    renderView();
    renderPage();
    if (queryBtn) queryBtn.disabled = state.busy || state.view.kind === 'loading';
  };

  const armNoticeTimer = () => {
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      state.notice = null;
      render();
    }, 4000);
  };

  /* ------------------------------------------------------------------ */
  /* 数据                                                                */
  /* ------------------------------------------------------------------ */

  const setService = (status, port = 0) => {
    state.service = { status, port };
  };

  const probeService = async () => {
    const response = await send({ type: 'targets' });
    const connected = (response?.results || []).filter((item) => item && item.port);
    return connected[0]?.port || 0;
  };

  const loadTargets = async (manual = false) => {
    if (manual) {
      setService('checking');
      render();
    }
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
    if (port) setService('online', port);
    else setService('offline');
    render();
  };

  const query = async (keepNotice = false) => {
    if (!domainInput) return;
    const seq = ++querySeq;
    const domain = normalizeDomain(domainInput.value);
    if (!domain) {
      state.view = { kind: 'idle', message: '' };
      state.data = null;
      render();
      return;
    }
    domainInput.value = domain;
    state.query = domain;
    if (!keepNotice) state.notice = null;
    if (state.service.status === 'offline') {
      await loadTargets(true);
      // 离线重试期间可能有新的查询/会话，旧查询不能再改视图
      if (seq !== querySeq) return;
      if (state.service.status === 'offline') {
        state.view = { kind: 'offline', message: '' };
        state.data = null;
        render();
        return;
      }
    }
    state.view = { kind: 'loading', message: '' };
    state.data = null;
    render();
    try {
      const response = await send({ type: 'state', domain });
      if (seq !== querySeq) return;
      if (response?.ok) {
        const item = (response.results || []).find((entry) => entry?.ok && entry?.result)?.result;
        if (item) {
          state.view = { kind: 'ready', message: '' };
          state.data = item;
        } else {
          state.view = { kind: 'error', message: '插件没有返回这个域名的状态。' };
        }
        render();
        return;
      }
      const message = String(response?.error || '');
      if (/未找到插件/.test(message)) {
        setService('offline');
        state.view = { kind: 'offline', message: '' };
        render();
        return;
      }
      const details = (response?.results || [])
        .map((entry) => entry?.error || (entry?.status ? `HTTP ${entry.status}` : ''))
        .filter(Boolean)
        .join('；');
      state.view = { kind: 'error', message: message || details || '未知错误' };
      render();
    } catch (error) {
      if (seq !== querySeq) return;
      state.view = { kind: 'error', message: error?.message || String(error) };
      render();
    }
  };

  const override = async (mode) => {
    if (!domainInput || state.busy) return;
    // 以当前路由卡片对应的域名为准：输入框里未提交的新文本不应被卡片按钮改写
    const domain = normalizeDomain(state.data?.domain || state.query || domainInput.value);
    if (!domain) return;
    const session = sessionSeq;
    domainInput.value = domain;
    state.query = domain;
    state.busy = true;
    state.pendingMode = mode;
    state.notice = null;
    render();
    try {
      const response = await send({ type: 'override', domain, mode });
      if (session !== sessionSeq) return;
      const results = response?.results || [];
      if (!response?.ok) {
        const message = String(response?.error || '');
        if (/未找到插件/.test(message)) setService('offline');
        const detail = results
          .filter((entry) => !entry.ok)
          .map(
            (entry) =>
              entry.error || entry.result?.error || (entry.status ? `HTTP ${entry.status}` : '失败'),
          )
          .join('；');
        state.notice = { type: 'err', text: `切换失败：${message || detail || '未知错误'}` };
      } else {
        const warning = results.map((entry) => entry.result?.warning).filter(Boolean)[0];
        state.notice = { type: 'ok', text: `已设为${modeLabel(mode)}${warning ? `。${warning}` : ''}` };
        setService('online', state.service.port);
      }
    } catch (error) {
      if (session !== sessionSeq) return;
      state.notice = { type: 'err', text: `切换失败：${error?.message || error}` };
    } finally {
      // 面板关闭或重新打开后，旧请求不能再污染新会话
      if (session !== sessionSeq) return;
      state.busy = false;
      state.pendingMode = '';
      await query(true);
      if (session !== sessionSeq) return;
      loadPage(true);
      if (state.notice) armNoticeTimer();
      // 操作结果会重渲染路由卡，原按钮已销毁；把焦点放回对应的新按钮
      if (isOpen) {
        const nextFocus =
          view?.querySelector(`.mode-actions [data-mode="${mode}"]`) || shadow?.querySelector('#fpClose');
        if (nextFocus) {
          try {
            nextFocus.focus({ preventScroll: true });
          } catch {}
        }
      }
    }
  };

  /**
   * 读取当前页面的域名列表，再批量查询插件状态。
   * 内容脚本自己就能回答 pageDomains，background 会用 sender.tab.id 转发。
   */
  const loadPage = async (manual = false) => {
    const seq = ++pageSeq;
    state.pageBusy = true;
    if (manual || state.page.status === 'idle') {
      state.page = { ...state.page, status: 'loading', error: '' };
    }
    renderPage();
    let collected = null;
    try {
      collected = await send({ type: 'pageDomains' });
    } catch (error) {
      collected = { ok: false, error: error?.message || String(error) };
    }
    if (seq !== pageSeq) return;
    let entries = Array.isArray(collected?.domains) ? collected.domains : [];
    if (!entries.length) {
      const hostname = location.hostname;
      if (/^https?:$/.test(location.protocol) && hostname) {
        entries = [
          { host: hostname, main: true, count: 0, bytes: 0, maxTtfbMs: 0, maxMs: 0 },
        ];
      }
    }
    const states = Object.create(null);
    const offline = state.service.status !== 'online';
    let queryFailed = false;
    if (!offline && entries.length) {
      try {
        const response = await send({ type: 'page', domains: entries.map((entry) => entry.host) });
        if (seq !== pageSeq) return;
        const result = (response?.results || []).find(
          (item) => item?.ok && Array.isArray(item.result?.domains),
        )?.result;
        if (result?.domains) {
          for (const item of result.domains) {
            if (item && item.domain) states[item.domain] = item;
          }
        } else {
          queryFailed = true;
        }
      } catch {
        if (seq !== pageSeq) return;
        queryFailed = true;
      }
    }
    state.page = {
      status: 'ready',
      domains: entries.map((entry) => ({ ...entry, plugin: states[entry.host] || null })),
      error: '',
      offline,
      queryFailed,
    };
    state.pageBusy = false;
    renderPage();
  };

  const selectDomain = (domain) => {
    if (!domain || state.busy || !domainInput) return;
    domainInput.value = domain;
    query().then(() => {
      try {
        if (view) view.scrollIntoView({ block: 'nearest' });
      } catch {}
    });
  };

  /* ------------------------------------------------------------------ */
  /* 打开 / 关闭                                                         */
  /* ------------------------------------------------------------------ */

  const readSide = () =>
    new Promise((resolve) => {
      try {
        (chrome.storage.sync || chrome.storage.local).get(STORAGE_KEY, (data) => {
          const value = data && data[STORAGE_KEY];
          resolve(value?.side === 'left' ? 'left' : 'right');
        });
      } catch {
        resolve('right');
      }
    });

  const startSession = () => {
    querySeq++;
    pageSeq++;
    sessionSeq++;
    clearTimeout(noticeTimer);
    state.busy = false;
    state.pendingMode = '';
    state.notice = null;
    state.view = { kind: 'idle', message: '' };
    state.data = null;
    state.pageBusy = false;
    state.page = { status: 'idle', domains: [], error: '', offline: false, queryFailed: false };
    const hostname = location.hostname || '';
    domainInput.value = hostname;
    state.query = normalizeDomain(hostname);
    render();
    loadTargets().then(async () => {
      if (!isOpen) return;
      if (domainInput.value) await query();
      if (isOpen) loadPage();
    });
  };

  const trapKeydown = (event) => {
    if (!event.isTrusted) return;
    if (!isOpen || !overlay || !panelEl || !shadow) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusables = [
      ...panelEl.querySelectorAll('button, input, [tabindex]:not([tabindex="-1"]), a[href]'),
    ].filter((el) => !el.disabled && el.getClientRects().length);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = shadow.activeElement;
    const inside = active && panelEl.contains(active);
    if (!inside) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }
    if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    } else if (event.shiftKey && active === first) {
      event.preventDefault();
      last.focus();
    }
  };

  const ensureUI = () => {
    if (host) return;
    host = document.createElement('div');
    host.id = HOST_ID;
    const style = host.style;
    style.setProperty('position', 'fixed');
    style.setProperty('top', '0');
    style.setProperty('left', '0');
    style.setProperty('z-index', '2147483647');
    style.setProperty('display', 'block');
    style.setProperty('visibility', 'visible');
    style.setProperty('opacity', '1');
    style.setProperty('transform', 'none');
    style.setProperty('filter', 'none');
    style.setProperty('clip-path', 'none');
    style.setProperty('width', '0');
    style.setProperty('height', '0');
    style.setProperty('margin', '0');
    style.setProperty('padding', '0');
    style.setProperty('border', '0');
    style.setProperty('background', 'transparent');
    style.setProperty('line-height', '0');
    style.setProperty('pointer-events', 'none');

    document.documentElement.appendChild(host);
    // 封闭 shadow：页面脚本无法读取/点击完整面板内部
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

    overlay = shadow.querySelector('.fp-overlay');
    panelEl = shadow.querySelector('.fp-panel');
    domainInput = shadow.querySelector('#fpDomain');
    view = shadow.querySelector('#fpView');
    pageList = shadow.querySelector('#fpPageList');
    serviceStatus = shadow.querySelector('#fpServiceStatus');
    serviceText = shadow.querySelector('#fpServiceText');
    queryForm = shadow.querySelector('#fpQueryForm');
    queryBtn = shadow.querySelector('#fpQueryBtn');

    const closeButton = shadow.querySelector('#fpClose');
    const settingsButton = shadow.querySelector('#fpSettings');

    queryForm.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!event.isTrusted) return;
      if (!state.busy) query();
    });

    serviceStatus.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      loadTargets(true).then(async () => {
        if (domainInput.value) await query(true);
        loadPage(true);
      });
    });

    pageList.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      if (event.target.closest('[data-action="refreshPage"]')) {
        loadPage(true);
        return;
      }
      const row = event.target.closest('[data-domain]');
      if (row) selectDomain(row.dataset.domain);
    });

    pageList.addEventListener('keydown', (event) => {
      if (!event.isTrusted) return;
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const row = event.target.closest('[data-domain]');
      if (!row) return;
      event.preventDefault();
      selectDomain(row.dataset.domain);
    });

    view.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      const modeButton = event.target.closest('[data-mode]');
      if (modeButton) {
        if (!state.busy) override(modeButton.dataset.mode);
        return;
      }
      if (event.target.closest('#retryService')) {
        loadTargets(true).then(async () => {
          if (domainInput.value) await query(true);
          loadPage(true);
        });
        return;
      }
      if (event.target.closest('[data-action="retry"]')) {
        if (!state.busy) query(true);
      }
    });

    closeButton.addEventListener('click', (event) => {
      if (event.isTrusted) close();
    });
    settingsButton.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      send({ type: 'openOptions' }).catch(() => {});
    });

    overlay.addEventListener('click', (event) => {
      if (!event.isTrusted) return;
      if (event.target === overlay || event.target.classList.contains('fp-backdrop')) close();
    });

    // 键盘事件挂在 document 捕获阶段：面板重渲染后焦点可能落回页面，
    // 仍要能用 Esc 关闭，并把 Tab 焦点锁在面板内。
    document.addEventListener('keydown', trapKeydown, true);
  };

  const open = async () => {
    ensureUI();
    if (isOpen) {
      const closeButton = shadow.querySelector('#fpClose');
      if (closeButton) closeButton.focus({ preventScroll: true });
      return;
    }
    // 设置开关会删除并重建 dock host；把面板 host 移到最后，保证遮罩仍在最上层
    if (host && host.parentNode) document.documentElement.appendChild(host);
    isOpen = true;
    restoreFocus = document.activeElement;
    // 先确定吸附侧再显示，避免左侧吸附时面板先按右侧动画再跳到左侧
    const side = await readSide();
    if (!isOpen || !overlay) return;
    overlay.dataset.side = side;
    overlay.hidden = false;
    requestAnimationFrame(() => {
      if (overlay) overlay.classList.add('is-open');
    });
    const closeButton = shadow.querySelector('#fpClose');
    if (closeButton) closeButton.focus({ preventScroll: true });
    startSession();
  };

  const close = () => {
    if (!isOpen || !overlay) return;
    isOpen = false;
    querySeq++;
    pageSeq++;
    sessionSeq++;
    overlay.classList.remove('is-open');
    setTimeout(() => {
      if (overlay && !isOpen) overlay.hidden = true;
    }, HIDE_DELAY_MS);
    if (restoreFocus && typeof restoreFocus.focus === 'function') {
      try {
        restoreFocus.focus({ preventScroll: true });
      } catch {}
    }
    restoreFocus = null;
  };

  try {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message?.type !== 'openPanel') return;
      // 等面板真正显示后再回报成功，避免菜单在打开失败时仍然关闭
      open()
        .then(() => sendResponse({ ok: isOpen }))
        .catch(() => sendResponse({ ok: false, error: 'panel-open-failed' }));
      return true;
    });
  } catch {}

  globalThis.__GUI_SINGBOX_PANEL__ = { open, close };
})();
