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

/** 记录 setTimeout/clearTimeout 的假定时器；测试里手动触发，验证清理窗口与轮询 */
const createFakeTimers = () => {
  const timers = []
  return {
    timers,
    setTimeout(fn, delay) {
      timers.push({ fn, delay, cleared: false })
      return timers.length
    },
    clearTimeout(id) {
      const timer = timers[id - 1]
      if (timer) timer.cleared = true
    },
    active() {
      return timers.filter((timer) => !timer.cleared)
    },
    run(timer) {
      if (timer && !timer.cleared) timer.fn()
    },
  }
}

const load = (timers = null) => {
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
    setTimeout: timers ? timers.setTimeout : () => 0,
    clearTimeout: timers ? timers.clearTimeout : () => {},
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
  // 同一导航的 content 与 webRequest 时间戳允许几秒误差（时钟来源不同）
  const content = api.collect(3, { nav: { startAt: 1300 }, resources: { hosts: [] } })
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

test('webRequest 聚合：清理窗口 10 分钟并按次续期，新导航取消旧定时器', () => {
  const timers = createFakeTimers()
  const { context, events } = load(timers)
  const api = context.DaoWebRequest
  const tabId = 6
  const main = (id, at) => ({
    requestId: id,
    tabId,
    frameId: 0,
    type: 'main_frame',
    method: 'GET',
    url: 'https://cn.pornhub.com/view_video.php',
    timeStamp: at,
  })
  const xhr = (id, at, host = 'ev-h.phncdn.com') => ({
    requestId: id,
    tabId,
    frameId: 0,
    type: 'xmlhttprequest',
    method: 'GET',
    url: `https://${host}/hls/abc/master.m3u8`,
    timeStamp: at,
  })
  fire(events, 'onBeforeRequest', main('main', 1000))
  fire(events, 'onCompleted', { ...main('main', 1000), statusCode: 200, fromCache: false, timeStamp: 1200 })
  fire(events, 'onBeforeRequest', xhr('x1', 1300))
  fire(events, 'onCompleted', { ...xhr('x1', 1300), statusCode: 200, fromCache: false, timeStamp: 1400 })
  api.collect(tabId, { nav: { startAt: 1000 }, resources: { hosts: [] } })
  const clearTimersOf = () => timers.active().filter((timer) => timer.delay === 10 * 60 * 1000)
  const first = clearTimersOf()
  assert.equal(first.length, 1, 'collect 后应安排 10 分钟清理定时器')
  assert.equal(first[0].delay, 600000)

  // 再次 collect：旧定时器取消，新定时器仍然保留 10 分钟
  api.collect(tabId, { nav: { startAt: 1000 }, resources: { hosts: [] } })
  assert.equal(first[0].cleared, true)
  const second = clearTimersOf()
  assert.equal(second.length, 1)
  assert.equal(second[0].delay, 600000)

  // 新主文档导航：取消上一页遗留的清理定时器，并重置聚合
  fire(events, 'onBeforeRequest', main('main-2', 2000))
  assert.equal(clearTimersOf().length, 0, '新导航应取消旧清理定时器')
  fire(events, 'onBeforeRequest', xhr('x2', 2100, 'pix-cdn77.phncdn.com'))
  fire(events, 'onCompleted', { ...xhr('x2', 2100, 'pix-cdn77.phncdn.com'), statusCode: 200, fromCache: false, timeStamp: 2200 })
  const reset = api.collect(tabId, { nav: { startAt: 2000 }, resources: { hosts: [] } })
  assert.equal(
    reset.net.hosts.map((item) => item.host).join(','),
    'pix-cdn77.phncdn.com',
    '导航后不能残留上一页的 host',
  )

  // 清理定时器触发后聚合被删除，再 collect 不再带 net
  const armed = clearTimersOf()[0]
  timers.run(armed)
  const after = api.collect(tabId, { nav: { startAt: 2000 }, resources: { hosts: [] } })
  assert.equal(after.net, undefined)
  api.reset(tabId)
})

test('content：load 后首报，后续有新资源才补报，隐藏/卸载补报', () => {
  const timers = createFakeTimers()
  const sent = []
  const docListeners = {}
  const winListeners = {}
  const resourceEntries = []
  const navEntry = {
    startTime: 20,
    responseStart: 120,
    loadEventEnd: 1020,
    domContentLoadedEventEnd: 520,
    transferSize: 1000,
    responseStatus: 200,
  }
  const win = {
    top: null,
    addEventListener(type, fn) {
      winListeners[type] = fn
    },
  }
  win.top = win
  const document = {
    readyState: 'complete',
    visibilityState: 'visible',
    addEventListener(type, fn) {
      docListeners[type] = fn
    },
  }
  const location = {
    protocol: 'https:',
    hostname: 'cn.pornhub.com',
    origin: 'https://cn.pornhub.com',
    pathname: '/view_video.php',
    href: 'https://cn.pornhub.com/view_video.php',
  }
  const performance = {
    timeOrigin: 1000,
    setResourceTimingBufferSize() {},
    clearResourceTimings() {
      resourceEntries.length = 0
    },
    getEntriesByType(type) {
      return type === 'navigation' ? [navEntry] : resourceEntries.slice()
    },
  }
  const chrome = {
    runtime: {
      onMessage: { addListener() {} },
      sendMessage(message) {
        sent.push(message)
        return Promise.resolve()
      },
    },
  }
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
    console,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    performance,
    document,
    location,
    chrome,
  })
  context.window = win
  for (const file of ['shared.js', 'content.js']) {
    const code = fs.readFileSync(path.join(ROOT, file), 'utf8')
    vm.runInContext(code, context, { filename: file })
  }
  const timersOf = (delay) => timers.active().filter((timer) => timer.delay === delay)

  const firstTimer = timersOf(2500)[0]
  assert.ok(firstTimer, 'load 后应安排首次上报')
  timers.run(firstTimer)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].payload.reportKind, 'content')
  assert.equal(sent[0].payload.seq, 1)
  assert.equal(sent[0].payload.domain, 'cn.pornhub.com')

  // 点播放后新出现的视频分片：下一次 20 秒轮询应补报
  resourceEntries.push({
    name: 'https://ev-h.phncdn.com/hls/abc/master.m3u8?token=secret',
    initiatorType: 'xmlhttprequest',
    transferSize: 0,
    responseStart: 0,
    startTime: 0,
    duration: 500,
    responseStatus: 200,
    deliveryType: 'network',
  })
  const poll = timersOf(20000)[0]
  assert.ok(poll, '首报后应安排 20 秒轮询')
  timers.run(poll)
  assert.equal(sent.length, 2)
  assert.equal(sent[1].payload.seq, 2)
  const host = sent[1].payload.resources.hosts.find((item) => item.host === 'ev-h.phncdn.com')
  assert.ok(host)
  assert.equal(host.sampleUrl, 'https://ev-h.phncdn.com/hls/abc/master.m3u8')
  assert.equal(host.sampleStatus, 200)
  assert.equal(host.sampleDeliveryType, 'network')

  // 没有新资源时不重复上报
  const quietPoll = timersOf(20000).at(-1)
  timers.run(quietPoll)
  assert.equal(sent.length, 2)

  // 页面隐藏时补报新资源
  resourceEntries.push({
    name: 'https://pix-cdn77.phncdn.com/c6251/videos/202511/13/29599735/original/test.png/plain',
    initiatorType: 'img',
    transferSize: 0,
    responseStart: 0,
    startTime: 0,
    duration: 80,
    responseStatus: 200,
    deliveryType: 'network',
  })
  document.visibilityState = 'hidden'
  docListeners.visibilitychange()
  assert.equal(sent.length, 3)
  assert.ok(
    sent[2].payload.resources.hosts.some((item) => item.host === 'pix-cdn77.phncdn.com'),
  )

  // Resource Timing 缓冲满：先补报再清空，否则条目数停在上限后永远不再补报
  resourceEntries.push({
    name: 'https://ev-h.phncdn.com/hls/def/segment.ts',
    initiatorType: 'xmlhttprequest',
    transferSize: 0,
    responseStart: 0,
    startTime: 0,
    duration: 60,
    responseStatus: 200,
    deliveryType: 'network',
  })
  performance.onresourcetimingbufferfull()
  assert.equal(sent.length, 4)
  assert.equal(resourceEntries.length, 0, '补报后应清空缓冲，让后续分片继续触发')
})

test('collect：旧页面的晚到补报不能套用新页面的 webRequest 聚合', () => {
  const { context, events } = load()
  const api = context.DaoWebRequest
  const tabId = 7
  const base = 1_700_000_000_000
  fire(events, 'onBeforeRequest', {
    requestId: 'main',
    tabId,
    frameId: 0,
    type: 'main_frame',
    method: 'GET',
    url: 'https://example.com/next',
    timeStamp: base,
  })
  fire(events, 'onCompleted', {
    requestId: 'main',
    tabId,
    frameId: 0,
    type: 'main_frame',
    method: 'GET',
    url: 'https://example.com/next',
    statusCode: 500,
    fromCache: false,
    timeStamp: base + 200,
  })
  fire(events, 'onBeforeRequest', { ...image('new-img', base + 300), tabId })
  fire(events, 'onCompleted', {
    ...image('new-img', base + 300),
    tabId,
    statusCode: 500,
    fromCache: false,
    timeStamp: base + 400,
  })

  // A 页（nav.startAt 与当前 tab 相差 10 秒）在导航后发来的 pagehide 补报
  const stale = api.collect(tabId, {
    nav: { startAt: base - 10000, status: 200 },
    resources: { hosts: [] },
  })
  assert.equal(stale.net, undefined, '旧页面补报不能带上新页面的 net 聚合')
  assert.equal(stale.nav.status, 200, '也不能用新页面主文档状态覆盖旧页面 nav')

  // 当前导航的 content 报告仍然可以带上 net
  const current = api.collect(tabId, {
    nav: { startAt: base, status: 200 },
    resources: { hosts: [] },
  })
  assert.ok(current.net)
  assert.equal(current.net.mainFrame.status, 500)
  api.reset(tabId)
})

test('webRequest 聚合：首次 collect 之后晚到的视频分片仍进入下一次报告', () => {
  const { context, events } = load()
  const api = context.DaoWebRequest
  const tabId = 5
  fire(events, 'onBeforeRequest', {
    requestId: 'main',
    tabId,
    frameId: 0,
    type: 'main_frame',
    method: 'GET',
    url: 'https://cn.pornhub.com/view_video.php',
    timeStamp: 1000,
  })
  fire(events, 'onCompleted', {
    requestId: 'main',
    tabId,
    frameId: 0,
    type: 'main_frame',
    method: 'GET',
    url: 'https://cn.pornhub.com/view_video.php',
    statusCode: 200,
    fromCache: false,
    timeStamp: 1200,
  })
  const xhr = (id, at) => ({
    requestId: id,
    tabId,
    frameId: 0,
    type: 'xmlhttprequest',
    method: 'GET',
    url: 'https://ev-h.phncdn.com/hls/abc/master.m3u8',
    timeStamp: at,
  })
  fire(events, 'onBeforeRequest', xhr('x1', 1300))
  fire(events, 'onCompleted', { ...xhr('x1', 1300), statusCode: 200, fromCache: false, timeStamp: 1400 })
  const first = api.collect(tabId, { nav: { startAt: 1000 }, resources: { hosts: [] } })
  assert.equal(first.net.hosts.find((item) => item.host === 'ev-h.phncdn.com').requests, 1)

  // 播放开始后才发出的分片请求：不能因为已经 collect 过一次就被丢弃
  fire(events, 'onBeforeRequest', xhr('x2', 130000))
  fire(events, 'onCompleted', { ...xhr('x2', 130000), statusCode: 206, fromCache: false, timeStamp: 130200 })
  const second = api.collect(tabId, { nav: { startAt: 1000 }, resources: { hosts: [] } })
  const host = second.net.hosts.find((item) => item.host === 'ev-h.phncdn.com')
  assert.equal(host.requests, 2)
  assert.equal(host.statuses['200'], 1)
  assert.equal(host.statuses['206'], 1)
  assert.equal(host.durationP50Ms, 100)
  api.reset(tabId)
})
