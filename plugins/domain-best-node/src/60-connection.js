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

