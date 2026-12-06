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
