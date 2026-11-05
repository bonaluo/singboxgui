/**
 * 域名最优节点（Domain Best Node）
 *
 * 目标：为每个访问域名自动挑选对该域名最优的境外出站节点，并缓存结果。
 *
 * 工作原理：
 *  1. 通过 Clash API 的 /connections 观察新连接，读取 rule / chains / metadata.host，
 *     还原「原链路」：命中的规则、目标出站组、实际节点。
 *  2. 命中直连/拒绝、规则直接指向具体节点、链路中存在手动固定的 Selector 时跳过。
 *  3. 否则在后台异步测试候选节点：
 *       - 延迟模式：/proxies/{node}/delay?url=https://<域名>/
 *       - 质量模式：先用延迟接口剔除不可用节点，再通过每个节点独立的本地测速入口
 *         真实下载目标域名页面，按吞吐排序。
 *  4. 结果写入 data/third/<id>/state.json，并把域名写入对应节点的远程规则集文件；
 *     sing-box 每 N 秒热加载规则集，无需重启内核即可让新映射对「新连接」生效。
 *  5. onBeforeCoreStart 时注入规则集定义、测速入口、测速 selector 和置顶路由规则；
 *     导出配置（共享到手机等）不会经过该钩子，因此不会污染导出。
 *
 * 安全兜底：
 *  - 注入过程任何异常都回退原配置，不会导致内核启动失败。
 *  - 规则集服务起不来时，onBeforeCoreStart 跳过注入并记录错误。
 *  - 规则集使用 initial_path 本地文件兜底，服务短暂不可用也不影响内核启动。
 */

const DAO_DEFAULT_EXCLUDE = ['剩余流量', '距离下次重置', '套餐到期', '(^|\\s)官网：']
const DAO_PLUGIN_VERSION = 'v1.0.6'
const DAO_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** @type {EsmPlugin} */
export default (Plugin) => {
  const { reactive, ref, computed, h, resolveComponent, onMounted, onUnmounted } = Vue

  const BASE_DIR = `data/third/${Plugin.id}`
  const STATE_FILE = `${BASE_DIR}/state.json`
  const RULESET_DIR = `${BASE_DIR}/rulesets`
  const CACHE_DIR = `data/.cache/${Plugin.id}`

  const GROUP_TYPES = new Set(['selector', 'urltest'])
  const NON_PROXY_TYPES = new Set(['direct', 'block', 'dns'])
  const METRIC_TEXT = { Latency: '延迟', Quality: '下载质量' }

  // ---------------------------------------------------------------------------
  // 状态
  // ---------------------------------------------------------------------------

  const state = reactive({
    domains: {},
    logs: [],
    archived: [],
    paused: false,
  })

  const runtime = {
    loaded: false,
    saving: false,
    saveTimer: 0,

    prefix: 'dao',
    slots: {},
    slotNodes: {},
    slotDomains: {},
    slotVersion: {},
    contentCache: {},
    lastWritten: {},
    writeTimer: 0,
    writeDirty: new Set(),

    injected: false,
    injectedAt: 0,
    coreRunning: false,
    qualityWorkers: 0,
    testInboundTags: [],
    testPorts: [],

    serverStarted: false,
    serverPort: 0,
    serverError: '',

    queue: [],
    pumpRunning: false,
    inflight: new Set(),
    cancelIds: new Set(),
    stopRequested: false,
    metricEpoch: 0,

    skipLoggedAt: {},
    connIds: new Set(),
    unregisterConnections: null,
    lastInjectionError: '',
    dashboardModal: null,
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
    const rawMetric = String(Plugin.MetricType || 'Latency')
    const metric = rawMetric === 'Quality' ? 'Quality' : 'Latency'
    const rawPolicy = String(Plugin.ManualPinPolicy || 'chain')
    const policy = ['chain', 'rule', 'strict'].includes(rawPolicy) ? rawPolicy : 'chain'
    const exclude = Array.isArray(Plugin.ExcludeNodes)
      ? Plugin.ExcludeNodes.map((v) => String(v || '')).filter(Boolean)
      : DAO_DEFAULT_EXCLUDE
    const ignorePinGroups = Array.isArray(Plugin.IgnorePinGroups)
      ? Plugin.IgnorePinGroups.map((v) => String(v || '')).filter(Boolean)
      : []
    return {
      autoStartup: Plugin.AutoStartup === true,
      metric,
      ttlMs: toNumber(Plugin.CacheTTL, 60, 1, 1440) * 60 * 1000,
      latencyConcurrency: toNumber(Plugin.LatencyConcurrency, 8, 1, 32),
      latencyTimeout: toNumber(Plugin.LatencyTimeout, 3000, 500, 15000),
      qualityWorkers: toNumber(Plugin.QualityWorkers, 4, 1, 8),
      qualitySampleMs: toNumber(Plugin.QualitySampleMs, 3000, 1000, 15000),
      qualityMaxKB: toNumber(Plugin.QualityMaxKB, 2048, 64, 32768),
      qualityPreFilterMax: toNumber(Plugin.QualityPreFilterMax, 0, 0, 500),
      testPort: toNumber(Plugin.TestPort, 20124, 1024, 65535),
      serverPort: toNumber(Plugin.ServerPort, 20125, 1024, 65535),
      ruleSetInterval: toNumber(Plugin.RuleSetInterval, 15, 5, 3600),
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

  /** 链路中紧挨最终节点的第一个出站组（最近出站组） */
  const findNearestGroup = (chains, proxies) => {
    if (!Array.isArray(chains)) return ''
    for (let i = 1; i < chains.length; i++) {
      const proxy = proxies[chains[i]]
      if (proxy && Array.isArray(proxy.all)) return chains[i]
    }
    return ''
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
  // 原链路分析
  // ---------------------------------------------------------------------------

  const chainGroupPinned = (chains, proxies, policy) => {
    for (let i = chains.length - 1; i >= 0; i--) {
      const tag = chains[i]
      const proxy = proxies[tag]
      if (!proxy || !Array.isArray(proxy.all)) continue
      const type = String(proxy.type || '')
      if (type.toLowerCase() !== 'selector') continue
      if (isPinIgnoredGroup(tag)) continue
      const now = proxy.now
      const nowProxy = proxies[now]
      const nowIsLeaf = isLeafProxy(nowProxy)
      const isDefault = Array.isArray(proxy.all) && proxy.all[0] === now
      if (policy === 'strict') {
        if (!isDefault) return { pinned: true, group: tag, now }
      } else if (nowIsLeaf && !isDefault) {
        return { pinned: true, group: tag, now }
      }
    }
    return { pinned: false }
  }

  /** 根据记录下来的原链路推导候选节点：最近出站组的直接叶子成员 */
  const deriveCandidates = (scope, proxies) => {
    if (!scope) return []
    const groupTag = scope.candidateGroup || findNearestGroup(scope.chains || [], proxies)
    if (!groupTag) return []
    const group = proxies[groupTag]
    if (!group || !Array.isArray(group.all)) return []
    return [...new Set(group.all)].filter((tag) => {
      const proxy = proxies[tag]
      // 只取直接叶子成员，不递归展开子组
      if (!proxy || Array.isArray(proxy.all)) return false
      if (isExcludedNode(tag)) return false
      return runtime.slots[tag] !== undefined
    })
  }

  const isOwnRule = (rule) => String(rule || '').includes(`rule_set=${runtime.prefix}-rs-`)

  const analyzeConnection = (conn) => {
    const proxies = getProxies()
    const host = normalizeHost(conn?.metadata?.host)
    if (!host) return { skip: 'no-host' }
    if (isIgnorableHost(host)) return { skip: 'ignorable-host' }

    const chains = Array.isArray(conn.chains) ? conn.chains.filter(Boolean) : []
    const leaf = chains[0] || ''
    const rule = String(conn.rule || '')

    if (leaf === 'direct' || leaf === 'block') return { skip: 'direct-or-block', leaf }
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

    const pinned = chainGroupPinned(chains, proxies, readConfig().policy)
    if (pinned.pinned) return { skip: 'pinned-group', pinned }

    // 最近出站组：链表里紧挨最终节点的第一个组
    const candidateGroup = findNearestGroup(chains, proxies)
    if (!candidateGroup) return { skip: 'no-group', outbound }

    const scope = {
      kind,
      rule,
      outbound,
      candidateGroup,
      leaf,
      chains: chains.slice(0, 10),
      port: Number(conn?.metadata?.destinationPort) || 443,
      network: conn?.metadata?.network || 'tcp',
    }
    return {
      domain: host,
      scope,
      candidates: deriveCandidates(scope, proxies),
    }
  }

  const SKIP_TEXT = {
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
  }

  const logSkip = (domain, reason, extra) => {
    const key = `${domain}|${reason}`
    const now = Date.now()
    if (runtime.skipLoggedAt[key] && now - runtime.skipLoggedAt[key] < 10 * 60 * 1000) return
    runtime.skipLoggedAt[key] = now
    let text = SKIP_TEXT[reason] || reason
    if (reason === 'pinned-group' && extra?.pinned) {
      text += `（${extra.pinned.group} → ${extra.pinned.now}）`
    }
    log('debug', `跳过 ${domain}：${text}`, extra)
  }

  // ---------------------------------------------------------------------------
  // 持久化
  // ---------------------------------------------------------------------------

  const scheduleSave = () => {
    if (runtime.saveTimer) return
    runtime.saveTimer = setTimeout(() => {
      runtime.saveTimer = 0
      saveState()
    }, 1500)
  }

  const saveState = async () => {
    if (runtime.saving) {
      scheduleSave()
      return
    }
    runtime.saving = true
    try {
      await Plugins.MakeDir(BASE_DIR).catch(() => {})
      const payload = {
        version: 1,
        savedAt: Date.now(),
        paused: !!state.paused,
        domains: state.domains,
        logs: state.logs,
        archived: state.archived,
      }
      await Plugins.WriteFile(STATE_FILE, JSON.stringify(payload))
    } catch (error) {
      console.error(`[${Plugin.name}]`, '保存状态失败', error)
    } finally {
      runtime.saving = false
    }
  }

  const loadState = async () => {
    if (runtime.loaded) return
    runtime.loaded = true
    try {
      if (!(await Plugins.FileExists(STATE_FILE))) return
      const raw = JSON.parse(await Plugins.ReadFile(STATE_FILE))
      if (!raw || typeof raw !== 'object') return
      state.paused = !!raw.paused
      if (raw.domains && typeof raw.domains === 'object') Object.assign(state.domains, raw.domains)
      if (Array.isArray(raw.logs)) state.logs.splice(0, state.logs.length, ...raw.logs.slice(0, 2000))
      if (Array.isArray(raw.archived)) state.archived.splice(0, state.archived.length, ...raw.archived.slice(0, 300))
      for (const entry of Object.values(state.domains)) {
        if (entry?.status === 'pending') entry.status = 'stale'
      }
    } catch (error) {
      log('warn', `读取状态失败：${error?.message || error}`)
    }
  }

  // ---------------------------------------------------------------------------
  // 测速
  // ---------------------------------------------------------------------------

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

  const runLatencyTest = async (candidates, testUrl, config) => {
    const results = new Array(candidates.length)
    await Plugins.asyncPool(
      config.latencyConcurrency,
      candidates.map((node, index) => ({ node, index })),
      async ({ node, index }) => {
        const result = await delayTest(node, testUrl, config.latencyTimeout)
        results[index] = {
          node,
          stage: 'latency',
          ok: !!result.ok,
          delay: result.ok ? result.delay : null,
          error: result.ok ? '' : result.error,
        }
        return result
      },
    )
    return results.filter(Boolean)
  }

  const downloadOnce = async ({ node, slot, testUrl, config, delay }) => {
    const port = runtime.testPorts[slot]
    if (!port) return { node, stage: 'quality', ok: false, error: '未注入测速入口' }

    const cancelId = `dao-${Plugins.sampleID()}`
    runtime.cancelIds.add(cancelId)
    const path = `${CACHE_DIR}/quality-${cancelId}.bin`
    const started = Date.now()
    let progressBytes = 0
    let firstByteAt = 0
    let cancelled = false
    let errorText = ''

    const timer = setTimeout(() => {
      cancelled = true
      try {
        Plugins.HttpCancel(cancelId)
      } catch {}
    }, config.qualitySampleMs)

    try {
      await Plugins.Download(
        testUrl,
        path,
        {
          'User-Agent': DAO_BROWSER_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'Cache-Control': 'no-cache',
          Range: `bytes=0-${config.qualityMaxKB * 1024 - 1}`,
        },
        (progress) => {
          const value = Number(progress) || 0
          if (value > 0 && !firstByteAt) firstByteAt = Date.now()
          if (value > progressBytes) progressBytes = value
        },
        {
          Proxy: `http://127.0.0.1:${port}`,
          Redirect: true,
          Timeout: Math.ceil(config.qualitySampleMs / 1000) + 10,
          CancelId: cancelId,
        },
      )
    } catch (error) {
      errorText = String(error?.message || error)
    } finally {
      clearTimeout(timer)
      runtime.cancelIds.delete(cancelId)
    }

    const elapsedMs = Math.max(1, Date.now() - started)
    const diskBytes = await fileSizeOf(path)
    await Plugins.RemoveFile(path).catch(() => {})
    const bytes = Math.max(progressBytes, diskBytes)
    if (bytes <= 0) {
      return { node, stage: 'quality', ok: false, error: errorText || '未收到数据', delay: delay ?? null, elapsedMs }
    }
    const speedKbps = bytes / 1024 / (elapsedMs / 1000)
    return {
      node,
      stage: 'quality',
      ok: true,
      bytes,
      elapsedMs,
      ttfbMs: firstByteAt ? firstByteAt - started : null,
      speedKbps,
      delay: delay ?? null,
      truncated: cancelled,
      error: cancelled ? '' : errorText,
    }
  }

  const runQualityTest = async (candidates, testUrl, config) => {
    // 始终先用延迟接口剔除不可用节点，避免无效节点白白消耗下载时间
    const latencyResults = await runLatencyTest(candidates, testUrl, config)
    const delayMap = new Map(latencyResults.map((item) => [item.node, item.delay]))
    const alive = latencyResults
      .filter((item) => item.ok)
      .sort((a, b) => (a.delay || 1e9) - (b.delay || 1e9))
    if (!alive.length) return []

    let pool = alive.map((item) => item.node)
    if (config.qualityPreFilterMax > 0) {
      pool = alive.slice(0, config.qualityPreFilterMax).map((item) => item.node)
    }

    const workers = Math.max(1, Math.min(config.qualityWorkers, pool.length))
    const chunks = Array.from({ length: workers }, () => [])
    pool.forEach((node, index) => chunks[index % workers].push(node))

    const results = []
    await Promise.all(
      chunks.map(async (nodes) => {
        for (const node of nodes) {
          if (runtime.stopRequested) break
          const result = await downloadOnce({
            node,
            slot: runtime.slots[node],
            testUrl,
            config,
            delay: delayMap.get(node) ?? null,
          })
          results.push(result)
        }
      }),
    )
    return results
  }

  const chooseBest = (metric, results) => {
    if (metric === 'Latency') {
      const ok = results.filter((item) => item.ok && Number(item.delay) > 0).sort((a, b) => a.delay - b.delay)
      return ok[0] || null
    }
    const ok = results
      .filter((item) => item.ok && item.bytes > 0)
      .sort(
        (a, b) =>
          b.speedKbps - a.speedKbps ||
          (a.ttfbMs ?? Number.MAX_SAFE_INTEGER) - (b.ttfbMs ?? Number.MAX_SAFE_INTEGER),
      )
    return ok[0] || null
  }

  // ---------------------------------------------------------------------------
  // 规则集
  // ---------------------------------------------------------------------------

  const bumpSlot = (slot) => {
    runtime.slotVersion[slot] = (runtime.slotVersion[slot] || 0) + 1
  }

  const buildRuleSetContent = (slot) => {
    const domains = [...new Set(runtime.slotDomains[slot] || [])]
      .filter((domain) => {
        const entry = state.domains[domain]
        if (!entry || !entry.chosen) return false
        // 重新计算期间（pending）继续沿用上一次的映射，避免短暂回退到原链路
        return entry.status === 'active' || entry.status === 'pending'
      })
      .sort()
    return JSON.stringify({ version: 2, rules: domains.length ? [{ domain: domains }] : [] })
  }

  const getSlotContent = (slot) => {
    const version = runtime.slotVersion[slot] || 0
    const cached = runtime.contentCache[slot]
    if (cached && cached.version === version) return cached
    const content = buildRuleSetContent(slot)
    const etag = `"dao-rs-${slot}-${version}-${hashString(content)}"`
    const next = { version, content, etag }
    runtime.contentCache[slot] = next
    return next
  }

  const scheduleRuleSetWrite = (slots) => {
    for (const slot of slots) runtime.writeDirty.add(slot)
    if (runtime.writeTimer) return
    runtime.writeTimer = setTimeout(() => {
      runtime.writeTimer = 0
      const pending = [...runtime.writeDirty]
      runtime.writeDirty.clear()
      writeRuleSetFiles(pending)
    }, 800)
  }

  const writeRuleSetFiles = async (slots) => {
    try {
      await Plugins.MakeDir(RULESET_DIR).catch(() => {})
      for (const slot of slots) {
        const content = getSlotContent(slot).content
        if (runtime.lastWritten[slot] === content) continue
        await Plugins.WriteFile(`${RULESET_DIR}/rs-${slot}.json`, content)
        runtime.lastWritten[slot] = content
      }
    } catch (error) {
      log('warn', `写入规则集文件失败：${error?.message || error}`)
    }
  }

  const applyMapping = (domain, node) => {
    const slot = runtime.slots[node]
    if (slot === undefined) return
    const changed = new Set()
    for (const key of Object.keys(runtime.slotDomains)) {
      const index = runtime.slotDomains[key].indexOf(domain)
      if (index !== -1) {
        runtime.slotDomains[key].splice(index, 1)
        changed.add(Number(key))
      }
    }
    if (!runtime.slotDomains[slot]) runtime.slotDomains[slot] = []
    if (!runtime.slotDomains[slot].includes(domain)) {
      runtime.slotDomains[slot].push(domain)
      changed.add(slot)
    }
    for (const item of changed) bumpSlot(item)
    if (!changed.size) bumpSlot(slot)
    scheduleRuleSetWrite(changed.size ? [...changed] : [slot])
  }

  const clearMappings = (reason) => {
    const slots = Object.keys(runtime.slotNodes).map(Number)
    for (const slot of slots) {
      runtime.slotDomains[slot] = []
      bumpSlot(slot)
    }
    runtime.contentCache = {}
    for (const entry of Object.values(state.domains)) {
      if (entry && entry.chosen) entry.appliedAt = null
    }
    scheduleRuleSetWrite(slots)
    if (reason) log('info', `已清空域名映射：${reason}`)
  }

  const handleServerRequest = (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1')
      const matched = url.pathname.match(/^\/dao\/rs-(\d+)\.json$/)
      if (!matched) {
        res.end(404, { 'Content-Type': 'text/plain; charset=utf-8' }, 'Not Found')
        return
      }
      const slot = Number(matched[1])
      const { content, etag } = getSlotContent(slot)
      const headers = req.headers || {}
      const ifNoneMatch = headers['If-None-Match'] || headers['if-none-match'] || ''
      if (ifNoneMatch === etag) {
        res.end(304, { ETag: etag }, '')
        return
      }
      res.end(
        200,
        {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          ETag: etag,
        },
        content,
      )
    } catch (error) {
      res.end(500, { 'Content-Type': 'text/plain; charset=utf-8' }, String(error?.message || error))
    }
  }

  const ensureServer = async () => {
    try {
      const running = await Plugins.ListServer().catch(() => [])
      if (Array.isArray(running) && running.includes(Plugin.id) && runtime.serverPort) {
        runtime.serverStarted = true
        return runtime.serverPort
      }
      if (Array.isArray(running) && running.includes(Plugin.id)) {
        await Plugins.StopServer(Plugin.id).catch(() => {})
      }
    } catch {}

    const preferred = readConfig().serverPort
    let lastError = ''
    for (let offset = 0; offset < 20; offset++) {
      const port = preferred + offset
      if (port > 65535) break
      try {
        await Plugins.StartServer(`127.0.0.1:${port}`, Plugin.id, handleServerRequest)
        runtime.serverPort = port
        runtime.serverStarted = true
        runtime.serverError = ''
        log('info', `规则集服务已启动：127.0.0.1:${port}`)
        return port
      } catch (error) {
        lastError = String(error?.message || error)
      }
    }
    runtime.serverStarted = false
    runtime.serverError = lastError || '无法绑定端口'
    throw new Error(`规则集服务启动失败：${runtime.serverError}`)
  }

  // ---------------------------------------------------------------------------
  // 计算队列
  // ---------------------------------------------------------------------------

  const enqueue = (job) => {
    if (!job?.domain) return
    if (runtime.inflight.has(job.domain)) return
    if (runtime.queue.some((item) => item.domain === job.domain)) return
    runtime.queue.push(job)
    pump()
  }

  const pump = async () => {
    if (runtime.pumpRunning) return
    runtime.pumpRunning = true
    try {
      while (runtime.queue.length) {
        if (state.paused) {
          runtime.queue.length = 0
          break
        }
        const job = runtime.queue.shift()
        runtime.inflight.add(job.domain)
        try {
          await computeJob(job)
        } catch (error) {
          log('error', `计算 ${job.domain} 异常：${error?.message || error}`)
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
      const entry = state.domains[domain]
      if (entry?.chosen) {
        for (const key of Object.keys(runtime.slotDomains)) {
          const index = runtime.slotDomains[key].indexOf(domain)
          if (index !== -1) {
            runtime.slotDomains[key].splice(index, 1)
            bumpSlot(Number(key))
            scheduleRuleSetWrite([Number(key)])
          }
        }
      }
      delete state.domains[domain]
    }
    if (removeCount > 0) log('info', `缓存域名超过上限，已清理 ${removeCount} 个最久未使用的域名`)
  }

  /** 把当前指标的结果快照成可存入 alt 的对象 */
  const snapshotResult = (entry) => {
    if (!entry) return null
    return {
      metric: entry.metric,
      results: entry.results || [],
      chosen: entry.chosen || null,
      updatedAt: entry.updatedAt || 0,
      expiresAt: entry.expiresAt || 0,
      testUrl: entry.testUrl || '',
      previous: entry.previous || null,
    }
  }

  /** 若另一个指标有新鲜缓存，则交换为主结果，返回是否复用 */
  const promoteAltForMetric = (entry, metric, now) => {
    const other = entry?.alt
    if (!other || other.metric !== metric) return false
    if (!other.chosen || !(other.expiresAt > now)) return false
    if (runtime.slots[other.chosen] === undefined) return false
    const current = snapshotResult(entry)
    entry.metric = other.metric
    entry.results = other.results || []
    entry.chosen = other.chosen
    entry.updatedAt = other.updatedAt || now
    entry.expiresAt = other.expiresAt
    entry.testUrl = other.testUrl || buildTestUrl(entry.domain, entry.scope?.port)
    entry.previous = other.previous || null
    entry.alt = current
    entry.status = 'active'
    entry.reason = ''
    entry.retryAt = 0
    entry.appliedAt = null
    entry.observedNode = null
    return true
  }

  /** 把当前所有 active + chosen 的域名重新写入各节点的槽位 */
  const rebuildMappings = () => {
    const slots = Object.keys(runtime.slotNodes).map(Number)
    for (const slot of slots) runtime.slotDomains[slot] = []
    if (state.paused) {
      for (const entry of Object.values(state.domains)) {
        if (entry && entry.chosen) entry.appliedAt = null
      }
    } else {
      for (const [domain, entry] of Object.entries(state.domains)) {
        if (!entry || entry.status !== 'active' || !entry.chosen) continue
        const slot = runtime.slots[entry.chosen]
        if (slot === undefined) continue
        runtime.slotDomains[slot].push(domain)
      }
    }
    runtime.contentCache = {}
    for (const slot of slots) bumpSlot(slot)
    scheduleRuleSetWrite(slots)
  }

  const markPendingStale = (reason) => {
    for (const entry of Object.values(state.domains)) {
      if (entry?.status === 'pending') {
        entry.status = 'stale'
        entry.expiresAt = 0
        entry.reason = reason
      }
    }
  }

  const computeJob = async (job) => {
    const config = readConfig()
    const jobEpoch = runtime.metricEpoch
    const domain = job.domain
    const previous = state.domains[domain]
    if (previous && previous.status === 'pending') return

    // 另一种指标已有新鲜缓存：直接复用，避免重复测速（强制重算除外）
    if (
      !job.force &&
      previous &&
      previous.metric !== config.metric &&
      promoteAltForMetric(previous, config.metric, Date.now())
    ) {
      applyMapping(domain, previous.chosen)
      log('info', `复用 ${domain} 的${METRIC_TEXT[config.metric]}缓存 → ${previous.chosen}`)
      scheduleSave()
      return
    }

    const candidates = (job.candidates || []).filter(
      (tag) => runtime.slots[tag] !== undefined && !isExcludedNode(tag),
    )
    if (!candidates.length) {
      logSkip(domain, 'no-candidates')
      return
    }

    const alt = previous
      ? previous.metric === config.metric
        ? previous.alt || null
        : snapshotResult(previous)
      : null
    const entry = {
      domain,
      status: 'pending',
      metric: config.metric,
      createdAt: previous?.createdAt || Date.now(),
      updatedAt: Date.now(),
      expiresAt: 0,
      testUrl: buildTestUrl(domain, job.scope?.port),
      scope: job.scope || previous?.scope || {},
      candidates: candidates.slice(),
      results: [],
      chosen: previous?.chosen || null,
      alt,
      appliedAt: previous?.appliedAt || null,
      observedNode: previous?.observedNode || null,
      hits: previous?.hits || 0,
      lastSeenAt: Date.now(),
      previous:
        previous && previous.metric === config.metric
          ? previous.results?.length
            ? {
                metric: previous.metric,
                chosen: previous.chosen,
                updatedAt: previous.updatedAt,
                results: previous.results,
              }
            : previous.previous || null
          : null,
      retryAt: 0,
      reason: '',
    }
    state.domains[domain] = entry

    log(
      'info',
      `开始计算 ${domain}（${METRIC_TEXT[config.metric]}，${candidates.length} 个候选）`,
    )

    let results = []
    try {
      if (config.metric === 'Latency') {
        results = await runLatencyTest(candidates, entry.testUrl, config)
      } else {
        results = await runQualityTest(candidates, entry.testUrl, config)
      }
    } catch (error) {
      log('error', `测试 ${domain} 失败：${error?.message || error}`)
    }

    if (
      state.paused ||
      runtime.metricEpoch !== jobEpoch ||
      readConfig().metric !== config.metric ||
      state.domains[domain] !== entry
    ) {
      log('info', `丢弃 ${domain} 的过期计算结果（状态/类型已变化）`)
      return
    }

    const best = chooseBest(config.metric, results)
    entry.results = results
    entry.updatedAt = Date.now()
    entry.lastSeenAt = Date.now()

    if (!best) {
      if (entry.chosen && runtime.slots[entry.chosen] !== undefined) {
        entry.status = 'active'
        entry.expiresAt = Date.now() + Math.min(config.ttlMs, 5 * 60 * 1000)
        entry.reason = '本次测试失败，沿用上次节点'
        log('warn', `计算 ${domain} 失败：所有节点不可用，沿用 ${entry.chosen}`)
      } else {
        entry.status = 'failed'
        entry.retryAt = Date.now() + 5 * 60 * 1000
        entry.reason = '所有候选节点测试失败'
        log('warn', `计算 ${domain} 失败：所有候选节点不可用`)
      }
      scheduleSave()
      return
    }

    entry.chosen = best.node
    entry.status = 'active'
    entry.expiresAt = Date.now() + config.ttlMs
    entry.reason = ''
    if (runtime.slots[best.node] === undefined) {
      entry.status = 'stale'
      entry.expiresAt = 0
      entry.reason = '选中的节点已不在当前配置中'
      log('warn', `计算完成但节点 ${best.node} 已不存在，丢弃 ${domain} 的结果`)
      scheduleSave()
      return
    }
    applyMapping(domain, best.node)
    evictDomains()

    const detail =
      config.metric === 'Latency'
        ? `延迟 ${best.delay}ms`
        : `速度 ${best.speedKbps.toFixed(1)}KB/s，下载 ${best.bytes} 字节`
    log('info', `计算完成 ${domain} → ${best.node}（${detail}）`)
    scheduleSave()
  }

  // ---------------------------------------------------------------------------
  // 连接观察
  // ---------------------------------------------------------------------------

  const isTestInbound = (type) => {
    if (!type) return false
    return runtime.testInboundTags.some((tag) => type === tag || type.endsWith('/' + tag))
  }

  const handleConnections = (data) => {
    try {
      if (state.paused || !runtime.injected) return
      const kernel = Plugins.useKernelApiStore()
      if (!kernel.running) return
      const config = readConfig()
      const connections = Array.isArray(data?.connections) ? data.connections : []
      const now = Date.now()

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
        if (
          entry &&
          entry.status === 'active' &&
          entry.metric === config.metric &&
          entry.chosen &&
          now < entry.expiresAt
        ) {
          if (isNew) entry.hits = (entry.hits || 0) + 1
          if (now - (entry.lastSeenAt || 0) > 30000) entry.lastSeenAt = now
          const rule = String(conn.rule || '')
          if (rule.includes(`rule_set=${runtime.prefix}-rs-`)) {
            entry.appliedAt = entry.appliedAt || now
            entry.observedNode = conn.chains?.[0] || entry.observedNode
          }
          continue
        }

        if (entry && entry.status === 'pending') continue
        if (entry && entry.status === 'failed' && now < (entry.retryAt || 0)) continue
        if (runtime.inflight.has(host)) continue
        if (runtime.queue.some((item) => item.domain === host)) continue

        // 连接命中的是插件自己写入的规则：说明旧映射仍在内核里（例如刚切换类型），
        // 此时无法从连接还原原链路，直接用缓存中记录的原链路来重算。
        if (entry && isOwnRule(conn.rule)) {
          const candidates = deriveCandidates(entry.scope, getProxies())
          if (!candidates.length) {
            logSkip(host, 'no-candidates', { outbound: entry.scope?.outbound })
            continue
          }
          enqueue({ domain: host, scope: entry.scope, candidates })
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
        if (!analysis.candidates.length) {
          logSkip(host, 'no-candidates', { outbound: analysis.scope?.outbound })
          continue
        }
        enqueue({ domain: host, scope: analysis.scope, candidates: analysis.candidates })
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

  /** 通过读取内核实际使用的 config.json 判断插件是否已注入 */
  const coreConfigHasInjection = async () => {
    try {
      if (!Plugins.APP_TITLE.includes('SingBox')) return runtime.injected
      const text = await Plugins.ReadFile('data/sing-box/config.json')
      return /"[^"]*-test-in-0"/.test(text)
    } catch {
      return runtime.injected
    }
  }

  /** 当前插件实例是否持有可用的槽位/测速端口映射（只有 onBeforeCoreStart 会建立） */
  const hasRuntimeMapping = () =>
    Object.keys(runtime.slots).length > 0 && runtime.testPorts.length > 0

  /** 清空运行时注入映射（停止状态使用） */
  const resetRuntimeMapping = () => {
    runtime.slots = {}
    runtime.slotNodes = {}
    runtime.slotDomains = {}
    runtime.slotVersion = {}
    runtime.contentCache = {}
    runtime.lastWritten = {}
    runtime.testInboundTags = []
    runtime.testPorts = []
    runtime.qualityWorkers = 0
    runtime.injected = false
  }

  const escapeRegExp = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

  /**
   * 从内核正在使用的 config.json 反向恢复运行时映射。
   * 适用于以下场景：插件被热重载、客户端附着到已在运行的内核、
   * 或内核由外部启动，此时 onBeforeCoreStart 没有机会执行。
   */
  const reconstructRuntimeFromConfig = async () => {
    try {
      if (hasRuntimeMapping()) return true
      if (!Plugins.APP_TITLE.includes('SingBox')) return false
      const text = await Plugins.ReadFile('data/sing-box/config.json')
      const config = JSON.parse(text)
      if (!config || typeof config !== 'object') return false
      const rules = Array.isArray(config.route?.rules) ? config.route.rules : []
      const nodeRules = rules.filter(
        (rule) =>
          rule &&
          rule.action === 'route' &&
          rule.clash_mode === 'rule' &&
          Array.isArray(rule.rule_set) &&
          rule.rule_set.length === 1 &&
          /-rs-\d+$/.test(String(rule.rule_set[0])) &&
          rule.outbound,
      )
      if (!nodeRules.length) return false
      const prefix = String(nodeRules[0].rule_set[0]).replace(/-rs-\d+$/, '')
      if (!prefix) return false

      const slots = {}
      const slotNodes = {}
      const ruleRe = new RegExp(`^${escapeRegExp(prefix)}-rs-(\\d+)$`)
      for (const rule of nodeRules) {
        const matched = String(rule.rule_set[0]).match(ruleRe)
        if (!matched) continue
        const slot = Number(matched[1])
        slots[rule.outbound] = slot
        slotNodes[slot] = rule.outbound
      }
      const testPorts = []
      const testInboundTags = []
      const inboundRe = new RegExp(`^${escapeRegExp(prefix)}-test-in-(\\d+)$`)
      for (const inbound of config.inbounds || []) {
        const matched = String(inbound?.tag || '').match(inboundRe)
        if (!matched) continue
        const slot = Number(matched[1])
        const port = Number(inbound.listen_port)
        if (!port) continue
        testPorts[slot] = port
        testInboundTags.push(inbound.tag)
      }
      if (!Object.keys(slotNodes).length || !testPorts.filter(Boolean).length) return false

      runtime.prefix = prefix
      runtime.slots = slots
      runtime.slotNodes = slotNodes
      runtime.slotDomains = {}
      runtime.slotVersion = {}
      runtime.contentCache = {}
      runtime.lastWritten = {}
      runtime.testInboundTags = testInboundTags
      runtime.testPorts = testPorts
      runtime.qualityWorkers = readConfig().qualityWorkers
      rebuildMappings()
      runtime.injected = true
      runtime.injectedAt = Date.now()
      runtime.lastInjectionError = ''
      log(
        'info',
        `已从当前内核配置恢复注入状态：${Object.keys(slotNodes).length} 个节点槽位，${testPorts.filter(Boolean).length} 个测速入口`,
      )
      return true
    } catch (error) {
      log('warn', `恢复注入状态失败：${error?.message || error}`)
      return false
    }
  }

  /** 客户端退出时可能用内存中的旧元数据回写 plugins.yaml，这里自愈缺失的配置项与版本号 */
  const ensurePluginMetadata = async () => {
    try {
      const store = Plugins.usePluginsStore?.()
      const list = store?.plugins
      if (!Array.isArray(list)) return
      const raw = list.find((item) => item && item.id === Plugin.id)
      if (!raw) return
      const configuration = Array.isArray(raw.configuration) ? raw.configuration : []
      const hasAutoStartup = configuration.some((item) => item && item.key === 'AutoStartup')
      if (hasAutoStartup && raw.version === DAO_PLUGIN_VERSION) return
      const next = Plugins.deepClone(raw)
      if (!hasAutoStartup) {
        next.configuration = [
          {
            id: 'ID_dbn_autostart',
            title: '跟随 GUI 自动启动',
            description: '开启后每次启动 GUI 时自动开始域名监控；默认关闭。停止状态下不注入分流规则，手动「启动」后才注入。',
            key: 'AutoStartup',
            component: 'Switch',
            value: false,
            options: [],
          },
          ...configuration,
        ]
      }
      next.version = DAO_PLUGIN_VERSION
      await store.editPlugin(Plugin.id, next)
      log('info', '已自动补充插件配置项/版本信息')
    } catch (error) {
      console.warn(`[${Plugin.name}]`, '补充插件元数据失败', error)
    }
  }

  // ---------------------------------------------------------------------------
  // 内核配置注入
  // ---------------------------------------------------------------------------

  const collectConfigLeaves = (config) =>
    (config.outbounds || [])
      .filter((outbound) => {
        if (!outbound || !outbound.tag) return false
        const type = String(outbound.type || '')
        if (GROUP_TYPES.has(type) || NON_PROXY_TYPES.has(type)) return false
        if (String(outbound.tag).startsWith(`${runtime.prefix}-test-`)) return false
        if (isExcludedNode(String(outbound.tag))) return false
        return true
      })
      .map((outbound) => outbound.tag)

  const ensureDirectHttpClient = (config) => {
    if (!Array.isArray(config.http_clients)) config.http_clients = []
    const direct = config.http_clients.find((client) => client && client.tag && !client.detour)
    if (direct) return direct.tag
    let tag = `${runtime.prefix}-direct`
    while (config.http_clients.some((client) => client.tag === tag)) tag += 'x'
    config.http_clients.push({ tag })
    return tag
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
    if (runtime.serverPort) used.add(runtime.serverPort)
    return used
  }

  const pickPort = (start, used) => {
    let port = start
    while (port <= 65535 && used.has(port)) port++
    if (port > 65535) port = 40000 + Math.floor(Math.random() * 10000)
    used.add(port)
    return port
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
    for (let attempt = 0; attempt < 300; attempt++) {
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
      [...tags, ...ruleSetTags, ...inboundTags].some(
        (tag) => tag && String(tag).startsWith(prefix),
      )
    while (hasConflict()) {
      index++
      prefix = `dao${index}`
      if (index > 50) break
    }
    return prefix
  }

  const validateCachedEntries = (config) => {
    const dropped = []
    const outbounds = config.outbounds || []
    const rules = config.route?.rules || []
    const leafSet = new Set(collectConfigLeaves(config))
    const outboundMap = {}
    for (const outbound of outbounds) {
      if (!outbound || !outbound.tag) continue
      outboundMap[outbound.tag] = {
        name: outbound.tag,
        type: outbound.type,
        all: Array.isArray(outbound.outbounds) ? outbound.outbounds : undefined,
      }
    }
    for (const [domain, entry] of Object.entries(state.domains)) {
      if (!entry || entry.status !== 'active' || !entry.chosen) continue
      if (!leafSet.has(entry.chosen)) {
        entry.status = 'invalid'
        entry.reason = '节点已不存在'
        dropped.push(domain)
        continue
      }
      const scope = entry.scope || {}
      const groupTag = scope.candidateGroup || findNearestGroup(scope.chains || [], outboundMap)
      const candidateGroup = outbounds.find((item) => item.tag === groupTag)
      if (
        !candidateGroup ||
        (candidateGroup.type !== 'selector' && candidateGroup.type !== 'urltest')
      ) {
        entry.status = 'invalid'
        entry.reason = '最近出站组已不存在'
        dropped.push(domain)
        continue
      }
      if (scope.candidateGroup !== groupTag) scope.candidateGroup = groupTag
      const members = Array.isArray(candidateGroup.outbounds) ? candidateGroup.outbounds : []
      const chosenOutbound = outbounds.find((item) => item.tag === entry.chosen)
      const chosenIsLeaf =
        chosenOutbound &&
        !['selector', 'urltest', 'direct', 'block', 'dns'].includes(String(chosenOutbound.type))
      if (!members.includes(entry.chosen) || !chosenIsLeaf) {
        entry.status = 'invalid'
        entry.reason = '选中节点不在最近出站组中'
        dropped.push(domain)
        continue
      }
      if (scope.kind === 'final') {
        if (config.route?.final !== scope.outbound) {
          entry.status = 'invalid'
          entry.reason = '兜底出站已变化'
          dropped.push(domain)
        }
        continue
      }
      const outbound = outbounds.find((item) => item.tag === scope.outbound)
      if (!outbound || (outbound.type !== 'selector' && outbound.type !== 'urltest')) {
        entry.status = 'invalid'
        entry.reason = '出站组已不存在或已变为具体节点'
        dropped.push(domain)
        continue
      }
      const referenced = rules.some((rule) => rule.outbound === scope.outbound)
      if (!referenced) {
        entry.status = 'invalid'
        entry.reason = '出站组已不再被路由规则引用'
        dropped.push(domain)
      }
    }
    return dropped
  }

  const prepareInjection = async (config, profile) => {
    const original = Plugins.deepClone(config)
    try {
      const settings = readConfig()
      await loadState()
      await ensureServer()

      if (!config.route) throw new Error('配置中没有 route 段')
      if (!Array.isArray(config.route.rules)) config.route.rules = []
      if (!Array.isArray(config.route.rule_set)) config.route.rule_set = []
      if (!Array.isArray(config.outbounds)) config.outbounds = []
      if (!Array.isArray(config.inbounds)) config.inbounds = []

      runtime.prefix = pickPrefix(config)
      const directClient = ensureDirectHttpClient(config)
      const leaves = collectConfigLeaves(config)
      if (!leaves.length) {
        log('warn', '配置中没有可用的代理节点，跳过注入')
        runtime.injected = false
        return config
      }

      runtime.slots = {}
      runtime.slotNodes = {}
      runtime.slotDomains = {}
      runtime.slotVersion = {}
      runtime.contentCache = {}
      runtime.lastWritten = {}
      leaves.forEach((tag, index) => {
        runtime.slots[tag] = index
        runtime.slotNodes[index] = tag
        runtime.slotDomains[index] = []
      })

      const dropped = validateCachedEntries(config)
      if (dropped.length) log('warn', `配置变化，已失效 ${dropped.length} 个域名缓存`, dropped.slice(0, 20))

      for (const [domain, entry] of Object.entries(state.domains)) {
        if (state.paused) break
        if (!entry || entry.status !== 'active' || !entry.chosen) continue
        const slot = runtime.slots[entry.chosen]
        if (slot === undefined) continue
        runtime.slotDomains[slot].push(domain)
      }

      // 规则集定义
      for (const slot of Object.keys(runtime.slotNodes)) {
        config.route.rule_set.push({
          tag: `${runtime.prefix}-rs-${slot}`,
          type: 'remote',
          format: 'source',
          url: `http://127.0.0.1:${runtime.serverPort}/dao/rs-${slot}.json`,
          initial_path: await Plugins.AbsolutePath(`${RULESET_DIR}/rs-${slot}.json`),
          update_interval: `${settings.ruleSetInterval}s`,
          http_client: directClient,
        })
      }

      // 先把 initial_path 文件写好，保证内核无论如何都能启动
      await Plugins.MakeDir(RULESET_DIR).catch(() => {})
      const allSlots = Object.keys(runtime.slotNodes).map(Number)
      for (const slot of allSlots) {
        const content = getSlotContent(slot).content
        await Plugins.WriteFile(`${RULESET_DIR}/rs-${slot}.json`, content).catch((error) => {
          log('warn', `写入规则集文件 rs-${slot} 失败：${error?.message || error}`)
        })
        runtime.lastWritten[slot] = content
      }

      // 测速入口：每个节点一个独立的本地 mixed 入站，端口唯一，天然隔离连接
      const usedPorts = collectUsedPorts(config)
      runtime.testInboundTags = []
      runtime.testPorts = []
      for (const slot of Object.keys(runtime.slotNodes)) {
        const port = await pickFreePort(settings.testPort + Number(slot), usedPorts)
        const inboundTag = `${runtime.prefix}-test-in-${slot}`
        runtime.testInboundTags.push(inboundTag)
        runtime.testPorts[Number(slot)] = port
        config.inbounds.push({
          type: 'mixed',
          tag: inboundTag,
          listen: '127.0.0.1',
          listen_port: port,
        })
      }
      const workerCount = settings.qualityWorkers

      // 路由规则：测速规则置顶；节点规则放在 sniff 规则之后、其它业务规则之前
      const testRules = Object.keys(runtime.slotNodes).map((slot) => ({
        action: 'route',
        inbound: [`${runtime.prefix}-test-in-${slot}`],
        outbound: runtime.slotNodes[slot],
      }))
      const nodeRules = Object.keys(runtime.slotNodes).map((slot) => {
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
      let sniffEnd = 0
      for (let i = 0; i < originalRules.length; i++) {
        if (originalRules[i]?.action === 'sniff') sniffEnd = i + 1
      }
      config.route.rules = [
        ...testRules,
        ...originalRules.slice(0, sniffEnd),
        ...nodeRules,
        ...originalRules.slice(sniffEnd),
      ]

      runtime.qualityWorkers = workerCount
      runtime.injected = true
      runtime.injectedAt = Date.now()
      runtime.lastInjectionError = ''
      log(
        'info',
        `已注入：${leaves.length} 个节点规则集，${workerCount} 个测速入口（端口 ${runtime.testPorts.join(', ')}），规则集服务 127.0.0.1:${runtime.serverPort}`,
      )
      return config
    } catch (error) {
      runtime.injected = false
      runtime.lastInjectionError = String(error?.message || error)
      log('error', `注入失败，已回退原配置：${runtime.lastInjectionError}`)
      return original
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
    lines.push(`- 状态：${entry.status}`)
    lines.push(`- 最优类型：${METRIC_TEXT[entry.metric] || entry.metric}`)
    lines.push(`- 测试地址：\`${entry.testUrl || '-'}\``)
    lines.push(`- 缓存：${entry.updatedAt ? new Date(entry.updatedAt).toLocaleString() : '-'} → ${entry.expiresAt ? new Date(entry.expiresAt).toLocaleString() : '-'}`)
    lines.push(`- 选中节点：${entry.chosen || '-'}`)
    if (entry.reason) lines.push(`- 备注：${entry.reason}`)
    const scope = entry.scope || {}
    lines.push('')
    lines.push(`### 原链路（插件介入前）`)
    lines.push(`- 类型：${scope.kind === 'final' ? '默认兜底' : '路由规则'}`)
    lines.push(`- 命中规则：\`${escapeCell(scope.rule || '-')}\``)
    lines.push(`- 目标出站：${scope.outbound || '-'}`)
    const candidateGroup =
      scope.candidateGroup || findNearestGroup(scope.chains || [], getProxies())
    lines.push(`- 候选组（最近出站组）：${candidateGroup || '-'}`)
    lines.push(`- 实际链路：${(scope.chains || []).join(' → ') || '-'}`)
    lines.push(`- 端口/协议：${scope.port || '-'} / ${scope.network || '-'}`)
    lines.push(`- 是否已生效：${entry.appliedAt ? new Date(entry.appliedAt).toLocaleString() : '否'}`)
    if (entry.observedNode) lines.push(`- 当前实际节点：${entry.observedNode}`)
    lines.push('')
    lines.push(`### 候选与结果（${entry.results?.length || 0}）`)
    if (entry.results?.length) {
      lines.push('| 节点 | 结果 | 延迟(ms) | 下载(字节) | 耗时(ms) | TTFB(ms) | 速度(KB/s) | 错误 |')
      lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |')
      for (const item of entry.results) {
        lines.push(
          `| ${escapeCell(item.node)} | ${item.ok ? '✅' : '❌'} | ${item.delay ?? '-'} | ${item.bytes ?? '-'} | ${item.elapsedMs ?? '-'} | ${item.ttfbMs ?? '-'} | ${item.speedKbps ? item.speedKbps.toFixed(1) : '-'} | ${escapeCell(item.error || '')} |`,
        )
      }
    } else {
      lines.push('暂无结果')
    }
    if (entry.previous?.results?.length) {
      lines.push('')
      lines.push(`### 上一次结果（${METRIC_TEXT[entry.previous.metric] || entry.previous.metric}）`)
      lines.push('| 节点 | 结果 | 延迟(ms) | 下载(字节) | 耗时(ms) | 速度(KB/s) | 错误 |')
      lines.push('| --- | --- | --- | --- | --- | --- | --- |')
      for (const item of entry.previous.results) {
        lines.push(
          `| ${escapeCell(item.node)} | ${item.ok ? '✅' : '❌'} | ${item.delay ?? '-'} | ${item.bytes ?? '-'} | ${item.elapsedMs ?? '-'} | ${item.speedKbps ? item.speedKbps.toFixed(1) : '-'} | ${escapeCell(item.error || '')} |`,
        )
      }
    }
    if (entry.alt?.results?.length) {
      lines.push('')
      lines.push(
        `### 另一指标缓存（${METRIC_TEXT[entry.alt.metric] || entry.alt.metric}，切回该类型可直接复用）`,
      )
      lines.push(`- 选中节点：${entry.alt.chosen || '-'}`)
      lines.push(
        `- 缓存时间：${entry.alt.updatedAt ? new Date(entry.alt.updatedAt).toLocaleString() : '-'} → ${entry.alt.expiresAt ? new Date(entry.alt.expiresAt).toLocaleString() : '-'}`,
      )
      lines.push('| 节点 | 结果 | 延迟(ms) | 下载(字节) | 耗时(ms) | 速度(KB/s) | 错误 |')
      lines.push('| --- | --- | --- | --- | --- | --- | --- |')
      for (const item of entry.alt.results) {
        lines.push(
          `| ${escapeCell(item.node)} | ${item.ok ? '✅' : '❌'} | ${item.delay ?? '-'} | ${item.bytes ?? '-'} | ${item.elapsedMs ?? '-'} | ${item.speedKbps ? item.speedKbps.toFixed(1) : '-'} | ${escapeCell(item.error || '')} |`,
        )
      }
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
            <div><div style="opacity:.6">规则集服务</div><b>{{ serverText }}</b></div>
            <div><div style="opacity:.6">测速入口</div><b>{{ testText }}</b></div>
            <div><div style="opacity:.6">缓存域名</div><b>{{ domainCount }}</b></div>
            <div><div style="opacity:.6">队列 / 进行中</div><b>{{ queueText }}</b></div>
          </div>
          <div v-if="!paused && !injected && coreRunning" style="margin:8px;padding:8px;border-radius:6px;background:rgba(255,170,0,.12);color:#d48806;">
            监控已启动，但当前内核尚未注入分流规则，请点击右上角「重启内核」应用。
          </div>
          <div v-if="paused && coreRunning" style="margin:8px;padding:8px;border-radius:6px;background:rgba(128,128,128,.12);opacity:.8;">
            插件已停止，当前不应用分流规则。点击「启动」恢复运行（如需注入会提示重启内核）。
          </div>
          <div v-if="serverError" style="margin:8px;color:#d4380d;">规则集服务异常：{{ serverError }}</div>
          <div v-if="injectionError" style="margin:8px;color:#d4380d;">最近一次注入错误：{{ injectionError }}</div>
        </Card>

        <Card title="域名缓存">
          <template #extra>
            <Input v-model="keyword" size="small" placeholder="搜索域名" style="width:220px" clearable />
            <Button size="small" @click="recomputeAll">重新计算</Button>
            <Button size="small" @click="clearCache">清空缓存</Button>
          </template>
          <Table :columns="columns" :data-source="rows" style="max-height:42vh;" />
          <div v-if="!rows.length" style="padding:24px;text-align:center;opacity:.5;">暂无缓存域名</div>
          <div v-if="totalRows > rows.length" style="padding:8px;text-align:center;opacity:.5;">仅显示最近 {{ rows.length }} / {{ totalRows }} 条，请用搜索缩小范围</div>
        </Card>

        <Card title="策略组选择">
          <template #extra>
            <span style="opacity:.6;font-size:12px;">Selector 组参与手动固定判定；URLTest 组由 sing-box 自动测速</span>
          </template>
          <Table :columns="groupColumns" :data-source="groups" />
          <div style="padding:8px;font-size:12px;opacity:.65;line-height:1.7;">
            <div>固定判定：<b>手动固定</b> = Selector 的当前选择是具体节点且不是默认项，按当前策略会跳过该组下的域名；<b>自动</b> = 指向默认项/子组，会从组内为域名挑最优；<b>自动测速</b> = URLTest 组，由 sing-box 自动选节点。</div>
            <div>管控域名：按「最近出站组（候选组）」统计，显示该组中「已生效 / 已缓存」的域名数量。插件按域名直接指定节点，<b>不会修改策略组自身的当前选择</b>。</div>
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
            active: '生效中',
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
              const color = value === 'active' ? 'green' : value === 'pending' ? 'blue' : value === 'failed' ? 'red' : 'default'
              return h(resolveComponent('Tag'), { color }, () => statusText(value))
            },
          },
          {
            title: '类型',
            key: 'metric',
            align: 'center',
            customRender: ({ value }) => METRIC_TEXT[value] || value || '-',
          },
          { title: '最优节点', key: 'chosen', minWidth: '180px' },
          { title: '原出站', key: 'outbound', minWidth: '140px' },
          { title: '候选组', key: 'candidateGroup', minWidth: '140px' },
          { title: '命中规则', key: 'rule', minWidth: '220px' },
          {
            title: '更新时间',
            key: 'updatedAt',
            align: 'center',
            customRender: ({ value }) => (value ? Plugins.formatRelativeTime(value) : '-'),
          },
          {
            title: '过期时间',
            key: 'expiresAt',
            align: 'center',
            customRender: ({ value }) => (value ? Plugins.formatRelativeTime(value) : '-'),
          },
          {
            title: '生效',
            key: 'applied',
            align: 'center',
            customRender: ({ value }) => (value ? '✅' : '⏳'),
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
          const list = Object.values(state.domains)
            .filter((entry) => entry && entry.domain && (!text || entry.domain.includes(text)))
            .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0))
          return list.slice(0, 300).map((entry) => ({
            id: entry.domain,
            domain: entry.domain,
            status: entry.status,
            metric: entry.metric,
            chosen: entry.chosen || '-',
            outbound: entry.scope?.outbound || '-',
            candidateGroup:
              entry.scope?.candidateGroup ||
              findNearestGroup(entry.scope?.chains || [], getProxies()) ||
              '-',
            rule: entry.scope?.rule || '-',
            updatedAt: entry.updatedAt,
            expiresAt: entry.expiresAt,
            applied: pausedNow ? '暂停' : entry.appliedAt ? '✅' : '⏳',
          }))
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
              let cached = 0
              let active = 0
              for (const entry of entries) {
                if (!entry) continue
                const groupTag =
                  entry.scope?.candidateGroup ||
                  findNearestGroup(entry.scope?.chains || [], proxies)
                if (groupTag !== proxy.name) continue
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
                  color:
                    value === '手动固定'
                      ? 'orange'
                      : value === '自动测速'
                        ? 'blue'
                        : 'green',
                },
                () => value,
              ),
          },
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
          metricText: computed(() => (tick.value, METRIC_TEXT[readConfig().metric])),
          ttlText: computed(() => (tick.value, Math.round(readConfig().ttlMs / 60000) + ' 分钟')),
          serverText: computed(() => (tick.value, runtime.serverPort ? '127.0.0.1:' + runtime.serverPort : '未启动')),
          testText: computed(() => (tick.value, runtime.testPorts.length ? runtime.testPorts.join(', ') : '-')),
          domainCount: computed(() => (tick.value, Object.keys(state.domains).length)),
          queueText: computed(() => (tick.value, runtime.queue.length + ' / ' + runtime.inflight.size)),
          serverError: computed(() => (tick.value, runtime.serverError)),
          injectionError: computed(() => (tick.value, runtime.lastInjectionError)),
        }
      },
    }

    const modal = Plugins.modal(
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
    return modal
  }

  // ---------------------------------------------------------------------------
  // 菜单动作
  // ---------------------------------------------------------------------------

  const Start = async () => {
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
          return Plugin.status
        }
        state.paused = false
        runtime.stopRequested = false
        Plugin.status = 1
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
    rebuildMappings()
    Plugin.status = 1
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
    state.paused = true
    runtime.stopRequested = true
    runtime.metricEpoch++
    runtime.queue.length = 0
    for (const cancelId of runtime.cancelIds) {
      try {
        Plugins.HttpCancel(cancelId)
      } catch {}
    }
    markPendingStale('监控已停止，等待重新计算')
    clearMappings('停止监控')
    runtime.injected = false
    Plugin.status = 2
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
    const ok = await Plugins.confirm('清空缓存', '将删除所有域名缓存并清空当前映射，测试记录会归档保留。是否继续？')
    if (!ok) return
    archiveEntries('手动清空')
    clearMappings('手动清空')
    await saveState()
    Plugins.message.success('缓存已清空')
  }

  const RecomputeAll = async () => {
    const ok = await Plugins.confirm('重新计算', '将把所有已缓存域名标记为过期并重新测试，是否继续？')
    if (!ok) return
    let count = 0
    for (const [domain, entry] of Object.entries(state.domains)) {
      if (!entry || entry.status === 'pending') continue
      if (!Array.isArray(entry.candidates) || !entry.candidates.length) continue
      entry.status = 'stale'
      entry.expiresAt = 0
      enqueue({ domain, scope: entry.scope, candidates: entry.candidates, force: true })
      count++
    }
    log('info', `已加入重算队列：${count} 个域名`)
    Plugins.message.success(`已加入重算队列：${count} 个域名`)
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

  const switchMetric = async (metric) => {
    runtime.metricEpoch++
    const now = Date.now()
    let reused = 0
    let pendingCount = 0
    for (const entry of Object.values(state.domains)) {
      if (!entry) continue
      if (entry.metric === metric) {
        if (entry.status === 'pending') continue
        if (
          entry.status === 'active' &&
          entry.chosen &&
          now < entry.expiresAt &&
          runtime.slots[entry.chosen] !== undefined
        ) {
          entry.appliedAt = null
          entry.observedNode = null
          continue
        }
        if (entry.status === 'active') entry.status = 'stale'
        entry.expiresAt = 0
        entry.chosen = null
        entry.reason = '缓存已过期，等待重新计算'
        entry.appliedAt = null
        entry.observedNode = null
        pendingCount++
        continue
      }
      // 优先复用另一种指标留下的缓存（例如从「下载质量」切回「延迟」）
      if (promoteAltForMetric(entry, metric, now)) {
        reused++
        continue
      }
      const current = snapshotResult(entry)
      entry.alt = current
      entry.metric = metric
      entry.results = []
      entry.chosen = null
      entry.updatedAt = now
      entry.expiresAt = 0
      entry.testUrl = buildTestUrl(entry.domain, entry.scope?.port)
      entry.previous = null
      entry.status = 'stale'
      entry.reason = '已切换最优类型，等待重新计算'
      entry.retryAt = 0
      entry.appliedAt = null
      entry.observedNode = null
      pendingCount++
    }
    // 丢弃旧指标的在途计算
    runtime.queue.length = 0
    for (const cancelId of runtime.cancelIds) {
      try {
        Plugins.HttpCancel(cancelId)
      } catch {}
    }
    rebuildMappings()
    await closeAllConnections()
    log(
      'info',
      `最优类型切换为「${METRIC_TEXT[metric] || metric}」：复用 ${reused} 个缓存，${pendingCount} 个等待重新计算`,
    )
    scheduleSave()
  }

  // ---------------------------------------------------------------------------
  // 生命周期
  // ---------------------------------------------------------------------------

  const onRun = async () => {
    try {
      const kernel = Plugins.useKernelApiStore()
      if (kernel.running && !state.paused) {
        if (!hasRuntimeMapping()) await reconstructRuntimeFromConfig()
        runtime.injected = hasRuntimeMapping() && (await coreConfigHasInjection())
      } else if (state.paused) {
        runtime.injected = false
      }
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
    // 跟随 GUI 自动启动：开启时每次启动都进入运行状态；关闭时保持停止，等待手动启动
    state.paused = !settings.autoStartup
    runtime.stopRequested = false
    ensureConnectionsHandler()
    try {
      await ensureServer()
    } catch (error) {
      log('error', `启动规则集服务失败：${error?.message || error}`)
    }
    const kernel = Plugins.useKernelApiStore()
    runtime.coreRunning = !!kernel.running
    Plugin.status = state.paused ? 2 : 1
    log(
      'info',
      `插件已就绪（跟随 GUI 自动启动：${settings.autoStartup ? '开' : '关'}，当前${state.paused ? '已停止' : '运行中'}）`,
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
    try {
      await ensureServer()
    } catch (error) {
      log('error', `启动规则集服务失败：${error?.message || error}`)
    }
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
    log('info', '插件已禁用')
    state.paused = true
    runtime.stopRequested = true
    runtime.metricEpoch++
    runtime.queue.length = 0
    clearMappings('插件禁用')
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
    // 只有运行状态下才注入；停止状态返回原配置，内核中不保留任何插件内容
    if (state.paused) {
      resetRuntimeMapping()
      log('info', '插件处于停止状态，本次内核启动不注入分流规则')
      return config
    }
    return prepareInjection(config, profile)
  }

  const onCoreStarted = async () => {
    runtime.coreRunning = true
    runtime.injected = false
    runtime.stopRequested = false
    await sleep(500)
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
    ensureConnectionsHandler()
    if (!state.paused) {
      Plugin.status = 1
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
    runtime.coreRunning = false
    runtime.injected = false
    runtime.stopRequested = true
    runtime.metricEpoch++
    runtime.queue.length = 0
    for (const cancelId of runtime.cancelIds) {
      try {
        Plugins.HttpCancel(cancelId)
      } catch {}
    }
    markPendingStale('内核已停止，等待重新计算')
  }

  const onConfigure = async (config, old) => {
    try {
      const newMetric = String(config?.MetricType || 'Latency')
      if (String(old?.AutoStartup) !== String(config?.AutoStartup)) {
        log(
          'info',
          `跟随 GUI 自动启动已${config?.AutoStartup ? '开启' : '关闭'}，下次启动 GUI 时生效`,
        )
        Plugins.message.info('跟随 GUI 自动启动设置已保存，下次启动 GUI 时生效')
      }
      if (String(old?.MetricType) !== String(config?.MetricType)) {
        await switchMetric(newMetric === 'Quality' ? 'Quality' : 'Latency')
      }
      if (String(old?.TestPort) !== String(config?.TestPort)) {
        log('warn', '测速入口起始端口已修改，需要重启内核后生效')
        Plugins.message.warn('测速入口端口已修改，请重启内核后生效')
      }
      if (String(old?.ServerPort) !== String(config?.ServerPort)) {
        try {
          await Plugins.StopServer(Plugin.id).catch(() => {})
          runtime.serverPort = 0
          await ensureServer()
          log('warn', '规则集服务端口已修改并重新启动，需要重启内核后生效')
          Plugins.message.warn('规则集服务端口已修改，请重启内核后生效')
        } catch (error) {
          log('error', `规则集服务端口切换失败：${error?.message || error}`)
        }
      }
      if (String(old?.RuleSetInterval) !== String(config?.RuleSetInterval)) {
        log('warn', '规则集刷新间隔已修改，需要重启内核后生效')
        Plugins.message.warn('规则集刷新间隔已修改，请重启内核后生效')
      }
      if (String(old?.QualityWorkers) !== String(config?.QualityWorkers)) {
        log('info', '质量测试并发数已修改，仅影响后续测速，无需重启内核')
      }
      if (String(old?.IncludeUDP) !== String(config?.IncludeUDP)) {
        log('warn', 'UDP 开关已修改，需要重启内核后生效')
      }
    } catch (error) {
      log('error', `应用插件配置失败：${error?.message || error}`)
    }
    return Plugin.status
  }

  const onDispose = async () => {
    await saveState().catch(() => {})
    if (runtime.unregisterConnections) {
      try {
        runtime.unregisterConnections()
      } catch {}
      runtime.unregisterConnections = null
    }
    await Plugins.StopServer(Plugin.id).catch(() => {})
    runtime.serverStarted = false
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
