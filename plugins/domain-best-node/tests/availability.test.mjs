import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SOURCE_PATH = path.join(__dirname, '..', 'plugin-domain-best-node.js')

const EXPORTED = [
  'state',
  'runtime',
  'classifyResult',
  'classifyDelayError',
  'makeEvidence',
  'legacyEvidenceFromRow',
  'migrateEntryAvailability',
  'mergeEvidence',
  'upgradeControlledBlock',
  'recordHostEvidence',
  'pruneEvidence',
  'countEvidence',
  'evidenceFresh',
  'downloadOnce',
  'headStatusOnce',
  'scoreOf',
  'computeFeasible',
  'runQualityTests',
  'latencyRowsFromProbe',
  'retryDelayFor',
  'bestFromCachedResults',
  'entryStillValid',
  'invalidateEntry',
  'recordTransportResult',
  'computeJob',
  'readConfig',
]

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const makeAsyncPool = () => async (limit, items, worker) => {
  const results = new Array(items.length)
  let cursor = 0
  const run = async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await worker(items[index], index)
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, run)
  await Promise.all(workers)
  return results
}

const createVue = () => ({
  reactive: (value) => value,
  ref: (value) => ({ value }),
  computed: (fn) => ({
    get value() {
      return fn()
    },
  }),
  h: () => null,
  resolveComponent: () => ({}),
  onMounted: () => {},
  onUnmounted: () => {},
})

function createHarness({ proxies = {}, download } = {}) {
  const files = new Map()
  const sizes = new Map()
  let kernel = {
    running: true,
    proxies,
    onConnections: () => () => {},
  }
  const message = {
    info: () => {},
    success: () => {},
    warn: () => {},
    error: () => {},
  }
  let sampleSeq = 0
  const Plugins = {
    APP_TITLE: 'GUI.for.SingBox',
    sampleID: () => `test-${++sampleSeq}`,
    deepClone: (value) => structuredClone(value),
    AbsolutePath: (value) => value,
    sleep,
    asyncPool: makeAsyncPool(),
    async Download(url, target, headers, onProgress) {
      const proxy = String(arguments[4]?.Proxy || '')
      const match = proxy.match(/daou(\d+)/)
      const slot = match ? Number(match[1]) : -1
      const node = Object.keys(kernel.proxies).find((key) => kernel.proxies[key]?.__slot === slot)
      const result = await download({ url, node, slot, headers, target, options: arguments[4] })
      const bytes = Number(result?.bytes) || 0
      if (bytes > 0) {
        sizes.set(target, bytes)
        onProgress?.(bytes)
      }
      return { status: Number(result?.status) || 0 }
    },
    HttpCancel: () => {},
    FileExists: async (file) => files.has(file),
    ReadFile: async (file) => files.get(file) || '',
    WriteFile: async (file, content) => {
      files.set(file, String(content))
    },
    MakeDir: async () => {},
    MoveFile: async (from, to) => {
      if (files.has(from)) {
        files.set(to, files.get(from))
        files.delete(from)
      }
      if (sizes.has(from)) {
        sizes.set(to, sizes.get(from))
        sizes.delete(from)
      }
    },
    RemoveFile: async (file) => {
      files.delete(file)
      sizes.delete(file)
    },
    ReadDir: async (dir) => {
      const prefix = dir.endsWith('/') ? dir : dir + '/'
      return [...sizes.entries()]
        .filter(([file]) => file.startsWith(prefix) && !file.slice(prefix.length).includes('/'))
        .map(([file, size]) => ({
          name: file.slice(prefix.length),
          isDir: false,
          size,
        }))
    },
    message,
    alert: () => {},
    confirm: async () => true,
    modal: () => {},
    formatRelativeTime: () => '',
    useKernelApiStore: () => kernel,
    useProfilesStore: () => ({
      currentProfile: {
        experimental: { clash_api: { external_controller: '127.0.0.1:20123', secret: '' } },
      },
    }),
    useAppSettingsStore: () => ({}),
    usePluginsStore: () => null,
  }
  const Plugin = {
    id: 'domain-best-node',
    name: '域名最优节点',
    status: 0,
    MetricType: 'Quality',
  }

  const source = fs
    .readFileSync(SOURCE_PATH, 'utf8')
    .replace('export default', 'return')
    .replace(
      '  return {\n    onRun,',
      `  globalThis.__daoInternals = { ${EXPORTED.join(', ')} }\n\n  return {\n    onRun,`,
    )
  const factory = new Function('Vue', 'Plugins', source)
  const hooks = factory(createVue(), Plugins)(Plugin)
  const internals = globalThis.__daoInternals

  const setProxies = (value) => {
    kernel.proxies = value
  }
  const closeTimers = () => {
    if (internals.runtime.saveTimer) clearTimeout(internals.runtime.saveTimer)
    if (internals.runtime.writeTimer) clearTimeout(internals.runtime.writeTimer)
    internals.runtime.saveTimer = 0
    internals.runtime.writeTimer = 0
  }

  return { hooks, internals, Plugins, Plugin, files, setProxies, closeTimers }
}

const okEvidence = (status = 200, confidence = 'medium') => ({
  class: 'ok',
  confidence,
  source: 'root_probe',
  status,
  reason: 'test',
  at: Date.now(),
  expiresAt: Date.now() + 10 * 60 * 1000,
})

test('classifyResult：只有明确 2xx 才是 ok，根路径 403 是 ambiguous', () => {
  const { internals } = createHarness()
  const { classifyResult } = internals

  assert.equal(classifyResult({ status: 200, sampleOk: true }).failureClass, 'ok')
  assert.equal(classifyResult({ status: 206, sampleOk: false }).failureClass, 'ok')
  assert.equal(classifyResult({ status: 403 }).failureClass, 'ambiguous')
  assert.equal(classifyResult({ status: 403, source: 'extension_real' }).failureClass, 'blocked')
  assert.equal(classifyResult({ status: 451 }).failureClass, 'ambiguous')
  assert.equal(classifyResult({ status: 401 }).failureClass, 'auth_required')
  assert.equal(classifyResult({ status: 404 }).failureClass, 'not_found')
  assert.equal(classifyResult({ status: 410 }).failureClass, 'not_found')
  assert.equal(classifyResult({ status: 429 }).failureClass, 'server_error')
  assert.equal(classifyResult({ status: 500 }).failureClass, 'server_error')
  assert.equal(classifyResult({ status: 407 }).failureClass, 'local_error')
  assert.equal(classifyResult({ status: 0, error: 'timeout' }).failureClass, 'network_error')
  // 主动取消丢失状态码：根路径探测只能判 ambiguous，不能当作 ok
  assert.equal(classifyResult({ status: 0, cancelled: 'cap' }).failureClass, 'ambiguous')
  assert.equal(
    classifyResult({ status: 0, source: 'root_probe', cancelled: 'time', bytes: 1024 * 1024 }).failureClass,
    'ambiguous',
  )
  // 质量测速只在已 ok 节点上跑，主动取消但已有足够样本时按部分样本计速
  assert.equal(
    classifyResult({ status: 0, source: 'quality_probe', cancelled: 'time', bytes: 128 * 1024 }).failureClass,
    'ok',
  )
  assert.equal(
    classifyResult({ status: 0, source: 'quality_probe', cancelled: 'cap', bytes: 1024 }).failureClass,
    'ambiguous',
  )
  assert.equal(classifyResult({ status: 0, cancelled: 'hard-timeout' }).failureClass, 'network_error')
  assert.equal(classifyResult({ status: 204 }).failureClass, 'unknown')
  assert.equal(classifyResult({ status: 200, expect204: true }).failureClass, 'status_mismatch')
  assert.equal(classifyResult({ status: 204, expect204: true }).failureClass, 'transport_ok')
})

test('latencyRowsFromProbe 复用任意已测到的 TTFB，缺少 TTFB 的 ok 节点才补测', () => {
  const { internals } = createHarness()
  const { latencyRowsFromProbe } = internals
  const derived = latencyRowsFromProbe([
    { node: 'A', failureClass: 'ok', ttfbMs: 25.4, at: 1 },
    { node: 'B', failureClass: 'ok', ttfbMs: 0, at: 2 },
    { node: 'C', failureClass: 'ambiguous', ttfbMs: 10, at: 3 },
  ])
  assert.equal(derived.rows.length, 2)
  assert.deepEqual(derived.rows.map((r) => r.node).sort(), ['A', 'C'])
  assert.equal(derived.rows.find((r) => r.node === 'A').delay, 25)
  assert.equal(derived.rows.find((r) => r.node === 'C').delay, 10)
  assert.equal(derived.rows[0].latencyOk, true)
  assert.deepEqual(derived.missing, ['B'])
})

test('retryDelayFor 指数退避并在 60 分钟封顶', () => {
  const { internals } = createHarness()
  const { retryDelayFor } = internals
  assert.equal(retryDelayFor(0), 5 * 60 * 1000)
  assert.equal(retryDelayFor(1), 10 * 60 * 1000)
  assert.equal(retryDelayFor(2), 20 * 60 * 1000)
  assert.equal(retryDelayFor(3), 40 * 60 * 1000)
  assert.equal(retryDelayFor(4), 60 * 60 * 1000)
  assert.equal(retryDelayFor(99), 60 * 60 * 1000)
  assert.equal(retryDelayFor(-3), 5 * 60 * 1000)
})

test('downloadOnce 硬超时覆盖 sample 取消，返回 hard-timeout', async (t) => {
  const { internals } = createHarness({
    download: () => new Promise(() => {}),
  })
  internals.runtime.testPort = 20124
  internals.runtime.requireAuth = false
  internals.runtime.slots = { A: 0 }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const promise = internals.downloadOnce({
      node: 'A',
      testUrl: 'https://example.com/',
      settings: {},
      sampleMs: 50,
      maxKB: 16,
    })
    await Promise.resolve()
    t.mock.timers.tick(50)
    t.mock.timers.tick(15000)
    const result = await promise
    assert.equal(result.hardTimeout, true)
    assert.equal(result.cancelled, 'hard-timeout')
    assert.equal(result.status, 0)
  } finally {
    t.mock.timers.reset()
  }
})

test('headStatusOnce：HttpHead 缺失时返回 null，可用时返回状态码', async () => {
  const { internals, Plugins } = createHarness()
  internals.runtime.testPort = 20124
  internals.runtime.requireAuth = false
  internals.runtime.slots = { A: 0 }
  assert.equal(await internals.headStatusOnce('A', 'https://example.com/'), null)
  Plugins.HttpHead = async () => ({ status: 200, headers: {}, body: '' })
  const result = await internals.headStatusOnce('A', 'https://example.com/')
  assert.equal(result.status, 200)
})

test('downloadOnce：200+10KB 只算可达，206+64KB 才算有效样本', async () => {
  let status = 200
  let bytes = 10 * 1024
  const { internals } = createHarness({
    download: async () => ({ status, bytes }),
  })
  internals.runtime.prefix = 'dao'
  internals.runtime.requireAuth = false
  internals.runtime.testPort = 20124
  internals.runtime.slots = { A: 0 }
  const first = await internals.downloadOnce({
    node: 'A',
    testUrl: 'https://example.com/',
    settings: {},
    sampleMs: 100,
    maxKB: 16,
  })
  assert.equal(first.status, 200)
  assert.equal(first.availabilityOk, true)
  assert.equal(first.sampleOk, false)

  status = 206
  bytes = 64 * 1024
  const second = await internals.downloadOnce({
    node: 'A',
    testUrl: 'https://example.com/',
    settings: {},
    sampleMs: 100,
    maxKB: 2048,
  })
  assert.equal(second.availabilityOk, true)
  assert.equal(second.sampleOk, true)
})

test('mergeEvidence：高置信度负面优先，低置信度根路径 403 不覆盖 ok', () => {
  const { internals } = createHarness()
  const { makeEvidence, mergeEvidence, upgradeControlledBlock } = internals
  const now = Date.now()
  const oldOk = makeEvidence('ok', 'medium', 'root_probe', 200, 'ok', now - 1000)
  const rootBlocked = makeEvidence('ambiguous', 'low', 'root_probe', 403, 'root', now)
  assert.equal(mergeEvidence(oldOk, rootBlocked).class, 'ok')

  const ambiguous = makeEvidence('ambiguous', 'low', 'root_probe', 403, 'root', now)
  const realBlocked = makeEvidence('blocked', 'high', 'extension_real', 403, 'real', now + 1)
  assert.equal(mergeEvidence(ambiguous, realBlocked).class, 'blocked')

  const controlled = upgradeControlledBlock(ambiguous, true)
  assert.equal(controlled.class, 'blocked')
  assert.equal(controlled.confidence, 'medium')
  assert.equal(upgradeControlledBlock(ambiguous, false).class, 'ambiguous')
  assert.equal(upgradeControlledBlock(makeEvidence('ambiguous', 'low', 'root_probe', 401, 'x', now), true).class, 'ambiguous')

  const local = makeEvidence('local_error', 'high', 'root_probe', 407, 'clash', now)
  assert.equal(mergeEvidence(oldOk, local).class, 'ok')
})

test('legacyEvidenceFromRow 完全忽略 row.ok，只按状态码推断', () => {
  const { internals } = createHarness()
  const { legacyEvidenceFromRow } = internals
  const entry = { updatedAt: Date.now() }
  assert.equal(legacyEvidenceFromRow({ node: 'A', ok: true, status: 403 }, entry, Date.now()).class, 'ambiguous')
  assert.equal(legacyEvidenceFromRow({ node: 'A', ok: true, status: 500 }, entry, Date.now()).class, 'server_error')
  assert.equal(legacyEvidenceFromRow({ node: 'A', ok: false, status: 200 }, entry, Date.now()).class, 'ok')
  assert.equal(
    legacyEvidenceFromRow({ node: 'A', ok: true, status: 0, error: 'timeout' }, entry, Date.now()).class,
    'network_error',
  )
})

test('迁移：旧映射没有 200/206 证据时撤销，有证据时保留', () => {
  const { internals } = createHarness()
  const { migrateEntryAvailability } = internals
  const now = Date.now()
  const revokedEntry = {
    chosen: 'A',
    results: [{ node: 'A', ok: true, status: 403, delay: 30 }],
    expiresAt: now + 60_000,
  }
  const migratedRevoked = migrateEntryAvailability(revokedEntry, now)
  assert.equal(migratedRevoked.revoked, true)
  assert.equal(revokedEntry.chosen, null)
  assert.equal(revokedEntry.status, 'stale')
  assert.equal(revokedEntry.lastChosen, 'A')
  assert.equal(revokedEntry.verification, null)

  const keptEntry = {
    chosen: 'A',
    results: [{ node: 'A', ok: false, status: 200, delay: 30 }],
    expiresAt: now + 60_000,
  }
  const kept = migrateEntryAvailability(keptEntry, now)
  assert.equal(kept.kept, true)
  assert.equal(keptEntry.chosen, 'A')
  assert.equal(keptEntry.verification.class, 'ok')
  assert.equal(keptEntry.status, 'active')
})

test('可行集：所有 403 不算可用；全部 200 的第 7 个节点也能入选', () => {
  const { internals } = createHarness()
  const { makeEvidence, computeFeasible } = internals
  const now = Date.now()

  const ambiguous = {}
  for (const node of ['A', 'B', 'C']) {
    ambiguous[node] = makeEvidence('ambiguous', 'low', 'root_probe', 403, 'root', now)
  }
  const empty = computeFeasible({
    rows: [],
    evidence: ambiguous,
    candidates: ['A', 'B', 'C'],
    metric: 'Quality',
    incumbent: null,
    previous: null,
  })
  assert.equal(empty.best, null)
  assert.equal(empty.emptyReason, 'root-probe-ambiguous')
  assert.equal(empty.counts.ok, 0)

  const candidates = ['N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'BLOCKED']
  const evidence = {}
  const rows = []
  for (let i = 1; i <= 7; i++) {
    const node = `N${i}`
    evidence[node] = makeEvidence('ok', 'medium', 'root_probe', 200, 'ok', now)
    rows.push({
      node,
      availabilityOk: true,
      sampleOk: true,
      latencyOk: true,
      delay: 10 * i,
      speedKbps: 1000 + i,
      failureClass: 'ok',
      confidence: 'medium',
      source: 'quality_probe',
    })
  }
  evidence.BLOCKED = makeEvidence('blocked', 'medium', 'extension_real', 403, 'blocked', now)
  rows.push({
    node: 'BLOCKED',
    availabilityOk: true,
    sampleOk: true,
    latencyOk: true,
    delay: 1,
    speedKbps: 99999,
    failureClass: 'blocked',
    confidence: 'medium',
    source: 'extension_real',
  })
  const result = computeFeasible({
    rows,
    evidence,
    candidates,
    metric: 'Quality',
    incumbent: null,
    previous: null,
  })
  assert.equal(result.counts.ok, 7)
  assert.equal(result.feasible.length, 7)
  assert.ok(!result.feasible.some((row) => row.node === 'BLOCKED'))
  assert.equal(result.best?.node, 'N7')
})

test('空可行集原因：404、全部 blocked、全部网络失败分别归类', () => {
  const { internals } = createHarness()
  const { makeEvidence, computeFeasible } = internals
  const now = Date.now()
  const candidates = ['A', 'B']
  const run = (cls, confidence, status, reason) => {
    const evidence = {}
    for (const node of candidates) evidence[node] = makeEvidence(cls, confidence, 'root_probe', status, reason, now)
    return computeFeasible({
      rows: [],
      evidence,
      candidates,
      metric: 'Quality',
      incumbent: null,
      previous: null,
    })
  }
  assert.equal(run('not_found', 'medium', 404, 'not_found').emptyReason, 'root-path-not-found')
  assert.equal(run('blocked', 'medium', 403, 'controlled_block').emptyReason, 'all-blocked')
  assert.equal(run('network_error', 'medium', 0, 'network_error').emptyReason, 'all-network-error')
  assert.equal(run('server_error', 'medium', 503, 'server_error').emptyReason, 'site-error')
  assert.equal(run('server_error', 'medium', 429, 'rate_limited').emptyReason, 'rate-limited')
})

test('可行节点没有吞吐样本时按延迟回退，而不是 no-valid-sample', () => {
  const { internals } = createHarness()
  const { makeEvidence, computeFeasible } = internals
  const now = Date.now()
  const evidence = {}
  const rows = []
  const delays = { A: 30, B: 80 }
  for (const node of ['A', 'B']) {
    evidence[node] = makeEvidence('ok', 'medium', 'root_probe', 200, 'ok', now)
    rows.push({
      node,
      availabilityOk: true,
      sampleOk: false,
      latencyOk: true,
      delay: delays[node],
      speedKbps: 0,
      failureClass: 'ok',
      confidence: 'medium',
      source: 'root_probe',
      at: now,
    })
  }
  const result = computeFeasible({
    rows,
    evidence,
    candidates: ['A', 'B'],
    metric: 'Balanced',
    incumbent: null,
    previous: null,
  })
  assert.equal(result.best?.node, 'A')
  assert.equal(result.latencyFallback, true)
  assert.equal(result.counts.ok, 2)
})

test('runQualityTests 预筛 6 个后仍会轮转补测第 7 个 ok 节点', async () => {
  const { internals } = createHarness({
    download: async ({ node }) => {
      await sleep(2)
      if (node === 'health') return { status: 204 }
      return { status: 200, bytes: 128 * 1024 }
    },
  })
  internals.runtime.prefix = 'dao'
  internals.runtime.requireAuth = false
  internals.runtime.testPort = 20124
  const nodes = ['N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7']
  internals.runtime.slots = Object.fromEntries(nodes.map((node, index) => [node, index]))
  internals.runtime.slotNodes = Object.fromEntries(nodes.map((node, index) => [node, index]))
  const evidence = {}
  for (const node of nodes) evidence[node] = okEvidence()
  const latencyRows = nodes.map((node, index) => ({ node, delay: (index + 1) * 10, latencyOk: true }))
  const firstRun = await internals.runQualityTests(
    'example.com',
    nodes,
    latencyRows,
    'https://example.com/',
    { qualityPreFilterMax: 6, qualitySampleMs: 100, qualityMaxKB: 2048 },
    null,
    evidence,
    [],
  )
  assert.equal(firstRun.size, 6)

  // 有历史可行集时才轮转补测，避免首次计算串行测十几个节点
  const results = await internals.runQualityTests(
    'example.com',
    nodes,
    latencyRows,
    'https://example.com/',
    { qualityPreFilterMax: 6, qualitySampleMs: 100, qualityMaxKB: 2048 },
    null,
    evidence,
    ['N1'],
  )
  assert.ok(results.size >= 7)
  assert.ok(results.has('N7'))
})

test('bestFromCachedResults 只接受新鲜 ok 证据，旧 ok:true/403 不复活', () => {
  const { internals } = createHarness()
  const { makeEvidence, bestFromCachedResults } = internals
  internals.runtime.slots = { A: 0 }
  const now = Date.now()
  const ev = makeEvidence('ok', 'medium', 'root_probe', 200, 'ok', now)
  const entry = {
    chosen: 'A',
    verification: ev,
    nodeAvailability: { A: ev },
    feasible: [{ node: 'A', delay: 20, speedKbps: 500, sampleOk: true }],
    results: [],
  }
  assert.equal(bestFromCachedResults(entry, 'Quality')?.node, 'A')
  assert.equal(bestFromCachedResults(entry, 'Latency')?.node, 'A')

  const legacy = {
    chosen: 'A',
    verification: ev,
    nodeAvailability: { A: ev },
    feasible: [],
    results: [{ node: 'A', ok: true, status: 403, delay: 1, latencyOk: true }],
  }
  assert.equal(bestFromCachedResults(legacy, 'Latency'), null)

  const expired = {
    ...entry,
    verification: { ...ev, expiresAt: now - 1 },
    nodeAvailability: { A: { ...ev, expiresAt: now - 1 } },
  }
  assert.equal(bestFromCachedResults(expired, 'Latency'), null)
  const refreshedEvidence = { ...ev, expiresAt: now + 60_000 }
  assert.equal(
    bestFromCachedResults(
      { ...entry, verification: { ...ev, expiresAt: now - 1 }, nodeAvailability: { A: refreshedEvidence } },
      'Latency',
    )?.node,
    'A',
  )
  internals.runtime.slotDomains = {}
})

test('全局熔断只由 network_error 触发，站点失败不写 openUntil', async () => {
  const { internals } = createHarness()
  const { recordTransportResult, state } = internals
  recordTransportResult('A', false, 'ambiguous')
  recordTransportResult('A', false, 'server_error')
  recordTransportResult('A', false, 'blocked')
  assert.equal(state.nodeStats.A.openUntil, 0)
  assert.equal(state.nodeStats.A.fails, 0)

  recordTransportResult('A', false, 'network_error')
  assert.equal(state.nodeStats.A.fails, 1)
  recordTransportResult('A', false, 'network_error')
  recordTransportResult('A', false, 'network_error')
  assert.ok(state.nodeStats.A.openUntil > Date.now())
  recordTransportResult('A', true, 'transport_ok')
  assert.equal(state.nodeStats.A.openUntil, 0)
  assert.equal(state.nodeStats.A.fails, 0)
})

test('computeJob 端到端：403 节点被排除，只从 200 可行节点中选', async () => {
  const proxies = {
    '🚀 节点选择': { type: 'selector', all: ['A', 'B', 'C', '剩余流量'], now: 'A' },
    A: { type: 'vmess', __slot: 0 },
    B: { type: 'vmess', __slot: 1 },
    C: { type: 'vmess', __slot: 2 },
    '剩余流量': { type: 'vmess', __slot: 3 },
  }
  const probeRanges = []
  const { internals, closeTimers, setProxies } = createHarness({
    proxies,
    download: async ({ url, node, headers }) => {
      if (url.includes('gstatic.com')) return { status: 204 }
      const range = String(headers?.Range || '')
      probeRanges.push(range)
      if (range.includes('bytes=0-2047')) {
        return node === 'A' ? { status: 403 } : { status: 200, bytes: 2 * 1024 }
      }
      if (node === 'B') return { status: 200, bytes: 300 * 1024 }
      if (node === 'C') return { status: 200, bytes: 100 * 1024 }
      return { status: 403 }
    },
  })
  setProxies(proxies)
  const { runtime, state } = internals
  runtime.loaded = true
  runtime.injected = true
  runtime.disposed = false
  runtime.stopRequested = false
  runtime.prefix = 'dao'
  runtime.requireAuth = true
  runtime.authPass = 'test-pass'
  runtime.testPort = 20124
  runtime.slots = { A: 0, B: 1, C: 2, '剩余流量': 3 }
  runtime.slotNodes = { 0: 'A', 1: 'B', 2: 'C', 3: '剩余流量' }
  runtime.slotDomains = {}
  state.domains = {}
  state.nodeHealth = {}
  state.nodeStats = {}

  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const text = String(url)
    const node = decodeURIComponent((text.match(/proxies\/([^/]+)\/delay/) || [])[1] || '')
    const delay = node === 'A' ? 10 : node === 'B' ? 50 : 100
    return { ok: true, json: async () => ({ delay }) }
  }
  try {
    await internals.computeJob({
      domain: 'example.com',
      scope: {
        kind: 'rule',
        outbound: '🚀 节点选择',
        rule: 'test-rule',
        port: 443,
        network: 'tcp',
        chains: ['A', '🚀 节点选择'],
      },
      force: true,
    })
  } finally {
    globalThis.fetch = realFetch
    closeTimers()
  }

  const entry = state.domains['example.com']
  assert.ok(entry)
  assert.equal(entry.status, 'active')
  assert.equal(entry.chosen, 'B')
  assert.deepEqual(entry.candidates.slice().sort(), ['A', 'B', 'C'])
  // 保护 v2.1.1 的核心修复：三个候选各发一次 2KB Range 可用性探测
  assert.equal(probeRanges.filter((range) => range === 'bytes=0-2047').length, 3)
  assert.equal(entry.availability.ok, 2)
  assert.equal(entry.availability.blocked, 1)
  assert.deepEqual(entry.feasible.map((item) => item.node).sort(), ['B', 'C'])
  assert.equal(entry.verification.class, 'ok')
  assert.equal(entry.nodeAvailability.A.class, 'blocked')
})

test('computeJob 端到端：全 403 不固定、不写全局熔断、回退原路由', async () => {
  const proxies = {
    '🚀 节点选择': { type: 'selector', all: ['A', 'B'], now: 'A' },
    A: { type: 'vmess', __slot: 0 },
    B: { type: 'vmess', __slot: 1 },
  }
  const { internals, closeTimers, setProxies } = createHarness({
    proxies,
    download: async ({ url }) => {
      if (url.includes('gstatic.com')) return { status: 204 }
      return { status: 403 }
    },
  })
  setProxies(proxies)
  const { runtime, state } = internals
  runtime.loaded = true
  runtime.injected = true
  runtime.disposed = false
  runtime.stopRequested = false
  runtime.prefix = 'dao'
  runtime.requireAuth = true
  runtime.authPass = 'test-pass'
  runtime.testPort = 20124
  runtime.slots = { A: 0, B: 1 }
  runtime.slotNodes = { 0: 'A', 1: 'B' }
  runtime.slotDomains = {}
  state.domains = {}
  state.nodeHealth = {}
  state.nodeStats = {}

  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ delay: 10 }) })
  try {
    await internals.computeJob({
      domain: 'blocked.test',
      scope: {
        kind: 'rule',
        outbound: '🚀 节点选择',
        rule: 'test-rule',
        port: 443,
        network: 'tcp',
        chains: ['A', '🚀 节点选择'],
      },
      force: true,
    })
  } finally {
    globalThis.fetch = realFetch
    closeTimers()
  }

  const entry = state.domains['blocked.test']
  assert.equal(entry.status, 'unavailable')
  assert.equal(entry.chosen, null)
  assert.equal(entry.verification, null)
  assert.equal(entry.unavailableReason, 'root-probe-ambiguous')
  assert.equal(entry.availability.ok, 0)
  assert.equal(state.nodeStats.A?.openUntil || 0, 0)
  assert.equal(state.nodeStats.B?.openUntil || 0, 0)
  assert.equal(entry.retryCount, 1)
  const firstDelay = entry.retryAt - Date.now()
  assert.ok(firstDelay > 4.5 * 60 * 1000 && firstDelay <= 5 * 60 * 1000)

  // 连续失败时重试间隔翻倍，避免无可信证据的域名每 5 分钟全量重测
  await internals.computeJob({
    domain: 'blocked.test',
    scope: entry.scope,
    force: true,
  })
  assert.equal(entry.retryCount, 2)
  const secondDelay = entry.retryAt - Date.now()
  assert.ok(secondDelay > 9.5 * 60 * 1000 && secondDelay <= 10 * 60 * 1000)
  closeTimers()
})

test('entryStillValid 撤销没有新鲜 ok 证据的映射', () => {
  const { internals } = createHarness()
  const { runtime, state, entryStillValid } = internals
  runtime.slotDomains = {}
  state.domains = { 'x.test': { domain: 'x.test', status: 'active', chosen: 'A' } }
  const valid = entryStillValid('x.test', state.domains['x.test'], Date.now())
  assert.equal(valid, false)
  assert.equal(state.domains['x.test'].status, 'stale')
  assert.equal(state.domains['x.test'].chosen, null)
})
