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
      experience: exp,
      actual: actualRouteFor(domain, liveRoutes),
      warning: directProbeWarning(entry),
    }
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
      // 页面资源的按域聚合：GitHub 这类主页面快、静态资源/API 慢的情况也要处理
      let demotedHosts = 0
      const hosts = Array.isArray(payload?.resources?.hosts) ? payload.resources.hosts.slice(0, 30) : []
      for (const item of hosts) {
        const host = normalizeHost(String(item?.host || ''))
        if (!host || host === domain || isIgnorableHost(host)) continue
        const maxTtfb = Number(item?.maxTtfbMs)
        const maxMs = Number(item?.maxMs)
        const count = Number(item?.count)
        const bytes = Number(item?.bytes)
        const hostEntry = state.domains[host]
        const hostRouteInfo = connectionRoutes[host]
        const hostRoute =
          hostRouteInfo?.route ||
          (hostEntry?.mode === 'direct' || hostEntry?.chosen === DAO_DIRECT_OUTBOUND
            ? 'direct'
            : hostEntry?.chosen
              ? 'proxy'
              : 'unknown')
        const hostExp =
          state.experience[host] && typeof state.experience[host] === 'object'
            ? state.experience[host]
            : {}
        hostExp.at = now
        hostExp.route = hostRoute
        hostExp.actualRoute = hostRouteInfo?.route || ''
        hostExp.actualChain = hostRouteInfo?.chain || ''
        hostExp.actualRule = hostRouteInfo?.rule || ''
        hostExp.resource = true
        hostExp.ttfbMs = Number.isFinite(maxTtfb) && maxTtfb >= 0 ? Math.round(maxTtfb) : null
        hostExp.loadMs = Number.isFinite(maxMs) && maxMs >= 0 ? Math.round(maxMs) : null
        hostExp.resourceCount = Number.isFinite(count) && count >= 0 ? count : null
        hostExp.resourceBytes = Number.isFinite(bytes) && bytes >= 0 ? bytes : null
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

