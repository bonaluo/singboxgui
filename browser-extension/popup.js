'use strict';

const errorStore = chrome.storage.session || chrome.storage.local
const domainInput = document.getElementById('domain')
const view = document.getElementById('view')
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
}

let noticeTimer = 0
let querySeq = 0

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
  const chain = exp?.actualChain || ''
  const chosenLabel = item.chosen === 'direct' ? '直连' : item.chosen || routeLabel
  const actual =
    item.actualRoute === 'direct' ? '直连' : item.actualRoute === 'proxy' ? '代理' : exp ? '未知' : '待上报'
  const override =
    item.override === 'direct' ? '强制直连' : item.override === 'proxy' ? '强制代理' : '自动'
  const warnings = []
  if (item.warning) warnings.push(item.warning)
  if (item.blockDirectUntil) {
    warnings.push(
      `直连暂停至 ${new Date(item.blockDirectUntil).toLocaleString('zh-CN', { hour12: false })}`,
    )
  }
  if (exp?.actualRoute && item.mode !== 'none' && exp.actualRoute !== item.mode) {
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
      <div><dt>实际链路</dt><dd>${esc(actual)}</dd></div>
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
    if (state.notice) armNoticeTimer()
  }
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
  })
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
}

init()