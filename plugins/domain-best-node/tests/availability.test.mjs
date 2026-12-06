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
  'markProvisional',
  'provisionalStillValid',
  'resolveFallbackUrltest',
  'ensureFallbackFor',
  'clearFallbackFor',
  'buildFallbackContent',
  'validateCachedEntries',
  'rebuildFallbackMappings',
  'applyMapping',
  'pruneLoadedEvidence',
  'prepareInjection',
  'reconstructRuntimeFromConfig',
  'loadState',
  'probeDirect',
  'applyDirectResult',
  'demoteDirectEntry',
  'applyDirectMapping',
  'buildDirectContent',
  'writeDirectFile',
  'invalidateDirectEntries',
  'directTestUser',
  'sweep',
  'coreConfigHasInjection',
  'handleExperienceReport',
  'setDomainOverride',
  'applyManualDirect',
  'experienceStateFor',
  'experienceRequestHandler',
  'recordActualRoute',
  'deriveResourceConsensus',
  'mergeEvidenceMaps',
  'rankRows',
  'mergeRows',
  'sanitizeProbeUrl',
  'probeUrlFresh',
  'resolveTestUrl',
  'onboardResourceHost',
  'applyExtensionEvidence',
  'rememberRealTtfb',
  'seedExperienceEvidence',
  'resourceWebDelta',
  'evidenceRouteFor',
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
    base64Decode: (value) => Buffer.from(String(value || ''), 'base64').toString('utf8'),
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
    StartServer: async () => {},
    StopServer: async () => {},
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
    id: 'plugin-domain-best-node',
    name: '域名最优节点',
    status: 0,
    MetricType: 'Quality',
    // 老用例默认走代理节点路径；直连优先用例自行打开
    DirectFirst: false,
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
    if (internals.runtime.fallbackWriteTimer) clearTimeout(internals.runtime.fallbackWriteTimer)
    if (internals.runtime.directWriteTimer) clearTimeout(internals.runtime.directWriteTimer)
    if (internals.runtime.closeTimers) {
      for (const timer of internals.runtime.closeTimers.values()) clearTimeout(timer)
      internals.runtime.closeTimers.clear()
    }
    if (internals.runtime.experienceTimer) clearInterval(internals.runtime.experienceTimer)
    internals.runtime.saveTimer = 0
    internals.runtime.writeTimer = 0
    internals.runtime.fallbackWriteTimer = 0
    internals.runtime.directWriteTimer = 0
    internals.runtime.experienceTimer = 0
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

const scopeOf = (outbound, chains = ['A', outbound]) => ({
  kind: 'rule',
  rule: 'test-rule',
  outbound,
  chains,
  port: 443,
  network: 'tcp',
})

test('markProvisional：宽限内保留 chosen，超期/blocked/节点缺失时不转', () => {
  const { internals, Plugin } = createHarness()
  const { runtime, state, markProvisional } = internals
  Plugin.ProvisionalTTL = '60'
  runtime.slots = { A: 0, B: 1 }
  const now = Date.now()
  const makeEntry = (expiresAt, cls = 'ok', chosen = 'A') => ({
    domain: 'x.test',
    status: 'active',
    chosen,
    lastChosen: null,
    candidates: ['A', 'B'],
    nodeAvailability: { A: { class: cls, expiresAt } },
    expiresAt,
  })

  const freshEnough = makeEntry(now - 10 * 60 * 1000)
  state.domains = { 'x.test': freshEnough }
  assert.equal(markProvisional('x.test', freshEnough, now, ['A', 'B']), true)
  assert.equal(freshEnough.status, 'provisional')
  assert.equal(freshEnough.chosen, 'A')
  assert.equal(freshEnough.provisionalUntil, now - 10 * 60 * 1000 + 60 * 60 * 1000)
  // 幂等：重复调用不延长
  const until = freshEnough.provisionalUntil
  assert.equal(markProvisional('x.test', freshEnough, now, ['A', 'B']), true)
  assert.equal(freshEnough.provisionalUntil, until)

  // 超出宽限
  const tooOld = makeEntry(now - 2 * 60 * 60 * 1000)
  state.domains = { 'x.test': tooOld }
  assert.equal(markProvisional('x.test', tooOld, now, ['A', 'B']), false)
  assert.equal(tooOld.status, 'active')

  // 最新证据已 blocked，不能临时沿用
  const blocked = makeEntry(now - 60 * 1000, 'blocked')
  state.domains = { 'x.test': blocked }
  assert.equal(markProvisional('x.test', blocked, now, ['A', 'B']), false)

  // 节点不在当前槽位
  const missing = makeEntry(now - 60 * 1000)
  runtime.slots = { B: 1 }
  state.domains = { 'x.test': missing }
  assert.equal(markProvisional('x.test', missing, now, ['A', 'B']), false)

  // TTL=0 关闭
  runtime.slots = { A: 0, B: 1 }
  Plugin.ProvisionalTTL = '0'
  const disabled = makeEntry(now - 60 * 1000)
  state.domains = { 'x.test': disabled }
  assert.equal(markProvisional('x.test', disabled, now, ['A', 'B']), false)
})

test('entryStillValid：宽限内证据过期转临时映射且不移除映射；超期才撤销', () => {
  const proxies = {
    '🚀 节点选择': { type: 'selector', all: ['A'] },
    A: { type: 'vmess' },
  }
  const { internals, Plugin, setProxies, closeTimers } = createHarness({ proxies })
  setProxies(proxies)
  const { runtime, state, entryStillValid } = internals
  Plugin.ProvisionalTTL = '60'
  runtime.slots = { A: 0 }
  runtime.slotDomains = { 0: ['x.test'] }
  const now = Date.now()
  state.domains = {
    'x.test': {
      domain: 'x.test',
      status: 'active',
      chosen: 'A',
      candidates: ['A'],
      scope: scopeOf('🚀 节点选择'),
      nodeAvailability: { A: { class: 'ok', expiresAt: now - 10 * 60 * 1000 } },
    },
  }

  assert.equal(entryStillValid('x.test', state.domains['x.test'], now), false)
  assert.equal(state.domains['x.test'].status, 'provisional')
  assert.equal(state.domains['x.test'].chosen, 'A')
  assert.ok(runtime.slotDomains[0].includes('x.test'))

  const old = state.domains['x.test']
  old.status = 'active'
  old.nodeAvailability.A = { class: 'ok', expiresAt: now - 2 * 60 * 60 * 1000 }
  assert.equal(entryStillValid('x.test', old, now), false)
  assert.equal(old.status, 'stale')
  assert.equal(old.chosen, null)
  assert.ok(!runtime.slotDomains[0].includes('x.test'))
  closeTimers()
})

test('validateCachedEntries：可复活允许清单内的 stale，规则变化/blocked 不复活', () => {
  const config = {
    outbounds: [
      { tag: '🚀 节点选择', type: 'selector', outbounds: ['A'] },
      { tag: 'A', type: 'vmess' },
    ],
    route: { rules: [], final: '🚀 节点选择' },
  }
  const { internals, Plugin, closeTimers } = createHarness()
  const { runtime, state, validateCachedEntries } = internals
  Plugin.ProvisionalTTL = '60'
  runtime.slots = { A: 0 }
  const now = Date.now()
  const base = {
    metric: 'Quality',
    chosen: null,
    lastChosen: 'A',
    scope: scopeOf('🚀 节点选择'),
    nodeAvailability: { A: { class: 'ok', expiresAt: now - 5 * 60 * 1000 } },
    expiresAt: 0,
  }
  state.domains = {
    'resurrect.test': { ...base, domain: 'resurrect.test', status: 'stale', reason: '可用性证据已过期，等待重新计算' },
    'rule-changed.test': { ...base, domain: 'rule-changed.test', status: 'stale', reason: '规则或候选范围已变化，等待重新计算' },
    'blocked.test': {
      ...base,
      domain: 'blocked.test',
      status: 'active',
      chosen: 'A',
      nodeAvailability: { A: { class: 'blocked', expiresAt: now - 5 * 60 * 1000 } },
    },
  }

  const result = validateCachedEntries(config)
  assert.equal(result.provisional, 1)
  assert.ok(result.dropped.includes('blocked.test'))
  assert.equal(state.domains['resurrect.test'].status, 'provisional')
  assert.equal(state.domains['resurrect.test'].chosen, 'A')
  assert.equal(state.domains['rule-changed.test'].status, 'stale')
  assert.equal(state.domains['blocked.test'].status, 'stale')
  closeTimers()
})

test('resolveFallbackUrltest：目标自身 urltest 跳过，BFS 找第一个嵌套 urltest', () => {
  const { internals } = createHarness()
  const { runtime, resolveFallbackUrltest } = internals
  runtime.fallbackSlots = { '🎈 自动选择': 0, U2: 1 }
  const proxies = {
    '🚀 节点选择': { type: 'Selector', all: ['手动选择', '🎈 自动选择'] },
    手动选择: { type: 'Selector', all: ['A', '🎈 自动选择'] },
    '🎈 自动选择': { type: 'URLTest', all: ['A'] },
    A: { type: 'vmess' },
    U2: { type: 'URLTest', all: ['B'] },
    B: { type: 'vmess' },
    无测速组: { type: 'Selector', all: ['A'] },
  }
  assert.equal(resolveFallbackUrltest(scopeOf('🚀 节点选择'), proxies), '🎈 自动选择')
  assert.equal(resolveFallbackUrltest(scopeOf('手动选择'), proxies), '🎈 自动选择')
  assert.equal(resolveFallbackUrltest(scopeOf('🎈 自动选择'), proxies), '')
  assert.equal(resolveFallbackUrltest(scopeOf('无测速组'), proxies), '')
  assert.equal(resolveFallbackUrltest(scopeOf('不存在'), proxies), '')
})

test('ensureFallbackFor：无有效映射时加入先行组，applyMapping 后清除', () => {
  const proxies = {
    '🚀 节点选择': { type: 'Selector', all: ['🎈 自动选择'] },
    '🎈 自动选择': { type: 'URLTest', all: ['A'] },
    A: { type: 'vmess' },
  }
  const { internals, setProxies, closeTimers } = createHarness({ proxies })
  setProxies(proxies)
  const { runtime, state, ensureFallbackFor, applyMapping } = internals
  runtime.injected = true
  runtime.fallbackInjected = true
  runtime.fallbackSlots = { '🎈 自动选择': 0 }
  runtime.fallbackNodes = { 0: '🎈 自动选择' }
  runtime.fallbackDomains = { 0: [] }
  runtime.slots = { A: 0 }
  runtime.slotDomains = { 0: [] }
  state.paused = false
  state.domains = {
    'new.test': {
      domain: 'new.test',
      status: 'stale',
      chosen: null,
      scope: scopeOf('🚀 节点选择'),
    },
  }

  assert.equal(ensureFallbackFor('new.test', state.domains['new.test'].scope), '🎈 自动选择')
  assert.ok(runtime.fallbackDomains[0].includes('new.test'))
  assert.equal(state.domains['new.test'].fallbackTag, '🎈 自动选择')

  applyMapping('new.test', 'A')
  assert.ok(!runtime.fallbackDomains[0].includes('new.test'))
  assert.equal(state.domains['new.test'].fallbackTag, '')

  // unavailable 不先行
  state.domains['blocked.test'] = {
    domain: 'blocked.test',
    status: 'unavailable',
    chosen: null,
    scope: scopeOf('🚀 节点选择'),
  }
  assert.equal(ensureFallbackFor('blocked.test', state.domains['blocked.test'].scope), '')
  assert.ok(!runtime.fallbackDomains[0].includes('blocked.test'))
  closeTimers()
})

test('buildFallbackContent：去重排序，排除已映射/不可用条目，保留排队中的新域名', () => {
  const { internals } = createHarness()
  const { runtime, state, buildFallbackContent } = internals
  runtime.fallbackDomains = { 0: ['b.test', 'a.test', 'a.test', 'mapped.test', 'gone.test', 'down.test'] }
  state.domains = {
    'a.test': { domain: 'a.test', status: 'pending', chosen: null },
    'b.test': { domain: 'b.test', status: 'stale', chosen: null },
    'mapped.test': { domain: 'mapped.test', status: 'active', chosen: 'A' },
    'down.test': { domain: 'down.test', status: 'unavailable', chosen: null },
  }
  const parsed = JSON.parse(buildFallbackContent(0))
  // gone.test 是已加入先行列表、但 computeJob 尚未创建 entry 的新域名
  assert.deepEqual(parsed.rules[0].domain, ['a.test', 'b.test', 'gone.test'])
})

test('pruneLoadedEvidence：保留 chosen 的宽限内过期 ok 证据，其余照旧清理', () => {
  const { internals, Plugin } = createHarness()
  const { state, pruneLoadedEvidence, runtime } = internals
  Plugin.ProvisionalTTL = '60'
  runtime.slots = { A: 0 }
  const now = Date.now()
  state.domains = {
    'x.test': {
      domain: 'x.test',
      status: 'active',
      chosen: 'A',
      nodeAvailability: {
        A: { class: 'ok', expiresAt: now - 10 * 60 * 1000, reason: '' },
        B: { class: 'ok', expiresAt: now - 10 * 60 * 1000, reason: '' },
      },
    },
    'y.test': {
      domain: 'y.test',
      status: 'stale',
      reason: '规则或候选范围已变化，等待重新计算',
      lastChosen: 'A',
      nodeAvailability: {
        A: { class: 'ok', expiresAt: now - 10 * 60 * 1000, reason: '' },
      },
    },
  }
  const removed = pruneLoadedEvidence()
  assert.equal(removed, 2)
  assert.ok(state.domains['x.test'].nodeAvailability.A)
  assert.equal(state.domains['x.test'].nodeAvailability.B, undefined)
  assert.equal(state.domains['y.test'].nodeAvailability.A, undefined)
})


test('prepareInjection：节点规则在前、先行规则在后；临时映射进 rs，failed 域名预填 fb', async () => {
  const proxies = {
    '🚀 节点选择': { type: 'Selector', all: ['手动选择', '🎈 自动选择'], now: '手动选择' },
    手动选择: { type: 'Selector', all: ['A'], now: 'A' },
    '🎈 自动选择': { type: 'URLTest', all: ['A'] },
    A: { type: 'vmess', __slot: 0 },
  }
  const { internals, setProxies, Plugin, files } = createHarness({ proxies })
  setProxies(proxies)
  Plugin.MetricType = 'Quality'
  const { state, prepareInjection } = internals
  const now = Date.now()
  state.domains = {
    'prov.test': {
      domain: 'prov.test',
      status: 'active',
      chosen: 'A',
      metric: 'Quality',
      scope: scopeOf('🚀 节点选择'),
      candidates: ['A'],
      fingerprint: '',
      expiresAt: now - 5 * 60 * 1000,
      nodeAvailability: { A: { class: 'ok', expiresAt: now - 5 * 60 * 1000 } },
    },
    'stale.test': {
      domain: 'stale.test',
      status: 'failed',
      chosen: null,
      metric: 'Quality',
      retryAt: 0,
      scope: scopeOf('🚀 节点选择'),
      candidates: ['A'],
      fingerprint: '',
      nodeAvailability: {},
    },
  }
  const config = {
    outbounds: [
      { tag: '🚀 节点选择', type: 'selector', outbounds: ['手动选择', '🎈 自动选择'] },
      { tag: '手动选择', type: 'selector', outbounds: ['A'] },
      { tag: '🎈 自动选择', type: 'urltest', outbounds: ['A'] },
      { tag: 'A', type: 'vmess', server: 'example.com', server_port: 443 },
    ],
    inbounds: [],
    route: {
      rules: [{ action: 'route', domain: ['existing.test'], outbound: 'direct' }],
      rule_set: [],
      final: '🚀 节点选择',
    },
  }

  const result = await prepareInjection(config, null)
  const ruleTags = result.route.rules.map((rule) => (rule.rule_set || [])[0]).filter(Boolean)
  const nodeIdx = ruleTags.findIndex((tag) => /-rs-\d+$/.test(tag))
  const fbIdx = ruleTags.findIndex((tag) => /-rs-fb-\d+$/.test(tag))
  assert.ok(nodeIdx >= 0 && fbIdx > nodeIdx, '节点规则必须排在先行规则之前')

  const fbRule = result.route.rules.find((rule) => /-rs-fb-\d+$/.test(String((rule.rule_set || [])[0])))
  assert.equal(fbRule.outbound, '🎈 自动选择')
  assert.equal(fbRule.clash_mode, 'rule')
  assert.equal(fbRule.network, 'tcp')

  const rsFile = [...files.entries()].find(([file]) => /\/rs-0\.json$/.test(file))
  assert.ok(rsFile)
  assert.ok(JSON.parse(rsFile[1]).rules[0].domain.includes('prov.test'))
  const fbFile = [...files.entries()].find(([file]) => /\/fb-0\.json$/.test(file))
  assert.ok(fbFile)
  assert.ok(JSON.parse(fbFile[1]).rules[0].domain.includes('stale.test'))
})

test('prepareInjection：关闭 UrltestFallback 时不生成先行规则与规则集', async () => {
  const proxies = {
    '🚀 节点选择': { type: 'Selector', all: ['🎈 自动选择'], now: '🎈 自动选择' },
    '🎈 自动选择': { type: 'URLTest', all: ['A'] },
    A: { type: 'vmess', __slot: 0 },
  }
  const { internals, setProxies, Plugin, files } = createHarness({ proxies })
  setProxies(proxies)
  Plugin.UrltestFallback = false
  const config = {
    outbounds: [
      { tag: '🚀 节点选择', type: 'selector', outbounds: ['🎈 自动选择'] },
      { tag: '🎈 自动选择', type: 'urltest', outbounds: ['A'] },
      { tag: 'A', type: 'vmess', server: 'example.com', server_port: 443 },
    ],
    inbounds: [],
    route: { rules: [], rule_set: [], final: '🚀 节点选择' },
  }
  const result = await internals.prepareInjection(config, null)
  assert.equal(result.route.rules.some((rule) => /-rs-fb-\d+$/.test(String((rule.rule_set || [])[0]))), false)
  assert.equal([...files.keys()].some((file) => /\/fb-\d+\.json$/.test(file)), false)
})

test('computeJob：provisional 刷新成功后转 active 并清空临时字段', async () => {
  const proxies = {
    '🚀 节点选择': { type: 'selector', all: ['A'], now: 'A' },
    A: { type: 'vmess', __slot: 0 },
  }
  const { internals, closeTimers, setProxies } = createHarness({
    proxies,
    download: async ({ url, headers }) => {
      if (url.includes('gstatic.com')) return { status: 204 }
      const range = String(headers?.Range || '')
      if (range.includes('bytes=0-2047')) return { status: 200, bytes: 2 * 1024 }
      return { status: 200, bytes: 128 * 1024 }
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
  runtime.slots = { A: 0 }
  runtime.slotNodes = { 0: 'A' }
  runtime.slotDomains = { 0: ['prov.test'] }
  runtime.fallbackDomains = {}
  runtime.fallbackInjected = false
  state.paused = false
  state.nodeHealth = {}
  state.nodeStats = {}
  const now = Date.now()
  state.domains = {
    'prov.test': {
      domain: 'prov.test',
      status: 'provisional',
      chosen: 'A',
      metric: 'Quality',
      candidates: ['A'],
      scope: scopeOf('🚀 节点选择', ['A', '🚀 节点选择']),
      nodeAvailability: { A: { class: 'ok', expiresAt: now - 60 * 1000 } },
      provisionalUntil: now + 60 * 60 * 1000,
      expiresAt: now - 60 * 1000,
    },
  }

  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ delay: 20 }) })
  // 记录 status 的全部写入，验证 provisional 刷新期间不会被改成 pending
  const observed = state.domains['prov.test']
  const statusWrites = []
  let statusValue = observed.status
  Object.defineProperty(observed, 'status', {
    configurable: true,
    enumerable: true,
    get() {
      return statusValue
    },
    set(value) {
      statusWrites.push(value)
      statusValue = value
    },
  })
  try {
    await internals.computeJob({
      domain: 'prov.test',
      scope: state.domains['prov.test'].scope,
      force: true,
    })
  } finally {
    globalThis.fetch = realFetch
    closeTimers()
  }

  const entry = state.domains['prov.test']
  assert.deepEqual(statusWrites, ['active'])
  assert.equal(entry.status, 'active')
  assert.equal(entry.chosen, 'A')
  assert.equal(entry.provisionalUntil, 0)
  assert.equal(entry.provisionalAt, 0)
  assert.ok(runtime.slotDomains[0].includes('prov.test'))
})

test('ensureFallbackFor：链路中存在手动固定的 Selector 时不先行', () => {
  const proxies = {
    '🚀 节点选择': { type: 'Selector', all: ['手动选择'] },
    手动选择: { type: 'Selector', all: ['A', 'B'], now: 'B' },
    A: { type: 'vmess' },
    B: { type: 'vmess' },
    '🎈 自动选择': { type: 'URLTest', all: ['A'] },
  }
  const { internals, setProxies, closeTimers } = createHarness({ proxies })
  setProxies(proxies)
  const { runtime, state, ensureFallbackFor } = internals
  runtime.injected = true
  runtime.fallbackInjected = true
  runtime.fallbackSlots = { '🎈 自动选择': 0 }
  runtime.fallbackNodes = { 0: '🎈 自动选择' }
  runtime.fallbackDomains = { 0: [] }
  state.paused = false
  state.domains = {
    'pinned.test': {
      domain: 'pinned.test',
      status: 'stale',
      chosen: null,
      // 手动选择被固定到 B（非默认项），按 chain 策略应跳过该域名
      scope: scopeOf('🚀 节点选择', ['B', '手动选择', '🚀 节点选择']),
    },
  }
  assert.equal(ensureFallbackFor('pinned.test', state.domains['pinned.test'].scope), '')
  assert.equal(runtime.fallbackDomains[0].length, 0)
  closeTimers()
})

test('restart load：保留宽限内过期 ok 证据，并在注入校验时转 provisional', async () => {
  const { internals, Plugin, closeTimers, files } = createHarness()
  Plugin.ProvisionalTTL = '60'
  const now = Date.now()
  files.set(
    'data/third/plugin-domain-best-node/state.json',
    JSON.stringify({
      version: 2,
      statsVersion: 2,
      savedAt: now,
      paused: false,
      routeHash: '',
      domains: {
        'restart.test': {
          domain: 'restart.test',
          status: 'active',
          chosen: 'A',
          metric: 'Quality',
          scope: scopeOf('🚀 节点选择'),
          candidates: ['A'],
          fingerprint: '',
          nodeAvailability: { A: { class: 'ok', expiresAt: now - 10 * 60 * 1000 } },
          expiresAt: now - 10 * 60 * 1000,
        },
      },
      logs: [],
      archived: [],
      nodeHealth: {},
      nodeStats: {},
    }),
  )

  await internals.loadState()
  assert.ok(
    internals.state.domains['restart.test'].nodeAvailability.A,
    '加载时不能删除宽限内 chosen 的过期 ok 证据',
  )
  internals.runtime.slots = { A: 0 }
  const config = {
    outbounds: [
      { tag: '🚀 节点选择', type: 'selector', outbounds: ['A'] },
      { tag: 'A', type: 'vmess' },
    ],
    route: { rules: [], final: '🚀 节点选择' },
  }
  const result = internals.validateCachedEntries(config)
  assert.equal(result.provisional, 1)
  assert.equal(internals.state.domains['restart.test'].status, 'provisional')
  assert.equal(internals.state.domains['restart.test'].chosen, 'A')
  closeTimers()
})

test('provisionalStillValid：未注入/槽位未就绪时先保留临时映射', () => {
  const { internals } = createHarness()
  const { runtime, state, provisionalStillValid } = internals
  const now = Date.now()
  state.domains = {
    'x.test': {
      domain: 'x.test',
      status: 'provisional',
      chosen: 'A',
      provisionalUntil: now + 60 * 60 * 1000,
      scope: scopeOf('🚀 节点选择'),
      nodeAvailability: { A: { class: 'ok', expiresAt: now - 60 * 1000 } },
    },
  }
  runtime.injected = false
  runtime.slots = {}
  assert.equal(provisionalStillValid('x.test', state.domains['x.test'], now), true)
  runtime.injected = true
  assert.equal(provisionalStillValid('x.test', state.domains['x.test'], now), true)
  runtime.slots = { B: 1 }
  assert.equal(provisionalStillValid('x.test', state.domains['x.test'], now), false)
})

test('invalidateEntry：把当前 chosen 提升为 lastChosen，避免复活到更早节点', () => {
  const { internals } = createHarness()
  const { runtime, state, invalidateEntry } = internals
  runtime.slotDomains = {}
  state.domains = {
    'x.test': { domain: 'x.test', status: 'active', chosen: 'B', lastChosen: 'A' },
  }
  invalidateEntry('x.test', state.domains['x.test'], 'test')
  const entry = state.domains['x.test']
  assert.equal(entry.lastChosen, 'B')
  assert.equal(entry.chosen, null)
  assert.equal(entry.status, 'stale')
})

test('rebuildFallbackMappings：proxies 未就绪时不清空现有先行列表', () => {
  const { internals } = createHarness()
  const { runtime, state, rebuildFallbackMappings } = internals
  runtime.injected = true
  runtime.fallbackInjected = true
  runtime.fallbackSlots = { '🎈 自动选择': 0 }
  runtime.fallbackNodes = { 0: '🎈 自动选择' }
  runtime.fallbackDomains = { 0: ['x.test'] }
  state.paused = false
  state.domains = {
    'x.test': { domain: 'x.test', status: 'stale', chosen: null, scope: scopeOf('🚀 节点选择') },
  }
  assert.equal(rebuildFallbackMappings({}), 0)
  assert.deepEqual(runtime.fallbackDomains[0], ['x.test'])
})

test('computeJob：scopeInvalid 条目不按旧 scope 计算，也不清除标记', async () => {
  const { internals, closeTimers } = createHarness()
  const { runtime, state, computeJob } = internals
  runtime.loaded = true
  runtime.injected = true
  runtime.slots = { A: 0 }
  runtime.testPort = 20124
  state.domains = {
    'x.test': {
      domain: 'x.test',
      status: 'stale',
      chosen: null,
      refreshing: true,
      scopeInvalid: true,
      scope: scopeOf('🚀 节点选择'),
    },
  }
  await computeJob({ domain: 'x.test', scope: state.domains['x.test'].scope, force: true })
  closeTimers()
  const entry = state.domains['x.test']
  assert.equal(entry.status, 'stale')
  assert.equal(entry.refreshing, false)
  assert.equal(entry.scopeInvalid, true)
})

test('reconstructRuntimeFromConfig：同时恢复节点槽位与先行槽位', async () => {
  const { internals, files, closeTimers } = createHarness()
  const config = {
    outbounds: [],
    inbounds: [
      {
        tag: 'dao-test-in',
        listen_port: 20124,
        users: [{ username: 'daou0', password: 'test-pass' }],
      },
    ],
    route: {
      rules: [
        { action: 'route', auth_user: 'daou0', outbound: 'A' },
        { action: 'route', clash_mode: 'rule', rule_set: ['dao-rs-0'], outbound: 'A' },
        { action: 'route', clash_mode: 'rule', rule_set: ['dao-rs-fb-0'], outbound: '🎈 自动选择' },
      ],
      rule_set: [],
    },
  }
  files.set('data/sing-box/config.json', JSON.stringify(config))

  const ok = await internals.reconstructRuntimeFromConfig()
  closeTimers()
  assert.equal(ok, true)
  assert.deepEqual(internals.runtime.slots, { A: 0 })
  assert.deepEqual(internals.runtime.fallbackSlots, { '🎈 自动选择': 0 })
  assert.equal(internals.runtime.fallbackInjected, true)
  assert.equal(internals.runtime.testPort, 20124)
})

// ---------------------------------------------------------------------------
// v2.3.0 直连优先
// ---------------------------------------------------------------------------

test('probeDirect：任意 HTTP 响应都算可直连，407/超时才失败', async () => {
  const cases = [
    { status: 200, ok: true },
    { status: 401, ok: true },
    { status: 403, ok: true },
    { status: 500, ok: true },
    { status: 407, ok: false },
    { status: 0, ok: false },
  ]
  for (const item of cases) {
    const { internals, closeTimers } = createHarness({
      download: async ({ options }) => {
        assert.ok(String(options?.Proxy || '').includes('daoud'))
        return { status: item.status, bytes: item.status ? 1024 : 0 }
      },
    })
    const { runtime } = internals
    runtime.testPort = 20124
    runtime.prefix = 'dao'
    runtime.requireAuth = true
    runtime.authPass = 'test-pass'
    runtime.directUserAvailable = true
    try {
      const result = await internals.probeDirect('https://direct.test/', internals.readConfig())
      assert.equal(result.ok, item.ok, `HTTP ${item.status}`)
    } finally {
      closeTimers()
    }
  }
})

test('computeJob：直连成功时跳过代理节点测速并写入直连规则集', async () => {
  const proxies = {
    '🚀 节点选择': { type: 'selector', all: ['A', 'B'], now: 'A' },
    A: { type: 'vmess', __slot: 0 },
    B: { type: 'vmess', __slot: 1 },
  }
  const calls = []
  const { internals, closeTimers, setProxies, Plugin, files } = createHarness({
    proxies,
    download: async ({ url, node, options }) => {
      if (url.includes('gstatic.com')) return { status: 204 }
      const proxy = String(options?.Proxy || '')
      calls.push({ node, proxy })
      if (proxy.includes('daoud')) return { status: 403, bytes: 1024 }
      return { status: 200, bytes: 2 * 1024 }
    },
  })
  Plugin.DirectFirst = true
  Plugin.DirectCacheTTL = '180'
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
  runtime.directInjected = true
  runtime.directUser = 'daoud'
  runtime.directUserAvailable = true
  runtime.directDomains = []
  runtime.lastDirectWritten = ''
  state.domains = {}
  state.nodeHealth = {}
  state.nodeStats = {}

  try {
    await internals.computeJob({
      domain: 'direct.test',
      scope: scopeOf('🚀 节点选择'),
      force: true,
    })
    const entry = state.domains['direct.test']
    assert.ok(entry)
    assert.equal(entry.mode, 'direct')
    assert.equal(entry.chosen, 'direct')
    assert.equal(entry.status, 'active')
    assert.equal(entry.directEvidence.status, 403)
    assert.ok(entry.directEvidence.expiresAt - Date.now() > 170 * 60 * 1000)
    assert.equal(calls.filter((item) => item.proxy.includes('daoud')).length, 1)
    assert.equal(calls.filter((item) => !item.proxy.includes('daoud')).length, 0, '直连成功后不应再探测代理节点')
    assert.ok(runtime.directDomains.includes('direct.test'))

    await internals.writeDirectFile(true)
    const directFile = files.get('data/third/plugin-domain-best-node/rulesets/rs-direct.json')
    assert.ok(directFile)
    assert.ok(JSON.parse(directFile).rules[0].domain.includes('direct.test'))
    const nodeFiles = [...files.entries()].filter(([file]) => /\/rs-\d+\.json$/.test(file))
    assert.ok(nodeFiles.every(([, content]) => !content.includes('direct.test')))
  } finally {
    closeTimers()
  }
})

test('computeJob：直连失败后继续代理节点优化', async () => {
  const proxies = {
    '🚀 节点选择': { type: 'selector', all: ['A'], now: 'A' },
    A: { type: 'vmess', __slot: 0 },
  }
  const calls = []
  const { internals, closeTimers, setProxies, Plugin } = createHarness({
    proxies,
    download: async ({ url, node, headers, options }) => {
      if (url.includes('gstatic.com')) return { status: 204 }
      const proxy = String(options?.Proxy || '')
      calls.push({ node, proxy })
      if (proxy.includes('daoud')) return { status: 0, bytes: 0 }
      const range = String(headers?.Range || '')
      if (range.includes('bytes=0-2047')) return { status: 200, bytes: 2 * 1024 }
      return { status: 200, bytes: 100 * 1024 }
    },
  })
  Plugin.DirectFirst = true
  Plugin.MetricType = 'Balanced'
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
  runtime.slots = { A: 0 }
  runtime.slotNodes = { 0: 'A' }
  runtime.slotDomains = {}
  runtime.directInjected = true
  runtime.directUser = 'daoud'
  runtime.directUserAvailable = true
  runtime.directDomains = []
  state.domains = {}
  state.nodeHealth = {}
  state.nodeStats = {}

  try {
    await internals.computeJob({
      domain: 'fallback.test',
      scope: scopeOf('🚀 节点选择', ['A', '🚀 节点选择']),
      force: true,
    })
    const entry = state.domains['fallback.test']
    assert.ok(entry)
    assert.equal(entry.mode, 'proxy')
    assert.equal(entry.chosen, 'A')
    assert.equal(entry.directEvidence || null, null)
    assert.ok(calls.some((item) => item.proxy.includes('daoud')))
    assert.ok(calls.some((item) => !item.proxy.includes('daoud')))
  } finally {
    closeTimers()
  }
})

test('validateCachedEntries：直连条目按自身证据校验，不受代理闭包限制', () => {
  const proxies = {
    '🚀 节点选择': { type: 'selector', all: ['A'], now: 'A' },
    A: { type: 'vmess', __slot: 0 },
  }
  const { internals, Plugin, closeTimers } = createHarness({ proxies })
  Plugin.DirectFirst = true
  Plugin.ProvisionalTTL = '60'
  const { state, runtime } = internals
  runtime.slots = { A: 0 }
  runtime.slotNodes = { 0: 'A' }
  runtime.slotDomains = { 0: [] }
  runtime.directInjected = true
  const now = Date.now()
  state.domains = {
    'fresh.test': {
      domain: 'fresh.test',
      status: 'active',
      mode: 'direct',
      chosen: 'direct',
      metric: 'Quality',
      scope: scopeOf('🚀 节点选择'),
      directEvidence: { class: 'ok', status: 200, at: now, expiresAt: now + 10 * 60 * 1000 },
      expiresAt: now + 10 * 60 * 1000,
    },
    'grace.test': {
      domain: 'grace.test',
      status: 'active',
      mode: 'direct',
      chosen: 'direct',
      metric: 'Quality',
      scope: scopeOf('🚀 节点选择'),
      directEvidence: { class: 'ok', status: 200, at: now - 20 * 60 * 1000, expiresAt: now - 10 * 60 * 1000 },
      expiresAt: now - 10 * 60 * 1000,
    },
    'expired.test': {
      domain: 'expired.test',
      status: 'active',
      mode: 'direct',
      chosen: 'direct',
      metric: 'Quality',
      scope: scopeOf('🚀 节点选择'),
      directEvidence: { class: 'ok', status: 200, at: now - 3 * 60 * 60 * 1000, expiresAt: now - 2 * 60 * 60 * 1000 },
      expiresAt: now - 2 * 60 * 60 * 1000,
    },
  }
  const config = {
    outbounds: [
      { tag: '🚀 节点选择', type: 'selector', outbounds: ['A'] },
      { tag: 'A', type: 'vmess', server: 'example.com', server_port: 443 },
    ],
    route: { rules: [], rule_set: [], final: '🚀 节点选择' },
  }
  try {
    const result = internals.validateCachedEntries(config, { directAvailable: true })
    assert.ok(!result.dropped.includes('fresh.test'))
    assert.ok(!result.dropped.includes('grace.test'))
    assert.ok(result.dropped.includes('expired.test'))
    assert.equal(state.domains['fresh.test'].status, 'active')
    assert.equal(state.domains['fresh.test'].chosen, 'direct')
    assert.equal(state.domains['grace.test'].status, 'active')
    assert.equal(state.domains['expired.test'].status, 'stale')
    assert.equal(state.domains['expired.test'].chosen, null)
    assert.equal(state.domains['expired.test'].mode, 'proxy')
    assert.equal(state.domains['expired.test'].directEvidence, null)
  } finally {
    closeTimers()
  }
})

test('prepareInjection：直连优先注入直连用户名、规则集与路由，且排在节点规则之前', async () => {
  const proxies = {
    '🚀 节点选择': { type: 'Selector', all: ['A'], now: 'A' },
    A: { type: 'vmess', __slot: 0 },
  }
  const { internals, setProxies, Plugin, files, closeTimers } = createHarness({ proxies })
  setProxies(proxies)
  Plugin.DirectFirst = true
  Plugin.DirectCacheTTL = '120'
  const { state, runtime } = internals
  const now = Date.now()
  state.domains = {
    'direct.test': {
      domain: 'direct.test',
      status: 'active',
      mode: 'direct',
      chosen: 'direct',
      metric: 'Quality',
      scope: scopeOf('🚀 节点选择'),
      directEvidence: { class: 'ok', status: 200, at: now, expiresAt: now + 60 * 60 * 1000 },
      expiresAt: now + 60 * 60 * 1000,
    },
  }
  runtime.slots = {}
  const config = {
    outbounds: [
      { tag: '🚀 节点选择', type: 'selector', outbounds: ['A'] },
      { tag: 'A', type: 'vmess', server: 'example.com', server_port: 443 },
      { tag: 'direct', type: 'direct' },
    ],
    inbounds: [],
    route: { rules: [], rule_set: [], final: '🚀 节点选择' },
  }
  try {
    const result = await internals.prepareInjection(config, null)
    const inbound = result.inbounds.find((item) => item.tag === 'dao-test-in')
    assert.ok(inbound)
    assert.ok(inbound.users.some((user) => user.username === 'daoud'))
    assert.ok(inbound.users.some((user) => user.username === 'daou0'))
    assert.ok(
      result.route.rules.some(
        (rule) => rule.auth_user === 'daoud' && rule.outbound === 'direct',
      ),
    )
    const directRule = result.route.rules.find(
      (rule) => Array.isArray(rule.rule_set) && rule.rule_set[0] === 'dao-rs-direct',
    )
    assert.ok(directRule)
    assert.equal(directRule.outbound, 'direct')
    assert.equal(directRule.clash_mode, 'rule')
    assert.equal(directRule.network, 'tcp')
    const tags = result.route.rules.map((rule) => (rule.rule_set || [])[0]).filter(Boolean)
    assert.ok(tags.indexOf('dao-rs-direct') < tags.findIndex((tag) => /-rs-\d+$/.test(tag)))
    assert.ok(result.route.rule_set.some((item) => item.tag === 'dao-rs-direct'))

    const directFile = files.get('data/third/plugin-domain-best-node/rulesets/rs-direct.json')
    assert.ok(directFile)
    assert.ok(JSON.parse(directFile).rules[0].domain.includes('direct.test'))
    assert.equal(runtime.directInjected, true)
    assert.equal(runtime.directUser, 'daoud')
    assert.equal(runtime.directUserAvailable, true)
    const nodeFile = files.get('data/third/plugin-domain-best-node/rulesets/rs-0.json')
    assert.ok(nodeFile)
    assert.ok(!nodeFile.includes('direct.test'))
  } finally {
    closeTimers()
  }
})

test('reconstructRuntimeFromConfig：恢复直连规则集、直连用户名与直连域名', async () => {
  const { internals, files, closeTimers, Plugin } = createHarness()
  Plugin.DirectFirst = true
  const { state, runtime } = internals
  const now = Date.now()
  state.domains = {
    'direct.test': {
      domain: 'direct.test',
      status: 'active',
      mode: 'direct',
      chosen: 'direct',
      metric: 'Quality',
      scope: scopeOf('🚀 节点选择'),
      directEvidence: { class: 'ok', status: 200, at: now, expiresAt: now + 60 * 60 * 1000 },
      expiresAt: now + 60 * 60 * 1000,
    },
  }
  const config = {
    outbounds: [
      { tag: '🚀 节点选择', type: 'selector', outbounds: ['A'] },
      { tag: 'A', type: 'vmess', server: 'example.com', server_port: 443 },
      { tag: 'direct', type: 'direct' },
    ],
    inbounds: [
      {
        type: 'mixed',
        tag: 'dao-test-in',
        listen: '127.0.0.1',
        listen_port: 20124,
        users: [
          { username: 'daou0', password: 'p' },
          { username: 'daoud', password: 'p' },
        ],
      },
    ],
    route: {
      rules: [
        { action: 'route', auth_user: 'daou0', outbound: 'A' },
        { action: 'route', auth_user: 'daoud', outbound: 'direct' },
        { action: 'route', clash_mode: 'rule', rule_set: ['dao-rs-direct'], outbound: 'direct' },
        { action: 'route', clash_mode: 'rule', rule_set: ['dao-rs-0'], outbound: 'A' },
      ],
      rule_set: [],
    },
  }
  files.set('data/sing-box/config.json', JSON.stringify(config))
  try {
    const ok = await internals.reconstructRuntimeFromConfig()
    assert.equal(ok, true)
    assert.equal(runtime.directInjected, true)
    assert.equal(runtime.directUserAvailable, true)
    assert.equal(runtime.directUser, 'daoud')
    assert.ok(runtime.directDomains.includes('direct.test'))
    const directFile = files.get('data/third/plugin-domain-best-node/rulesets/rs-direct.json')
    assert.ok(directFile)
    assert.ok(JSON.parse(directFile).rules[0].domain.includes('direct.test'))
  } finally {
    closeTimers()
  }
})

test('coreConfigHasInjection：直连优先开启时要求直连用户名、auth 路由与直连规则同时存在', async () => {
  const { internals, files, Plugin } = createHarness()
  Plugin.DirectFirst = true
  const base = {
    outbounds: [{ type: 'selector', tag: '🚀 节点选择', outbounds: ['A'] }],
    inbounds: [
      {
        type: 'mixed',
        tag: 'dao-test-in',
        listen: '127.0.0.1',
        listen_port: 20124,
        users: [
          { username: 'daou0', password: 'p' },
          { username: 'daoud', password: 'p' },
        ],
      },
    ],
    route: {
      rules: [
        { action: 'route', auth_user: 'daoud', outbound: 'direct' },
        { action: 'route', clash_mode: 'rule', rule_set: ['dao-rs-direct'], outbound: 'direct' },
      ],
      rule_set: [],
    },
  }
  files.set('data/sing-box/config.json', JSON.stringify(base))
  assert.equal(await internals.coreConfigHasInjection(), true)

  const noAuth = structuredClone(base)
  noAuth.route.rules = noAuth.route.rules.filter((rule) => rule.auth_user !== 'daoud')
  files.set('data/sing-box/config.json', JSON.stringify(noAuth))
  assert.equal(await internals.coreConfigHasInjection(), false, '缺少 auth_user=direct 时必须判定未注入')

  const noUser = structuredClone(base)
  noUser.inbounds[0].users = noUser.inbounds[0].users.filter((user) => user.username !== 'daoud')
  files.set('data/sing-box/config.json', JSON.stringify(noUser))
  assert.equal(await internals.coreConfigHasInjection(), false, '缺少直连用户名时必须判定未注入')

  const noRule = structuredClone(base)
  noRule.route.rules = noRule.route.rules.filter((rule) => (rule.rule_set || [])[0] !== 'dao-rs-direct')
  files.set('data/sing-box/config.json', JSON.stringify(noRule))
  assert.equal(await internals.coreConfigHasInjection(), false, '缺少直连规则集时必须判定未注入')

  Plugin.DirectFirst = false
  files.set('data/sing-box/config.json', JSON.stringify(noUser))
  assert.equal(await internals.coreConfigHasInjection(), true, '关闭直连优先时不要求直连注入')
})

// ---------------------------------------------------------------------------
// v2.4.0 实际体验上报 / 浏览器菜单覆盖
// ---------------------------------------------------------------------------

const experienceHarness = (
  proxies = {
    '🚀 节点选择': { type: 'selector', all: ['A'], now: 'A' },
    A: { type: 'vmess', __slot: 0 },
  },
) => {
  const harness = createHarness({ proxies })
  harness.setProxies(proxies)
  harness.Plugin.ExperienceEnabled = true
  harness.Plugin.ExperienceSlowMs = '800'
  const { runtime, state } = harness.internals
  runtime.loaded = true
  runtime.injected = true
  runtime.testPort = 20124
  runtime.prefix = 'dao'
  runtime.requireAuth = true
  runtime.authPass = 'test-pass'
  const leaves = Object.entries(proxies).filter(([, proxy]) => !Array.isArray(proxy?.all))
  runtime.slots = Object.fromEntries(leaves.map(([tag], index) => [tag, index]))
  runtime.slotNodes = Object.fromEntries(leaves.map(([tag], index) => [index, tag]))
  runtime.slotDomains = { 0: [] }
  runtime.directInjected = true
  runtime.directUserAvailable = true
  runtime.directDomains = []
  state.experience = {}
  state.overrides = {}
  return harness
}

const directEntryOf = (domain, now = Date.now()) => ({
  domain,
  status: 'active',
  mode: 'direct',
  chosen: 'direct',
  metric: 'Quality',
  scope: {},
  directEvidence: { class: 'ok', status: 200, at: now, expiresAt: now + 86400000 },
  expiresAt: now + 86400000,
})

test('handleExperienceReport：直连实际体验慢 → 暂停直连并清空直连映射', async () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  const now = Date.now()
  state.domains = { 'slow.example.com': directEntryOf('slow.example.com', now) }
  runtime.directDomains = ['slow.example.com']
  try {
    const result = await internals.handleExperienceReport({
      domain: 'slow.example.com',
      nav: { ttfbMs: 1500, loadMs: 4000 },
    })
    assert.equal(result.ok, true)
    assert.equal(result.action, 'demoted')
    const entry = state.domains['slow.example.com']
    assert.equal(entry.mode, 'proxy')
    assert.equal(entry.chosen, null)
    assert.equal(entry.status, 'pending')
    assert.ok(state.experience['slow.example.com'].blockDirectUntil > now)
    assert.ok(!runtime.directDomains.includes('slow.example.com'))
    assert.ok(!internals.buildDirectContent().includes('slow.example.com'))
  } finally {
    closeTimers()
  }
})

test('handleExperienceReport：直连体验正常时保留映射', async () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  state.domains = { 'fast.example.com': directEntryOf('fast.example.com') }
  runtime.directDomains = ['fast.example.com']
  try {
    const result = await internals.handleExperienceReport({
      domain: 'fast.example.com',
      nav: { ttfbMs: 100, loadMs: 500 },
    })
    assert.equal(result.ok, true)
    assert.equal(result.action, 'recorded')
    assert.equal(state.domains['fast.example.com'].mode, 'direct')
    assert.ok(runtime.directDomains.includes('fast.example.com'))
    assert.equal(state.experience['fast.example.com'].ttfbMs, 100)
    assert.equal(Number(state.experience['fast.example.com'].blockDirectUntil) || 0, 0)
  } finally {
    closeTimers()
  }
})

test('setDomainOverride：强制代理撤销直连，强制直连写入手动直连证据', () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  state.domains = { 'slow.example.com': directEntryOf('slow.example.com') }
  runtime.directDomains = ['slow.example.com']
  try {
    const proxyResult = internals.setDomainOverride('slow.example.com', 'proxy')
    assert.equal(proxyResult.ok, true)
    assert.equal(state.overrides['slow.example.com'], 'proxy')
    assert.equal(state.domains['slow.example.com'].mode, 'proxy')
    assert.equal(state.domains['slow.example.com'].chosen, null)
    assert.ok(!runtime.directDomains.includes('slow.example.com'))
    assert.ok(!internals.buildDirectContent().includes('slow.example.com'))

    const directResult = internals.setDomainOverride('force.example.com', 'direct')
    assert.equal(directResult.ok, true)
    assert.equal(state.overrides['force.example.com'], 'direct')
    assert.equal(state.domains['force.example.com'].mode, 'direct')
    assert.equal(state.domains['force.example.com'].chosen, 'direct')
    assert.equal(state.domains['force.example.com'].directEvidence.source, 'manual_override')
    assert.ok(runtime.directDomains.includes('force.example.com'))
    assert.ok(internals.buildDirectContent().includes('force.example.com'))

    internals.setDomainOverride('force.example.com', 'auto')
    assert.equal(state.overrides['force.example.com'], undefined)
  } finally {
    closeTimers()
  }
})

test('experienceRequestHandler：鉴权、上报与状态查询', async () => {
  const { internals, closeTimers } = experienceHarness()
  const makeRes = () => ({
    code: 0,
    headers: null,
    body: '',
    end(code, headers, body) {
      this.code = code
      this.headers = headers
      this.body = body
    },
  })
  const reportBody = Buffer.from(
    JSON.stringify({ domain: 'exp.example.com', nav: { ttfbMs: 120, loadMs: 700 }, resources: { count: 3, bytes: 1000 } }),
  ).toString('base64')
  try {
    const unauthorized = makeRes()
    await internals.experienceRequestHandler(
      { method: 'POST', url: '/report', headers: {}, body: reportBody },
      unauthorized,
    )
    assert.equal(unauthorized.code, 401)

    const preflight = makeRes()
    await internals.experienceRequestHandler({ method: 'OPTIONS', url: '/report', headers: {} }, preflight)
    assert.equal(preflight.code, 204)

    const report = makeRes()
    await internals.experienceRequestHandler(
      {
        method: 'POST',
        url: '/report',
        headers: { 'x-dao-token': 'dao-experience-v1' },
        body: reportBody,
      },
      report,
    )
    assert.equal(report.code, 200)
    const reportJson = JSON.parse(report.body)
    assert.equal(reportJson.ok, true)
    assert.equal(reportJson.experience.ttfbMs, 120)

    const stateRes = makeRes()
    await internals.experienceRequestHandler(
      {
        method: 'GET',
        url: '/state?domain=exp.example.com',
        headers: { 'x-dao-token': 'dao-experience-v1' },
      },
      stateRes,
    )
    assert.equal(stateRes.code, 200)
    assert.equal(JSON.parse(stateRes.body).domain, 'exp.example.com')
  } finally {
    closeTimers()
  }
})

test('experienceRequestHandler：/page 批量返回分配节点、映射状态与实际链路', async () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  runtime.coreRunning = true
  runtime.testInboundTag = 'dao-test-in'
  const now = Date.now()
  state.domains = {
    'mapped.example.com': {
      domain: 'mapped.example.com',
      status: 'active',
      mode: 'proxy',
      chosen: 'A',
      scope: { outbound: '🚀 节点选择' },
      expiresAt: now + 60000,
    },
    'direct.example.com': directEntryOf('direct.example.com', now),
    'unavailable.example.com': {
      domain: 'unavailable.example.com',
      status: 'unavailable',
      mode: 'proxy',
      chosen: null,
      unavailableReason: 'root-probe-ambiguous',
      reason: '根路径探测 403/401，无法判定节点是否可用',
    },
  }
  runtime.slotDomains = { 0: ['mapped.example.com'] }
  runtime.directDomains = ['direct.example.com']
  runtime.fallbackDomains = { 0: ['pending.example.com'] }
  runtime.recentRoutes.set('history.example.com', {
    route: 'proxy',
    chain: 'C',
    chains: ['C', '🚀 节点选择'],
    rule: 'domain_suffix=history.example.com => route(🚀 节点选择)',
    network: 'udp',
    at: now,
  })
  state.experience['expfallback.example.com'] = {
    at: now,
    route: 'proxy',
    actualRoute: 'proxy',
    actualChain: 'D',
    actualRule: 'rule_set=GeoIP => route(🚀 节点选择)',
    ttfbMs: 100,
    loadMs: 200,
  }
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/connections')) {
      return {
        ok: true,
        json: async () => ({
          connections: [
            {
              id: 'c1',
              metadata: { host: 'mapped.example.com', network: 'tcp' },
              chains: ['A', '🚀 节点选择'],
              rule: 'rule_set=dao-rs-0 => route(A)',
              start: '2026-12-06T07:00:00+08:00',
            },
            {
              id: 'c2',
              metadata: { host: 'unknown.example.com', network: 'udp' },
              chains: ['B', '🎈 自动选择', '🚀 节点选择'],
              rule: 'rule_set=GeoLocation-!CN => route(🚀 节点选择)',
              start: '2026-12-06T07:00:01+08:00',
            },
            {
              id: 'probe-1',
              metadata: { host: 'mapped.example.com', network: 'tcp', type: 'mixed/dao-test-in' },
              chains: ['B'],
              rule: 'auth_user=daou1 => route(B)',
              start: '2026-12-06T07:00:02+08:00',
            },
          ],
        }),
      }
    }
    return { ok: true, json: async () => ({}) }
  }
  const makeRes = () => ({
    code: 0,
    body: '',
    end(code, headers, body) {
      this.code = code
      this.body = body
    },
  })
  try {
    const res = makeRes()
    await internals.experienceRequestHandler(
      {
        method: 'GET',
        url: '/page?domains=mapped.example.com,direct.example.com,unavailable.example.com,unknown.example.com,pending.example.com,history.example.com,expfallback.example.com',
        headers: { 'x-dao-token': 'dao-experience-v1' },
      },
      res,
    )
    assert.equal(res.code, 200)
    const json = JSON.parse(res.body)
    assert.equal(json.ok, true)
    assert.equal(json.domains.length, 7)
    const byDomain = Object.fromEntries(json.domains.map((item) => [item.domain, item]))
    assert.equal(byDomain['mapped.example.com'].assigned, 'A')
    assert.equal(byDomain['mapped.example.com'].mapping, 'node')
    assert.equal(byDomain['mapped.example.com'].actual.chain, 'A')
    assert.equal(byDomain['mapped.example.com'].actual.live, true)
    assert.equal(byDomain['mapped.example.com'].actual.source, 'live')
    assert.equal(byDomain['direct.example.com'].assigned, 'direct')
    assert.equal(byDomain['direct.example.com'].mapping, 'direct')
    assert.equal(byDomain['unavailable.example.com'].status, 'unavailable')
    assert.equal(byDomain['unavailable.example.com'].assigned, null)
    assert.equal(byDomain['unavailable.example.com'].mapping, 'none')
    assert.equal(byDomain['pending.example.com'].mapping, 'fallback')
    assert.equal(byDomain['unknown.example.com'].actual.chain, 'B')
    assert.equal(byDomain['unknown.example.com'].actual.network, 'udp')
    assert.equal(byDomain['unknown.example.com'].mapping, 'none')
    assert.equal(byDomain['history.example.com'].actual.chain, 'C', '连接关闭后应回退到 recentRoutes')
    assert.equal(byDomain['history.example.com'].actual.live, false)
    assert.equal(byDomain['history.example.com'].actual.source, 'recent')
    assert.equal(byDomain['history.example.com'].actual.network, 'udp')
    assert.equal(byDomain['expfallback.example.com'].actual.chain, 'D', '没有实时/历史链路时回退到体验上报')
    assert.equal(byDomain['expfallback.example.com'].actual.live, false)
    assert.equal(byDomain['expfallback.example.com'].actual.source, 'experience')
  } finally {
    globalThis.fetch = realFetch
    closeTimers()
  }
})

test('experienceRequestHandler：/page 拒绝空参数并限制 100 个域名', async () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime } = internals
  runtime.coreRunning = true
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: false, json: async () => ({}) })
  const makeRes = () => ({
    code: 0,
    body: '',
    end(code, headers, body) {
      this.code = code
      this.body = body
    },
  })
  try {
    const empty = makeRes()
    await internals.experienceRequestHandler(
      { method: 'GET', url: '/page?domains=', headers: { 'x-dao-token': 'dao-experience-v1' } },
      empty,
    )
    assert.equal(empty.code, 400)

    const domains = Array.from({ length: 101 }, (_, index) => `d${index}.example.com`).join(',')
    const many = makeRes()
    await internals.experienceRequestHandler(
      { method: 'GET', url: `/page?domains=${domains}`, headers: { 'x-dao-token': 'dao-experience-v1' } },
      many,
    )
    assert.equal(many.code, 200)
    assert.equal(JSON.parse(many.body).domains.length, 100)
  } finally {
    globalThis.fetch = realFetch
    closeTimers()
  }
})

test('recordActualRoute：同一链路刷新时间戳，链路变化时替换最近实际连接', () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  state.domains['route.example.com'] = { domain: 'route.example.com' }
  const conn = {
    metadata: { host: 'route.example.com', network: 'tcp' },
    chains: ['A', '🚀 节点选择'],
    rule: 'rule_set=dao-rs-0 => route(A)',
  }
  try {
    internals.recordActualRoute('route.example.com', conn, 1000)
    assert.equal(state.domains['route.example.com'].lastRoute.chain, 'A')
    assert.equal(state.domains['route.example.com'].lastRoute.at, 1000)
    internals.recordActualRoute('route.example.com', conn, 2000)
    assert.equal(state.domains['route.example.com'].lastRoute.at, 2000, '同一链路应刷新时间戳')
    assert.equal(runtime.recentRoutes.get('route.example.com').at, 2000)
    const next = { ...conn, chains: ['B', '🚀 节点选择'] }
    internals.recordActualRoute('route.example.com', next, 3000)
    assert.equal(state.domains['route.example.com'].lastRoute.chain, 'B')
    assert.equal(state.domains['route.example.com'].lastRoute.at, 3000)
  } finally {
    closeTimers()
  }
})

test('handleExperienceReport：按实际连接链路归因，旧代理连接的慢体验不撤销直连映射', async () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  runtime.coreRunning = true
  state.domains = { 'stale.example.com': directEntryOf('stale.example.com') }
  runtime.directDomains = ['stale.example.com']
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/connections')) {
      return {
        ok: true,
        json: async () => ({
          connections: [
            {
              id: 'c1',
              metadata: { host: 'stale.example.com' },
              chains: ['🇯🇵 JP日本-1', '🚀 节点选择'],
              rule: 'domain_suffix=stale.example.com => route(🚀 节点选择)',
              start: '2026-12-06T02:29:22+08:00',
            },
          ],
        }),
      }
    }
    return { ok: true, json: async () => ({}) }
  }
  try {
    const result = await internals.handleExperienceReport({
      domain: 'stale.example.com',
      nav: { ttfbMs: 5000, loadMs: 8000 },
    })
    assert.equal(result.ok, true)
    assert.equal(state.domains['stale.example.com'].mode, 'direct', '旧代理连接不能把慢体验算到直连上')
    assert.equal(state.experience['stale.example.com'].actualRoute, 'proxy')
    assert.equal(state.experience['stale.example.com'].route, 'proxy')
    assert.ok(!state.experience['stale.example.com'].blockDirectUntil)
  } finally {
    globalThis.fetch = realFetch
    closeTimers()
  }
})

// ---------------------------------------------------------------------------
// v2.5.0 真实资源路径 / extension_real / 资源域证据
// ---------------------------------------------------------------------------

test('sanitizeProbeUrl：允许 yt3 头像式长 ID，拒绝 query、跨 host、根路径和未观测 token', () => {
  const { internals, closeTimers } = createHarness()
  try {
    const avatar = 'https://yt3.ggpht.com/20M8440sJbNauZZ6LHG6qYkYwDbJdric4B4yDwTjmQz11YmjN1syNHRqIGbJmnxrPNJ99j-8=s68-c-k-c0x00ffffff-no-rj'
    assert.equal(internals.sanitizeProbeUrl(avatar, 'yt3.ggpht.com', 'img', 200), avatar)
    const thumb = 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg'
    assert.equal(internals.sanitizeProbeUrl(thumb, 'i.ytimg.com', 'img', 0), thumb)
    assert.equal(internals.sanitizeProbeUrl(`${thumb}?token=1`, 'i.ytimg.com', 'img', 200), '')
    assert.equal(internals.sanitizeProbeUrl(thumb, 'evil.example.com', 'img', 200), '')
    assert.equal(internals.sanitizeProbeUrl('https://i.ytimg.com/', 'i.ytimg.com', 'img', 200), '')
    assert.equal(
      internals.sanitizeProbeUrl(
        'https://cdn.example.com/a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6',
        'cdn.example.com',
        'fetch',
        0,
      ),
      '',
    )
  } finally {
    closeTimers()
  }
})

test('resolveTestUrl：资源域只用真实路径，主文档根路径优先、第二轮才用真实路径', () => {
  const { internals, closeTimers } = createHarness()
  try {
    const settings = internals.readConfig()
    settings.realPathProbe = true
    settings.probeUrlMaxAgeMs = 7 * 24 * 60 * 60 * 1000
    const resource = {
      origin: 'resource',
      probeUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
      probeUrlAt: Date.now(),
      probeUrlFailStreak: 0,
      scope: { port: 443 },
    }
    assert.equal(internals.resolveTestUrl('i.ytimg.com', resource, settings, 1).kind, 'real')
    assert.deepEqual(internals.resolveTestUrl('i.ytimg.com', { ...resource, probeUrl: '' }, settings, 1), {
      url: '',
      kind: 'missing',
    })
    const main = {
      origin: 'main',
      probeUrl: 'https://example.com/article',
      probeUrlAt: Date.now(),
      probeUrlFailStreak: 0,
      scope: { port: 443 },
    }
    assert.equal(internals.resolveTestUrl('example.com', main, settings, 1).kind, 'root')
    assert.equal(internals.resolveTestUrl('example.com', main, settings, 2).kind, 'real')
  } finally {
    closeTimers()
  }
})

test('deriveResourceConsensus：只接受域名级共识，单条 4xx 不写证据', () => {
  const { internals, closeTimers } = createHarness()
  try {
    const okHigh = internals.deriveResourceConsensus(
      { requests: 3, cached: 0, failedNetwork: 0, statuses: { 200: 3 } },
      'pinned',
    )
    assert.equal(okHigh.class, 'ok')
    assert.equal(okHigh.confidence, 'high')
    assert.equal(okHigh.source, 'extension_real')
    const okSingle = internals.deriveResourceConsensus(
      { requests: 1, cached: 0, failedNetwork: 0, statuses: { 200: 1 } },
      'single',
    )
    assert.equal(okSingle.class, 'ok')
    assert.equal(okSingle.confidence, 'medium')
    const okConsensus = internals.deriveResourceConsensus(
      { requests: 3, cached: 0, failedNetwork: 0, statuses: { 200: 3 } },
      'consensus',
    )
    assert.equal(okConsensus.class, 'ok')
    assert.equal(okConsensus.confidence, 'medium')
    assert.equal(okConsensus.reason, 'real_resource_ok_consensus')
    assert.equal(
      internals.deriveResourceConsensus(
        { requests: 2, cached: 0, failedNetwork: 0, statuses: { 200: 1, 403: 1 } },
        'consensus',
      ),
      null,
    )
    assert.equal(
      internals.deriveResourceConsensus(
        { requests: 2, cached: 0, failedNetwork: 0, statuses: { 404: 2 } },
        'consensus',
      ),
      null,
    )
    const blockedConsensus = internals.deriveResourceConsensus(
      { requests: 2, cached: 0, failedNetwork: 0, statuses: { 403: 2 } },
      'consensus',
    )
    assert.equal(blockedConsensus.class, 'blocked')
    assert.equal(blockedConsensus.confidence, 'medium')
    assert.equal(
      internals.deriveResourceConsensus(
        { requests: 1, cached: 0, failedNetwork: 0, statuses: { 404: 1 } },
        'single',
      ),
      null,
    )
    assert.equal(
      internals.deriveResourceConsensus(
        { requests: 2, cached: 0, failedNetwork: 0, statuses: { 200: 1, 403: 1 } },
        'pinned',
      ),
      null,
    )
    const blocked = internals.deriveResourceConsensus(
      { requests: 2, cached: 0, failedNetwork: 0, statuses: { 403: 2 } },
      'pinned',
    )
    assert.equal(blocked.class, 'blocked')
    assert.equal(blocked.confidence, 'high')
    const network = internals.deriveResourceConsensus(
      { requests: 2, cached: 0, failedNetwork: 2, statuses: {} },
      'pinned',
    )
    assert.equal(network.class, 'network_error')
    assert.equal(network.confidence, 'medium')
    assert.equal(
      internals.deriveResourceConsensus(
        { requests: 2, cached: 2, failedNetwork: 0, statuses: {} },
        'pinned',
      ),
      null,
    )
  } finally {
    closeTimers()
  }
})

test('rankRows：真实 TTFB 独立评分会惩罚真实慢的观测节点，未观测节点不被系统性扣分', () => {
  const { internals, closeTimers } = createHarness()
  try {
    const now = Date.now()
    const rows = [
      { node: 'A', delay: 100, speedKbps: 1000, failureClass: 'ok', availabilityOk: true },
      { node: 'B', delay: 120, speedKbps: 900, failureClass: 'ok', availabilityOk: true },
    ]
    const ranked = internals.rankRows('Balanced', rows, {
      experienceWeight: 0.5,
      realTtfb: {
        A: { p50Ms: 800, n: 3, lastAt: now },
      },
    })
    assert.equal(ranked[0].node, 'B', 'A 的真实 TTFB 很慢，应被降权')
    assert.ok(Number.isFinite(ranked[0].rankScore))
    const off = internals.rankRows('Balanced', rows, { experienceWeight: 0 })
    assert.ok(off.every((row) => Number.isFinite(row.rankScore)))
  } finally {
    closeTimers()
  }
})

test('mergeRows + computeFeasible：extension_real ok 可以覆盖本轮根路径失败', () => {
  const { internals, closeTimers } = createHarness()
  try {
    const now = Date.now()
    const evidence = {
      A: internals.makeEvidence('ok', 'high', 'extension_real', 200, 'real_page_ok', now),
    }
    const rows = internals.mergeRows(
      [
        {
          node: 'A',
          failureClass: 'not_found',
          confidence: 'medium',
          source: 'root_probe',
          status: 404,
          availabilityOk: false,
          bytes: 0,
          error: 'HTTP 404',
          at: now,
        },
      ],
      [{ node: 'A', latencyOk: true, delay: 120, failureClass: 'reachable', at: now }],
      new Map(),
      'Balanced',
      { evidence },
    )
    assert.equal(rows[0].failureClass, 'ok')
    assert.equal(rows[0].availabilityOk, true)
    const result = internals.computeFeasible({
      rows,
      evidence,
      candidates: ['A'],
      metric: 'Balanced',
      incumbent: null,
      previous: null,
      realTtfb: {},
      experienceWeight: 0,
      testUrlKind: 'root',
    })
    assert.equal(result.best?.node, 'A')
    assert.equal(result.counts.ok, 1)
  } finally {
    closeTimers()
  }
})

test('handleExperienceReport：主文档 2xx 写入 extension_real 并记录真实 TTFB', async () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  runtime.coreRunning = true
  runtime.injected = true
  const now = Date.now()
  state.domains['real.example.com'] = {
    domain: 'real.example.com',
    status: 'active',
    chosen: 'A',
    mode: 'proxy',
    scope: {
      kind: 'rule',
      rule: 'domain_suffix=real.example.com => route(🚀 节点选择)',
      outbound: '🚀 节点选择',
      port: 443,
      network: 'tcp',
      fingerprint: 'x',
    },
    candidates: ['A'],
    fingerprint: 'x',
    nodeAvailability: {},
    results: [],
    feasible: [],
    availability: null,
    expiresAt: now + 60 * 1000,
    createdAt: now,
    updatedAt: now,
    lastSeenAt: now,
    origin: 'main',
    realTtfb: {},
    probeUrl: '',
    probeUrlAt: 0,
    probeUrlFailStreak: 0,
  }
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/connections')) {
      return {
        ok: true,
        json: async () => ({
          connections: [
            {
              metadata: { host: 'real.example.com' },
              chains: ['A', '🚀 节点选择'],
              rule: 'domain_suffix=real.example.com => route(🚀 节点选择)',
              start: new Date().toISOString(),
            },
          ],
        }),
      }
    }
    return { ok: true, json: async () => ({}) }
  }
  try {
    const result = await internals.handleExperienceReport({
      domain: 'real.example.com',
      url: 'https://real.example.com/page',
      nav: { ttfbMs: 150, loadMs: 500, startAt: Date.now() - 1000, status: 200, failed: false },
      resources: { count: 0, bytes: 0, hosts: [] },
      net: { v: 1, mainFrame: { status: 200, failed: false, ttfbMs: 140 }, hosts: [] },
    })
    assert.equal(result.ok, true)
    const entry = state.domains['real.example.com']
    assert.equal(entry.nodeAvailability.A.class, 'ok')
    assert.equal(entry.nodeAvailability.A.source, 'extension_real')
    assert.ok(entry.realTtfb.A.p50Ms > 0)
    assert.equal(entry.verification.source, 'extension_real')
  } finally {
    globalThis.fetch = realFetch
    closeTimers()
  }
})

test('handleExperienceReport：资源域 onboarding 并写入单条真实 2xx 证据', async () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  runtime.coreRunning = true
  runtime.injected = true
  runtime.disposed = true // 只验证入库，不让 pump 真的探测
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/connections')) {
      return {
        ok: true,
        json: async () => ({
          connections: [
            {
              metadata: { host: 'i.ytimg.com', destinationPort: 443, network: 'tcp' },
              chains: ['A', '🚀 节点选择'],
              rule: 'rule_set=youtube-geosite.json => route(🚀 节点选择)',
              start: new Date().toISOString(),
            },
          ],
        }),
      }
    }
    return { ok: true, json: async () => ({}) }
  }
  try {
    const result = await internals.handleExperienceReport({
      domain: 'www.youtube.com',
      url: 'https://www.youtube.com/watch',
      nav: { ttfbMs: 100, startAt: Date.now() - 1000, status: 200 },
      resources: {
        count: 1,
        bytes: 76354,
        maxMs: 80,
        hosts: [
          {
            host: 'i.ytimg.com',
            count: 1,
            bytes: 76354,
            maxTtfbMs: 66,
            maxMs: 80,
            sampleUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
            sampleType: 'img',
            sampleStatus: 0,
          },
        ],
      },
      net: {
        v: 1,
        mainFrame: { status: 200, failed: false, ttfbMs: 90 },
        hosts: [
          {
            host: 'i.ytimg.com',
            requests: 1,
            completed: 1,
            failed: 0,
            cached: 0,
            failedNetwork: 0,
            statuses: { 200: 1 },
            ttfbP50Ms: 66,
            sampleUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
            sampleType: 'img',
            sampleStatus: 200,
          },
        ],
      },
    })
    assert.equal(result.ok, true)
    const entry = state.domains['i.ytimg.com']
    assert.ok(entry, '资源域应被纳管')
    assert.equal(entry.origin, 'resource')
    assert.equal(entry.probeUrl, 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg')
    assert.equal(entry.nodeAvailability.A.class, 'ok')
    assert.equal(entry.nodeAvailability.A.source, 'extension_real')
    assert.equal(state.experience['i.ytimg.com'].sampleUrl, entry.probeUrl)
  } finally {
    globalThis.fetch = realFetch
    closeTimers()
  }
})

test('handleExperienceReport：多请求资源域按域名级共识写入真实证据', async () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  runtime.coreRunning = true
  runtime.injected = true
  runtime.disposed = true // 只验证入库，不让 pump 真的探测
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/connections')) {
      return {
        ok: true,
        json: async () => ({
          connections: [
            {
              metadata: { host: 'hv-h.phncdn.com', destinationPort: 443, network: 'tcp' },
              chains: ['A', '🚀 节点选择'],
              rule: 'rule_set=geolocation-!cn.json => route(🚀 节点选择)',
              start: new Date().toISOString(),
            },
          ],
        }),
      }
    }
    return { ok: true, json: async () => ({}) }
  }
  try {
    const result = await internals.handleExperienceReport({
      domain: 'cn.pornhub.com',
      url: 'https://cn.pornhub.com/view_video.php?viewkey=test',
      nav: { ttfbMs: 100, startAt: Date.now() - 1000, status: 200 },
      resources: {
        count: 3,
        bytes: 90000,
        maxMs: 120,
        hosts: [
          {
            host: 'hv-h.phncdn.com',
            count: 3,
            bytes: 90000,
            maxTtfbMs: 100,
            maxMs: 120,
            sampleUrl: 'https://hv-h.phncdn.com/hls/abc/master.m3u8',
            sampleType: 'xmlhttprequest',
            sampleStatus: 200,
          },
        ],
      },
      net: {
        v: 1,
        mainFrame: { status: 200, failed: false, ttfbMs: 90 },
        hosts: [
          {
            host: 'hv-h.phncdn.com',
            requests: 3,
            completed: 3,
            failed: 0,
            cached: 0,
            failedNetwork: 0,
            statuses: { 200: 3 },
            ttfbP50Ms: 100,
            sampleUrl: 'https://hv-h.phncdn.com/hls/abc/master.m3u8',
            sampleType: 'xmlhttprequest',
            sampleStatus: 200,
          },
        ],
      },
    })
    assert.equal(result.ok, true)
    const entry = state.domains['hv-h.phncdn.com']
    assert.ok(entry, '资源域应被纳管')
    assert.equal(entry.origin, 'resource')
    assert.equal(entry.nodeAvailability.A.class, 'ok')
    assert.equal(entry.nodeAvailability.A.confidence, 'medium')
    assert.equal(entry.nodeAvailability.A.source, 'extension_real')
    assert.equal(entry.nodeAvailability.A.reason, 'real_resource_ok_consensus')
    assert.ok(entry.realTtfb.A.p50Ms > 0)
  } finally {
    globalThis.fetch = realFetch
    closeTimers()
  }
})

test('classifyResult：real_path_probe 的 404 是路径无效，2xx 是 ok high', () => {
  const { internals, closeTimers } = createHarness()
  try {
    const invalid = internals.classifyResult({ source: 'real_path_probe', status: 404 })
    assert.equal(invalid.failureClass, 'probe_path_invalid')
    assert.equal(invalid.confidence, 'low')
    const ok = internals.classifyResult({ source: 'real_path_probe', status: 200 })
    assert.equal(ok.failureClass, 'ok')
    assert.equal(ok.confidence, 'high')
    const blocked403 = internals.classifyResult({ source: 'real_path_probe', status: 403 })
    assert.equal(blocked403.failureClass, 'ambiguous')
    assert.equal(blocked403.confidence, 'low')
    const upgraded = internals.upgradeControlledBlock(
      internals.makeEvidence('ambiguous', 'low', 'real_path_probe', 403, 'real', Date.now()),
      true,
    )
    assert.equal(upgraded.class, 'ambiguous', '真实路径 403 不应被受控对照升级为 blocked')
  } finally {
    closeTimers()
  }
})

test('computeFeasible：资源域只探测部分候选时，全 probe_path_invalid 仍给出 probe-path-invalid', () => {
  const { internals, closeTimers } = createHarness()
  try {
    const now = Date.now()
    const evidence = {
      A: internals.makeEvidence('probe_path_invalid', 'low', 'real_path_probe', 404, 'real_path_invalid', now),
      B: internals.makeEvidence('probe_path_invalid', 'low', 'real_path_probe', 404, 'real_path_invalid', now),
    }
    const result = internals.computeFeasible({
      rows: [],
      evidence,
      candidates: ['A', 'B', 'C'],
      probeCandidates: ['A', 'B'],
      metric: 'Balanced',
      incumbent: null,
      previous: null,
      realTtfb: {},
      experienceWeight: 0,
      testUrlKind: 'real',
    })
    assert.equal(result.best, null)
    assert.equal(result.emptyReason, 'probe-path-invalid')
  } finally {
    closeTimers()
  }
})

test('sanitizeProbeUrl：百分号编码的 auth/token 路径不能绕过', () => {
  const { internals, closeTimers } = createHarness()
  try {
    assert.equal(
      internals.sanitizeProbeUrl(
        'https://cdn.example.com/%74oken/app.js',
        'cdn.example.com',
        'script',
        200,
      ),
      '',
    )
    assert.equal(
      internals.sanitizeProbeUrl(
        'https://cdn.example.com/assets/%73ession/app.js',
        'cdn.example.com',
        'script',
        200,
      ),
      '',
    )
  } finally {
    closeTimers()
  }
})

test('handleExperienceReport：主文档来自缓存时不写 extension_real 证据', async () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  runtime.coreRunning = true
  runtime.injected = true
  const now = Date.now()
  state.domains['cache.example.com'] = {
    domain: 'cache.example.com',
    status: 'active',
    chosen: 'A',
    mode: 'proxy',
    scope: {
      kind: 'rule',
      rule: 'domain_suffix=cache.example.com => route(🚀 节点选择)',
      outbound: '🚀 节点选择',
      port: 443,
      network: 'tcp',
      fingerprint: 'x',
    },
    candidates: ['A'],
    fingerprint: 'x',
    nodeAvailability: {},
    results: [],
    feasible: [],
    availability: null,
    expiresAt: now + 60 * 1000,
    createdAt: now,
    updatedAt: now,
    lastSeenAt: now,
    origin: 'main',
    realTtfb: {},
    probeUrl: '',
    probeUrlAt: 0,
    probeUrlFailStreak: 0,
  }
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/connections')) {
      return {
        ok: true,
        json: async () => ({
          connections: [
            {
              metadata: { host: 'cache.example.com' },
              chains: ['A', '🚀 节点选择'],
              rule: 'domain_suffix=cache.example.com => route(🚀 节点选择)',
              start: new Date().toISOString(),
            },
          ],
        }),
      }
    }
    return { ok: true, json: async () => ({}) }
  }
  try {
    const result = await internals.handleExperienceReport({
      domain: 'cache.example.com',
      url: 'https://cache.example.com/page',
      nav: { ttfbMs: 1, loadMs: 2, startAt: Date.now() - 1000, status: 200 },
      resources: { count: 0, bytes: 0, hosts: [] },
      net: {
        v: 1,
        mainFrame: { status: 200, failed: false, ttfbMs: 1, fromCache: true },
        hosts: [],
      },
    })
    assert.equal(result.ok, true)
    const entry = state.domains['cache.example.com']
    assert.equal(entry.nodeAvailability.A, undefined, '缓存主文档不能写 ok 证据')
    assert.equal(entry.realTtfb.A, undefined, '缓存主文档不能写真实 TTFB')
  } finally {
    globalThis.fetch = realFetch
    closeTimers()
  }
})

test('onboardResourceHost：没有真实资源 URL 时不占预算、不建条目', () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  runtime.disposed = true
  state.domains = {}
  state.resourceBudget = { hourStart: 0, onboarded: 0 }
  const settings = internals.readConfig()
  const hostExp = {}
  const entry = internals.onboardResourceHost(
    'cdn.example.com',
    {
      sampleUrl: '',
      sampleType: '',
      sampleStatus: 0,
      count: 1,
      bytes: 0,
      maxTtfb: 0,
      maxMs: 0,
      firstAt: Date.now(),
      hostExp,
    },
    {
      route: 'proxy',
      chain: 'A',
      chains: ['A', '🚀 节点选择'],
      rule: 'rule_set=test => route(🚀 节点选择)',
      source: 'live',
      network: 'tcp',
    },
    settings,
    Date.now(),
  )
  try {
    assert.equal(entry, null)
    assert.equal(state.domains['cdn.example.com'], undefined)
    assert.equal(state.resourceBudget.onboarded, 0)
    assert.equal(hostExp.pendingOnboard.reason, 'missing-probe-url')
  } finally {
    closeTimers()
  }
})

test('sanitizeProbeUrl/probeUrlFresh：generate_204 不作为真实资源路径', () => {
  const { internals, closeTimers } = createHarness()
  try {
    assert.equal(
      internals.sanitizeProbeUrl(
        'https://i.ytimg.com/generate_204',
        'i.ytimg.com',
        'link',
        200,
      ),
      '',
    )
    const settings = internals.readConfig()
    settings.realPathProbe = true
    settings.probeUrlMaxAgeMs = 7 * 24 * 60 * 60 * 1000
    assert.equal(
      internals.probeUrlFresh(
        {
          probeUrl: 'https://i.ytimg.com/generate_204',
          probeUrlAt: Date.now(),
          probeUrlFailStreak: 0,
        },
        settings,
      ),
      '',
    )
  } finally {
    closeTimers()
  }
})

test('classifyResult：real_path_probe 的 204 是可用的中等证据', () => {
  const { internals, closeTimers } = createHarness()
  try {
    const result = internals.classifyResult({ source: 'real_path_probe', status: 204 })
    assert.equal(result.failureClass, 'ok')
    assert.equal(result.confidence, 'medium')
  } finally {
    closeTimers()
  }
})

// ---------------------------------------------------------------------------
// v2.5.3 视频 CDN 证据链：470 归类、多数 2xx 共识、纳管回填真实证据
// ---------------------------------------------------------------------------

test('classifyResult：real_path_probe 的 470/412/416 归为 ambiguous，而不是 unknown', () => {
  const { internals, closeTimers } = createHarness()
  try {
    for (const status of [412, 416, 418, 470]) {
      const result = internals.classifyResult({ source: 'real_path_probe', status })
      assert.equal(result.failureClass, 'ambiguous', `HTTP ${status}`)
      assert.equal(result.confidence, 'low')
      assert.equal(result.reason, 'real_path_rejected')
    }
    // 已知的具体分类不能被兜底覆盖
    assert.equal(internals.classifyResult({ source: 'real_path_probe', status: 404 }).failureClass, 'probe_path_invalid')
    assert.equal(internals.classifyResult({ source: 'real_path_probe', status: 403 }).failureClass, 'ambiguous')
  } finally {
    closeTimers()
  }
})

test('deriveResourceConsensus：视频分片混有 404/416/5xx 时按 2xx 多数形成共识', () => {
  const { internals, closeTimers } = createHarness()
  try {
    const mixedPath = internals.deriveResourceConsensus(
      { requests: 12, cached: 0, failedNetwork: 0, statuses: { 206: 10, 404: 1, 416: 1 } },
      'consensus',
    )
    assert.equal(mixedPath.class, 'ok')
    assert.equal(mixedPath.confidence, 'medium')
    assert.equal(mixedPath.reason, 'real_resource_ok_consensus')

    const mixedServer = internals.deriveResourceConsensus(
      { requests: 5, cached: 0, failedNetwork: 0, statuses: { 200: 3, 503: 1, 403: 1 } },
      'consensus',
    )
    assert.equal(mixedServer.class, 'ok')

    const minorityOk = internals.deriveResourceConsensus(
      { requests: 4, cached: 0, failedNetwork: 0, statuses: { 200: 2, 403: 2 } },
      'consensus',
    )
    assert.equal(minorityOk, null)

    const pinnedMixed = internals.deriveResourceConsensus(
      { requests: 6, cached: 0, failedNetwork: 0, statuses: { 206: 5, 404: 1 } },
      'pinned',
    )
    assert.equal(pinnedMixed.class, 'ok')
    assert.equal(pinnedMixed.confidence, 'high')
  } finally {
    closeTimers()
  }
})

test('onboardResourceHost：长尾纳管时回填 experience 里的真实 2xx 证据', () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  runtime.disposed = true // 只验证纳管与证据入库，不让 pump 真的探测
  state.domains = {}
  state.resourceBudget = { hourStart: 0, onboarded: 0 }
  const now = Date.now()
  const hostExp = {
    resource: true,
    at: now - 60 * 1000,
    firstAt: now - 60 * 1000,
    routeAt: now - 60 * 1000,
    actualChain: 'A',
    actualSource: 'live',
    lastRequestAt: now - 60 * 1000,
    webRequests: 2,
    webFailed: 0,
    webCached: 0,
    webStatuses: { 200: 2 },
    sampleUrl: 'https://cdn.example.com/hls/master.m3u8',
    sampleType: 'xmlhttprequest',
    sampleStatus: 200,
    sampleTtfbMs: 120,
    ttfbP50Ms: 100,
    ttfbMs: 180,
  }
  try {
    const entry = internals.onboardResourceHost(
      'cdn.example.com',
      {
        sampleUrl: hostExp.sampleUrl,
        sampleType: hostExp.sampleType,
        sampleStatus: hostExp.sampleStatus,
        count: 2,
        bytes: 0,
        maxTtfb: hostExp.ttfbMs,
        maxMs: 200,
        firstAt: hostExp.at,
        hostExp,
      },
      {
        route: 'proxy',
        chain: 'A',
        chains: ['A', '🚀 节点选择'],
        rule: 'rule_set=test => route(🚀 节点选择)',
        source: 'recent',
        network: 'tcp',
      },
      internals.readConfig(),
      now,
    )
    assert.ok(entry, '资源域应被纳管')
    assert.equal(entry.origin, 'resource')
    assert.equal(entry.nodeAvailability.A.class, 'ok')
    assert.equal(entry.nodeAvailability.A.source, 'extension_real')
    assert.equal(entry.nodeAvailability.A.reason, 'real_resource_ok_consensus')
    assert.ok(entry.realTtfb.A.p50Ms > 0)
  } finally {
    closeTimers()
  }
})

test('computeJob：真实 200 证据 + 全候选被 CDN 470/超时拦截时仍选中实际节点', async () => {
  const proxies = {
    '🚀 节点选择': { type: 'selector', all: ['A', 'B'], now: 'A' },
    A: { type: 'vmess', __slot: 0 },
    B: { type: 'vmess', __slot: 1 },
  }
  const { internals, closeTimers, setProxies } = createHarness({
    proxies,
    download: async ({ url, node }) => {
      if (url.includes('gstatic.com')) return { status: 204 }
      // 浏览器经 A 真实加载过该 CDN，但服务端探测被反爬拦截：A 超时、B 返回 470
      if (node === 'A') return { status: 0, bytes: 0 }
      return { status: 470, bytes: 0 }
    },
  })
  setProxies(proxies)
  const { runtime, state } = internals
  runtime.loaded = true
  runtime.injected = true
  runtime.disposed = false
  runtime.stopRequested = false
  runtime.pumpRunning = true // 阻止 onboard 触发的自动 pump，测试里手动 await computeJob
  runtime.prefix = 'dao'
  runtime.requireAuth = true
  runtime.authPass = 'test-pass'
  runtime.testPort = 20124
  runtime.slots = { A: 0, B: 1 }
  runtime.slotNodes = { 0: 'A', 1: 'B' }
  runtime.slotDomains = {}
  runtime.fallbackDomains = {}
  state.paused = false
  state.domains = {}
  state.nodeHealth = {}
  state.nodeStats = {}
  state.resourceBudget = { hourStart: 0, onboarded: 0 }
  const now = Date.now()
  const hostExp = {
    resource: true,
    at: now - 60 * 1000,
    firstAt: now - 60 * 1000,
    routeAt: now - 60 * 1000,
    actualChain: 'A',
    actualSource: 'live',
    lastRequestAt: now - 60 * 1000,
    webRequests: 2,
    webFailed: 0,
    webCached: 0,
    webStatuses: { 200: 2 },
    sampleUrl: 'https://ev-h.phncdn.com/hls/abc/master.m3u8',
    sampleType: 'xmlhttprequest',
    sampleStatus: 200,
    ttfbP50Ms: 100,
  }
  try {
    const entry = internals.onboardResourceHost(
      'ev-h.phncdn.com',
      {
        sampleUrl: hostExp.sampleUrl,
        sampleType: hostExp.sampleType,
        sampleStatus: hostExp.sampleStatus,
        count: 2,
        bytes: 0,
        maxTtfb: 1200,
        maxMs: 1250,
        firstAt: hostExp.at,
        hostExp,
      },
      {
        route: 'proxy',
        chain: 'A',
        chains: ['A', '🚀 节点选择'],
        rule: 'rule_set=test => route(🚀 节点选择)',
        source: 'recent',
        network: 'tcp',
      },
      internals.readConfig(),
      now,
    )
    assert.ok(entry)
    assert.equal(entry.nodeAvailability.A.class, 'ok', '纳管时应回填真实 200 证据')
    runtime.queue.length = 0
    runtime.pumpRunning = false

    await internals.computeJob({
      domain: 'ev-h.phncdn.com',
      scope: entry.scope,
      force: true,
    })

    const computed = state.domains['ev-h.phncdn.com']
    assert.equal(computed.status, 'active')
    assert.equal(computed.chosen, 'A')
    assert.equal(computed.nodeAvailability.A.class, 'ok')
    assert.equal(computed.verification.class, 'ok')
    // 探测结果仍被保留为 ambiguous/unknown，但不能覆盖真实成功证据
    assert.notEqual(computed.nodeAvailability.B?.class, 'ok')
  } finally {
    runtime.queue.length = 0
    runtime.pumpRunning = false
    closeTimers()
  }
})

test('sweep：从 experience 回填已有资源域的真实证据并重新入队', async () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  const now = Date.now()
  runtime.loaded = true
  runtime.lastSweepAt = 0
  runtime.pumpRunning = true // 只验证入队，不实际探测
  state.paused = false
  state.domains = {
    'cdn.example.com': {
      domain: 'cdn.example.com',
      origin: 'resource',
      status: 'unavailable',
      reason: '证据不足，未找到可用节点',
      unavailableReason: 'insufficient-evidence',
      chosen: null,
      mode: 'proxy',
      scope: scopeOf('🚀 节点选择'),
      candidates: ['A'],
      nodeAvailability: {},
      retryAt: now + 60 * 60 * 1000,
    },
  }
  state.experience = {
    'cdn.example.com': {
      resource: true,
      at: now - 60 * 1000,
      firstAt: now - 60 * 1000,
      routeAt: now - 60 * 1000,
      actualChain: 'A',
      actualSource: 'live',
      lastRequestAt: now - 60 * 1000,
      webRequests: 3,
      webFailed: 0,
      webCached: 0,
      webStatuses: { 200: 3 },
      sampleUrl: 'https://cdn.example.com/hls/master.m3u8',
      sampleType: 'xmlhttprequest',
      sampleStatus: 200,
      ttfbP50Ms: 100,
    },
  }
  try {
    await internals.sweep()
    const entry = state.domains['cdn.example.com']
    assert.equal(entry.nodeAvailability.A.class, 'ok')
    assert.equal(entry.nodeAvailability.A.source, 'extension_real')
    // 先由连接创建、后来才出现在体验里的资源域：周期扫描要补齐资源域标记与真实路径
    assert.equal(entry.origin, 'resource')
    assert.equal(entry.probeUrl, 'https://cdn.example.com/hls/master.m3u8')
    assert.ok(entry.probeUrlAt > 0)
    assert.ok(runtime.queue.some((item) => item.domain === 'cdn.example.com'))
  } finally {
    runtime.queue.length = 0
    runtime.pumpRunning = false
    closeTimers()
  }
})

test('handleExperienceReport：同一导航的补报不重复累加代理慢计数', async () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  runtime.coreRunning = true
  runtime.injected = true
  runtime.disposed = true // 只验证状态更新，不让 enqueue 真的探测
  const now = Date.now()
  state.domains['slow.example.com'] = {
    domain: 'slow.example.com',
    status: 'active',
    chosen: 'A',
    mode: 'proxy',
    metric: 'Quality',
    scope: scopeOf('🚀 节点选择'),
    candidates: ['A'],
    nodeAvailability: {},
    expiresAt: now + 60 * 60 * 1000,
  }
  const nav = { ttfbMs: 1500, loadMs: 2000, startAt: now - 5000, status: 200 }
  const payload = {
    domain: 'slow.example.com',
    url: 'https://slow.example.com/',
    nav,
    resources: { count: 0, bytes: 0, hosts: [] },
    net: { mainFrame: { status: 200, failed: false, ttfbMs: 1500 }, hosts: [] },
  }
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/connections')) return { ok: true, json: async () => ({ connections: [] }) }
    return { ok: true, json: async () => ({}) }
  }
  try {
    await internals.handleExperienceReport(payload)
    assert.equal(state.experience['slow.example.com'].proxySlowCount, 1)
    const expires = state.domains['slow.example.com'].expiresAt
    await internals.handleExperienceReport(payload)
    assert.equal(state.experience['slow.example.com'].proxySlowCount, 1, '同一导航补报不能重复累加')
    assert.equal(state.domains['slow.example.com'].expiresAt, expires)

    await internals.handleExperienceReport({
      ...payload,
      nav: { ...nav, startAt: nav.startAt + 1000 },
    })
    assert.equal(state.experience['slow.example.com'].proxySlowCount, 0, '新导航第二次慢才触发重算并清零')
    assert.equal(state.domains['slow.example.com'].expiresAt, 0)
  } finally {
    globalThis.fetch = realFetch
    closeTimers()
  }
})

test('sweep：每报告配额溢出后仅留在 experience 的资源域仍能长尾纳管并回填证据', async () => {
  const { internals, closeTimers, Plugin } = experienceHarness()
  const { runtime, state } = internals
  Plugin.ResourceOnboardPerReport = '1'
  runtime.coreRunning = true
  runtime.injected = true
  runtime.loaded = true
  runtime.lastSweepAt = 0
  runtime.pumpRunning = true // 阻止自动探测
  state.paused = false
  state.domains = {}
  state.experience = {}
  state.resourceBudget = { hourStart: 0, onboarded: 0 }
  const now = Date.now()
  runtime.recentRoutes.set('cdn-b.example.com', {
    route: 'proxy',
    chain: 'A',
    chains: ['A', '🚀 节点选择'],
    rule: 'rule_set=test => route(🚀 节点选择)',
    network: 'tcp',
    at: now,
  })
  const connection = (host) => ({
    metadata: { host, destinationPort: 443, network: 'tcp' },
    chains: ['A', '🚀 节点选择'],
    rule: 'rule_set=test => route(🚀 节点选择)',
    start: new Date().toISOString(),
  })
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/connections')) {
      return {
        ok: true,
        json: async () => ({
          connections: [connection('cdn-a.example.com'), connection('cdn-b.example.com')],
        }),
      }
    }
    return { ok: true, json: async () => ({}) }
  }
  const resourceHost = (host, maxMs) => ({
    host,
    count: 2,
    bytes: 0,
    maxTtfbMs: 100,
    maxMs,
    sampleUrl: `https://${host}/hls/master.m3u8`,
    sampleType: 'xmlhttprequest',
    sampleStatus: 200,
    sampleTtfbMs: 100,
    sampleDurationMs: maxMs,
    sampleBytes: 0,
    sampleDeliveryType: 'network',
  })
  const netHost = (host) => ({
    host,
    requests: 2,
    completed: 2,
    failed: 0,
    cached: 0,
    failedNetwork: 0,
    statuses: { 200: 2 },
    ttfbP50Ms: 90,
    sampleUrl: `https://${host}/hls/master.m3u8`,
    sampleType: 'xmlhttprequest',
    sampleStatus: 200,
  })
  try {
    await internals.handleExperienceReport({
      domain: 'cn.pornhub.com',
      url: 'https://cn.pornhub.com/view_video.php',
      nav: { ttfbMs: 100, startAt: Date.now() - 1000, status: 200 },
      resources: {
        count: 4,
        bytes: 0,
        maxMs: 900,
        hosts: [resourceHost('cdn-a.example.com', 900), resourceHost('cdn-b.example.com', 800)],
      },
      net: {
        v: 1,
        mainFrame: { status: 200, failed: false, ttfbMs: 90 },
        hosts: [netHost('cdn-a.example.com'), netHost('cdn-b.example.com')],
      },
    })
    assert.ok(state.domains['cdn-a.example.com'], '第一个资源域应在本报告纳管')
    assert.equal(state.domains['cdn-b.example.com'], undefined, '超出每报告配额时不纳管')
    assert.equal(
      state.experience['cdn-b.example.com'].webStatuses['200'],
      2,
      '超限资源域的真实状态仍要留在 experience',
    )

    await internals.sweep()
    const entry = state.domains['cdn-b.example.com']
    assert.ok(entry, '周期扫描应长尾纳管 cdn-b')
    assert.equal(entry.origin, 'resource')
    assert.equal(entry.probeUrl, 'https://cdn-b.example.com/hls/master.m3u8')
    assert.equal(entry.nodeAvailability.A.class, 'ok', '长尾纳管必须把 experience 的真实 200 回填成证据')
    assert.equal(entry.nodeAvailability.A.source, 'extension_real')
  } finally {
    globalThis.fetch = realFetch
    runtime.queue.length = 0
    runtime.pumpRunning = false
    closeTimers()
  }
})

test('mergeEvidence：更晚的真实 2xx 可以覆盖旧的 blocked', () => {
  const { internals, closeTimers } = createHarness()
  try {
    const now = Date.now()
    const blocked = internals.makeEvidence(
      'blocked',
      'high',
      'extension_real',
      403,
      'real',
      now - 10 * 60 * 1000,
    )
    const ok = internals.makeEvidence('ok', 'medium', 'extension_real', 200, 'real', now)
    assert.equal(internals.mergeEvidence(blocked, ok).class, 'ok')
    const olderOk = internals.makeEvidence(
      'ok',
      'medium',
      'extension_real',
      200,
      'real',
      now - 20 * 60 * 1000,
    )
    assert.equal(internals.mergeEvidence(blocked, olderOk).class, 'blocked')
  } finally {
    closeTimers()
  }
})

test('resourceWebDelta：只把上次报告后的新增状态归因到当前链路', () => {
  const { internals, closeTimers } = createHarness()
  try {
    const prev = { requests: 1, cached: 0, failedNetwork: 0, statuses: { 200: 1 } }
    const unchanged = internals.resourceWebDelta(prev, {
      requests: 1,
      cached: 0,
      failedNetwork: 0,
      statuses: { 200: 1 },
    })
    assert.equal(unchanged.requests, 0)
    assert.equal(Object.keys(unchanged.statuses).length, 0)

    const newOk = internals.resourceWebDelta(prev, {
      requests: 2,
      cached: 0,
      failedNetwork: 0,
      statuses: { 200: 1, 206: 1 },
    })
    assert.equal(newOk.requests, 1)
    assert.equal(newOk.statuses['206'], 1)
    assert.equal(newOk.statuses['200'], undefined)

    const newFailure = internals.resourceWebDelta(prev, {
      requests: 2,
      cached: 0,
      failedNetwork: 1,
      statuses: { 200: 1 },
    })
    assert.equal(newFailure.failedNetwork, 1)
    assert.equal(Object.keys(newFailure.statuses).length, 0)

    const reset = internals.resourceWebDelta(prev, {
      requests: 0,
      cached: 0,
      failedNetwork: 0,
      statuses: {},
    })
    assert.equal(reset.reset, true)
  } finally {
    closeTimers()
  }
})

test('handleExperienceReport：换链路但无新增请求时，不把旧 2xx 归因给新链路', async () => {
  const proxies = {
    '🚀 节点选择': { type: 'selector', all: ['A', 'B'], now: 'A' },
    A: { type: 'vmess', __slot: 0 },
    B: { type: 'vmess', __slot: 1 },
  }
  const { internals, closeTimers, Plugin } = experienceHarness(proxies)
  const { runtime, state } = internals
  runtime.coreRunning = true
  runtime.injected = true
  runtime.disposed = true
  Plugin.ResourceOnboardPerReport = '0'
  const base = Date.now()
  let chain = 'A'
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/connections')) {
      return {
        ok: true,
        json: async () => ({
          connections: [
            {
              metadata: { host: 'ev-h.phncdn.com', destinationPort: 443, network: 'tcp' },
              chains: [chain, '🚀 节点选择'],
              rule: 'rule_set=test => route(🚀 节点选择)',
              start: new Date().toISOString(),
            },
          ],
        }),
      }
    }
    return { ok: true, json: async () => ({}) }
  }
  const payload = () => ({
    domain: 'cn.pornhub.com',
    url: 'https://cn.pornhub.com/view_video.php',
    nav: { ttfbMs: 100, startAt: base - 1000, status: 200 },
    resources: {
      count: 1,
      bytes: 0,
      maxMs: 500,
      hosts: [
        {
          host: 'ev-h.phncdn.com',
          count: 1,
          bytes: 0,
          maxTtfbMs: 100,
          maxMs: 500,
          sampleUrl: 'https://ev-h.phncdn.com/hls/abc/master.m3u8',
          sampleType: 'xmlhttprequest',
          sampleStatus: 200,
          sampleTtfbMs: 90,
          sampleDurationMs: 500,
          sampleBytes: 0,
          sampleDeliveryType: 'network',
          sampleAt: base - 500,
        },
      ],
    },
    net: {
      v: 1,
      mainFrame: { status: 200, failed: false, ttfbMs: 90 },
      hosts: [
        {
          host: 'ev-h.phncdn.com',
          requests: 1,
          completed: 1,
          failed: 0,
          cached: 0,
          failedNetwork: 0,
          statuses: { 200: 1 },
          ttfbP50Ms: 90,
          firstAt: base - 600,
          lastAt: base - 400,
          sampleUrl: 'https://ev-h.phncdn.com/hls/abc/master.m3u8',
          sampleType: 'xmlhttprequest',
          sampleStatus: 200,
        },
      ],
    },
  })
  try {
    await internals.handleExperienceReport(payload())
    const hostExp = state.experience['ev-h.phncdn.com']
    assert.ok(hostExp.pendingEvidence, '没有条目时应先按当前链路存下证据')
    assert.equal(hostExp.pendingEvidence.chain, 'A')

    chain = 'B'
    await internals.handleExperienceReport(payload())
    assert.equal(
      state.experience['ev-h.phncdn.com'].pendingEvidence.chain,
      'A',
      '没有新增请求时不能把旧 2xx 改归因给 B',
    )

    const entry = {
      domain: 'ev-h.phncdn.com',
      origin: 'resource',
      status: 'stale',
      chosen: null,
      scope: scopeOf('🚀 节点选择'),
      candidates: ['A', 'B'],
      nodeAvailability: {},
      realTtfb: {},
    }
    state.domains['ev-h.phncdn.com'] = entry
    const applied = internals.seedExperienceEvidence(
      'ev-h.phncdn.com',
      entry,
      'B',
      state.experience['ev-h.phncdn.com'],
      internals.readConfig(),
      Date.now(),
    )
    assert.equal(applied, true)
    assert.equal(entry.nodeAvailability.A.class, 'ok')
    assert.equal(entry.nodeAvailability.B, undefined)
  } finally {
    globalThis.fetch = realFetch
    closeTimers()
  }
})

test('handleExperienceReport：1 条真实 200 + 缓存命中仍形成 single 证据', async () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  runtime.coreRunning = true
  runtime.injected = true
  runtime.disposed = true
  const now = Date.now()
  state.domains['cdn.example.com'] = {
    domain: 'cdn.example.com',
    origin: 'resource',
    status: 'stale',
    chosen: null,
    mode: 'proxy',
    scope: scopeOf('🚀 节点选择'),
    candidates: ['A'],
    nodeAvailability: {},
    realTtfb: {},
  }
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/connections')) {
      return {
        ok: true,
        json: async () => ({
          connections: [
            {
              metadata: { host: 'cdn.example.com', destinationPort: 443, network: 'tcp' },
              chains: ['A', '🚀 节点选择'],
              rule: 'rule_set=test => route(🚀 节点选择)',
              start: new Date().toISOString(),
            },
          ],
        }),
      }
    }
    return { ok: true, json: async () => ({}) }
  }
  try {
    await internals.handleExperienceReport({
      domain: 'cn.pornhub.com',
      url: 'https://cn.pornhub.com/view_video.php',
      nav: { ttfbMs: 100, startAt: now - 1000, status: 200 },
      resources: {
        count: 1,
        bytes: 0,
        maxMs: 500,
        hosts: [
          {
            host: 'cdn.example.com',
            count: 1,
            bytes: 0,
            maxTtfbMs: 100,
            maxMs: 500,
            sampleUrl: 'https://cdn.example.com/hls/master.m3u8',
            sampleType: 'xmlhttprequest',
            sampleStatus: 200,
            sampleTtfbMs: 90,
            sampleDurationMs: 500,
            sampleBytes: 0,
            sampleDeliveryType: 'network',
          },
        ],
      },
      net: {
        v: 1,
        mainFrame: { status: 200, failed: false, ttfbMs: 90 },
        hosts: [
          {
            host: 'cdn.example.com',
            requests: 2,
            completed: 2,
            failed: 0,
            cached: 1,
            failedNetwork: 0,
            statuses: { 200: 1 },
            ttfbP50Ms: 90,
            firstAt: now - 600,
            lastAt: now - 400,
            sampleUrl: 'https://cdn.example.com/hls/master.m3u8',
            sampleType: 'xmlhttprequest',
            sampleStatus: 200,
          },
        ],
      },
    })
    const ev = state.domains['cdn.example.com'].nodeAvailability.A
    assert.equal(ev.class, 'ok')
    assert.equal(ev.reason, 'real_resource_ok_single')
  } finally {
    globalThis.fetch = realFetch
    closeTimers()
  }
})

test('sweep：scopeInvalid 或缺少真实资源 URL 的条目不被回填和反复入队', async () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  runtime.loaded = true
  runtime.lastSweepAt = 0
  runtime.pumpRunning = true
  state.paused = false
  const now = Date.now()
  state.domains = {
    'scope.test': {
      domain: 'scope.test',
      origin: 'resource',
      status: 'unavailable',
      scopeInvalid: true,
      scope: scopeOf('🚀 节点选择'),
      candidates: ['A'],
      nodeAvailability: {},
      retryAt: now + 60 * 60 * 1000,
    },
    'nourl.test': {
      domain: 'nourl.test',
      origin: 'resource',
      status: 'stale',
      scope: scopeOf('🚀 节点选择'),
      candidates: ['A'],
      nodeAvailability: {},
    },
  }
  state.experience = {
    'scope.test': {
      resource: true,
      at: now - 60 * 1000,
      firstAt: now - 60 * 1000,
      routeAt: now - 60 * 1000,
      actualChain: 'A',
      actualSource: 'live',
      lastRequestAt: now - 60 * 1000,
      webRequests: 2,
      webFailed: 0,
      webStatuses: { 200: 2 },
      sampleUrl: 'https://scope.test/hls/master.m3u8',
      sampleType: 'xmlhttprequest',
      sampleStatus: 200,
    },
    'nourl.test': {
      resource: true,
      at: now - 60 * 1000,
      firstAt: now - 60 * 1000,
      routeAt: now - 60 * 1000,
      actualChain: 'A',
      actualSource: 'live',
      lastRequestAt: now - 60 * 1000,
      webRequests: 2,
      webFailed: 0,
      webStatuses: { 200: 2 },
      sampleUrl: '',
      sampleType: '',
      sampleStatus: 0,
    },
  }
  runtime.recentRoutes.set('nourl.test', {
    route: 'proxy',
    chain: 'A',
    chains: ['A', '🚀 节点选择'],
    rule: 'rule_set=test => route(🚀 节点选择)',
    network: 'tcp',
    at: now,
  })
  try {
    await internals.sweep()
    assert.equal(state.domains['scope.test'].nodeAvailability.A, undefined, 'scopeInvalid 不应回填')
    assert.equal(state.domains['nourl.test'].nodeAvailability.A, undefined, '缺少 URL 不应回填')
    assert.ok(!runtime.queue.some((item) => item.domain === 'scope.test'))
    assert.ok(!runtime.queue.some((item) => item.domain === 'nourl.test'))
  } finally {
    runtime.queue.length = 0
    runtime.pumpRunning = false
    closeTimers()
  }
})

test('seedExperienceEvidence：deliveryType=cache 的内容样本不写证据', () => {
  const { internals, closeTimers } = experienceHarness()
  const now = Date.now()
  const entry = {
    domain: 'cdn.example.com',
    origin: 'resource',
    status: 'stale',
    chosen: null,
    scope: scopeOf('🚀 节点选择'),
    candidates: ['A'],
    nodeAvailability: {},
    realTtfb: {},
  }
  try {
    const applied = internals.seedExperienceEvidence(
      'cdn.example.com',
      entry,
      'A',
      {
        resource: true,
        at: now,
        firstAt: now - 60 * 1000,
        routeAt: now - 60 * 1000,
        actualChain: 'A',
        actualSource: 'live',
        lastRequestAt: now - 60 * 1000,
        sampleStatus: 200,
        sampleDeliveryType: 'cache',
        sampleDurationMs: 5,
      },
      internals.readConfig(),
      now,
    )
    assert.equal(applied, false)
    assert.equal(entry.nodeAvailability.A, undefined)
  } finally {
    closeTimers()
  }
})

test('handleExperienceReport：没有 webRequest 状态时用内容侧 2xx 样本形成单条证据', async () => {
  const { internals, closeTimers } = experienceHarness()
  const { runtime, state } = internals
  runtime.coreRunning = true
  runtime.injected = true
  runtime.disposed = true // 只验证入库，不让 pump 真的探测
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/connections')) {
      return {
        ok: true,
        json: async () => ({
          connections: [
            {
              metadata: { host: 'ev-h.phncdn.com', destinationPort: 443, network: 'tcp' },
              chains: ['A', '🚀 节点选择'],
              rule: 'rule_set=test => route(🚀 节点选择)',
              start: new Date().toISOString(),
            },
          ],
        }),
      }
    }
    return { ok: true, json: async () => ({}) }
  }
  try {
    const result = await internals.handleExperienceReport({
      domain: 'cn.pornhub.com',
      url: 'https://cn.pornhub.com/view_video.php',
      nav: { ttfbMs: 100, startAt: Date.now() - 1000, status: 200 },
      resources: {
        count: 1,
        bytes: 0,
        maxMs: 1250,
        hosts: [
          {
            host: 'ev-h.phncdn.com',
            count: 1,
            bytes: 0,
            maxTtfbMs: 1250,
            maxMs: 1255,
            sampleUrl: 'https://ev-h.phncdn.com/hls/abc/master.m3u8',
            sampleType: 'xmlhttprequest',
            sampleStatus: 200,
            sampleTtfbMs: 508,
            sampleDurationMs: 1255,
            // 跨域 Resource Timing 的 transferSize 通常是 0
            sampleBytes: 0,
          },
        ],
      },
    })
    assert.equal(result.ok, true)
    const entry = state.domains['ev-h.phncdn.com']
    assert.ok(entry, '资源域应被纳管')
    assert.equal(entry.origin, 'resource')
    assert.equal(entry.nodeAvailability.A.class, 'ok')
    assert.equal(entry.nodeAvailability.A.source, 'extension_real')
    assert.equal(entry.nodeAvailability.A.confidence, 'medium')
    assert.ok(entry.realTtfb.A.p50Ms > 0)
  } finally {
    globalThis.fetch = realFetch
    closeTimers()
  }
})
