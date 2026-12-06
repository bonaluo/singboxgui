'use strict';

const errorStore = chrome.storage.session || chrome.storage.local
const domainInput = document.getElementById('domain')
const view = document.getElementById('view')
const pageList = document.getElementById('pageList')
const serviceStatus = document.getElementById('serviceStatus')
const serviceText = document.getElementById('serviceText')
const failedBanner = document.getElementById('failedBanner')
const queryForm = document.getElementById('queryForm')

const state = {
  service: { status: 'checking', port: 0 },
  view: { kind: 'idle', message: '' },
  data: null,
  busy: false,
  pendingMode: '',
  notice: null,
  failedHost: '',
  pageTabId: null,
  pageBusy: false,
  page: { status: 'idle', domains: [], error: '', offline: false, queryFailed: false },
}

let noticeTimer = 0
let querySeq = 0
let pageSeq = 0

const send = (message) =>
  new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      const error = chrome.runtime.lastError
      if (error) reject(new Error(error.message))
      else resolve(response)
    })
  })

const queryTabs = () =>
  new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => resolve(tabs || []))
  })

const storageGet = (key) => new Promise((resolve) => errorStore.get(key, (data) => resolve(data || {})))

const esc = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
  )

const normalizeDomain = (value) => {
  let v = String(value || '').trim().toLowerCase()
  if (!v) return ''
  try {
    if (v.includes('://')) v = new URL(v).hostname
  } catch {}
  return v.replace(/^\.+|\.+$/g, '')
}

const modeLabel = (mode) => (mode === 'direct' ? '直连' : mode === 'proxy' ? '代理' : '自动')

const ago = (time) => {
  const at = Number(time)
  if (!Number.isFinite(at) || at <= 0) return ''
  const diff = Date.now() - at
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / 86_400_000)} 天前`
}

const fmtMs = (value) => {
  if (value === null || value === undefined || value === '') return '—'
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return '—'
  return n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`
}

const fmtCount = (value) => {
  if (value === null || value === undefined || value === '') return '—'
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? String(Math.round(n)) : '—'
}

/* ------------------------------------------------------------------ */
/* 渲染                                                                */
/* ------------------------------------------------------------------ */

const renderService = () => {
  const { status, port } = state.service
  serviceStatus.dataset.state = status
  if (status === 'online') {
    serviceText.textContent = port ? `服务在线 · ${port}` : '服务在线'
    serviceStatus.title = '插件服务已连接，点击重新检测'
  } else if (status === 'checking') {
    serviceText.textContent = '检测中'
    serviceStatus.title = '正在检测插件服务'
  } else {
    serviceText.textContent = '服务未连接'
    serviceStatus.title = '未检测到插件服务，点击重新检测'
  }
}

const routeCardHTML = () => {
  const item = state.data || {}
  const exp = item.experience || null
  const isDirect = item.mode === 'direct'
  const isProxy = item.mode === 'proxy'
  const modeClass = isDirect ? 'direct' : isProxy ? 'proxy' : 'none'
  const routeLabel = isDirect ? '直连' : isProxy ? '代理' : '未映射'
  const actualInfo = item.actual || null
  const chain = actualInfo?.chains?.length
    ? actualInfo.chains.slice().reverse().join(' → ')
    : actualInfo?.chain || exp?.actualChain || ''
  const chosenLabel = item.chosen === 'direct' ? '直连' : item.chosen || routeLabel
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
          : '待上报'
  const actualRoute = actualInfo?.route || exp?.actualRoute || ''
  const actualDetailTitle = actualInfo
    ? `${
        PAGE_ACTUAL_SOURCE[actualInfo.source] ||
        (actualInfo.live ? '当前连接' : '最近记录')
      }${chain ? `：${chain}` : ''}`
    : chain || actual
  const override =
    item.override === 'direct' ? '强制直连' : item.override === 'proxy' ? '强制代理' : '自动'
  const warnings = []
  if (item.warning) warnings.push(item.warning)
  if (item.blockDirectUntil) {
    warnings.push(
      `直连暂停至 ${new Date(item.blockDirectUntil).toLocaleString('zh-CN', { hour12: false })}`,
    )
  }
  if (actualRoute && item.mode !== 'none' && actualRoute !== item.mode) {
    warnings.push('实际连接与映射不一致，通常是旧连接尚未关闭。')
  }
  const modeButton = (mode, label) => {
    const on =
      item.override === mode ||
      (mode === 'auto' && item.override !== 'direct' && item.override !== 'proxy')
    const text = state.busy && state.pendingMode === mode ? '切换中…' : label
    return `<button type="button" class="btn mode ${mode}${on ? ' is-on' : ''}" data-mode="${mode}" aria-pressed="${on}" ${
      state.busy ? 'disabled' : ''
    }>${esc(text)}</button>`
  }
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
  </section>`
}

/* ------------------------------------------------------------------ */
/* 本页域名总览                                                        */
/* ------------------------------------------------------------------ */

const pageAssignedValue = (item) => item?.assigned ?? item?.chosen ?? null

const pageAssigned = (item) => {
  if (!item) return { text: '未观测', tone: 'muted' }
  const assigned = pageAssignedValue(item)
  if (assigned === 'direct') {
    return item.mapping === 'none'
      ? { text: '直连（未写入）', tone: 'warn' }
      : { text: '直连', tone: 'direct' }
  }
  if (assigned) {
    if (item.mapping === 'none') return { text: `${assigned}（未写入）`, tone: 'warn' }
    return { text: assigned, tone: 'proxy' }
  }
  if (item.mapping === 'fallback') return { text: '先行（urltest）', tone: 'warn' }
  if (item.status === 'unavailable') return { text: '无可行节点', tone: 'danger' }
  if (item.status === 'pending') return { text: '计算中', tone: 'warn' }
  if (item.status === 'failed') return { text: '计算失败', tone: 'danger' }
  if (item.status === 'stale') return { text: '已过期', tone: 'muted' }
  return { text: '未映射', tone: 'muted' }
}

const pageActual = (item) => {
  const actual =
    item?.actual ||
    (item?.experience?.actualChain
      ? { chain: item.experience.actualChain, route: item.experience.actualRoute }
      : null)
  if (!actual || !actual.chain) return { text: '未知', tone: 'muted' }
  if (actual.chain === 'direct') return { text: '直连', tone: 'direct' }
  if (actual.chain === 'block') return { text: '拦截', tone: 'danger' }
  if (actual.chain === 'dns') return { text: 'DNS', tone: 'muted' }
  return { text: actual.chain, tone: 'plain' }
}

// 只有「已写入映射」时才把分配与实际不同标成异常；
// 未映射/先行/无可行节点的域名本来就会走原路由。
const pageMismatch = (item) => {
  if (!item || (item.mapping !== 'node' && item.mapping !== 'direct')) return false
  const chain = item.actual?.chain || item.experience?.actualChain || ''
  if (!chain) return false
  const assigned = pageAssignedValue(item)
  if (item.mapping === 'direct' || assigned === 'direct') return chain !== 'direct'
  return chain !== assigned
}

const pageMetaText = (item) => {
  const parts = []
  const exp = item?.experience
  if (exp) {
    if (Number.isFinite(exp.ttfbMs)) parts.push(`TTFB ${fmtMs(exp.ttfbMs)}`)
    if (Number.isFinite(exp.loadMs)) parts.push(`加载 ${fmtMs(exp.loadMs)}`)
    if (
      !Number.isFinite(exp.ttfbMs) &&
      !Number.isFinite(exp.loadMs) &&
      Number.isFinite(exp.resourceCount)
    ) {
      parts.push(`${fmtCount(exp.resourceCount)} 个资源`)
    }
  }
  return parts.join(' · ')
}

const PAGE_ACTUAL_SOURCE = {
  live: '当前连接',
  recent: '最近连接',
  entry: '最近记录',
  experience: '最近上报',
}

const pageRowHTML = (entry) => {
  const item = entry.plugin
  const assigned = pageAssigned(item)
  const actual = pageActual(item)
  const mismatch = pageMismatch(item)
  const meta = pageMetaText(item)
  const actualSource = item?.actual
    ? PAGE_ACTUAL_SOURCE[item.actual.source] || '最近记录'
    : item?.experience?.actualChain
      ? '最近上报'
      : '未知'
  return `<li class="domain-row${mismatch ? ' mismatch' : ''}" data-domain="${esc(entry.host)}" tabindex="0" role="button" aria-label="查看 ${esc(entry.host)} 的路由详情">
    <div class="domain-line">
      <span class="domain-name" title="${esc(entry.host)}">${esc(entry.host)}</span>
      ${entry.main ? '<span class="domain-badge">主页面</span>' : ''}
      <span class="domain-count">${entry.count ? `${fmtCount(entry.count)} 个请求` : ''}</span>
    </div>
    <div class="domain-line nodes">
      <span class="node-chip ${assigned.tone}" title="插件分配：${esc(assigned.text)}">分配 ${esc(assigned.text)}</span>
      <span class="node-chip ${actual.tone}" title="实际节点（${actualSource}）：${esc(actual.text)}${mismatch ? '（与分配不一致）' : ''}">实际 ${esc(actual.text)}${mismatch ? ' ⚠' : ''}</span>
    </div>
    ${meta ? `<div class="domain-meta">${esc(meta)}</div>` : ''}
  </li>`
}

const pageCardHTML = () => {
  const page = state.page
  if (page.status === 'idle') return ''
  if (page.status === 'loading') {
    return `<section class="card page-card">
      <div class="page-head"><span class="section-label">本页域名</span><span class="section-note">加载中…</span></div>
    </section>`
  }
  if (page.status === 'error') {
    return `<section class="card page-card">
      <div class="page-head"><span class="section-label">本页域名</span></div>
      <p class="page-empty">${esc(page.error || '读取本页域名失败')}</p>
    </section>`
  }
  if (!page.domains.length) {
    return `<section class="card page-card">
      <div class="page-head"><span class="section-label">本页域名</span></div>
      <p class="page-empty">当前页面还没有可展示的资源域名。</p>
    </section>`
  }
  const mapped = page.domains.filter((entry) => {
    const item = entry.plugin
    return !!item && (item.mapping === 'node' || item.mapping === 'direct')
  }).length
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
  </section>`
}

const renderPage = () => {
  if (!pageList) return
  const previousList = pageList.querySelector('.domain-list')
  const scrollTop = previousList ? previousList.scrollTop : 0
  pageList.innerHTML = pageCardHTML()
  const nextList = pageList.querySelector('.domain-list')
  if (nextList && scrollTop) nextList.scrollTop = scrollTop
}

const idleHTML = () => `
  <section class="card empty-card">
    <p class="empty-title">查询任意域名的路由</p>
    <p class="empty-text">输入域名后可以看到它当前走直连还是代理、实际连接链路，以及最近的页面加载体验。</p>
  </section>`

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
  </section>`

const errorHTML = (message) => `
  <section class="card error-card">
    <p class="error-title">查询失败</p>
    <p class="error-text">${esc(message || '未知错误')}</p>
    <button type="button" class="btn" data-action="retry">重试</button>
  </section>`

const skeletonHTML = () => `
  <div class="skeleton" role="status" aria-label="查询中">
    <span></span><span></span><span></span>
  </div>`

const renderView = () => {
  const kind = state.view.kind
  if (kind === 'loading') view.innerHTML = skeletonHTML()
  else if (kind === 'ready') view.innerHTML = routeCardHTML()
  else if (kind === 'offline') view.innerHTML = offlineHTML()
  else if (kind === 'error') view.innerHTML = errorHTML(state.view.message)
  else view.innerHTML = idleHTML()
}

const render = () => {
  renderService()
  renderView()
  renderPage()
  const queryBtn = document.getElementById('queryBtn')
  queryBtn.disabled = state.busy || state.view.kind === 'loading'
}

const armNoticeTimer = () => {
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => {
    state.notice = null
    render()
  }, 4000)
}

/* ------------------------------------------------------------------ */
/* 数据                                                                */
/* ------------------------------------------------------------------ */

const setService = (status, port = 0) => {
  state.service = { status, port }
}

// 插件热重载/Service Worker 冷启动时，第一次探测可能失败；
// 重试几次再判定离线，避免把瞬时空窗锁死成“服务未连接”。
const SERVICE_RETRY_DELAYS_MS = [0, 300, 800]

const probeService = async () => {
  const response = await send({ type: 'targets' })
  const connected = (response?.results || []).filter((item) => item && item.port)
  return connected[0]?.port || 0
}

const loadTargets = async (manual = false) => {
  if (manual) {
    setService('checking')
    render()
  }
  let port = 0
  for (let attempt = 0; attempt < SERVICE_RETRY_DELAYS_MS.length; attempt++) {
    const delay = SERVICE_RETRY_DELAYS_MS[attempt]
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
    try {
      port = await probeService()
    } catch {
      port = 0
    }
    if (port) break
  }
  if (port) setService('online', port)
  else setService('offline')
  render()
}

const query = async (keepNotice = false) => {
  const seq = ++querySeq
  const domain = normalizeDomain(domainInput.value)
  if (!domain) {
    state.view = { kind: 'idle', message: '' }
    state.data = null
    render()
    return
  }
  domainInput.value = domain
  state.query = domain
  if (!keepNotice) state.notice = null
  if (state.service.status === 'offline') {
    // 服务可能刚重启完成：查询前重新探测一次，避免离线状态一直锁死
    await loadTargets(true)
    if (state.service.status === 'offline') {
      state.view = { kind: 'offline', message: '' }
      state.data = null
      render()
      return
    }
  }
  state.view = { kind: 'loading', message: '' }
  state.data = null
  render()
  try {
    const response = await send({ type: 'state', domain })
    if (seq !== querySeq) return
    if (response?.ok) {
      const item = (response.results || []).find((entry) => entry?.ok && entry?.result)?.result
      if (item) {
        state.view = { kind: 'ready', message: '' }
        state.data = item
      } else {
        state.view = { kind: 'error', message: '插件没有返回这个域名的状态。' }
      }
      render()
      return
    }
    const message = String(response?.error || '')
    if (/未找到插件/.test(message)) {
      setService('offline')
      state.view = { kind: 'offline', message: '' }
      render()
      return
    }
    const details = (response?.results || [])
      .map((entry) => entry?.error || (entry?.status ? `HTTP ${entry.status}` : ''))
      .filter(Boolean)
      .join('；')
    state.view = { kind: 'error', message: message || details || '未知错误' }
    render()
  } catch (error) {
    if (seq !== querySeq) return
    state.view = { kind: 'error', message: error?.message || String(error) }
    render()
  }
}

const override = async (mode) => {
  const domain = normalizeDomain(domainInput.value)
  if (!domain || state.busy) return
  domainInput.value = domain
  state.query = domain
  state.busy = true
  state.pendingMode = mode
  state.notice = null
  render()
  try {
    const response = await send({ type: 'override', domain, mode })
    const results = response?.results || []
    if (!response?.ok) {
      const detail = results
        .filter((entry) => !entry.ok)
        .map((entry) => entry.error || (entry.status ? `HTTP ${entry.status}` : '失败'))
        .join('；')
      state.notice = { type: 'err', text: `切换失败：${response?.error || detail || '未知错误'}` }
    } else {
      const warning = results.map((entry) => entry.result?.warning).filter(Boolean)[0]
      state.notice = { type: 'ok', text: `已设为${modeLabel(mode)}${warning ? `。${warning}` : ''}` }
      setService('online', state.service.port)
    }
  } catch (error) {
    state.notice = { type: 'err', text: `切换失败：${error?.message || error}` }
  } finally {
    state.busy = false
    state.pendingMode = ''
    await query(true)
    loadPage(state.pageTabId, true)
    if (state.notice) armNoticeTimer()
  }
}

/**
 * 读取当前标签页的域名列表，再批量查询插件状态。
 * 内容脚本不可用（例如错误页、chrome:// 页面）时退回标签页 URL / 失败域名。
 */
const loadPage = async (tabId, manual = false) => {
  const seq = ++pageSeq
  if (tabId === null || tabId === undefined) {
    state.pageBusy = false
    state.page = { status: 'idle', domains: [], error: '', offline: false, queryFailed: false }
    renderPage()
    return
  }
  state.pageBusy = true
  if (manual || state.page.status === 'idle') {
    state.page = { ...state.page, status: 'loading', error: '' }
  }
  renderPage()
  let collected = null
  try {
    collected = await send({ type: 'pageDomains', tabId })
  } catch (error) {
    collected = { ok: false, error: error?.message || String(error) }
  }
  if (seq !== pageSeq) return
  let entries = Array.isArray(collected?.domains) ? collected.domains : []
  if (!entries.length) {
    let fallbackHost = state.failedHost || ''
    if (!fallbackHost) {
      const tabs = await queryTabs()
      if (seq !== pageSeq) return
      try {
        const url = new URL(tabs[0]?.url || '')
        // chrome://、扩展页等非 HTTP(S) 页面的 hostname 不是真实域名
        if (/^https?:$/.test(url.protocol)) fallbackHost = url.hostname
      } catch {}
    }
    if (fallbackHost) {
      entries = [{ host: fallbackHost, main: true, count: 0, bytes: 0, maxTtfbMs: 0, maxMs: 0 }]
    }
  }
  const states = Object.create(null)
  const offline = state.service.status !== 'online'
  let queryFailed = false
  if (!offline && entries.length) {
    try {
      const response = await send({ type: 'page', domains: entries.map((entry) => entry.host) })
      if (seq !== pageSeq) return
      const result = (response?.results || []).find(
        (item) => item?.ok && Array.isArray(item.result?.domains),
      )?.result
      if (result?.domains) {
        for (const item of result.domains) {
          if (item && item.domain) states[item.domain] = item
        }
      } else {
        queryFailed = true
      }
    } catch {
      if (seq !== pageSeq) return
      queryFailed = true
    }
  }
  state.page = {
    status: 'ready',
    domains: entries.map((entry) => ({ ...entry, plugin: states[entry.host] || null })),
    error: '',
    offline,
    queryFailed,
  }
  state.pageBusy = false
  renderPage()
}

const selectDomain = (domain) => {
  if (!domain || state.busy) return
  domainInput.value = domain
  query().then(() => {
    try {
      view.scrollIntoView({ block: 'nearest' })
    } catch {}
  })
}

/* ------------------------------------------------------------------ */
/* 事件与初始化                                                        */
/* ------------------------------------------------------------------ */

queryForm.addEventListener('submit', (event) => {
  event.preventDefault()
  if (!state.busy) query()
})

serviceStatus.addEventListener('click', () => {
  loadTargets(true).then(() => {
    if (domainInput.value) query(true)
    loadPage(state.pageTabId, true)
  })
})

pageList.addEventListener('click', (event) => {
  if (event.target.closest('[data-action="refreshPage"]')) {
    loadPage(state.pageTabId, true)
    return
  }
  const row = event.target.closest('[data-domain]')
  if (row) selectDomain(row.dataset.domain)
})

pageList.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return
  const row = event.target.closest('[data-domain]')
  if (!row) return
  event.preventDefault()
  selectDomain(row.dataset.domain)
})

view.addEventListener('click', (event) => {
  const modeButton = event.target.closest('[data-mode]')
  if (modeButton) {
    if (!state.busy) override(modeButton.dataset.mode)
    return
  }
  if (event.target.closest('#retryService')) {
    loadTargets(true).then(() => {
      if (domainInput.value) query(true)
    })
    return
  }
  if (event.target.closest('[data-action="retry"]')) {
    if (!state.busy) query(true)
  }
})

const init = async () => {
  const tabs = await queryTabs()
  const tab = tabs[0]
  state.pageTabId = tab?.id ?? null
  let host = ''
  try {
    const url = new URL(tab?.url || '')
    if (/^https?:$/.test(url.protocol)) host = url.hostname
  } catch {}
  if (tab?.id != null) {
    try {
      const key = `failed:${tab.id}`
      const data = await storageGet(key)
      const failed = data[key]
      if (failed?.host) {
        state.failedHost = failed.host
        domainInput.value = failed.host
        failedBanner.hidden = false
        failedBanner.textContent = `本标签页上次加载失败：${failed.host}${
          failed.error ? `（${failed.error}）` : ''
        }，请直接切换策略。`
      }
    } catch {}
  }
  if (!domainInput.value && host) domainInput.value = host
  await loadTargets()
  if (domainInput.value) await query()
  else {
    state.view = { kind: 'idle', message: '' }
    render()
  }
  await loadPage(state.pageTabId)
}

init()