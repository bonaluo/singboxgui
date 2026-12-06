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

