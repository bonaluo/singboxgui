/**
 * 目标：为每个访问域名挑选「对该站点真实可用且最快」的出站。
 * 可用性优先（availability-first）：延迟低、带宽高但对本站点返回 403 的节点不是最优。
 * 直连优先（v2.3.0）：先探测域名能否从本机直连，能直连就不走代理并延长缓存周期；
 * 不能直连时才进入原有代理节点可用性/质量优化。
 * 实际体验反馈（v2.4.0）：Chrome 扩展等浏览器客户端把页面真实 TTFB/加载耗时
 * 上报到插件本地 HTTP 服务；直连实际体验慢会自动暂停直连并转代理，
 * 浏览器菜单也可强制当前域名直连/代理/恢复自动。
 * 页面域名总览（v2.4.4）：扩展批量查询当前页面所有资源域名的「插件分配节点」
 * 与「实际连接节点」；插件记录每个域名最近一次真实链路（含 UDP/未纳管连接），
 * 方便对照 GUI 首页连接列表解释节点不一致。
 *
 * 工作原理：
 *  1. 通过 Clash API 的 /connections 观察新连接，读取 rule / chains / metadata.host，
 *     还原「原链路」：命中的规则、规则目标出站组（或 route.final）。
 *  2. 候选范围 = 规则目标出站组的「递归闭包」中的全部叶子节点；信息节点
 *     （剩余流量/套餐到期/到期时间/距离下次重置）在候选层排除。
 *  3. 对全部候选做廉价状态探测（Range 约 2KB、2 秒），把结果分类为
 *     ok / blocked / ambiguous / auth_required / not_found / server_error /
 *     network_error / local_error / unknown，并以证据形式缓存。
 *     根路径 403/451 默认 ambiguous；只有扩展上报的真实资源 403 或同轮存在
 *     2xx 对照时才升级为 blocked。
 *  4. 可行集 F = 新鲜 ok 且未被 blocked≥中 排除的候选。延迟/吞吐只在 F 内排序；
 *     F 为空时不固定、不按延迟猜测、撤销无新鲜 ok 证据的旧映射，回退原路由。
 *  4.5 直连优先（v2.3.0）：在代理节点探测前，先用测速入口的直连用户名探测
 *     https://<域名>/；收到任意 HTTP 响应（407 代理认证除外）即认为可直连，
 *     写入直连规则集 rulesets/rs-direct.json 并按 DirectCacheTTL 缓存。
 *     直连探测失败才进入代理节点优化，避免为国内可直连域名做几十次节点探测。
 *  5. 首次连接加速（v2.2.0）：
 *       - 临时映射：可用性证据过期但仍在 ProvisionalTTL 宽限内时，继续沿用上次
 *         选中的节点（provisional），期间后台重算，完成后再切换或撤销。
 *       - 先行出站：域名尚未算出结果时，先路由到原规则目标闭包里的 urltest
 *         子组（如「🎈 自动选择」），规则集文件为 rulesets/fb-<slot>.json。
 *  6. 每个节点对应一个本地规则集文件 data/third/<id>/rulesets/rs-<slot>.json，
 *     sing-box 使用 local 规则集并自动热加载（文件变化约 100ms 内生效）。
 *  7. onBeforeCoreStart 注入：
 *       - 一个 mixed 测速入口（127.0.0.1，每节点一个 users 用户名）
 *       - auth_user → 节点 的测速路由
 *       - local 规则集定义与「域名 → 节点」节点路由
 *       - 每个 urltest 组一条「先行路由」（排在节点路由之后）
 *
 * 安全兜底：
 *  - 注入过程任何异常都回退原配置，不会导致内核启动失败。
 *  - 规则集文件先写临时文件再原子替换；写入失败则跳过对应规则。
 *  - 停止/禁用时清空规则集文件，内核重启后不再保留任何插件内容。
 */

const DAO_PLUGIN_VERSION = 'v2.5.3'
const DAO_STATS_VERSION = 2
// 直连映射的出站 tag：sing-box 内置 direct（生成配置里通常也有同名 outbound）
const DAO_DIRECT_OUTBOUND = 'direct'
// 测速入口里给直连探测保留的用户名后缀：<prefix>ud
const DAO_DIRECT_USER_SUFFIX = 'ud'
// 直连规则集文件名：rs-direct.json（与数字槽位 rs-<n>.json 区分）
const DAO_DIRECT_RULESET_FILE = 'rs-direct.json'
const DAO_DIRECT_RULESET_SUFFIX = '-rs-direct'
// 实际体验上报：Chrome 扩展等浏览器客户端 → 插件本地 HTTP 服务（127.0.0.1）
const DAO_EXPERIENCE_TOKEN = 'dao-experience-v1'
const DAO_EXPERIENCE_DEFAULT_PORT = 20125
const DAO_EXPERIENCE_PORT_TRIES = 10
const DAO_EXPERIENCE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
// 浏览器扩展「本页域名」总览：一次批量查询的域名上限
const DAO_PAGE_MAX_DOMAINS = 100
// 运行时最近连接路由缓存条数（host → 实际链路），用于扩展显示「实际节点」
const DAO_RECENT_ROUTE_LIMIT = 800
const DAO_HEALTH_URL = 'https://www.gstatic.com/generate_204'
const DAO_MIN_BYTES = 64 * 1024
const DAO_MAX_RESULTS = 24
const DAO_MAX_FEASIBLE = 32
const DAO_MAX_STATE_BYTES = 8 * 1024 * 1024
const DAO_PROBE_SAMPLE_MS = 2000
// 可用性探测只取极小 Range：让支持 Range 的站点在采样窗口内自然完成并保留 2xx 状态码。
// 旧版取 16KB，慢节点会触发主动取消，Plugins.Download 取消后不返回状态码，导致正常节点被判 unknown。
const DAO_PROBE_RANGE_KB = 2
const DAO_PROBE_MAX_KB = 16
// 单轮质量测速的额外样本上限：避免首次计算就串行测十几个节点、刷新时被上轮 feasible 撑到几十个。
const DAO_QUALITY_EXTRA_MAX = 3
const DAO_QUALITY_ROTATE_MAX = 3
const DAO_AVAILABILITY_TTL_MS = 15 * 60 * 1000
const DAO_BLOCKED_HIGH_TTL_MS = 30 * 60 * 1000
const DAO_BLOCKED_MEDIUM_TTL_MS = 10 * 60 * 1000
const DAO_AMBIGUOUS_TTL_MS = 5 * 60 * 1000
const DAO_NOT_FOUND_TTL_MS = 10 * 60 * 1000
const DAO_SERVER_ERROR_TTL_MS = 5 * 60 * 1000
const DAO_NETWORK_TTL_MS = 5 * 60 * 1000
const DAO_UNKNOWN_TTL_MS = 5 * 60 * 1000
// 扩展真实证据：页面每次加载都会刷新；ok 用较短 TTL，blocked 保留更久
const DAO_EXTENSION_OK_TTL_MS = 15 * 60 * 1000
const DAO_EXTENSION_BLOCKED_TTL_MS = 30 * 60 * 1000
const DAO_EXTENSION_NETWORK_TTL_MS = 10 * 60 * 1000
const DAO_PATH_INVALID_TTL_MS = 5 * 60 * 1000
const DAO_REAL_TTFB_FRESH_MS = 30 * 60 * 1000
const DAO_REAL_TTFB_MAX_AGE_MS = 24 * 60 * 60 * 1000
const DAO_HEALTH_TTL_MS = 10 * 60 * 1000
const DAO_HEALTH_RETRY_MS = 60 * 1000
const DAO_GLOBAL_OPEN_MS = 10 * 60 * 1000
const DAO_RETRY_MS = 5 * 60 * 1000
const DAO_RETRY_MAX_MS = 60 * 60 * 1000
const DAO_INFO_NODE_DEFAULT = ['剩余流量', '套餐到期', '到期时间', '距离下次重置']
const DAO_INFO_NODE_LEGACY = ['剩余流量', '套餐到期', '到期时间']
const DAO_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const DAO_METRIC_TEXT = { Latency: '延迟', Quality: '下载质量', Balanced: '综合评分' }
const DAO_ROUTE_MODE_TEXT = { proxy: '代理节点', direct: '直连' }
const DAO_ENTRY_STATUS_TEXT = {
  active: '缓存有效',
  provisional: '临时沿用上次节点',
  stale: '已过期',
  pending: '计算中',
  failed: '失败',
  unavailable: '无可行节点',
}
const DAO_GROUP_TYPES = new Set(['selector', 'urltest'])
const DAO_NON_PROXY_TYPES = new Set(['direct', 'block', 'dns'])
const DAO_CONFIDENCE_RANK = { low: 1, medium: 2, high: 3 }
const DAO_SOURCE_RANK = {
  health_probe: 0,
  delay_probe: 1,
  root_probe: 2,
  real_path_probe: 3,
  quality_probe: 4,
  extension_real: 5,
}
const DAO_EMPTY_REASON_TEXT = {
  'no-candidates': '没有候选节点',
  'all-blocked': '所有候选都被该站点拒绝（403/451）',
  'root-probe-ambiguous': '根路径探测 403/401，无法判定节点是否可用',
  'root-path-not-found': '根路径探测 404，探测路径无效',
  'real-path-ambiguous': '真实路径被站点/CDN 拒绝（4xx），无法判定节点是否可用',
  'probe-path-invalid': '探测路径无效（400/404），未判定节点不可用',
  'site-error': '站点返回 5xx',
  'rate-limited': '站点限流（429）',
  'all-network-error': '所有候选网络不可达',
  'insufficient-evidence': '证据不足，未找到可用节点',
  'no-valid-sample': '有可用节点，但没有有效测速样本',
}

// 可用性证据过期后允许转「临时映射」的条目前置原因：
// 只接受证据过期/内核或监控停止/计算超时等路径，规则变化、节点不存在、无可行节点一律不复活。
const DAO_PROVISIONAL_REASON = '可用性证据已过期，暂时沿用上次节点'
const DAO_PROVISIONAL_RESURRECT_REASONS = new Set([
  '选中节点没有新鲜的可用性证据',
  '可用性证据已过期，等待重新计算',
  '内核已停止，等待重新计算',
  '监控已停止，等待重新计算',
  '计算超时，等待重新计算',
  DAO_PROVISIONAL_REASON,
])

const DAO_SKIP_TEXT = {
  'fallback-rule': '命中先行规则，但缺少原链路信息',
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
  'proxies-not-ready': '内核代理列表尚未就绪',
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
    // 节点传输统计：tag -> { fails, lastFailAt, okAt, openUntil, ... }
    nodeStats: {},
    // 实际体验上报：domain -> { at, ttfbMs, loadMs, route, blockDirectUntil, ... }
    experience: {},
    // 浏览器菜单手动覆盖：domain -> 'direct' | 'proxy'（auto = 不存在）
    overrides: {},
    // 资源域纳管预算：{ hourStart, onboarded }
    resourceBudget: { hourStart: 0, onboarded: 0 },
    // 可用性证据/迁移版本
    statsVersion: 0,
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

    // urltest 先行出站：每个 urltest 组一个待定规则集
    fallbackSlots: {},
    fallbackNodes: {},
    fallbackDomains: {},
    lastFallbackWritten: {},
    fallbackWriteTimer: 0,
    fallbackWriteDirty: new Set(),
    // 当前内核配置里是否真的注入了 fb 规则；热重载到旧内核时为 false，禁止写先行文件
    fallbackInjected: false,

    // 直连优先：一个直连规则集 rs-direct.json + 测速入口里的直连用户名
    directDomains: [],
    lastDirectWritten: '',
    directWriteTimer: 0,
    directWriteDirty: false,
    directInjected: false,
    directUser: '',
    directUserAvailable: false,

    // 实际体验上报本地服务（Chrome 扩展）
    experienceServerId: '',
    experiencePort: 0,
    experienceStarting: false,
    experienceTimer: 0,
    // 映射切换后关闭旧连接的定时器：domain -> timer
    closeTimers: new Map(),
    // 最近观察到的真实连接链路：host -> { route, chain, chains, rule, network, at }
    // 扩展「本页域名」总览用它显示实际节点；包括 UDP 和插件未纳管的连接
    recentRoutes: new Map(),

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
    // 资源域探测启动时间戳（最近 60 秒），用于每分钟令牌桶
    resourceProbeTimes: [],
    inflight: new Set(),
    cancelIds: new Set(),
    stopRequested: false,
    metricEpoch: 0,
    qualityCursor: 0,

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
    let infoNodePatterns = Array.isArray(Plugin.InfoNodePattern)
      ? Plugin.InfoNodePattern.map((v) => String(v || '')).filter(Boolean)
      : DAO_INFO_NODE_DEFAULT.slice()
    // 老安装的元数据可能仍停留在三项默认值：运行时也补齐，避免要等一次重载才生效。
    if (JSON.stringify(infoNodePatterns) === JSON.stringify(DAO_INFO_NODE_LEGACY)) {
      infoNodePatterns = DAO_INFO_NODE_DEFAULT.slice()
    }
    return {
      autoStartup: Plugin.AutoStartup === true,
      metric,
      ttlMs: toNumber(Plugin.CacheTTL, 60, 1, 1440) * 60 * 1000,
      // 直连优先：先探测域名能否从本机直连；默认开启（旧安装由元数据补齐）
      directFirst: !(Plugin.DirectFirst === false || Plugin.DirectFirst === 'false'),
      // 直连判定的缓存周期；直连通常比代理稳定，默认 24 小时
      directTtlMs: toNumber(Plugin.DirectCacheTTL, 1440, 1, 43200) * 60 * 1000,
      // 实际体验上报（浏览器扩展）：本地 HTTP 服务与慢体验阈值
      experienceEnabled: !(Plugin.ExperienceEnabled === false || Plugin.ExperienceEnabled === 'false'),
      experiencePort: toNumber(Plugin.ExperiencePort, DAO_EXPERIENCE_DEFAULT_PORT, 1024, 65535),
      experienceSlowMs: toNumber(Plugin.ExperienceSlowMs, 800, 100, 15000),
      experienceBlockMs: toNumber(Plugin.ExperienceBlockMinutes, 360, 1, 10080) * 60 * 1000,
      // 真实体验证据与真实资源复测
      experienceRealEvidence: !(
        Plugin.ExperienceRealEvidence === false || Plugin.ExperienceRealEvidence === 'false'
      ),
      experienceWeight: toNumber(Plugin.ExperienceWeight, 25, 0, 60) / 100,
      realPathProbe: !(Plugin.RealPathProbe === false || Plugin.RealPathProbe === 'false'),
      resourceDomains: !(Plugin.ResourceDomains === false || Plugin.ResourceDomains === 'false'),
      resourceDomainMax: toNumber(Plugin.ResourceDomainMax, 300, 0, 2000),
      resourceOnboardPerReport: toNumber(Plugin.ResourceOnboardPerReport, 6, 0, 30),
      resourceOnboardPerHour: toNumber(Plugin.ResourceOnboardPerHour, 40, 0, 500),
      resourceProbePerMinute: toNumber(Plugin.ResourceProbePerMinute, 2, 1, 20),
      resourceProbeCandidates: toNumber(Plugin.ResourceProbeCandidates, 12, 1, 200),
      resourceProbeCooldownMs:
        toNumber(Plugin.ResourceProbeCooldownMinutes, 360, 0, 10080) * 60 * 1000,
      resourceQualityProbe:
        Plugin.ResourceQualityProbe === true || Plugin.ResourceQualityProbe === 'true',
      probeUrlMaxAgeMs: toNumber(Plugin.ProbeUrlMaxAgeDays, 7, 1, 30) * 24 * 60 * 60 * 1000,
      // 可用性证据过期后，最多沿用上次选中节点多久（0 = 关闭临时映射）
      provisionalTtlMs: toNumber(Plugin.ProvisionalTTL, 1440, 0, 10080) * 60 * 1000,
      // 未算出结果时是否先路由到规则目标闭包里的 urltest 子组；旧安装缺省开启
      urltestFallback: !(Plugin.UrltestFallback === false || Plugin.UrltestFallback === 'false'),
      latencyConcurrency: toNumber(Plugin.LatencyConcurrency, 8, 1, 32),
      latencyTimeout: toNumber(Plugin.LatencyTimeout, 3000, 500, 15000),
      qualitySampleMs: toNumber(Plugin.QualitySampleMs, 3000, 1000, 15000),
      qualityMaxKB: toNumber(Plugin.QualityMaxKB, 2048, 64, 32768),
      qualityPreFilterMax: toNumber(Plugin.QualityPreFilterMax, 6, 0, 500),
      testPort: toNumber(Plugin.TestPort, 20124, 1024, 65535),
      policy,
      exclude,
      ignorePinGroups,
      infoNodePatterns,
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

  const PROBE_AUTH_PATH_RE =
    /(^|\/)(login|signin|signup|logout|auth|oauth|session|token|signature)(\/|$)/i
  const PROBE_BLOCK_PATH_RE = /^\/(generate_204|gen_204|favicon\.ico)(\/|$)/i

  const isBlockedProbePath = (raw) => {
    try {
      const path = new URL(String(raw || '')).pathname
      let decoded = path
      try {
        decoded = decodeURIComponent(path)
      } catch {}
      return PROBE_BLOCK_PATH_RE.test(decoded)
    } catch {
      return true
    }
  }

  /** 校验扩展上报的真实资源 URL，避免把 query/token 路径带进插件状态 */
  const sanitizeProbeUrl = (raw, expectedHost, sampleType = '', sampleStatus = 0) => {
    let url
    try {
      url = new URL(String(raw || ''))
    } catch {
      return ''
    }
    if (!/^https?:$/.test(url.protocol)) return ''
    if (url.username || url.password) return ''
    if (normalizeHost(url.hostname) !== normalizeHost(expectedHost)) return ''
    if (url.search || url.hash) return ''
    const path = url.pathname
    if (!path.startsWith('/') || path === '/') return ''
    if (path.length > 512) return ''
    let decodedPath = path
    try {
      decodedPath = decodeURIComponent(path)
    } catch {}
    if (PROBE_BLOCK_PATH_RE.test(decodedPath)) return ''
    const segments = decodedPath.split('/').filter(Boolean)
    if (segments.some((segment) => segment === '.' || segment === '..')) return ''
    if (PROBE_AUTH_PATH_RE.test(decodedPath)) return ''
    const staticType = ['img', 'image', 'script', 'link', 'stylesheet', 'css', 'font'].includes(
      String(sampleType || '').toLowerCase(),
    )
    const status = Number(sampleStatus) || 0
    const observedOk = (status >= 200 && status < 300) || status === 304
    if (!(staticType && observedOk)) {
      const tokenLike = segments.some(
        (segment) =>
          /^[A-Za-z0-9_-]{24,}$/.test(segment) && /[0-9]/.test(segment) && /[A-Za-z]/.test(segment),
      )
      if (tokenLike) return ''
    }
    return `${url.origin}${path}`
  }

  const probeUrlFresh = (entry, settings, now = Date.now()) => {
    if (!settings?.realPathProbe) return ''
    if (!entry?.probeUrl) return ''
    if (isBlockedProbePath(entry.probeUrl)) return ''
    if (now - (Number(entry.probeUrlAt) || 0) > settings.probeUrlMaxAgeMs) return ''
    if (Number(entry.probeUrlFailStreak) >= 2) return ''
    return entry.probeUrl
  }

  /**
   * 资源域只用真实资源路径；主文档根路径优先，根路径无效时第二轮再用真实路径。
   */
  const resolveTestUrl = (domain, entry, settings, round = 1) => {
    const root = buildTestUrl(domain, entry?.scope?.port)
    const probe = probeUrlFresh(entry, settings)
    if (entry?.origin === 'resource') {
      return probe ? { url: probe, kind: 'real' } : { url: '', kind: 'missing' }
    }
    if (round === 2 && probe) return { url: probe, kind: 'real' }
    if (Number(entry?.rootPathInvalidUntil) > Date.now() && probe) {
      return { url: probe, kind: 'real' }
    }
    return { url: root, kind: 'root' }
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

  /** 信息节点（剩余流量/套餐到期等）能返回 204，必须在候选层显式排除 */
  const isInfoNode = (tag) => {
    const patterns = readConfig().infoNodePatterns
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
      (tag) => runtime.slots[tag] !== undefined && !isExcludedNode(tag) && !isInfoNode(tag),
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

  /** 只断开某个域名的现有连接，让新映射对下一次连接立即生效 */
  const closeConnectionsForDomain = async (domain) => {
    if (!runtime.coreRunning || !runtime.injected || !domain) return 0
    try {
      const api = getClashApi()
      if (!api) return 0
      const res = await apiFetch('/connections')
      if (!res.ok) return 0
      const data = await res.json().catch(() => ({}))
      const list = Array.isArray(data?.connections) ? data.connections : []
      let closed = 0
      for (const conn of list) {
        if (normalizeHost(conn?.metadata?.host) !== domain) continue
        const id = conn?.id
        if (!id) continue
        const deleted = await apiFetch(`/connections/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(
          () => null,
        )
        if (deleted && deleted.ok) closed++
      }
      if (closed) log('info', `已断开 ${domain} 的 ${closed} 条旧连接，等待客户端按新映射重连`)
      return closed
    } catch (error) {
      log('debug', `断开 ${domain} 旧连接失败：${error?.message || error}`)
      return 0
    }
  }

  const clearCloseTimers = () => {
    for (const timer of runtime.closeTimers.values()) clearTimeout(timer)
    runtime.closeTimers.clear()
  }

  const closeDomainConnectionsSoon = (domain, delay = 700) => {
    if (!runtime.coreRunning || !runtime.injected || !domain) return
    const existing = runtime.closeTimers.get(domain)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      runtime.closeTimers.delete(domain)
      closeConnectionsForDomain(domain).catch(() => {})
    }, delay)
    runtime.closeTimers.set(domain, timer)
  }

  /** 读取 Clash API 当前连接的真实链路：host -> { route, chain, chains, rule, network, start } */
  const getConnectionRoutes = async () => {
    // 只依赖内核是否运行：实际链路查询不要求本插件已完成注入，
    // 热重载/恢复 runtime 的短窗口内也能给扩展返回真实节点。
    try {
      const kernel = Plugins.useKernelApiStore()
      if (!kernel?.running) return {}
      const api = getClashApi()
      if (!api) return {}
      // 本地 Clash API 正常应在毫秒级返回；加超时避免 /page 或上报被挂住
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 2500)
      try {
        const res = await apiFetch('/connections', { signal: controller.signal })
        if (!res.ok) return {}
        const data = await res.json().catch(() => ({}))
        const list = Array.isArray(data?.connections) ? data.connections : []
        const map = {}
        for (const conn of list) {
          // 插件自己的测速连接（auth_user → 节点）不能当成用户实际链路
          const connType = String(conn?.metadata?.type || '')
          const testTag = runtime.testInboundTag
          const isTestConn =
            (testTag && (connType === testTag || connType.endsWith('/' + testTag))) ||
            /\/?dao\d*-test-in$/.test(connType)
          if (isTestConn) continue
          const host = normalizeHost(conn?.metadata?.host)
          if (!host) continue
          const chains = Array.isArray(conn?.chains) ? conn.chains.filter(Boolean) : []
          const leaf = String(chains[0] || '')
          if (!leaf) continue
          const start = String(conn?.start || '')
          const prev = map[host]
          if (prev && prev.start > start) continue
          map[host] = {
            route: leaf === 'direct' ? 'direct' : leaf === 'block' ? 'block' : leaf === 'dns' ? 'dns' : 'proxy',
            chain: leaf,
            chains: chains.slice(0, 10),
            rule: String(conn?.rule || ''),
            network: String(conn?.metadata?.network || 'tcp'),
            start,
          }
        }
        return map
      } finally {
        clearTimeout(timer)
      }
    } catch {
      return {}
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
      const expNow = Date.now()
      const experience = {}
      for (const [domain, item] of Object.entries(state.experience || {})) {
        if (!item || typeof item !== 'object') continue
        if (expNow - (Number(item.at) || 0) > DAO_EXPERIENCE_MAX_AGE_MS) continue
        experience[domain] = item
      }
      const payload = {
        version: 2,
        statsVersion: state.statsVersion,
        savedAt: Date.now(),
        paused: !!state.paused,
        routeHash: state.routeHash,
        domains: state.domains,
        experience,
        overrides: state.overrides,
        logs: state.logs,
        archived: state.archived,
        nodeHealth: state.nodeHealth,
        nodeStats: state.nodeStats,
        resourceBudget: state.resourceBudget,
      }
      let text = JSON.stringify(payload)
      if (text.length > DAO_MAX_STATE_BYTES) {
        // 预算超限时只裁剪磁盘副本，避免破坏内存中的证据与映射
        const trimmed = JSON.parse(text)
        trimmed.logs = []
        trimmed.archived = []
        trimmed.experience = {}
        text = JSON.stringify(trimmed)
        if (text.length > DAO_MAX_STATE_BYTES) {
          const entries = Object.values(trimmed.domains || {}).sort(
            (a, b) => (a?.lastSeenAt || 0) - (b?.lastSeenAt || 0),
          )
          for (const entry of entries) {
            if (text.length <= DAO_MAX_STATE_BYTES) break
            if (!entry) continue
            entry.results = []
            entry.nodeAvailability = {}
            entry.feasible = []
            if (entry.chosen) entry.lastChosen = entry.chosen
            entry.chosen = null
            entry.mode = 'proxy'
            entry.directEvidence = null
            entry.verification = null
            entry.provisionalUntil = 0
            entry.provisionalAt = 0
            entry.fallbackTag = ''
            entry.status = 'stale'
            entry.expiresAt = 0
            text = JSON.stringify(trimmed)
          }
        }
        log('warn', `状态文件超过 ${Math.round(DAO_MAX_STATE_BYTES / 1024 / 1024)}MB，已裁剪日志和旧条目结果后保存`)
      }
      await Plugins.WriteFile(STATE_TMP, text)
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
      mode: raw.mode === 'direct' || raw.chosen === DAO_DIRECT_OUTBOUND ? 'direct' : 'proxy',
      directEvidence:
        raw.directEvidence && typeof raw.directEvidence === 'object' ? raw.directEvidence : null,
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
      nodeAvailability: raw.nodeAvailability && typeof raw.nodeAvailability === 'object' ? raw.nodeAvailability : {},
      feasible: Array.isArray(raw.feasible) ? raw.feasible.slice(0, DAO_MAX_FEASIBLE) : [],
      verification: raw.verification && typeof raw.verification === 'object' ? raw.verification : null,
      availability: raw.availability && typeof raw.availability === 'object' ? raw.availability : null,
      lastChosen: raw.lastChosen || null,
      unavailableReason: raw.unavailableReason || '',
      provisionalUntil: Number(raw.provisionalUntil) || 0,
      provisionalAt: Number(raw.provisionalAt) || 0,
      fallbackTag: raw.fallbackTag || '',
      scopeInvalid: !!raw.scopeInvalid,
      groupId: raw.groupId || null,
      groupLocked: !!raw.groupLocked,
      origin: raw.origin === 'main' || raw.origin === 'resource' ? raw.origin : '',
      probeUrl: raw.probeUrl || '',
      probeUrlAt: Number(raw.probeUrlAt) || 0,
      probeUrlStatus: Number(raw.probeUrlStatus) || 0,
      probeUrlFailStreak: Number(raw.probeUrlFailStreak) || 0,
      probeUrlInvalidAt: Number(raw.probeUrlInvalidAt) || 0,
      rootPathInvalidUntil: Number(raw.rootPathInvalidUntil) || 0,
      realTtfb: raw.realTtfb && typeof raw.realTtfb === 'object' ? raw.realTtfb : {},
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

  const ttlForEvidence = (failureClass, confidence, source = 'root_probe') => {
    if (source === 'extension_real') {
      if (failureClass === 'ok') return DAO_EXTENSION_OK_TTL_MS
      if (failureClass === 'blocked') return DAO_EXTENSION_BLOCKED_TTL_MS
      if (failureClass === 'network_error') return DAO_EXTENSION_NETWORK_TTL_MS
      return DAO_AMBIGUOUS_TTL_MS
    }
    if (source === 'real_path_probe') {
      if (failureClass === 'ok') return DAO_AVAILABILITY_TTL_MS
      if (failureClass === 'probe_path_invalid') return DAO_PATH_INVALID_TTL_MS
      return DAO_AMBIGUOUS_TTL_MS
    }
    if (failureClass === 'ok') return DAO_AVAILABILITY_TTL_MS
    if (failureClass === 'blocked') {
      return confidence === 'high' ? DAO_BLOCKED_HIGH_TTL_MS : DAO_BLOCKED_MEDIUM_TTL_MS
    }
    if (failureClass === 'ambiguous' || failureClass === 'auth_required') return DAO_AMBIGUOUS_TTL_MS
    if (failureClass === 'not_found') return DAO_NOT_FOUND_TTL_MS
    if (failureClass === 'server_error') return DAO_SERVER_ERROR_TTL_MS
    if (failureClass === 'network_error') return DAO_NETWORK_TTL_MS
    if (failureClass === 'probe_path_invalid') return DAO_PATH_INVALID_TTL_MS
    return DAO_UNKNOWN_TTL_MS
  }

  const makeEvidence = (failureClass, confidence, source, status, reason, at = Date.now()) => ({
    class: failureClass,
    confidence,
    source,
    status: Number(status) || 0,
    reason: String(reason || ''),
    at,
    expiresAt: at + ttlForEvidence(failureClass, confidence, source),
  })

  const legacyEvidenceFromRow = (row, entry, now) => {
    const status = Number(row?.status) || 0
    const error = String(row?.error || '')
    const at = Number(row?.at) || Number(entry?.updatedAt) || now
    if (status === 200 || status === 206) return makeEvidence('ok', 'medium', 'quality_probe', status, 'legacy_http_ok', at)
    if (status === 403 || status === 451) return makeEvidence('ambiguous', 'low', 'root_probe', status, 'legacy_root_blocked', at)
    if (status === 401) return makeEvidence('auth_required', 'medium', 'root_probe', status, 'legacy_auth_required', at)
    if (status === 404 || status === 410) return makeEvidence('not_found', 'medium', 'root_probe', status, 'legacy_not_found', at)
    if (status === 429) return makeEvidence('server_error', 'medium', 'root_probe', status, 'legacy_rate_limited', at)
    if (status >= 500) return makeEvidence('server_error', 'medium', 'root_probe', status, 'legacy_server_error', at)
    if (status === 407) return makeEvidence('local_error', 'high', 'root_probe', status, 'legacy_local_error', at)
    if (status === 0 && /timeout|timed out|tls|x509|dial|connect|reset|eof|refused|unreachable|network/i.test(error)) {
      return makeEvidence('network_error', 'medium', 'root_probe', 0, 'legacy_network_error', at)
    }
    return makeEvidence('unknown', 'low', 'root_probe', status, 'legacy_unknown', at)
  }

  /** 旧版结果迁移：完全忽略 row.ok，只按 status 重新推断；没有 200/206 证据的映射会被撤销 */
  const migrateEntryAvailability = (entry, now) => {
    const evidence = {}
    const feasible = []
    const counts = {
      ok: 0,
      blocked: 0,
      ambiguous: 0,
      auth_required: 0,
      not_found: 0,
      server_error: 0,
      network_error: 0,
      unknown: 0,
      local_error: 0,
    }
    const rows = Array.isArray(entry.results) ? entry.results : []
    for (const row of rows) {
      if (!row?.node) continue
      const ev = legacyEvidenceFromRow(row, entry, now)
      evidence[row.node] = ev
      counts[ev.class] = (counts[ev.class] || 0) + 1
      if (ev.class === 'ok') {
        feasible.push({
          node: row.node,
          delay: Number.isFinite(Number(row.delay)) && Number(row.delay) > 0 ? Number(row.delay) : null,
          speedKbps: Number(row.speedKbps) || 0,
          at: ev.at,
        })
      }
    }
    feasible.sort(
      (a, b) =>
        (b.speedKbps || 0) - (a.speedKbps || 0) ||
        (a.delay || 1e9) - (b.delay || 1e9),
    )
    entry.nodeAvailability = evidence
    entry.feasible = feasible.slice(0, DAO_MAX_FEASIBLE)
    entry.availability = counts
    const oldChosen = entry.chosen
    const verification = oldChosen ? evidence[oldChosen] : null
    if (oldChosen && verification?.class === 'ok') {
      entry.lastChosen = entry.lastChosen || oldChosen
      entry.verification = verification
      entry.status = 'active'
      entry.expiresAt = Math.min(
        Number(entry.expiresAt) || now + DAO_AVAILABILITY_TTL_MS,
        verification.expiresAt,
      )
      entry.reason = '已迁移可用性证据'
      return { kept: true, revoked: false }
    }
    entry.lastChosen = entry.lastChosen || oldChosen || null
    entry.chosen = null
    entry.verification = null
    entry.status = 'stale'
    entry.expiresAt = 0
    entry.retryAt = 0
    entry.reason = oldChosen
      ? '可用性未验证，已撤销旧映射（v2.1.0 迁移）'
      : entry.reason || ''
    entry.unavailableReason = oldChosen ? 'insufficient-evidence' : entry.unavailableReason || ''
    return { kept: false, revoked: !!oldChosen }
  }

  const migrateAvailabilityState = () => {
    const now = Date.now()
    let cleared = 0
    let kept = 0
    let revoked = 0
    for (const stats of Object.values(state.nodeStats)) {
      if (!stats || typeof stats !== 'object') continue
      if (Number(stats.openUntil) > 0) {
        stats.legacyOpenUntil = Number(stats.openUntil) || 0
        cleared++
      }
      if (Number(stats.fails) > 0) stats.legacyFails = Number(stats.fails) || 0
      stats.openUntil = 0
      stats.fails = 0
      stats.v = DAO_STATS_VERSION
      stats.updatedAt = now
    }
    for (const entry of Object.values(state.domains)) {
      if (!entry || typeof entry !== 'object') continue
      if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) continue
      if (!entry.chosen && entry.status !== 'active' && !Array.isArray(entry.results)) continue
      const result = migrateEntryAvailability(entry, now)
      if (result.kept) kept++
      if (result.revoked) revoked++
    }
    state.statsVersion = DAO_STATS_VERSION
    if (cleared || kept || revoked) {
      log(
        'info',
        `可用性模型迁移完成：清理 ${cleared} 个节点熔断，保留 ${kept} 个有 200/206 证据的映射，撤销 ${revoked} 个无证据映射`,
      )
    }
  }

  /**
   * 加载时清掉已过期与迁移遗留的 legacy_unknown 证据，缩小状态文件。
   * 例外：chosen/lastChosen 的过期 ok 证据若仍在 ProvisionalTTL 宽限内必须保留，
   * 否则重启后 markProvisional 拿不到 expiresAt，「沿用上次节点」在重启场景失效。
   */
  const pruneLoadedEvidence = () => {
    const now = Date.now()
    const ttl = readConfig().provisionalTtlMs
    let removed = 0
    for (const entry of Object.values(state.domains)) {
      if (!entry) continue
      if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) {
        const evidence = entry.directEvidence
        if (!evidence) continue
        const expiresAt = Number(evidence.expiresAt) || 0
        if (expiresAt <= now && !(ttl > 0 && expiresAt + ttl > now)) {
          entry.directEvidence = null
          removed++
        }
        continue
      }
      const map = entry?.nodeAvailability
      if (!map || typeof map !== 'object') continue
      const provisionalNode =
        ttl > 0 &&
        !entry.scopeInvalid &&
        ['active', 'provisional', 'stale'].includes(entry.status) &&
        (entry.status !== 'stale' || DAO_PROVISIONAL_RESURRECT_REASONS.has(String(entry.reason || '')))
          ? entry.chosen || entry.lastChosen
          : ''
      for (const [node, ev] of Object.entries(map)) {
        const expired =
          !ev || String(ev.reason || '').startsWith('legacy_unknown') || Number(ev.expiresAt) <= now
        if (!expired) continue
        const keepForProvisional =
          !!provisionalNode &&
          node === provisionalNode &&
          !!ev &&
          ev.class === 'ok' &&
          !String(ev.reason || '').startsWith('legacy_unknown') &&
          Number(ev.expiresAt) + ttl > now
        if (keepForProvisional) continue
        delete map[node]
        removed++
      }
    }
    return removed
  }

  const applyLoadedState = (raw) => {
    if (!raw || typeof raw !== 'object') return
    runtime.stateLoadedFromFile = true
    state.paused = !!raw.paused
    state.routeHash = typeof raw.routeHash === 'string' ? raw.routeHash : ''
    state.statsVersion = Number(raw.statsVersion) || 0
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
        entry.nodeAvailability =
          entry.nodeAvailability && typeof entry.nodeAvailability === 'object' ? entry.nodeAvailability : {}
        entry.feasible = Array.isArray(entry.feasible) ? entry.feasible.slice(0, DAO_MAX_FEASIBLE) : []
        entry.verification = entry.verification && typeof entry.verification === 'object' ? entry.verification : null
        entry.availability = entry.availability && typeof entry.availability === 'object' ? entry.availability : null
        entry.lastChosen = entry.lastChosen || null
        entry.mode = entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND ? 'direct' : 'proxy'
        entry.directEvidence =
          entry.mode === 'direct' && entry.directEvidence && typeof entry.directEvidence === 'object'
            ? entry.directEvidence
            : null
        if (entry.mode === 'direct') entry.chosen = DAO_DIRECT_OUTBOUND
        entry.unavailableReason = entry.unavailableReason || ''
        entry.provisionalUntil = Number(entry.provisionalUntil) || 0
        entry.provisionalAt = Number(entry.provisionalAt) || 0
        entry.fallbackTag = entry.fallbackTag || ''
        entry.scopeInvalid = !!entry.scopeInvalid
        entry.origin = entry.origin === 'main' || entry.origin === 'resource' ? entry.origin : ''
        entry.probeUrl = entry.probeUrl || ''
        entry.probeUrlAt = Number(entry.probeUrlAt) || 0
        entry.probeUrlStatus = Number(entry.probeUrlStatus) || 0
        entry.probeUrlFailStreak = Number(entry.probeUrlFailStreak) || 0
        entry.probeUrlInvalidAt = Number(entry.probeUrlInvalidAt) || 0
        entry.rootPathInvalidUntil = Number(entry.rootPathInvalidUntil) || 0
        const realTtfb = entry.realTtfb && typeof entry.realTtfb === 'object' ? entry.realTtfb : {}
        for (const [node, sample] of Object.entries(realTtfb)) {
          if (!sample || Date.now() - (Number(sample.lastAt) || 0) > DAO_REAL_TTFB_MAX_AGE_MS) {
            delete realTtfb[node]
          }
        }
        entry.realTtfb = realTtfb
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
      state.statsVersion = DAO_STATS_VERSION
    }
    const expNow = Date.now()
    const experience = {}
    const rawExperience = raw.experience && typeof raw.experience === 'object' ? raw.experience : {}
    for (const [domain, item] of Object.entries(rawExperience)) {
      if (!item || typeof item !== 'object') continue
      if (expNow - (Number(item.at) || 0) > DAO_EXPERIENCE_MAX_AGE_MS) continue
      experience[domain] = item
    }
    state.experience = experience
    const rawBudget = raw.resourceBudget && typeof raw.resourceBudget === 'object' ? raw.resourceBudget : null
    state.resourceBudget = {
      hourStart: Number(rawBudget?.hourStart) || 0,
      onboarded: Number(rawBudget?.onboarded) || 0,
    }
    state.overrides = {}
    const rawOverrides = raw.overrides && typeof raw.overrides === 'object' ? raw.overrides : {}
    for (const [domain, mode] of Object.entries(rawOverrides)) {
      if (mode === 'direct' || mode === 'proxy') state.overrides[domain] = mode
    }
    if (Array.isArray(raw.logs)) state.logs.splice(0, state.logs.length, ...raw.logs.slice(0, 2000))
    if (Array.isArray(raw.archived)) state.archived.splice(0, state.archived.length, ...raw.archived.slice(0, 300))
    if (raw.version === 2 && state.statsVersion < DAO_STATS_VERSION) {
      migrateAvailabilityState()
    }
    const pruned = pruneLoadedEvidence()
    if (pruned) log('info', `加载时清理 ${pruned} 条过期/迁移遗留证据`)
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
        if (entry.scopeInvalid) return false
        // 直连条目只进 rs-direct.json，绝不写进节点规则集
        if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) return false
        if (entry.status !== 'active' && entry.status !== 'pending' && entry.status !== 'provisional') {
          return false
        }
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

  // ---------------------------------------------------------------------------
  // urltest 先行出站（未算出结果时先走规则目标闭包里的 urltest 子组）
  // ---------------------------------------------------------------------------

  const fallbackFilePath = (slot) => `${RULESET_DIR}/fb-${slot}.json`

  /** 先行规则集只保留「还没有可用映射」的域名；失效条目不会继续劫持路由 */
  const buildFallbackContent = (slot) => {
    const domains = [...new Set(runtime.fallbackDomains[slot] || [])]
      .filter((domain) => {
        const entry = state.domains[domain]
        // 新域名在 computeJob 开始前还没有 entry，需要保留先行写入
        if (!entry) return true
        if (entry.scopeInvalid) return false
        if (entry.chosen && (entry.status === 'active' || entry.status === 'provisional')) return false
        if (!['pending', 'stale', 'failed'].includes(entry.status)) return false
        return true
      })
      .sort()
    return JSON.stringify({ version: 1, rules: domains.length ? [{ domain: domains }] : [] })
  }

  const writeFallbackFile = async (slot, force) => {
    const content = buildFallbackContent(slot)
    if (!force && runtime.lastFallbackWritten[slot] === content) return true
    const path = fallbackFilePath(slot)
    const tmp = `${path}.tmp`
    try {
      await Plugins.WriteFile(tmp, content)
      await Plugins.MoveFile(tmp, path)
      runtime.lastFallbackWritten[slot] = content
      return true
    } catch (error) {
      try {
        await Plugins.WriteFile(path, content)
        runtime.lastFallbackWritten[slot] = content
        return true
      } catch (inner) {
        log('warn', `写入先行规则集 fb-${slot} 失败：${inner?.message || inner || error?.message || error}`)
        return false
      }
    }
  }

  const writeFallbackFiles = async (slots, force) => {
    await Plugins.MakeDir(RULESET_DIR).catch(() => {})
    for (const slot of slots) {
      await writeFallbackFile(slot, force)
    }
  }

  const scheduleFallbackWrite = (slots) => {
    if (runtime.disposed) return
    for (const slot of slots) runtime.fallbackWriteDirty.add(slot)
    if (runtime.fallbackWriteTimer) return
    runtime.fallbackWriteTimer = setTimeout(async () => {
      runtime.fallbackWriteTimer = 0
      const pending = [...runtime.fallbackWriteDirty]
      runtime.fallbackWriteDirty.clear()
      await writeFallbackFiles(pending, false)
    }, 300)
  }

  // ---------------------------------------------------------------------------
  // 直连映射（v2.3.0）
  // ---------------------------------------------------------------------------

  const directFilePath = () => `${RULESET_DIR}/${DAO_DIRECT_RULESET_FILE}`

  /** 直连规则集只写「直连探测通过且仍有效」的域名；失效条目不会继续劫持路由 */
  const buildDirectContent = () => {
    const domains = [...new Set(runtime.directDomains)]
      .filter((domain) => {
        const entry = state.domains[domain]
        if (!entry || entry.scopeInvalid) return false
        if (entry.mode !== 'direct' && entry.chosen !== DAO_DIRECT_OUTBOUND) return false
        if (state.overrides[domain] === 'proxy') return false
        if (Number(state.experience[domain]?.blockDirectUntil) > Date.now()) return false
        if (entry.status !== 'active' && entry.status !== 'pending' && entry.status !== 'provisional') {
          return false
        }
        return true
      })
      .sort()
    return JSON.stringify({ version: 1, rules: domains.length ? [{ domain: domains }] : [] })
  }

  const writeDirectFile = async (force) => {
    const content = buildDirectContent()
    if (!force && runtime.lastDirectWritten === content) return true
    const path = directFilePath()
    const tmp = `${path}.tmp`
    try {
      await Plugins.WriteFile(tmp, content)
      await Plugins.MoveFile(tmp, path)
      runtime.lastDirectWritten = content
      return true
    } catch (error) {
      try {
        await Plugins.WriteFile(path, content)
        runtime.lastDirectWritten = content
        return true
      } catch (inner) {
        log(
          'warn',
          `写入直连规则集 ${DAO_DIRECT_RULESET_FILE} 失败：${inner?.message || inner || error?.message || error}`,
        )
        return false
      }
    }
  }

  const scheduleDirectWrite = () => {
    if (runtime.disposed || !runtime.directInjected) return
    runtime.directWriteDirty = true
    if (runtime.directWriteTimer) return
    runtime.directWriteTimer = setTimeout(async () => {
      runtime.directWriteTimer = 0
      if (!runtime.directWriteDirty) return
      runtime.directWriteDirty = false
      await writeDirectFile(false)
    }, 300)
  }

  /** 把域名从所有节点/先行规则集移到直连规则集 */
  const applyDirectMapping = (domain) => {
    clearFallbackFor(domain)
    const touched = new Set()
    for (const key of Object.keys(runtime.slotDomains)) {
      const list = runtime.slotDomains[key]
      const index = list.indexOf(domain)
      if (index !== -1) {
        list.splice(index, 1)
        touched.add(Number(key))
      }
    }
    const already = runtime.directDomains.includes(domain)
    if (!already) runtime.directDomains.push(domain)
    const entry = state.domains[domain]
    if (entry && !already) entry.appliedAt = Date.now()
    if (touched.size) scheduleRuleSetWrite([...touched])
    scheduleDirectWrite()
    return true
  }

  /** 从所有先行规则集中移除域名（全局互斥），返回是否发生变化 */
  const clearFallbackFor = (domain) => {
    const touched = []
    for (const [key, list] of Object.entries(runtime.fallbackDomains)) {
      if (!Array.isArray(list)) continue
      const index = list.indexOf(domain)
      if (index !== -1) {
        list.splice(index, 1)
        touched.push(Number(key))
      }
    }
    const entry = state.domains[domain]
    if (entry && entry.fallbackTag) entry.fallbackTag = ''
    if (touched.length) scheduleFallbackWrite(touched)
    return touched.length > 0
  }

  const clearFallbackAll = async () => {
    const slots = Object.keys(runtime.fallbackDomains).map(Number)
    for (const slot of slots) runtime.fallbackDomains[slot] = []
    for (const entry of Object.values(state.domains)) {
      if (entry && entry.fallbackTag) entry.fallbackTag = ''
    }
    if (slots.length) await writeFallbackFiles(slots, true)
  }

  /**
   * 从规则目标出发 BFS，找第一个 urltest 子组。
   * 目标本身就是 urltest 时不返回（原路由已经走 urltest，无需先行）。
   */
  const resolveFallbackUrltest = (scope, proxies) => {
    const target = scope?.outbound
    if (!target || !proxies) return ''
    const root = proxies[target]
    if (!root || !Array.isArray(root.all)) return ''
    if (String(root.type || '').toLowerCase() === 'urltest') return ''
    const queue = root.all.slice()
    const seen = new Set()
    while (queue.length) {
      const tag = queue.shift()
      if (!tag || seen.has(tag)) continue
      seen.add(tag)
      const proxy = proxies[tag]
      if (!proxy || !Array.isArray(proxy.all)) continue
      if (
        String(proxy.type || '').toLowerCase() === 'urltest' &&
        runtime.fallbackSlots[tag] !== undefined
      ) {
        return tag
      }
      queue.push(...proxy.all)
    }
    return ''
  }

  /** 从 state 恢复的旧 scope 无法确认链路时保守跳过，避免绕过手动固定 */
  const fallbackScopePinned = (entry, proxies) => {
    const scope = entry?.scope || {}
    const chains = Array.isArray(scope.chains) ? scope.chains : []
    const targetIndex = chains.lastIndexOf(scope.outbound)
    if (targetIndex < 1) return true
    const group = proxies?.[scope.outbound]
    if (!group || !Array.isArray(group.all)) return true
    return chainGroupPinned(chains, proxies, readConfig().policy, targetIndex).pinned
  }

  /** 没有有效映射时，把域名放进对应 urltest 先行规则集 */
  const ensureFallbackFor = (domain, scope) => {
    const settings = readConfig()
    if (!settings.urltestFallback || state.paused || !runtime.injected || !runtime.fallbackInjected) {
      return ''
    }
    const entry = state.domains[domain]
    if (entry) {
      if (entry.scopeInvalid) return ''
      if (entry.chosen && (entry.status === 'active' || entry.status === 'provisional')) {
        clearFallbackFor(domain)
        return ''
      }
      if (entry.status === 'unavailable' || entry.status === 'active' || entry.status === 'provisional') {
        clearFallbackFor(domain)
        return ''
      }
    }
    if (!scope?.outbound) {
      clearFallbackFor(domain)
      return ''
    }
    const proxies = getProxies()
    // 启动初期代理列表未就绪：无法可靠解析 urltest，先保留现状，等下次连接再处理
    if (!proxies || !Object.keys(proxies).length) return ''
    if (entry && ['pending', 'stale', 'failed'].includes(entry.status) && fallbackScopePinned(entry, proxies)) {
      clearFallbackFor(domain)
      return ''
    }
    const tag = resolveFallbackUrltest(scope, proxies)
    if (!tag) {
      clearFallbackFor(domain)
      return ''
    }
    const slot = runtime.fallbackSlots[tag]
    if (slot === undefined) return ''
    // 已在目标先行列表中则直接返回，避免每条连接都移除/重加并重复写文件
    if (Array.isArray(runtime.fallbackDomains[slot]) && runtime.fallbackDomains[slot].includes(domain)) {
      if (entry && entry.fallbackTag !== tag) entry.fallbackTag = tag
      return tag
    }
    // 先移除其他先行列表，保证一个域名只命中一条 fb 规则
    clearFallbackFor(domain)
    if (!Array.isArray(runtime.fallbackDomains[slot])) runtime.fallbackDomains[slot] = []
    runtime.fallbackDomains[slot].push(domain)
    if (entry) entry.fallbackTag = tag
    scheduleFallbackWrite([slot])
    log('debug', `${domain} 先行路由 → ${tag}`)
    return tag
  }

  /**
   * 从 state 重建先行列表。groups 可以是配置组映射（启动前）或 Clash API proxies（运行时）；
   * proxies 用于判断手动固定。无法确认链路/目标组的条目保守跳过。
   */
  const rebuildFallbackMappings = ({ groups, proxies } = {}) => {
    const slots = Object.keys(runtime.fallbackDomains).map(Number)
    // 功能关闭/暂停：允许清空列表，调用方负责把空内容写回文件
    if (state.paused || !readConfig().urltestFallback || !runtime.fallbackInjected) {
      for (const slot of slots) runtime.fallbackDomains[slot] = []
      for (const entry of Object.values(state.domains)) {
        if (entry && entry.fallbackTag) entry.fallbackTag = ''
      }
      return 0
    }
    // proxies 未就绪时无法可靠判断固定/目标组：先保留现状，避免清空后与磁盘文件不一致
    const groupMap = groups || getProxies()
    const proxyMap = proxies || getProxies()
    if (!proxyMap || !Object.keys(proxyMap).length) return 0
    // 新域名在 computeJob 创建 entry 前只存在于先行列表：重建时保留，避免丢失排队的先行路由
    const preserved = []
    for (const [key, list] of Object.entries(runtime.fallbackDomains)) {
      if (!Array.isArray(list)) continue
      for (const domain of list) {
        if (!state.domains[domain]) preserved.push({ slot: Number(key), domain })
      }
    }
    for (const slot of slots) runtime.fallbackDomains[slot] = []
    for (const entry of Object.values(state.domains)) {
      if (entry && entry.fallbackTag) entry.fallbackTag = ''
    }
    let added = 0
    for (const [domain, entry] of Object.entries(state.domains)) {
      if (!entry || !entry.scope?.outbound || entry.scopeInvalid) continue
      if (entry.chosen && (entry.status === 'active' || entry.status === 'provisional')) continue
      if (!['pending', 'stale', 'failed'].includes(entry.status)) continue
      if (fallbackScopePinned(entry, proxyMap)) continue
      const tag = resolveFallbackUrltest(entry.scope, groupMap)
      if (!tag) continue
      const slot = runtime.fallbackSlots[tag]
      if (slot === undefined) continue
      runtime.fallbackDomains[slot].push(domain)
      entry.fallbackTag = tag
      added++
    }
    for (const item of preserved) {
      const list = runtime.fallbackDomains[item.slot]
      if (!Array.isArray(list) || list.includes(item.domain)) continue
      list.push(item.domain)
      added++
    }
    return added
  }

  const applyMapping = (domain, node) => {
    if (node === DAO_DIRECT_OUTBOUND) return applyDirectMapping(domain)
    const slot = runtime.slots[node]
    if (slot === undefined) return false
    clearFallbackFor(domain)
    const touched = new Set()
    let already = false
    for (const key of Object.keys(runtime.slotDomains)) {
      const list = runtime.slotDomains[key]
      const index = list.indexOf(domain)
      if (index !== -1) {
        if (Number(key) === slot) already = true
        list.splice(index, 1)
        touched.add(Number(key))
      }
    }
    if (!Array.isArray(runtime.slotDomains[slot])) runtime.slotDomains[slot] = []
    runtime.slotDomains[slot].push(domain)
    const entry = state.domains[domain]
    if (entry && !already) entry.appliedAt = Date.now()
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
    const directIndex = runtime.directDomains.indexOf(domain)
    if (directIndex !== -1) {
      runtime.directDomains.splice(directIndex, 1)
      scheduleDirectWrite()
    }
  }

  const rebuildMappings = () => {
    const slots = Object.keys(runtime.slotNodes).map(Number)
    for (const slot of slots) runtime.slotDomains[slot] = []
    runtime.directDomains = []
    if (!state.paused) {
      const now = Date.now()
      const provisionalTtl = readConfig().provisionalTtlMs
      for (const [domain, entry] of Object.entries(state.domains)) {
        if (!entry || !entry.chosen) continue
        if (entry.scopeInvalid) continue
        if (entry.status !== 'active' && entry.status !== 'provisional' && entry.status !== 'pending') continue
        // 直连条目只需要直连规则集；运行内核没有直连规则时先不写，等下次注入恢复
        if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) {
          if (runtime.directInjected) runtime.directDomains.push(domain)
          continue
        }
        // 停止后重新启动时，宽限已过的临时映射不再写回，等首次连接触发重算/先行
        if (
          entry.status === 'provisional' &&
          (!(provisionalTtl > 0) || now > (Number(entry.provisionalUntil) || 0))
        ) {
          continue
        }
        const slot = runtime.slots[entry.chosen]
        if (slot === undefined) continue
        runtime.slotDomains[slot].push(domain)
      }
    }
    if (slots.length) scheduleRuleSetWrite(slots)
    if (runtime.directInjected) scheduleDirectWrite()
    rebuildFallbackMappings({})
    const fbSlots = Object.keys(runtime.fallbackDomains).map(Number)
    if (fbSlots.length && !state.paused && runtime.fallbackInjected) scheduleFallbackWrite(fbSlots)
  }

  const clearMappings = async (reason) => {
    const slots = Object.keys(runtime.slotNodes).map(Number)
    for (const slot of slots) runtime.slotDomains[slot] = []
    runtime.directDomains = []
    for (const entry of Object.values(state.domains)) {
      if (entry && entry.chosen) {
        entry.appliedAt = null
        entry.observedNode = null
      }
    }
    if (slots.length) {
      await writeRuleSetFiles(slots, true)
    }
    if (runtime.directInjected) await writeDirectFile(true)
    await clearFallbackAll()
    if (reason) log('info', `已清空域名映射：${reason}`)
  }

  // ---------------------------------------------------------------------------
  // 测速
  // ---------------------------------------------------------------------------

  const isNodeOpen = (node) => {
    const stats = state.nodeStats[node]
    return !!stats && Number(stats.openUntil) > Date.now()
  }

  const recordTransportResult = (node, ok, failureClass = '') => {
    const now = Date.now()
    let stats = state.nodeStats[node]
    if (!stats) {
      stats = { fails: 0, lastFailAt: 0, okAt: 0, openUntil: 0, v: DAO_STATS_VERSION }
      state.nodeStats[node] = stats
    }
    stats.v = DAO_STATS_VERSION
    stats.updatedAt = now
    if (ok) {
      stats.fails = 0
      stats.okAt = now
      stats.openUntil = 0
      stats.lastClass = 'transport_ok'
      stats.lastSource = 'health_probe'
      return
    }
    stats.lastClass = failureClass || 'unknown'
    stats.lastSource = 'health_probe'
    // 只有中性健康探测的传输失败才允许升级为全局熔断；非 204 只是状态不匹配
    if (failureClass !== 'network_error') return
    stats.fails = (stats.fails || 0) + 1
    stats.lastFailAt = now
    if (stats.fails >= 3) stats.openUntil = now + DAO_GLOBAL_OPEN_MS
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
          failureClass: result.ok ? 'reachable' : 'unknown',
          confidence: 'low',
          source: 'delay_probe',
          at: Date.now(),
        }
        if (!result.ok) {
          const classified = classifyDelayError(result.error)
          rows[index].failureClass = classified.failureClass
          rows[index].reason = classified.reason
        }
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

  /** 直连探测专用用户名：<prefix>ud，测试路由把它固定到内置 direct 出站 */
  const directTestUser = () => `${runtime.prefix}${DAO_DIRECT_USER_SUFFIX}`

  const proxyUrlForDirect = () => {
    const username = directTestUser()
    if (!runtime.requireAuth) return `http://127.0.0.1:${runtime.testPort}`
    return `http://${encodeURIComponent(username)}:${encodeURIComponent(runtime.authPass)}@127.0.0.1:${runtime.testPort}`
  }

  /**
   * Range 请求被主动取消时状态码会丢失。若已收到部分响应体，补一次无 body 的 HEAD
   * 取状态码（HEAD 不下载正文，通常很快），避免忽略 Range 的站点全部被判 ambiguous。
   */
  const headStatusOnce = async (node, testUrl, direct = false) => {
    if (typeof Plugins.HttpHead !== 'function') return null
    const slot = runtime.slots[node]
    if (direct) {
      if (!runtime.testPort || !runtime.directUserAvailable) return null
    } else if (slot === undefined || !runtime.testPort) {
      return null
    }
    const cancelId = `dao-head-${Plugins.sampleID()}`
    runtime.cancelIds.add(cancelId)
    try {
      const res = await Plugins.HttpHead(
        testUrl,
        {
          'User-Agent': DAO_BROWSER_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'Cache-Control': 'no-cache',
        },
        { Proxy: direct ? proxyUrlForDirect() : proxyUrlForSlot(slot), Redirect: true, Timeout: 5, CancelId: cancelId },
      )
      const status = Number(res?.status) || 0
      return status > 0 ? { status } : null
    } catch {
      return null
    } finally {
      runtime.cancelIds.delete(cancelId)
    }
  }

  /**
   * 通过测速入口下载一次。返回 status / 字节数 / TTFB / 吞吐。
   * 只有 200/206 且数据量足够才算成功；204 用于健康探测。
   */
  const downloadOnce = async ({ node, direct = false, testUrl, settings, sampleMs, maxKB, rangeKB, expect204 }) => {
    const slot = runtime.slots[node]
    if (direct) {
      if (!runtime.testPort || !runtime.directUserAvailable) {
        return { ok: false, error: '直连测速入口未就绪', status: 0, bytes: 0 }
      }
    } else if (slot === undefined || !runtime.testPort) {
      return { ok: false, error: '测速入口未就绪', status: 0, bytes: 0 }
    }
    const cancelId = `dao-${Plugins.sampleID()}`
    runtime.cancelIds.add(cancelId)
    const path = `${CACHE_DIR}/q-${direct ? 'direct' : slot}-${cancelId}.bin`
    const capBytes = Math.max(16, maxKB) * 1024
    const rangeBytes = Math.max(1, Number(rangeKB) || maxKB) * 1024
    const started = Date.now()
    let progressBytes = 0
    let firstByteAt = 0
    let cancelled = ''
    let hardTimedOut = false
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
        // 硬超时是终态：必须覆盖 sampleMs 定时器先写入的 'time'/'cap'，
        // 否则 classifyResult 的 hard-timeout 分支永远不可达。
        cancelled = 'hard-timeout'
        hardTimedOut = true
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
            Range: `bytes=0-${rangeBytes - 1}`,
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
            Proxy: direct ? proxyUrlForDirect() : proxyUrlForSlot(slot),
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
    // availabilityOk 只认明确的 2xx；status=0 即使收到部分数据也不等于可用
    const availabilityOk = statusOk
    const sampleOk = statusOk && bytes >= DAO_MIN_BYTES && !hardTimedOut
    return {
      ok: sampleOk,
      availabilityOk,
      sampleOk,
      status,
      bytes,
      elapsedMs,
      ttfbMs: firstByteAt ? firstByteAt - started : null,
      speedKbps: bytes / 1024 / (elapsedMs / 1000),
      truncated: cancelled === 'cap' || cancelled === 'time',
      cancelled,
      hardTimeout: hardTimedOut,
      error: availabilityOk && !sampleOk ? '数据量不足' : errorText || (status ? `HTTP ${status}` : ''),
    }
  }

  /**
   * 直连探测：通过测速入口的直连用户名访问 https://<域名>/。
   * 判定口径（v2.3.0）：收到任意 HTTP 状态码即视为可直连（含 401/403/5xx），
   * 只有 407（代理认证失败）和没有状态码的网络错误/超时才算失败。
   * GFW 拦截通常表现为连接重置/超时，而不是 4xx。
   */
  const probeDirect = async (testUrl, settings) => {
    let result
    try {
      result = await downloadOnce({
        direct: true,
        testUrl,
        settings,
        sampleMs: DAO_PROBE_SAMPLE_MS,
        maxKB: DAO_PROBE_MAX_KB,
        rangeKB: DAO_PROBE_RANGE_KB,
      })
    } catch (error) {
      return {
        ok: false,
        status: 0,
        bytes: 0,
        ttfbMs: null,
        cancelled: '',
        hardTimeout: false,
        error: String(error?.message || error),
        reason: 'direct_probe_failed',
        at: Date.now(),
      }
    }
    if (
      result.status === 0 &&
      result.cancelled &&
      result.cancelled !== 'hard-timeout' &&
      Number(result.bytes) > 0
    ) {
      const head = await headStatusOnce('direct', testUrl, true)
      if (head) {
        result.status = head.status
        result.headFallback = true
        result.error = ''
      }
    }
    const status = Number(result.status) || 0
    const ok = status > 0 && status !== 407
    return {
      ...result,
      ok,
      at: Date.now(),
      reason: ok
        ? `direct_http_${status}`
        : status === 407
          ? 'direct_auth_missing'
          : 'direct_probe_failed',
    }
  }

  const isNetworkErrorText = (text) =>
    /timeout|timed out|tls|x509|dial|connect|reset|eof|refused|unreachable|network|socket/i.test(
      String(text || ''),
    )

  /**
   * 统一分类器：HTTP 状态优先，错误文本只用于无状态码的传输失败。
   * 根路径 403 默认 ambiguous；只有真实资源 403 或受控对照才升级 blocked。
   */
  const classifyResult = ({
    source = 'root_probe',
    status = 0,
    error = '',
    cancelled = '',
    bytes = 0,
    sampleOk = false,
    expect204 = false,
  } = {}) => {
    const st = Number(status) || 0
    const text = String(error || '')
    if (expect204) {
      if (st === 204) {
        return { failureClass: 'transport_ok', confidence: 'high', source: 'health_probe', status: st, reason: 'health_204' }
      }
      if (st === 0) {
        return {
          failureClass: 'network_error',
          confidence: 'high',
          source: 'health_probe',
          status: 0,
          reason: isNetworkErrorText(text) ? 'health_network_error' : 'health_empty',
        }
      }
      return { failureClass: 'status_mismatch', confidence: 'medium', source: 'health_probe', status: st, reason: 'health_status_mismatch' }
    }
    if (source === 'real_path_probe') {
      if (st === 200 || st === 206) {
        return { failureClass: 'ok', confidence: 'high', source, status: st, reason: sampleOk ? 'real_path_ok_sample' : 'real_path_ok' }
      }
      // 真实资源可能返回 204（如连通性端点）；204 已证明节点能访问该 host
      if (st === 204) {
        return { failureClass: 'ok', confidence: 'medium', source, status: st, reason: 'real_path_http_204' }
      }
      if (st === 400 || st === 404 || st === 405 || st === 410 || st === 501) {
        return { failureClass: 'probe_path_invalid', confidence: 'low', source, status: st, reason: 'real_path_invalid' }
      }
      if (st === 403 || st === 451 || st === 401) {
        return { failureClass: 'ambiguous', confidence: 'low', source, status: st, reason: 'real_path_auth_or_block' }
      }
      if (st === 407) {
        return { failureClass: 'local_error', confidence: 'high', source, status: st, reason: 'local_error' }
      }
      if (st === 429 || st >= 500) {
        return { failureClass: 'ambiguous', confidence: 'low', source, status: st, reason: 'real_path_server_issue' }
      }
      if (st >= 300 && st < 400) {
        return { failureClass: 'ambiguous', confidence: 'low', source, status: st, reason: 'real_path_redirect' }
      }
      // 其余 4xx（如 Pornhub CDN 的 470、反爬常见的 412/418）：
      // 既不能证明节点可用，也不能证明节点不可用，按 ambiguous 处理，避免落成 unknown 后被当成「证据不足」。
      if (st >= 400 && st < 500) {
        return { failureClass: 'ambiguous', confidence: 'low', source, status: st, reason: 'real_path_rejected' }
      }
    }
    if (st === 400) {
      return { failureClass: 'probe_path_invalid', confidence: 'low', source, status: st, reason: 'probe_path_invalid' }
    }
    if (st === 200 || st === 206) {
      return {
        failureClass: 'ok',
        confidence: source === 'extension_real' ? 'high' : 'medium',
        source,
        status: st,
        reason: sampleOk ? 'http_ok_sample' : 'http_ok',
      }
    }
    if (st === 403 || st === 451) {
      if (source === 'extension_real') {
        return { failureClass: 'blocked', confidence: 'high', source, status: st, reason: 'real_resource_blocked' }
      }
      return { failureClass: 'ambiguous', confidence: 'low', source, status: st, reason: 'root_probe_blocked' }
    }
    if (st === 401) {
      return { failureClass: 'auth_required', confidence: 'medium', source, status: st, reason: 'auth_required' }
    }
    if (st === 404 || st === 410) {
      return { failureClass: 'not_found', confidence: 'medium', source, status: st, reason: 'not_found' }
    }
    if (st === 429) {
      return { failureClass: 'server_error', confidence: 'medium', source, status: st, reason: 'rate_limited' }
    }
    if (st >= 500) {
      return { failureClass: 'server_error', confidence: 'medium', source, status: st, reason: 'server_error' }
    }
    if (st === 407) {
      return { failureClass: 'local_error', confidence: 'high', source, status: st, reason: 'local_error' }
    }
    if (st === 405 || st === 501) {
      // HEAD 回退时服务器不支持该方法：状态未知，不能据此判断可用性。
      return { failureClass: 'ambiguous', confidence: 'low', source, status: st, reason: 'method_not_allowed' }
    }
    if (st === 204) {
      return { failureClass: 'unknown', confidence: 'low', source, status: st, reason: 'http_204' }
    }
    if (st >= 300 && st < 400) {
      return { failureClass: 'unknown', confidence: 'low', source, status: st, reason: 'redirect_not_followed' }
    }
    if (st === 0) {
      // 主动取消时 Plugins.Download 不返回状态码：可用性探测拿不到 2xx 证据，只能判 ambiguous；
      // 质量测速本来就靠「采样窗口内已下载字节」计速，且只在已 ok 的节点上执行，可接受部分样本。
      if (cancelled === 'hard-timeout') {
        return {
          failureClass: 'network_error',
          confidence: source === 'health_probe' ? 'high' : 'medium',
          source,
          status: 0,
          reason: 'hard_timeout',
        }
      }
      if (cancelled) {
        if (source === 'quality_probe' && Number(bytes) >= DAO_MIN_BYTES) {
          return { failureClass: 'ok', confidence: 'medium', source, status: 0, reason: 'partial_sample' }
        }
        return { failureClass: 'ambiguous', confidence: 'low', source, status: 0, reason: `cancelled_${cancelled}` }
      }
      if (isNetworkErrorText(text)) {
        return {
          failureClass: 'network_error',
          confidence: source === 'health_probe' ? 'high' : 'medium',
          source,
          status: 0,
          reason: 'network_error',
        }
      }
      return { failureClass: 'unknown', confidence: 'low', source, status: 0, reason: 'empty_response' }
    }
    return { failureClass: 'unknown', confidence: 'low', source, status: st, reason: 'unclassified' }
  }

  const classifyDelayError = (error) => {
    const text = String(error || '')
    if (/403|401|407|451/.test(text)) {
      return { failureClass: 'ambiguous', confidence: 'low', reason: 'delay_auth_or_block' }
    }
    if (isNetworkErrorText(text)) {
      return { failureClass: 'network_error', confidence: 'low', reason: 'delay_network_error' }
    }
    return { failureClass: 'unknown', confidence: 'low', reason: 'delay_unknown' }
  }

  const evidenceFresh = (ev, now = Date.now()) =>
    !!ev && Number(ev.expiresAt) > now && String(ev.class || '') !== ''

  /** 同节点证据合并：新鲜负面证据优先；置信度高者优先；同置信度取最新 */
  const mergeEvidence = (oldEv, newEv) => {
    if (!oldEv) return newEv
    if (!newEv) return oldEv
    if (!evidenceFresh(oldEv)) return newEv
    if (String(newEv.class) === 'local_error') return oldEv
    // 更晚的真实 2xx 可以救回旧的高置信度 blocked：否则节点恢复后会被 30 分钟 TTL 压住
    if (
      newEv.class === 'ok' &&
      oldEv.class === 'blocked' &&
      Number(newEv.at) > Number(oldEv.at) &&
      evidenceFresh(newEv)
    ) {
      return newEv
    }
    if (newEv.class === 'blocked' && newEv.confidence !== 'low' && Number(newEv.at) >= Number(oldEv.at)) {
      return newEv
    }
    if (oldEv.class === 'blocked' && oldEv.confidence !== 'low' && Number(oldEv.at) > Number(newEv.at)) {
      return oldEv
    }
    const nr = DAO_CONFIDENCE_RANK[newEv.confidence] || 0
    const or = DAO_CONFIDENCE_RANK[oldEv.confidence] || 0
    if (nr !== or) return nr > or ? newEv : oldEv
    const ns = DAO_SOURCE_RANK[newEv.source] || 0
    const os = DAO_SOURCE_RANK[oldEv.source] || 0
    if (ns !== os) return ns > os ? newEv : oldEv
    return Number(newEv.at) >= Number(oldEv.at) ? newEv : oldEv
  }

  const recordHostEvidence = (map, node, ev) => {
    if (!node || !ev) return
    if (ev.class === 'local_error' || ev.class === 'transport_ok' || ev.class === 'status_mismatch') return
    map[node] = mergeEvidence(map[node], ev)
  }

  /** 受控对照：同轮同 host 有节点 2xx 时，其他节点的根路径 403 才升级为 blocked/中 */
  const upgradeControlledBlock = (ev, hasOkNode) => {
    if (!hasOkNode || !ev) return ev
    if (ev.source !== 'root_probe') return ev
    if (ev.class !== 'ambiguous') return ev
    if (ev.status !== 403 && ev.status !== 451) return ev
    return makeEvidence('blocked', 'medium', ev.source, ev.status, 'controlled_block', ev.at)
  }

  /**
   * 资源域真实状态共识：只接受域名级结论，单条 4xx/5xx 永不写证据。
   * quality:
   *   pinned - 该 host 已映射到 route.chain，且请求发生在 mapping 生效之后
   *   single - 未钉住、只有 1 条请求；只允许 2xx 形成弱证据
   */
  const deriveResourceConsensus = (http, quality, now = Date.now()) => {
    const statuses = http?.statuses && typeof http.statuses === 'object' ? http.statuses : {}
    const count = (predicate) => {
      let total = 0
      for (const [rawStatus, rawCount] of Object.entries(statuses)) {
        const status = Number(rawStatus) || 0
        const value = Number(rawCount) || 0
        if (status && value > 0 && predicate(status)) total += value
      }
      return total
    }
    const ok = count((status) => (status >= 200 && status < 300) || status === 304)
    const blocked = count((status) => status === 403 || status === 451)
    const pathInvalid = count(
      (status) => status === 400 || status === 404 || status === 405 || status === 410 || status === 501,
    )
    const server = count((status) => status === 429 || status >= 500)
    const network = Number(http?.failedNetwork) || 0
    const known = ok + blocked + pathInvalid + server
    const requests = Number(http?.requests) || 0
    const cached = Number(http?.cached) || 0
    const uncached = Math.max(0, requests - cached)
    if (!known && !network) return null

    if (quality === 'pinned') {
      // 浏览器经已固定的链路真实加载成功：多数 2xx 即为高置信度证据。
      // 路径无效（400/404）和服务端错误（429/5xx）是资源/站点问题，不归因节点；
      // 只有 blocked/network 才算节点的硬失败，且必须少于成功数。
      const hard = blocked + network
      if (ok >= 2 && ok > hard) {
        return makeEvidence('ok', 'high', 'extension_real', 200, 'real_resource_ok', now)
      }
      if (ok === 1 && known === 1 && network === 0) {
        return makeEvidence('ok', 'medium', 'extension_real', 200, 'real_resource_ok_single', now)
      }
      if (blocked >= 2 && blocked === known && ok === 0) {
        return makeEvidence('blocked', 'high', 'extension_real', 403, 'real_resource_blocked', now)
      }
      if (blocked > 0 && ok > 0) return null
      if (pathInvalid >= 2 && ok === 0) return null
      if (network >= 2 && known === 0 && uncached >= network) {
        return makeEvidence('network_error', 'medium', 'extension_real', 0, 'real_resource_network', now)
      }
      return null
    }

    if (quality === 'single') {
      if (requests === 1 && ok === 1 && known === 1 && network === 0) {
        return makeEvidence('ok', 'medium', 'extension_real', 200, 'real_resource_ok_single', now)
      }
      return null
    }

    // 多请求且尚未固定映射：只用同一实际链路上的域名级共识，证据记为 medium。
    // CDN 反爬会让 real_path_probe 返回 410/412/470，此时浏览器真实 2xx 是唯一可靠证据。
    // 视频分片请求常混有 404/416 或个别网络失败，用「2xx 占多数且多于硬失败」判定，
    // 单条 4xx/5xx 永远不会单独形成证据。
    if (quality === 'consensus') {
      const hard = blocked + network
      if (requests >= 2 && ok >= 2 && ok > hard) {
        return makeEvidence('ok', 'medium', 'extension_real', 200, 'real_resource_ok_consensus', now)
      }
      if (requests >= 2 && blocked >= 2 && blocked === known && ok === 0) {
        return makeEvidence('blocked', 'medium', 'extension_real', 403, 'real_resource_blocked_consensus', now)
      }
      if (requests >= 2 && network >= 2 && known === 0 && uncached >= network) {
        return makeEvidence('network_error', 'medium', 'extension_real', 0, 'real_resource_network_consensus', now)
      }
      return null
    }
    return null
  }

  const mergeEvidenceMaps = (a, b) => {
    const out = {}
    for (const node of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
      out[node] = mergeEvidence(a?.[node], b?.[node])
    }
    return out
  }

  const pruneEvidence = (map, candidates, now = Date.now()) => {
    const out = {}
    const tags = new Set(candidates || [])
    for (const [node, ev] of Object.entries(map || {})) {
      if (!tags.has(node)) continue
      if (!evidenceFresh(ev, now)) continue
      out[node] = ev
    }
    return out
  }

  const countEvidence = (map, candidates, now = Date.now()) => {
    const counts = {
      ok: 0,
      blocked: 0,
      ambiguous: 0,
      auth_required: 0,
      not_found: 0,
      server_error: 0,
      network_error: 0,
      unknown: 0,
      local_error: 0,
      rate_limited: 0,
    }
    for (const node of candidates || []) {
      const ev = map?.[node]
      if (!evidenceFresh(ev, now)) {
        counts.unknown++
        continue
      }
      counts[ev.class] = (counts[ev.class] || 0) + 1
      if (ev.reason === 'rate_limited') counts.rate_limited++
    }
    return counts
  }


  const healthFresh = (node, now) => {
    const item = state.nodeHealth[node]
    if (!item) return false
    const age = now - Number(item.at || 0)
    if (item.ok) return age < DAO_HEALTH_TTL_MS
    return age < DAO_HEALTH_RETRY_MS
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
            const classified = classifyResult({
              source: 'health_probe',
              status: result.status,
              error: result.error,
              expect204: true,
            })
            state.nodeHealth[node] = {
              ok: !!result.ok,
              status: result.status || 0,
              at: Date.now(),
              class: classified.failureClass,
              reason: classified.reason,
            }
            recordTransportResult(node, !!result.ok, classified.failureClass)
          } catch (error) {
            state.nodeHealth[node] = {
              ok: false,
              status: 0,
              at: Date.now(),
              class: 'network_error',
              reason: String(error?.message || error),
            }
            recordTransportResult(node, false, 'network_error')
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

  /** 全候选廉价状态探测：任何指标都先执行，避免只测延迟前 N 导致后面的 200 永远进不了可行集 */
  const runAvailabilityProbe = async (
    candidates,
    testUrl,
    settings,
    evidence,
    source = 'root_probe',
  ) => {
    const rows = new Array(candidates.length)
    await Plugins.asyncPool(
      Math.min(8, Math.max(1, settings.latencyConcurrency)),
      candidates.map((node, index) => ({ node, index })),
      async ({ node, index }) => {
        let result
        try {
          result = await downloadOnce({
            node,
            testUrl,
            settings,
            sampleMs: DAO_PROBE_SAMPLE_MS,
            maxKB: DAO_PROBE_MAX_KB,
            rangeKB: DAO_PROBE_RANGE_KB,
          })
        } catch (error) {
          result = {
            status: 0,
            bytes: 0,
            elapsedMs: 0,
            ttfbMs: null,
            speedKbps: 0,
            cancelled: '',
            hardTimeout: false,
            availabilityOk: false,
            sampleOk: false,
            error: String(error?.message || error),
          }
        }
        // 主动取消但已经收到响应体：补 HEAD 取状态码，避免忽略 Range 的站点全部 ambiguous。
        if (
          result.status === 0 &&
          result.cancelled &&
          result.cancelled !== 'hard-timeout' &&
          Number(result.bytes) > 0
        ) {
          const head = await headStatusOnce(node, testUrl)
          if (head) {
            result.status = head.status
            result.headFallback = true
            result.error = ''
            if (head.status === 200 || head.status === 206) result.availabilityOk = true
          }
        }
        const classified = classifyResult({
          source,
          status: result.status,
          error: result.error,
          cancelled: result.cancelled,
          bytes: result.bytes,
          sampleOk: result.sampleOk,
        })
        rows[index] = {
          node,
          ...result,
          ...classified,
          at: Date.now(),
        }
      },
    )
    const valid = rows.filter(Boolean)
    const hasOkNode = valid.some((row) => row.failureClass === 'ok')
    for (const row of valid) {
      let ev = makeEvidence(
        row.failureClass,
        row.confidence,
        source,
        row.status,
        row.reason,
        row.at,
      )
      ev = upgradeControlledBlock(ev, hasOkNode)
      recordHostEvidence(evidence, row.node, ev)
      row.failureClass = ev.class
      row.confidence = ev.confidence
      row.reason = ev.reason
    }
    return valid
  }

  /**
   * 可用性探测本身已经测到首字节时间，直接作为延迟排序依据，省掉第二轮全候选延迟测试。
   * 只有极少数 2xx 但没拿到 TTFB 的节点才需要补测。
   */
  const latencyRowsFromProbe = (probeRows) => {
    const rows = []
    const missing = []
    for (const row of probeRows || []) {
      if (!row) continue
      const ttfb = Number(row.ttfbMs)
      if (Number.isFinite(ttfb) && ttfb > 0) {
        // TTFB 是计时测量，不是可用性证据；即使本轮探测被取消，只要收到首字节就可用于延迟排序。
        rows.push({
          node: row.node,
          latencyOk: true,
          delay: Math.max(1, Math.round(ttfb)),
          error: '',
          failureClass: 'reachable',
          confidence: 'low',
          source: 'probe_ttfb',
          at: row.at,
        })
      } else if (row.failureClass === 'ok') {
        missing.push(row.node)
      }
    }
    return { rows, missing }
  }

  const scoreOf = (metric, row) => {
    const available = row.availabilityOk === true || row.failureClass === 'ok'
    if (!available) return -Infinity
    if (metric === 'Latency') {
      return row.latencyOk && Number(row.delay) > 0 ? 1e6 - Number(row.delay) : -Infinity
    }
    if (!row.sampleOk || !(Number(row.speedKbps) > 0)) return -Infinity
    const rawDelay = Number(row.delay)
    // 缺少延迟时用探测采样时长作为保守惩罚，避免把「延迟未知」当成 0 毫秒而误选。
    const delay = Number.isFinite(rawDelay) && rawDelay > 0 ? rawDelay : DAO_PROBE_SAMPLE_MS
    if (metric === 'Quality') return Number(row.speedKbps)
    return Number(row.speedKbps) / (1 + delay / 200)
  }

  /** 带滞回的选优：挑战者必须有明显优势才替换当前节点 */
  const chooseBest = (metric, rows, incumbent) => {
    const scored = rows
      .map((row) => ({
        row,
        score: Number.isFinite(row.rankScore) ? row.rankScore : scoreOf(metric, row),
      }))
      .filter((item) => Number.isFinite(item.score))
      .sort((a, b) => b.score - a.score)
    if (!scored.length) return { best: null, kept: false }
    const top = scored[0]
    if (!incumbent) return { best: top.row, kept: false }
    const current = scored.find((item) => item.row.node === incumbent)
    if (!current) return { best: top.row, kept: false }
    if (current === top) return { best: top.row, kept: false }

    if (metric === 'Latency') {
      const currentDelay = Number(current.row.effectiveDelay ?? current.row.delay)
      const topDelay = Number(top.row.effectiveDelay ?? top.row.delay)
      const gain = currentDelay - topDelay
      const ratio = gain / Math.max(1, currentDelay)
      if (gain >= 10 && ratio >= 0.15) return { best: top.row, kept: false }
      return { best: current.row, kept: true }
    }
    if (top.score >= current.score * 1.2) return { best: top.row, kept: false }
    if (Number.isFinite(top.row.rankScore) && top.score - current.score >= 8) {
      return { best: top.row, kept: false }
    }
    return { best: current.row, kept: true }
  }

  const runQualityTests = async (
    domain,
    candidates,
    latencyRows,
    testUrl,
    settings,
    incumbent,
    evidence,
    previousFeasible,
  ) => {
    const delayMap = new Map(latencyRows.map((row) => [row.node, row.delay]))
    const okNodes = candidates.filter((node) => evidenceFresh(evidence?.[node]) && evidence[node].class === 'ok')
    if (!okNodes.length) return new Map()
    okNodes.sort((a, b) => (delayMap.get(a) || 1e9) - (delayMap.get(b) || 1e9))

    let pool = settings.qualityPreFilterMax > 0 ? okNodes.slice(0, settings.qualityPreFilterMax) : okNodes.slice()
    const extras = []
    const previousTags = (previousFeasible || [])
      .map((item) => (typeof item === 'string' ? item : item?.node))
      .filter(Boolean)
    let previousAdded = 0
    for (const node of [incumbent, ...previousTags]) {
      if (node && okNodes.includes(node) && !pool.includes(node) && !extras.includes(node)) {
        extras.push(node)
        if (node !== incumbent) previousAdded++
        if (previousAdded >= DAO_QUALITY_EXTRA_MAX) break
      }
    }
    const hasHistory = !!incumbent || previousTags.length > 0
    const remaining = okNodes.filter((node) => !pool.includes(node) && !extras.includes(node))
    // 首次计算只测预筛集合；轮转补测留给后续刷新，避免首载串行 12 个下载。
    if (settings.qualityPreFilterMax > 0 && remaining.length && hasHistory) {
      const take = Math.min(DAO_QUALITY_ROTATE_MAX, remaining.length)
      const start = runtime.qualityCursor++ % remaining.length
      for (let i = 0; i < take; i++) {
        const node = remaining[(start + i) % remaining.length]
        if (!extras.includes(node)) extras.push(node)
      }
    }
    pool = [...new Set([...pool, ...extras])]
    if (!pool.length) return new Map()

    const hasOkNode = okNodes.length > 0
    const results = new Map()
    for (const node of pool) {
      if (runtime.stopRequested) break
      let result
      try {
        result = await downloadOnce({
          node,
          testUrl,
          settings,
          sampleMs: settings.qualitySampleMs,
          maxKB: settings.qualityMaxKB,
        })
      } catch (error) {
        result = {
          status: 0,
          bytes: 0,
          elapsedMs: 0,
          ttfbMs: null,
          speedKbps: 0,
          cancelled: '',
          hardTimeout: false,
          availabilityOk: false,
          sampleOk: false,
          truncated: false,
          error: String(error?.message || error),
        }
      }
      const classified = classifyResult({
        source: 'quality_probe',
        status: result.status,
        error: result.error,
        cancelled: result.cancelled,
        bytes: result.bytes,
        sampleOk: result.sampleOk,
      })
      // 达到采样窗口/上限被主动取消时，状态码会丢失；只要已下载到足够样本，仍按部分样本计速。
      // 硬超时（网络栈卡死 15 秒以上）或耗时明显超出采样窗口的样本不可信，不能计为有效样本。
      const partialUsable =
        classified.failureClass === 'ok' &&
        classified.reason === 'partial_sample' &&
        !result.hardTimeout &&
        Number(result.elapsedMs) <= settings.qualitySampleMs + 2000
      const effectiveSampleOk = !!result.sampleOk || partialUsable
      let ev = makeEvidence(
        classified.failureClass,
        classified.confidence,
        classified.source,
        result.status,
        classified.reason,
        Date.now(),
      )
      ev = upgradeControlledBlock(ev, hasOkNode)
      recordHostEvidence(evidence, node, ev)
      results.set(node, {
        node,
        availabilityOk: !!result.availabilityOk || effectiveSampleOk,
        sampleOk: effectiveSampleOk,
        downloadOk: effectiveSampleOk,
        bytes: result.bytes || 0,
        elapsedMs: result.elapsedMs || 0,
        ttfbMs: result.ttfbMs ?? null,
        speedKbps: result.speedKbps || 0,
        status: result.status || 0,
        truncated: !!result.truncated,
        failureClass: ev.class,
        confidence: ev.confidence,
        source: ev.source,
        reason: ev.reason,
        error: result.error || '',
        at: ev.at,
        samples: 1,
      })
    }
    if (runtime.verbose) log('debug', `质量测速 ${domain}：${pool.length} 个样本`)
    return results
  }

  const realTtfbFor = (ctx, node) => {
    const item = ctx?.realTtfb?.[node]
    if (!item || typeof item !== 'object') return null
    const ms = Number(item.p50Ms)
    if (!Number.isFinite(ms) || ms <= 0) return null
    if (Date.now() - (Number(item.lastAt) || 0) > DAO_REAL_TTFB_FRESH_MS) return null
    return { ms: Math.max(1, ms), n: Math.max(1, Number(item.n) || 1) }
  }

  /**
   * 在可行集内计算综合分：
   * - baseScore 是原有指标分（延迟/下载质量/综合评分）
   * - 真实 TTFB 作为独立评分项，按 experienceWeight 混入
   * - 未观测节点用探测 TTFB 作为估计，不会因为“没被观测”被系统性扣分
   */
  const rankRows = (metric, rows, ctx = {}) => {
    const experienceWeight = Math.max(0, Math.min(1, Number(ctx.experienceWeight) || 0))
    const prepared = (rows || []).map((row) => {
      const probe = Number(row.delay) > 0 ? Number(row.delay) : null
      const realInfo = realTtfbFor(ctx, row.node)
      let real = realInfo ? realInfo.ms : null
      if (real !== null && probe !== null) {
        real = Math.min(Math.max(real, probe * 0.5), probe * 2)
      } else if (real !== null) {
        // 只有真实样本、没有可比探测值时轻微惩罚，避免“被观测”本身成为优势
        real = real * 1.1
      }
      const ttfb = real ?? probe ?? 2000
      let base
      if (metric === 'Latency') {
        base = probe !== null ? probe : real !== null ? real : -Infinity
      } else {
        const speedKbps = Number(row.speedKbps) || 0
        if (speedKbps <= 0) {
          base = -Infinity
        } else if (metric === 'Quality') {
          base = speedKbps
        } else {
          base = speedKbps / (1 + (probe ?? real ?? 2000) / 200)
        }
      }
      const sampleWeight = real !== null ? (realInfo.n >= 2 ? 1 : 0.5) : 0
      return {
        ...row,
        realTtfbMs: real,
        effectiveDelay: ttfb,
        baseScore: base,
        sampleWeight,
      }
    })
    const baseValues = prepared.map((row) => row.baseScore).filter((value) => Number.isFinite(value))
    const baseMax = baseValues.length ? Math.max(...baseValues) : 0
    const delays = prepared.map((row) => row.effectiveDelay)
    const delayMin = delays.length ? Math.min(...delays) : 0
    const delayMax = delays.length ? Math.max(...delays) : 0
    return prepared
      .map((row) => {
        if (!Number.isFinite(row.baseScore)) return { ...row, rankScore: -Infinity }
        // 用相对最大值的比例而不是 min-max，避免 10% 的速度差被放大成 0/1 的绝对优势
        const baseNorm =
          metric === 'Latency'
            ? delayMax > 0
              ? Math.max(0, 1 - row.baseScore / delayMax)
              : 0.5
            : baseMax > 0
              ? Math.max(0, row.baseScore / baseMax)
              : 0.5
        const ttfbNorm =
          0.25 + 0.75 * (delayMax > delayMin ? (delayMax - row.effectiveDelay) / (delayMax - delayMin) : 0.5)
        const weight = experienceWeight * row.sampleWeight
        return {
          ...row,
          rankScore: 100 * ((1 - weight) * baseNorm + weight * ttfbNorm),
        }
      })
      .sort((a, b) => {
        const as = Number.isFinite(a.rankScore) ? a.rankScore : -Infinity
        const bs = Number.isFinite(b.rankScore) ? b.rankScore : -Infinity
        return bs - as
      })
  }

  const mergeRows = (probeRows, latencyRows, qualityMap, metric, ctx = {}) => {
    const probeMap = new Map((probeRows || []).map((row) => [row.node, row]))
    const latencyMap = new Map((latencyRows || []).map((row) => [row.node, row]))
    const nodes = new Set([
      ...probeMap.keys(),
      ...latencyMap.keys(),
      ...(qualityMap ? qualityMap.keys() : []),
    ])
    const evidence = ctx.evidence || {}
    const rows = [...nodes].map((node) => {
      const probe = probeMap.get(node)
      const latency = latencyMap.get(node)
      const quality = qualityMap?.get(node)
      const failureClass = quality?.failureClass || probe?.failureClass || 'unknown'
      const confidence = quality?.confidence || probe?.confidence || 'low'
      const source = quality?.source || probe?.source || 'root_probe'
      const status = quality ? Number(quality.status) || 0 : Number(probe?.status) || 0
      const merged = {
        node,
        latencyOk: !!latency?.latencyOk,
        delay: latency?.delay ?? null,
        availabilityOk: !!(quality?.availabilityOk || probe?.availabilityOk),
        sampleOk: !!quality?.sampleOk,
        downloadOk: !!quality?.sampleOk,
        bytes: quality?.bytes || probe?.bytes || 0,
        elapsedMs: quality?.elapsedMs || probe?.elapsedMs || 0,
        ttfbMs: quality?.ttfbMs ?? probe?.ttfbMs ?? null,
        speedKbps: quality?.speedKbps || 0,
        status,
        truncated: !!quality?.truncated,
        samples: quality ? 1 : 0,
        failureClass,
        confidence,
        source,
        reason: quality?.reason || probe?.reason || '',
        error: quality?.error || probe?.error || latency?.error || '',
        at: Math.max(Number(probe?.at) || 0, Number(quality?.at) || 0, Number(latency?.at) || 0),
      }
      // 新鲜 ok 证据优先于本轮探测失败：典型场景是根路径 404/400，但扩展真实资源成功
      const ev = evidence[node]
      if (evidenceFresh(ev) && ev.class === 'ok' && failureClass !== 'ok') {
        merged.availabilityOk = true
        merged.failureClass = 'ok'
        merged.confidence = ev.confidence
        merged.source = ev.source
        merged.reason = 'probe_failed_evidence_keep'
      }
      merged.score = scoreOf(metric, merged)
      return merged
    })
    return rows.sort((a, b) => {
      const as = Number.isFinite(a.score) ? a.score : -Infinity
      const bs = Number.isFinite(b.score) ? b.score : -Infinity
      return bs - as
    })
  }
  // ---------------------------------------------------------------------------
  // 计算队列
  // ---------------------------------------------------------------------------

  const evidenceRankOf = (ev) => {
    const source = Number(DAO_SOURCE_RANK[ev?.source]) || 0
    const confidence = Number(DAO_CONFIDENCE_RANK[ev?.confidence]) || 0
    return source * 10 + confidence
  }

  const computeFeasible = ({
    rows,
    evidence,
    candidates,
    probeCandidates,
    metric,
    incumbent,
    previous,
    realTtfb,
    experienceWeight,
    testUrlKind,
  }) => {
    const now = Date.now()
    const countedCandidates =
      Array.isArray(probeCandidates) && probeCandidates.length ? probeCandidates : candidates
    const counts = countEvidence(evidence, countedCandidates, now)
    const ctx = { evidence, realTtfb, experienceWeight }
    const feasibleTags = (candidates || []).filter(
      (node) => evidenceFresh(evidence?.[node], now) && evidence[node].class === 'ok',
    )
    const rowMap = new Map((rows || []).map((row) => [row.node, row]))
    const feasibleRows = feasibleTags.map((node) => {
      const row = rowMap.get(node)
      if (row) return { ...row }
      const ev = evidence[node]
      const real = Number(realTtfb?.[node]?.p50Ms) || 0
      return {
        node,
        latencyOk: real > 0,
        delay: real > 0 ? real : null,
        availabilityOk: true,
        sampleOk: false,
        downloadOk: false,
        bytes: 0,
        elapsedMs: 0,
        ttfbMs: real > 0 ? real : null,
        speedKbps: 0,
        status: ev.status || 0,
        truncated: false,
        samples: 0,
        failureClass: 'ok',
        confidence: ev.confidence,
        source: ev.source,
        reason: 'evidence_only',
        error: '',
        at: ev.at,
        score: -Infinity,
      }
    })
    // 证据明确的 ok 节点不应因为本轮探测失败而没有延迟/评分
    for (const row of feasibleRows) {
      const ev = evidence[row.node]
      if (!evidenceFresh(ev, now) || ev.class !== 'ok') continue
      row.availabilityOk = true
      row.failureClass = 'ok'
      if (!(Number(row.delay) > 0)) {
        const real = Number(realTtfb?.[row.node]?.p50Ms) || 0
        if (real > 0) {
          row.delay = real
          row.latencyOk = true
          row.ttfbMs = row.ttfbMs ?? real
        }
      }
    }

    let best = null
    let kept = false
    let latencyFallback = false
    const ranked = rankRows(metric, feasibleRows, ctx)
    const scored = ranked.filter((row) => Number.isFinite(row.rankScore))
    if (scored.length) {
      const result = chooseBest(metric, ranked, incumbent)
      best = result.best
      kept = result.kept
    } else if (metric !== 'Latency' && feasibleRows.length) {
      // 可行节点里没有有效吞吐样本（例如根路径小于 64KB、动态页面无法计速）：
      // 只在已确认 ok 的节点内按延迟回退，避免把 no-valid-sample 变成永久不固定。
      const latencyRanked = rankRows('Latency', feasibleRows, ctx)
      const fallback = chooseBest('Latency', latencyRanked, incumbent)
      if (fallback.best) {
        best = fallback.best
        kept = fallback.kept
        latencyFallback = true
      }
    } else if (feasibleRows.length) {
      // Latency 模式连 TTFB/真实 TTFB 都没有：按证据来源与新鲜度选一个，避免永久 unavailable
      best = [...feasibleRows].sort((a, b) => {
        const ea = evidence[a.node]
        const eb = evidence[b.node]
        return (
          evidenceRankOf(eb) - evidenceRankOf(ea) ||
          Number(eb?.expiresAt) - Number(ea?.expiresAt) ||
          Number(b.at) - Number(a.at)
        )
      })[0]
      latencyFallback = !!best
    } else if (
      incumbent &&
      feasibleTags.includes(incumbent) &&
      previous?.chosen === incumbent &&
      previous?.nodeAvailability?.[incumbent]?.class === 'ok' &&
      Number(previous.nodeAvailability[incumbent].expiresAt) > now
    ) {
      // 本轮没有有效样本，但 incumbent 仍有新鲜 ok 证据：保持
      const prevRow = (previous.results || []).find((row) => row.node === incumbent) || {}
      const prevEv = previous.nodeAvailability[incumbent]
      best = {
        node: incumbent,
        latencyOk: !!prevRow.latencyOk,
        delay: prevRow.delay ?? null,
        availabilityOk: true,
        sampleOk: !!prevRow.sampleOk,
        downloadOk: !!prevRow.sampleOk,
        bytes: prevRow.bytes || 0,
        elapsedMs: prevRow.elapsedMs || 0,
        ttfbMs: prevRow.ttfbMs ?? null,
        speedKbps: prevRow.speedKbps || 0,
        status: prevEv.status || 0,
        truncated: false,
        samples: prevRow.samples || 0,
        failureClass: 'ok',
        confidence: prevEv.confidence || 'medium',
        source: prevEv.source || 'root_probe',
        reason: 'keep_incumbent_no_sample',
        error: '',
        at: prevEv.at || now,
        score: previous.score ?? null,
        carried: true,
      }
      kept = true
    }

    if (!best && feasibleRows.length) {
      // 没有可评分的延迟/吞吐样本：按证据来源与新鲜度回退，避免永久 unavailable
      best = [...feasibleRows].sort((a, b) => {
        const ea = evidence[a.node]
        const eb = evidence[b.node]
        return (
          evidenceRankOf(eb) - evidenceRankOf(ea) ||
          Number(eb?.expiresAt) - Number(ea?.expiresAt) ||
          Number(b.at) - Number(a.at)
        )
      })[0]
      latencyFallback = !!best
    }

    if (best && !feasibleTags.includes(best.node)) best = null
    if (best && !best.carried) {
      best.score = Number.isFinite(best.rankScore) ? best.rankScore : best.score
      if (
        Number.isFinite(best.effectiveDelay) &&
        (Number(best.delay) > 0 || best.realTtfbMs != null)
      ) {
        best.delay = best.delay ?? Math.round(best.effectiveDelay)
      }
    }
    const feasible = (ranked.length ? ranked : feasibleRows).slice().sort((a, b) => {
      const as = Number.isFinite(a.rankScore)
        ? a.rankScore
        : Number.isFinite(a.score)
          ? a.score
          : -Infinity
      const bs = Number.isFinite(b.rankScore)
        ? b.rankScore
        : Number.isFinite(b.score)
          ? b.score
          : -Infinity
      return bs - as
    })

    let emptyReason = ''
    const countedLength = countedCandidates?.length || 0
    if (!best) {
      if (!candidates?.length) emptyReason = 'no-candidates'
      else if (!counts.ok) {
        if (counts.blocked === countedLength) emptyReason = 'all-blocked'
        else if (counts.ambiguous === countedLength) {
          emptyReason = testUrlKind === 'real' ? 'real-path-ambiguous' : 'root-probe-ambiguous'
        } else if (counts.probe_path_invalid === countedLength) {
          emptyReason = 'probe-path-invalid'
        } else if (counts.not_found === countedLength) emptyReason = 'root-path-not-found'
        else if (counts.network_error === countedLength) emptyReason = 'all-network-error'
        else if (counts.server_error === countedLength) {
          emptyReason = counts.rate_limited > 0 ? 'rate-limited' : 'site-error'
        } else emptyReason = 'insufficient-evidence'
      } else emptyReason = 'no-valid-sample'
    }

    return { best, kept, feasible, counts, emptyReason, latencyFallback }
  }

  const enqueue = (job) => {
    if (!job?.domain) return
    if (runtime.disposed) return
    if (runtime.inflight.has(job.domain)) return
    if (runtime.queue.some((item) => item.domain === job.domain)) return
    const entry = state.domains[job.domain]
    if (job.priority === undefined) job.priority = entry?.origin === 'resource' ? 1 : 0
    if (entry?.origin === 'resource') {
      job.noFallback = true
      job.resourceJob = true
    }
    if (
      entry?.origin === 'resource' &&
      entry.chosen &&
      Number(entry.nextProbeAt) > Date.now() &&
      !job.force
    ) {
      entry.refreshing = false
      return
    }
    // 入队即先行：pump 串行 + 质量测速串行，不能等 computeJob 真正开始才改路由
    if (!job.noFallback) ensureFallbackFor(job.domain, job.scope)
    job.queuedAt = Date.now()
    const index = runtime.queue.findIndex((item) => (Number(item.priority) || 0) > job.priority)
    if (index < 0) runtime.queue.push(job)
    else runtime.queue.splice(index, 0, job)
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
        // 低优先级资源任务等待过久时提升，避免被主文档饿死
        const waitMs = 15 * 60 * 1000
        for (const item of runtime.queue) {
          if ((Number(item.priority) || 0) > 0 && Date.now() - (Number(item.queuedAt) || 0) > waitMs) {
            // 提升到主文档之后，但仍保留 resourceJob 标记，限速不能绕过
            item.priority = 0.5
          }
        }
        runtime.queue.sort(
          (a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0),
        )
        const job = runtime.queue[0]
        if (job.resourceJob) {
          const config = readConfig()
          const cutoff = Date.now() - 60 * 1000
          runtime.resourceProbeTimes = (runtime.resourceProbeTimes || []).filter(
            (time) => time > cutoff,
          )
          if (runtime.resourceProbeTimes.length >= config.resourceProbePerMinute) {
            await sleep(1000)
            continue
          }
        }
        runtime.queue.shift()
        if (job.resourceJob) {
          runtime.resourceProbeTimes.push(Date.now())
        }
        runtime.inflight.add(job.domain)
        try {
          await computeJob(job)
        } catch (error) {
          log('error', `计算 ${job.domain} 异常：${error?.message || error}`)
          const entry = state.domains[job.domain]
          if (entry) {
            entry.refreshing = false
            entry.reason = `计算异常：${error?.message || error}`
            // provisional/active 刷新失败时保留原映射；只有 pending（从未算出结果）才需要收尾
            if (entry.status === 'pending') {
              const candidates =
                entry.scope?.outbound ? candidateTags(entry.scope.outbound, getProxies()) : entry.candidates
              const usableCandidates = candidates && candidates.length ? candidates : null
              if (!markProvisional(job.domain, entry, Date.now(), usableCandidates)) {
                entry.status = 'stale'
                entry.chosen = null
                entry.verification = null
                entry.provisionalUntil = 0
                entry.expiresAt = 0
                removeMapping(job.domain)
                ensureFallbackFor(job.domain, entry.scope)
              } else {
                // pending 条目此前没有节点映射；转为临时映射后必须补写 rs-*
                applyMapping(job.domain, entry.chosen)
              }
            }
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
    const removable = domains
      .filter((domain) => {
        const entry = state.domains[domain]
        return entry && entry.status !== 'pending' && !runtime.inflight.has(domain)
      })
      .sort(
        (a, b) =>
          Number(state.domains[a]?.origin === 'resource' ? 0 : 1) -
            Number(state.domains[b]?.origin === 'resource' ? 0 : 1) ||
          (state.domains[a]?.lastSeenAt || 0) - (state.domains[b]?.lastSeenAt || 0),
      )
    const resourceDomains = domains.filter((domain) => state.domains[domain]?.origin === 'resource')
    const resourceOverflow = Math.max(0, resourceDomains.length - config.resourceDomainMax)
    const totalOverflow = Math.max(0, domains.length - config.maxDomains)
    const removeCount = Math.max(resourceOverflow, totalOverflow)
    if (removeCount <= 0) return
    for (const domain of removable.slice(0, removeCount)) {
      removeMapping(domain)
      clearFallbackFor(domain)
      delete state.domains[domain]
    }
    log('info', `缓存域名超过上限，已清理 ${Math.min(removeCount, removable.length)} 个最久未使用的域名`)
  }

  /** 无可行节点时指数退避重试：5 → 10 → 20 → 40 → 60 分钟，避免每 5 分钟全量重测。 */
  const retryDelayFor = (count) => {
    const n = Math.max(0, Number(count) || 0)
    return Math.min(DAO_RETRY_MAX_MS, DAO_RETRY_MS * Math.pow(2, Math.min(6, n)))
  }

  const scheduleRetry = (entry) => {
    const count = Math.max(0, Number(entry.retryCount) || 0)
    entry.retryCount = Math.min(6, count + 1)
    entry.retryAt = Date.now() + retryDelayFor(count)
  }

  /** 直连探测成功：写直连证据与规则集，跳过全部代理节点测速 */
  const applyDirectResult = (domain, entry, probe, settings, testUrl) => {
    const at = Number(probe.at) || Date.now()
    const evidence = {
      class: 'ok',
      confidence: 'medium',
      source: 'direct_probe',
      status: Number(probe.status) || 0,
      reason: probe.reason || 'direct_http_ok',
      at,
      expiresAt: at + settings.directTtlMs,
      ttfbMs: Number.isFinite(Number(probe.ttfbMs)) ? Number(probe.ttfbMs) : null,
      bytes: Number(probe.bytes) || 0,
      url: testUrl,
    }
    entry.mode = 'direct'
    entry.chosen = DAO_DIRECT_OUTBOUND
    entry.lastChosen = DAO_DIRECT_OUTBOUND
    entry.directEvidence = evidence
    entry.verification = evidence
    entry.status = 'active'
    entry.expiresAt = evidence.expiresAt
    entry.provisionalUntil = 0
    entry.provisionalAt = 0
    entry.retryAt = 0
    entry.retryCount = 0
    entry.failCount = 0
    entry.unavailableReason = ''
    entry.directProbeFailedAt = 0
    entry.directProbeStatus = 0
    entry.directProbeReason = ''
    entry.score = null
    entry.results = []
    entry.feasible = []
    entry.nodeAvailability = {}
    entry.availability = null
    entry.candidates = []
    entry.reason = `直连可用（HTTP ${evidence.status}）`
    entry.refreshing = false
    entry.appliedAt = entry.appliedAt || at
    entry.observedNode = DAO_DIRECT_OUTBOUND
    applyDirectMapping(domain)
    // 直连探测成功后才关闭旧代理连接：新连接会走已验证的直连
    closeDomainConnectionsSoon(domain)
    evictDomains()
    log(
      'info',
      `直连完成 ${domain} → direct（HTTP ${evidence.status}${evidence.ttfbMs ? `，TTFB ${Math.round(evidence.ttfbMs)}ms` : ''}；缓存 ${Math.round(settings.directTtlMs / 60000)} 分钟）`,
    )
    scheduleSave()
  }

  /** 直连不可用/功能关闭时，撤销直连映射并让 computeJob 继续代理优化 */
  const demoteDirectEntry = (domain, entry) => {
    entry.mode = 'proxy'
    entry.directEvidence = null
    entry.chosen = null
    if (entry.lastChosen === DAO_DIRECT_OUTBOUND) entry.lastChosen = null
    entry.verification = null
    entry.provisionalUntil = 0
    entry.provisionalAt = 0
    entry.expiresAt = 0
    entry.status = 'pending'
    entry.appliedAt = null
    entry.observedNode = null
    removeMapping(domain)
    clearFallbackFor(domain)
    // 直连 → 代理：关闭该域名旧直连连接，让新连接立即走代理/原路由
    closeDomainConnectionsSoon(domain)
  }

  // ---------------------------------------------------------------------------
  // 实际体验上报（v2.4.0）：Chrome 扩展等浏览器客户端 → 插件本地 HTTP 服务
  // ---------------------------------------------------------------------------

  const manualDirectEvidence = (now, settings) => ({
    class: 'ok',
    confidence: 'high',
    source: 'manual_override',
    status: 0,
    reason: 'manual_override',
    at: now,
    expiresAt: now + settings.directTtlMs,
  })

  /** 浏览器菜单强制直连：不依赖探测，直接写直连规则集（用户已确认） */
  const applyManualDirect = (domain, settings) => {
    const now = Date.now()
    let entry = state.domains[domain]
    const recentProbeFailure =
      entry &&
      Number(entry.directProbeFailedAt) > 0 &&
      now - Number(entry.directProbeFailedAt) < 30 * 60 * 1000
    if (!entry || typeof entry !== 'object') {
      entry = {
        domain,
        createdAt: now,
        hits: 0,
        scope: {},
        candidates: [],
        results: [],
        feasible: [],
        nodeAvailability: {},
        availability: null,
      }
    }
    entry.domain = domain
    entry.mode = 'direct'
    entry.chosen = DAO_DIRECT_OUTBOUND
    entry.lastChosen = DAO_DIRECT_OUTBOUND
    entry.status = 'active'
    entry.directEvidence = manualDirectEvidence(now, settings)
    entry.verification = entry.directEvidence
    entry.expiresAt = entry.directEvidence.expiresAt
    entry.provisionalUntil = 0
    entry.provisionalAt = 0
    entry.retryAt = 0
    entry.retryCount = 0
    entry.failCount = 0
    entry.unavailableReason = ''
    entry.reason = recentProbeFailure
      ? '手动直连（最近直连探测失败，旧连接不会被自动关闭；新连接可能打不开）'
      : '手动直连（浏览器菜单）'
    entry.refreshing = false
    entry.appliedAt = entry.appliedAt || now
    entry.observedNode = DAO_DIRECT_OUTBOUND
    entry.metric = settings.metric
    state.domains[domain] = entry
    if (state.experience[domain]) state.experience[domain].blockDirectUntil = 0
    applyDirectMapping(domain)
    scheduleSave()
    log('info', `手动直连 ${domain}（浏览器菜单）`)
    return entry
  }

  /** 域名当前是否已写入规则集：direct / node / fallback / none */
  const mappingFor = (domain) => {
    if (Array.isArray(runtime.directDomains) && runtime.directDomains.includes(domain)) return 'direct'
    for (const list of Object.values(runtime.slotDomains || {})) {
      if (Array.isArray(list) && list.includes(domain)) return 'node'
    }
    for (const list of Object.values(runtime.fallbackDomains || {})) {
      if (Array.isArray(list) && list.includes(domain)) return 'fallback'
    }
    return 'none'
  }

  /** 一次性构建域名 → 映射状态索引，供批量查询使用 */
  const collectMappedDomains = () => {
    const map = new Map()
    for (const list of Object.values(runtime.fallbackDomains || {})) {
      if (Array.isArray(list)) for (const domain of list) map.set(domain, 'fallback')
    }
    for (const list of Object.values(runtime.slotDomains || {})) {
      if (Array.isArray(list)) for (const domain of list) map.set(domain, 'node')
    }
    for (const domain of runtime.directDomains || []) map.set(domain, 'direct')
    return map
  }

  /**
   * 域名最近一次真实连接链路：优先 Clash API 当前连接，
   * 其次内核连接事件缓存，最后是上一次体验上报归因的链路。
   */
  const actualRouteFor = (domain, liveRoutes) => {
    const live = liveRoutes?.[domain]
    if (live) return { ...live, live: true, source: 'live' }
    // 连接事件缓存的最近链路：覆盖 UDP/QUIC、未纳管域名以及连接已关闭的情况
    const recent = runtime.recentRoutes?.get(domain)
    if (recent) return { ...recent, live: false, source: 'recent' }
    const entry = state.domains[domain]
    if (entry?.lastRoute) return { ...entry.lastRoute, live: false, source: 'entry' }
    const exp = state.experience[domain]
    if (exp?.actualChain) {
      return {
        route:
          exp.actualRoute ||
          (exp.route === 'direct' ? 'direct' : exp.route === 'proxy' ? 'proxy' : ''),
        chain: exp.actualChain,
        chains: [exp.actualChain],
        rule: exp.actualRule || '',
        network: '',
        at: Number(exp.at) || 0,
        live: false,
        source: 'experience',
      }
    }
    return null
  }

  const directProbeWarning = (entry) =>
    entry?.directProbeFailedAt && Date.now() - Number(entry.directProbeFailedAt) < 30 * 60 * 1000
      ? '最近直连探测失败，旧代理连接不会被自动关闭；新连接可能打不开'
      : ''

  const experienceStateFor = (domain) => {
    const entry = state.domains[domain]
    const exp = state.experience[domain] || null
    return {
      ok: true,
      plugin: 'plugin-domain-best-node',
      version: DAO_PLUGIN_VERSION,
      domain,
      mode:
        entry?.mode === 'direct' || entry?.chosen === DAO_DIRECT_OUTBOUND
          ? 'direct'
          : entry?.chosen
            ? 'proxy'
            : 'none',
      chosen: entry?.chosen || null,
      status: entry?.status || 'unknown',
      mapping: mappingFor(domain),
      actual: actualRouteFor(domain, null),
      override: state.overrides[domain] || 'auto',
      blockDirectUntil: Number(exp?.blockDirectUntil) || 0,
      unavailableReason: entry?.unavailableReason || '',
      reason: entry?.reason || '',
      origin: entry?.origin || '',
      testUrl: entry?.testUrl || '',
      testUrlKind: entry?.testUrlKind || '',
      probeUrl: entry?.probeUrl || '',
      realTtfb: entry?.realTtfb || null,
      experience: exp,
      actualRoute: exp?.actualRoute || '',
      warning: directProbeWarning(entry),
    }
  }

  /** 批量查询用的单域名摘要：插件分配、映射状态、实际链路、体验 */
  const pageStateFor = (domain, liveRoutes, mapped) => {
    const entry = state.domains[domain]
    const exp = state.experience[domain] || null
    const assigned =
      entry?.mode === 'direct' || entry?.chosen === DAO_DIRECT_OUTBOUND
        ? DAO_DIRECT_OUTBOUND
        : entry?.chosen || null
    return {
      domain,
      mode: assigned === DAO_DIRECT_OUTBOUND ? 'direct' : assigned ? 'proxy' : 'none',
      status: entry?.status || 'unknown',
      assigned,
      chosen: entry?.chosen || null,
      mapping: mapped?.get(domain) || 'none',
      override: state.overrides[domain] || 'auto',
      blockDirectUntil: Number(exp?.blockDirectUntil) || 0,
      unavailableReason: entry?.unavailableReason || '',
      reason: entry?.reason || '',
      origin: entry?.origin || '',
      testUrl: entry?.testUrl || '',
      testUrlKind: entry?.testUrlKind || '',
      probeUrl: entry?.probeUrl || '',
      experience: exp,
      actual: actualRouteFor(domain, liveRoutes),
      warning: directProbeWarning(entry),
    }
  }

  const REAL_ERROR_IGNORE_RE =
    /ERR_ABORTED|ERR_BLOCKED_BY_CLIENT|ERR_BLOCKED_BY_RESPONSE|ERR_CACHE_|ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED/i

  /** 只接受可归因、在当前候选闭包内、时间窗匹配的真实链路；否则只展示不写证据 */
  const evidenceRouteFor = (host, liveRoutes, windowStart, windowEnd) => {
    if (!runtime.coreRunning || !runtime.injected) return null
    const route = actualRouteFor(host, liveRoutes)
    if (!route || route.route !== 'proxy' || !route.chain) return null
    if (route.source === 'experience') return null
    const proxies = getProxies()
    if (!isLeafProxy(proxies[route.chain]) || runtime.slots[route.chain] === undefined) return null
    if (isInfoNode(route.chain) || isExcludedNode(route.chain)) return null
    const entry = state.domains[host]
    if (entry?.scope?.outbound) {
      try {
        const candidates = candidateTags(entry.scope.outbound, proxies)
        if (candidates.length && !candidates.includes(route.chain)) return null
      } catch {
        return null
      }
    }
    const at =
      (route.live ? Date.parse(String(route.start || '')) : Number(route.at) || 0) ||
      Number(route.at) ||
      0
    const start = Number(windowStart) || 0
    const end = Number(windowEnd) || Date.now()
    if (at > 0) {
      // 复用的 HTTP/2 连接可能远早于页面加载，live 只要求连接在报告结束前已存在；
      // recent/entry 是观测时间，限制在报告窗口前 10 分钟内，避免把很久以前的归因当成本次证据
      if (route.live) {
        if (at > end + 5000) return null
      } else if (at < start - 10 * 60 * 1000 || at > end + 5000) {
        return null
      }
    }
    return route
  }

  const rememberRealTtfb = (entry, node, rawMs, host, url) => {
    const ms = Number(rawMs)
    if (!entry || !node || !Number.isFinite(ms) || ms <= 0) return
    const value = Math.min(30000, Math.max(1, Math.round(ms)))
    const prev = entry.realTtfb?.[node]
    const p50Ms = prev && Number(prev.p50Ms) > 0
      ? Math.round(Number(prev.p50Ms) * 0.6 + value * 0.4)
      : value
    entry.realTtfb = entry.realTtfb && typeof entry.realTtfb === 'object' ? entry.realTtfb : {}
    entry.realTtfb[node] = {
      p50Ms,
      n: Math.min(10, Number(prev?.n || 0) + 1),
      lastAt: Date.now(),
      host,
      url: String(url || '').slice(0, 300),
    }
  }

  /** 把真实 2xx/403 写入 nodeAvailability；chosen 命中时同步刷新或撤销 */
  const applyExtensionEvidence = (host, node, ev, settings) => {
    if (!ev || !node) return false
    const entry = state.domains[host]
    if (!entry || !Array.isArray(entry.candidates) || !entry.candidates.includes(node)) return false
    entry.nodeAvailability =
      entry.nodeAvailability && typeof entry.nodeAvailability === 'object'
        ? entry.nodeAvailability
        : {}
    entry.nodeAvailability[node] = mergeEvidence(entry.nodeAvailability[node], ev)
    entry.reportRevision = (Number(entry.reportRevision) || 0) + 1
    if (entry.chosen === node) {
      if (ev.class === 'ok') {
        entry.verification = entry.nodeAvailability[node]
        entry.expiresAt = Math.min(
          Date.now() + settings.ttlMs,
          Number(entry.verification.expiresAt) || Date.now() + settings.ttlMs,
        )
        if (entry.status === 'provisional') entry.status = 'active'
      } else if (ev.class === 'blocked') {
        invalidateEntry(host, entry, '真实体验显示该节点被站点拒绝')
        closeDomainConnectionsSoon(host)
        if (entry.scope?.outbound) {
          enqueue({ domain: host, scope: entry.scope, force: true, reason: 'extension-blocked' })
        }
      }
    }
    if (
      entry.status === 'unavailable' &&
      ev.class === 'ok' &&
      entry.scope?.outbound &&
      !runtime.inflight.has(host)
    ) {
      entry.retryAt = 0
      entry.retryCount = 0
      enqueue({ domain: host, scope: entry.scope, force: true, reason: 'extension-ok' })
    }
    return true
  }

  /**
   * webRequest 的 host 统计是整页累计的。用上一份报告快照求增量，
   * 只把「上次报告之后新完成的请求」归因到当前实际链路。
   * 聚合被清空/重置（总数变小）时按全量处理。
   */
  const resourceWebDelta = (previous, current) => {
    const prev = previous && typeof previous === 'object' ? previous : null
    const currentRequests = Number(current.requests) || 0
    if (!prev || currentRequests < (Number(prev.requests) || 0)) {
      return { ...current, reset: true }
    }
    const prevStatuses = prev.statuses && typeof prev.statuses === 'object' ? prev.statuses : {}
    const statuses = {}
    for (const [status, count] of Object.entries(current.statuses || {})) {
      const diff = (Number(count) || 0) - (Number(prevStatuses[status]) || 0)
      if (diff > 0) statuses[status] = diff
    }
    return {
      requests: Math.max(0, currentRequests - (Number(prev.requests) || 0)),
      cached: Math.max(0, (Number(current.cached) || 0) - (Number(prev.cached) || 0)),
      failedNetwork: Math.max(
        0,
        (Number(current.failedNetwork) || 0) - (Number(prev.failedNetwork) || 0),
      ),
      statuses,
      reset: false,
    }
  }

  /**
   * 把体验记录里已经保存的真实请求结果回填成 extension_real 证据。
   * 报告到达时资源域可能还没抢到纳管名额，真实 2xx 只留在 state.experience；
   * 后续纳管（周期扫描长尾）或重算时用这里补写，避免被 CDN 反爬的探测结果覆盖成「无可行节点」。
   */
  const seedExperienceEvidence = (host, entry, chain, exp, settings, now = Date.now()) => {
    if (!settings?.experienceRealEvidence || !host || !entry || !exp || !chain) return false
    if (!Array.isArray(entry.candidates) || !entry.candidates.includes(chain)) return false
    // 报告到达时已经按「当前实际链路 + 本报告增量」算出的证据优先；
    // 这比事后从整页累计状态里再推导更可靠，不会把旧节点的 2xx 算到新节点头上。
    if (exp.pendingEvidence && !evidenceFresh(exp.pendingEvidence.ev, now)) {
      delete exp.pendingEvidence
    }
    const pending = exp.pendingEvidence || exp.lastEvidence
    if (
      pending?.chain &&
      pending.ev &&
      evidenceFresh(pending.ev, now) &&
      entry.candidates.includes(pending.chain)
    ) {
      const applied = applyExtensionEvidence(host, pending.chain, pending.ev, settings)
      if (applied) {
        const realMs = Number(exp.ttfbP50Ms) || Number(exp.realTtfbMs) || Number(exp.ttfbMs)
        rememberRealTtfb(entry, pending.chain, realMs, host, exp.sampleUrl || '')
        return true
      }
    }
    // 旧版状态没有第一请求时间/来源，无法确认归因：只走上面的 pending 证据
    const firstAt = Number(exp.firstAt) || 0
    const source = String(exp.actualSource || '')
    if (!firstAt || !['live', 'recent'].includes(source)) return false
    if (entry.appliedAt && Number(entry.appliedAt) > firstAt) return false
    const routeAt = Number(exp.routeAt) || 0
    if (
      source === 'recent' &&
      (!routeAt ||
        routeAt < firstAt - 10 * 60 * 1000 ||
        routeAt > (Number(exp.at) || now) + 5000)
    ) {
      return false
    }
    const at = Number(exp.lastRequestAt) || Number(exp.at) || now
    const statuses =
      exp.webStatuses && typeof exp.webStatuses === 'object' ? exp.webStatuses : null
    const webKnown = statuses
      ? Object.values(statuses).reduce((sum, value) => sum + (Number(value) || 0), 0)
      : 0
    const sampleStatus = Number(exp.sampleStatus) || 0
    let http = null
    if (webKnown > 0) {
      // webRequest 的状态是跨域最可靠的证据：requests 含缓存/失败，statuses 只含真实完成。
      // 缓存命中不参与 consensus/single 的请求数判定。
      http = {
        requests: Math.max(1, webKnown + (Number(exp.webFailed) || 0)),
        cached: 0,
        failedNetwork: Number(exp.webFailed) || 0,
        statuses,
      }
    } else if (sampleStatus > 0 && String(exp.sampleDeliveryType || '') !== 'cache') {
      // 跨域 Resource Timing 的 transferSize 常为 0；用 TTFB/耗时/请求数证明确实收到过响应。
      // deliveryType=cache 表示完全来自缓存，不能证明节点当前可达。
      const observed =
        Number(exp.sampleTtfbMs) > 0 ||
        Number(exp.sampleDurationMs) > 0 ||
        Number(exp.ttfbP50Ms) > 0 ||
        Number(exp.ttfbMs) > 0 ||
        Number(exp.loadMs) > 0 ||
        Number(exp.resourceCount) > 0
      if (observed) {
        http = { requests: 1, cached: 0, failedNetwork: 0, statuses: { [String(sampleStatus)]: 1 } }
      }
    }
    if (!http) return false
    const pinned =
      entry.chosen === chain &&
      mappingFor(host) === 'node' &&
      Number(entry.appliedAt || 0) <= firstAt
    const requests = Math.max(1, Number(http.requests) || 1)
    const quality = pinned ? 'pinned' : requests >= 2 ? 'consensus' : 'single'
    const evidence = deriveResourceConsensus(http, quality, at)
    if (!evidence || !evidenceFresh(evidence, now)) return false
    const applied = applyExtensionEvidence(host, chain, evidence, settings)
    if (applied) {
      const realMs =
        Number(exp.ttfbP50Ms) ||
        Number(exp.realTtfbMs) ||
        Number(exp.ttfbMs)
      rememberRealTtfb(entry, chain, realMs, host, exp.sampleUrl || '')
    }
    return applied
  }

  /** 实际体验上报：直连慢 → 暂停直连并转代理；代理慢 → 重新挑节点 */
  const handleExperienceReport = async (payload) => {
    try {
      const settings = readConfig()
      if (!settings.experienceEnabled) return { ok: false, error: 'disabled' }
      const domain = normalizeHost(String(payload?.domain || ''))
      if (!domain || isIgnorableHost(domain)) return { ok: false, error: 'invalid-domain' }
      const connectionRoutes = await getConnectionRoutes()
      const now = Date.now()
      const ttfbMs = Number(payload?.nav?.ttfbMs ?? payload?.ttfbMs)
      const loadMs = Number(payload?.nav?.loadMs ?? payload?.loadMs)
      const dclMs = Number(payload?.nav?.dclMs ?? payload?.dclMs)
      const transferSize = Number(payload?.nav?.transferSize ?? payload?.transferSize)
      const resourceCount = Number(payload?.resources?.count ?? payload?.resourceCount)
      const resourceBytes = Number(payload?.resources?.bytes ?? payload?.resourceBytes)
      const resourceMaxMs = Number(payload?.resources?.maxMs ?? payload?.resourceMaxMs)
      const exp =
        state.experience[domain] && typeof state.experience[domain] === 'object'
          ? state.experience[domain]
          : {}
      const reportId = String(payload?.reportId || '')
      const incomingKind = payload?.reportKind === 'content' ? 'content' : 'minimal'
      const incomingHosts =
        (Array.isArray(payload?.resources?.hosts) ? payload.resources.hosts.length : 0) +
        (Array.isArray(payload?.net?.hosts) ? payload.net.hosts.length : 0)
      // 同一页面会多次补报（视频分片晚到）：请求总数增加也算「更丰富」，
      // 否则 15 秒去重窗口会把新完成的请求状态丢掉。
      const incomingRequests = (Array.isArray(payload?.net?.hosts) ? payload.net.hosts : []).reduce(
        (sum, item) => sum + (Number(item?.requests) || 0),
        0,
      )
      const duplicateReport =
        reportId &&
        exp.lastReportId === reportId &&
        now - (Number(exp.lastReportAt) || 0) < 15000
      if (duplicateReport) {
        const previousHosts = Number(exp.lastReportHosts) || 0
        const previousRequests = Number(exp.lastReportRequests) || 0
        const richer =
          incomingHosts > previousHosts ||
          incomingRequests > previousRequests ||
          (incomingHosts === previousHosts &&
            incomingKind === 'content' &&
            exp.lastReportKind !== 'content')
        if (!richer) {
          return { ...experienceStateFor(domain), ok: true, action: 'duplicate' }
        }
      }
      if (reportId) {
        exp.lastReportId = reportId
        exp.lastReportAt = now
        exp.lastReportHosts = incomingHosts
        exp.lastReportRequests = incomingRequests
        exp.lastReportKind = incomingKind
      }
      const entry = state.domains[domain]
      const stateRoute =
        entry?.mode === 'direct' || entry?.chosen === DAO_DIRECT_OUTBOUND
          ? 'direct'
          : entry?.chosen
            ? 'proxy'
            : 'unknown'
      // 优先使用 Clash API 里该域名最新连接的真实链路：旧连接可能仍走代理/旧节点
      const routeInfo = connectionRoutes[domain]
      const route = routeInfo?.route || stateRoute
      exp.at = now
      exp.route = route
      exp.actualRoute = routeInfo?.route || ''
      exp.actualChain = routeInfo?.chain || ''
      exp.actualRule = routeInfo?.rule || ''
      exp.ttfbMs = Number.isFinite(ttfbMs) && ttfbMs >= 0 ? Math.round(ttfbMs) : null
      exp.loadMs = Number.isFinite(loadMs) && loadMs >= 0 ? Math.round(loadMs) : null
      exp.dclMs = Number.isFinite(dclMs) && dclMs >= 0 ? Math.round(dclMs) : null
      exp.transferSize = Number.isFinite(transferSize) && transferSize >= 0 ? transferSize : null
      exp.resourceCount = Number.isFinite(resourceCount) && resourceCount >= 0 ? resourceCount : null
      exp.resourceBytes = Number.isFinite(resourceBytes) && resourceBytes >= 0 ? resourceBytes : null
      exp.resourceMaxMs =
        Number.isFinite(resourceMaxMs) && resourceMaxMs >= 0 ? Math.round(resourceMaxMs) : null
      exp.reportCount = (Number(exp.reportCount) || 0) + 1
      exp.lastUrl = String(payload?.url || '').slice(0, 300)
      const nav = payload?.nav && typeof payload.nav === 'object' ? payload.nav : {}
      const netMain =
        payload?.net?.mainFrame && typeof payload.net.mainFrame === 'object'
          ? payload.net.mainFrame
          : {}
      const navStatus = Number(netMain.status) || Number(nav.status) || 0
      const navFailed = !!(netMain.failed || nav.failed)
      const navError = String(netMain.error || nav.error || '')
      const navStartAt = Number(nav.startAt) || 0
      const fromCache = !!(netMain.fromCache || nav.fromCache)
      const fromServiceWorker = !!netMain.fromServiceWorker
      // 没有 webRequest 主文档状态时，只有 transferSize>0 的状态才可信（避免缓存/bfcache 的 200）
      const reliableStatus =
        Number(netMain.status) > 0 ||
        (Number(nav.status) > 0 && Number(nav.transferSize) > 0 && !fromCache)
      exp.status = navStatus || 0
      exp.failed = navFailed
      exp.fromCache = fromCache
      exp.fromServiceWorker = fromServiceWorker
      if (entry) {
        entry.origin = 'main'
        if (settings.realPathProbe) {
          const mainProbe = sanitizeProbeUrl(String(payload?.url || ''), domain, 'main', navStatus)
          if (mainProbe) {
            const changed = mainProbe !== entry.probeUrl
            entry.probeUrl = mainProbe
            entry.probeUrlAt = now
            entry.probeUrlStatus = navStatus
            if (changed) {
              entry.probeUrlFailStreak = 0
              entry.probeUrlInvalidAt = 0
              entry.nextProbeAt = 0
            }
          }
        }
      }
      const mainRoute = evidenceRouteFor(
        domain,
        connectionRoutes,
        navStartAt || now - 60 * 1000,
        now,
      )
      if (settings.experienceRealEvidence && mainRoute && !fromCache && !fromServiceWorker) {
        if (navFailed && !REAL_ERROR_IGNORE_RE.test(navError)) {
          const streak = (Number(entry?.realFailureStreak) || 0) + 1
          if (entry) entry.realFailureStreak = streak
          if (streak >= 2) {
            applyExtensionEvidence(
              domain,
              mainRoute.chain,
              makeEvidence('network_error', 'high', 'extension_real', 0, 'real_page_network', now),
              settings,
            )
            if (entry) entry.realFailureStreak = 0
          }
        } else if (
          reliableStatus &&
          ((navStatus >= 200 && navStatus < 300) || navStatus === 304)
        ) {
          const applied = applyExtensionEvidence(
            domain,
            mainRoute.chain,
            makeEvidence('ok', 'high', 'extension_real', navStatus, 'real_page_ok', now),
            settings,
          )
          if (entry) {
            entry.realFailureStreak = 0
            if (applied) {
              rememberRealTtfb(
                entry,
                mainRoute.chain,
                Number(netMain.ttfbMs ?? ttfbMs),
                domain,
                String(payload?.url || ''),
              )
            }
          }
        } else if (reliableStatus && (navStatus === 403 || navStatus === 451)) {
          applyExtensionEvidence(
            domain,
            mainRoute.chain,
            makeEvidence('blocked', 'high', 'extension_real', navStatus, 'real_page_blocked', now),
            settings,
          )
          if (entry) entry.realFailureStreak = 0
        } else if (navStatus > 0 && entry) {
          // 404/5xx/429/401 是站点或路径问题，不归因节点
          entry.realFailureStreak = 0
        }
      }
      const slow =
        (Number.isFinite(ttfbMs) && ttfbMs >= settings.experienceSlowMs) ||
        (Number.isFinite(loadMs) && loadMs >= settings.experienceSlowMs * 3)
      // 同一导航会被扩展多次补报（视频分片晚到）：慢体验只按导航计一次，
      // 否则每个补报都会累加 proxySlowCount，慢页面每 ~30 秒就被强制重算。
      const slowNavKey = Number(navStartAt) || 0
      const repeatedNav =
        slowNavKey > 0 && Number(exp.lastSlowNavStartAt) === slowNavKey
      if (slowNavKey > 0) exp.lastSlowNavStartAt = slowNavKey
      let action = 'recorded'
      if (!repeatedNav) {
        if (route === 'direct' && slow && state.overrides[domain] !== 'direct') {
          // 一次实际体验慢就转代理；用户仍可在浏览器菜单里强制直连
          exp.blockDirectUntil = now + settings.experienceBlockMs
          exp.slowCount = 0
          if (entry && (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND)) {
            demoteDirectEntry(domain, entry)
            entry.status = 'pending'
            entry.reason = `实际体验慢（TTFB ${exp.ttfbMs ?? '-'}ms / 加载 ${exp.loadMs ?? '-'}ms），已暂停直连并转代理`
            entry.refreshing = true
            if (entry.scope?.outbound) {
              enqueue({ domain, scope: entry.scope, force: true, reason: 'experience-slow' })
            }
            scheduleSave()
            log(
              'info',
              `实际体验 ${domain} 直连过慢（TTFB ${exp.ttfbMs ?? '-'}ms / 加载 ${exp.loadMs ?? '-'}ms），已暂停直连并转代理`,
            )
            action = 'demoted'
          } else {
            log('info', `实际体验 ${domain} 直连过慢，已记录；下次计算转代理`)
            action = 'blocked'
          }
        } else if (route === 'proxy' && slow && state.overrides[domain] !== 'direct') {
          exp.proxySlowCount = (Number(exp.proxySlowCount) || 0) + 1
          if (exp.proxySlowCount >= 2 && entry && !entry.refreshing && entry.scope?.outbound) {
            exp.proxySlowCount = 0
            entry.expiresAt = 0
            entry.refreshing = true
            enqueue({ domain, scope: entry.scope, force: true, reason: 'experience-proxy-slow' })
            log(
              'info',
              `实际体验 ${domain} 代理加载过慢（TTFB ${exp.ttfbMs ?? '-'}ms / 加载 ${exp.loadMs ?? '-'}ms），重新挑选节点`,
            )
            action = 'reprobe'
          }
        } else {
          exp.slowCount = 0
          exp.proxySlowCount = 0
        }
      }
      state.experience[domain] = exp
      // 页面资源的按域聚合：content 的 Resource Timing 与 webRequest 的 net.hosts 合并
      let demotedHosts = 0
      let onboardedInReport = 0
      const hostMap = new Map()
      const contentHosts = Array.isArray(payload?.resources?.hosts)
        ? payload.resources.hosts.slice(0, 30)
        : []
      const netHosts = Array.isArray(payload?.net?.hosts) ? payload.net.hosts.slice(0, 30) : []
      for (const item of contentHosts) {
        const host = normalizeHost(String(item?.host || ''))
        if (!host || host === domain || isIgnorableHost(host)) continue
        hostMap.set(host, { content: item })
      }
      for (const item of netHosts) {
        const host = normalizeHost(String(item?.host || ''))
        if (!host || host === domain || isIgnorableHost(host)) continue
        const current = hostMap.get(host) || {}
        current.net = item
        hostMap.set(host, current)
      }
      for (const [host, pair] of hostMap) {
        const contentHost = pair.content && typeof pair.content === 'object' ? pair.content : {}
        const netHost = pair.net && typeof pair.net === 'object' ? pair.net : {}
        const maxTtfb = Number(contentHost.maxTtfbMs) || Number(netHost.ttfbP50Ms) || 0
        const maxMs = Number(contentHost.maxMs) || Number(netHost.durationP50Ms) || 0
        const count = Number(contentHost.count) || Number(netHost.requests) || 0
        const bytes = Number(contentHost.bytes) || 0
        const sampleUrl = String(contentHost.sampleUrl || netHost.sampleUrl || '')
        const sampleType = String(contentHost.sampleType || netHost.sampleType || '')
        const sampleStatus = Number(contentHost.sampleStatus) || Number(netHost.sampleStatus) || 0
        const firstAt = Number(netHost.firstAt) || now - 60 * 1000
        const displayRoute = actualRouteFor(host, connectionRoutes)
        const hostRoute = displayRoute?.route || 'unknown'
        const hostExp =
          state.experience[host] && typeof state.experience[host] === 'object'
            ? state.experience[host]
            : {}
        hostExp.at = now
        hostExp.route = hostRoute
        hostExp.actualRoute = displayRoute?.route || ''
        hostExp.actualChain = displayRoute?.chain || ''
        hostExp.actualRule = displayRoute?.rule || ''
        hostExp.actualSource = displayRoute?.source || ''
        hostExp.routeAt = Number(displayRoute?.at) || 0
        hostExp.firstAt = firstAt
        hostExp.resource = true
        hostExp.ttfbMs = Number.isFinite(maxTtfb) && maxTtfb >= 0 ? Math.round(maxTtfb) : null
        hostExp.loadMs = Number.isFinite(maxMs) && maxMs >= 0 ? Math.round(maxMs) : null
        hostExp.resourceCount = Number.isFinite(count) && count >= 0 ? count : null
        hostExp.resourceBytes = Number.isFinite(bytes) && bytes >= 0 ? bytes : null
        hostExp.sampleUrl = sampleUrl
        hostExp.sampleType = sampleType
        hostExp.sampleStatus = sampleStatus
        hostExp.sampleDeliveryType = String(contentHost.sampleDeliveryType || '')
        hostExp.sampleTtfbMs = Number(contentHost.sampleTtfbMs) || 0
        hostExp.sampleDurationMs = Number(contentHost.sampleDurationMs) || 0
        hostExp.sampleAt = Number(contentHost.sampleAt) || 0
        hostExp.lastRequestAt = Number(netHost.lastAt) || Number(contentHost.sampleAt) || 0
        hostExp.ttfbP50Ms = Number(netHost.ttfbP50Ms) || 0
        hostExp.webRequests = Number(netHost.requests) || 0
        hostExp.webFailed = Number(netHost.failedNetwork) || 0
        hostExp.webCached = Number(netHost.cached) || 0
        hostExp.webStatuses = netHost.statuses && typeof netHost.statuses === 'object' ? netHost.statuses : null

        let hostEntry = state.domains[host]
        const routeForEvidence = evidenceRouteFor(host, connectionRoutes, firstAt, now)
        if (hostEntry) {
          if (hostEntry.origin !== 'main') hostEntry.origin = 'resource'
          if (settings.realPathProbe) {
            const probe = sanitizeProbeUrl(sampleUrl, host, sampleType, sampleStatus)
            if (probe) {
              const changed = probe !== hostEntry.probeUrl
              hostEntry.probeUrl = probe
              hostEntry.probeUrlAt = now
              hostEntry.probeUrlStatus = sampleStatus
              if (changed) {
                hostEntry.nextProbeAt = 0
                hostEntry.probeUrlFailStreak = 0
                hostEntry.probeUrlInvalidAt = 0
                hostEntry.retryAt = 0
                hostEntry.retryCount = 0
              }
              if (
                hostEntry.origin === 'resource' &&
                hostEntry.status !== 'active' &&
                hostEntry.scope?.outbound &&
                !runtime.inflight.has(host)
              ) {
                enqueue({
                  domain: host,
                  scope: hostEntry.scope,
                  force: true,
                  priority: 1,
                  noFallback: true,
                  reason: 'resource-probe',
                })
              }
            }
          }
        } else if (
          settings.resourceDomains &&
          routeForEvidence &&
          onboardedInReport < settings.resourceOnboardPerReport
        ) {
          onboardResourceHost(
            host,
            {
              sampleUrl,
              sampleType,
              sampleStatus,
              count,
              bytes,
              maxTtfb,
              maxMs,
              firstAt,
              hostExp,
            },
            routeForEvidence,
            settings,
            now,
          )
          hostEntry = state.domains[host]
          if (hostEntry?.origin === 'resource' && hostEntry.onboardedAt === now) onboardedInReport += 1
        }

        // webRequest 的 statuses 是整页累计的：用上一份快照求增量，
        // 只把「上次报告之后新完成的请求」归因到当前实际链路。
        const netStatuses =
          netHost.statuses && typeof netHost.statuses === 'object' ? netHost.statuses : null
        const netRequests = Number(netHost.requests) || 0
        const netCached = Number(netHost.cached) || 0
        const netFailures = Number(netHost.failedNetwork) || 0
        const netKnown = netStatuses
          ? Object.values(netStatuses).reduce((sum, value) => sum + (Number(value) || 0), 0)
          : 0
        const hasNetData = netRequests > 0 || netKnown > 0 || netFailures > 0
        const sampleObserved =
          Number(contentHost.sampleTtfbMs) > 0 ||
          Number(contentHost.sampleDurationMs) > 0 ||
          Number(contentHost.maxMs) > 0
        let http = null
        let quality = ''
        let evidenceAt = now
        // 增量证据的窗口起点；0 表示按 firstAt 归因（新导航/内容样本）
        let evidenceWindowStart = 0
        if (hasNetData) {
          const previousSnapshot =
            hostExp.webSnapshot && typeof hostExp.webSnapshot === 'object'
              ? hostExp.webSnapshot
              : null
          const delta = resourceWebDelta(previousSnapshot, {
            at: now,
            requests: netRequests,
            cached: netCached,
            failedNetwork: netFailures,
            statuses: netStatuses || {},
          })
          const deltaKnown = Object.values(delta.statuses || {}).reduce(
            (sum, value) => sum + (Number(value) || 0),
            0,
          )
          if (deltaKnown > 0 || delta.failedNetwork > 0) {
            // 缓存命中不参与归因：1 条真实 200 + 1 条缓存仍应是 single，而不是因 requests>=2 被当成 consensus 丢掉
            const evidenceRequests = Math.max(
              1,
              deltaKnown + (Number(delta.failedNetwork) || 0),
            )
            if (
              !delta.reset &&
              hostEntry?.appliedAt &&
              previousSnapshot &&
              Number(hostEntry.appliedAt) > Number(previousSnapshot.at)
            ) {
              // 增量窗口内映射发生过切换：新请求可能来自不同链路，本轮不归因
              http = null
            } else {
              http = {
                requests: evidenceRequests,
                cached: 0,
                failedNetwork: Number(delta.failedNetwork) || 0,
                statuses: delta.statuses,
              }
              quality = evidenceRequests >= 2 ? 'consensus' : 'single'
              evidenceAt = Number(netHost.lastAt) || now
              evidenceWindowStart = delta.reset ? 0 : Number(previousSnapshot?.at) || 0
            }
          }
          hostExp.webSnapshot = {
            at: now,
            requests: netRequests,
            cached: netCached,
            failedNetwork: netFailures,
            statuses: netStatuses ? { ...netStatuses } : {},
          }
        }
        const sampleAt = Number(contentHost.sampleAt) || now
        const sampleKey = `${sampleUrl}|${sampleStatus}|${sampleAt}`
        const sampleUnused = hostExp.lastSampleEvidenceKey !== sampleKey
        if (
          !http &&
          sampleUnused &&
          sampleStatus > 0 &&
          String(contentHost.sampleDeliveryType || '') !== 'cache' &&
          sampleObserved
        ) {
          if (!hostEntry?.appliedAt || Number(hostEntry.appliedAt) <= sampleAt) {
            http = {
              requests: 1,
              cached: 0,
              failedNetwork: 0,
              statuses: { [String(sampleStatus)]: 1 },
            }
            quality = 'single'
            evidenceAt = sampleAt
            evidenceWindowStart = 0
          }
          hostExp.lastSampleEvidenceKey = sampleKey
        } else if (http && sampleStatus > 0) {
          // webRequest 增量已覆盖同一份样本：标记消费，避免换链路后被重复归因
          hostExp.lastSampleEvidenceKey = sampleKey
        }
        if (settings.experienceRealEvidence && routeForEvidence && http) {
          const pinned =
            !!hostEntry &&
            hostEntry.chosen === routeForEvidence.chain &&
            mappingFor(host) === 'node' &&
            (evidenceWindowStart > 0
              ? Number(hostEntry.appliedAt || 0) <= evidenceWindowStart
              : Number(hostEntry.appliedAt || 0) <= firstAt)
          const ev = deriveResourceConsensus(
            http,
            pinned ? 'pinned' : quality,
            evidenceAt,
          )
          if (ev && evidenceFresh(ev, now)) {
            const evidence = {
              chain: routeForEvidence.chain,
              ev,
              firstAt,
              at: evidenceAt,
            }
            hostExp.lastEvidence = evidence
            if (hostEntry) {
              const applied = applyExtensionEvidence(
                host,
                routeForEvidence.chain,
                ev,
                settings,
              )
              if (applied && hostEntry.candidates?.includes(routeForEvidence.chain)) {
                const realMs = Number(
                  netHost.ttfbP50Ms ?? contentHost.sampleTtfbMs ?? contentHost.maxTtfbMs,
                )
                rememberRealTtfb(hostEntry, routeForEvidence.chain, realMs, host, sampleUrl)
                hostExp.realTtfbMs =
                  Number.isFinite(realMs) && realMs > 0 ? Math.round(realMs) : null
              }
            } else {
              // 条目还没建立（配额/预算）：先把本次按当前链路算出的证据存下来，
              // 长尾纳管时直接使用，避免事后从累计状态里错误归因。
              hostExp.pendingEvidence = evidence
            }
          }
        }

        const hostSlow =
          (Number.isFinite(maxTtfb) && maxTtfb >= settings.experienceSlowMs) ||
          (Number.isFinite(maxMs) && maxMs >= settings.experienceSlowMs * 3)
        if (hostRoute === 'direct' && hostSlow && state.overrides[host] !== 'direct') {
          hostExp.blockDirectUntil = now + settings.experienceBlockMs
          if (hostEntry && (hostEntry.mode === 'direct' || hostEntry.chosen === DAO_DIRECT_OUTBOUND)) {
            demoteDirectEntry(host, hostEntry)
            hostEntry.status = 'pending'
            hostEntry.reason = `实际资源体验慢（TTFB ${hostExp.ttfbMs ?? '-'}ms / 耗时 ${hostExp.loadMs ?? '-'}ms），已暂停直连并转代理`
            hostEntry.refreshing = true
            if (hostEntry.scope?.outbound) {
              enqueue({ domain: host, scope: hostEntry.scope, force: true, reason: 'experience-resource-slow' })
            }
            demotedHosts++
            log(
              'info',
              `实际体验 ${host} 直连资源过慢（TTFB ${hostExp.ttfbMs ?? '-'}ms / 耗时 ${hostExp.loadMs ?? '-'}ms），已暂停直连并转代理`,
            )
          }
        }
        state.experience[host] = hostExp
      }
      scheduleSave()
      if (demotedHosts && action === 'recorded') action = 'demoted-resource'
      return { ...experienceStateFor(domain), ok: true, action, demotedHosts }
    } catch (error) {
      return { ok: false, error: String(error?.message || error) }
    }
  }

  /** 浏览器菜单：auto / direct / proxy */
  const setDomainOverride = (domain, mode) => {
    const settings = readConfig()
    const host = normalizeHost(String(domain || ''))
    if (!host || isIgnorableHost(host)) return { ok: false, error: 'invalid-domain' }
    const entry = state.domains[host]
    if (mode === 'auto') {
      delete state.overrides[host]
      if (
        entry &&
        (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) &&
        entry.directEvidence?.source === 'manual_override'
      ) {
        demoteDirectEntry(host, entry)
        entry.status = 'stale'
        entry.reason = '已恢复自动（等待重新计算）'
        if (entry.scope?.outbound) {
          enqueue({ domain: host, scope: entry.scope, force: true, reason: 'override-auto' })
        }
      }
      scheduleSave()
      log('info', `域名 ${host} 已恢复自动直连策略`)
      return { ...experienceStateFor(host), ok: true }
    }
    if (mode !== 'direct' && mode !== 'proxy') return { ok: false, error: 'invalid-mode' }
    state.overrides[host] = mode
    if (mode === 'direct') {
      applyManualDirect(host, settings)
      return { ...experienceStateFor(host), ok: true }
    }
    // proxy
    if (entry && (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND)) {
      demoteDirectEntry(host, entry)
      entry.status = 'pending'
      entry.reason = '手动代理（浏览器菜单）'
      entry.refreshing = true
      if (entry.scope?.outbound) {
        enqueue({ domain: host, scope: entry.scope, force: true, reason: 'override-proxy' })
      }
    } else if (entry) {
      entry.expiresAt = 0
      if (entry.scope?.outbound && !entry.refreshing) {
        entry.refreshing = true
        enqueue({ domain: host, scope: entry.scope, force: true, reason: 'override-proxy' })
      }
    }
    scheduleSave()
    log('info', `域名 ${host} 已设置强制代理（浏览器菜单）`)
    return { ...experienceStateFor(host), ok: true }
  }

  const experienceCors = {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'content-type,x-dao-token',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  }

  const experienceSend = (res, code, data) => {
    try {
      res.end(code, experienceCors, JSON.stringify(data))
    } catch {}
  }

  const experienceRequestBody = async (req) => {
    try {
      const raw =
        typeof Plugins.base64Decode === 'function'
          ? await Plugins.base64Decode(String(req?.body || ''))
          : String(req?.body || '')
      return JSON.parse(String(raw || '{}'))
    } catch {
      return {}
    }
  }

  const experienceRequestHandler = async (req, res) => {
    try {
      if (req?.method === 'OPTIONS') return res.end(204, experienceCors, '')
      const token = req?.headers?.['x-dao-token'] || req?.headers?.['X-Dao-Token'] || ''
      if (token !== DAO_EXPERIENCE_TOKEN) {
        return experienceSend(res, 401, { ok: false, error: 'unauthorized' })
      }
      const url = new URL(String(req?.url || '/'), 'http://127.0.0.1')
      const domain = normalizeHost(url.searchParams.get('domain') || '')
      // 浏览器扩展「本页域名」总览：一次查询多个域名的分配节点、映射状态与实际链路
      if (url.pathname === '/page' && req.method === 'GET') {
        const raw = String(url.searchParams.get('domains') || '')
        const domains = [
          ...new Set(
            raw
              .split(',')
              .map((item) => normalizeHost(item))
              .filter((host) => host && !isIgnorableHost(host)),
          ),
        ].slice(0, DAO_PAGE_MAX_DOMAINS)
        if (!domains.length) return experienceSend(res, 400, { ok: false, error: 'missing-domains' })
        const liveRoutes = await getConnectionRoutes()
        const mapped = collectMappedDomains()
        return experienceSend(res, 200, {
          ok: true,
          plugin: 'plugin-domain-best-node',
          version: DAO_PLUGIN_VERSION,
          coreRunning: !!runtime.coreRunning,
          injected: !!runtime.injected,
          domains: domains.map((host) => pageStateFor(host, liveRoutes, mapped)),
        })
      }
      if (url.pathname === '/state' && req.method === 'GET') {
        if (!domain) return experienceSend(res, 400, { ok: false, error: 'missing-domain' })
        return experienceSend(res, 200, experienceStateFor(domain))
      }
      if (url.pathname === '/report' && req.method === 'POST') {
        const body = await experienceRequestBody(req)
        return experienceSend(res, 200, await handleExperienceReport(body))
      }
      if (url.pathname === '/override' && req.method === 'POST') {
        const body = await experienceRequestBody(req)
        return experienceSend(res, 200, setDomainOverride(body?.domain, body?.mode))
      }
      return experienceSend(res, 404, { ok: false, error: 'not-found' })
    } catch (error) {
      return experienceSend(res, 500, { ok: false, error: String(error?.message || error) })
    }
  }

  const stopExperienceServer = async () => {
    const id = runtime.experienceServerId
    runtime.experienceServerId = ''
    runtime.experiencePort = 0
    if (!id) return
    try {
      await Plugins.StopServer(id)
    } catch {}
    log('info', '实际体验上报服务已停止')
  }

  const ensureExperienceServer = async () => {
    const settings = readConfig()
    if (!settings.experienceEnabled) {
      await stopExperienceServer()
      return false
    }
    if (runtime.experienceServerId && runtime.experiencePort) {
      if (typeof Plugins.ListServer !== 'function') return true
      try {
        const list = await Plugins.ListServer()
        if (!Array.isArray(list) || list.includes(runtime.experienceServerId)) return true
      } catch {
        return true
      }
      // GUI 可能因插件热重载/重启停掉了本地服务：清掉旧状态后重新启动
      runtime.experienceServerId = ''
      runtime.experiencePort = 0
    }
    if (runtime.experienceStarting) return false
    runtime.experienceStarting = true
    try {
      const serverId = `${Plugin.id}-experience`
      await Plugins.StopServer(serverId).catch(() => {})
      const start = settings.experiencePort
      for (let i = 0; i < DAO_EXPERIENCE_PORT_TRIES; i++) {
        const port = start + i
        if (port > 65535) break
        if (!(await isPortFree(port))) continue
        try {
          await Plugins.StartServer(`127.0.0.1:${port}`, serverId, experienceRequestHandler)
          runtime.experienceServerId = serverId
          runtime.experiencePort = port
          log('info', `实际体验上报服务已启动：127.0.0.1:${port}（Chrome 扩展用）`)
          return true
        } catch {}
      }
      log('warn', '实际体验上报服务启动失败：端口均被占用')
      return false
    } finally {
      runtime.experienceStarting = false
    }
  }

  const startExperienceWatchdog = () => {
    if (runtime.experienceTimer) return
    runtime.experienceTimer = setInterval(() => {
      ensureExperienceServer().catch(() => {})
    }, 60000)
    if (typeof runtime.experienceTimer?.unref === 'function') runtime.experienceTimer.unref()
  }

  const markResourceProbe = (entry, settings, cooldownMs = settings.resourceProbeCooldownMs) => {
    if (!entry || entry.origin !== 'resource') return
    const now = Date.now()
    entry.lastProbeAt = now
    entry.nextProbeAt = now + (Number(cooldownMs) || 0)
  }

  const computeJob = async (job) => {
    const settings = readConfig()
    const epoch = runtime.metricEpoch
    const statusEpoch = runtime.statusEpoch
    const domain = job.domain
    const previous = state.domains[domain]
    // 路由规则已变化：旧 scope 不可信，禁止任何任务用它重算并清回标记；
    // 合法清除点只有 analyzeConnection 按当前连接重建 scope 之后。
    if (previous?.scopeInvalid) {
      previous.refreshing = false
      logSkip(domain, 'rule-changed')
      return
    }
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
    // 内核刚启动时 /proxies 可能尚未就绪：不能把「查不到组」当成「组已不存在」而清空映射
    if (!proxies || !Object.keys(proxies).length) {
      if (previous) {
        previous.refreshing = false
        previous.reason = DAO_SKIP_TEXT['proxies-not-ready']
        scheduleSave()
      }
      logSkip(domain, 'proxies-not-ready')
      return
    }
    const group = proxies[scope.outbound]
    if (!group || !Array.isArray(group.all)) {
      if (previous) {
        previous.status = 'stale'
        previous.refreshing = false
        previous.chosen = null
        previous.verification = null
        previous.provisionalUntil = 0
        previous.expiresAt = 0
        previous.mode = 'proxy'
        previous.directEvidence = null
        previous.reason = DAO_SKIP_TEXT['group-missing']
        removeMapping(domain)
        clearFallbackFor(domain)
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
        previous.chosen = null
        previous.verification = null
        previous.provisionalUntil = 0
        previous.expiresAt = 0
        previous.mode = 'proxy'
        previous.directEvidence = null
        previous.reason = DAO_SKIP_TEXT['no-candidates']
        removeMapping(domain)
        clearFallbackFor(domain)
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
    if (entry.mode !== 'direct' && entry.chosen !== DAO_DIRECT_OUTBOUND) entry.mode = 'proxy'
    entry.metric = settings.metric
    entry.scope = scope
    entry.fingerprint = fingerprint
    entry.candidates = candidates
    entry.updatedAt = now
    entry.lastSeenAt = now
    entry.refreshing = true
    entry.retryAt = 0
    // 重算期间保持 active/provisional，映射继续沿用；只有从未算出结果的条目才进入 pending。
    if (entry.status !== 'active' && entry.status !== 'provisional') entry.status = 'pending'
    state.domains[domain] = entry
    // Vue reactive 读取会返回代理对象：后续必须使用代理本身做比较与写入，
    // 否则新建域名的结果会在“是否仍是当前条目”的比较中被误判为过期而丢弃。
    entry = state.domains[domain]

    const incumbent = previous?.chosen && runtime.slots[previous.chosen] !== undefined ? previous.chosen : null
    let test = resolveTestUrl(domain, entry, settings, 1)
    if (!test.url) {
      entry.refreshing = false
      entry.reason = '缺少真实资源 URL，等待扩展上报'
      entry.testUrl = ''
      entry.testUrlKind = 'missing'
      markResourceProbe(entry, settings, 0)
      scheduleSave()
      log('info', `跳过 ${domain}：${entry.reason}`)
      return
    }
    let testUrl = test.url
    entry.testUrl = testUrl
    entry.testUrlKind = test.kind

    // 实际体验/浏览器菜单的覆盖优先于探测策略：强制直连、强制代理或体验慢暂停直连
    const directOverride = state.overrides[domain]
    const blockDirectUntil = Number(state.experience[domain]?.blockDirectUntil) || 0
    const directBlocked = blockDirectUntil > Date.now()
    if (directOverride === 'direct') {
      applyManualDirect(domain, settings)
      return
    }
    // 直连优先（v2.3.0）：先探测本机直连，成功则跳过全部代理节点测速。
    const directEntry = entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND
    if (directOverride === 'proxy' || directBlocked) {
      if (directEntry) {
        demoteDirectEntry(domain, entry)
        entry.reason =
          directOverride === 'proxy' ? '手动代理（浏览器菜单）' : '实际体验慢，暂停直连并转代理'
      }
    } else if (settings.directFirst && runtime.directInjected && runtime.directUserAvailable) {
      log('info', `直连探测 ${domain}（${testUrl}）`)
      const directResult = await probeDirect(testUrl, settings)
      if (!directResult.ok) {
        entry.directProbeFailedAt = Date.now()
        entry.directProbeStatus = Number(directResult.status) || 0
        entry.directProbeReason = directResult.reason || ''
      }
      if (
        state.paused ||
        runtime.stopRequested ||
        runtime.metricEpoch !== epoch ||
        runtime.statusEpoch !== statusEpoch ||
        state.domains[domain] !== entry
      ) {
        log('info', `丢弃 ${domain} 的过期直连探测结果（状态或监控类型已变化）`)
        if (entry === state.domains[domain]) entry.refreshing = false
        return
      }
      if (directResult.ok) {
        applyDirectResult(domain, entry, directResult, settings, testUrl)
        return
      }
      if (directResult.status === 407) {
        // 直连用户名不在当前内核的测速入口里（通常是热重载到旧内核），停止探测直到重新注入。
        runtime.directUserAvailable = false
        log('warn', '直连探测用户名被拒绝（407），请重启内核以注入直连测速入口')
      }
      if (directEntry) {
        log('info', `直连失败 ${domain}（${directResult.reason}），回退代理节点优化`)
        demoteDirectEntry(domain, entry)
      } else {
        log('debug', `直连不可用 ${domain}（${directResult.reason}），进入代理节点优化`)
      }
    } else if (directEntry) {
      log('info', `直连入口未就绪，${domain} 回退代理节点优化`)
      demoteDirectEntry(domain, entry)
    }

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
    if (!healthGate && candidates.some((node) => state.nodeHealth[node])) {
      healthFallback = true
    }
    // 健康门控只影响探测顺序，不作为可用性硬过滤：全候选都要做状态探测
    const ordered = healthGate
      ? [...candidates].sort(
          (a, b) => (healthGate.has(b) ? 1 : 0) - (healthGate.has(a) ? 1 : 0),
        )
      : candidates.slice()
    let probeCandidates = ordered
    if (
      entry.origin === 'resource' &&
      ordered.length > settings.resourceProbeCandidates
    ) {
      const keep = new Set()
      if (incumbent) keep.add(incumbent)
      for (const row of (previous?.feasible || []).slice(0, 6)) {
        const node = typeof row === 'string' ? row : row?.node
        if (node) keep.add(node)
      }
      for (const node of ordered) {
        if (keep.size >= settings.resourceProbeCandidates) break
        keep.add(node)
      }
      probeCandidates = ordered.filter((node) => keep.has(node)).slice(0, settings.resourceProbeCandidates)
    }

    const evidence = { ...(previous?.nodeAvailability || {}) }
    let probeRows = []
    let latencyRows = []
    let qualityMap = new Map()
    try {
      probeRows = await runAvailabilityProbe(
        probeCandidates,
        testUrl,
        settings,
        evidence,
        test.kind === 'real' ? 'real_path_probe' : 'root_probe',
      )
      // 主文档根路径全部 400/404 时，用扩展提供的真实资源路径再测一轮
      if (test.kind === 'root' && probeRows.length && !runtime.stopRequested) {
        const pathProblems = probeRows.every((row) =>
          ['probe_path_invalid', 'not_found', 'ambiguous', 'auth_required'].includes(
            row.failureClass,
          ),
        )
        if (pathProblems) {
          const real = resolveTestUrl(domain, entry, settings, 2)
          if (real.kind === 'real') {
            const realRows = await runAvailabilityProbe(
              probeCandidates,
              real.url,
              settings,
              evidence,
              'real_path_probe',
            )
            if (realRows.length && realRows.every((row) => row.failureClass === 'probe_path_invalid')) {
              entry.probeUrlFailStreak = Number(entry.probeUrlFailStreak || 0) + 1
              entry.probeUrlInvalidAt = Date.now()
              if (entry.probeUrlFailStreak >= 2) {
                entry.probeUrl = ''
                entry.probeUrlAt = 0
              }
            }
            const signal = realRows.some((row) =>
              ['ok', 'blocked', 'ambiguous', 'auth_required'].includes(row.failureClass),
            )
            if (signal) {
              test = real
              testUrl = real.url
              entry.testUrl = testUrl
              entry.testUrlKind = 'real'
              probeRows = realRows
              entry.rootPathInvalidUntil = Date.now() + 24 * 60 * 60 * 1000
            }
          }
        }
      }
      if (test.kind === 'real') {
        if (probeRows.length && probeRows.every((row) => row.failureClass === 'probe_path_invalid')) {
          entry.probeUrlFailStreak = Number(entry.probeUrlFailStreak || 0) + 1
          entry.probeUrlInvalidAt = Date.now()
          if (entry.probeUrlFailStreak >= 2) {
            entry.probeUrl = ''
            entry.probeUrlAt = 0
          }
        } else if (probeRows.some((row) => ['ok', 'blocked'].includes(row.failureClass))) {
          entry.probeUrlFailStreak = 0
        }
      }
      const derived = latencyRowsFromProbe(probeRows)
      latencyRows = derived.rows
      if (derived.missing.length && !runtime.stopRequested) {
        latencyRows = latencyRows.concat(await runLatencyTests(derived.missing, testUrl, settings))
      }
      if (
        settings.metric !== 'Latency' &&
        !runtime.stopRequested &&
        (entry.origin !== 'resource' || settings.resourceQualityProbe)
      ) {
        qualityMap = await runQualityTests(
          domain,
          candidates,
          latencyRows,
          testUrl,
          settings,
          incumbent,
          evidence,
          previous?.feasible,
        )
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
          entry.chosen = null
          entry.verification = null
          entry.provisionalUntil = 0
          entry.expiresAt = 0
          entry.reason = '计算已取消，等待重新计算'
          removeMapping(domain)
          ensureFallbackFor(domain, entry.scope)
        }
      }
      return
    }

    // 计算期间扩展可能写入了新的 extension_real 证据：合并进来，避免被本轮快照覆盖
    const latestEvidence = state.domains[domain]?.nodeAvailability || {}
    const mergedEvidence = pruneEvidence(
      mergeEvidenceMaps(latestEvidence, evidence),
      candidates,
      Date.now(),
    )
    const rows = mergeRows(probeRows, latencyRows, qualityMap, settings.metric, {
      evidence: mergedEvidence,
    })
    const result = computeFeasible({
      rows,
      evidence: mergedEvidence,
      candidates,
      probeCandidates,
      metric: settings.metric,
      incumbent,
      previous: entry,
      realTtfb: entry.realTtfb,
      experienceWeight: settings.experienceWeight,
      testUrlKind: test.kind,
    })

    entry.nodeAvailability = mergedEvidence
    entry.results = rows.slice(0, DAO_MAX_RESULTS)
    if (result.best && !entry.results.some((row) => row.node === result.best.node)) {
      entry.results.unshift(result.best)
      if (entry.results.length > DAO_MAX_RESULTS) entry.results.pop()
    }
    entry.feasible = result.feasible.slice(0, DAO_MAX_FEASIBLE).map((row) => ({
      node: row.node,
      delay: row.delay ?? null,
      speedKbps: Number(row.speedKbps) || 0,
      sampleOk: !!row.sampleOk,
      at: Number(row.at) || Date.now(),
    }))
    entry.availability = result.counts
    entry.updatedAt = Date.now()
    entry.lastSeenAt = Date.now()
    entry.refreshing = false

    if (
      !result.best &&
      entry.origin === 'resource' &&
      (result.emptyReason === 'probe-path-invalid' || result.emptyReason === 'real-path-ambiguous')
    ) {
      // 资源域真实路径失效或被 WAF 拒绝：保留旧映射，等下次页面加载重新采样，不按“无可行节点”撤销
      entry.refreshing = false
      entry.status =
        entry.chosen && Number(entry.expiresAt) > Date.now() ? 'active' : 'stale'
      entry.unavailableReason = ''
      entry.reason =
        result.emptyReason === 'probe-path-invalid'
          ? '探测路径无效，保留旧映射并等待新的真实资源 URL'
          : '真实路径被站点/CDN 拒绝，保留旧映射并等待新的真实资源 URL'
      markResourceProbe(entry, settings, Math.min(settings.resourceProbeCooldownMs, 30 * 60 * 1000))
      scheduleSave()
      log('info', `保留 ${domain} 的旧映射：${entry.reason}`)
      return
    }

    if (!result.best) {
      entry.lastChosen = previous?.chosen || entry.chosen || entry.lastChosen || null
      entry.chosen = null
      entry.verification = null
      entry.provisionalUntil = 0
      entry.status = 'unavailable'
      entry.expiresAt = 0
      scheduleRetry(entry)
      entry.score = null
      entry.unavailableReason = result.emptyReason || 'insufficient-evidence'
      entry.reason = DAO_EMPTY_REASON_TEXT[entry.unavailableReason] || '无可行节点'
      removeMapping(domain)
      clearFallbackFor(domain)
      markResourceProbe(entry, settings, 0)
      evictDomains()
      log(
        'warn',
        `未固定 ${domain}：无可行节点（${entry.reason}；ok ${result.counts.ok}/${candidates.length}，blocked ${result.counts.blocked}，ambiguous ${result.counts.ambiguous}，unknown ${result.counts.unknown}）`,
      )
      scheduleSave()
      return
    }

    if (runtime.slots[result.best.node] === undefined) {
      if (entry.chosen) entry.lastChosen = entry.chosen
      entry.status = 'stale'
      entry.chosen = null
      entry.verification = null
      entry.provisionalUntil = 0
      entry.expiresAt = 0
      entry.reason = '选中的节点已不在当前配置中'
      removeMapping(domain)
      clearFallbackFor(domain)
      markResourceProbe(entry, settings, 0)
      log('warn', `计算完成但节点 ${result.best.node} 已不存在，丢弃 ${domain} 的结果`)
      scheduleSave()
      return
    }

    const verification = mergedEvidence[result.best.node]
    if (!verification || verification.class !== 'ok') {
      entry.lastChosen = previous?.chosen || entry.chosen || entry.lastChosen || null
      entry.chosen = null
      entry.verification = null
      entry.provisionalUntil = 0
      entry.status = 'unavailable'
      entry.expiresAt = 0
      scheduleRetry(entry)
      entry.unavailableReason = 'insufficient-evidence'
      entry.reason = DAO_EMPTY_REASON_TEXT[entry.unavailableReason]
      removeMapping(domain)
      clearFallbackFor(domain)
      markResourceProbe(entry, settings, 0)
      scheduleSave()
      return
    }

    entry.chosen = result.best.node
    entry.lastChosen = previous?.chosen || entry.lastChosen || null
    entry.verification = verification
    entry.provisionalUntil = 0
    entry.provisionalAt = 0
    entry.fallbackTag = ''
    entry.score = Number.isFinite(result.best.rankScore)
      ? result.best.rankScore
      : Number.isFinite(result.best.score)
        ? result.best.score
        : null
    entry.status = 'active'
    entry.expiresAt = Math.min(Date.now() + settings.ttlMs, Number(verification.expiresAt))
    entry.unavailableReason = ''
    entry.reason =
      (result.latencyFallback ? '无有效测速样本，已按证据/延迟回退到可行节点' : '') ||
      (result.kept ? '保持当前节点（挑战者优势不足）' : '') ||
      (healthFallback ? '健康探测整体失败，已回退为全量候选' : '')
    entry.failCount = 0
    entry.retryCount = 0
    applyMapping(domain, entry.chosen)
    markResourceProbe(entry, settings)
    evictDomains()

    const detail =
      settings.metric === 'Latency' || result.latencyFallback
        ? `延迟 ${result.best.delay ?? '-'}ms${result.latencyFallback ? '（延迟回退）' : ''}`
        : `速度 ${Number(result.best.speedKbps || 0).toFixed(1)}KB/s，延迟 ${result.best.delay ?? '-'}ms，评分 ${Number.isFinite(result.best.score) ? Number(result.best.score).toFixed(1) : '-'}`
    log(
      'info',
      `计算完成 ${domain} → ${entry.chosen}（${detail}${result.kept ? '，保持' : ''}；ok ${result.counts.ok}/${candidates.length}，blocked ${result.counts.blocked}，ambiguous ${result.counts.ambiguous}）`,
    )
    scheduleSave()
  }

  // ---------------------------------------------------------------------------
  // 资源域纳管：把页面真实资源域逐步转成可计算的条目
  // ---------------------------------------------------------------------------

  const resourcePortFromUrl = (raw) => {
    try {
      const url = new URL(String(raw || ''))
      if (url.port) return Number(url.port) || 443
      return url.protocol === 'http:' ? 80 : 443
    } catch {
      return 443
    }
  }

  const consumeResourceBudget = (settings, now) => {
    const budget =
      state.resourceBudget && typeof state.resourceBudget === 'object'
        ? state.resourceBudget
        : { hourStart: 0, onboarded: 0 }
    const hourStart = Math.floor(now / 3600000) * 3600000
    if (budget.hourStart !== hourStart) {
      budget.hourStart = hourStart
      budget.onboarded = 0
    }
    state.resourceBudget = budget
    if (budget.onboarded >= settings.resourceOnboardPerHour) return false
    const resourceCount = Object.values(state.domains).filter(
      (entry) => entry?.origin === 'resource',
    ).length
    if (resourceCount >= settings.resourceDomainMax) return false
    budget.onboarded += 1
    return true
  }

  /**
   * 只根据真实链路合成 scope；任何不确定情况都只记录 experience，不建条目。
   * 返回新 entry 或 null。
   */
  const onboardResourceHost = (host, info, route, settings, now = Date.now()) => {
    if (!settings.resourceDomains || !settings.realPathProbe) return null
    if (!host || isIgnorableHost(host)) return null
    if (state.domains[host]) return state.domains[host]
    if (state.overrides[host] === 'direct') return null
    if (!route || route.route !== 'proxy' || !route.chain) return null
    if (!['live', 'recent'].includes(String(route.source || ''))) return null
    if (route.network && route.network !== 'tcp' && !settings.includeUDP) return null
    const proxies = getProxies()
    if (!isLeafProxy(proxies[route.chain]) || runtime.slots[route.chain] === undefined) return null
    const port = Number(route.port) || resourcePortFromUrl(info?.sampleUrl)
    const conn = {
      metadata: {
        host,
        destinationPort: port,
        network: route.network || 'tcp',
      },
      chains: Array.isArray(route.chains) && route.chains.length ? route.chains : [route.chain],
      rule: String(route.rule || ''),
    }
    let analysis
    try {
      analysis = analyzeConnection(conn)
    } catch {
      analysis = null
    }
    if (!analysis || analysis.skip || !analysis.scope || !analysis.domain) {
      if (info?.hostExp) info.hostExp.unmanagedReason = analysis?.skip || 'resource-unmanaged'
      return null
    }
    if (!analysis.candidates.includes(route.chain)) {
      if (info?.hostExp) info.hostExp.unmanagedReason = 'resource-leaf-not-candidate'
      return null
    }
    const probeUrl = sanitizeProbeUrl(
      info?.sampleUrl,
      host,
      info?.sampleType,
      info?.sampleStatus,
    )
    if (!probeUrl) {
      // 没有可复测的真实资源路径时不占用预算和条目名额，等后续页面报告再试
      if (info?.hostExp) {
        info.hostExp.pendingOnboard = {
          priority: 3,
          reason: 'missing-probe-url',
          firstAt: Number(info.firstAt) || now,
          lastAt: now,
        }
      }
      return null
    }
    if (!consumeResourceBudget(settings, now)) {
      if (info?.hostExp) {
        info.hostExp.pendingOnboard = {
          priority: 3,
          reason: 'budget',
          firstAt: Number(info.firstAt) || now,
          lastAt: now,
        }
      }
      return null
    }
    const entry = {
      domain: host,
      origin: 'resource',
      status: 'stale',
      metric: settings.metric,
      createdAt: now,
      updatedAt: now,
      lastSeenAt: now,
      onboardedAt: now,
      scope: analysis.scope,
      candidates: analysis.candidates,
      fingerprint:
        analysis.scope.fingerprint || scopeFingerprint(analysis.scope, analysis.candidates),
      testUrl: '',
      testUrlKind: '',
      probeUrl,
      probeUrlAt: probeUrl ? now : 0,
      probeUrlStatus: Number(info?.sampleStatus) || 0,
      probeUrlFailStreak: 0,
      probeUrlInvalidAt: 0,
      rootPathInvalidUntil: 0,
      realTtfb: {},
      nodeAvailability: {},
      results: [],
      feasible: [],
      availability: null,
      lastChosen: null,
      chosen: null,
      verification: null,
      mode: 'proxy',
      refreshing: false,
      retryAt: 0,
      retryCount: 0,
      failCount: 0,
      unavailableReason: '',
      reason: '资源域待计算',
      nextProbeAt: 0,
    }
    state.domains[host] = entry
    // 报告到达时域名可能还没抢到纳管名额，真实 2xx 只留在 experience 里。
    // 纳管时立刻回填 extension_real 证据，再入队计算；否则探测被 CDN 拦截（如 470）
    // 会把已经在浏览器里正常工作的节点误判成「无可行节点」。
    const evidenceChain = String(info?.hostExp?.actualChain || route.chain || '')
    if (evidenceChain) {
      seedExperienceEvidence(
        host,
        state.domains[host] || entry,
        evidenceChain,
        info?.hostExp,
        settings,
        now,
      )
    }
    enqueue({
      domain: host,
      scope: entry.scope,
      force: true,
      priority: 1,
      noFallback: true,
      reason: 'resource-onboard',
    })
    scheduleSave()
    log('info', `纳管资源域 ${host}（${route.chain}，${analysis.candidates.length} 个候选）`)
    return entry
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

  const isNodeRule = (rule) => /rule_set=dao\d*-rs-\d+/.test(String(rule || ''))
  const isFallbackRule = (rule) => /rule_set=dao\d*-rs-fb-\d+/.test(String(rule || ''))
  const isDirectRule = (rule) => /rule_set=dao\d*-rs-direct/.test(String(rule || ''))
  const isOwnRule = (rule) => isNodeRule(rule) || isFallbackRule(rule) || isDirectRule(rule)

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

  /**
   * 可用性证据过期但仍在 ProvisionalTTL 宽限内时，把条目转为临时映射并保留 chosen。
   * 重复调用幂等：provisionalUntil 由「证据过期时间 + TTL」计算，不会不断延长。
   */
  const markProvisional = (domain, entry, now = Date.now(), candidates = null) => {
    if (!entry || typeof entry !== 'object') return false
    if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) return false
    const ttl = readConfig().provisionalTtlMs
    if (!(ttl > 0)) return false
    const node = entry.chosen || entry.lastChosen
    if (!node || runtime.slots[node] === undefined) return false
    // 必须看 chosen 的最新证据：若已被更新为 blocked/unknown，不能临时沿用。
    const evidence = entry.nodeAvailability?.[node]
    if (!evidence || evidence.class !== 'ok') return false
    const expiresAt = Number(evidence.expiresAt) || 0
    if (!expiresAt) return false
    const until = expiresAt + ttl
    if (now > until) return false
    if (Array.isArray(candidates)) {
      if (!candidates.includes(node)) return false
    } else if (Array.isArray(entry.candidates) && entry.candidates.length && !entry.candidates.includes(node)) {
      return false
    }
    entry.chosen = node
    entry.status = 'provisional'
    entry.verification = evidence
    entry.expiresAt = expiresAt
    entry.provisionalAt = Number(entry.provisionalAt) || now
    entry.provisionalUntil = until
    entry.retryAt = 0
    entry.unavailableReason = ''
    entry.reason = DAO_PROVISIONAL_REASON
    // 临时映射恢复后节点规则优先，先行条目必须移除，避免映射撤销后突然接管
    clearFallbackFor(domain)
    return true
  }

  /** 临时映射是否仍可用：TTL 未关闭、未超宽限、节点仍在当前闭包且指纹一致 */
  const provisionalStillValid = (domain, entry, now = Date.now()) => {
    if (!entry || entry.status !== 'provisional' || !entry.chosen) return false
    if (!(readConfig().provisionalTtlMs > 0)) return false
    if (now > (Number(entry.provisionalUntil) || 0)) return false
    // 尚未注入/内核未运行：runtime.slots 为空，无法判断节点是否仍存在，先保留临时映射；
    // 真正的结构校验由下次注入时的 validateCachedEntries 完成，避免 sweep 误批量清除。
    if (!runtime.injected || !Object.keys(runtime.slots).length) return true
    if (runtime.slots[entry.chosen] === undefined) return false
    const evidence = entry.nodeAvailability?.[entry.chosen]
    if (!evidence || evidence.class !== 'ok') return false
    const scope = entry.scope
    if (!scope?.outbound) return false
    const proxies = getProxies()
    // 内核刚启动时 proxies 可能尚未就绪：无法校验时先保留临时映射，避免误撤销
    if (!proxies || !Object.keys(proxies).length) return true
    const group = proxies[scope.outbound]
    if (!group || !Array.isArray(group.all)) return false
    const candidates = candidateTags(scope.outbound, proxies)
    if (!candidates.length || !candidates.includes(entry.chosen)) return false
    const fingerprint = scopeFingerprint(scope, candidates)
    if (entry.fingerprint && entry.fingerprint !== fingerprint) return false
    entry.candidates = candidates
    entry.fingerprint = fingerprint
    entry.verification = evidence
    entry.expiresAt = Number(evidence.expiresAt) || entry.expiresAt
    return true
  }

  /** 校验缓存条目的规则闭包是否仍然有效；返回 false 时条目已被置为 stale 或转临时映射 */
  const entryStillValid = (domain, entry, now) => {
    if (!entry || entry.status !== 'active' || !entry.chosen) return false
    // 直连条目由 directEvidence 判定，不依赖节点闭包
    if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) {
      const evidence = entry.directEvidence
      if (!evidence || evidence.class !== 'ok' || Number(evidence.expiresAt) <= now) return false
      entry.verification = evidence
      entry.expiresAt = Number(evidence.expiresAt)
      return true
    }
    // 以 chosen 的最新证据为准：后续扩展上报的真实资源结果会更新 nodeAvailability
    const chosenEvidence = entry.nodeAvailability?.[entry.chosen]
    if (!chosenEvidence || chosenEvidence.class !== 'ok' || Number(chosenEvidence.expiresAt) <= now) {
      // 证据过期不立刻撤销：宽限期内保留为临时映射，由调用方触发后台重算。
      // proxies 未就绪时 candidateTags 可能为空，此时不要把「无法校验」当成「不在闭包」。
      const candidates = entry.scope?.outbound ? candidateTags(entry.scope.outbound, getProxies()) : null
      const usableCandidates = candidates && candidates.length ? candidates : null
      if (chosenEvidence?.class === 'ok' && markProvisional(domain, entry, now, usableCandidates)) return false
      invalidateEntry(domain, entry, '选中节点没有新鲜的可用性证据')
      return false
    }
    entry.verification = chosenEvidence
    if (now - (entry.validatedAt || 0) < 30000) return true
    const proxies = getProxies()
    // 内核刚启动时 proxies 可能尚未就绪：先沿用映射，等下次连接再校验
    if (!proxies || !Object.keys(proxies).length) return true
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

  /**
   * 记录每个域名的最近真实链路。
   * 用于浏览器扩展「本页域名」总览：即使该域名未纳管、是 UDP/QUIC，
   * 或连接已经关闭，也能展示最近一次实际走的节点。
   */
  const recordActualRoute = (host, conn, now) => {
    const chains = Array.isArray(conn?.chains) ? conn.chains.filter(Boolean) : []
    const leaf = String(chains[0] || '')
    if (!leaf) return null
    const route = {
      route: leaf === 'direct' ? 'direct' : leaf === 'block' ? 'block' : leaf === 'dns' ? 'dns' : 'proxy',
      chain: leaf,
      chains: chains.slice(0, 10),
      rule: String(conn?.rule || ''),
      network: String(conn?.metadata?.network || 'tcp'),
      at: now,
    }
    // Map 保持插入顺序：先删后加，超出上限时淘汰最久未更新的域名
    runtime.recentRoutes.delete(host)
    runtime.recentRoutes.set(host, route)
    while (runtime.recentRoutes.size > DAO_RECENT_ROUTE_LIMIT) {
      const oldest = runtime.recentRoutes.keys().next().value
      if (oldest === undefined) break
      runtime.recentRoutes.delete(oldest)
    }
    const entry = state.domains[host]
    if (entry) {
      // 同一链路只刷新时间戳；链路变化时替换并保留完整 chains
      const prev = entry.lastRoute
      if (prev && prev.chain === route.chain && prev.rule === route.rule && prev.network === route.network) {
        prev.at = now
      } else {
        entry.lastRoute = route
      }
    }
    return route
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

        const host = normalizeHost(conn?.metadata?.host)
        if (!host || isIgnorableHost(host)) continue
        // 先记录真实链路：UDP/未纳管连接也要能在扩展里显示实际节点
        recordActualRoute(host, conn, now)
        if (!config.includeUDP && String(conn?.metadata?.network || 'tcp') !== 'tcp') continue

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

        // 临时映射：宽限期内继续沿用上次节点，同时触发一次后台重算
        if (entry && entry.status === 'provisional' && entry.chosen) {
          if (!provisionalStillValid(host, entry, now)) {
            invalidateEntry(host, entry, '临时映射已过期或已失效，等待重新计算')
            ensureFallbackFor(host, entry.scope)
            if (entry.refreshing || runtime.inflight.has(host)) continue
            entry.refreshing = true
            enqueue({ domain: host, scope: entry.scope, force: false, reason: 'provisional-expired' })
            continue
          }
          if (isNodeRule(conn.rule)) {
            entry.appliedAt = entry.appliedAt || now
            entry.observedNode = conn.chains?.[0] || entry.observedNode
          }
          if (entry.refreshing && !hasRefreshJob(host)) entry.refreshing = false
          if (entry.refreshing || runtime.inflight.has(host)) continue
          entry.refreshing = true
          enqueue({ domain: host, scope: entry.scope, force: false, reason: 'provisional' })
          continue
        }

        // 直连映射：连接会命中插件自己的 direct 规则；TTL 到期时后台重探测，期间继续直连。
        if (
          entry &&
          entry.status === 'active' &&
          (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND)
        ) {
          // 浏览器菜单强制直连：保持直连并续期
          const override = state.overrides[host]
          const expBlocked = Number(state.experience[host]?.blockDirectUntil) > now
          if (override === 'direct') {
            entry.mode = 'direct'
            entry.chosen = DAO_DIRECT_OUTBOUND
            entry.status = 'active'
            entry.directEvidence = manualDirectEvidence(now, config)
            entry.verification = entry.directEvidence
            entry.expiresAt = entry.directEvidence.expiresAt
            continue
          }
          // 浏览器菜单强制代理/实际体验慢：立即撤销直连，走原路由后重新计算代理节点
          if (override === 'proxy' || expBlocked) {
            invalidateEntry(
              host,
              entry,
              override === 'proxy' ? '手动代理（浏览器菜单）' : '实际体验慢，暂停直连',
            )
            if (entry.scope?.outbound) ensureFallbackFor(host, entry.scope)
            continue
          }
          // 直连规则未注入/功能已关闭：直连映射在当前内核里并不生效，立即退回代理优化
          if (!config.directFirst || !runtime.directInjected) {
            invalidateEntry(
              host,
              entry,
              config.directFirst ? '直连规则未注入，等待重新计算' : '直连优先已关闭，等待重新计算',
            )
            if (entry.scope?.outbound) ensureFallbackFor(host, entry.scope)
            continue
          }
          const evidence = entry.directEvidence
          const fresh =
            !!evidence &&
            evidence.class === 'ok' &&
            Number(evidence.expiresAt) > now &&
            now < entry.expiresAt
          if (fresh) {
            if (isDirectRule(conn.rule)) {
              entry.appliedAt = entry.appliedAt || now
              entry.observedNode = DAO_DIRECT_OUTBOUND
            }
            continue
          }
          // 直连用户名不可用（407/旧内核）：无法重探测，撤销后回到代理优化
          if (!runtime.directUserAvailable) {
            invalidateEntry(host, entry, '直连探测入口未就绪，等待重新计算')
            if (entry.scope?.outbound) ensureFallbackFor(host, entry.scope)
            continue
          }
          if (entry.refreshing && !hasRefreshJob(host)) entry.refreshing = false
          if (entry.refreshing || runtime.inflight.has(host)) continue
          if (runtime.queue.some((item) => item.domain === host)) continue
          entry.refreshing = true
          enqueue({ domain: host, scope: entry.scope, force: false, reason: 'direct-ttl' })
          continue
        }

        if (entry && entry.status === 'active' && entry.chosen) {
          const fresh = now < entry.expiresAt
          if (fresh && entry.metric === config.metric && entryStillValid(host, entry, now)) {
            if (isNodeRule(conn.rule)) {
              entry.appliedAt = entry.appliedAt || now
              entry.observedNode = conn.chains?.[0] || entry.observedNode
            }
            continue
          }
          // entryStillValid 可能已把过期证据转成临时映射：此时保留映射，继续走下面的刷新逻辑。
          if (entry.status === 'provisional') {
            if (entry.refreshing && !hasRefreshJob(host)) entry.refreshing = false
            if (entry.refreshing || runtime.inflight.has(host)) continue
            entry.refreshing = true
            enqueue({ domain: host, scope: entry.scope, force: false, reason: 'provisional' })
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

        if (entry && !entry.scopeInvalid && entry.status === 'pending') {
          ensureFallbackFor(host, entry.scope)
          // 队列被清空（切指标/停止）后可能留下没有任务的 pending：下一次连接时自愈
          if (hasRefreshJob(host)) continue
          if (!entry.scope?.outbound) continue
          // 不预置 refreshing：computeJob 顶部的 pending+refreshing 守卫会直接返回
          enqueue({ domain: host, scope: entry.scope, force: false, reason: 'pending-resume' })
          continue
        }
        if (entry && !entry.scopeInvalid && (entry.status === 'failed' || entry.status === 'unavailable')) {
          // failed 仍没有可信结果，先走先行出站；unavailable 已算出无可行节点，按契约回退原链路。
          if (entry.status === 'failed') ensureFallbackFor(host, entry.scope)
          else clearFallbackFor(host)
          if (now < (entry.retryAt || 0)) continue
          if (entry.refreshing || runtime.inflight.has(host)) continue
          if (runtime.queue.some((item) => item.domain === host)) continue
          entry.refreshing = true
          enqueue({
            domain: host,
            scope: entry.scope,
            force: true,
            reason: entry.status === 'unavailable' ? 'retry-unavailable' : 'retry',
          })
          continue
        }

        // 先行规则命中但没有可信原链路：不能把 urltest 组当成新的规则目标去分析。
        // 同时把域名移出先行列表，让下一次连接回到原路由重新分析，避免永久卡在先行规则里。
        if (
          isFallbackRule(conn.rule) &&
          (!entry || entry.scopeInvalid || !entry.scope?.outbound)
        ) {
          clearFallbackFor(host)
          logSkip(host, 'fallback-rule', { rule: conn.rule })
          continue
        }

        // 连接命中的是插件自己的规则：用缓存中的原链路重算；旧 scope 已失效时必须重新分析
        if (entry && !entry.scopeInvalid && isOwnRule(conn.rule) && entry.scope?.outbound) {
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
        // 新链路来自当前规则，之前的 scope 失效标记可以清除
        if (state.domains[host]) state.domains[host].scopeInvalid = false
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

    // 已有资源域的真实证据回填：报告到达时可能没抢到纳管名额，或条目由长尾纳管后
    // 还没等到下一次报告；把 experience 里仍然新鲜的真实 2xx 补写成 extension_real 证据。
    if (settings.experienceRealEvidence) {
      let seeded = 0
      const seedLimit = Math.max(1, Math.min(8, settings.resourceOnboardPerReport || 8))
      for (const [host, exp] of Object.entries(state.experience || {})) {
        if (seeded >= seedLimit) break
        if (!exp || typeof exp !== 'object' || !exp.resource) continue
        const entry = state.domains[host]
        if (!entry?.scope?.outbound || entry.scopeInvalid) continue
        if (!['stale', 'pending', 'unavailable', 'failed'].includes(entry.status)) continue
        // 条目可能先由连接创建（origin 未定），随后体验上报才把它标成资源域；
        // 不补标记的话 compute 会一直用根路径探测，CDN 对根路径一律 403/470，永远判不出可用节点。
        if (entry.origin !== 'main') entry.origin = 'resource'
        if (settings.realPathProbe) {
          const probe = sanitizeProbeUrl(exp.sampleUrl, host, exp.sampleType, exp.sampleStatus)
          if (probe) {
            const changed = probe !== entry.probeUrl
            entry.probeUrl = probe
            entry.probeUrlAt = now
            entry.probeUrlStatus = Number(exp.sampleStatus) || 0
            if (changed) {
              entry.probeUrlFailStreak = 0
              entry.probeUrlInvalidAt = 0
              entry.nextProbeAt = 0
              entry.retryAt = 0
            }
          }
        }
        // 资源域没有真实资源 URL 时 computeJob 只会空跑，不能每轮重置退避、占用探测配额
        if (entry.origin === 'resource' && !entry.probeUrl) continue
        const chain = String(exp.actualChain || '')
        if (!chain) continue
        const applied = seedExperienceEvidence(host, entry, chain, exp, settings, now)
        if (!applied) continue
        seeded++
        // unavailable 由 applyExtensionEvidence 自己入队；其余状态在这里补一次重算
        if (
          entry.status !== 'unavailable' &&
          !entry.refreshing &&
          !runtime.inflight.has(host) &&
          !runtime.queue.some((item) => item.domain === host)
        ) {
          entry.refreshing = true
          enqueue({ domain: host, scope: entry.scope, force: true, reason: 'experience-evidence' })
        }
      }
      if (seeded) log('debug', `周期检查：回填 ${seeded} 个资源域的真实证据`)
    }

    let queued = 0
    const refreshList = []
    const proxies = getProxies()
    for (const [domain, entry] of Object.entries(state.domains)) {
      if (!entry) continue
      if (entry.refreshing && !hasRefreshJob(domain)) entry.refreshing = false
      if (entry.status === 'pending') {
        if (now - (entry.updatedAt || 0) > 10 * 60 * 1000) {
          const candidates =
            entry.scope?.outbound ? candidateTags(entry.scope.outbound, proxies) : entry.candidates
          const usableCandidates = candidates && candidates.length ? candidates : null
          entry.refreshing = false
          if (!markProvisional(domain, entry, now, usableCandidates)) {
            entry.status = 'stale'
            entry.chosen = null
            entry.verification = null
            entry.provisionalUntil = 0
            entry.expiresAt = 0
            entry.reason = '计算超时，等待重新计算'
            removeMapping(domain)
            ensureFallbackFor(domain, entry.scope)
          } else {
            // pending 条目此前没有节点映射；转为临时映射后必须补写 rs-*
            applyMapping(domain, entry.chosen)
          }
        }
        continue
      }
      if (entry.status === 'provisional' && entry.chosen) {
        if (!provisionalStillValid(domain, entry, now)) {
          invalidateEntry(domain, entry, '临时映射已过期或已失效，等待重新计算')
          ensureFallbackFor(domain, entry.scope)
          continue
        }
        if (entry.refreshing || runtime.inflight.has(domain)) continue
        if (runtime.queue.some((item) => item.domain === domain)) continue
        refreshList.push({ domain, entry, force: false, reason: 'provisional' })
        continue
      }
      // 直连条目：TTL 到期后后台重探测；期间继续沿用直连映射。
      if (entry.status === 'active' && (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND)) {
        const override = state.overrides[domain]
        const expBlocked = Number(state.experience[domain]?.blockDirectUntil) > now
        if (override === 'direct') {
          entry.mode = 'direct'
          entry.chosen = DAO_DIRECT_OUTBOUND
          entry.status = 'active'
          entry.directEvidence = manualDirectEvidence(now, settings)
          entry.verification = entry.directEvidence
          entry.expiresAt = entry.directEvidence.expiresAt
          entry.provisionalUntil = 0
          entry.provisionalAt = 0
          entry.retryAt = 0
          entry.unavailableReason = ''
          continue
        }
        if (override === 'proxy' || expBlocked) {
          invalidateEntry(
            domain,
            entry,
            override === 'proxy' ? '手动代理（浏览器菜单）' : '实际体验慢，暂停直连',
          )
          if (entry.scope?.outbound) ensureFallbackFor(domain, entry.scope)
          continue
        }
        if (!settings.directFirst || !runtime.directInjected) {
          invalidateEntry(
            domain,
            entry,
            settings.directFirst ? '直连规则未注入，等待重新计算' : '直连优先已关闭，等待重新计算',
          )
          if (entry.scope?.outbound) ensureFallbackFor(domain, entry.scope)
          continue
        }
        const evidence = entry.directEvidence
        const fresh =
          !!evidence &&
          evidence.class === 'ok' &&
          Number(evidence.expiresAt) > now &&
          now < entry.expiresAt
        if (fresh) {
          entry.verification = evidence
          continue
        }
        if (!runtime.directUserAvailable) {
          invalidateEntry(domain, entry, '直连探测入口未就绪，等待重新计算')
          if (entry.scope?.outbound) ensureFallbackFor(domain, entry.scope)
          continue
        }
        if (entry.refreshing || runtime.inflight.has(domain)) continue
        if (runtime.queue.some((item) => item.domain === domain)) continue
        refreshList.push({ domain, entry, force: false, reason: 'direct-ttl' })
        continue
      }

      if (entry.status === 'active' && entry.chosen) {
        const chosenEvidence = entry.nodeAvailability?.[entry.chosen]
        const verificationExpired =
          !chosenEvidence ||
          chosenEvidence.class !== 'ok' ||
          Number(chosenEvidence.expiresAt) <= now
        if (!verificationExpired) entry.verification = chosenEvidence
        if (!verificationExpired && now < entry.expiresAt && entry.metric === settings.metric) continue
        if (entry.refreshing || runtime.inflight.has(domain)) continue
        if (runtime.queue.some((item) => item.domain === domain)) continue
        if (verificationExpired) {
          const candidates = entry.scope?.outbound ? candidateTags(entry.scope.outbound, proxies) : null
          const usableCandidates = candidates && candidates.length ? candidates : null
          if (!markProvisional(domain, entry, now, usableCandidates)) {
            entry.status = 'stale'
            entry.chosen = null
            entry.verification = null
            entry.provisionalUntil = 0
            entry.expiresAt = 0
            entry.reason = '可用性证据已过期，等待重新计算'
            removeMapping(domain)
            ensureFallbackFor(domain, entry.scope)
          }
        }
        refreshList.push({ domain, entry, force: false, reason: 'sweep' })
        continue
      }
      if (entry.status === 'failed' && (entry.retryAt || 0) <= now && entry.scope?.outbound) {
        if (entry.scopeInvalid) continue
        if (entry.refreshing || runtime.inflight.has(domain)) continue
        refreshList.push({ domain, entry, force: true, reason: 'retry' })
        continue
      }
      if (entry.status === 'unavailable' && (entry.retryAt || 0) <= now && entry.scope?.outbound) {
        if (entry.scopeInvalid) continue
        if (entry.refreshing || runtime.inflight.has(domain)) continue
        refreshList.push({ domain, entry, force: true, reason: 'retry-unavailable' })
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

    // 资源域长尾：把因每页/每小时预算被延后的 host 继续纳管
    if (settings.resourceDomains) {
      let onboarded = 0
      for (const [host, exp] of Object.entries(state.experience || {})) {
        if (onboarded >= settings.resourceOnboardPerReport) break
        if (!exp || typeof exp !== 'object' || !exp.resource) continue
        if (state.domains[host]) continue
        const route = actualRouteFor(host, {})
        if (!route || !['live', 'recent'].includes(String(route.source || ''))) continue
        const entry = onboardResourceHost(
          host,
          {
            sampleUrl: exp.sampleUrl,
            sampleType: exp.sampleType,
            sampleStatus: exp.sampleStatus,
            count: exp.resourceCount,
            bytes: exp.resourceBytes,
            maxTtfb: exp.ttfbMs,
            maxMs: exp.loadMs,
            firstAt: exp.at,
            hostExp: exp,
          },
          route,
          settings,
          now,
        )
        if (entry) {
          delete exp.pendingOnboard
          onboarded++
        }
      }
      if (onboarded) log('debug', `周期检查：继续纳管 ${onboarded} 个资源域`)
    }

    // 节点健康/熔断记录只保留当前配置内节点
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
        if (isInfoNode(String(outbound.tag))) return false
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
    const wasDirect = entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND
    if (entry.chosen) entry.lastChosen = entry.chosen
    if (wasDirect) {
      entry.mode = 'proxy'
      entry.directEvidence = null
    }
    if (entry.lastChosen === DAO_DIRECT_OUTBOUND) entry.lastChosen = null
    entry.status = 'stale'
    entry.chosen = null
    entry.verification = null
    entry.provisionalUntil = 0
    entry.expiresAt = 0
    entry.refreshing = false
    entry.reason = reason
    removeMapping(domain)
    clearFallbackFor(domain)
    if (wasDirect) closeDomainConnectionsSoon(domain)
  }

  /** 直连规则集不可用时，把所有直连条目退回代理优化 */
  const invalidateDirectEntries = (reason) => {
    let count = 0
    for (const [domain, entry] of Object.entries(state.domains)) {
      if (!entry) continue
      if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) {
        invalidateEntry(domain, entry, reason)
        count++
      }
    }
    runtime.directDomains = []
    return count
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

  /**
   * 注入前校验缓存条目：节点存在、规则目标存在、闭包含选中节点、指纹一致。
   * 证据过期但仍在 ProvisionalTTL 宽限内时转为临时映射并保留 chosen；
   * 允许清单内的 stale 条目可按 lastChosen 复活为临时映射。
   */
  const validateCachedEntries = (config, options = {}) => {
    const dropped = []
    let provisional = 0
    const now = Date.now()
    const settings = readConfig()
    const metric = settings.metric
    const leaves = new Set(collectConfigLeaves(config))
    const groups = buildConfigGroupMap(config)
    const directAvailable =
      options.directAvailable !== undefined ? !!options.directAvailable : settings.directFirst
    for (const [domain, entry] of Object.entries(state.domains)) {
      if (!entry) continue
      // 直连条目：不依赖代理节点闭包，只校验直连证据与规则是否仍然适用
      if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) {
        if (entry.status !== 'active' && entry.status !== 'provisional') continue
        const fail = (reason) => {
          invalidateEntry(domain, entry, reason)
          dropped.push(domain)
        }
        const override = state.overrides[domain]
        const expBlocked = Number(state.experience[domain]?.blockDirectUntil) > now
        if (override === 'proxy' || expBlocked) {
          fail(override === 'proxy' ? '手动代理（浏览器菜单）' : '实际体验慢，暂停直连')
          continue
        }
        if (override === 'direct') {
          entry.mode = 'direct'
          entry.chosen = DAO_DIRECT_OUTBOUND
          entry.status = 'active'
          entry.directEvidence = manualDirectEvidence(now, settings)
          entry.verification = entry.directEvidence
          entry.expiresAt = entry.directEvidence.expiresAt
          entry.provisionalUntil = 0
          entry.provisionalAt = 0
          entry.retryAt = 0
          entry.unavailableReason = ''
          continue
        }
        if (!directAvailable) {
          fail('直连优先已关闭，等待重新计算')
          continue
        }
        if (entry.scopeInvalid) {
          fail('路由规则已变化，等待重新访问')
          continue
        }
        const evidence = entry.directEvidence
        const evidenceExpires = Number(evidence?.expiresAt) || 0
        const grace = settings.provisionalTtlMs
        if (!evidence || evidence.class !== 'ok') {
          fail('直连证据缺失')
          continue
        }
        if (evidenceExpires <= now && !(grace > 0 && evidenceExpires + grace > now)) {
          fail('直连证据已过期')
          continue
        }
        const scope = entry.scope || {}
        if (scope.kind === 'final' && config.route?.final !== scope.outbound) {
          fail('兜底出站已变化')
          continue
        }
        entry.mode = 'direct'
        entry.chosen = DAO_DIRECT_OUTBOUND
        entry.status = 'active'
        entry.verification = evidence
        entry.expiresAt = evidenceExpires
        entry.provisionalUntil = 0
        entry.provisionalAt = 0
        entry.retryAt = 0
        entry.unavailableReason = ''
        if (evidenceExpires <= now) {
          entry.reason = '直连证据已过期，宽限期内继续直连并在后台重探测'
        }
        continue
      }
      const eligible =
        entry.status === 'active' ||
        entry.status === 'provisional' ||
        (entry.status === 'stale' &&
          DAO_PROVISIONAL_RESURRECT_REASONS.has(String(entry.reason || '')))
      const node = entry.chosen || entry.lastChosen
      if (!eligible || !node) continue
      if (entry.scopeInvalid) {
        invalidateEntry(domain, entry, '路由规则已变化，等待重新访问')
        dropped.push(domain)
        continue
      }
      if (entry.metric !== metric) {
        invalidateEntry(domain, entry, '最优类型已变化，等待重新计算')
        dropped.push(domain)
        continue
      }
      if (!leaves.has(node)) {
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
      if (!candidates.includes(node)) {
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
      entry.chosen = node

      const evidence = entry.nodeAvailability?.[node]
      const fresh = !!evidence && evidence.class === 'ok' && Number(evidence.expiresAt) > now
      if (fresh) {
        entry.verification = evidence
        if (entry.status !== 'active') {
          entry.status = 'active'
          entry.expiresAt = Math.min(now + settings.ttlMs, Number(evidence.expiresAt))
          entry.provisionalUntil = 0
          entry.provisionalAt = 0
          entry.reason = '可用性证据仍然有效，已恢复映射'
        }
        entry.retryAt = 0
      } else if (markProvisional(domain, entry, now, candidates)) {
        provisional++
      } else {
        invalidateEntry(domain, entry, '选中节点没有新鲜的可用性证据')
        dropped.push(domain)
      }
    }
    return { dropped, provisional }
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
      runtime.fallbackSlots = {}
      runtime.fallbackNodes = {}
      runtime.fallbackDomains = {}
      runtime.lastFallbackWritten = {}
      runtime.fallbackWriteDirty.clear()
      if (runtime.fallbackWriteTimer) clearTimeout(runtime.fallbackWriteTimer)
      runtime.fallbackWriteTimer = 0
      runtime.fallbackInjected = false
      runtime.directDomains = []
      runtime.lastDirectWritten = ''
      runtime.directWriteDirty = false
      if (runtime.directWriteTimer) clearTimeout(runtime.directWriteTimer)
      runtime.directWriteTimer = 0
      runtime.directInjected = false
      runtime.directUser = ''
      runtime.directUserAvailable = false
      leaves.forEach((tag, index) => {
        runtime.slots[tag] = index
        runtime.slotNodes[index] = tag
        runtime.slotDomains[index] = []
      })

      // 先行出站候选：配置里存在可用叶子的 urltest 组，每个组一个待定规则集
      const groups = buildConfigGroupMap(config)
      const leafSet = new Set(leaves)
      const fallbackOutbounds = settings.urltestFallback
        ? (config.outbounds || []).filter((outbound) => {
            if (!outbound || !outbound.tag) return false
            if (String(outbound.type || '').toLowerCase() !== 'urltest') return false
            if (isExcludedNode(String(outbound.tag))) return false
            return resolveClosure(String(outbound.tag), groups).some((tag) => leafSet.has(tag))
          })
        : []
      fallbackOutbounds.forEach((outbound, index) => {
        runtime.fallbackSlots[outbound.tag] = index
        runtime.fallbackNodes[index] = outbound.tag
        runtime.fallbackDomains[index] = []
      })

      // 路由规则任何变化都可能让“域名 → 目标组”失效：只比较候选闭包指纹
      // 无法发现某个域名被改到直连或另一个组。这里用原始规则做整体指纹。
      const routeHash = hashString(JSON.stringify(config.route.rules || []))
      if (state.routeHash && state.routeHash !== routeHash) {
        let changed = 0
        for (const [domain, entry] of Object.entries(state.domains)) {
          if (!entry) continue
          // 规则变化后旧 scope 不再可信：禁止复活与先行，等下一次访问按新规则分析
          entry.scopeInvalid = true
          if ((entry.status === 'active' || entry.status === 'provisional') && entry.chosen) {
            invalidateEntry(domain, entry, DAO_SKIP_TEXT['rule-changed'])
            changed++
          }
        }
        if (changed) log('warn', `路由规则已变化，已失效 ${changed} 个域名缓存，等待重新访问`)
      }
      state.routeHash = routeHash

      const { dropped, provisional } = validateCachedEntries(config, {
        directAvailable: settings.directFirst,
      })
      if (dropped.length) {
        log('warn', `配置变化，已失效 ${dropped.length} 个域名缓存`, dropped.slice(0, 20))
      }
      if (provisional) {
        log('info', `${provisional} 个域名转为临时映射（沿用上次选中节点，宽限期内后台刷新）`)
      }

      for (const [domain, entry] of Object.entries(state.domains)) {
        if (!entry || !entry.chosen) continue
        if (entry.status !== 'active' && entry.status !== 'provisional') continue
        if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) {
          if (settings.directFirst) runtime.directDomains.push(domain)
          continue
        }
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

      // 直连规则集：与节点规则集同时写好；写失败则本次不注入直连规则
      if (settings.directFirst) {
        runtime.directUser = directTestUser()
        runtime.directInjected = true
        const directFileOk = await writeDirectFile(true)
        if (!directFileOk) {
          runtime.directInjected = false
          invalidateDirectEntries('直连规则集写入失败，等待重新计算')
          log('warn', '直连规则集写入失败，本次不注入直连规则')
        }
      } else {
        runtime.directInjected = false
        runtime.directDomains = []
      }
      if (runtime.directInjected) {
        const existingDirect = (config.outbounds || []).find(
          (outbound) => outbound && outbound.tag === DAO_DIRECT_OUTBOUND,
        )
        if (!existingDirect) {
          config.outbounds.push({ type: 'direct', tag: DAO_DIRECT_OUTBOUND })
        } else if (String(existingDirect.type || '').toLowerCase() !== 'direct') {
          runtime.directInjected = false
          invalidateDirectEntries('配置中的 direct 出站不是直连类型，等待重新计算')
          log('warn', '配置中的 direct 出站不是直连类型，本次不注入直连规则')
        }
      }

      // 先行规则集：先按 state 重建列表，再写文件；写失败的槽位不注入该条规则
      runtime.fallbackInjected = Object.keys(runtime.fallbackNodes).length > 0
      if (runtime.fallbackInjected) {
        rebuildFallbackMappings({ groups, proxies: getProxies() })
      }
      const fallbackFileOk = {}
      for (const slot of Object.keys(runtime.fallbackNodes)) {
        fallbackFileOk[slot] = await writeFallbackFile(Number(slot), true)
      }
      const okFallbackSlots = Object.keys(runtime.fallbackNodes).filter((slot) => fallbackFileOk[slot])
      for (const slot of Object.keys(runtime.fallbackNodes)) {
        if (fallbackFileOk[slot]) continue
        const tag = runtime.fallbackNodes[slot]
        delete runtime.fallbackSlots[tag]
        delete runtime.fallbackNodes[slot]
        runtime.fallbackDomains[slot] = []
      }
      runtime.fallbackInjected = okFallbackSlots.length > 0
      if (!runtime.fallbackInjected) {
        for (const entry of Object.values(state.domains)) {
          if (entry && entry.fallbackTag) entry.fallbackTag = ''
        }
      }

      // 单测速入口：一个 mixed 入站 + 每节点一个用户名，避免几十个端口和入站
      const usedPorts = collectUsedPorts(config)
      const testPort = await pickFreePort(settings.testPort, usedPorts)
      runtime.testPort = testPort
      runtime.authPass = `dao-${hashString(Plugin.id + ':test:v2')}`
      runtime.requireAuth = true
      runtime.testInboundTag = `${runtime.prefix}-test-in`
      const testUsers = Object.keys(runtime.slotNodes).map((slot) => ({
        username: `${runtime.prefix}u${slot}`,
        password: runtime.authPass,
      }))
      if (runtime.directInjected) {
        testUsers.push({ username: runtime.directUser, password: runtime.authPass })
        runtime.directUserAvailable = true
      } else {
        runtime.directUserAvailable = false
      }
      config.inbounds.push({
        type: 'mixed',
        tag: runtime.testInboundTag,
        listen: '127.0.0.1',
        listen_port: testPort,
        users: testUsers,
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
      for (const slot of okFallbackSlots) {
        config.route.rule_set.push({
          tag: `${runtime.prefix}-rs-fb-${slot}`,
          type: 'local',
          format: 'source',
          path: await Plugins.AbsolutePath(fallbackFilePath(Number(slot))),
        })
      }
      if (runtime.directInjected) {
        config.route.rule_set.push({
          tag: `${runtime.prefix}${DAO_DIRECT_RULESET_SUFFIX}`,
          type: 'local',
          format: 'source',
          path: await Plugins.AbsolutePath(directFilePath()),
        })
      }

      // 测速路由：auth_user 直接指向节点，必须位于所有业务规则之前
      const testRules = Object.keys(runtime.slotNodes).map((slot) => ({
        action: 'route',
        auth_user: `${runtime.prefix}u${slot}`,
        outbound: runtime.slotNodes[slot],
      }))
      if (runtime.directInjected) {
        // 直连探测用户名固定走内置 direct，绕过所有业务分流
        testRules.unshift({
          action: 'route',
          auth_user: runtime.directUser,
          outbound: DAO_DIRECT_OUTBOUND,
        })
      }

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

      // 直连路由：排在节点规则之前，直连判定优先于代理节点映射
      const directRules = []
      if (runtime.directInjected) {
        const rule = {
          action: 'route',
          clash_mode: 'rule',
          rule_set: [`${runtime.prefix}${DAO_DIRECT_RULESET_SUFFIX}`],
          outbound: DAO_DIRECT_OUTBOUND,
        }
        if (!settings.includeUDP) rule.network = 'tcp'
        directRules.push(rule)
      }

      // 先行路由：尚未算出结果的域名先走规则目标闭包里的 urltest 子组；排在节点规则之后
      const fallbackRules = okFallbackSlots.map((slot) => {
        const rule = {
          action: 'route',
          clash_mode: 'rule',
          rule_set: [`${runtime.prefix}-rs-fb-${slot}`],
          outbound: runtime.fallbackNodes[slot],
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
        ...directRules,
        ...nodeRules,
        ...fallbackRules,
        ...originalRules.slice(insertIndex),
      ]

      runtime.injected = true
      runtime.injectedAt = Date.now()
      runtime.lastInjectionError = ''
      log(
        'info',
        `已注入：${leaves.length} 个节点，${okSlots.length} 个本地规则集${okFallbackSlots.length ? ` + ${okFallbackSlots.length} 个先行规则集` : ''}${runtime.directInjected ? ' + 1 个直连规则集' : ''}，测速入口 127.0.0.1:${testPort}（${runtime.slotDomains ? Object.values(runtime.slotDomains).reduce((n, list) => n + list.length, 0) : 0} 个域名映射，${runtime.directDomains.length} 个直连域名，${runtime.fallbackDomains ? Object.values(runtime.fallbackDomains).reduce((n, list) => n + list.length, 0) : 0} 个先行域名）`,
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
      const config = JSON.parse(text)
      const rules = Array.isArray(config?.route?.rules) ? config.route.rules : []
      const testInbound = (config?.inbounds || []).find((item) =>
        /^dao\d*-test-in$/.test(String(item?.tag || '')),
      )
      if (!testInbound) return false
      if (!readConfig().directFirst) return true
      // 直连优先开启时，旧内核缺少直连用户名/直连 auth 路由/直连规则集都算未注入，需要重启内核补齐。
      // 必须同时校验 auth_user → direct 的测速路由，否则直连探测会被普通分流接管，可能把代理响应误判为直连。
      const prefix = String(testInbound.tag).replace(/-test-in$/, '')
      const directUser = (Array.isArray(testInbound.users) ? testInbound.users : []).find((user) =>
        /^dao\d*ud$/.test(String(user?.username || '')),
      )
      if (!directUser) return false
      const directTag = `${prefix}${DAO_DIRECT_RULESET_SUFFIX}`
      const hasDirectAuth = rules.some(
        (rule) => rule && rule.auth_user === directUser.username && rule.outbound === DAO_DIRECT_OUTBOUND,
      )
      const hasDirectRule = rules.some(
        (rule) =>
          rule &&
          Array.isArray(rule.rule_set) &&
          rule.rule_set.length === 1 &&
          String(rule.rule_set[0]) === directTag &&
          rule.outbound === DAO_DIRECT_OUTBOUND,
      )
      return hasDirectAuth && hasDirectRule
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
    runtime.fallbackSlots = {}
    runtime.fallbackNodes = {}
    runtime.fallbackDomains = {}
    runtime.lastFallbackWritten = {}
    runtime.fallbackWriteDirty.clear()
    if (runtime.fallbackWriteTimer) clearTimeout(runtime.fallbackWriteTimer)
    runtime.fallbackWriteTimer = 0
    runtime.fallbackInjected = false
    runtime.directDomains = []
    runtime.lastDirectWritten = ''
    runtime.directWriteDirty = false
    if (runtime.directWriteTimer) clearTimeout(runtime.directWriteTimer)
    runtime.directWriteTimer = 0
    runtime.directInjected = false
    runtime.directUser = ''
    runtime.directUserAvailable = false
    runtime.recentRoutes.clear()
    clearCloseTimers()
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

      const fallbackRules = rules.filter(
        (rule) =>
          rule &&
          rule.clash_mode === 'rule' &&
          Array.isArray(rule.rule_set) &&
          rule.rule_set.length === 1 &&
          /^dao\d*-rs-fb-\d+$/.test(String(rule.rule_set[0])) &&
          rule.outbound,
      )

      const slots = {}
      const slotNodes = {}
      const slotDomains = {}
      const fallbackSlots = {}
      const fallbackNodes = {}
      const fallbackDomains = {}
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
      const fallbackRe = new RegExp(`^${escapeRegExp(prefix)}-rs-fb-(\\d+)$`)
      for (const rule of fallbackRules) {
        const matched = String(rule.rule_set[0]).match(fallbackRe)
        if (!matched) continue
        const slot = Number(matched[1])
        fallbackSlots[rule.outbound] = slot
        fallbackNodes[slot] = rule.outbound
        fallbackDomains[slot] = []
      }

      const inbound = (config.inbounds || []).find(
        (item) => String(item?.tag || '') === `${prefix}-test-in`,
      )
      const testPort = Number(inbound?.listen_port)
      if (!testPort) return false
      const users = Array.isArray(inbound.users) ? inbound.users : []
      const firstUser = users[0]
      const directUserTag = `${prefix}${DAO_DIRECT_USER_SUFFIX}`
      const directUser = users.find((item) => String(item?.username || '') === directUserTag)
      const directRuleTag = `${prefix}${DAO_DIRECT_RULESET_SUFFIX}`
      const hasDirectRule = rules.some(
        (rule) =>
          rule &&
          Array.isArray(rule.rule_set) &&
          rule.rule_set.length === 1 &&
          String(rule.rule_set[0]) === directRuleTag &&
          String(rule.outbound || '') === DAO_DIRECT_OUTBOUND,
      )
      const hasDirectAuth = rules.some(
        (rule) => rule && rule.auth_user === directUserTag && rule.outbound === DAO_DIRECT_OUTBOUND,
      )

      runtime.prefix = prefix
      runtime.slots = slots
      runtime.slotNodes = slotNodes
      runtime.slotDomains = slotDomains
      runtime.lastWritten = {}
      runtime.fallbackSlots = fallbackSlots
      runtime.fallbackNodes = fallbackNodes
      runtime.fallbackDomains = fallbackDomains
      runtime.lastFallbackWritten = {}
      runtime.fallbackWriteDirty.clear()
      runtime.fallbackInjected = Object.keys(fallbackNodes).length > 0
      runtime.directDomains = []
      runtime.lastDirectWritten = ''
      runtime.directWriteDirty = false
      if (runtime.directWriteTimer) clearTimeout(runtime.directWriteTimer)
      runtime.directWriteTimer = 0
      runtime.directInjected = hasDirectRule
      runtime.directUser = directUserTag
      // 缺少 auth_user → direct 的测速路由时不能探测：请求会被普通分流接管，可能把代理响应当成直连
      runtime.directUserAvailable = !!directUser && hasDirectAuth
      runtime.testPort = testPort
      runtime.testInboundTag = `${prefix}-test-in`
      runtime.requireAuth = users.length > 0
      runtime.authPass = firstUser?.password || ''
      runtime.closureCache = {}
      runtime.injected = true
      runtime.injectedAt = Date.now()
      runtime.lastInjectionError = ''

      const { dropped, provisional } = validateCachedEntries(config, {
        directAvailable: readConfig().directFirst && runtime.directInjected,
      })
      if (dropped.length) {
        log('warn', `恢复注入状态时已失效 ${dropped.length} 个域名缓存`, dropped.slice(0, 20))
      }
      if (provisional) {
        log('info', `${provisional} 个域名转为临时映射（沿用上次选中节点）`)
      }

      await Plugins.MakeDir(RULESET_DIR).catch(() => {})
      rebuildMappings()
      await writeRuleSetFiles(Object.keys(slotNodes).map(Number), true)
      if (runtime.fallbackInjected) {
        await writeFallbackFiles(Object.keys(fallbackNodes).map(Number), true)
      }
      if (runtime.directInjected) await writeDirectFile(true)
      log(
        'info',
        `已从当前内核配置恢复注入状态：${Object.keys(slotNodes).length} 个节点槽位，${fallbackRules.length} 个先行规则集${runtime.directInjected ? '，1 个直连规则集' : ''}，测速入口 127.0.0.1:${testPort}`,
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
    startExperienceWatchdog()
    await healPluginEntry()
    await ensureExperienceServer().catch(() => {})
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
          '先判定站点可用性，再在可行节点内排序：延迟只按可达延迟；下载质量按真实吞吐；综合评分按吞吐与延迟加权。默认综合评分。切换后按已有可用性证据重选或重新测试。',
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
        title: '质量模式优先测速数量',
        description:
          '可用性探测通过后，优先对延迟最低的 N 个可行节点做串行下载测速，默认 6；其余可行节点按轮转补测。0 表示对全部可行节点测速。',
        key: 'QualityPreFilterMax',
        component: 'Input',
        value: '6',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_infonode',
        title: '信息节点关键词/正则',
        description:
          '命中这些关键词或正则的节点在候选层直接排除，避免「剩余流量/套餐到期/距离下次重置」等节点参与测速。默认排除四项；清空后不排除任何信息节点。',
        key: 'InfoNodePattern',
        component: 'InputList',
        value: DAO_INFO_NODE_DEFAULT.slice(),
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_provisional',
        title: '临时映射宽限（分钟）',
        description:
          '选中节点的可用性证据 15 分钟后过期。宽限期内仍沿用上次选中的节点（首次访问不再回退到原路由），后台重算完成后再切换或撤销；0 = 关闭。默认 1440（24 小时），从证据过期时刻起算。',
        key: 'ProvisionalTTL',
        component: 'Input',
        value: '1440',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_urlfallback',
        title: 'urltest 先行出站',
        description:
          '域名尚未算出结果时，先路由到原规则目标闭包里的第一个 urltest 子组（如「🎈 自动选择」）。只对已发现域名的后续连接生效；全新域名的第一条连接无法改道。修改后需重启内核。',
        key: 'UrltestFallback',
        component: 'Switch',
        value: true,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_directfirst',
        title: '直连优先（国内可直连域名）',
        description:
          '先探测域名能否从本机直连（收到任意 HTTP 响应即算可直连，含 401/403；407/超时/连接重置除外），可直连就写直连映射并跳过代理节点测速。默认开启；修改后需重启内核注入直连测速用户名与直连规则。',
        key: 'DirectFirst',
        component: 'Switch',
        value: true,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_directttl',
        title: '直连缓存时间（分钟）',
        description:
          '直连判定结果的缓存周期，默认 1440（24 小时），到期后台重新探测，期间继续沿用直连映射。直连通常比代理节点稳定，建议设置得比普通缓存时间更长。',
        key: 'DirectCacheTTL',
        component: 'Input',
        value: '1440',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_experience',
        title: '实际体验上报（浏览器扩展）',
        description:
          '开启后插件在本机启动 127.0.0.1 的 HTTP 服务，供 Chrome 扩展上报页面真实加载耗时；直连体验过慢会自动暂停直连并转代理，也可在扩展弹窗里手动强制直连/代理。默认开启。',
        key: 'ExperienceEnabled',
        component: 'Switch',
        value: true,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_experienceport',
        title: '体验上报端口',
        description:
          '实际体验上报 HTTP 服务的起始端口，默认 20125；被占用时自动向后尝试 10 个端口。Chrome 扩展会按同一范围自动发现端口。',
        key: 'ExperiencePort',
        component: 'Input',
        value: '20125',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_experienceslow',
        title: '实际体验慢阈值（毫秒）',
        description:
          '直连页面 TTFB 超过该值（或加载耗时超过 3 倍）即认为实际体验慢，暂停直连并转代理。默认 800ms；可在浏览器菜单里强制直连覆盖。',
        key: 'ExperienceSlowMs',
        component: 'Input',
        value: '800',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_experienceblock',
        title: '直连暂停时长（分钟）',
        description:
          '实际体验慢后暂停直连的时长，默认 360（6 小时）；到期后允许重新尝试直连。浏览器菜单强制代理/直连不受该时长限制。',
        key: 'ExperienceBlockMinutes',
        component: 'Input',
        value: '360',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_realevidence',
        title: '真实体验作为可用性证据',
        description:
          '把扩展通过 webRequest 采集到的真实页面/资源 2xx、403、网络失败写成 extension_real 证据。只接受域名级共识，单条资源 4xx 不会写入。默认开启。',
        key: 'ExperienceRealEvidence',
        component: 'Switch',
        value: true,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_expweight',
        title: '真实 TTFB 评分权重（%）',
        description:
          '真实 TTFB 作为独立评分项的权重，默认 25，范围 0–60；0 表示关闭。真实样本只影响排序，不改变可用性判定。',
        key: 'ExperienceWeight',
        component: 'Input',
        value: '25',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_realpath',
        title: '使用真实资源路径复测',
        description:
          '用扩展上报的真实资源 URL 作为探测目标；资源域没有真实路径时跳过探测并保留旧映射，避免根路径 400/404 造成「无可行节点」误判。默认开启。',
        key: 'RealPathProbe',
        component: 'Switch',
        value: true,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resourcedomains',
        title: '纳管页面资源域',
        description:
          '把本页真实加载的资源域（如 CDN、图片域）逐步纳入节点选择。所有域名先记录体验，entry 创建受每小时/每页预算限制。默认开启。',
        key: 'ResourceDomains',
        component: 'Switch',
        value: true,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resdomainmax',
        title: '资源域条目上限',
        description: '资源域 entry 的软上限，默认 300；超出后优先淘汰最久未使用的资源域，不影响主文档域名。',
        key: 'ResourceDomainMax',
        component: 'Input',
        value: '300',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resonboardreport',
        title: '单次报告最多新建资源域',
        description: '每次页面报告最多新建几个资源域 entry，默认 6；其余先记录体验，后续报告继续纳管。',
        key: 'ResourceOnboardPerReport',
        component: 'Input',
        value: '6',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resonboardhour',
        title: '每小时最多新建资源域',
        description: '跨页面累计的资源域 entry 创建上限，默认 40，避免一次浏览产生大量探测任务。',
        key: 'ResourceOnboardPerHour',
        component: 'Input',
        value: '40',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resprobemin',
        title: '资源域每分钟探测数',
        description: '资源域计算任务的启动令牌桶，默认每分钟 2 个；主文档不受限。',
        key: 'ResourceProbePerMinute',
        component: 'Input',
        value: '2',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resprobecand',
        title: '资源域候选上限',
        description: '资源域每轮最多探测多少个候选，默认 12；会优先保留健康、历史可行和当前节点。',
        key: 'ResourceProbeCandidates',
        component: 'Input',
        value: '12',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resprobecool',
        title: '资源域探测冷却（分钟）',
        description: '资源域 active 后主动重探的冷却时间，默认 360 分钟；慢/失败/证据过期仍会触发。',
        key: 'ResourceProbeCooldownMinutes',
        component: 'Input',
        value: '360',
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_resquality',
        title: '资源域下载质量测速',
        description: '资源域默认只做可用性探测和 TTFB 排序；开启后也会做下载质量采样，成本更高。',
        key: 'ResourceQualityProbe',
        component: 'Switch',
        value: false,
        options: [],
      })
      ensureItem({
        id: 'ID_dbn_probeurlmaxage',
        title: '真实资源 URL 有效期（天）',
        description: '扩展上报的真实资源路径最多复用多少天，默认 7；过期后等下次页面加载重新采样。',
        key: 'ProbeUrlMaxAgeDays',
        component: 'Input',
        value: '7',
        options: [],
      })
      const infoItem = next.configuration.find((item) => item && item.key === 'InfoNodePattern')
      if (infoItem) {
        infoItem.description =
          '命中这些关键词或正则的节点在候选层直接排除，避免「剩余流量/套餐到期/距离下次重置」等节点参与测速。默认排除四项；清空后不排除任何信息节点。'
        // 老安装仍保存着 v2.1.0 的三项默认值时自动补齐；用户自定义过的列表不覆盖。
        if (
          Array.isArray(infoItem.value) &&
          JSON.stringify(infoItem.value) === JSON.stringify(DAO_INFO_NODE_LEGACY)
        ) {
          infoItem.value = DAO_INFO_NODE_DEFAULT.slice()
        }
      }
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
    lines.push(`- 状态：${DAO_ENTRY_STATUS_TEXT[entry.status] || entry.status}${entry.refreshing ? '（刷新中）' : ''}`)
    lines.push(`- 路由模式：${DAO_ROUTE_MODE_TEXT[entry.mode] || DAO_ROUTE_MODE_TEXT.proxy}`)
    lines.push(`- 最优类型：${DAO_METRIC_TEXT[entry.metric] || entry.metric}`)
    lines.push(`- 测试地址：\`${entry.testUrl || '-'}\``)
    lines.push(
      `- 来源：${entry.origin === 'resource' ? '资源域' : entry.origin === 'main' ? '主文档' : '未标注'} · 探测方式：${
        entry.testUrlKind === 'real'
          ? '真实资源路径'
          : entry.testUrlKind === 'missing'
            ? '缺少真实资源 URL'
            : '根路径'
      }`,
    )
    lines.push(
      `- 缓存：${entry.updatedAt ? new Date(entry.updatedAt).toLocaleString() : '-'} → ${entry.expiresAt ? new Date(entry.expiresAt).toLocaleString() : '-'}`,
    )
    lines.push(
      `- 选中出站：${
        entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND
          ? 'direct（直连）'
          : entry.chosen || '未固定'
      }`,
    )
    if (entry.lastChosen && entry.lastChosen !== entry.chosen) lines.push(`- 上轮节点：${entry.lastChosen}`)
    if (entry.directEvidence) {
      const d = entry.directEvidence
      lines.push(
        `- 直连证据：HTTP ${d.status || '-'} · TTFB ${d.ttfbMs ?? '-'}ms · ${d.reason || '-'} · 有效至 ${d.expiresAt ? new Date(d.expiresAt).toLocaleString() : '-'}`,
      )
    }
    const realExp = state.experience[entry.domain]
    const override = state.overrides[entry.domain]
    if (realExp) {
      lines.push(
        `- 实际体验：TTFB ${realExp.ttfbMs ?? '-'}ms · 加载 ${realExp.loadMs ?? '-'}ms · DCL ${realExp.dclMs ?? '-'}ms · 资源 ${realExp.resourceCount ?? '-'} 个/${realExp.resourceBytes ?? '-'}B · 路由 ${realExp.route || '-'} · ${realExp.at ? new Date(realExp.at).toLocaleString() : '-'}`,
      )
    }
    if (override) {
      lines.push(`- 手动覆盖：${override === 'direct' ? '强制直连' : '强制代理'}（浏览器菜单）`)
    }
    if (Number(realExp?.blockDirectUntil) > Date.now()) {
      lines.push(
        `- 直连暂停至：${new Date(realExp.blockDirectUntil).toLocaleString()}（实际体验慢，可在浏览器菜单强制直连）`,
      )
    }
    if (entry.unavailableReason) {
      lines.push(
        `- 无可行节点原因：${DAO_EMPTY_REASON_TEXT[entry.unavailableReason] || entry.unavailableReason}`,
      )
    }
    if (entry.verification) {
      const v = entry.verification
      lines.push(
        `- 选择证据：${v.class || '-'} / ${v.source || '-'} / 置信度 ${v.confidence || '-'} / 有效至 ${v.expiresAt ? new Date(v.expiresAt).toLocaleString() : '-'}`,
      )
    }
    const availability = entry.availability || {}
    if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) {
      lines.push(
        `- 可用性：直连探测通过（HTTP ${entry.directEvidence?.status || '-'}，TTFB ${entry.directEvidence?.ttfbMs ?? '-'}ms），不参与代理节点候选与测速`,
      )
    } else {
      lines.push(
        `- 可用性：ok ${availability.ok || 0} · blocked ${availability.blocked || 0} · ambiguous ${availability.ambiguous || 0} · auth ${availability.auth_required || 0} · 404 ${availability.not_found || 0} · 路径无效 ${availability.probe_path_invalid || 0} · 5xx ${availability.server_error || 0} · 网络 ${availability.network_error || 0} · 未知 ${availability.unknown || 0}`,
      )
      lines.push(`- 可行节点（${entry.feasible?.length || 0}）：${(entry.feasible || []).slice(0, 60).map((item) => (typeof item === 'string' ? item : item?.node)).filter(Boolean).join('、') || '-'}`)
    }
    const realTtfb = entry.realTtfb?.[entry.chosen]
    if (realTtfb) {
      lines.push(
        `- 真实 TTFB：${realTtfb.p50Ms}ms（${realTtfb.n || 1} 次，${realTtfb.host || '-'}）`,
      )
    }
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
    const directMapped = runtime.directDomains.includes(entry.domain)
    const fallbackMapped = Object.values(runtime.fallbackDomains).some(
      (list) => Array.isArray(list) && list.includes(entry.domain),
    )
    const expired = !!entry.expiresAt && Date.now() >= entry.expiresAt
    lines.push(
      `- 映射状态：${
        directMapped
          ? expired
            ? '已写入（直连，软 TTL 已过期，沿用直连）'
            : '已写入（直连）'
          : mapped
          ? entry.status === 'provisional'
            ? '已写入（临时沿用上次节点，后台刷新中）'
            : expired
              ? '已写入（软 TTL 已过期，沿用旧节点）'
              : '已写入'
          : fallbackMapped
            ? `未写入（先行路由 → ${entry.fallbackTag || 'urltest 组'}）`
            : entry.chosen
              ? '未写入'
              : '未写入（无可行节点）'
      }`,
    )
    if (entry.provisionalUntil) {
      lines.push(`- 临时映射宽限至：${new Date(entry.provisionalUntil).toLocaleString()}`)
    }
    if (entry.fallbackTag) lines.push(`- 先行出站：${entry.fallbackTag}`)
    if (entry.scopeInvalid) lines.push('- 链路信息：路由规则已变化，等待重新分析')
    lines.push(`- 最近命中映射：${entry.appliedAt ? new Date(entry.appliedAt).toLocaleString() : '未观察到'}`)
    if (entry.observedNode) lines.push(`- 当前实际节点：${entry.observedNode}`)
    if (entry.lastRoute) {
      lines.push(
        `- 最近实际连接：${entry.lastRoute.chain || '-'}（${entry.lastRoute.network || '-'} · ${entry.lastRoute.rule || '-'} · ${
          entry.lastRoute.at ? new Date(entry.lastRoute.at).toLocaleString() : '-'
        }）`,
      )
    }
    lines.push('')
    lines.push(`### 候选与结果（${entry.results?.length || 0}）`)
    if (entry.results?.length) {
      lines.push('| 节点 | 分类 | 置信度 | 来源 | 延迟(ms) | 速度(KB/s) | 下载(字节) | 状态 | TTFB(ms) | 样本 | 错误 |')
      lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
      for (const item of entry.results) {
        const failureClass =
          item.failureClass ||
          (Number(item.status) === 200 || Number(item.status) === 206 ? 'ok' : 'unknown')
        lines.push(
          `| ${escapeCell(item.node)} | ${failureClass} | ${item.confidence || '-'} | ${item.source || '-'} | ${item.delay ?? '-'} | ${item.speedKbps ? Number(item.speedKbps).toFixed(1) : '-'} | ${item.bytes || '-'} | ${item.status || '-'} | ${item.ttfbMs ?? '-'} | ${item.samples || '-'} | ${escapeCell(item.error || item.reason || '')} |`,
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
          <div style="display:flex;align-items:center;gap:12px;padding:14px 14px 4px;">
            <span
              :style="{
                width: '9px',
                height: '9px',
                borderRadius: '50%',
                flex: 'none',
                background: paused ? '#8c8c8c' : '#52c41a',
                boxShadow: paused ? 'none' : '0 0 0 4px rgba(82,196,26,.16)',
              }"
            ></span>
            <div style="flex:1;min-width:0;">
              <div style="font-size:15px;font-weight:600;line-height:1.3;">{{ paused ? '监控已停止' : '监控运行中' }}</div>
              <div style="font-size:12px;opacity:.6;margin-top:2px;">
                {{ paused ? '当前不应用分流规则' : injected ? '分流规则已注入，按域名路由生效' : '监控已启动，规则尚未注入' }}
              </div>
            </div>
          </div>
          <div style="padding:10px 14px 14px;">
            <div style="font-size:12px;opacity:.55;margin:0 0 8px;">路由</div>
            <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px 14px;">
              <div><div style="font-size:12px;opacity:.6;">最优类型</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ metricText }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">注入方式</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ ruleSetText }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">测速入口</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ testText }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">缓存 TTL</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ ttlText }}</div></div>
            </div>
            <div style="font-size:12px;opacity:.55;margin:14px 0 8px;">缓存与直连</div>
            <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px 14px;">
              <div><div style="font-size:12px;opacity:.6;">缓存域名</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ domainCount }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">直连域名</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ directCount }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">直连缓存</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ directTtlText }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">临时映射宽限</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ provisionalText }}</div></div>
            </div>
            <div style="font-size:12px;opacity:.55;margin:14px 0 8px;">运行</div>
            <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px 14px;">
              <div><div style="font-size:12px;opacity:.6;">跟随启动</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ autoStartupText }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">体验上报</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ experienceText }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">节点健康</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ healthText }}</div></div>
              <div><div style="font-size:12px;opacity:.6;">队列 / 进行中</div><div style="font-size:14px;font-weight:600;margin-top:2px;">{{ queueText }}</div></div>
            </div>
          </div>
          <div v-if="!paused && !injected && coreRunning" style="margin:0 14px 12px;padding:8px 10px;border-radius:6px;background:rgba(255,170,0,.12);color:#d48806;">
            监控已启动，但当前内核尚未注入分流规则，请点击右上角「重启内核」应用。
          </div>
          <div v-if="paused && coreRunning" style="margin:0 14px 12px;padding:8px 10px;border-radius:6px;background:rgba(128,128,128,.12);opacity:.8;">
            插件已停止，当前不应用分流规则。点击「启动」恢复运行（如需注入会提示重启内核）。
          </div>
          <div v-if="injectionError" style="margin:0 14px 12px;color:#d4380d;">最近一次注入错误：{{ injectionError }}</div>
        </Card>

        <Card title="域名缓存">
          <template #extra>
            <Input v-model="keyword" size="small" placeholder="搜索域名" style="width:220px" clearable />
            <Button size="small" @click="recomputeAll">重新计算</Button>
            <Button size="small" @click="clearCache">清空缓存</Button>
          </template>
          <div style="display:flex;align-items:baseline;gap:14px;padding:12px 14px 0;font-size:12px;opacity:.65;">
            <span>共 <b>{{ totalRows }}</b> 个域名</span>
            <span>直连 {{ directCount }}</span>
            <span>代理 {{ proxyCount }}</span>
          </div>
          <Table :columns="columns" :data-source="rows" style="max-height:42vh;" />
          <div style="padding:10px 14px 0;font-size:12px;opacity:.6;line-height:1.7;">
            映射：✅ 已写入 · 🔗 直连 · ⚠️ 临时沿用或已过期 · ↗️ 先行走 urltest · ⏳ 未写入。点击「详情」查看完整探测证据与命中规则。
          </div>
          <div style="padding:4px 14px 12px;font-size:12px;opacity:.6;line-height:1.7;">
            直连域名通过本机探测（任意 HTTP 响应，含 401/403）后写入 rs-direct 规则集；实际体验由浏览器扩展上报，直连过慢会自动转代理。宽度不足时表格可横向滚动。
          </div>
          <div v-if="!rows.length" style="padding:28px;text-align:center;opacity:.5;">暂无缓存域名，打开网页产生连接后会自动计算</div>
          <div v-if="totalRows > rows.length" style="padding:8px;text-align:center;opacity:.5;">仅显示最近 {{ rows.length }} / {{ totalRows }} 条，请用搜索缩小范围</div>
        </Card>

        <Card title="策略组选择">
          <template #extra>
            <span style="opacity:.6;font-size:12px;">候选范围 = 规则目标出站组的递归闭包</span>
          </template>
          <Table :columns="groupColumns" :data-source="groups" />
          <div style="padding:10px 14px 12px;font-size:12px;opacity:.6;line-height:1.7;">
            <div>固定判定：<b>手动固定</b> = Selector 选中具体节点且非默认项，按策略跳过该组域名；<b>自动</b> = 指向默认项/子组，从组内挑最优；<b>自动测速</b> = URLTest 组由 sing-box 自动选节点。</div>
            <div>管控域名按「规则目标出站组」统计；插件按域名直接指定节点，<b>不修改策略组自身的当前选择</b>。</div>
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
            direct: '直连',
            refreshing: '刷新中',
            provisional: '临时沿用上次节点',
            expired: '已过期（沿用）',
            stale: '已过期',
            pending: '计算中',
            failed: '失败',
            unavailable: '无可行节点',
            no_sample: '无可评分节点',
            path_invalid: '探测路径无效',
            invalid: '已失效',
          }
          return map[status] || status
        }

        const columns = [
          { title: '域名', key: 'domain', minWidth: '200px' },
          {
            title: '状态',
            key: 'status',
            align: 'center',
            customRender: ({ value }) => {
              const color =
                value === 'active' || value === 'direct'
                  ? 'green'
                  : value === 'expired' || value === 'no_sample' || value === 'path_invalid' || value === 'provisional'
                    ? 'orange'
                    : value === 'refreshing' || value === 'pending'
                      ? 'blue'
                      : value === 'failed' || value === 'unavailable'
                        ? 'red'
                        : 'default'
              return h(resolveComponent('Tag'), { color }, () => statusText(value))
            },
          },
          {
            title: '映射',
            key: 'applied',
            align: 'center',
            customRender: ({ value }) => value || '⏳',
          },
          { title: '最优节点', key: 'chosen', minWidth: '170px' },
          { title: '实际体验', key: 'experience', minWidth: '130px' },
          { title: '延迟(ms)', key: 'delay', align: 'right' },
          { title: '速度(KB/s)', key: 'speed', align: 'right' },
          {
            title: '过期时间',
            key: 'expiresAt',
            align: 'right',
            customRender: ({ value }) => (value ? Plugins.formatRelativeTime(value) : '-'),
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
          const fallbackMappedDomains = new Set()
          for (const list of Object.values(runtime.fallbackDomains)) {
            if (Array.isArray(list)) for (const domain of list) fallbackMappedDomains.add(domain)
          }
          const directMappedDomains = new Set(Array.isArray(runtime.directDomains) ? runtime.directDomains : [])
          const list = Object.values(state.domains)
            .filter((entry) => entry && entry.domain && (!text || entry.domain.includes(text)))
            .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0))
          return list.slice(0, 300).map((entry) => {
            const chosenRow = (entry.results || []).find((item) => item.node === entry.chosen)
            const feasibleItem = (entry.feasible || []).find((item) =>
              (typeof item === 'string' ? item : item?.node) === entry.chosen,
            )
            const chosenDelay =
              (typeof feasibleItem === 'object' ? feasibleItem?.delay : null) ?? chosenRow?.delay
            const chosenSpeed =
              (typeof feasibleItem === 'object' ? feasibleItem?.speedKbps : null) ?? chosenRow?.speedKbps
            const expired = !!entry.expiresAt && now >= entry.expiresAt
            const directEntry = entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND
            const directActive = directEntry && entry.status === 'active'
            const directMapped = directMappedDomains.has(entry.domain)
            const realExp = state.experience[entry.domain]
            const mapped = mappedDomains.has(entry.domain)
            const fallbackMapped = fallbackMappedDomains.has(entry.domain)
            const status = entry.refreshing
              ? 'refreshing'
              : directActive
                ? expired
                  ? 'expired'
                  : 'direct'
                : entry.status === 'unavailable' && entry.unavailableReason === 'probe-path-invalid'
                  ? 'path_invalid'
                  : entry.status === 'unavailable' && entry.unavailableReason === 'no-valid-sample'
                    ? 'no_sample'
                    : entry.status === 'active' && expired
                    ? mapped
                      ? 'expired'
                      : 'stale'
                    : entry.status
            return {
              id: entry.domain,
              domain: entry.domain,
              status,
              metric: directEntry ? '-' : entry.metric,
              availability: directActive
                ? '直连'
                : `${Number(entry.availability?.ok) || 0}/${entry.candidates?.length || 0}`,
              experience: realExp
                ? `${realExp.ttfbMs ?? '-'} / ${realExp.loadMs ?? '-'}${realExp.route === 'direct' ? ' · 直连' : realExp.route === 'proxy' ? ' · 代理' : ''}`
                : '-',
              chosen: directActive ? '直连' : entry.chosen || '未固定',
              delay: directActive ? entry.directEvidence?.ttfbMs ?? '-' : chosenDelay ?? '-',
              speed: directEntry ? '-' : chosenSpeed ? Number(chosenSpeed).toFixed(1) : '-',
              score:
                directEntry
                  ? '-'
                  : entry.score !== null && entry.score !== undefined
                    ? Number(entry.score).toFixed(1)
                    : '-',
              outbound: entry.scope?.outbound || '-',
              candidates: directEntry ? '-' : entry.candidates?.length || 0,
              rule: entry.scope?.rule || '-',
              expiresAt: entry.expiresAt,
              applied: pausedNow
                ? '暂停'
                : directMapped
                  ? expired
                    ? '⚠️'
                    : '🔗'
                  : mapped
                    ? entry.status === 'provisional' || expired
                      ? '⚠️'
                      : '✅'
                    : fallbackMapped
                      ? '↗️'
                      : '⏳',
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
                // 直连条目不再由该策略组管控，单独计入「直连域名」
                if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) continue
                if (entry.status === 'active' || entry.status === 'pending' || entry.status === 'provisional') cached++
                if (entry.status === 'active' || entry.status === 'provisional') active++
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
          { title: '闭包节点', key: 'candidates', align: 'right' },
          { title: '健康通过', key: 'health', align: 'right' },
          { title: '管控域名（生效/缓存）', key: 'managed', align: 'right' },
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
          provisionalText: computed(
            () =>
              (tick.value,
              readConfig().provisionalTtlMs
                ? Math.round(readConfig().provisionalTtlMs / 60000) + ' 分钟'
                : '关闭'),
          ),
          ruleSetText: computed(() => {
            tick.value
            const nodeCount = Object.keys(runtime.slotNodes).length
            const fbCount = Object.keys(runtime.fallbackNodes).length
            const directCount = runtime.directInjected ? 1 : 0
            return `${nodeCount} 个本地规则集${fbCount ? ` + ${fbCount} 个先行规则集` : ''}${directCount ? ' + 1 个直连规则集' : ''}`
          }),
          testText: computed(() => (tick.value, runtime.testPort ? '127.0.0.1:' + runtime.testPort : '-')),
          domainCount: computed(() => (tick.value, Object.keys(state.domains).length)),
          directCount: computed(
            () =>
              (tick.value,
              Object.values(state.domains).filter(
                (entry) => entry && (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND),
              ).length),
          ),
          proxyCount: computed(
            () =>
              (tick.value,
              Object.values(state.domains).filter(
                (entry) => entry && entry.mode !== 'direct' && entry.chosen !== DAO_DIRECT_OUTBOUND,
              ).length),
          ),
          directTtlText: computed(
            () => (tick.value, Math.round(readConfig().directTtlMs / 60000) + ' 分钟'),
          ),
          experienceText: computed(() => {
            tick.value
            const settings = readConfig()
            if (!settings.experienceEnabled) return '已关闭'
            return `${runtime.experiencePort ? '127.0.0.1:' + runtime.experiencePort : '未启动'} · ${Object.keys(state.experience).length} 个域名`
          }),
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
      if (entry.scopeInvalid) {
        entry.status = 'stale'
        entry.chosen = null
        entry.verification = null
        entry.provisionalUntil = 0
        entry.expiresAt = 0
        entry.reason = '路由规则已变化，等待重新访问'
        removeMapping(domain)
        clearFallbackFor(domain)
        continue
      }
      if (!entry.scope?.outbound) {
        entry.status = 'stale'
        entry.chosen = null
        entry.verification = null
        entry.provisionalUntil = 0
        entry.expiresAt = 0
        entry.reason = '缺少原链路信息，等待重新访问'
        removeMapping(domain)
        clearFallbackFor(domain)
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
    const now = Date.now()
    const feasible = Array.isArray(entry.feasible) ? entry.feasible : []
    let rows = []
    if (feasible.length) {
      rows = feasible
        .map((item) => {
          const node = typeof item === 'string' ? item : item?.node
          const ev = entry.nodeAvailability?.[node]
          if (!node || !ev || ev.class !== 'ok' || Number(ev.expiresAt) <= now) return null
          const delay = Number(typeof item === 'string' ? 0 : item.delay)
          const realDelay = Number(entry.realTtfb?.[node]?.p50Ms) || 0
          const speedKbps = Number(typeof item === 'string' ? 0 : item.speedKbps)
          const effectiveDelay = Number.isFinite(delay) && delay > 0 ? delay : realDelay
          return {
            node,
            availabilityOk: true,
            sampleOk: !!(typeof item === 'object' && item.sampleOk),
            latencyOk: Number.isFinite(effectiveDelay) && effectiveDelay > 0,
            delay: Number.isFinite(effectiveDelay) && effectiveDelay > 0 ? effectiveDelay : null,
            speedKbps: Number.isFinite(speedKbps) ? speedKbps : 0,
            failureClass: 'ok',
            confidence: ev.confidence,
            source: ev.source,
            at: ev.at,
          }
        })
        .filter(Boolean)
    } else {
      // 旧条目没有 feasible：只接受明确 200/206 且仍有新鲜 ok 证据的行，绝不使用 row.ok
      rows = (entry.results || [])
        .filter((row) => Number(row.status) === 200 || Number(row.status) === 206)
        .map((row) => {
          const ev = entry.nodeAvailability?.[row.node]
          if (!ev || ev.class !== 'ok' || Number(ev.expiresAt) <= now) return null
          return {
            ...row,
            availabilityOk: true,
            sampleOk: !!row.downloadOk || Number(row.bytes) >= DAO_MIN_BYTES,
            failureClass: 'ok',
            confidence: ev.confidence,
            source: ev.source,
            at: ev.at,
          }
        })
        .filter(Boolean)
    }
    if (!rows.length) return null
    const settings = readConfig()
    const ranked = rankRows(metric, rows, {
      realTtfb: entry.realTtfb,
      experienceWeight: settings.experienceWeight,
    })
    const result = chooseBest(metric, ranked, entry.chosen)
    if (!result.best) return null
    if (runtime.slots[result.best.node] === undefined) return null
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
      // 路由规则已变化：旧 scope/证据不可信，切指标时也不得复用或按旧 scope 重算
      if (entry.scopeInvalid) {
        entry.metric = metric
        invalidateEntry(domain, entry, '路由规则已变化，等待重新访问')
        continue
      }
      // 直连与最优类型无关：保留直连映射，只更新记录中的 metric
      if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) {
        entry.metric = metric
        continue
      }
      if (entry.status === 'pending') {
        // 指标已变化，旧的 pending 结果不再有效，直接失效等待重新访问
        invalidateEntry(domain, entry, '最优类型已变化，等待重新计算')
        ensureFallbackFor(domain, entry.scope)
        continue
      }
      // 临时映射仍可用时保留映射，只切换指标并后台重算，避免切指标立即制造慢首访
      if (
        entry.status === 'provisional' &&
        entry.chosen &&
        provisionalStillValid(domain, entry, Date.now())
      ) {
        entry.metric = metric
        entry.refreshing = true
        entry.reason = '最优类型已变化，临时映射继续沿用并重算'
        entry.appliedAt = null
        entry.observedNode = null
        if (entry.scope?.outbound) {
          enqueue({ domain, scope: entry.scope, force: true, reason: 'metric' })
          queued++
        }
        continue
      }
      if (entry.metric === metric && entry.status === 'active' && entry.chosen && Date.now() < entry.expiresAt) {
        if (runtime.slots[entry.chosen] !== undefined) continue
      }
      const best = bestFromCachedResults(entry, metric)
      if (best) {
        const verification = entry.nodeAvailability?.[best.node]
        entry.metric = metric
        entry.chosen = best.node
        entry.verification = verification
        entry.score = Number.isFinite(best.rankScore)
          ? best.rankScore
          : Number.isFinite(best.score)
            ? best.score
            : null
        entry.status = 'active'
        entry.expiresAt = Math.min(
          entry.expiresAt || Date.now() + settings.ttlMs,
          Date.now() + settings.ttlMs,
          Number(verification?.expiresAt) || Date.now() + settings.ttlMs,
        )
        entry.refreshing = false
        entry.reason = '已复用已有可用性证据'
        entry.appliedAt = null
        entry.observedNode = null
        entry.unavailableReason = ''
        entry.retryCount = 0
        entry.failCount = 0
        applyMapping(domain, best.node)
        reused++
        continue
      }
      // 没有新鲜可用性证据：撤销映射并按新指标重算，绝不让 blocked/unknown 因换指标复活
      invalidateEntry(domain, entry, '最优类型已变化，且没有可复用的可用性证据，等待重新计算')
      entry.metric = metric
      entry.expiresAt = 0
      entry.refreshing = true
      entry.appliedAt = null
      entry.observedNode = null
      if (entry.scope?.outbound) {
        ensureFallbackFor(domain, entry.scope)
        enqueue({ domain, scope: entry.scope, force: true, reason: 'metric' })
        queued++
      } else {
        clearFallbackFor(domain)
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
    clearCloseTimers()
    if (runtime.experienceTimer) clearInterval(runtime.experienceTimer)
    runtime.experienceTimer = 0
    await stopExperienceServer().catch(() => {})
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
          // 此时 Clash API proxies 已就绪，可以安全地按手动固定语义重建一次先行路由，
          // 让超出临时映射宽限的 stale 域名首连也尽量走 urltest。
          if (runtime.fallbackInjected) {
            const added = rebuildFallbackMappings({})
            // 重建会先清空内存列表：即使只删不增（added=0）也必须回写，否则磁盘保留旧域名
            await writeFallbackFiles(Object.keys(runtime.fallbackNodes).map(Number), true)
            if (added) log('info', `已为 ${added} 个待定域名重建先行路由`)
          }
          if (runtime.directInjected) await writeDirectFile(true)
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
    clearCloseTimers()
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
      if (String(old?.InfoNodePattern) !== String(config?.InfoNodePattern)) {
        log('warn', '信息节点规则已修改，将在下次重新计算时生效')
      }
      if (String(old?.UrltestFallback) !== String(config?.UrltestFallback)) {
        if (config?.UrltestFallback === false || config?.UrltestFallback === 'false') {
          // 运行中关闭：规则仍在内核里，但清空先行列表并写空文件即可立即失效
          await clearFallbackAll()
          log('info', '先行出站已关闭，已清空先行规则集')
        } else {
          log('warn', '先行出站已开启，需要重启内核后注入先行规则')
          Plugins.message.warn('先行出站已开启，请重启内核后生效')
        }
      }
      if (String(old?.ProvisionalTTL) !== String(config?.ProvisionalTTL)) {
        log('info', '临时映射宽限已修改；已存在的临时映射仍按原 provisionalUntil 生效')
      }
      if (String(old?.DirectFirst) !== String(config?.DirectFirst)) {
        const enabled = !(config?.DirectFirst === false || config?.DirectFirst === 'false')
        if (enabled) {
          log('warn', '直连优先已开启，需要重启内核后注入直连测速用户名和直连规则')
          Plugins.message.warn('直连优先已开启，请重启内核后生效')
        } else {
          const count = invalidateDirectEntries('直连优先已关闭，等待重新计算')
          await writeDirectFile(true)
          log('info', `直连优先已关闭，已撤销 ${count} 个直连映射`)
        }
      }
      if (String(old?.DirectCacheTTL) !== String(config?.DirectCacheTTL)) {
        const ttl = readConfig().directTtlMs
        let updated = 0
        for (const entry of Object.values(state.domains)) {
          if (!entry || (entry.mode !== 'direct' && entry.chosen !== DAO_DIRECT_OUTBOUND)) continue
          if (!entry.directEvidence) continue
          entry.directEvidence.expiresAt = Number(entry.directEvidence.at || Date.now()) + ttl
          entry.expiresAt = entry.directEvidence.expiresAt
          updated++
        }
        if (updated) scheduleSave()
        log('info', `直连缓存周期已修改为 ${Math.round(ttl / 60000)} 分钟，已更新 ${updated} 个直连条目`)
      }
      if (
        String(old?.ExperienceEnabled) !== String(config?.ExperienceEnabled) ||
        String(old?.ExperiencePort) !== String(config?.ExperiencePort)
      ) {
        await stopExperienceServer()
        await ensureExperienceServer()
        const settings = readConfig()
        log(
          'info',
          `实际体验上报设置已更新：${settings.experienceEnabled ? '开启' : '关闭'}，端口 ${
            runtime.experiencePort ? `127.0.0.1:${runtime.experiencePort}` : '未启动'
          }`,
        )
      }
      if (String(old?.ExperienceSlowMs) !== String(config?.ExperienceSlowMs)) {
        log('info', '实际体验慢阈值已修改，新的上报按新阈值判断')
      }
      if (
        String(old?.ExperienceRealEvidence) !== String(config?.ExperienceRealEvidence) ||
        String(old?.ExperienceWeight) !== String(config?.ExperienceWeight) ||
        String(old?.RealPathProbe) !== String(config?.RealPathProbe)
      ) {
        let queued = 0
        for (const [domain, entry] of Object.entries(state.domains)) {
          if (!entry || entry.mode === 'direct' || !entry.scope?.outbound) continue
          if (entry.refreshing || runtime.inflight.has(domain)) continue
          if (runtime.queue.some((item) => item.domain === domain)) continue
          enqueue({ domain, scope: entry.scope, force: true, reason: 'experience-config' })
          queued++
        }
        if (queued) log('info', `真实体验配置已更新，已排队重算 ${queued} 个域名`)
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
    if (runtime.fallbackWriteTimer) clearTimeout(runtime.fallbackWriteTimer)
    runtime.fallbackWriteTimer = 0
    if (runtime.directWriteTimer) clearTimeout(runtime.directWriteTimer)
    runtime.directWriteTimer = 0
    clearCloseTimers()
    if (runtime.experienceTimer) clearInterval(runtime.experienceTimer)
    runtime.experienceTimer = 0
    await stopExperienceServer().catch(() => {})
    // 先行列表是易失的：下次注入/恢复会从 state 重建并重写文件，这里只需清掉定时器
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
