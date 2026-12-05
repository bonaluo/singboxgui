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