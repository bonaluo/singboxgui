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

