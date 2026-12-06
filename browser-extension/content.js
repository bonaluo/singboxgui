'use strict';

(() => {
  if (window.top !== window) return
  const Shared = globalThis.DaoShared
  const REPORT_DELAY_MS = 2500
  // 视频分片/播放器 API 往往在 load 之后才发出：继续轮询 Resource Timing，
  // 有新资源就补报，让插件收得到晚到的 XHR 状态证据。
  // 轮询间隔大于插件的 15 秒去重窗口，避免补报被判 duplicate。
  const REPORT_POLL_MS = 20000
  const REPORT_WINDOW_MS = 15 * 60 * 1000
  const MAX_HOSTS = 30
  const RESOURCE_BUFFER_SIZE = 4000
  let reportTimer = 0
  let reportStartedAt = 0
  let reportedResources = -1
  let reportSeq = 0

  // 重型页面的 Resource Timing 默认约 250 条，扩容后能保留更多资源样本
  try {
    performance.setResourceTimingBufferSize(RESOURCE_BUFFER_SIZE)
  } catch {}

  const isBadHost = (host) => {
    if (Shared) return Shared.isBadHost(host)
    if (!host) return true
    if (host === 'localhost' || host.endsWith('.localhost')) return true
    if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':')) return true
    if (!host.includes('.')) return true
    return false
  }

  const collectResources = () => {
    let entries = []
    try {
      entries = performance.getEntriesByType('resource') || []
    } catch {
      entries = []
    }
    const byHost = new Map()
    let totalBytes = 0
    let maxMs = 0
    for (const item of entries) {
      let host = ''
      try {
        host = new URL(item.name).hostname
      } catch {
        continue
      }
      if (!host || isBadHost(host)) continue
      const existing = byHost.get(host) || {
        host,
        count: 0,
        bytes: 0,
        maxTtfbMs: 0,
        maxMs: 0,
        sampleUrl: '',
        sampleType: '',
        sampleStatus: 0,
        sampleDeliveryType: '',
        sampleTtfbMs: 0,
        sampleDurationMs: 0,
        sampleBytes: 0,
        sampleScore: -Infinity,
      }
      existing.count += 1
      existing.bytes += Number(item.transferSize) || 0
      const ttfb =
        Number(item.responseStart) > 0 && Number(item.startTime) >= 0
          ? Number(item.responseStart) - Number(item.startTime)
          : 0
      existing.maxTtfbMs = Math.max(existing.maxTtfbMs, ttfb)
      existing.maxMs = Math.max(existing.maxMs, Number(item.duration) || 0)
      // 真实资源样本：优先静态图片/脚本/样式，供插件按真实路径复测
      const sampleType = Shared?.resourceTypeOf(item.initiatorType) || String(item.initiatorType || '')
      const sampleStatus = Number(item.responseStatus) || 0
      const sampleUrl =
        Shared?.sanitizeResourceUrl(item.name, sampleType, sampleStatus, host) || ''
      if (sampleUrl) {
        const score = Shared
          ? Shared.sampleScore(sampleType, sampleStatus, item.duration, item.name)
          : 0
        if (score > existing.sampleScore) {
          existing.sampleScore = score
          existing.sampleUrl = sampleUrl
          existing.sampleType = sampleType
          existing.sampleStatus = sampleStatus
          existing.sampleDeliveryType = String(item.deliveryType || '')
          // 证据新鲜度按真实响应结束时间算，而不是按报告到达时间
          existing.sampleAt = Math.round(
            performance.timeOrigin +
              (Number(item.responseEnd) ||
                (Number(item.startTime) || 0) + (Number(item.duration) || 0)),
          )
          existing.sampleTtfbMs = Math.round(ttfb)
          existing.sampleDurationMs = Math.round(Number(item.duration) || 0)
          existing.sampleBytes = Number(item.transferSize) || 0
        }
      }
      totalBytes += Number(item.transferSize) || 0
      maxMs = Math.max(maxMs, Number(item.duration) || 0)
      byHost.set(host, existing)
    }
    return {
      count: entries.length,
      bytes: totalBytes,
      maxMs: Math.round(maxMs),
      hosts: [...byHost.values()]
        .sort((a, b) => b.maxMs - a.maxMs)
        .slice(0, MAX_HOSTS)
        .map((item) => ({
          ...item,
          maxTtfbMs: Math.round(item.maxTtfbMs),
          maxMs: Math.round(item.maxMs),
        })),
    }
  }

  /**
   * 扩展弹窗「本页域名」：主文档 + 当前页面实际加载过的资源域名。
   * 只使用 performance timing，不读取页面内容，域名数量与上报保持一致（最多 30 个子域）。
   */
  const collectPageDomains = () => {
    const resources = collectResources()
    const mainHost = location.hostname
    const byHost = new Map()
    if (!isBadHost(mainHost)) {
      let nav = null
      try {
        nav = performance.getEntriesByType('navigation')?.[0] || null
      } catch {
        nav = null
      }
      const mainTtfb =
        nav && Number(nav.responseStart) > 0 && Number(nav.startTime) >= 0
          ? Math.max(0, Math.round(Number(nav.responseStart) - Number(nav.startTime)))
          : 0
      const mainStatus = Number(nav?.responseStatus) || 0
      const mainUrl =
        Shared?.sanitizeResourceUrl(
          location.origin + location.pathname,
          'main',
          mainStatus,
          mainHost,
          true,
        ) || ''
      byHost.set(mainHost, {
        host: mainHost,
        main: true,
        count: 1,
        bytes: Number(nav?.transferSize) || 0,
        maxTtfbMs: mainTtfb,
        maxMs: nav ? Math.max(0, Math.round(Number(nav.duration) || 0)) : 0,
        sampleUrl: mainUrl,
        sampleType: 'main',
        sampleStatus: mainStatus,
        sampleTtfbMs: mainTtfb,
        sampleDurationMs: nav ? Math.max(0, Math.round(Number(nav.duration) || 0)) : 0,
        sampleBytes: Number(nav?.transferSize) || 0,
      })
    }
    for (const item of resources.hosts) {
      const existing = byHost.get(item.host)
      if (existing) {
        existing.count += item.count
        existing.bytes += item.bytes
        existing.maxTtfbMs = Math.max(existing.maxTtfbMs, item.maxTtfbMs)
        existing.maxMs = Math.max(existing.maxMs, item.maxMs)
      } else {
        byHost.set(item.host, { ...item })
      }
    }
    return {
      ok: true,
      host: mainHost,
      url: location.href,
      at: Date.now(),
      domains: [...byHost.values()].sort(
        (a, b) =>
          Number(!!b.main) - Number(!!a.main) ||
          b.count - a.count ||
          (a.host > b.host ? 1 : a.host < b.host ? -1 : 0),
      ),
    }
  }

  // 弹窗按需查询本页域名；只在顶层框架响应，避免 iframe 重复回答
  try {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (message?.type !== 'pageDomains') return
      try {
        sendResponse(collectPageDomains())
      } catch (error) {
        sendResponse({ ok: false, error: String(error?.message || error) })
      }
    })
  } catch {}

  const resourceEntryCount = () => {
    try {
      return (performance.getEntriesByType('resource') || []).length
    } catch {
      return 0
    }
  }

  const sendExperienceReport = (force = false) => {
    if (!/^https?:$/.test(location.protocol)) return false
    if (isBadHost(location.hostname)) return false
    const resourceCount = resourceEntryCount()
    if (!force && resourceCount <= reportedResources) return false
    let nav = null
    try {
      nav = performance.getEntriesByType('navigation')?.[0] || null
    } catch {
      nav = null
    }
    if (!nav) return false
    const navStatus = Number(nav.responseStatus) || 0
    const payload = {
      schema: 2,
      reportKind: 'content',
      seq: (reportSeq += 1),
      domain: location.hostname,
      url: location.origin + location.pathname,
      nav: {
        ttfbMs: Math.max(0, Math.round(nav.responseStart - nav.startTime)),
        loadMs: Math.max(0, Math.round(nav.loadEventEnd - nav.startTime)),
        dclMs: Math.max(0, Math.round(nav.domContentLoadedEventEnd - nav.startTime)),
        transferSize: Number(nav.transferSize) || 0,
        startAt: Math.round(performance.timeOrigin + nav.startTime),
        status: navStatus,
        statusKnown: navStatus > 0,
        failed: false,
        error: '',
      },
      resources: collectResources(),
      ts: Date.now(),
    }
    try {
      chrome.runtime.sendMessage({ type: 'report', payload }).catch(() => {})
    } catch {}
    reportedResources = resourceCount
    return true
  }

  const pollExperienceReport = () => {
    if (Date.now() - reportStartedAt > REPORT_WINDOW_MS) return
    sendExperienceReport(false)
    reportTimer = setTimeout(pollExperienceReport, REPORT_POLL_MS)
  }

  const startExperienceReports = () => {
    if (reportStartedAt) return
    reportStartedAt = Date.now()
    sendExperienceReport(true)
    reportTimer = setTimeout(pollExperienceReport, REPORT_POLL_MS)
  }

  if (document.readyState === 'complete') {
    setTimeout(startExperienceReports, REPORT_DELAY_MS)
  } else {
    window.addEventListener('load', () => setTimeout(startExperienceReports, REPORT_DELAY_MS), { once: true })
  }

  // 缓冲满时先补报再清空，否则条目数停在上限，后续分片永远不会再触发补报
  try {
    performance.onresourcetimingbufferfull = () => {
      sendExperienceReport(true)
      try {
        performance.clearResourceTimings()
      } catch {}
      reportedResources = 0
    }
  } catch {}

  // 页面隐藏/卸载时补一份：晚到的视频分片可能刚好在这之前完成
  document.addEventListener(
    'visibilitychange',
    () => {
      if (document.visibilityState === 'hidden') sendExperienceReport(true)
    },
    { capture: true },
  )
  window.addEventListener('pagehide', () => sendExperienceReport(true), { capture: true })
})()
