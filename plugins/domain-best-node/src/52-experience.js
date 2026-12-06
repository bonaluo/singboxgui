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
      const duplicateReport =
        reportId &&
        exp.lastReportId === reportId &&
        now - (Number(exp.lastReportAt) || 0) < 15000
      if (duplicateReport) {
        const previousHosts = Number(exp.lastReportHosts) || 0
        const richer =
          incomingHosts > previousHosts ||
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
      let action = 'recorded'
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
        const maxMs = Number(contentHost.maxMs) || Number(netHost.durationMs) || 0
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
        hostExp.resource = true
        hostExp.ttfbMs = Number.isFinite(maxTtfb) && maxTtfb >= 0 ? Math.round(maxTtfb) : null
        hostExp.loadMs = Number.isFinite(maxMs) && maxMs >= 0 ? Math.round(maxMs) : null
        hostExp.resourceCount = Number.isFinite(count) && count >= 0 ? count : null
        hostExp.resourceBytes = Number.isFinite(bytes) && bytes >= 0 ? bytes : null
        hostExp.sampleUrl = sampleUrl
        hostExp.sampleType = sampleType
        hostExp.sampleStatus = sampleStatus
        hostExp.webRequests = Number(netHost.requests) || 0
        hostExp.webFailed = Number(netHost.failedNetwork) || 0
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

        if (settings.experienceRealEvidence && routeForEvidence && hostEntry) {
          const pinned =
            hostEntry.chosen === routeForEvidence.chain &&
            mappingFor(host) === 'node' &&
            (!hostEntry.appliedAt || Number(hostEntry.appliedAt) <= firstAt)
          const requests = Number(netHost.requests) || 0
          const single =
            (requests === 1 && !Number(netHost.cached)) || (!requests && sampleStatus > 0)
          const consensus = requests >= 2
          const quality = pinned ? 'pinned' : single ? 'single' : consensus ? 'consensus' : ''
          const http =
            netHost.statuses && typeof netHost.statuses === 'object'
              ? netHost
              : sampleStatus && Number(contentHost.sampleBytes) > 0
                ? {
                    requests: 1,
                    cached: 0,
                    failedNetwork: 0,
                    statuses: { [String(sampleStatus)]: 1 },
                  }
                : null
          const ev = quality ? deriveResourceConsensus(http, quality, now) : null
          if (ev) {
            const applied = applyExtensionEvidence(host, routeForEvidence.chain, ev, settings)
            if (applied && hostEntry.candidates?.includes(routeForEvidence.chain)) {
              const realMs = Number(
                netHost.ttfbP50Ms ?? contentHost.sampleTtfbMs ?? contentHost.maxTtfbMs,
              )
              rememberRealTtfb(hostEntry, routeForEvidence.chain, realMs, host, sampleUrl)
              hostExp.realTtfbMs = Number.isFinite(realMs) && realMs > 0 ? Math.round(realMs) : null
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

