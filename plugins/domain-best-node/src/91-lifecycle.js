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
