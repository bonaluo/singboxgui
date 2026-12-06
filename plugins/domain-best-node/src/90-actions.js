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

