'use strict';

// webRequest 侧的真实请求聚合：状态码、失败、TTFB、真实资源 URL。
// 只观察，不阻断请求；不读取请求头、Cookie、请求体。
(() => {
  const Shared = globalThis.DaoShared
  if (!Shared) return

  const MAX_TABS = 20
  const MAX_HOSTS_PER_TAB = 80
  const MAX_REQUESTS_PER_TAB = 2000
  const MAX_SAMPLES = 32
  const SETTINGS_KEY = 'experienceSettings'
  const SESSION_KEY = 'daoWebRequest'
  // 页面加载后视频分片还会持续请求：聚合保留 10 分钟，并在每次上报时续期；
  // 旧版 60 秒就清掉，晚到的 XHR 永远到不了插件。
  const CLEAR_DELAY_MS = 10 * 60 * 1000
  const SAVE_DELAY_MS = 500
  const TRACKED_TYPES = new Set([
    'main_frame',
    'sub_frame',
    'script',
    'stylesheet',
    'image',
    'font',
    'media',
    // fetch/XHR 的 type 是 xmlhttprequest；视频 m3u8、播放器 API 都在这一类里。
    'xmlhttprequest',
  ])
  const ERROR_IGNORE_RE =
    /ERR_ABORTED|ERR_BLOCKED_BY_CLIENT|ERR_BLOCKED_BY_RESPONSE|ERR_BLOCKED_BY_ORB|ERR_BLOCKED_BY_CSP|ERR_BLOCKED_BY_ADMINISTRATOR|ERR_CACHE_|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/i

  const storage = chrome.storage.session || chrome.storage.local
  const tabs = new Map()
  const clearTimers = new Map()
  const settings = { webRequestEnabled: true, includeSubframes: false, ready: false }
  let saveTimer = 0
  let restored = false

  const now = () => Date.now()

  const readSettings = () => {
    try {
      chrome.storage.local.get(SETTINGS_KEY, (data) => {
        const value = data?.[SETTINGS_KEY]
        if (value && typeof value === 'object') {
          settings.webRequestEnabled = value.webRequestEnabled !== false
          settings.includeSubframes = value.includeSubframes === true
        }
        settings.ready = true
        if (!settings.webRequestEnabled) {
          tabs.clear()
          for (const timer of clearTimers.values()) clearTimeout(timer)
          clearTimers.clear()
        }
      })
    } catch {}
  }

  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[SETTINGS_KEY]) return
      const value = changes[SETTINGS_KEY].newValue
      if (value && typeof value === 'object') {
        settings.webRequestEnabled = value.webRequestEnabled !== false
        settings.includeSubframes = value.includeSubframes === true
      }
      settings.ready = true
      if (!settings.webRequestEnabled) {
        tabs.clear()
        for (const timer of clearTimers.values()) clearTimeout(timer)
        clearTimers.clear()
      }
    })
  } catch {}

  const hostOf = (raw) => {
    try {
      const host = new URL(String(raw || '')).hostname.toLowerCase()
      return host && !Shared.isBadHost(host) ? host : ''
    } catch {
      return ''
    }
  }

  const isHttp = (url) => /^https?:$/i.test((() => {
    try {
      return new URL(String(url || '')).protocol
    } catch {
      return ''
    }
  })())

  const isTracked = (details) => {
    if (!settings.webRequestEnabled) return false
    if (!details || details.tabId < 0) return false
    if (!isHttp(details.url)) return false
    if (details.frameId !== 0 && !settings.includeSubframes) return false
    if (!TRACKED_TYPES.has(String(details.type || ''))) return false
    if (details.method && String(details.method).toUpperCase() !== 'GET') return false
    return true
  }

  const startTab = () => ({
    navStartAt: 0,
    main: null,
    hosts: new Map(),
    requests: new Map(),
    lastAt: now(),
    reportedAt: 0,
  })

  const pruneTabs = () => {
    if (tabs.size <= MAX_TABS) return
    const sorted = [...tabs.entries()].sort((a, b) => (a[1].lastAt || 0) - (b[1].lastAt || 0))
    for (let i = 0; i < tabs.size - MAX_TABS; i++) tabs.delete(sorted[i][0])
  }

  const ensureTab = (tabId) => {
    let tab = tabs.get(tabId)
    if (!tab) {
      tab = startTab()
      tabs.set(tabId, tab)
      pruneTabs()
    }
    tab.lastAt = now()
    return tab
  }

  /** 续期标签页聚合的清理定时器；每次 collect 都会重置，保证持续上报期间数据不被清掉 */
  const armClearTimer = (tabId) => {
    const existing = clearTimers.get(tabId)
    if (existing) clearTimeout(existing)
    clearTimers.set(
      tabId,
      setTimeout(() => {
        tabs.delete(tabId)
        clearTimers.delete(tabId)
      }, CLEAR_DELAY_MS),
    )
  }

  const ensureMain = (tab) => {
    if (!tab.main) {
      tab.main = {
        status: 0,
        failed: false,
        error: '',
        fromCache: false,
        fromServiceWorker: false,
        ttfbMs: null,
        durationMs: null,
        redirects: 0,
      }
    }
    return tab.main
  }

  const ensureHost = (tab, host) => {
    let item = tab.hosts.get(host)
    if (item) return item
    if (tab.hosts.size >= MAX_HOSTS_PER_TAB) return null
    item = {
      host,
      requests: 0,
      completed: 0,
      failed: 0,
      cached: 0,
      failedNetwork: 0,
      ignored: 0,
      statuses: Object.create(null),
      errors: Object.create(null),
      ttfbSamples: [],
      durationSamples: [],
      firstAt: 0,
      lastAt: 0,
      sampleUrl: '',
      sampleType: '',
      sampleStatus: 0,
      sampleScore: -Infinity,
    }
    tab.hosts.set(host, item)
    return item
  }

  const pushSample = (list, value) => {
    const n = Number(value)
    if (!Number.isFinite(n) || n <= 0) return
    list.push(Math.round(n))
    if (list.length > MAX_SAMPLES) list.splice(0, list.length - MAX_SAMPLES)
  }

  const percentile = (list, p) => {
    if (!Array.isArray(list) || !list.length) return null
    const sorted = [...list].sort((a, b) => a - b)
    const index = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)))
    return sorted[index]
  }

  const updateSample = (host, rec, status) => {
    const type = rec.type === 'image' ? 'img' : rec.type === 'stylesheet' ? 'link' : rec.type
    const url = Shared.sanitizeResourceUrl(rec.url, type, status, host.host)
    if (!url) return
    const score = Shared.sampleScore(type, status, rec.durationMs, rec.url)
    if (score <= host.sampleScore) return
    host.sampleScore = score
    host.sampleUrl = url
    host.sampleType = type
    host.sampleStatus = Number(status) || 0
  }

  const finalize = (details, error) => {
    const tab = tabs.get(details.tabId)
    if (!tab) return
    const rec = tab.requests.get(details.requestId)
    if (!rec || rec.done) return
    rec.done = true
    tab.requests.delete(details.requestId)
    tab.lastAt = now()

    const completedAt = Number(details.timeStamp) || now()
    const status = Number(details.statusCode) || Number(rec.status) || 0
    const fromCache = details.fromCache === true || rec.fromCache === true
    const fromServiceWorker = details.fromServiceWorker === true || rec.fromServiceWorker === true
    const durationMs = completedAt - Number(rec.startedAt || completedAt)

    if (rec.type === 'main_frame') {
      const main = ensureMain(tab)
      main.status = status || main.status || 0
      main.fromCache = fromCache
      main.fromServiceWorker = fromServiceWorker
      main.url = rec.url || main.url || ''
      main.durationMs = Math.max(1, Math.round(durationMs))
      if (error) {
        main.failed = true
        main.error = String(error)
      }
      if (rec.responseAt && rec.hopStartedAt) {
        main.ttfbMs = Math.max(1, Math.round(Number(rec.responseAt) - Number(rec.hopStartedAt)))
      }
      scheduleSave()
      return
    }

    const host = ensureHost(tab, rec.host)
    if (!host) return
    host.requests += 1
    host.lastAt = completedAt
    if (!host.firstAt) host.firstAt = Number(rec.startedAt) || completedAt

    if (fromCache) {
      host.cached += 1
      scheduleSave()
      return
    }
    if (fromServiceWorker) {
      host.ignored += 1
      scheduleSave()
      return
    }

    if (error) {
      host.failed += 1
      host.failedNetwork += 1
      host.errors[String(error)] = (host.errors[String(error)] || 0) + 1
      scheduleSave()
      return
    }

    host.completed += 1
    if (status) {
      const key = String(status)
      host.statuses[key] = (host.statuses[key] || 0) + 1
      if (Shared.statusIsOk(status)) {
        pushSample(host.ttfbSamples, rec.responseAt && rec.hopStartedAt ? rec.responseAt - rec.hopStartedAt : 0)
        pushSample(host.durationSamples, durationMs)
        updateSample(host, rec, status)
      }
    }
    scheduleSave()
  }

  const onBeforeRequest = (details) => {
    if (!isTracked(details)) return
    const host = hostOf(details.url)
    if (!host) return
    const tab = ensureTab(details.tabId)
    const prev = tab.requests.get(details.requestId)
    if (details.type === 'main_frame' && !prev) {
      // 新的主文档请求（不是重定向的同一 requestId）：清掉上一页聚合与在途请求，
      // 同时取消上一页遗留的清理定时器，避免它误删新页面的聚合。
      const timer = clearTimers.get(details.tabId)
      if (timer) {
        clearTimeout(timer)
        clearTimers.delete(details.tabId)
      }
      tab.hosts = new Map()
      tab.requests = new Map()
      tab.main = null
      tab.navStartAt = Number(details.timeStamp) || now()
      tab.reportedAt = 0
    }
    const rec = prev || {
      requestId: details.requestId,
      tabId: details.tabId,
      type: details.type,
      method: details.method,
      startedAt: Number(details.timeStamp) || now(),
      hopStartedAt: 0,
      redirects: 0,
      done: false,
    }
    rec.hopStartedAt = Number(details.timeStamp) || now()
    rec.url = details.url
    rec.host = host
    tab.requests.set(details.requestId, rec)
    if (tab.requests.size > MAX_REQUESTS_PER_TAB) {
      const oldest = tab.requests.keys().next().value
      if (oldest !== undefined) tab.requests.delete(oldest)
    }
  }

  const onBeforeRedirect = (details) => {
    const rec = tabs.get(details.tabId)?.requests.get(details.requestId)
    if (rec) rec.redirects += 1
  }

  const onResponseStarted = (details) => {
    const tab = tabs.get(details.tabId)
    const rec = tab?.requests.get(details.requestId)
    if (!tab || !rec) return
    rec.status = Number(details.statusCode) || 0
    rec.responseAt = Number(details.timeStamp) || now()
    rec.fromCache = details.fromCache === true
    rec.fromServiceWorker = details.fromServiceWorker === true
    rec.ip = details.ip || ''
    if (rec.type === 'main_frame') {
      const main = ensureMain(tab)
      main.status = rec.status || main.status
      main.fromCache = rec.fromCache
      main.fromServiceWorker = rec.fromServiceWorker
      if (rec.hopStartedAt) main.ttfbMs = Math.max(1, Math.round(rec.responseAt - rec.hopStartedAt))
    }
  }

  const onCompleted = (details) => {
    const rec = tabs.get(details.tabId)?.requests.get(details.requestId)
    if (rec) {
      rec.status = Number(details.statusCode) || rec.status || 0
      rec.durationMs = (Number(details.timeStamp) || now()) - Number(rec.startedAt || now())
      rec.fromCache = details.fromCache === true || rec.fromCache === true
      rec.fromServiceWorker = details.fromServiceWorker === true || rec.fromServiceWorker === true
    }
    finalize(details, '')
  }

  const onErrorOccurred = (details) => {
    const error = String(details.error || '')
    if (!error || ERROR_IGNORE_RE.test(error)) {
      const rec = tabs.get(details.tabId)?.requests.get(details.requestId)
      if (rec) {
        rec.done = true
        tabs.get(details.tabId)?.requests.delete(details.requestId)
      }
      return
    }
    finalize(details, error)
  }

  const attach = (method, filter, extra) => {
    try {
      chrome.webRequest[method].addListener(
        method === 'onBeforeRequest'
          ? onBeforeRequest
          : method === 'onBeforeRedirect'
            ? onBeforeRedirect
            : method === 'onResponseStarted'
              ? onResponseStarted
              : method === 'onCompleted'
                ? onCompleted
                : onErrorOccurred,
        filter,
        extra,
      )
    } catch {}
  }

  const webFilter = {
    urls: ['http://*/*', 'https://*/*'],
    types: [...TRACKED_TYPES],
  }
  attach('onBeforeRequest', webFilter)
  attach('onBeforeRedirect', webFilter)
  attach('onResponseStarted', webFilter)
  attach('onCompleted', webFilter)
  attach('onErrorOccurred', webFilter)

  try {
    chrome.webNavigation.onBeforeNavigate.addListener((details) => {
      if (details.frameId !== 0) return
      const timer = clearTimers.get(details.tabId)
      if (timer) {
        clearTimeout(timer)
        clearTimers.delete(details.tabId)
      }
      const existing = tabs.get(details.tabId)
      // 若主文档请求已经在新导航里开始（事件顺序差异），保留这次聚合；否则清掉上一页
      if (existing && Number(existing.navStartAt) > 0 && now() - Number(existing.navStartAt) < 1000) {
        return
      }
      tabs.delete(details.tabId)
    })
  } catch {}

  try {
    chrome.tabs.onRemoved.addListener((tabId) => {
      tabs.delete(tabId)
      const timer = clearTimers.get(tabId)
      if (timer) {
        clearTimeout(timer)
        clearTimers.delete(tabId)
      }
    })
  } catch {}

  const publicHost = (host) => ({
    host: host.host,
    requests: host.requests,
    completed: host.completed,
    failed: host.failed,
    cached: host.cached,
    failedNetwork: host.failedNetwork,
    ignored: host.ignored,
    statuses: { ...host.statuses },
    errors: { ...host.errors },
    ttfbP50Ms: percentile(host.ttfbSamples, 0.5),
    ttfbP75Ms: percentile(host.ttfbSamples, 0.75),
    durationP50Ms: percentile(host.durationSamples, 0.5),
    firstAt: host.firstAt,
    lastAt: host.lastAt,
    sampleUrl: host.sampleUrl,
    sampleType: host.sampleType,
    sampleStatus: host.sampleStatus,
  })

  const snapshot = () => ({
    savedAt: now(),
    tabs: [...tabs.entries()].map(([tabId, tab]) => [
      tabId,
      {
        navStartAt: tab.navStartAt,
        main: tab.main,
        lastAt: tab.lastAt,
        reportedAt: tab.reportedAt,
        hosts: [...tab.hosts.values()].map((host) => ({
          ...host,
          statuses: { ...host.statuses },
          errors: { ...host.errors },
          ttfbSamples: host.ttfbSamples.slice(),
          durationSamples: host.durationSamples.slice(),
        })),
      },
    ]),
  })

  const saveNow = () => {
    try {
      storage.set({ [SESSION_KEY]: snapshot() })
    } catch {}
  }

  const scheduleSave = () => {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(saveNow, SAVE_DELAY_MS)
  }

  const restore = () => {
    try {
      storage.get(SESSION_KEY, (data) => {
        restored = true
        if (!settings.webRequestEnabled) return
        const saved = data?.[SESSION_KEY]
        if (!saved || !Array.isArray(saved.tabs)) return
        const savedAt = Number(saved.savedAt) || 0
        if (!savedAt || now() - savedAt > 10 * 60 * 1000) return
        for (const [tabId, value] of saved.tabs) {
          if (tabs.has(tabId) || !value || typeof value !== 'object') continue
          const tab = startTab()
          tab.navStartAt = Number(value.navStartAt) || 0
          tab.main = value.main || null
          tab.lastAt = Number(value.lastAt) || now()
          tab.reportedAt = Number(value.reportedAt) || 0
          for (const host of value.hosts || []) {
            if (host?.host) tab.hosts.set(host.host, host)
          }
          tabs.set(tabId, tab)
          // Service Worker 休眠会丢掉旧定时器，恢复聚合后重新安排清理
          armClearTimer(tabId)
        }
        pruneTabs()
      })
    } catch {
      restored = true
    }
  }

  const reportId = (tabId, tab, payload) => {
    // 以 webRequest 记录的导航开始时间为准，确保 content 报告与最小/失败报告能互相去重
    const start = Number(tab?.navStartAt) || Number(payload?.nav?.startAt) || now()
    return `${tabId}:${start}`
  }

  const collect = (tabId, payload) => {
    const tab = tabId === undefined || tabId === null ? null : tabs.get(tabId)
    if (!payload || typeof payload !== 'object') return payload
    payload.schema = 2
    const payloadNavStart = Number(payload?.nav?.startAt) || 0
    const tabNavStart = Number(tab?.navStartAt) || 0
    // 旧页面在导航后仍然可能发来 pagehide/轮询补报：它的 nav.startAt 与新页面的
    // webRequest 聚合对不上，绝不能把新页面主文档/资源的状态写到旧页面的域名上。
    const staleContentReport =
      !!tab &&
      payloadNavStart > 0 &&
      tabNavStart > 0 &&
      Math.abs(payloadNavStart - tabNavStart) > 5000
    payload.reportId = staleContentReport
      ? `${tabId}:${payloadNavStart}`
      : reportId(tabId, tab, payload)
    if (staleContentReport) return payload
    if (!settings.ready || !settings.webRequestEnabled) return payload
    if (!tab) return payload
    tab.reportedAt = now()
    const hosts = [...tab.hosts.values()]
      .sort((a, b) => b.requests - a.requests || b.lastAt - a.lastAt)
      .slice(0, 30)
      .map(publicHost)
    payload.net = {
      v: 1,
      collector: 'webrequest',
      complete: true,
      mainFrame: tab.main || null,
      hosts,
    }
    if (tab.main && payload.nav && typeof payload.nav === 'object') {
      if (Number(tab.main.status) > 0) payload.nav.status = Number(tab.main.status)
      if (tab.main.failed) {
        payload.nav.failed = true
        payload.nav.error = tab.main.error || ''
      }
      payload.nav.fromCache = !!tab.main.fromCache
    }
    armClearTimer(tabId)
    scheduleSave()
    return payload
  }

  const buildReport = (tabId, url, error, failed, expectedNavStartAt = 0) => {
    const host = hostOf(url)
    if (!host) return null
    if (!settings.ready || !settings.webRequestEnabled) return null
    const tab = tabs.get(tabId)
    if (expectedNavStartAt && Number(tab?.navStartAt) !== Number(expectedNavStartAt)) return null
    const main = tab?.main || {}
    // 导航已切换时不要用新页面的聚合去补旧页面的报告（同域不同页也拒绝）
    if (main.url && Shared.stripUrl(main.url) && Shared.stripUrl(main.url) !== Shared.stripUrl(url)) {
      return null
    }
    const payload = {
      schema: 2,
      reportId: `${tabId}:${Number(tab?.navStartAt) || now()}`,
      domain: host,
      url: Shared.stripUrl(url),
      ts: now(),
      nav: {
        ttfbMs: Number.isFinite(Number(main.ttfbMs)) ? Number(main.ttfbMs) : null,
        loadMs: null,
        dclMs: null,
        transferSize: 0,
        startAt: Number(tab?.navStartAt) || now(),
        status: Number(main.status) || 0,
        failed: !!failed || !!main.failed,
        error: String(error || main.error || ''),
        fromCache: !!main.fromCache,
      },
      resources: { count: 0, bytes: 0, maxMs: 0, hosts: [] },
    }
    return collect(tabId, payload)
  }

  const reset = (tabId) => {
    tabs.delete(tabId)
    const timer = clearTimers.get(tabId)
    if (timer) clearTimeout(timer)
    clearTimers.delete(tabId)
  }

  const navStartAt = (tabId) => Number(tabs.get(tabId)?.navStartAt) || 0

  try {
    chrome.runtime.onSuspend?.addListener(saveNow)
  } catch {}

  globalThis.DaoWebRequest = {
    collect,
    buildReport,
    reset,
    clear: reset,
    publicHost,
    reportId,
    navStartAt,
    __debug: { tabs, settings, restore, snapshot },
  }

  readSettings()
  restore()
})()
