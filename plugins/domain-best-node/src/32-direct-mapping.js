  // ---------------------------------------------------------------------------
  // 直连映射（v2.3.0）
  // ---------------------------------------------------------------------------

  const directFilePath = () => `${RULESET_DIR}/${DAO_DIRECT_RULESET_FILE}`

  /** 直连规则集只写「直连探测通过且仍有效」的域名；失效条目不会继续劫持路由 */
  const buildDirectContent = () => {
    const domains = [...new Set(runtime.directDomains)]
      .filter((domain) => {
        const entry = state.domains[domain]
        if (!entry || entry.scopeInvalid) return false
        if (entry.mode !== 'direct' && entry.chosen !== DAO_DIRECT_OUTBOUND) return false
        if (state.overrides[domain] === 'proxy') return false
        if (Number(state.experience[domain]?.blockDirectUntil) > Date.now()) return false
        if (entry.status !== 'active' && entry.status !== 'pending' && entry.status !== 'provisional') {
          return false
        }
        return true
      })
      .sort()
    return JSON.stringify({ version: 1, rules: domains.length ? [{ domain: domains }] : [] })
  }

  const writeDirectFile = async (force) => {
    const content = buildDirectContent()
    if (!force && runtime.lastDirectWritten === content) return true
    const path = directFilePath()
    const tmp = `${path}.tmp`
    try {
      await Plugins.WriteFile(tmp, content)
      await Plugins.MoveFile(tmp, path)
      runtime.lastDirectWritten = content
      return true
    } catch (error) {
      try {
        await Plugins.WriteFile(path, content)
        runtime.lastDirectWritten = content
        return true
      } catch (inner) {
        log(
          'warn',
          `写入直连规则集 ${DAO_DIRECT_RULESET_FILE} 失败：${inner?.message || inner || error?.message || error}`,
        )
        return false
      }
    }
  }

  const scheduleDirectWrite = () => {
    if (runtime.disposed || !runtime.directInjected) return
    runtime.directWriteDirty = true
    if (runtime.directWriteTimer) return
    runtime.directWriteTimer = setTimeout(async () => {
      runtime.directWriteTimer = 0
      if (!runtime.directWriteDirty) return
      runtime.directWriteDirty = false
      await writeDirectFile(false)
    }, 300)
  }

  /** 把域名从所有节点/先行规则集移到直连规则集 */
  const applyDirectMapping = (domain) => {
    clearFallbackFor(domain)
    const touched = new Set()
    for (const key of Object.keys(runtime.slotDomains)) {
      const list = runtime.slotDomains[key]
      const index = list.indexOf(domain)
      if (index !== -1) {
        list.splice(index, 1)
        touched.add(Number(key))
      }
    }
    const already = runtime.directDomains.includes(domain)
    if (!already) runtime.directDomains.push(domain)
    const entry = state.domains[domain]
    if (entry && !already) entry.appliedAt = Date.now()
    if (touched.size) scheduleRuleSetWrite([...touched])
    scheduleDirectWrite()
    return true
  }

  /** 从所有先行规则集中移除域名（全局互斥），返回是否发生变化 */
  const clearFallbackFor = (domain) => {
    const touched = []
    for (const [key, list] of Object.entries(runtime.fallbackDomains)) {
      if (!Array.isArray(list)) continue
      const index = list.indexOf(domain)
      if (index !== -1) {
        list.splice(index, 1)
        touched.push(Number(key))
      }
    }
    const entry = state.domains[domain]
    if (entry && entry.fallbackTag) entry.fallbackTag = ''
    if (touched.length) scheduleFallbackWrite(touched)
    return touched.length > 0
  }

  const clearFallbackAll = async () => {
    const slots = Object.keys(runtime.fallbackDomains).map(Number)
    for (const slot of slots) runtime.fallbackDomains[slot] = []
    for (const entry of Object.values(state.domains)) {
      if (entry && entry.fallbackTag) entry.fallbackTag = ''
    }
    if (slots.length) await writeFallbackFiles(slots, true)
  }

  /**
   * 从规则目标出发 BFS，找第一个 urltest 子组。
   * 目标本身就是 urltest 时不返回（原路由已经走 urltest，无需先行）。
   */
  const resolveFallbackUrltest = (scope, proxies) => {
    const target = scope?.outbound
    if (!target || !proxies) return ''
    const root = proxies[target]
    if (!root || !Array.isArray(root.all)) return ''
    if (String(root.type || '').toLowerCase() === 'urltest') return ''
    const queue = root.all.slice()
    const seen = new Set()
    while (queue.length) {
      const tag = queue.shift()
      if (!tag || seen.has(tag)) continue
      seen.add(tag)
      const proxy = proxies[tag]
      if (!proxy || !Array.isArray(proxy.all)) continue
      if (
        String(proxy.type || '').toLowerCase() === 'urltest' &&
        runtime.fallbackSlots[tag] !== undefined
      ) {
        return tag
      }
      queue.push(...proxy.all)
    }
    return ''
  }

  /** 从 state 恢复的旧 scope 无法确认链路时保守跳过，避免绕过手动固定 */
  const fallbackScopePinned = (entry, proxies) => {
    const scope = entry?.scope || {}
    const chains = Array.isArray(scope.chains) ? scope.chains : []
    const targetIndex = chains.lastIndexOf(scope.outbound)
    if (targetIndex < 1) return true
    const group = proxies?.[scope.outbound]
    if (!group || !Array.isArray(group.all)) return true
    return chainGroupPinned(chains, proxies, readConfig().policy, targetIndex).pinned
  }

  /** 没有有效映射时，把域名放进对应 urltest 先行规则集 */
  const ensureFallbackFor = (domain, scope) => {
    const settings = readConfig()
    if (!settings.urltestFallback || state.paused || !runtime.injected || !runtime.fallbackInjected) {
      return ''
    }
    const entry = state.domains[domain]
    if (entry) {
      if (entry.scopeInvalid) return ''
      if (entry.chosen && (entry.status === 'active' || entry.status === 'provisional')) {
        clearFallbackFor(domain)
        return ''
      }
      if (entry.status === 'unavailable' || entry.status === 'active' || entry.status === 'provisional') {
        clearFallbackFor(domain)
        return ''
      }
    }
    if (!scope?.outbound) {
      clearFallbackFor(domain)
      return ''
    }
    const proxies = getProxies()
    // 启动初期代理列表未就绪：无法可靠解析 urltest，先保留现状，等下次连接再处理
    if (!proxies || !Object.keys(proxies).length) return ''
    if (entry && ['pending', 'stale', 'failed'].includes(entry.status) && fallbackScopePinned(entry, proxies)) {
      clearFallbackFor(domain)
      return ''
    }
    const tag = resolveFallbackUrltest(scope, proxies)
    if (!tag) {
      clearFallbackFor(domain)
      return ''
    }
    const slot = runtime.fallbackSlots[tag]
    if (slot === undefined) return ''
    // 已在目标先行列表中则直接返回，避免每条连接都移除/重加并重复写文件
    if (Array.isArray(runtime.fallbackDomains[slot]) && runtime.fallbackDomains[slot].includes(domain)) {
      if (entry && entry.fallbackTag !== tag) entry.fallbackTag = tag
      return tag
    }
    // 先移除其他先行列表，保证一个域名只命中一条 fb 规则
    clearFallbackFor(domain)
    if (!Array.isArray(runtime.fallbackDomains[slot])) runtime.fallbackDomains[slot] = []
    runtime.fallbackDomains[slot].push(domain)
    if (entry) entry.fallbackTag = tag
    scheduleFallbackWrite([slot])
    log('debug', `${domain} 先行路由 → ${tag}`)
    return tag
  }

  /**
   * 从 state 重建先行列表。groups 可以是配置组映射（启动前）或 Clash API proxies（运行时）；
   * proxies 用于判断手动固定。无法确认链路/目标组的条目保守跳过。
   */
  const rebuildFallbackMappings = ({ groups, proxies } = {}) => {
    const slots = Object.keys(runtime.fallbackDomains).map(Number)
    // 功能关闭/暂停：允许清空列表，调用方负责把空内容写回文件
    if (state.paused || !readConfig().urltestFallback || !runtime.fallbackInjected) {
      for (const slot of slots) runtime.fallbackDomains[slot] = []
      for (const entry of Object.values(state.domains)) {
        if (entry && entry.fallbackTag) entry.fallbackTag = ''
      }
      return 0
    }
    // proxies 未就绪时无法可靠判断固定/目标组：先保留现状，避免清空后与磁盘文件不一致
    const groupMap = groups || getProxies()
    const proxyMap = proxies || getProxies()
    if (!proxyMap || !Object.keys(proxyMap).length) return 0
    // 新域名在 computeJob 创建 entry 前只存在于先行列表：重建时保留，避免丢失排队的先行路由
    const preserved = []
    for (const [key, list] of Object.entries(runtime.fallbackDomains)) {
      if (!Array.isArray(list)) continue
      for (const domain of list) {
        if (!state.domains[domain]) preserved.push({ slot: Number(key), domain })
      }
    }
    for (const slot of slots) runtime.fallbackDomains[slot] = []
    for (const entry of Object.values(state.domains)) {
      if (entry && entry.fallbackTag) entry.fallbackTag = ''
    }
    let added = 0
    for (const [domain, entry] of Object.entries(state.domains)) {
      if (!entry || !entry.scope?.outbound || entry.scopeInvalid) continue
      if (entry.chosen && (entry.status === 'active' || entry.status === 'provisional')) continue
      if (!['pending', 'stale', 'failed'].includes(entry.status)) continue
      if (fallbackScopePinned(entry, proxyMap)) continue
      const tag = resolveFallbackUrltest(entry.scope, groupMap)
      if (!tag) continue
      const slot = runtime.fallbackSlots[tag]
      if (slot === undefined) continue
      runtime.fallbackDomains[slot].push(domain)
      entry.fallbackTag = tag
      added++
    }
    for (const item of preserved) {
      const list = runtime.fallbackDomains[item.slot]
      if (!Array.isArray(list) || list.includes(item.domain)) continue
      list.push(item.domain)
      added++
    }
    return added
  }

  const applyMapping = (domain, node) => {
    if (node === DAO_DIRECT_OUTBOUND) return applyDirectMapping(domain)
    const slot = runtime.slots[node]
    if (slot === undefined) return false
    clearFallbackFor(domain)
    const touched = new Set()
    let already = false
    for (const key of Object.keys(runtime.slotDomains)) {
      const list = runtime.slotDomains[key]
      const index = list.indexOf(domain)
      if (index !== -1) {
        if (Number(key) === slot) already = true
        list.splice(index, 1)
        touched.add(Number(key))
      }
    }
    if (!Array.isArray(runtime.slotDomains[slot])) runtime.slotDomains[slot] = []
    runtime.slotDomains[slot].push(domain)
    const entry = state.domains[domain]
    if (entry && !already) entry.appliedAt = Date.now()
    touched.add(slot)
    scheduleRuleSetWrite([...touched])
    return true
  }

  const removeMapping = (domain) => {
    const touched = []
    for (const key of Object.keys(runtime.slotDomains)) {
      const list = runtime.slotDomains[key]
      const index = list.indexOf(domain)
      if (index !== -1) {
        list.splice(index, 1)
        touched.push(Number(key))
      }
    }
    if (touched.length) scheduleRuleSetWrite(touched)
    const directIndex = runtime.directDomains.indexOf(domain)
    if (directIndex !== -1) {
      runtime.directDomains.splice(directIndex, 1)
      scheduleDirectWrite()
    }
  }

  const rebuildMappings = () => {
    const slots = Object.keys(runtime.slotNodes).map(Number)
    for (const slot of slots) runtime.slotDomains[slot] = []
    runtime.directDomains = []
    if (!state.paused) {
      const now = Date.now()
      const provisionalTtl = readConfig().provisionalTtlMs
      for (const [domain, entry] of Object.entries(state.domains)) {
        if (!entry || !entry.chosen) continue
        if (entry.scopeInvalid) continue
        if (entry.status !== 'active' && entry.status !== 'provisional' && entry.status !== 'pending') continue
        // 直连条目只需要直连规则集；运行内核没有直连规则时先不写，等下次注入恢复
        if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) {
          if (runtime.directInjected) runtime.directDomains.push(domain)
          continue
        }
        // 停止后重新启动时，宽限已过的临时映射不再写回，等首次连接触发重算/先行
        if (
          entry.status === 'provisional' &&
          (!(provisionalTtl > 0) || now > (Number(entry.provisionalUntil) || 0))
        ) {
          continue
        }
        const slot = runtime.slots[entry.chosen]
        if (slot === undefined) continue
        runtime.slotDomains[slot].push(domain)
      }
    }
    if (slots.length) scheduleRuleSetWrite(slots)
    if (runtime.directInjected) scheduleDirectWrite()
    rebuildFallbackMappings({})
    const fbSlots = Object.keys(runtime.fallbackDomains).map(Number)
    if (fbSlots.length && !state.paused && runtime.fallbackInjected) scheduleFallbackWrite(fbSlots)
  }

  const clearMappings = async (reason) => {
    const slots = Object.keys(runtime.slotNodes).map(Number)
    for (const slot of slots) runtime.slotDomains[slot] = []
    runtime.directDomains = []
    for (const entry of Object.values(state.domains)) {
      if (entry && entry.chosen) {
        entry.appliedAt = null
        entry.observedNode = null
      }
    }
    if (slots.length) {
      await writeRuleSetFiles(slots, true)
    }
    if (runtime.directInjected) await writeDirectFile(true)
    await clearFallbackAll()
    if (reason) log('info', `已清空域名映射：${reason}`)
  }

