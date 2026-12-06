'use strict';

(() => {
  if (window.top !== window) return
  const REPORT_DELAY_MS = 2500
  const MAX_HOSTS = 30
  let reported = false

  const isBadHost = (host) => {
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
      }
      existing.count += 1
      existing.bytes += Number(item.transferSize) || 0
      const ttfb =
        Number(item.responseStart) > 0 && Number(item.startTime) >= 0
          ? Number(item.responseStart) - Number(item.startTime)
          : 0
      existing.maxTtfbMs = Math.max(existing.maxTtfbMs, ttfb)
      existing.maxMs = Math.max(existing.maxMs, Number(item.duration) || 0)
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
      byHost.set(mainHost, {
        host: mainHost,
        main: true,
        count: 1,
        bytes: Number(nav?.transferSize) || 0,
        maxTtfbMs:
          nav && Number(nav.responseStart) > 0 && Number(nav.startTime) >= 0
            ? Math.max(0, Math.round(Number(nav.responseStart) - Number(nav.startTime)))
            : 0,
        maxMs: nav ? Math.max(0, Math.round(Number(nav.duration) || 0)) : 0,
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

  const reportExperience = () => {
    if (reported) return
    reported = true
    if (!/^https?:$/.test(location.protocol)) return
    if (isBadHost(location.hostname)) return
    let nav = null
    try {
      nav = performance.getEntriesByType('navigation')?.[0] || null
    } catch {
      nav = null
    }
    if (!nav) return
    const payload = {
      domain: location.hostname,
      url: location.origin + location.pathname,
      nav: {
        ttfbMs: Math.max(0, Math.round(nav.responseStart - nav.startTime)),
        loadMs: Math.max(0, Math.round(nav.loadEventEnd - nav.startTime)),
        dclMs: Math.max(0, Math.round(nav.domContentLoadedEventEnd - nav.startTime)),
        transferSize: Number(nav.transferSize) || 0,
      },
      resources: collectResources(),
      ts: Date.now(),
    }
    try {
      chrome.runtime.sendMessage({ type: 'report', payload }).catch(() => {})
    } catch {}
  }

  if (document.readyState === 'complete') {
    setTimeout(reportExperience, REPORT_DELAY_MS)
  } else {
    window.addEventListener('load', () => setTimeout(reportExperience, REPORT_DELAY_MS), { once: true })
  }
})()