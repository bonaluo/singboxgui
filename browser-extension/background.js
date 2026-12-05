'use strict';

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

async function request(target, method, url, data) {
  const headers = {
    'Content-Type': 'application/json',
    'x-dao-token': target.token,
  }
  const res = await fetch(url, {
    method,
    headers,
    body: data ? JSON.stringify(data) : undefined,
  })
  const text = await res.text().catch(() => '')
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, ok: res.ok, json, text }
}

async function findPort(target, domain) {
  const cached = portCache.get(target.name)
  if (cached) return cached
  for (const port of target.ports) {
    try {
      const res = await request(
        target,
        'GET',
        `http://127.0.0.1:${port}/state?domain=${encodeURIComponent(domain || 'example.com')}`,
      )
      if (res.status === 200 && res.json?.plugin === target.name) {
        portCache.set(target.name, port)
        return port
      }
    } catch {}
  }
  return 0
}

async function activeTargets(domain) {
  const active = []
  for (const target of TARGETS) {
    if (await findPort(target, domain)) active.push(target)
  }
  return active
}

async function forwardReport(payload) {
  const domain = String(payload?.domain || '')
  const targets = await activeTargets(domain)
  const results = []
  for (const target of targets) {
    const port = await findPort(target, domain)
    if (!port) continue
    try {
      const res = await request(target, 'POST', `http://127.0.0.1:${port}/report`, payload)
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
  for (const target of targets) {
    const port = await findPort(target, domain)
    if (!port) continue
    try {
      const res = await request(target, 'POST', `http://127.0.0.1:${port}/override`, { domain, mode })
      results.push({
        target: target.name,
        ok: res.ok && res.json?.ok !== false,
        status: res.status,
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
  for (const target of targets) {
    const port = await findPort(target, domain)
    if (!port) continue
    try {
      const res = await request(
        target,
        'GET',
        `http://127.0.0.1:${port}/state?domain=${encodeURIComponent(domain)}`,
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

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handle = async () => {
    switch (message?.type) {
      case 'report':
        return forwardReport(message.payload)
      case 'override':
        return forwardOverride(String(message.domain || ''), String(message.mode || ''))
      case 'state':
        return forwardState(String(message.domain || ''))
      case 'targets':
        return forwardTargets()
      default:
        return { ok: false, error: 'unknown-message' }
    }
  }
  handle()
    .then(sendResponse)
    .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }))
  return true
})

// 记录主文档加载失败的域名：即使页面停在错误页，popup 仍可用它切换代理
chrome.webNavigation.onErrorOccurred.addListener((details) => {
  if (details.frameId !== 0) return
  try {
    const url = new URL(details.url)
    if (!/^https?:$/.test(url.protocol)) return
    errorStore.set({
      [`failed:${details.tabId}`]: {
        host: url.hostname,
        url: details.url,
        error: details.error || '',
        at: Date.now(),
      },
    })
  } catch {}
})

// 成功加载真实页面后清除失败记录；错误页本身的 onCommitted 不清除
chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0) return
  if (!/^https?:/i.test(details.url || '')) return
  errorStore.remove(`failed:${details.tabId}`)
})