'use strict';

importScripts('shared.js', 'webrequest.js');

// 共享浏览器代理：每个 target 对应一个实现 /report、/state、/override 的插件。
// 以后新增插件时，在这里追加一个 target（name/ports/token）即可。
const TARGETS = [
  {
    name: 'plugin-domain-best-node',
    ports: [20125, 20126, 20127, 20128, 20129, 20130, 20131, 20132, 20133, 20134],
    token: 'dao-experience-v1',
  },
]

const portCache = new Map()
const errorStore = chrome.storage.session || chrome.storage.local
// 单个端口的探测上限：端口被占用但不响应时不能拖住整个探测
const PROBE_TIMEOUT_MS = 800
// 批量/逐域查询上限：插件或 Clash API 卡住时，界面仍能回退到域名列表
const PAGE_TIMEOUT_MS = 4000
const STATE_TIMEOUT_MS = 2500
const OVERRIDE_TIMEOUT_MS = 8000
const PAGE_DOMAINS_TIMEOUT_MS = 1500
const REPORT_TIMEOUT_MS = 6000
const reportedTabs = new Map()
const fallbackTimers = new Map()

async function request(target, method, url, data, timeoutMs = 0) {
  const headers = {
    'Content-Type': 'application/json',
    'x-dao-token': target.token,
  }
  const controller = timeoutMs ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : 0
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: data ? JSON.stringify(data) : undefined,
      signal: controller ? controller.signal : undefined,
    })
    const text = await res.text().catch(() => '')
    let json = null
    try {
      json = JSON.parse(text)
    } catch {}
    return { status: res.status, ok: res.ok, json, text }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function probePort(target, port, domain) {
  try {
    const res = await request(
      target,
      'GET',
      `http://127.0.0.1:${port}/state?domain=${encodeURIComponent(domain || 'example.com')}`,
      null,
      PROBE_TIMEOUT_MS,
    )
    return res.status === 200 && res.json?.plugin === target.name
  } catch {
    return false
  }
}

async function findPort(target, domain) {
  const cached = portCache.get(target.name)
  if (cached && (await probePort(target, cached, domain))) return cached
  if (cached) portCache.delete(target.name)
  // 并行探测：串行扫描 10 个端口，遇到超时端口会把弹窗拖慢数秒
  const found = await Promise.all(target.ports.map((port) => probePort(target, port, domain)))
  const index = found.indexOf(true)
  if (index === -1) return 0
  const port = target.ports[index]
  portCache.set(target.name, port)
  return port
}

async function activeTargets(domain) {
  const active = []
  for (const target of TARGETS) {
    const port = await findPort(target, domain)
    if (port) active.push({ target, port })
  }
  return active
}

async function forwardReport(payload) {
  const domain = String(payload?.domain || '')
  const targets = await activeTargets(domain)
  const results = []
  for (const { target, port } of targets) {
    try {
      const res = await request(target, 'POST', `http://127.0.0.1:${port}/report`, payload, REPORT_TIMEOUT_MS)
      results.push({ target: target.name, ok: res.ok, status: res.status })
      if (!res.ok) portCache.delete(target.name)
    } catch (error) {
      portCache.delete(target.name)
      results.push({ target: target.name, ok: false, error: String(error?.message || error) })
    }
  }
  return { ok: results.some((item) => item.ok), results }
}

async function forwardOverride(domain, mode) {
  const targets = await activeTargets(domain)
  if (!targets.length) {
    return {
      ok: false,
      error: '未找到插件体验服务：请确认插件已运行、体验上报已开启、端口配置正确',
      results: [],
    }
  }
  const results = []
  for (const { target, port } of targets) {
    try {
      const res = await request(target, 'POST', `http://127.0.0.1:${port}/override`, { domain, mode }, OVERRIDE_TIMEOUT_MS)
      const ok = res.ok && res.json?.ok !== false
      results.push({
        target: target.name,
        ok,
        status: res.status,
        error: ok ? '' : res.json?.error || '',
        result: res.json,
      })
      if (!res.ok) portCache.delete(target.name)
    } catch (error) {
      portCache.delete(target.name)
      results.push({ target: target.name, ok: false, error: String(error?.message || error) })
    }
  }
  return { ok: results.some((item) => item.ok), results }
}

async function forwardState(domain) {
  const targets = await activeTargets(domain)
  if (!targets.length) {
    return { ok: false, error: '未找到插件体验服务', results: [] }
  }
  const results = []
  for (const { target, port } of targets) {
    try {
      const res = await request(
        target,
        'GET',
        `http://127.0.0.1:${port}/state?domain=${encodeURIComponent(domain)}`,
        null,
        STATE_TIMEOUT_MS,
      )
      results.push({ target: target.name, ok: res.ok, status: res.status, result: res.json })
      if (!res.ok) portCache.delete(target.name)
    } catch (error) {
      portCache.delete(target.name)
      results.push({ target: target.name, ok: false, error: String(error?.message || error) })
    }
  }
  return { ok: results.some((item) => item.ok), results }
}

async function forwardTargets() {
  const results = []
  for (const target of TARGETS) {
    const port = await findPort(target, '')
    results.push({ name: target.name, port })
  }
  return { ok: results.some((item) => item.port), results }
}

/** 旧版插件没有 /page：逐个域名调用 /state，保持扩展可用 */
async function queryStatesOnPort(target, port, domains) {
  const list = []
  let cursor = 0
  const worker = async () => {
    while (cursor < domains.length) {
      const domain = domains[cursor++]
      try {
        const res = await request(
          target,
          'GET',
          `http://127.0.0.1:${port}/state?domain=${encodeURIComponent(domain)}`,
          null,
          STATE_TIMEOUT_MS,
        )
        if (res.ok && res.json) {
          list.push({ ...res.json, domain: res.json.domain || domain })
        }
      } catch {}
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, domains.length) }, worker))
  return list
}

/**
 * 本页域名总览：一次批量查询插件分配节点、映射状态与实际链路。
 * 插件返回 404（版本较旧）时回退为逐域名 /state。
 */
async function forwardPage(domains) {
  const list = [
    ...new Set(
      (Array.isArray(domains) ? domains : [])
        .map((domain) => String(domain || '').trim().toLowerCase())
        .filter(Boolean),
    ),
  ].slice(0, 100)
  if (!list.length) return { ok: false, error: 'no-domains', results: [] }
  const targets = await activeTargets('')
  if (!targets.length) {
    return { ok: false, error: '未找到插件体验服务', results: [] }
  }
  const results = []
  for (const { target, port } of targets) {
    try {
      const res = await request(
        target,
        'GET',
        `http://127.0.0.1:${port}/page?domains=${encodeURIComponent(list.join(','))}`,
        null,
        PAGE_TIMEOUT_MS,
      )
      results.push({ target: target.name, ok: res.ok, status: res.status, result: res.json })
      if (!res.ok) portCache.delete(target.name)
    } catch (error) {
      portCache.delete(target.name)
      results.push({ target: target.name, ok: false, error: String(error?.message || error) })
    }
  }
  const hasPageData = results.some((item) => Array.isArray(item.result?.domains))
  // 只有明确 404（插件版本较旧）才逐域回退；超时/网络错误直接报错，
  // 避免插件或 Clash API 卡住时又发 30 个请求把弹窗拖住。
  const allNotFound = results.length > 0 && results.every((item) => item.status === 404)
  if (!hasPageData && allNotFound) {
    for (const { target, port } of targets) {
      const states = await queryStatesOnPort(target, port, list)
      if (states.length) {
        results.push({
          target: target.name,
          ok: true,
          status: 200,
          result: { ok: true, plugin: target.name, fallback: true, domains: states },
        })
        break
      }
    }
  }
  return { ok: results.some((item) => item.ok), results }
}

/** 向当前标签页的内容脚本索取本页实际加载过的域名 */
function pageDomainsForTab(tabId) {
  if (tabId === null || tabId === undefined) {
    return Promise.resolve({ ok: false, error: 'no-tab' })
  }
  return new Promise((resolve) => {
    let done = false
    let timer = 0
    const finish = (value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(value)
    }
    timer = setTimeout(
      () => finish({ ok: false, error: 'content-script-timeout' }),
      PAGE_DOMAINS_TIMEOUT_MS,
    )
    try {
      chrome.tabs.sendMessage(tabId, { type: 'pageDomains' }, (response) => {
        const error = chrome.runtime.lastError
        if (error) finish({ ok: false, error: error.message })
        else if (response?.ok) finish(response)
        else finish({ ok: false, error: response?.error || 'no-content-script' })
      })
    } catch (error) {
      finish({ ok: false, error: String(error?.message || error) })
    }
  })
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handle = async () => {
    switch (message?.type) {
      case 'report': {
        const tabId = sender.tab?.id
        if (tabId !== undefined && tabId !== null) {
          reportedTabs.set(tabId, Date.now())
          const fallbackTimer = fallbackTimers.get(tabId)
          if (fallbackTimer) {
            clearTimeout(fallbackTimer)
            fallbackTimers.delete(tabId)
          }
          if (reportedTabs.size > 200) {
            const oldest = reportedTabs.keys().next().value
            if (oldest !== undefined) reportedTabs.delete(oldest)
          }
          const payload = globalThis.DaoWebRequest?.collect(tabId, message.payload) || message.payload
          return forwardReport(payload)
        }
        return forwardReport(message.payload)
      }
      case 'override':
        return forwardOverride(String(message.domain || ''), String(message.mode || ''))
      case 'state':
        return forwardState(String(message.domain || ''))
      case 'page':
        return forwardPage(message.domains)
      case 'pageDomains':
        // 调用方带 tabId 时用它；页面内完整面板没有 tabId，用发送者所在的标签页
        return pageDomainsForTab(message.tabId ?? sender.tab?.id)
      case 'targets':
        return forwardTargets()
      case 'openOptions':
        try {
          chrome.runtime.openOptionsPage()
        } catch {}
        return { ok: true }
      default:
        return { ok: false, error: 'unknown-message' }
    }
  }
  handle()
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }))
  return true
})

try {
  chrome.tabs.onRemoved.addListener((tabId) => {
    reportedTabs.delete(tabId)
    const fallbackTimer = fallbackTimers.get(tabId)
    if (fallbackTimer) {
      clearTimeout(fallbackTimer)
      fallbackTimers.delete(tabId)
    }
  })
} catch {}

// 新导航开始时丢弃上一页的失败记录与上报去重标记
chrome.webNavigation.onBeforeNavigate.addListener((details) => {
  if (details.frameId !== 0) return
  reportedTabs.delete(details.tabId)
  const fallbackTimer = fallbackTimers.get(details.tabId)
  if (fallbackTimer) {
    clearTimeout(fallbackTimer)
    fallbackTimers.delete(details.tabId)
  }
})

// 记录主文档加载失败的域名：即使页面停在错误页，扩展菜单仍可用它切换代理
chrome.webNavigation.onErrorOccurred.addListener((details) => {
  if (details.frameId !== 0) return
  // 用户主动停止/导航被新页面取代时会报 ERR_ABORTED，不是真正的加载失败
  if (/ERR_ABORTED/.test(details.error || '')) return
  let url
  try {
    url = new URL(details.url)
    if (!/^https?:$/.test(url.protocol)) return
  } catch {
    return
  }
  errorStore.set({
    [`failed:${details.tabId}`]: {
      host: url.hostname,
      url: details.url,
      error: details.error || '',
      at: Date.now(),
    },
  })
  // content script 在错误页不会运行，这里单独把主文档失败上报给插件
  const expectedNavStartAt = globalThis.DaoWebRequest?.navStartAt(details.tabId) || 0
  setTimeout(() => {
    const payload = globalThis.DaoWebRequest?.buildReport(
      details.tabId,
      details.url,
      details.error || '',
      true,
      expectedNavStartAt,
    )
    if (payload) {
      reportedTabs.set(details.tabId, Date.now())
      forwardReport(payload)
    }
  }, 500)
})

// 成功提交任意顶层导航后清除失败记录；失败页本身不会触发 onCommitted
chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return
  errorStore.remove(`failed:${details.tabId}`)
})

// content script 未上报（被 CSP/权限阻止、极慢页面）时，用 webRequest 的聚合补一份最小报告
chrome.webNavigation.onCompleted.addListener((details) => {
  if (details.frameId !== 0) return
  const tabId = details.tabId
  const expectedNavStartAt = globalThis.DaoWebRequest?.navStartAt(tabId) || 0
  const previous = fallbackTimers.get(tabId)
  if (previous) clearTimeout(previous)
  const timer = setTimeout(() => {
    fallbackTimers.delete(tabId)
    if (reportedTabs.has(tabId)) return
    const payload = globalThis.DaoWebRequest?.buildReport(
      tabId,
      details.url,
      '',
      false,
      expectedNavStartAt,
    )
    if (payload) forwardReport(payload)
  }, 4000)
  fallbackTimers.set(tabId, timer)
})