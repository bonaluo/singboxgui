'use strict';

const errorStore = chrome.storage.session || chrome.storage.local
const domainInput = document.getElementById('domain')
const stateBox = document.getElementById('stateBox')
const targetStatus = document.getElementById('targetStatus')
const failedHint = document.getElementById('failedHint')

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

const normalizeDomain = (value) => {
  let v = String(value || '').trim().toLowerCase()
  if (!v) return ''
  try {
    if (v.includes('://')) v = new URL(v).hostname
  } catch {}
  return v.replace(/^\.+|\.+$/g, '')
}

const modeText = (mode) => (mode === 'direct' ? '直连' : mode === 'proxy' ? '代理' : '自动')

const renderState = (response) => {
  if (!response || !response.ok) {
    stateBox.textContent = `查询失败：${response?.error || '未找到插件体验服务'}`
    return
  }
  const item = (response.results || []).find((entry) => entry.ok && entry.result)?.result
  if (!item) {
    stateBox.textContent = '未找到插件体验服务'
    return
  }
  const exp = item.experience || null
  const lines = [
    `插件：${item.plugin || '-'} ${item.version || ''}`,
    `域名：${item.domain || '-'}`,
    `映射：${modeText(item.mode)}${item.chosen ? `（${item.chosen}）` : ''} · 覆盖：${item.override || 'auto'}`,
    `实际连接：${item.actualRoute === 'direct' ? '直连' : item.actualRoute === 'proxy' ? '代理' : '-'}${
      exp?.actualChain ? `（${exp.actualChain}）` : ''
    }`,
  ]
  if (exp) {
    lines.push(
      `实际体验：TTFB ${exp.ttfbMs ?? '-'}ms · 加载 ${exp.loadMs ?? '-'}ms · 路由 ${exp.route || '-'}`,
    )
  }
  if (item.blockDirectUntil) {
    lines.push(`直连暂停至：${new Date(item.blockDirectUntil).toLocaleString()}`)
  }
  if (item.warning) lines.push(`警告：${item.warning}`)
  if (exp?.actualRoute && exp.actualRoute !== item.mode) {
    lines.push('提示：实际连接与映射不一致，通常是旧连接尚未关闭。')
  }
  stateBox.textContent = lines.join('\n')
}

const refreshState = async () => {
  const domain = normalizeDomain(domainInput.value)
  if (!domain) {
    stateBox.textContent = '请输入域名'
    return
  }
  domainInput.value = domain
  stateBox.textContent = '查询中…'
  try {
    const response = await send({ type: 'state', domain })
    renderState(response)
  } catch (error) {
    stateBox.textContent = `查询失败：${error?.message || error}`
  }
}

const override = async (mode) => {
  const domain = normalizeDomain(domainInput.value)
  if (!domain) {
    stateBox.textContent = '请输入域名'
    return
  }
  domainInput.value = domain
  stateBox.textContent = `正在设置 ${domain} → ${modeText(mode)}…`
  try {
    const response = await send({ type: 'override', domain, mode })
    if (!response?.ok) {
      const detail = (response?.results || [])
        .map((item) => `${item.target}: ${item.error || item.status || '失败'}`)
        .join('；')
      stateBox.textContent = `设置失败：${response?.error || detail || '未知错误'}`
      return
    }
    const warnings = (response.results || [])
      .filter((item) => item.ok && item.result?.warning)
      .map((item) => item.result.warning)
    await refreshState()
    if (warnings.length) {
      stateBox.textContent += `\n\n警告：${warnings.join('；')}`
    }
  } catch (error) {
    stateBox.textContent = `设置失败：${error?.message || error}`
  }
}

const loadTargets = async () => {
  try {
    const response = await send({ type: 'targets' })
    const list = response?.results || []
    const connected = list.filter((item) => item.port)
    targetStatus.textContent = connected.length
      ? connected.map((item) => `${item.name}:${item.port}`).join(' · ')
      : '未找到插件服务'
  } catch {
    targetStatus.textContent = '未找到插件服务'
  }
}

document.getElementById('refreshState').addEventListener('click', refreshState)
domainInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') refreshState()
})
document.querySelectorAll('[data-mode]').forEach((button) => {
  button.addEventListener('click', () => override(button.dataset.mode))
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
        failedHint.hidden = false
        failedHint.textContent = `本标签页上次加载失败：${failed.host}${
          failed.error ? `（${failed.error}）` : ''
        }，可直接改为代理或恢复自动。`
      }
    } catch {}
  }
  if (!domainInput.value && host) domainInput.value = host
  await loadTargets()
  if (domainInput.value) await refreshState()
}

init()