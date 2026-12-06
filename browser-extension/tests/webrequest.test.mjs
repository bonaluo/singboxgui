import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..')

const createEvent = () => {
  const listeners = []
  return {
    listeners,
    addListener(fn) {
      listeners.push(fn)
    },
  }
}

const createChrome = () => {
  const localData = {}
  const sessionData = {}
  const events = {
    onBeforeRequest: createEvent(),
    onBeforeRedirect: createEvent(),
    onResponseStarted: createEvent(),
    onCompleted: createEvent(),
    onErrorOccurred: createEvent(),
    onBeforeNavigate: createEvent(),
    onRemoved: createEvent(),
    onSuspend: createEvent(),
    onChanged: createEvent(),
  }
  const storageArea = (data) => ({
    get(key, callback) {
      if (typeof key === 'string') callback({ [key]: data[key] })
      else callback({ ...data })
    },
    set(value, callback) {
      Object.assign(data, value)
      if (callback) callback()
    },
  })
  return {
    events,
    data: { local: localData, session: sessionData },
    chrome: {
      storage: {
        local: storageArea(localData),
        session: storageArea(sessionData),
        onChanged: events.onChanged,
      },
      webRequest: {
        onBeforeRequest: events.onBeforeRequest,
        onBeforeRedirect: events.onBeforeRedirect,
        onResponseStarted: events.onResponseStarted,
        onCompleted: events.onCompleted,
        onErrorOccurred: events.onErrorOccurred,
      },
      webNavigation: {
        onBeforeNavigate: events.onBeforeNavigate,
        onErrorOccurred: { addListener() {} },
        onCommitted: { addListener() {} },
        onCompleted: { addListener() {} },
      },
      tabs: { onRemoved: events.onRemoved },
      runtime: { onSuspend: events.onSuspend },
    },
  }
}

const load = () => {
  const { chrome, events } = createChrome()
  const context = vm.createContext({
    URL,
    Date,
    Math,
    Object,
    Array,
    Map,
    Set,
    JSON,
    String,
    Number,
    String,
    console,
    setTimeout: () => 0,
    clearTimeout: () => {},
    chrome,
  })
  for (const file of ['shared.js', 'webrequest.js']) {
    const code = fs.readFileSync(path.join(ROOT, file), 'utf8')
    vm.runInContext(code, context, { filename: file })
  }
  return { context, events, chrome }
}

const fire = (events, name, ...args) => {
  for (const fn of events[name].listeners) fn(...args)
}

const image = (id, time, overrides = {}) => ({
  requestId: id,
  tabId: 1,
  frameId: 0,
  type: 'image',
  method: 'GET',
  url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
  timeStamp: time,
  ...overrides,
})

test('webRequest 聚合：状态码、TTFB、真实资源 sampleUrl', () => {
  const { context, events } = load()
  const api = context.DaoWebRequest
  fire(events, 'onBeforeRequest', {
    requestId: 'main',
    tabId: 1,
    frameId: 0,
    type: 'main_frame',
    method: 'GET',
    url: 'https://www.youtube.com/watch?v=1',
    timeStamp: 1000,
  })
  fire(events, 'onResponseStarted', {
    requestId: 'main',
    tabId: 1,
    frameId: 0,
    type: 'main_frame',
    statusCode: 200,
    timeStamp: 1050,
    fromCache: false,
  })
  fire(events, 'onCompleted', {
    requestId: 'main',
    tabId: 1,
    frameId: 0,
    type: 'main_frame',
    statusCode: 200,
    timeStamp: 1200,
    fromCache: false,
  })
  fire(events, 'onBeforeRequest', image('img1', 1300))
  fire(events, 'onResponseStarted', {
    ...image('img1', 1350),
    statusCode: 206,
    fromCache: false,
  })
  fire(events, 'onCompleted', {
    ...image('img1', 1500),
    statusCode: 206,
    fromCache: false,
  })
  const payload = api.collect(1, { nav: { startAt: 1000 }, resources: { hosts: [] } })
  assert.equal(payload.schema, 2)
  assert.equal(payload.net.mainFrame.status, 200)
  assert.equal(payload.net.mainFrame.ttfbMs, 50)
  const host = payload.net.hosts.find((item) => item.host === 'i.ytimg.com')
  assert.ok(host)
  assert.equal(host.statuses['206'], 1)
  assert.equal(host.ttfbP50Ms, 50)
  assert.equal(host.sampleUrl, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg')
  api.reset(1)
})

test('webRequest 聚合：XMLHttpRequest（视频 m3u8）也采集', () => {
  const { context, events } = load()
  const api = context.DaoWebRequest
  const main = {
    requestId: 'main',
    tabId: 3,
    frameId: 0,
    type: 'main_frame',
    method: 'GET',
    url: 'https://cn.pornhub.com/view_video.php?viewkey=test',
  }
  fire(events, 'onBeforeRequest', { ...main, timeStamp: 1000 })
  fire(events, 'onResponseStarted', { ...main, statusCode: 200, fromCache: false, timeStamp: 1050 })
  fire(events, 'onCompleted', { ...main, statusCode: 200, fromCache: false, timeStamp: 1200 })
  const xhr = {
    requestId: 'xhr1',
    tabId: 3,
    frameId: 0,
    type: 'xmlhttprequest',
    method: 'GET',
    url: 'https://hv-h.phncdn.com/hls/abc/master.m3u8?token=secret',
  }
  fire(events, 'onBeforeRequest', { ...xhr, timeStamp: 1300 })
  fire(events, 'onResponseStarted', { ...xhr, statusCode: 200, fromCache: false, timeStamp: 1350 })
  fire(events, 'onCompleted', { ...xhr, statusCode: 200, fromCache: false, timeStamp: 1500 })
  const payload = api.collect(3, { nav: { startAt: 1000 }, resources: { hosts: [] } })
  const host = payload.net.hosts.find((item) => item.host === 'hv-h.phncdn.com')
  assert.ok(host, 'XMLHttpRequest 的 host 应被采集')
  assert.equal(host.statuses['200'], 1)
  assert.equal(host.ttfbP50Ms, 50)
  assert.equal(host.sampleUrl, 'https://hv-h.phncdn.com/hls/abc/master.m3u8')
  api.reset(3)
})

test('webRequest 聚合：缓存命中不写状态/TTFB，ABORTED 忽略，网络错误计数', () => {
  const { context, events } = load()
  const api = context.DaoWebRequest
  fire(events, 'onBeforeRequest', image('cached', 100))
  fire(events, 'onCompleted', {
    ...image('cached', 120),
    statusCode: 200,
    fromCache: true,
  })
  fire(events, 'onBeforeRequest', image('cached2', 200))
  fire(events, 'onCompleted', {
    ...image('cached2', 220),
    statusCode: 200,
    fromCache: true,
  })
  fire(events, 'onBeforeRequest', image('aborted', 300))
  fire(events, 'onErrorOccurred', {
    ...image('aborted', 320),
    error: 'net::ERR_ABORTED',
  })
  fire(events, 'onBeforeRequest', image('reset', 400))
  fire(events, 'onErrorOccurred', {
    ...image('reset', 450),
    error: 'net::ERR_CONNECTION_RESET',
  })
  const payload = api.collect(1, { nav: { startAt: 100 }, resources: { hosts: [] } })
  const host = payload.net.hosts.find((item) => item.host === 'i.ytimg.com')
  assert.equal(host.requests, 3)
  assert.equal(host.cached, 2)
  assert.equal(host.statuses['200'], undefined)
  assert.equal(host.failedNetwork, 1)
  assert.equal(host.ttfbP50Ms, null)
  api.reset(1)
})

test('webRequest 设置：关闭后不再采集', () => {
  const { context, events } = load()
  const api = context.DaoWebRequest
  fire(
    events,
    'onChanged',
    { experienceSettings: { newValue: { webRequestEnabled: false, includeSubframes: false } } },
    'local',
  )
  fire(events, 'onBeforeRequest', image('disabled', 100))
  fire(events, 'onCompleted', { ...image('disabled', 120), statusCode: 200, fromCache: false })
  const payload = api.collect(1, { nav: { startAt: 100 }, resources: { hosts: [] } })
  assert.equal(payload.net, undefined)
  api.reset(1)
})

test('buildReport：错误页生成失败报告', () => {
  const { context, events } = load()
  const api = context.DaoWebRequest
  fire(events, 'onBeforeRequest', {
    requestId: 'main',
    tabId: 2,
    frameId: 0,
    type: 'main_frame',
    method: 'GET',
    url: 'https://broken.example.com/path',
    timeStamp: 1000,
  })
  fire(events, 'onErrorOccurred', {
    requestId: 'main',
    tabId: 2,
    frameId: 0,
    type: 'main_frame',
    method: 'GET',
    url: 'https://broken.example.com/path',
    error: 'net::ERR_CONNECTION_RESET',
    timeStamp: 1200,
  })
  const payload = api.buildReport(2, 'https://broken.example.com/path', 'net::ERR_CONNECTION_RESET', true)
  assert.equal(payload.domain, 'broken.example.com')
  assert.equal(payload.nav.failed, true)
  assert.equal(payload.nav.error, 'net::ERR_CONNECTION_RESET')
  assert.equal(payload.net.mainFrame.failed, true)
  api.reset(2)
})

test('reportId：content 报告与最小/失败报告使用同一个导航开始时间', () => {
  const { context, events } = load()
  const api = context.DaoWebRequest
  fire(events, 'onBeforeRequest', {
    requestId: 'main',
    tabId: 3,
    frameId: 0,
    type: 'main_frame',
    method: 'GET',
    url: 'https://example.com/page',
    timeStamp: 1000,
  })
  fire(events, 'onCompleted', {
    requestId: 'main',
    tabId: 3,
    frameId: 0,
    type: 'main_frame',
    statusCode: 200,
    timeStamp: 1200,
    fromCache: false,
  })
  const content = api.collect(3, { nav: { startAt: 123456 }, resources: { hosts: [] } })
  const minimal = api.buildReport(3, 'https://example.com/page', '', false)
  assert.equal(content.reportId, '3:1000')
  assert.equal(minimal.reportId, content.reportId)
  api.reset(3)
})

test('buildReport：导航已切换或同域不同页时拒绝旧报告', () => {
  const { context, events } = load()
  const api = context.DaoWebRequest
  fire(events, 'onBeforeRequest', {
    requestId: 'main',
    tabId: 4,
    frameId: 0,
    type: 'main_frame',
    method: 'GET',
    url: 'https://example.com/b',
    timeStamp: 2000,
  })
  fire(events, 'onCompleted', {
    requestId: 'main',
    tabId: 4,
    frameId: 0,
    type: 'main_frame',
    statusCode: 200,
    timeStamp: 2200,
    fromCache: false,
  })
  assert.equal(api.buildReport(4, 'https://example.com/b', '', false, 1999), null)
  assert.equal(api.buildReport(4, 'https://example.com/a', '', false), null)
  assert.ok(api.buildReport(4, 'https://example.com/b', '', false, 2000))
  api.reset(4)
})

test('shared：百分号编码的 auth/token 路径不能绕过', () => {
  const { context } = load()
  assert.equal(
    context.DaoShared.sanitizeResourceUrl(
      'https://cdn.example.com/%74oken/app.js',
      'script',
      200,
      'cdn.example.com',
    ),
    '',
  )
})

test('webRequest：ORB/CSP 浏览器拦截不计入节点网络失败', () => {
  const { context, events } = load()
  const api = context.DaoWebRequest
  for (const [index, error] of ['net::ERR_BLOCKED_BY_ORB', 'net::ERR_BLOCKED_BY_CSP'].entries()) {
    fire(events, 'onBeforeRequest', image(`blocked-${index}`, 100 + index * 100))
    fire(events, 'onErrorOccurred', {
      ...image(`blocked-${index}`, 120 + index * 100),
      error,
    })
  }
  const payload = api.collect(1, { nav: { startAt: 100 }, resources: { hosts: [] } })
  assert.equal(payload.net.hosts.length, 0, '浏览器拦截不应生成 host 失败统计')
  api.reset(1)
})

test('shared：连通性探针 generate_204 不作为真实资源样本', () => {
  const { context } = load()
  assert.equal(
    context.DaoShared.sanitizeResourceUrl(
      'https://i.ytimg.com/generate_204',
      'link',
      200,
      'i.ytimg.com',
    ),
    '',
  )
  assert.equal(
    context.DaoShared.sanitizeResourceUrl(
      'https://cdn.example.com/favicon.ico',
      'img',
      200,
      'cdn.example.com',
    ),
    '',
  )
})
