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

