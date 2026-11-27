/**
 * 域名最优节点（Domain Best Node）v2
 *
 * 目标：为每个访问域名自动挑选对该域名最优的境外出站节点，并缓存结果。
 *
 * 工作原理（v2）：
 *  1. 通过 Clash API 的 /connections 观察新连接，读取 rule / chains / metadata.host，
 *     还原「原链路」：命中的规则、规则目标出站组（或 route.final）。
 *  2. 候选范围 = 规则目标出站组的「递归闭包」中的全部叶子节点。
 *     例如规则指向 🚀 节点选择，则 🎈 自动选择 等子组里的节点也会参与测速。
 *     如果规则目标本身就是具体节点、直连、拒绝，或链路中有被手动固定的 Selector，则跳过。
 *  3. 候选节点先做一次中立的 204 健康探测（不是按名字排除），
 *     信息节点/非代理节点会自然落选；健康探测整体不可用时自动回退为不拦截。
 *  4. 指标：
 *       - Latency：Clash API 延迟测试（对目标域名，失败重试一次）
 *       - Quality：延迟预筛后串行真实下载目标域名，按吞吐排序
 *       - Balanced：延迟预筛 + 串行下载，按「吞吐/(1+延迟/200)」综合评分
 *     选中结果带滞回（20% 分数优势）与节点熔断，避免频繁切换。
 *  5. 每个节点对应一个本地规则集文件 data/third/<id>/rulesets/rs-<slot>.json，
 *     sing-box 使用 local 规则集并自动热加载（文件变化约 100ms 内生效）。
 *  6. onBeforeCoreStart 注入：
 *       - 一个 mixed 测速入口（127.0.0.1，每节点一个 users 用户名）
 *       - auth_user → 节点 的测速路由
 *       - local 规则集定义与「域名 → 节点」节点路由
 *     不再需要插件 HTTP 服务、每节点独立端口或 remote 规则集轮询。
 *
 * 安全兜底：
 *  - 注入过程任何异常都回退原配置，不会导致内核启动失败。
 *  - 规则集文件先写临时文件再原子替换；写入失败则跳过对应规则。
 *  - 停止/禁用时清空规则集文件，内核重启后不再保留任何插件内容。
 */

const DAO_PLUGIN_VERSION = 'v2.0.5'
const DAO_HEALTH_URL = 'https://www.gstatic.com/generate_204'
const DAO_MIN_BYTES = 64 * 1024
const DAO_MAX_RESULTS = 24
const DAO_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const DAO_METRIC_TEXT = { Latency: '延迟', Quality: '下载质量', Balanced: '综合评分' }
const DAO_GROUP_TYPES = new Set(['selector', 'urltest'])
const DAO_NON_PROXY_TYPES = new Set(['direct', 'block', 'dns'])

const DAO_SKIP_TEXT = {
  'no-host': '无域名',
  'ignorable-host': '本地/内网/IP 域名',
  'direct-or-block': '直连或拒绝节点',
  'unknown-leaf': '无法识别实际节点',
  'unknown-rule': '无法解析命中规则',
  'unknown-outbound': '无法识别目标出站',
  'outbound-not-found': '目标出站在代理列表中不存在',
  'pinned-rule-node': '路由规则直接指定了具体节点',
  'pinned-group': '链路中存在手动固定的策略组',
  'no-group': '链路中没有可用的出站组',
  'no-candidates': '没有可用候选节点',
  'not-injected': '内核尚未注入分流规则',
  'rule-changed': '规则或候选范围已变化，等待重新计算',
  'group-missing': '目标出站组已不存在',
  'health-failed': '所有候选节点健康探测失败',
  'no-port': '测速入口未就绪',
  'queue-timeout': '排队超时，等待重新计算',
}

/** @type {EsmPlugin} */
export default (Plugin) => {
  const { reactive, ref, computed, h, resolveComponent, onMounted, onUnmounted } = Vue

  const BASE_DIR = `data/third/${Plugin.id}`
  const STATE_FILE = `${BASE_DIR}/state.json`
  const STATE_TMP = `${BASE_DIR}/state.json.tmp`
  const STATE_BAK = `${BASE_DIR}/state.json.bak`
  const RULESET_DIR = `${BASE_DIR}/rulesets`
  const CACHE_DIR = `data/.cache/${Plugin.id}`

  // ---------------------------------------------------------------------------
  // 状态
  // ---------------------------------------------------------------------------

  const state = reactive({
    domains: {},
    logs: [],
    archived: [],
    paused: false,
    // 注入前的路由规则指纹：规则目标变化时用于失效旧映射
    routeHash: '',
    // 节点健康：tag -> { ok, status, at }
    nodeHealth: {},
    // 节点失败统计：tag -> { fails, lastFailAt, okAt, openUntil }
    nodeStats: {},
  })

  const runtime = {
    loaded: false,
    loadingPromise: null,
    stateLoadedFromFile: false,
    disposed: false,
    saving: false,
    saveTimer: 0,
    sweepTimer: 0,
    lastSweepAt: 0,

    prefix: 'dao',
    slots: {},
    slotNodes: {},
    slotDomains: {},
    lastWritten: {},
    writeTimer: 0,
    writeDirty: new Set(),

    injected: false,
    injectedAt: 0,
    coreRunning: false,
    testPort: 0,
    testInboundTag: '',
    authPass: '',
    requireAuth: false,
    closureCache: {},

    queue: [],
    pumpRunning: false,
    inflight: new Set(),
    cancelIds: new Set(),
    stopRequested: false,
    metricEpoch: 0,

    healthInflight: new Set(),
    skipLoggedAt: {},
    connIds: new Set(),
    unregisterConnections: null,
    lastInjectionError: '',
    lastConnAt: 0,
    dashboardModal: null,
    statusEpoch: 0,
  }

  // ---------------------------------------------------------------------------
  // 配置
  // ---------------------------------------------------------------------------

  const toNumber = (value, fallback, min, max) => {
    const n = Number(value)
    if (!Number.isFinite(n)) return fallback
    return Math.min(max, Math.max(min, n))
  }

  const readConfig = () => {
    const rawMetric = String(Plugin.MetricType || 'Balanced')
    const metric = ['Latency', 'Quality', 'Balanced'].includes(rawMetric) ? rawMetric : 'Balanced'
    const rawPolicy = String(Plugin.ManualPinPolicy || 'chain')
    const policy = ['chain', 'rule', 'strict'].includes(rawPolicy) ? rawPolicy : 'chain'
    const exclude = Array.isArray(Plugin.ExcludeNodes)
      ? Plugin.ExcludeNodes.map((v) => String(v || '')).filter(Boolean)
      : []
    const ignorePinGroups = Array.isArray(Plugin.IgnorePinGroups)
      ? Plugin.IgnorePinGroups.map((v) => String(v || '')).filter(Boolean)
      : []
    return {
      autoStartup: Plugin.AutoStartup === true,
      metric,
      ttlMs: toNumber(Plugin.CacheTTL, 60, 1, 1440) * 60 * 1000,
      latencyConcurrency: toNumber(Plugin.LatencyConcurrency, 8, 1, 32),
      latencyTimeout: toNumber(Plugin.LatencyTimeout, 3000, 500, 15000),
      qualitySampleMs: toNumber(Plugin.QualitySampleMs, 3000, 1000, 15000),
      qualityMaxKB: toNumber(Plugin.QualityMaxKB, 2048, 64, 32768),
      qualityPreFilterMax: toNumber(Plugin.QualityPreFilterMax, 6, 0, 500),
      testPort: toNumber(Plugin.TestPort, 20124, 1024, 65535),
      policy,
      exclude,
      ignorePinGroups,
      includeUDP: !!Plugin.IncludeUDP,
      maxDomains: toNumber(Plugin.MaxDomains, 2000, 50, 20000),
      logRetention: toNumber(Plugin.LogRetention, 2000, 100, 20000),
      verbose: !!Plugin.VerboseLog,
    }
  }

  // ---------------------------------------------------------------------------
  // 基础工具
  // ---------------------------------------------------------------------------

  const sleep = (ms) => Plugins.sleep(ms)

  const log = (level, message, extra) => {
    const item = { time: Date.now(), level, message: String(message || '') }
    if (extra !== undefined) {
      try {
        item.extra = typeof extra === 'string' ? extra : JSON.stringify(extra)
      } catch {
        item.extra = String(extra)
      }
    }
    state.logs.unshift(item)
    const limit = readConfig().logRetention
    if (state.logs.length > limit) state.logs.splice(limit)
    const consoleFn = level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log'
    if (level === 'error' || level === 'warn' || readConfig().verbose) {
      console[consoleFn](`[${Plugin.name}]`, message, extra === undefined ? '' : extra)
    }
  }

  const normalizeHost = (host) => {
    if (!host) return ''
    let value = String(host).trim().toLowerCase()
    if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
    if (value.endsWith('.')) value = value.slice(0, -1)
    return value
  }

  const isIpHost = (host) => {
    if (!host) return false
    if (host.includes(':')) return true
    return /^(\d{1,3}\.){3}\d{1,3}$/.test(host)
  }

  const isIgnorableHost = (host) => {
    if (!host) return true
    if (host === 'localhost' || host.endsWith('.localhost')) return true
    if (isIpHost(host)) return true
    if (!host.includes('.')) return true
    if (/\.(local|lan|localdomain|internal|arpa|home|invalid|test)$/.test(host)) return true
    return false
  }

  const parseRouteOutbound = (rule) => {
    if (!rule) return ''
    const matched = String(rule).match(/=>\s*route\((.+)\)\s*$/)
    return matched ? matched[1].trim() : ''
  }

  const hashString = (text) => {
    let hash = 2166136261
    for (let i = 0; i < text.length; i++) {
      hash ^= text.charCodeAt(i)
      hash = Math.imul(hash, 16777619)
    }
    return (hash >>> 0).toString(16)
  }

  const buildTestUrl = (domain, port) => {
    const p = Number(port) || 443
    const scheme = p === 80 ? 'http' : 'https'
    const host = domain.includes(':') ? `[${domain}]` : domain
    const needPort = (scheme === 'https' && p !== 443) || (scheme === 'http' && p !== 80)
    return `${scheme}://${host}${needPort ? ':' + p : ''}/`
  }

  const getProxies = () => Plugins.useKernelApiStore().proxies || {}

  const isLeafProxy = (proxy) => !!proxy && !Array.isArray(proxy.all)

  const isExcludedNode = (tag) => {
    const patterns = readConfig().exclude
    for (const pattern of patterns) {
      try {
        if (new RegExp(pattern).test(tag)) return true
      } catch {
        if (tag.includes(pattern)) return true
      }
    }
    return false
  }

  const isPinIgnoredGroup = (tag) => {
    const patterns = readConfig().ignorePinGroups
    for (const pattern of patterns) {
      try {
        if (new RegExp(pattern).test(tag)) return true
      } catch {
        if (tag.includes(pattern)) return true
      }
    }
    return false
  }

  const escapeRegExp = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  // ---------------------------------------------------------------------------
  // 候选闭包
  // ---------------------------------------------------------------------------

  /** 递归展开出站组，返回其中全部可代理叶子节点 */
  const resolveClosure = (groupTag, groups) => {
    const result = []
    const seen = new Set()
    const walk = (tag) => {
      if (!tag || seen.has(tag)) return
      seen.add(tag)
      const proxy = groups[tag]
      if (!proxy) return
      if (Array.isArray(proxy.all)) {
        for (const child of proxy.all) walk(child)
        return
      }
      const type = String(proxy.type || '').toLowerCase()
      if (DAO_NON_PROXY_TYPES.has(type)) return
      result.push(tag)
    }
    walk(groupTag)
    return [...new Set(result)]
  }

  const closureCacheKey = (groupTag) => groupTag

  /** 带 30 秒缓存的闭包计算，避免每条连接都递归 */
  const closureCached = (groupTag, proxies) => {
    const key = closureCacheKey(groupTag)
    const now = Date.now()
    const cached = runtime.closureCache[key]
    if (cached && now - cached.at < 30000) return cached.tags
    const tags = resolveClosure(groupTag, proxies)
    runtime.closureCache[key] = { at: now, tags }
    return tags
  }

  const candidateTags = (groupTag, proxies) => {
    if (!groupTag) return []
    const group = proxies[groupTag]
    if (!group || !Array.isArray(group.all)) return []
    return closureCached(groupTag, proxies).filter(
      (tag) => runtime.slots[tag] !== undefined && !isExcludedNode(tag),
    )
  }

  const scopeFingerprint = (scope, candidates) => {
    const tags = candidates.slice().sort()
    return hashString([scope.kind, scope.outbound, scope.rule, ...tags].join('|'))
  }

  // ---------------------------------------------------------------------------
  // Clash API
  // ---------------------------------------------------------------------------

  const getClashApi = () => {
    try {
      const profiles = Plugins.useProfilesStore()
      const appSettings = Plugins.useAppSettingsStore()
      const profile =
        profiles.currentProfile ||
        (appSettings?.app?.kernel?.profile ? profiles.getProfileById(appSettings.app.kernel.profile) : null)
      if (!profile) return null
      let controller = ''
      let secret = ''
      if (Plugins.APP_TITLE.includes('SingBox')) {
        controller = profile?.experimental?.clash_api?.external_controller || '127.0.0.1:20123'
        secret = profile?.experimental?.clash_api?.secret || ''
      } else {
        controller = profile?.advancedConfig?.['external-controller'] || '127.0.0.1:20113'
        secret = profile?.advancedConfig?.secret || ''
      }
      let address = String(controller || '').trim().replace(/^https?:\/\//i, '')
      if (!address) address = '127.0.0.1:20123'
      if (address.startsWith(':')) address = '127.0.0.1' + address
      address = address.replace(/^0\.0\.0\.0(?=:)/, '127.0.0.1').replace(/^\[::\](?=:)/, '127.0.0.1')
      if (!address.includes(':')) address += ':20123'
      return { base: `http://${address}`, secret }
    } catch (error) {
      console.warn(`[${Plugin.name}]`, '读取 Clash API 配置失败', error)
      return null
    }
  }

  const apiFetch = async (path, init = {}) => {
    const api = getClashApi()
    if (!api) throw new Error('未找到 Clash API 配置')
    const headers = { ...(init.headers || {}) }
    if (api.secret) headers.Authorization = `Bearer ${api.secret}`
    return fetch(api.base + path, { ...init, headers })
  }

  const closeAllConnections = async () => {
    try {
      const res = await apiFetch('/connections', { method: 'DELETE' })
      if (!res.ok) log('warn', `断开全部连接失败：HTTP ${res.status}`)
      else log('info', '已断开全部连接，等待客户端重连')
    } catch (error) {
      log('warn', `断开全部连接失败：${error?.message || error}`)
    }
  }

  const delayTest = async (node, url, timeoutMs) => {
    const api = getClashApi()
    if (!api) return { ok: false, error: '无 Clash API' }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs + 3000)
    try {
      const query = new URLSearchParams({ url, timeout: String(timeoutMs) })
      const res = await fetch(
        `${api.base}/proxies/${encodeURIComponent(node)}/delay?${query.toString()}`,
        {
          headers: api.secret ? { Authorization: `Bearer ${api.secret}` } : {},
          signal: controller.signal,
        },
      )
      const body = await res.json().catch(() => ({}))
      if (res.ok && Number.isFinite(Number(body.delay))) {
        return { ok: true, delay: Number(body.delay) }
      }
      return { ok: false, error: body?.message || `HTTP ${res.status}` }
    } catch (error) {
      return { ok: false, error: error?.name === 'AbortError' ? 'timeout' : String(error?.message || error) }
    } finally {
      clearTimeout(timer)
    }
  }

  // ---------------------------------------------------------------------------
  // 持久化
  // ---------------------------------------------------------------------------

  const scheduleSave = () => {
    if (runtime.disposed) return
    if (runtime.saveTimer) return
    runtime.saveTimer = setTimeout(() => {
      runtime.saveTimer = 0
      saveState()
    }, 1500)
  }

  const saveState = async () => {
    // 必须先加载完成，否则新实例（热重载/安装后）会用空状态覆盖磁盘缓存
    if (!runtime.loaded) {
      await loadState().catch(() => {})
      if (!runtime.loaded) return
    }
    if (runtime.saving) {
      scheduleSave()
      return
    }
    runtime.saving = true
    try {
      await Plugins.MakeDir(BASE_DIR).catch(() => {})
      const payload = {
        version: 2,
        savedAt: Date.now(),
        paused: !!state.paused,
        routeHash: state.routeHash,
        domains: state.domains,
        logs: state.logs,
        archived: state.archived,
        nodeHealth: state.nodeHealth,
        nodeStats: state.nodeStats,
      }
      await Plugins.WriteFile(STATE_TMP, JSON.stringify(payload))
      if (await Plugins.FileExists(STATE_FILE)) {
        await Plugins.MoveFile(STATE_FILE, STATE_BAK).catch(() => {})
      }
      await Plugins.MoveFile(STATE_TMP, STATE_FILE)
    } catch (error) {
      console.error(`[${Plugin.name}]`, '保存状态失败', error)
    } finally {
      runtime.saving = false
    }
  }

  const migrateEntry = (domain, raw) => {
    if (!raw || typeof raw !== 'object') return null
    const entry = {
      domain,
      status: raw.status === 'active' ? 'active' : 'stale',
      metric: raw.metric || 'Latency',
      createdAt: raw.createdAt || Date.now(),
      updatedAt: raw.updatedAt || 0,
      expiresAt: raw.expiresAt || 0,
      testUrl: raw.testUrl || '',
      scope: raw.scope && typeof raw.scope === 'object' ? raw.scope : {},
      candidates: Array.isArray(raw.candidates) ? raw.candidates.slice(0, 200) : [],
      results: Array.isArray(raw.results) ? raw.results.slice(0, DAO_MAX_RESULTS) : [],
      chosen: raw.chosen || null,
      score: Number(raw.score) || null,
      fingerprint: raw.fingerprint || '',
      appliedAt: null,
      observedNode: raw.observedNode || null,
      hits: raw.hits || 0,
      lastSeenAt: raw.lastSeenAt || raw.updatedAt || Date.now(),
      validatedAt: 0,
      refreshing: false,
      retryAt: 0,
      reason: '已从旧版缓存迁移，等待重新计算',
      failCount: 0,
    }
    // v1 的「最近出站组」语义已废弃，迁移后统一按规则目标出站重新计算
    entry.scope.candidateGroup = entry.scope.outbound || entry.scope.candidateGroup || ''
    entry.scope.fingerprint = ''
    entry.fingerprint = ''
    entry.chosen = null
    entry.status = 'stale'
    entry.expiresAt = 0
    return entry
  }

  const applyLoadedState = (raw) => {
    if (!raw || typeof raw !== 'object') return
    runtime.stateLoadedFromFile = true
    state.paused = !!raw.paused
    state.routeHash = typeof raw.routeHash === 'string' ? raw.routeHash : ''
    const domains = raw.domains && typeof raw.domains === 'object' ? raw.domains : {}
    if (raw.version === 2) {
      for (const [domain, entry] of Object.entries(domains)) {
        if (!entry || typeof entry !== 'object') continue
        entry.domain = domain
        if (entry.status === 'pending') entry.status = 'stale'
        if (entry.status === 'invalid') entry.status = 'stale'
        entry.appliedAt = null
        entry.refreshing = false
        entry.validatedAt = 0
        if (Array.isArray(entry.results) && entry.results.length > DAO_MAX_RESULTS) {
          entry.results = entry.results.slice(0, DAO_MAX_RESULTS)
        }
        state.domains[domain] = entry
      }
      if (raw.nodeHealth && typeof raw.nodeHealth === 'object') {
        Object.assign(state.nodeHealth, raw.nodeHealth)
      }
      if (raw.nodeStats && typeof raw.nodeStats === 'object') {
        Object.assign(state.nodeStats, raw.nodeStats)
      }
    } else {
      for (const [domain, entry] of Object.entries(domains)) {
        const migrated = migrateEntry(domain, entry)
        if (migrated) state.domains[domain] = migrated
      }
      if (Object.keys(domains).length) {
        log('info', `已迁移 ${Object.keys(domains).length} 条旧版缓存，将在下次访问时重新计算`)
      }
    }
    if (Array.isArray(raw.logs)) state.logs.splice(0, state.logs.length, ...raw.logs.slice(0, 2000))
    if (Array.isArray(raw.archived)) state.archived.splice(0, state.archived.length, ...raw.archived.slice(0, 300))
  }

  const loadState = async () => {
    if (runtime.loaded) return
    if (runtime.loadingPromise) return runtime.loadingPromise
    runtime.loadingPromise = (async () => {
      let sawFile = false
      for (const path of [STATE_FILE, STATE_BAK]) {
        try {
          if (!(await Plugins.FileExists(path))) continue
          sawFile = true
          const raw = JSON.parse(await Plugins.ReadFile(path))
          applyLoadedState(raw)
          if (path === STATE_BAK) log('warn', '主状态文件损坏，已从备份恢复')
          runtime.loaded = true
          return
        } catch (error) {
          if (path === STATE_FILE) log('warn', `读取状态失败：${error?.message || error}`)
        }
      }
      if (sawFile) {
        // 主文件与备份都无法解析时保持 loaded=false，避免后续保存把原文件覆盖成空状态
        log('error', '状态文件存在但无法解析，已跳过加载以保护原文件')
        return
      }
      runtime.loaded = true
    })()
    try {
      await runtime.loadingPromise
    } finally {
      runtime.loadingPromise = null
    }
  }

  // ---------------------------------------------------------------------------
  // 规则集文件
  // ---------------------------------------------------------------------------

  const slotFilePath = (slot) => `${RULESET_DIR}/rs-${slot}.json`

  const buildRuleSetContent = (slot) => {
    const domains = [...new Set(runtime.slotDomains[slot] || [])]
      .filter((domain) => {
        const entry = state.domains[domain]
        if (!entry || !entry.chosen) return false
        if (entry.status !== 'active' && entry.status !== 'pending') return false
        return runtime.slots[entry.chosen] === slot
      })
      .sort()
    return JSON.stringify({ version: 1, rules: domains.length ? [{ domain: domains }] : [] })
  }

  const writeRuleSetFile = async (slot, force) => {
    const content = buildRuleSetContent(slot)
    if (!force && runtime.lastWritten[slot] === content) return true
    const path = slotFilePath(slot)
    const tmp = `${path}.tmp`
    try {
      await Plugins.WriteFile(tmp, content)
      await Plugins.MoveFile(tmp, path)
      runtime.lastWritten[slot] = content
      return true
    } catch (error) {
      // 原子替换失败时退回原地写入，保证内核至少能读到完整 JSON
      try {
        await Plugins.WriteFile(path, content)
        runtime.lastWritten[slot] = content
        return true
      } catch (inner) {
        log('warn', `写入规则集 rs-${slot} 失败：${inner?.message || inner || error?.message || error}`)
        return false
      }
    }
  }

  const writeRuleSetFiles = async (slots, force) => {
    await Plugins.MakeDir(RULESET_DIR).catch(() => {})
    for (const slot of slots) {
      await writeRuleSetFile(slot, force)
    }
  }

  const scheduleRuleSetWrite = (slots) => {
    if (runtime.disposed) return
    for (const slot of slots) runtime.writeDirty.add(slot)
    if (runtime.writeTimer) return
    runtime.writeTimer = setTimeout(async () => {
      runtime.writeTimer = 0
      const pending = [...runtime.writeDirty]
      runtime.writeDirty.clear()
      await writeRuleSetFiles(pending, false)
    }, 300)
  }

  const applyMapping = (domain, node) => {
    const slot = runtime.slots[node]
    if (slot === undefined) return false
    const touched = new Set()
    for (const key of Object.keys(runtime.slotDomains)) {
      const list = runtime.slotDomains[key]
      const index = list.indexOf(domain)
      if (index !== -1) {
        list.splice(index, 1)
        touched.add(Number(key))
      }
    }
    if (!Array.isArray(runtime.slotDomains[slot])) runtime.slotDomains[slot] = []
    runtime.slotDomains[slot].push(domain)
    touched.add(slot)
    scheduleRuleSetWrite([...touched])
    return true
  }

  const removeMapping = (domain) => {
    const touched = []
    for (const key of Object.keys(runtime.slotDomains)) {
      const list = runtime.slotDomains[key]
      const index = list.indexOf(domain)
      if (index !== -1) {
        list.splice(index, 1)
        touched.push(Number(key))
      }
    }
    if (touched.length) scheduleRuleSetWrite(touched)
  }

  const rebuildMappings = () => {
    const slots = Object.keys(runtime.slotNodes).map(Number)
    for (const slot of slots) runtime.slotDomains[slot] = []
    if (!state.paused) {
      for (const [domain, entry] of Object.entries(state.domains)) {
        if (!entry || entry.status !== 'active' || !entry.chosen) continue
        const slot = runtime.slots[entry.chosen]
        if (slot === undefined) continue
        runtime.slotDomains[slot].push(domain)
      }
    }
    if (slots.length) scheduleRuleSetWrite(slots)
  }

  const clearMappings = async (reason) => {
    const slots = Object.keys(runtime.slotNodes).map(Number)
    for (const slot of slots) runtime.slotDomains[slot] = []
    for (const entry of Object.values(state.domains)) {
      if (entry && entry.chosen) {
        entry.appliedAt = null
        entry.observedNode = null
      }
    }
    if (slots.length) {
      await writeRuleSetFiles(slots, true)
    }
    if (reason) log('info', `已清空域名映射：${reason}`)
  }

  // ---------------------------------------------------------------------------
  // 测速
  // ---------------------------------------------------------------------------

  const isNodeOpen = (node) => {
    const stats = state.nodeStats[node]
    return !!stats && Number(stats.openUntil) > Date.now()
  }

  const recordNodeResult = (node, ok) => {
    const now = Date.now()
    let stats = state.nodeStats[node]
    if (!stats) {
      stats = { fails: 0, lastFailAt: 0, okAt: 0, openUntil: 0 }
      state.nodeStats[node] = stats
    }
    if (ok) {
      stats.fails = 0
      stats.okAt = now
      stats.openUntil = 0
      return
    }
    if (now - (stats.lastFailAt || 0) > 5 * 60 * 1000) stats.fails = 0
    stats.fails = (stats.fails || 0) + 1
    stats.lastFailAt = now
    if (stats.fails >= 3) stats.openUntil = now + 10 * 60 * 1000
  }

  const runLatencyTests = async (candidates, testUrl, settings) => {
    const rows = new Array(candidates.length)
    await Plugins.asyncPool(
      settings.latencyConcurrency,
      candidates.map((node, index) => ({ node, index })),
      async ({ node, index }) => {
        let result = await delayTest(node, testUrl, settings.latencyTimeout)
        if (!result.ok && !runtime.stopRequested) {
          await sleep(200)
          result = await delayTest(node, testUrl, settings.latencyTimeout)
        }
        rows[index] = {
          node,
          latencyOk: !!result.ok,
          delay: result.ok ? result.delay : null,
          error: result.ok ? '' : result.error,
          at: Date.now(),
        }
        recordNodeResult(node, !!result.ok)
      },
    )
    return rows.filter(Boolean)
  }

  const fileSizeOf = async (path) => {
    try {
      const index = path.lastIndexOf('/')
      if (index < 0) return 0
      const dir = path.slice(0, index)
      const name = path.slice(index + 1)
      const list = await Plugins.ReadDir(dir)
      const file = (list || []).find((item) => !item.isDir && item.name === name)
      return file ? Number(file.size) || 0 : 0
    } catch {
      return 0
    }
  }

  const proxyUrlForSlot = (slot) => {
    const username = `${runtime.prefix}u${slot}`
    if (!runtime.requireAuth) return `http://127.0.0.1:${runtime.testPort}`
    return `http://${encodeURIComponent(username)}:${encodeURIComponent(runtime.authPass)}@127.0.0.1:${runtime.testPort}`
  }

  /**
   * 通过测速入口下载一次。返回 status / 字节数 / TTFB / 吞吐。
   * 只有 200/206 且数据量足够才算成功；204 用于健康探测。
   */
  const downloadOnce = async ({ node, testUrl, settings, sampleMs, maxKB, expect204 }) => {
    const slot = runtime.slots[node]
    if (slot === undefined || !runtime.testPort) {
      return { ok: false, error: '测速入口未就绪', status: 0, bytes: 0 }
    }
    const cancelId = `dao-${Plugins.sampleID()}`
    runtime.cancelIds.add(cancelId)
    const path = `${CACHE_DIR}/q-${slot}-${cancelId}.bin`
    const capBytes = Math.max(16, maxKB) * 1024
    const started = Date.now()
    let progressBytes = 0
    let firstByteAt = 0
    let cancelled = ''
    let errorText = ''
    let status = 0

    const timer = setTimeout(() => {
      cancelled = cancelled || 'time'
      try {
        Plugins.HttpCancel(cancelId)
      } catch {}
    }, sampleMs)

    // 兜底：某些网络栈在 HttpCancel 后仍不返回，不能让队列永久卡住
    let hardTimer = 0
    const hardTimeout = new Promise((_, reject) => {
      hardTimer = setTimeout(() => {
        cancelled = cancelled || 'hard-timeout'
        try {
          Plugins.HttpCancel(cancelId)
        } catch {}
        reject(new Error('下载超时'))
      }, sampleMs + 15000)
    })

    try {
      const result = await Promise.race([
        Plugins.Download(
          testUrl,
          path,
          {
            'User-Agent': DAO_BROWSER_UA,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            'Accept-Encoding': 'identity',
            'Cache-Control': 'no-cache',
            Range: `bytes=0-${capBytes - 1}`,
          },
          (progress) => {
            const value = Number(progress) || 0
            if (value > 0 && !firstByteAt) firstByteAt = Date.now()
            if (value > progressBytes) progressBytes = value
            if (value > capBytes && !cancelled) {
              cancelled = 'cap'
              try {
                Plugins.HttpCancel(cancelId)
              } catch {}
            }
          },
          {
            Proxy: proxyUrlForSlot(slot),
            Redirect: true,
            Timeout: Math.ceil(sampleMs / 1000) + 10,
            CancelId: cancelId,
          },
        ),
        hardTimeout,
      ])
      status = Number(result?.status) || 0
    } catch (error) {
      errorText = String(error?.message || error)
    } finally {
      clearTimeout(timer)
      clearTimeout(hardTimer)
      runtime.cancelIds.delete(cancelId)
    }

    const elapsedMs = Math.max(1, Date.now() - started)
    const diskBytes = await fileSizeOf(path)
    await Plugins.RemoveFile(path).catch(() => {})
    const bytes = Math.max(progressBytes, diskBytes)

    if (expect204) {
      const ok = status === 204
      return { ok, status, bytes, elapsedMs, error: ok ? '' : errorText || `HTTP ${status}` }
    }

    const statusOk = status === 200 || status === 206
    // 只有我们主动取消（达到采样时长/大小上限）才接受 status=0 的部分数据
    const transportOk = status === 0 && !!cancelled
    const ok = bytes >= DAO_MIN_BYTES && (statusOk || transportOk)
    return {
      ok,
      status,
      bytes,
      elapsedMs,
      ttfbMs: firstByteAt ? firstByteAt - started : null,
      speedKbps: bytes / 1024 / (elapsedMs / 1000),
      truncated: cancelled === 'cap' || cancelled === 'time',
      error: ok ? '' : errorText || `HTTP ${status}` || '数据量不足',
    }
  }

  const healthFresh = (node, now) => {
    const item = state.nodeHealth[node]
    return !!item && now - Number(item.at || 0) < 10 * 60 * 1000
  }

  /** 中立的 204 健康探测：信息节点/非代理节点通常无法返回 204 */
  const ensureHealth = async (candidates) => {
    if (!runtime.testPort) return null
    const now = Date.now()
    const pending = candidates.filter(
      (node) => !healthFresh(node, now) && !runtime.healthInflight.has(node) && !isNodeOpen(node),
    )
    if (pending.length) {
      for (const node of pending) runtime.healthInflight.add(node)
      const settings = readConfig()
      await Plugins.asyncPool(
        Math.min(6, pending.length),
        pending,
        async (node) => {
          try {
            const result = await downloadOnce({
              node,
              testUrl: DAO_HEALTH_URL,
              settings,
              sampleMs: 6000,
              maxKB: 64,
              expect204: true,
            })
            state.nodeHealth[node] = { ok: !!result.ok, status: result.status || 0, at: Date.now() }
          } catch (error) {
            state.nodeHealth[node] = { ok: false, status: 0, at: Date.now(), error: String(error?.message || error) }
          } finally {
            runtime.healthInflight.delete(node)
          }
        },
      )
    }
    const checked = candidates.filter((node) => state.nodeHealth[node])
    if (!checked.length) return null
    const okTags = checked.filter((node) => state.nodeHealth[node].ok)
    if (!okTags.length) return null
    return new Set(okTags)
  }

  const scoreOf = (metric, row) => {
    if (metric === 'Latency') {
      return row.latencyOk && Number(row.delay) > 0 ? 1e6 - Number(row.delay) : -Infinity
    }
    if (row.downloadOk && Number(row.speedKbps) > 0) {
      const delay = Number(row.delay) || 0
      if (metric === 'Quality') return Number(row.speedKbps)
      return Number(row.speedKbps) / (1 + delay / 200)
    }
    return -Infinity
  }

  /** 带滞回的选优：挑战者必须有明显优势才替换当前节点 */
  const chooseBest = (metric, rows, incumbent) => {
    const scored = rows
      .map((row) => ({ row, score: scoreOf(metric, row) }))
      .filter((item) => Number.isFinite(item.score))
      .sort((a, b) => b.score - a.score)
    if (!scored.length) return { best: null, kept: false }
    const top = scored[0]
    if (!incumbent) return { best: top.row, kept: false }
    const current = scored.find((item) => item.row.node === incumbent)
    if (!current) return { best: top.row, kept: false }
    if (current === top) return { best: top.row, kept: false }

    if (metric === 'Latency') {
      const gain = Number(current.row.delay) - Number(top.row.delay)
      const ratio = gain / Math.max(1, Number(current.row.delay))
      if (gain >= 10 && ratio >= 0.15) return { best: top.row, kept: false }
      return { best: current.row, kept: true }
    }
    if (top.score >= current.score * 1.2) return { best: top.row, kept: false }
    return { best: current.row, kept: true }
  }

  const runQualityTests = async (candidates, latencyRows, testUrl, settings, incumbent) => {
    const delayMap = new Map(latencyRows.map((row) => [row.node, row.delay]))
    const alive = latencyRows
      .filter((row) => row.latencyOk)
      .sort((a, b) => (a.delay || 1e9) - (b.delay || 1e9))
      .map((row) => row.node)
    if (!alive.length) return new Map()

    let pool = alive
    if (settings.qualityPreFilterMax > 0) {
      pool = alive.slice(0, settings.qualityPreFilterMax)
    }
    const extra = [incumbent, ...pool].filter(
      (node, index, list) =>
        node && list.indexOf(node) === index && !pool.includes(node) && runtime.slots[node] !== undefined,
    )
    pool = [...pool, ...extra]

    const results = new Map()
    for (const node of pool) {
      if (runtime.stopRequested) break
      const result = await downloadOnce({
        node,
        testUrl,
        settings,
        sampleMs: settings.qualitySampleMs,
        maxKB: settings.qualityMaxKB,
      })
      results.set(node, {
        node,
        downloadOk: !!result.ok,
        bytes: result.bytes || 0,
        elapsedMs: result.elapsedMs || 0,
        ttfbMs: result.ttfbMs ?? null,
        speedKbps: result.speedKbps || 0,
        status: result.status || 0,
        truncated: !!result.truncated,
        error: result.error || '',
        at: Date.now(),
        samples: 1,
      })
      recordNodeResult(node, !!result.ok)
    }

    return results
  }

  const mergeRows = (latencyRows, qualityMap) =>
    latencyRows
      .map((row) => {
        const quality = qualityMap.get(row.node)
        const merged = {
          node: row.node,
          latencyOk: !!row.latencyOk,
          delay: row.delay,
          downloadOk: !!quality?.downloadOk,
          bytes: quality?.bytes || 0,
          elapsedMs: quality?.elapsedMs || 0,
          ttfbMs: quality?.ttfbMs ?? null,
          speedKbps: quality?.speedKbps || 0,
          status: quality?.status || 0,
          truncated: !!quality?.truncated,
          samples: quality?.samples || 0,
          error: quality?.downloadOk ? '' : quality?.error || row.error || '',
          at: Date.now(),
        }
        merged.ok =
          row.latencyOk || (quality?.downloadOk && (row.delay === null || Number(row.delay) > 0))
        merged.score = scoreOf(readConfig().metric, merged)
        return merged
      })
      .sort((a, b) => (b.score === -Infinity ? -1e15 : b.score) - (a.score === -Infinity ? -1e15 : a.score))

  // ---------------------------------------------------------------------------
  // 计算队列
  // ---------------------------------------------------------------------------

  const enqueue = (job) => {
    if (!job?.domain) return
    if (runtime.disposed) return
    if (runtime.inflight.has(job.domain)) return
    if (runtime.queue.some((item) => item.domain === job.domain)) return
    job.queuedAt = Date.now()
    runtime.queue.push(job)
    pump()
  }

  const pump = async () => {
    if (runtime.pumpRunning) return
    runtime.pumpRunning = true
    try {
      while (runtime.queue.length) {
        if (state.paused || runtime.disposed) {
          runtime.queue.length = 0
          if (!runtime.disposed) resetOrphanRefreshing()
          break
        }
        const job = runtime.queue.shift()
        runtime.inflight.add(job.domain)
        try {
          await computeJob(job)
        } catch (error) {
          log('error', `计算 ${job.domain} 异常：${error?.message || error}`)
          const entry = state.domains[job.domain]
          if (entry) {
            entry.refreshing = false
            entry.reason = `计算异常：${error?.message || error}`
          }
        } finally {
          runtime.inflight.delete(job.domain)
        }
      }
    } finally {
      runtime.pumpRunning = false
    }
  }

  const evictDomains = () => {
    const config = readConfig()
    const domains = Object.keys(state.domains)
    if (domains.length <= config.maxDomains) return
    const removable = domains
      .filter((domain) => {
        const entry = state.domains[domain]
        return entry && entry.status !== 'pending' && !runtime.inflight.has(domain)
      })
      .sort((a, b) => (state.domains[a]?.lastSeenAt || 0) - (state.domains[b]?.lastSeenAt || 0))
    const removeCount = domains.length - config.maxDomains
    for (const domain of removable.slice(0, removeCount)) {
      removeMapping(domain)
      delete state.domains[domain]
    }
    if (removeCount > 0) log('info', `缓存域名超过上限，已清理 ${removeCount} 个最久未使用的域名`)
  }

  const computeJob = async (job) => {
    const settings = readConfig()
    const epoch = runtime.metricEpoch
    const statusEpoch = runtime.statusEpoch
    const domain = job.domain
    const previous = state.domains[domain]
    if (previous && previous.status === 'pending' && previous.refreshing && !job.force) return

    const scope = job.scope || previous?.scope
    if (!scope || !scope.outbound) {
      logSkip(domain, 'unknown-outbound')
      return
    }

    // 运行时映射为空说明尚未注入、内核未运行或热更新后尚未恢复：此时没有任何可用
    // 候选，不能把「无候选」当成真实结果清空缓存与映射，等映射恢复后再重算。
    if (!hasRuntimeMapping()) {
      if (previous) {
        previous.refreshing = false
        previous.reason = DAO_SKIP_TEXT['not-injected']
        scheduleSave()
      }
      logSkip(domain, 'not-injected')
      return
    }

    const proxies = getProxies()
    const group = proxies[scope.outbound]
    if (!group || !Array.isArray(group.all)) {
      if (previous) {
        previous.status = 'stale'
        previous.refreshing = false
        previous.reason = DAO_SKIP_TEXT['group-missing']
        removeMapping(domain)
        scheduleSave()
      }
      logSkip(domain, 'group-missing', { outbound: scope.outbound })
      return
    }

    const candidates = candidateTags(scope.outbound, proxies)
    if (!candidates.length) {
      if (previous) {
        previous.status = 'stale'
        previous.refreshing = false
        previous.reason = DAO_SKIP_TEXT['no-candidates']
        removeMapping(domain)
        scheduleSave()
      }
      logSkip(domain, 'no-candidates', { outbound: scope.outbound })
      return
    }

    const fingerprint = scopeFingerprint(scope, candidates)
    scope.fingerprint = fingerprint
    scope.candidateGroup = scope.outbound

    const now = Date.now()
    let entry = previous && typeof previous === 'object' ? previous : { domain, createdAt: now, hits: 0 }
    entry.domain = domain
    entry.metric = settings.metric
    entry.scope = scope
    entry.fingerprint = fingerprint
    entry.candidates = candidates
    entry.updatedAt = now
    entry.lastSeenAt = now
    entry.refreshing = true
    entry.retryAt = 0
    if (entry.status !== 'active') entry.status = 'pending'
    state.domains[domain] = entry
    // Vue reactive 读取会返回代理对象：后续必须使用代理本身做比较与写入，
    // 否则新建域名的结果会在“是否仍是当前条目”的比较中被误判为过期而丢弃。
    entry = state.domains[domain]

    const incumbent = previous?.chosen && runtime.slots[previous.chosen] !== undefined ? previous.chosen : null
    const testUrl = buildTestUrl(domain, scope.port)
    entry.testUrl = testUrl

    log(
      'info',
      `开始计算 ${domain}（${DAO_METRIC_TEXT[settings.metric] || settings.metric}，${candidates.length} 个候选，出站组 ${scope.outbound}）`,
    )

    let healthGate = null
    let healthFallback = false
    try {
      healthGate = await ensureHealth(candidates)
    } catch (error) {
      log('warn', `健康探测 ${domain} 失败：${error?.message || error}`)
    }

    let pool = candidates.filter((node) => !isNodeOpen(node))
    if (!pool.length) pool = candidates.slice()
    if (healthGate) {
      const healthy = pool.filter((node) => healthGate.has(node))
      if (healthy.length) pool = healthy
      else healthFallback = true
    } else if (candidates.some((node) => state.nodeHealth[node])) {
      // 已经探测过，但没有任何节点返回 204：记录并回退为全量候选
      healthFallback = true
    }

    if (!pool.length) {
      if (entry === state.domains[domain]) {
        entry.refreshing = false
        entry.status = 'failed'
        entry.retryAt = Date.now() + 5 * 60 * 1000
        entry.reason = DAO_SKIP_TEXT['health-failed']
      }
      logSkip(domain, 'health-failed')
      scheduleSave()
      return
    }

    let latencyRows = []
    let qualityMap = new Map()
    try {
      latencyRows = await runLatencyTests(pool, testUrl, settings)
      if (settings.metric !== 'Latency' && !runtime.stopRequested) {
        qualityMap = await runQualityTests(pool, latencyRows, testUrl, settings, incumbent)
      }
    } catch (error) {
      log('error', `测试 ${domain} 失败：${error?.message || error}`)
    }

    if (
      state.paused ||
      runtime.metricEpoch !== epoch ||
      runtime.statusEpoch !== statusEpoch ||
      readConfig().metric !== settings.metric ||
      state.domains[domain] !== entry
    ) {
      log('info', `丢弃 ${domain} 的过期计算结果（状态或监控类型已变化）`)
      if (entry === state.domains[domain]) {
        entry.refreshing = false
        if (entry.status === 'pending') {
          entry.status = 'stale'
          entry.expiresAt = 0
          entry.reason = '计算已取消，等待重新计算'
        }
      }
      return
    }

    const rows = mergeRows(latencyRows, qualityMap)
    let best = chooseBest(settings.metric, rows, incumbent)
    let reason = ''

    if (!best.best && settings.metric !== 'Latency') {
      // 下载全部失败时退化为延迟选优，避免域名完全没有映射
      const fallback = chooseBest('Latency', rows, incumbent)
      if (fallback.best) {
        best = fallback
        reason = '下载测速全部失败，已按延迟选择'
        log('warn', `计算 ${domain}：下载测速全部失败，按延迟选择 ${best.best.node}`)
      }
    }

    entry.results = rows.slice(0, DAO_MAX_RESULTS)
    if (best.best && !entry.results.some((row) => row.node === best.best.node)) {
      entry.results.unshift(best.best)
      if (entry.results.length > DAO_MAX_RESULTS) entry.results.pop()
    }
    entry.updatedAt = Date.now()
    entry.lastSeenAt = Date.now()
    entry.refreshing = false

    if (!best.best) {
      if (entry.chosen && runtime.slots[entry.chosen] !== undefined) {
        entry.status = 'active'
        entry.expiresAt = Date.now() + Math.min(settings.ttlMs, 5 * 60 * 1000)
        entry.reason = '本次测试失败，沿用上次节点'
        log('warn', `计算 ${domain} 失败：所有节点不可用，沿用 ${entry.chosen}`)
      } else {
        entry.status = 'failed'
        entry.expiresAt = 0
        entry.retryAt = Date.now() + 5 * 60 * 1000
        entry.reason = '所有候选节点测试失败'
        log('warn', `计算 ${domain} 失败：所有候选节点不可用`)
      }
      scheduleSave()
      return
    }

    if (runtime.slots[best.best.node] === undefined) {
      entry.status = 'stale'
      entry.expiresAt = 0
      entry.reason = '选中的节点已不在当前配置中'
      removeMapping(domain)
      log('warn', `计算完成但节点 ${best.best.node} 已不存在，丢弃 ${domain} 的结果`)
      scheduleSave()
      return
    }

    entry.chosen = best.best.node
    entry.score = settings.metric === 'Latency' ? null : Number.isFinite(best.best.score) ? best.best.score : null
    entry.status = 'active'
    entry.expiresAt = Date.now() + settings.ttlMs
    entry.reason =
      reason ||
      (best.kept ? '保持当前节点（挑战者优势不足）' : healthFallback ? '健康探测整体失败，已回退为全量候选' : '')
    entry.failCount = 0
    applyMapping(domain, entry.chosen)
    evictDomains()

    const detail =
      settings.metric === 'Latency'
        ? `延迟 ${best.best.delay}ms`
        : `速度 ${Number(best.best.speedKbps || 0).toFixed(1)}KB/s，延迟 ${best.best.delay ?? '-'}ms，评分 ${Number.isFinite(best.best.score) ? Number(best.best.score).toFixed(1) : '-'}`
    log(
      'info',
      `计算完成 ${domain} → ${entry.chosen}（${detail}${best.kept ? '，保持' : ''}${reason ? '，' + reason : ''}）`,
    )
    scheduleSave()
  }

  // ---------------------------------------------------------------------------
  // 原链路分析
  // ---------------------------------------------------------------------------

  const chainGroupPinned = (chains, proxies, policy, targetIndex) => {
    if (policy === 'rule') return { pinned: false }
    const end = policy === 'strict' ? targetIndex : targetIndex - 1
    for (let i = end; i >= 1; i--) {
      const tag = chains[i]
      if (!tag) continue
      const proxy = proxies[tag]
      if (!proxy || !Array.isArray(proxy.all)) continue
      const type = String(proxy.type || '').toLowerCase()
      if (type !== 'selector') continue
      if (isPinIgnoredGroup(tag)) continue
      const now = proxy.now
      const nowProxy = proxies[now]
      const nowIsLeaf = isLeafProxy(nowProxy)
      const isDefault = Array.isArray(proxy.all) && proxy.all[0] === now
      if (nowIsLeaf && !isDefault) return { pinned: true, group: tag, now }
    }
    return { pinned: false }
  }

  const isOwnRule = (rule) => /rule_set=dao\d*-rs-\d+/.test(String(rule || ''))

  const analyzeConnection = (conn) => {
    const proxies = getProxies()
    const host = normalizeHost(conn?.metadata?.host)
    if (!host) return { skip: 'no-host' }
    if (isIgnorableHost(host)) return { skip: 'ignorable-host' }

    const chains = Array.isArray(conn.chains) ? conn.chains.filter(Boolean) : []
    const leaf = chains[0] || ''
    const rule = String(conn.rule || '')

    if (leaf === 'direct' || leaf === 'block' || leaf === 'dns') return { skip: 'direct-or-block', leaf }
    const leafProxy = proxies[leaf]
    if (!leafProxy) return { skip: 'unknown-leaf', leaf }

    let outbound = ''
    let kind = 'rule'
    if (rule === 'final') {
      kind = 'final'
      outbound = chains[chains.length - 1] || ''
    } else {
      outbound = parseRouteOutbound(rule)
      if (!outbound) return { skip: 'unknown-rule', rule }
    }
    if (!outbound || outbound === 'GLOBAL') return { skip: 'unknown-outbound', outbound }

    const target = proxies[outbound]
    if (!target) return { skip: 'outbound-not-found', outbound }
    if (isLeafProxy(target)) return { skip: 'pinned-rule-node', outbound }

    const targetIndex = chains.lastIndexOf(outbound)
    if (targetIndex < 1) return { skip: 'no-group', outbound }
    const pinned = chainGroupPinned(chains, proxies, readConfig().policy, targetIndex)
    if (pinned.pinned) return { skip: 'pinned-group', pinned }

    const scope = {
      kind,
      rule,
      outbound,
      candidateGroup: outbound,
      leaf,
      chains: chains.slice(0, 10),
      port: Number(conn?.metadata?.destinationPort) || 443,
      network: conn?.metadata?.network || 'tcp',
    }
    const candidates = candidateTags(outbound, proxies)
    if (!candidates.length) return { skip: 'no-candidates', scope }
    scope.fingerprint = scopeFingerprint(scope, candidates)
    return { domain: host, scope, candidates }
  }

  const logSkip = (domain, reason, extra) => {
    const key = `${domain}|${reason}`
    const now = Date.now()
    if (runtime.skipLoggedAt[key] && now - runtime.skipLoggedAt[key] < 10 * 60 * 1000) return
    runtime.skipLoggedAt[key] = now
    let text = DAO_SKIP_TEXT[reason] || reason
    if (reason === 'pinned-group' && extra?.pinned) {
      text += `（${extra.pinned.group} → ${extra.pinned.now}）`
    }
    log('debug', `跳过 ${domain}：${text}`, extra)
  }

  // ---------------------------------------------------------------------------
  // 连接观察
  // ---------------------------------------------------------------------------

  const isTestInbound = (type) => {
    if (!type || !runtime.testInboundTag) return false
    return type === runtime.testInboundTag || type.endsWith('/' + runtime.testInboundTag)
  }

  /** 校验缓存条目的规则闭包是否仍然有效；返回 false 时条目已被置为 stale */
  const entryStillValid = (domain, entry, now) => {
    if (!entry || entry.status !== 'active' || !entry.chosen) return false
    if (now - (entry.validatedAt || 0) < 30000) return true
    const proxies = getProxies()
    const scope = entry.scope
    if (!scope?.outbound) return false
    const group = proxies[scope.outbound]
    if (!group || !Array.isArray(group.all)) {
      entry.status = 'stale'
      entry.reason = DAO_SKIP_TEXT['group-missing']
      removeMapping(domain)
      return false
    }
    const candidates = candidateTags(scope.outbound, proxies)
    if (!candidates.length) {
      entry.status = 'stale'
      entry.reason = DAO_SKIP_TEXT['no-candidates']
      removeMapping(domain)
      return false
    }
    const fingerprint = scopeFingerprint(scope, candidates)
    if (entry.fingerprint && entry.fingerprint !== fingerprint) {
      entry.status = 'stale'
      entry.reason = DAO_SKIP_TEXT['rule-changed']
      removeMapping(domain)
      log('info', `${domain} 的规则或候选范围已变化，等待重新计算`)
      return false
    }
    entry.fingerprint = fingerprint
    entry.candidates = candidates
    entry.scope.candidateGroup = scope.outbound
    entry.validatedAt = now
    return true
  }

  const handleConnections = (data) => {
    try {
      if (state.paused || !runtime.injected) return
      const kernel = Plugins.useKernelApiStore()
      if (!kernel.running) return
      const now = Date.now()
      const config = readConfig()
      const connections = Array.isArray(data?.connections) ? data.connections : []

      for (const conn of connections) {
        const type = String(conn?.metadata?.type || '')
        if (isTestInbound(type)) continue
        if (!config.includeUDP && String(conn?.metadata?.network || 'tcp') !== 'tcp') continue

        const host = normalizeHost(conn?.metadata?.host)
        if (!host || isIgnorableHost(host)) continue

        const connId = conn?.id
        let isNew = false
        if (connId) {
          if (!runtime.connIds.has(connId)) {
            runtime.connIds.add(connId)
            isNew = true
            if (runtime.connIds.size > 20000) {
              let removed = 0
              for (const id of runtime.connIds) {
                runtime.connIds.delete(id)
                if (++removed >= 5000) break
              }
            }
          }
        }

        const entry = state.domains[host]
        if (entry) {
          if (isNew) entry.hits = (entry.hits || 0) + 1
          if (now - (entry.lastSeenAt || 0) > 30000) entry.lastSeenAt = now
        }

        if (entry && entry.status === 'active' && entry.chosen) {
          const fresh = now < entry.expiresAt
          if (fresh && entry.metric === config.metric && entryStillValid(host, entry, now)) {
            if (isOwnRule(conn.rule)) {
              entry.appliedAt = entry.appliedAt || now
              entry.observedNode = conn.chains?.[0] || entry.observedNode
            }
            continue
          }
          // 队列被清空（停止/切指标/内核停止）后可能会遗留 refreshing，这里自愈
          if (entry.refreshing && !hasRefreshJob(host)) entry.refreshing = false
          if (entry.refreshing || runtime.inflight.has(host)) continue
          entry.refreshing = true
          enqueue({
            domain: host,
            scope: entry.scope,
            force: false,
            reason: fresh ? 'rule-changed' : 'ttl',
          })
          continue
        }

        if (entry && entry.status === 'pending') continue
        if (entry && entry.status === 'failed' && now < (entry.retryAt || 0)) continue
        if (runtime.inflight.has(host)) continue
        if (runtime.queue.some((item) => item.domain === host)) continue

        // 连接命中的是插件自己的规则：用缓存中的原链路重算
        if (entry && isOwnRule(conn.rule) && entry.scope?.outbound) {
          entry.refreshing = true
          enqueue({ domain: host, scope: entry.scope, force: false, reason: 'own-rule' })
          continue
        }

        const analysis = analyzeConnection(conn)
        if (analysis.skip) {
          logSkip(host, analysis.skip, {
            rule: conn.rule,
            chains: conn.chains,
            pinned: analysis.pinned,
            outbound: analysis.outbound,
          })
          continue
        }
        enqueue({
          domain: host,
          scope: analysis.scope,
          candidates: analysis.candidates,
          force: false,
        })
      }
    } catch (error) {
      console.warn(`[${Plugin.name}]`, '处理连接事件失败', error)
    }
  }

  const ensureConnectionsHandler = () => {
    if (runtime.unregisterConnections) return
    try {
      const kernel = Plugins.useKernelApiStore()
      runtime.unregisterConnections = kernel.onConnections(handleConnections)
    } catch (error) {
      console.warn(`[${Plugin.name}]`, '注册连接监听失败', error)
    }
  }

  /** 找出被手动固定的 Selector 组（用于启动提示） */
  const findPinnedGroups = () => {
    if (readConfig().policy === 'rule') return []
    const proxies = getProxies()
    const result = []
    for (const proxy of Object.values(proxies)) {
      if (!proxy || !Array.isArray(proxy.all)) continue
      if (String(proxy.type || '').toLowerCase() !== 'selector') continue
      if (isPinIgnoredGroup(proxy.name)) continue
      const now = proxy.now
      const nowProxy = proxies[now]
      const nowIsLeaf = !!nowProxy && !Array.isArray(nowProxy.all)
      if (nowIsLeaf && proxy.all[0] !== now) result.push(`${proxy.name} → ${now}`)
      if (result.length >= 5) break
    }
    return result
  }

  // ---------------------------------------------------------------------------
  // 周期清理
  // ---------------------------------------------------------------------------

  const sweep = async () => {
    if (state.paused || !runtime.loaded) return
    const now = Date.now()
    if (now - runtime.lastSweepAt < 55000) return
    runtime.lastSweepAt = now
    const settings = readConfig()

    let queued = 0
    const refreshList = []
    for (const [domain, entry] of Object.entries(state.domains)) {
      if (!entry) continue
      if (entry.refreshing && !hasRefreshJob(domain)) entry.refreshing = false
      if (entry.status === 'pending') {
        if (now - (entry.updatedAt || 0) > 10 * 60 * 1000) {
          entry.status = 'stale'
          entry.refreshing = false
          entry.reason = '计算超时，等待重新计算'
        }
        continue
      }
      if (entry.status === 'active' && entry.chosen) {
        if (now < entry.expiresAt && entry.metric === settings.metric) continue
        if (entry.refreshing || runtime.inflight.has(domain)) continue
        if (runtime.queue.some((item) => item.domain === domain)) continue
        refreshList.push({ domain, entry, force: false, reason: 'sweep' })
        continue
      }
      if (entry.status === 'failed' && (entry.retryAt || 0) <= now && entry.scope?.outbound) {
        if (entry.refreshing || runtime.inflight.has(domain)) continue
        refreshList.push({ domain, entry, force: true, reason: 'retry' })
      }
    }
    // 控制每次周期加入的刷新数量，避免大量域名同时到期把队列撑爆
    refreshList.sort((a, b) => (a.entry.expiresAt || 0) - (b.entry.expiresAt || 0))
    for (const item of refreshList.slice(0, 8)) {
      item.entry.refreshing = true
      enqueue({ domain: item.domain, scope: item.entry.scope, force: item.force, reason: item.reason })
      queued++
    }
    if (queued) log('debug', `周期检查：已加入重算队列 ${queued} 个域名`)

    // 节点健康/熔断记录只保留当前配置内节点
    const proxies = getProxies()
    for (const tag of Object.keys(state.nodeHealth)) {
      if (!proxies[tag] && now - Number(state.nodeHealth[tag]?.at || 0) > 24 * 60 * 60 * 1000) {
        delete state.nodeHealth[tag]
      }
    }
    for (const tag of Object.keys(state.nodeStats)) {
      if (!proxies[tag] && now - Number(state.nodeStats[tag]?.lastFailAt || 0) > 24 * 60 * 60 * 1000) {
        delete state.nodeStats[tag]
      }
    }
    if (Math.random() < 0.1) scheduleSave()
  }

  const startSweepTimer = () => {
    if (runtime.sweepTimer) return
    runtime.sweepTimer = setInterval(() => {
      sweep().catch(() => {})
    }, 60000)
  }

  const stopSweepTimer = () => {
    if (runtime.sweepTimer) clearInterval(runtime.sweepTimer)
    runtime.sweepTimer = 0
  }

  // ---------------------------------------------------------------------------
  // 内核配置注入
  // ---------------------------------------------------------------------------

  const collectConfigLeaves = (config) =>
    (config.outbounds || [])
      .filter((outbound) => {
        if (!outbound || !outbound.tag) return false
        const type = String(outbound.type || '')
        if (DAO_GROUP_TYPES.has(type) || DAO_NON_PROXY_TYPES.has(type)) return false
        if (String(outbound.tag).startsWith(`${runtime.prefix}-test`)) return false
        if (isExcludedNode(String(outbound.tag))) return false
        return true
      })
      .map((outbound) => outbound.tag)

  const buildConfigGroupMap = (config) => {
    const map = {}
    for (const outbound of config.outbounds || []) {
      if (!outbound || !outbound.tag) continue
      map[outbound.tag] = {
        type: outbound.type,
        all: Array.isArray(outbound.outbounds) ? outbound.outbounds : null,
      }
    }
    return map
  }

  const collectUsedPorts = (config) => {
    const used = new Set()
    for (const inbound of config.inbounds || []) {
      const port = Number(inbound?.listen_port)
      if (port) used.add(port)
    }
    const controller = String(config.experimental?.clash_api?.external_controller || '')
    const matched = controller.match(/:(\d+)$/)
    if (matched) used.add(Number(matched[1]))
    return used
  }

  let probeCounter = 0
  /** 通过临时起停一个本地 HTTP 服务，探测端口是否可绑定 */
  const isPortFree = async (port) => {
    const probeId = `${Plugin.id}-probe-${++probeCounter}`
    try {
      await Plugins.StartServer(`127.0.0.1:${port}`, probeId, (req, res) => {
        res.end(204, {}, '')
      })
      return true
    } catch {
      return false
    } finally {
      await Plugins.StopServer(probeId).catch(() => {})
    }
  }

  const pickFreePort = async (start, used) => {
    let port = start
    for (let attempt = 0; attempt < 200; attempt++) {
      if (port > 65535) port = 40000
      if (!used.has(port) && (await isPortFree(port))) {
        used.add(port)
        return port
      }
      port++
    }
    throw new Error(`无法找到空闲端口（从 ${start} 开始）`)
  }

  const pickPrefix = (config) => {
    const tags = new Set((config.outbounds || []).map((outbound) => outbound.tag))
    const ruleSetTags = new Set((config.route?.rule_set || []).map((item) => item.tag))
    const inboundTags = new Set((config.inbounds || []).map((inbound) => inbound.tag))
    let prefix = 'dao'
    let index = 0
    const hasConflict = () =>
      [...tags, ...ruleSetTags, ...inboundTags].some((tag) => tag && String(tag).startsWith(prefix))
    while (hasConflict()) {
      index++
      prefix = `dao${index}`
      if (index > 50) break
    }
    return prefix
  }

  const invalidateEntry = (domain, entry, reason) => {
    entry.status = 'stale'
    entry.chosen = null
    entry.expiresAt = 0
    entry.refreshing = false
    entry.reason = reason
    removeMapping(domain)
  }

  /** 该域名是否仍有在途或排队中的计算任务 */
  const hasRefreshJob = (domain) =>
    runtime.inflight.has(domain) || runtime.queue.some((job) => job.domain === domain)

  /** 队列被清空后，复位那些已无对应任务的 refreshing 标记 */
  const resetOrphanRefreshing = () => {
    for (const [domain, entry] of Object.entries(state.domains)) {
      if (entry?.refreshing && !hasRefreshJob(domain)) entry.refreshing = false
    }
  }

  /** 注入前校验缓存条目：节点存在、规则目标存在、闭包含选中节点、指纹一致 */
  const validateCachedEntries = (config) => {
    const dropped = []
    const leaves = new Set(collectConfigLeaves(config))
    const groups = buildConfigGroupMap(config)
    const metric = readConfig().metric
    for (const [domain, entry] of Object.entries(state.domains)) {
      if (!entry || entry.status !== 'active' || !entry.chosen) continue
      if (entry.metric !== metric) {
        invalidateEntry(domain, entry, '最优类型已变化，等待重新计算')
        dropped.push(domain)
        continue
      }
      if (!leaves.has(entry.chosen)) {
        invalidateEntry(domain, entry, '节点已不存在')
        dropped.push(domain)
        continue
      }
      const scope = entry.scope || {}
      if (scope.kind === 'final' && config.route?.final !== scope.outbound) {
        invalidateEntry(domain, entry, '兜底出站已变化')
        dropped.push(domain)
        continue
      }
      const group = groups[scope.outbound]
      if (!group || !group.all) {
        invalidateEntry(domain, entry, '规则目标出站已不存在')
        dropped.push(domain)
        continue
      }
      const candidates = resolveClosure(scope.outbound, groups).filter(
        (tag) => leaves.has(tag) && !isExcludedNode(tag),
      )
      if (!candidates.includes(entry.chosen)) {
        invalidateEntry(domain, entry, '选中节点不在规则目标的候选闭包中')
        dropped.push(domain)
        continue
      }
      const fingerprint = scopeFingerprint(scope, candidates)
      if (entry.fingerprint && entry.fingerprint !== fingerprint) {
        invalidateEntry(domain, entry, DAO_SKIP_TEXT['rule-changed'])
        dropped.push(domain)
        continue
      }
      entry.candidates = candidates
      entry.fingerprint = fingerprint
      scope.candidateGroup = scope.outbound
      entry.scope = scope
    }
    return dropped
  }

  /**
   * 计算节点规则的插入位置：跳过开头的 sniff / 全局守卫规则。
   * 这样节点规则位于业务分流规则之前，又不会破坏 DNS 劫持、Clash 模式等全局行为。
   */
  const computeInsertIndex = (rules) => {
    let index = 0
    for (let i = 0; i < rules.length; i++) {
      const rule = rules[i]
      if (!rule) {
        index = i + 1
        continue
      }
      const isSniff = rule.action === 'sniff'
      const isGuard =
        !!rule.clash_mode ||
        rule.action === 'hijack-dns' ||
        !!rule.protocol ||
        rule.network === 'icmp' ||
        (Array.isArray(rule.inbound) && !rule.outbound && !rule.action)
      if (isSniff || isGuard) {
        index = i + 1
        continue
      }
      break
    }
    return index
  }

  /**
   * 按 profile 中的 InsertionPoint 计算插入位置：统计其之前“生成器实际会生成”的规则数。
   * 生成器会跳过 InsertionPoint、未启用的规则与指向未启用入站的规则。
   */
  const profileInsertIndex = (profile) => {
    const rules = Array.isArray(profile?.route?.rules) ? profile.route.rules : null
    if (!rules) return null
    const inboundEnabled = (id) => {
      const inbound = (profile.inbounds || []).find((item) => item && item.id === id)
      return !!inbound?.enable
    }
    let index = 0
    for (const rule of rules) {
      if (!rule) continue
      if (rule.type === 'InsertionPoint') return index
      if (!rule.enable) continue
      if (rule.type === 'inbound' && !inboundEnabled(rule.payload)) continue
      index++
    }
    return null
  }

  const prepareInjection = async (config, profile) => {
    const original = Plugins.deepClone(config)
    try {
      const settings = readConfig()
      await loadState()

      if (!config.route) throw new Error('配置中没有 route 段')
      if (!Array.isArray(config.route.rules)) config.route.rules = []
      if (!Array.isArray(config.route.rule_set)) config.route.rule_set = []
      if (!Array.isArray(config.outbounds)) config.outbounds = []
      if (!Array.isArray(config.inbounds)) config.inbounds = []

      runtime.prefix = pickPrefix(config)
      runtime.closureCache = {}
      const leaves = collectConfigLeaves(config)
      if (!leaves.length) {
        log('warn', '配置中没有可用的代理节点，跳过注入')
        runtime.injected = false
        return config
      }

      runtime.slots = {}
      runtime.slotNodes = {}
      runtime.slotDomains = {}
      runtime.lastWritten = {}
      leaves.forEach((tag, index) => {
        runtime.slots[tag] = index
        runtime.slotNodes[index] = tag
        runtime.slotDomains[index] = []
      })

      // 路由规则任何变化都可能让“域名 → 目标组”失效：只比较候选闭包指纹
      // 无法发现某个域名被改到直连或另一个组。这里用原始规则做整体指纹。
      const routeHash = hashString(JSON.stringify(config.route.rules || []))
      if (state.routeHash && state.routeHash !== routeHash) {
        let changed = 0
        for (const [domain, entry] of Object.entries(state.domains)) {
          if (!entry || entry.status !== 'active' || !entry.chosen) continue
          invalidateEntry(domain, entry, DAO_SKIP_TEXT['rule-changed'])
          changed++
        }
        if (changed) log('warn', `路由规则已变化，已失效 ${changed} 个域名缓存，等待重新访问`)
      }
      state.routeHash = routeHash

      const dropped = validateCachedEntries(config)
      if (dropped.length) {
        log('warn', `配置变化，已失效 ${dropped.length} 个域名缓存`, dropped.slice(0, 20))
      }

      for (const [domain, entry] of Object.entries(state.domains)) {
        if (!entry || entry.status !== 'active' || !entry.chosen) continue
        const slot = runtime.slots[entry.chosen]
        if (slot === undefined) continue
        runtime.slotDomains[slot].push(domain)
      }

      // 规则集文件必须先于内核启动写好；写失败的槽位不注入，避免内核启动失败
      await Plugins.MakeDir(RULESET_DIR).catch(() => {})
      const fileOk = {}
      for (const slot of Object.keys(runtime.slotNodes)) {
        fileOk[slot] = await writeRuleSetFile(Number(slot), true)
      }
      const okSlots = Object.keys(runtime.slotNodes).filter((slot) => fileOk[slot])
      if (!okSlots.length) throw new Error('没有可用的规则集文件')

      // 单测速入口：一个 mixed 入站 + 每节点一个用户名，避免几十个端口和入站
      const usedPorts = collectUsedPorts(config)
      const testPort = await pickFreePort(settings.testPort, usedPorts)
      runtime.testPort = testPort
      runtime.authPass = `dao-${hashString(Plugin.id + ':test:v2')}`
      runtime.requireAuth = true
      runtime.testInboundTag = `${runtime.prefix}-test-in`
      config.inbounds.push({
        type: 'mixed',
        tag: runtime.testInboundTag,
        listen: '127.0.0.1',
        listen_port: testPort,
        users: Object.keys(runtime.slotNodes).map((slot) => ({
          username: `${runtime.prefix}u${slot}`,
          password: runtime.authPass,
        })),
      })

      // 规则集定义（local + source，sing-box 自动热加载文件变化）
      for (const slot of okSlots) {
        config.route.rule_set.push({
          tag: `${runtime.prefix}-rs-${slot}`,
          type: 'local',
          format: 'source',
          path: await Plugins.AbsolutePath(slotFilePath(Number(slot))),
        })
      }

      // 测速路由：auth_user 直接指向节点，必须位于所有业务规则之前
      const testRules = Object.keys(runtime.slotNodes).map((slot) => ({
        action: 'route',
        auth_user: `${runtime.prefix}u${slot}`,
        outbound: runtime.slotNodes[slot],
      }))

      // 节点路由：按规则目标的闭包给域名指定节点
      const nodeRules = okSlots.map((slot) => {
        const rule = {
          action: 'route',
          clash_mode: 'rule',
          rule_set: [`${runtime.prefix}-rs-${slot}`],
          outbound: runtime.slotNodes[slot],
        }
        if (!settings.includeUDP) rule.network = 'tcp'
        return rule
      })

      const originalRules = config.route.rules.slice()
      const needsSniff = originalRules.some((rule) => rule && rule.protocol)
      const hasSniff = originalRules.some((rule) => rule && rule.action === 'sniff')
      const profileIndex = profileInsertIndex(profile)
      let insertIndex = computeInsertIndex(originalRules)
      if (Number.isInteger(profileIndex) && profileIndex >= 0 && profileIndex <= originalRules.length) {
        insertIndex = profileIndex
      }
      const sniffRules = needsSniff && !hasSniff ? [{ action: 'sniff' }] : []
      if (sniffRules.length) {
        log('info', '配置中存在 protocol 规则但缺少 sniff 规则，已自动注入 sniff')
      }
      config.route.rules = [
        ...testRules,
        ...sniffRules,
        ...originalRules.slice(0, insertIndex),
        ...nodeRules,
        ...originalRules.slice(insertIndex),
      ]

      runtime.injected = true
      runtime.injectedAt = Date.now()
      runtime.lastInjectionError = ''
      log(
        'info',
        `已注入：${leaves.length} 个节点，${okSlots.length} 个本地规则集，测速入口 127.0.0.1:${testPort}（${runtime.slotDomains ? Object.values(runtime.slotDomains).reduce((n, list) => n + list.length, 0) : 0} 个域名映射）`,
      )
      return config
    } catch (error) {
      resetRuntimeMapping()
      runtime.lastInjectionError = String(error?.message || error)
      log('error', `注入失败，已回退原配置：${runtime.lastInjectionError}`)
      return original
    }
  }

  /** 通过读取内核实际使用的 config.json 判断插件是否已注入 */
  const coreConfigHasInjection = async () => {
    try {
      if (!Plugins.APP_TITLE.includes('SingBox')) return runtime.injected
      const text = await Plugins.ReadFile('data/sing-box/config.json')
      return /"(dao\d*)-test-in"/.test(text) || /"(dao\d*)-rs-\d+"/.test(text)
    } catch {
      return runtime.injected
    }
  }

  /** 当前插件实例是否持有可用的槽位/测速入口映射 */
  const hasRuntimeMapping = () => Object.keys(runtime.slots).length > 0 && runtime.testPort > 0

  /** 清空运行时注入映射（停止状态使用） */
  const resetRuntimeMapping = () => {
    runtime.slots = {}
    runtime.slotNodes = {}
    runtime.slotDomains = {}
    runtime.lastWritten = {}
    runtime.testPort = 0
    runtime.testInboundTag = ''
    runtime.requireAuth = false
    runtime.closureCache = {}
    runtime.injected = false
  }

  /**
   * 从内核正在使用的 config.json 反向恢复运行时映射。
   * 适用于插件热重载、附着到已在运行的内核等场景。
   */
  const reconstructRuntimeFromConfig = async () => {
    try {
      if (hasRuntimeMapping()) return true
      if (!Plugins.APP_TITLE.includes('SingBox')) return false
      await loadState()
      const text = await Plugins.ReadFile('data/sing-box/config.json')
      const config = JSON.parse(text)
      if (!config || typeof config !== 'object') return false

      const rules = Array.isArray(config.route?.rules) ? config.route.rules : []
      const nodeRules = rules.filter(
        (rule) =>
          rule &&
          rule.clash_mode === 'rule' &&
          Array.isArray(rule.rule_set) &&
          rule.rule_set.length === 1 &&
          /^dao\d*-rs-\d+$/.test(String(rule.rule_set[0])) &&
          rule.outbound,
      )
      if (!nodeRules.length) return false

      const prefix = String(nodeRules[0].rule_set[0]).replace(/-rs-\d+$/, '')
      if (!prefix) return false

      const slots = {}
      const slotNodes = {}
      const slotDomains = {}
      const ruleRe = new RegExp(`^${escapeRegExp(prefix)}-rs-(\\d+)$`)
      for (const rule of nodeRules) {
        const matched = String(rule.rule_set[0]).match(ruleRe)
        if (!matched) continue
        const slot = Number(matched[1])
        slots[rule.outbound] = slot
        slotNodes[slot] = rule.outbound
        slotDomains[slot] = []
      }
      if (!Object.keys(slotNodes).length) return false

      const inbound = (config.inbounds || []).find(
        (item) => String(item?.tag || '') === `${prefix}-test-in`,
      )
      const testPort = Number(inbound?.listen_port)
      if (!testPort) return false
      const users = Array.isArray(inbound.users) ? inbound.users : []
      const firstUser = users[0]

      runtime.prefix = prefix
      runtime.slots = slots
      runtime.slotNodes = slotNodes
      runtime.slotDomains = slotDomains
      runtime.lastWritten = {}
      runtime.testPort = testPort
      runtime.testInboundTag = `${prefix}-test-in`
      runtime.requireAuth = users.length > 0
      runtime.authPass = firstUser?.password || ''
      runtime.closureCache = {}
      runtime.injected = true
      runtime.injectedAt = Date.now()
      runtime.lastInjectionError = ''

      await Plugins.MakeDir(RULESET_DIR).catch(() => {})
      rebuildMappings()
      await writeRuleSetFiles(Object.keys(slotNodes).map(Number), true)
      log(
        'info',
        `已从当前内核配置恢复注入状态：${Object.keys(slotNodes).length} 个节点槽位，测速入口 127.0.0.1:${testPort}`,
      )
      return true
    } catch (error) {
      log('warn', `恢复注入状态失败：${error?.message || error}`)
      return false
    }
  }

  /** 读取插件列表中的实时条目；不经过元数据 Proxy，避免命中其 1 秒对象缓存 */
  const findLivePluginEntry = () => {
    try {
      const store = Plugins.usePluginsStore?.()
      const list = store?.plugins
      if (!Array.isArray(list)) return null
      return list.find((item) => item && item.id === Plugin.id) || null
    } catch {
      return null
    }
  }

  /**
   * GUI 的「更新全部 / 重新加载」会先置 updating=true，再把插件快照写进内部缓存；
   * 之后插件自己写 Plugin.status 时，元数据 Proxy 会用这份快照替换插件列表项，
   * 使 updating 永远为 true，更新按钮一直转圈。这里用干净的条目覆盖列表与缓存。
   *
   * 必须原地修改并传回同一个实时条目，不能 deepClone 后替换：GUI 的「运行」按钮
   * 与插件菜单会在调用钩子前于同一条目上置 running=true，并在钩子返回后对同一
   * 引用写 running=false。一旦条目被替换，复位会落在已移出数组的旧对象上，新条目
   * 一直保留 running=true，运行按钮永久转圈。
   */
  const healPluginEntry = async () => {
    try {
      const store = Plugins.usePluginsStore?.()
      const raw = findLivePluginEntry()
      if (!raw || typeof store?.updatePluginState !== 'function') return
      raw.updating = false
      await store.updatePluginState(Plugin.id, raw)
    } catch {}
  }

  /**
   * 元数据 Proxy 的 getPlugin() 有 1 秒对象缓存，直接写 Plugin.status 可能把更新前
   * 的旧快照（含 updating=true、旧版本号）写回插件列表。状态写入统一走 store：
   * 取列表中的实时条目，原地改 status（保留对象身份）后交回 store 持久化。
   * 找到实时条目后即使保存失败也不回退到元数据 Proxy，避免旧快照再次替换条目。
   */
  const writePluginStatus = async (value) => {
    try {
      const store = Plugins.usePluginsStore?.()
      const raw = findLivePluginEntry()
      if (raw && typeof store?.updatePluginState === 'function') {
        raw.status = value
        raw.updating = false
        try {
          await store.updatePluginState(Plugin.id, raw)
        } catch (error) {
          console.warn(`[${Plugin.name}]`, '保存插件状态失败；已保留实时条目，不回退到元数据 Proxy', error)
        }
        return
      }
    } catch {}
    try {
      Plugin.status = value
    } catch {}
  }

  /** 读取实时状态；同样避开 Proxy 缓存返回的旧值 */
  const readPluginStatus = () => {
    const raw = findLivePluginEntry()
    if (raw && typeof raw.status === 'number') return raw.status
    try {
      return Plugin.status
    } catch {
      return 1
    }
  }

  /** 幂等地恢复长驻运行时：连接监听、周期检查，并清理 GUI 可能残留的更新标记 */
  const ensureRuntime = async () => {
    ensureConnectionsHandler()
    startSweepTimer()
    await healPluginEntry()
  }

  /**
   * 确保运行时映射可用；不可用时返回 false，调用方应中止而非入队，
   * 而不是让计算任务把「没有候选」当成真实结果清空缓存与映射。
   */
  const ensureRuntimeReady = async () => {
    await ensureRuntime()
    if (hasRuntimeMapping()) return true
    try {
      const kernel = Plugins.useKernelApiStore()
      if (kernel.running && (await reconstructRuntimeFromConfig())) return true
    } catch {}
    return false
  }

  /** 客户端退出时可能用内存中的旧元数据回写 plugins.yaml，这里自愈配置项与版本号 */
  const ensurePluginMetadata = async () => {
    try {
      const store = Plugins.usePluginsStore?.()
      const list = store?.plugins
      if (!Array.isArray(list)) return
      const raw = list.find((item) => item && item.id === Plugin.id)
      if (!raw) return
      const next = Plugins.deepClone(raw)
      // 顺手清掉「更新全部」可能留下的转圈标记，避免元数据自愈把它写回去
      next.updating = false
      const configuration = Array.isArray(next.configuration) ? next.configuration : []
      const obsolete = new Set(['ServerPort', 'RuleSetInterval', 'QualityWorkers'])
      next.configuration = configuration.filter((item) => item && !obsolete.has(item.key))
      const ensureItem = (item) => {
        if (!next.configuration.some((existing) => existing && existing.key === item.key)) {
          next.configuration.push(item)
        }
      }
      ensureItem({
        id: 'ID_dbn_metric',
        title: '最优节点类型',
        description:
          '延迟：最小延迟；下载质量：真实下载取最大吞吐；综合评分：吞吐与延迟加权。默认综合评分。切换后需要重新测试。',
        key: 'MetricType',
        component: 'Radio',
        value: 'Balanced',
        options: ['延迟,Latency', '下载质量,Quality', '综合评分,Balanced'],
      })
      ensureItem({
        id: 'ID_dbn_autostart',
        title: '跟随 GUI 自动启动',
        description: '开启后每次启动 GUI 时自动开始域名监控；默认关闭。停止状态下不注入分流规则。',
        key: 'AutoStartup',
        component: 'Switch',
        value: false,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_qpre',
        title: '质量模式延迟预筛数量',
        description: '先按延迟筛选出最快的 N 个节点再做串行下载测速，默认 6；0 表示对全部节点测速。',
        key: 'QualityPreFilterMax',
        component: 'Input',
        value: '6',
        options: [],
      })
      const metric = next.configuration.find((item) => item && item.key === 'MetricType')
      if (metric) {
        metric.options = ['延迟,Latency', '下载质量,Quality', '综合评分,Balanced']
      }
      next.version = DAO_PLUGIN_VERSION
      if (
        JSON.stringify(next.configuration) === JSON.stringify(raw.configuration) &&
        next.version === raw.version
      ) {
        return
      }
      // 同样原地写入实时条目（保留对象身份），避免在 onReady/onEnabled 的 await
      // 期间替换条目，使 GUI 的 running/loading 复位落在旧对象上。见 healPluginEntry。
      if (typeof store?.updatePluginState === 'function') {
        raw.updating = false
        raw.configuration = next.configuration
        raw.version = next.version
        await store.updatePluginState(Plugin.id, raw)
      } else {
        await store.editPlugin(Plugin.id, next)
      }
      log('info', '已自动更新插件配置项/版本信息')
    } catch (error) {
      console.warn(`[${Plugin.name}]`, '更新插件元数据失败', error)
    }
  }

  // ---------------------------------------------------------------------------
  // 调试详情
  // ---------------------------------------------------------------------------

  const escapeCell = (value) => String(value ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ')

  const renderEntryMarkdown = (entry) => {
    if (!entry) return '没有找到该域名的记录'
    const lines = []
    lines.push(`### 基本信息`)
    lines.push(`- 域名：\`${entry.domain}\``)
    lines.push(`- 状态：${entry.status}${entry.refreshing ? '（刷新中）' : ''}`)
    lines.push(`- 最优类型：${DAO_METRIC_TEXT[entry.metric] || entry.metric}`)
    lines.push(`- 测试地址：\`${entry.testUrl || '-'}\``)
    lines.push(
      `- 缓存：${entry.updatedAt ? new Date(entry.updatedAt).toLocaleString() : '-'} → ${entry.expiresAt ? new Date(entry.expiresAt).toLocaleString() : '-'}`,
    )
    lines.push(`- 选中节点：${entry.chosen || '-'}`)
    if (entry.score !== null && entry.score !== undefined) lines.push(`- 评分：${Number(entry.score).toFixed(2)}`)
    if (entry.reason) lines.push(`- 备注：${entry.reason}`)
    lines.push(`- 缓存指纹：\`${entry.fingerprint || '-'}\``)
    const scope = entry.scope || {}
    lines.push('')
    lines.push(`### 原链路（插件介入前）`)
    lines.push(`- 类型：${scope.kind === 'final' ? '默认兜底 route.final' : '路由规则'}`)
    lines.push(`- 命中规则：\`${escapeCell(scope.rule || '-')}\``)
    lines.push(`- 规则目标出站组：${scope.outbound || '-'}`)
    lines.push(`- 实际链路：${(scope.chains || []).join(' → ') || '-'}`)
    lines.push(`- 端口/协议：${scope.port || '-'} / ${scope.network || '-'}`)
    lines.push(`- 候选闭包（${entry.candidates?.length || 0}）：${(entry.candidates || []).slice(0, 60).join('、') || '-'}`)
    const mapped = Object.values(runtime.slotDomains).some(
      (list) => Array.isArray(list) && list.includes(entry.domain),
    )
    const expired = !!entry.expiresAt && Date.now() >= entry.expiresAt
    lines.push(
      `- 映射状态：${mapped ? (expired ? '已写入（缓存已过期，沿用旧节点）' : '已写入') : '未写入'}`,
    )
    lines.push(`- 最近命中映射：${entry.appliedAt ? new Date(entry.appliedAt).toLocaleString() : '未观察到'}`)
    if (entry.observedNode) lines.push(`- 当前实际节点：${entry.observedNode}`)
    lines.push('')
    lines.push(`### 候选与结果（${entry.results?.length || 0}）`)
    if (entry.results?.length) {
      lines.push('| 节点 | 结果 | 延迟(ms) | 速度(KB/s) | 下载(字节) | 状态 | TTFB(ms) | 样本 | 错误 |')
      lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |')
      for (const item of entry.results) {
        lines.push(
          `| ${escapeCell(item.node)} | ${item.ok ? '✅' : '❌'} | ${item.delay ?? '-'} | ${item.speedKbps ? Number(item.speedKbps).toFixed(1) : '-'} | ${item.bytes || '-'} | ${item.status || '-'} | ${item.ttfbMs ?? '-'} | ${item.samples || '-'} | ${escapeCell(item.error || '')} |`,
        )
      }
    } else {
      lines.push('暂无结果')
    }
    return lines.join('\n')
  }

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------

  const createDashboard = () => {
    const component = {
      template: `
      <div style="display:flex;flex-direction:column;gap:8px;height:100%;overflow:auto;padding:4px;">
        <Card title="运行状态">
          <template #extra>
            <Button size="small" @click="refresh">刷新</Button>
            <Button size="small" type="primary" :disabled="!coreRunning" @click="restartCore">重启内核</Button>
          </template>
          <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;padding:10px;">
            <div><div style="opacity:.6">监控</div><b>{{ paused ? '已停止' : '运行中' }}</b></div>
            <div><div style="opacity:.6">跟随启动</div><b>{{ autoStartupText }}</b></div>
            <div><div style="opacity:.6">注入状态</div><b>{{ injected ? '已注入' : '未注入' }}</b></div>
            <div><div style="opacity:.6">最优类型</div><b>{{ metricText }}</b></div>
            <div><div style="opacity:.6">缓存 TTL</div><b>{{ ttlText }}</b></div>
            <div><div style="opacity:.6">注入方式</div><b>{{ ruleSetText }}</b></div>
            <div><div style="opacity:.6">测速入口</div><b>{{ testText }}</b></div>
            <div><div style="opacity:.6">缓存域名</div><b>{{ domainCount }}</b></div>
            <div><div style="opacity:.6">队列 / 进行中</div><b>{{ queueText }}</b></div>
            <div><div style="opacity:.6">节点健康</div><b>{{ healthText }}</b></div>
          </div>
          <div v-if="!paused && !injected && coreRunning" style="margin:8px;padding:8px;border-radius:6px;background:rgba(255,170,0,.12);color:#d48806;">
            监控已启动，但当前内核尚未注入分流规则，请点击右上角「重启内核」应用。
          </div>
          <div v-if="paused && coreRunning" style="margin:8px;padding:8px;border-radius:6px;background:rgba(128,128,128,.12);opacity:.8;">
            插件已停止，当前不应用分流规则。点击「启动」恢复运行（如需注入会提示重启内核）。
          </div>
          <div v-if="injectionError" style="margin:8px;color:#d4380d;">最近一次注入错误：{{ injectionError }}</div>
        </Card>

        <Card title="域名缓存">
          <template #extra>
            <Input v-model="keyword" size="small" placeholder="搜索域名" style="width:220px" clearable />
            <Button size="small" @click="recomputeAll">重新计算</Button>
            <Button size="small" @click="clearCache">清空缓存</Button>
          </template>
          <Table :columns="columns" :data-source="rows" style="max-height:42vh;" />
          <div style="padding:8px 8px 0;font-size:12px;opacity:.65;line-height:1.7;">
            <div>映射：✅ 缓存有效且已写入 · ⚠️ 缓存已过期，旧映射继续生效并等待刷新 · ⏳ 尚未写入 · 暂停。</div>
            <div>过期条目不会立即断流；后台刷新成功后替换节点，刷新失败则暂时沿用旧节点。</div>
          </div>
          <div v-if="!rows.length" style="padding:24px;text-align:center;opacity:.5;">暂无缓存域名</div>
          <div v-if="totalRows > rows.length" style="padding:8px;text-align:center;opacity:.5;">仅显示最近 {{ rows.length }} / {{ totalRows }} 条，请用搜索缩小范围</div>
        </Card>

        <Card title="策略组选择">
          <template #extra>
            <span style="opacity:.6;font-size:12px;">候选范围 = 规则目标出站组的递归闭包；Selector 手动固定会按策略跳过</span>
          </template>
          <Table :columns="groupColumns" :data-source="groups" />
          <div style="padding:8px;font-size:12px;opacity:.65;line-height:1.7;">
            <div>固定判定：<b>手动固定</b> = Selector 的当前选择是具体节点且不是默认项，按当前策略会跳过该组下的域名；<b>自动</b> = 指向默认项/子组，会从组内为域名挑最优；<b>自动测速</b> = URLTest 组，由 sing-box 自动选节点。</div>
            <div>管控域名：按「规则目标出站组」统计。插件按域名直接指定节点，<b>不会修改策略组自身的当前选择</b>。</div>
          </div>
        </Card>

        <Card title="调试日志">
          <template #extra>
            <Button size="small" @click="clearLogs">清空日志</Button>
          </template>
          <div style="height:260px;overflow:auto;font-family:monospace;font-size:12px;padding:8px;line-height:1.7;">
            <div v-for="(item, index) in visibleLogs" :key="index" :style="{ color: levelColor(item.level) }">
              [{{ timeText(item.time) }}] {{ item.message }}
            </div>
            <div v-if="!visibleLogs.length" style="opacity:.5;">暂无日志</div>
          </div>
        </Card>
      </div>`,
      setup() {
        const keyword = ref('')
        const tick = ref(0)
        let timer = 0

        onMounted(() => {
          timer = setInterval(() => {
            tick.value++
          }, 1000)
        })
        onUnmounted(() => {
          if (timer) clearInterval(timer)
        })

        const statusText = (status) => {
          const map = {
            active: '缓存有效',
            refreshing: '刷新中',
            expired: '已过期（沿用）',
            stale: '已过期',
            pending: '计算中',
            failed: '失败',
            invalid: '已失效',
          }
          return map[status] || status
        }

        const columns = [
          { title: '域名', key: 'domain', minWidth: '220px' },
          {
            title: '状态',
            key: 'status',
            align: 'center',
            customRender: ({ value }) => {
              const color =
                value === 'active' ? 'green' : value === 'expired' ? 'orange' : value === 'refreshing' || value === 'pending' ? 'blue' : value === 'failed' ? 'red' : 'default'
              return h(resolveComponent('Tag'), { color }, () => statusText(value))
            },
          },
          {
            title: '类型',
            key: 'metric',
            align: 'center',
            customRender: ({ value }) => DAO_METRIC_TEXT[value] || value || '-',
          },
          { title: '最优节点', key: 'chosen', minWidth: '180px' },
          { title: '延迟(ms)', key: 'delay', align: 'center' },
          { title: '速度(KB/s)', key: 'speed', align: 'center' },
          { title: '评分', key: 'score', align: 'center' },
          { title: '规则目标', key: 'outbound', minWidth: '140px' },
          { title: '候选', key: 'candidates', align: 'center' },
          { title: '命中规则', key: 'rule', minWidth: '220px' },
          {
            title: '过期时间',
            key: 'expiresAt',
            align: 'center',
            customRender: ({ value }) => (value ? Plugins.formatRelativeTime(value) : '-'),
          },
          {
            title: '映射',
            key: 'applied',
            align: 'center',
            customRender: ({ value }) => value || '⏳',
          },
          {
            title: '操作',
            key: 'action',
            align: 'center',
            customRender: ({ record }) =>
              h(resolveComponent('Button'), { size: 'small', type: 'text', onClick: () => showDetail(record.domain) }, () => '详情'),
          },
        ]

        const rows = computed(() => {
          tick.value
          const text = keyword.value.trim().toLowerCase()
          const pausedNow = state.paused
          const now = Date.now()
          const mappedDomains = new Set()
          for (const list of Object.values(runtime.slotDomains)) {
            if (Array.isArray(list)) for (const domain of list) mappedDomains.add(domain)
          }
          const list = Object.values(state.domains)
            .filter((entry) => entry && entry.domain && (!text || entry.domain.includes(text)))
            .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0))
          return list.slice(0, 300).map((entry) => {
            const chosenRow = (entry.results || []).find((item) => item.node === entry.chosen)
            const expired = !!entry.expiresAt && now >= entry.expiresAt
            const mapped = mappedDomains.has(entry.domain)
            const status = entry.refreshing
              ? 'refreshing'
              : entry.status === 'active' && expired
                ? mapped
                  ? 'expired'
                  : 'stale'
                : entry.status
            return {
              id: entry.domain,
              domain: entry.domain,
              status,
              metric: entry.metric,
              chosen: entry.chosen || '-',
              delay: chosenRow?.delay ?? '-',
              speed: chosenRow?.speedKbps ? Number(chosenRow.speedKbps).toFixed(1) : '-',
              score: entry.score !== null && entry.score !== undefined ? Number(entry.score).toFixed(1) : '-',
              outbound: entry.scope?.outbound || '-',
              candidates: entry.candidates?.length || 0,
              rule: entry.scope?.rule || '-',
              expiresAt: entry.expiresAt,
              applied: pausedNow ? '暂停' : mapped ? (expired ? '⚠️' : '✅') : '⏳',
            }
          })
        })

        const totalRows = computed(() => {
          tick.value
          return Object.keys(state.domains).length
        })

        const visibleLogs = computed(() => state.logs.slice(0, 300))

        const groups = computed(() => {
          tick.value
          const proxies = getProxies()
          const entries = Object.values(state.domains)
          return Object.values(proxies)
            .filter((proxy) => proxy && Array.isArray(proxy.all))
            .map((proxy) => {
              const type = String(proxy.type || '')
              const isSelector = type.toLowerCase() === 'selector'
              const now = proxy.now || ''
              const first = proxy.all[0] || ''
              const nowProxy = proxies[now]
              const nowIsLeaf = !!nowProxy && !Array.isArray(nowProxy.all)
              const manuallyPinned = isSelector && now !== first && nowIsLeaf
              const closure = resolveClosure(proxy.name, proxies)
              const healthChecked = closure.filter((tag) => state.nodeHealth[tag]).length
              const healthOk = closure.filter((tag) => state.nodeHealth[tag]?.ok).length
              let cached = 0
              let active = 0
              for (const entry of entries) {
                if (!entry || entry.scope?.outbound !== proxy.name) continue
                if (entry.status === 'active' || entry.status === 'pending') cached++
                if (entry.status === 'active') active++
              }
              return {
                id: proxy.name,
                name: proxy.name,
                type: type || 'Group',
                now,
                default: isSelector ? first : '-',
                state: isSelector ? (manuallyPinned ? '手动固定' : '自动') : '自动测速',
                candidates: closure.length,
                health: healthChecked ? `${healthOk}/${healthChecked}` : '-',
                managed: cached ? `${active}/${cached}` : '0',
              }
            })
            .sort((a, b) => (a.name > b.name ? 1 : -1))
        })

        const groupColumns = [
          { title: '策略组', key: 'name', minWidth: '160px' },
          { title: '类型', key: 'type', align: 'center' },
          { title: '当前选择', key: 'now', minWidth: '160px' },
          { title: '默认项', key: 'default', minWidth: '160px' },
          {
            title: '固定判定',
            key: 'state',
            align: 'center',
            customRender: ({ value }) =>
              h(
                resolveComponent('Tag'),
                {
                  color: value === '手动固定' ? 'orange' : value === '自动测速' ? 'blue' : 'green',
                },
                () => value,
              ),
          },
          { title: '闭包节点', key: 'candidates', align: 'center' },
          { title: '健康通过', key: 'health', align: 'center' },
          { title: '管控域名（生效/缓存）', key: 'managed', align: 'center' },
        ]

        const levelColor = (level) => {
          if (level === 'error') return '#d4380d'
          if (level === 'warn') return '#d48806'
          if (level === 'debug') return '#888'
          return 'inherit'
        }

        const timeText = (time) => {
          const date = new Date(time)
          return date.toLocaleTimeString()
        }

        const showDetail = (domain) => {
          const entry = state.domains[domain]
          Plugins.alert(domain, renderEntryMarkdown(entry), { type: 'markdown' })
        }

        const refresh = () => {
          tick.value++
        }

        const restartCore = async () => {
          await RestartCore()
        }

        const recomputeAll = async () => {
          await RecomputeAll()
        }

        const clearCache = async () => {
          await ClearCache()
        }

        const clearLogs = async () => {
          state.logs.splice(0, state.logs.length)
          await saveState()
        }

        return {
          keyword,
          columns,
          rows,
          totalRows,
          visibleLogs,
          groups,
          groupColumns,
          levelColor,
          timeText,
          refresh,
          restartCore,
          recomputeAll,
          clearCache,
          clearLogs,
          showDetail,
          paused: computed(() => (tick.value, state.paused)),
          autoStartupText: computed(() => (tick.value, readConfig().autoStartup ? '开' : '关')),
          injected: computed(() => (tick.value, runtime.injected)),
          coreRunning: computed(() => (tick.value, Plugins.useKernelApiStore().running)),
          metricText: computed(() => (tick.value, DAO_METRIC_TEXT[readConfig().metric])),
          ttlText: computed(() => (tick.value, Math.round(readConfig().ttlMs / 60000) + ' 分钟')),
          ruleSetText: computed(
            () => (tick.value, `${Object.keys(runtime.slotNodes).length} 个本地规则集`),
          ),
          testText: computed(() => (tick.value, runtime.testPort ? '127.0.0.1:' + runtime.testPort : '-')),
          domainCount: computed(() => (tick.value, Object.keys(state.domains).length)),
          queueText: computed(() => (tick.value, runtime.queue.length + ' / ' + runtime.inflight.size)),
          healthText: computed(() => {
            tick.value
            const values = Object.values(state.nodeHealth)
            return `${values.filter((item) => item?.ok).length} / ${values.length}`
          }),
          injectionError: computed(() => (tick.value, runtime.lastInjectionError)),
        }
      },
    }

    return Plugins.modal(
      {
        title: Plugin.name,
        maskClosable: true,
        submit: false,
        width: '90',
        height: '90',
        cancelText: '关闭',
      },
      {
        default: () => h(component),
      },
    )
  }

  // ---------------------------------------------------------------------------
  // 菜单动作
  // ---------------------------------------------------------------------------

  const Start = async () => {
    await loadState()
    await ensureRuntime()
    const kernel = Plugins.useKernelApiStore()
    if (kernel.running) {
      if (!hasRuntimeMapping()) await reconstructRuntimeFromConfig()
      runtime.injected = hasRuntimeMapping() && (await coreConfigHasInjection())
      if (!runtime.injected) {
        const ok = await Plugins.confirm(
          '启动域名最优节点',
          '需要重启内核以注入分流规则和测速入口，重启会断开当前所有连接。是否继续？',
        ).catch(() => false)
        if (!ok) {
          log('info', '已取消启动（未重启内核）')
          return readPluginStatus()
        }
        state.paused = false
        runtime.stopRequested = false
        runtime.statusEpoch++
        await writePluginStatus(1)
        await saveState()
        try {
          await kernel.restartCore()
          log('info', '已启动域名监控，并重启内核注入分流规则')
          Plugins.message.success('域名最优节点：已启动')
        } catch (error) {
          Plugins.message.error(String(error?.message || error))
        }
        return 1
      }
    }
    state.paused = false
    runtime.stopRequested = false
    runtime.statusEpoch++
    rebuildMappings()
    await writePluginStatus(1)
    await saveState()
    if (!kernel.running) {
      log('info', '已启动域名监控；内核未运行，将在下次启动内核时注入分流规则')
    } else {
      log('info', '已启动域名监控，缓存映射已恢复')
    }
    Plugins.message.success('域名最优节点：已启动')
    return 1
  }

  const Stop = async () => {
    await loadState()
    await ensureRuntime()
    state.paused = true
    runtime.stopRequested = true
    runtime.metricEpoch++
    runtime.statusEpoch++
    runtime.queue.length = 0
    resetOrphanRefreshing()
    for (const cancelId of runtime.cancelIds) {
      try {
        Plugins.HttpCancel(cancelId)
      } catch {}
    }
    markPendingStale('监控已停止，等待重新计算')
    await clearMappings('停止监控')
    runtime.injected = false
    await writePluginStatus(2)
    await saveState()

    const kernel = Plugins.useKernelApiStore()
    if (kernel.running && (await coreConfigHasInjection())) {
      const ok = await Plugins.confirm(
        '停止域名最优节点',
        '需要重启内核以移除已注入的分流规则和测速入口，重启会断开当前所有连接。是否继续？',
      ).catch(() => false)
      if (ok) {
        try {
          await kernel.restartCore()
          log('info', '已停止域名监控，并重启内核移除注入')
        } catch (error) {
          log('warn', `重启内核失败：${error?.message || error}`)
        }
      } else {
        log('warn', '未重启内核：注入项将在下次内核启动时移除（当前已停止，不会生效）')
      }
    }
    log('info', '已停止域名监控，映射已清空')
    return 2
  }

  const archiveEntries = (reason) => {
    const entries = Object.values(state.domains)
    const archived = entries.map((entry) => ({ ...entry, archivedAt: Date.now(), archiveReason: reason }))
    state.archived.unshift(...archived)
    if (state.archived.length > 300) state.archived.splice(300)
    for (const domain of Object.keys(state.domains)) delete state.domains[domain]
  }

  const ClearCache = async () => {
    await loadState()
    const ok = await Plugins.confirm('清空缓存', '将删除所有域名缓存并清空当前映射，测试记录会归档保留。是否继续？')
    if (!ok) return
    archiveEntries('手动清空')
    runtime.queue.length = 0
    await clearMappings('手动清空')
    await saveState()
    Plugins.message.success('缓存已清空')
  }

  const RecomputeAll = async () => {
    await loadState()
    if (!(await ensureRuntimeReady())) {
      log('warn', '重新计算已取消：运行时映射未就绪（未注入或热更新后尚未恢复），缓存与映射保持不变')
      Plugins.message.warn('运行时映射未就绪，无法重新计算；请先启动插件或重启内核后再试')
      return
    }
    const ok = await Plugins.confirm('重新计算', '将把所有已缓存域名重新测试；重新计算期间继续沿用当前映射。是否继续？',)
    if (!ok) return
    let count = 0
    for (const [domain, entry] of Object.entries(state.domains)) {
      if (!entry || entry.status === 'pending') continue
      if (!entry.scope?.outbound) {
        entry.status = 'stale'
        entry.reason = '缺少原链路信息，等待重新访问'
        removeMapping(domain)
        continue
      }
      entry.refreshing = true
      entry.expiresAt = 0
      enqueue({ domain, scope: entry.scope, force: true, reason: 'manual' })
      count++
    }
    log('info', `已加入重算队列：${count} 个域名`)
    Plugins.message.success(`已加入重算队列：${count} 个域名`)
    scheduleSave()
  }

  const RestartCore = async () => {
    const kernel = Plugins.useKernelApiStore()
    if (!kernel.running) {
      Plugins.message.warn('内核未运行')
      return
    }
    const ok = await Plugins.confirm('重启内核', '重启会断开当前所有连接，是否继续？')
    if (!ok) return
    await saveState()
    try {
      await kernel.restartCore()
    } catch (error) {
      Plugins.message.error(String(error?.message || error))
    }
  }

  const bestFromCachedResults = (entry, metric) => {
    const rows = Array.isArray(entry.results) ? entry.results : []
    if (!rows.length) return null
    if (metric === 'Latency') {
      if (!rows.some((row) => row.latencyOk && Number(row.delay) > 0)) return null
    } else if (!rows.some((row) => row.downloadOk && Number(row.speedKbps) > 0)) {
      return null
    }
    const result = chooseBest(metric, rows, entry.chosen)
    if (!result.best) return null
    const chosen = result.best.node
    if (runtime.slots[chosen] === undefined) return null
    return result.best
  }

  const switchMetric = async (metric) => {
    await loadState()
    if (!(await ensureRuntimeReady())) {
      log(
        'warn',
        `最优类型已切换为「${DAO_METRIC_TEXT[metric] || metric}」，但运行时映射未就绪，本次不重算；缓存与映射保持不变，恢复后自动按新类型刷新`,
      )
      Plugins.message.warn('运行时映射未就绪，最优类型已保存；注入恢复后会自动按新类型重算')
      return
    }
    runtime.metricEpoch++
    runtime.queue.length = 0
    resetOrphanRefreshing()
    for (const cancelId of runtime.cancelIds) {
      try {
        Plugins.HttpCancel(cancelId)
      } catch {}
    }
    const settings = readConfig()
    let reused = 0
    let queued = 0
    for (const [domain, entry] of Object.entries(state.domains)) {
      if (!entry) continue
      if (entry.status === 'pending') {
        // 指标已变化，旧的 pending 结果不再有效，直接失效等待重新访问
        invalidateEntry(domain, entry, '最优类型已变化，等待重新计算')
        continue
      }
      if (entry.metric === metric && entry.status === 'active' && entry.chosen && Date.now() < entry.expiresAt) {
        if (runtime.slots[entry.chosen] !== undefined) continue
      }
      const best = bestFromCachedResults(entry, metric)
      if (best) {
        entry.metric = metric
        entry.chosen = best.node
        entry.score = Number.isFinite(best.score) ? best.score : null
        entry.status = 'active'
        entry.expiresAt = Math.min(entry.expiresAt || Date.now() + settings.ttlMs, Date.now() + settings.ttlMs)
        entry.refreshing = false
        entry.reason = '已复用已有测速结果'
        entry.appliedAt = null
        entry.observedNode = null
        applyMapping(domain, best.node)
        reused++
        continue
      }
      entry.metric = metric
      entry.expiresAt = 0
      entry.refreshing = true
      entry.appliedAt = null
      entry.observedNode = null
      if (entry.scope?.outbound) {
        enqueue({ domain, scope: entry.scope, force: true, reason: 'metric' })
        queued++
      } else {
        entry.status = 'stale'
        entry.refreshing = false
        entry.reason = '缺少原链路信息，等待重新访问'
      }
    }
    rebuildMappings()
    await closeAllConnections()
    log(
      'info',
      `最优类型切换为「${DAO_METRIC_TEXT[metric] || metric}」：复用 ${reused} 个缓存，${queued} 个等待重新计算`,
    )
    scheduleSave()
  }

  const markPendingStale = (reason) => {
    for (const entry of Object.values(state.domains)) {
      if (entry?.status === 'pending') {
        entry.status = 'stale'
        entry.expiresAt = 0
        entry.refreshing = false
        entry.reason = reason
      }
    }
  }

  // ---------------------------------------------------------------------------
  // 生命周期
  // ---------------------------------------------------------------------------

  const onRun = async () => {
    try {
      await loadState()
      await ensureRuntime()
      const kernel = Plugins.useKernelApiStore()
      if (kernel.running && !state.paused) {
        if (!hasRuntimeMapping()) await reconstructRuntimeFromConfig()
        runtime.injected = hasRuntimeMapping() && (await coreConfigHasInjection())
      } else if (state.paused) {
        runtime.injected = false
      }
      // 面板打开时补一次检查：GUI 窗口隐藏/锁屏期间定时器可能被挂起
      if (!state.paused) sweep().catch(() => {})
      if (runtime.dashboardModal) {
        try {
          runtime.dashboardModal.destroy()
        } catch {}
      }
      runtime.dashboardModal = createDashboard()
      runtime.dashboardModal.open()
    } catch (error) {
      Plugins.message.error(String(error?.message || error))
    }
  }

  const onReady = async () => {
    await ensurePluginMetadata()
    await loadState()
    const settings = readConfig()
    state.paused = !settings.autoStartup
    runtime.stopRequested = false
    runtime.statusEpoch++
    runtime.authPass = `dao-${hashString(Plugin.id + ':test:v2')}`
    await ensureRuntime()
    const kernel = Plugins.useKernelApiStore()
    runtime.coreRunning = !!kernel.running
    await writePluginStatus(state.paused ? 2 : 1)
    log(
      'info',
      `插件已就绪（${DAO_PLUGIN_VERSION}，跟随 GUI 自动启动：${settings.autoStartup ? '开' : '关'}，当前${state.paused ? '已停止' : '运行中'}）`,
    )
    scheduleSave()
    if (kernel.running) {
      if (state.paused) {
        runtime.injected = false
      } else {
        if (!hasRuntimeMapping()) await reconstructRuntimeFromConfig()
        runtime.injected = hasRuntimeMapping() && (await coreConfigHasInjection())
        if (!runtime.injected) {
          Plugins.message.info('域名最优节点：需要重启内核后才能注入分流规则', 6000)
        }
      }
    }
  }

  const onEnabled = async () => {
    log('info', '插件已启用')
    await ensurePluginMetadata()
    await loadState()
    await ensureRuntime()
    if (state.paused) {
      Plugins.message.info('域名最优节点：插件已启用，但监控处于停止状态，请右键插件选择「启动」')
      return
    }
    setTimeout(async () => {
      try {
        const kernel = Plugins.useKernelApiStore()
        if (!kernel.running) return
        if (await coreConfigHasInjection()) return
        const ok = await Plugins.confirm(
          '域名最优节点',
          '插件已启用，需要重启内核以注入测速入口和分流域名集。是否立即重启？',
        ).catch(() => false)
        if (ok) await kernel.restartCore()
      } catch {}
    }, 800)
  }

  const onDisabled = async () => {
    await loadState()
    log('info', '插件已禁用')
    stopSweepTimer()
    state.paused = true
    runtime.stopRequested = true
    runtime.metricEpoch++
    runtime.statusEpoch++
    runtime.queue.length = 0
    resetOrphanRefreshing()
    await clearMappings('插件禁用')
    runtime.injected = false
    await saveState().catch(() => {})
    const kernel = Plugins.useKernelApiStore()
    if (kernel.running && (await coreConfigHasInjection())) {
      const ok = await Plugins.confirm(
        '域名最优节点',
        '插件已禁用，需要重启内核以移除分流规则。是否立即重启？',
      ).catch(() => false)
      if (ok) await kernel.restartCore().catch(() => {})
      else log('warn', '未重启内核：注入项将在下次内核启动时移除（当前已停止，不会生效）')
    }
  }

  const onBeforeCoreStart = async (config, profile) => {
    await loadState()
    await ensureRuntime()
    // 没有可用的状态文件时（首次安装/热重载后），以「跟随 GUI 自动启动」为准，
    // 避免热重载后默认 paused=false 导致停止状态下意外注入。
    if (!runtime.stateLoadedFromFile) state.paused = !readConfig().autoStartup
    // 只有运行状态下才注入；停止状态返回原配置，内核中不保留任何插件内容
    if (state.paused) {
      resetRuntimeMapping()
      log('info', '插件处于停止状态，本次内核启动不注入分流规则')
      return config
    }
    return prepareInjection(config, profile)
  }

  const onCoreStarted = async () => {
    await loadState()
    runtime.coreRunning = true
    runtime.stopRequested = false
    await sleep(800)
    if (state.paused) {
      log('info', '内核已启动：插件处于停止状态，未注入分流规则')
    } else {
      try {
        if (!hasRuntimeMapping()) await reconstructRuntimeFromConfig()
        runtime.injected = hasRuntimeMapping() && (await coreConfigHasInjection())
        if (runtime.injected) {
          runtime.injectedAt = Date.now()
          log('info', '内核已启动，分流规则已注入')
        } else {
          log('warn', '内核已启动，但插件运行时映射未初始化或配置中未找到注入项，请重启内核以使插件生效')
        }
      } catch (error) {
        log('warn', `检查注入状态失败：${error?.message || error}`)
      }
    }
    await ensureRuntime()
    if (!state.paused) {
      await writePluginStatus(1)
      const pinnedGroups = findPinnedGroups()
      if (pinnedGroups.length) {
        log(
          'warn',
          `检测到手动固定的策略组：${pinnedGroups.join('、')}；按当前「手动固定节点判定」配置，这些组下的域名会被跳过。`,
        )
        Plugins.message.warn(
          `检测到策略组被手动固定：${pinnedGroups.join('、')}。如需按域名优化，请把组切回默认项，或把插件配置「手动固定节点判定」改为「仅规则级固定」。`,
          8000,
        )
      }
    }
  }

  const onCoreStopped = async () => {
    await loadState()
    runtime.coreRunning = false
    runtime.injected = false
    runtime.stopRequested = true
    runtime.metricEpoch++
    runtime.statusEpoch++
    runtime.queue.length = 0
    resetOrphanRefreshing()
    for (const cancelId of runtime.cancelIds) {
      try {
        Plugins.HttpCancel(cancelId)
      } catch {}
    }
    markPendingStale('内核已停止，等待重新计算')
    runtime.testPort = 0
    runtime.testInboundTag = ''
  }

  const onConfigure = async (config, old) => {
    try {
      await loadState()
      const newMetric = String(config?.MetricType || 'Balanced')
      if (String(old?.AutoStartup) !== String(config?.AutoStartup)) {
        log('info', `跟随 GUI 自动启动已${config?.AutoStartup ? '开启' : '关闭'}，下次启动 GUI 时生效`)
        Plugins.message.info('跟随 GUI 自动启动设置已保存，下次启动 GUI 时生效')
      }
      if (String(old?.MetricType) !== String(config?.MetricType)) {
        const metric = ['Latency', 'Quality', 'Balanced'].includes(newMetric) ? newMetric : 'Balanced'
        await switchMetric(metric)
      }
      if (String(old?.TestPort) !== String(config?.TestPort)) {
        log('warn', '测速入口起始端口已修改，需要重启内核后生效')
        Plugins.message.warn('测速入口端口已修改，请重启内核后生效')
      }
      if (String(old?.IncludeUDP) !== String(config?.IncludeUDP)) {
        log('warn', 'UDP 开关已修改，需要重启内核后生效')
      }
      if (String(old?.ExcludeNodes) !== String(config?.ExcludeNodes)) {
        log('warn', '排除节点已修改，将在下次重新计算时生效')
      }
    } catch (error) {
      log('error', `应用插件配置失败：${error?.message || error}`)
    }
    return readPluginStatus()
  }

  const onDispose = async () => {
    runtime.disposed = true
    runtime.stopRequested = true
    runtime.statusEpoch++
    runtime.queue.length = 0
    for (const cancelId of runtime.cancelIds) {
      try {
        Plugins.HttpCancel(cancelId)
      } catch {}
    }
    for (const entry of Object.values(state.domains)) {
      if (entry) entry.refreshing = false
    }
    if (runtime.saveTimer) clearTimeout(runtime.saveTimer)
    runtime.saveTimer = 0
    stopSweepTimer()
    await saveState().catch(() => {})
    if (runtime.unregisterConnections) {
      try {
        runtime.unregisterConnections()
      } catch {}
      runtime.unregisterConnections = null
    }
    if (runtime.writeTimer) clearTimeout(runtime.writeTimer)
    runtime.writeTimer = 0
    // 「更新全部 / 重新加载」在 dispose 返回后才把带 updating=true 的快照写回缓存，
    // 延后一拍清理，避免更新按钮永久转圈；被删除或禁用时该调用会安全地无操作。
    setTimeout(() => {
      healPluginEntry().catch(() => {})
    }, 0)
  }

  return {
    onRun,
    onReady,
    onEnabled,
    onDisabled,
    onBeforeCoreStart,
    onCoreStarted,
    onCoreStopped,
    onConfigure,
    onDispose,
    Start,
    Stop,
    ClearCache,
    RecomputeAll,
    RestartCore,
  }
}
