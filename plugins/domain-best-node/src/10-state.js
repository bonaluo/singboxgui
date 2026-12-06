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

