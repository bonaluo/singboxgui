  const prepareInjection = async (config, profile) => {
    const original = Plugins.deepClone(config)
    try {
      const settings = readConfig()
      await loadState()

      if (!config.route) throw new Error('配置中没有 route 段')
      if (!Array.isArray(config.route.rules)) config.route.rules = []
      if (!Array.isArray(config.route.rule_set)) config.route.rule_set = []
      if (!Array.isArray(config.outbounds)) config.outbounds = []
      if (!Array.isArray(config.inbounds)) config.inbounds = []

      runtime.prefix = pickPrefix(config)
      runtime.closureCache = {}
      const leaves = collectConfigLeaves(config)
      if (!leaves.length) {
        log('warn', '配置中没有可用的代理节点，跳过注入')
        runtime.injected = false
        return config
      }

      runtime.slots = {}
      runtime.slotNodes = {}
      runtime.slotDomains = {}
      runtime.lastWritten = {}
      runtime.fallbackSlots = {}
      runtime.fallbackNodes = {}
      runtime.fallbackDomains = {}
      runtime.lastFallbackWritten = {}
      runtime.fallbackWriteDirty.clear()
      if (runtime.fallbackWriteTimer) clearTimeout(runtime.fallbackWriteTimer)
      runtime.fallbackWriteTimer = 0
      runtime.fallbackInjected = false
      runtime.directDomains = []
      runtime.lastDirectWritten = ''
      runtime.directWriteDirty = false
      if (runtime.directWriteTimer) clearTimeout(runtime.directWriteTimer)
      runtime.directWriteTimer = 0
      runtime.directInjected = false
      runtime.directUser = ''
      runtime.directUserAvailable = false
      leaves.forEach((tag, index) => {
        runtime.slots[tag] = index
        runtime.slotNodes[index] = tag
        runtime.slotDomains[index] = []
      })

      // 先行出站候选：配置里存在可用叶子的 urltest 组，每个组一个待定规则集
      const groups = buildConfigGroupMap(config)
      const leafSet = new Set(leaves)
      const fallbackOutbounds = settings.urltestFallback
        ? (config.outbounds || []).filter((outbound) => {
            if (!outbound || !outbound.tag) return false
            if (String(outbound.type || '').toLowerCase() !== 'urltest') return false
            if (isExcludedNode(String(outbound.tag))) return false
            return resolveClosure(String(outbound.tag), groups).some((tag) => leafSet.has(tag))
          })
        : []
      fallbackOutbounds.forEach((outbound, index) => {
        runtime.fallbackSlots[outbound.tag] = index
        runtime.fallbackNodes[index] = outbound.tag
        runtime.fallbackDomains[index] = []
      })

      // 路由规则任何变化都可能让“域名 → 目标组”失效：只比较候选闭包指纹
      // 无法发现某个域名被改到直连或另一个组。这里用原始规则做整体指纹。
      const routeHash = hashString(JSON.stringify(config.route.rules || []))
      if (state.routeHash && state.routeHash !== routeHash) {
        let changed = 0
        for (const [domain, entry] of Object.entries(state.domains)) {
          if (!entry) continue
          // 规则变化后旧 scope 不再可信：禁止复活与先行，等下一次访问按新规则分析
          entry.scopeInvalid = true
          if ((entry.status === 'active' || entry.status === 'provisional') && entry.chosen) {
            invalidateEntry(domain, entry, DAO_SKIP_TEXT['rule-changed'])
            changed++
          }
        }
        if (changed) log('warn', `路由规则已变化，已失效 ${changed} 个域名缓存，等待重新访问`)
      }
      state.routeHash = routeHash

      const { dropped, provisional } = validateCachedEntries(config, {
        directAvailable: settings.directFirst,
      })
      if (dropped.length) {
        log('warn', `配置变化，已失效 ${dropped.length} 个域名缓存`, dropped.slice(0, 20))
      }
      if (provisional) {
        log('info', `${provisional} 个域名转为临时映射（沿用上次选中节点，宽限期内后台刷新）`)
      }

      for (const [domain, entry] of Object.entries(state.domains)) {
        if (!entry || !entry.chosen) continue
        if (entry.status !== 'active' && entry.status !== 'provisional') continue
        if (entry.mode === 'direct' || entry.chosen === DAO_DIRECT_OUTBOUND) {
          if (settings.directFirst) runtime.directDomains.push(domain)
          continue
        }
        const slot = runtime.slots[entry.chosen]
        if (slot === undefined) continue
        runtime.slotDomains[slot].push(domain)
      }

      // 规则集文件必须先于内核启动写好；写失败的槽位不注入，避免内核启动失败
      await Plugins.MakeDir(RULESET_DIR).catch(() => {})
      const fileOk = {}
      for (const slot of Object.keys(runtime.slotNodes)) {
        fileOk[slot] = await writeRuleSetFile(Number(slot), true)
      }
      const okSlots = Object.keys(runtime.slotNodes).filter((slot) => fileOk[slot])
      if (!okSlots.length) throw new Error('没有可用的规则集文件')

      // 直连规则集：与节点规则集同时写好；写失败则本次不注入直连规则
      if (settings.directFirst) {
        runtime.directUser = directTestUser()
        runtime.directInjected = true
        const directFileOk = await writeDirectFile(true)
        if (!directFileOk) {
          runtime.directInjected = false
          invalidateDirectEntries('直连规则集写入失败，等待重新计算')
          log('warn', '直连规则集写入失败，本次不注入直连规则')
        }
      } else {
        runtime.directInjected = false
        runtime.directDomains = []
      }
      if (runtime.directInjected) {
        const existingDirect = (config.outbounds || []).find(
          (outbound) => outbound && outbound.tag === DAO_DIRECT_OUTBOUND,
        )
        if (!existingDirect) {
          config.outbounds.push({ type: 'direct', tag: DAO_DIRECT_OUTBOUND })
        } else if (String(existingDirect.type || '').toLowerCase() !== 'direct') {
          runtime.directInjected = false
          invalidateDirectEntries('配置中的 direct 出站不是直连类型，等待重新计算')
          log('warn', '配置中的 direct 出站不是直连类型，本次不注入直连规则')
        }
      }

      // 先行规则集：先按 state 重建列表，再写文件；写失败的槽位不注入该条规则
      runtime.fallbackInjected = Object.keys(runtime.fallbackNodes).length > 0
      if (runtime.fallbackInjected) {
        rebuildFallbackMappings({ groups, proxies: getProxies() })
      }
      const fallbackFileOk = {}
      for (const slot of Object.keys(runtime.fallbackNodes)) {
        fallbackFileOk[slot] = await writeFallbackFile(Number(slot), true)
      }
      const okFallbackSlots = Object.keys(runtime.fallbackNodes).filter((slot) => fallbackFileOk[slot])
      for (const slot of Object.keys(runtime.fallbackNodes)) {
        if (fallbackFileOk[slot]) continue
        const tag = runtime.fallbackNodes[slot]
        delete runtime.fallbackSlots[tag]
        delete runtime.fallbackNodes[slot]
        runtime.fallbackDomains[slot] = []
      }
      runtime.fallbackInjected = okFallbackSlots.length > 0
      if (!runtime.fallbackInjected) {
        for (const entry of Object.values(state.domains)) {
          if (entry && entry.fallbackTag) entry.fallbackTag = ''
        }
      }

      // 单测速入口：一个 mixed 入站 + 每节点一个用户名，避免几十个端口和入站
      const usedPorts = collectUsedPorts(config)
      const testPort = await pickFreePort(settings.testPort, usedPorts)
      runtime.testPort = testPort
      runtime.authPass = `dao-${hashString(Plugin.id + ':test:v2')}`
      runtime.requireAuth = true
      runtime.testInboundTag = `${runtime.prefix}-test-in`
      const testUsers = Object.keys(runtime.slotNodes).map((slot) => ({
        username: `${runtime.prefix}u${slot}`,
        password: runtime.authPass,
      }))
      if (runtime.directInjected) {
        testUsers.push({ username: runtime.directUser, password: runtime.authPass })
        runtime.directUserAvailable = true
      } else {
        runtime.directUserAvailable = false
      }
      config.inbounds.push({
        type: 'mixed',
        tag: runtime.testInboundTag,
        listen: '127.0.0.1',
        listen_port: testPort,
        users: testUsers,
      })

      // 规则集定义（local + source，sing-box 自动热加载文件变化）
      for (const slot of okSlots) {
        config.route.rule_set.push({
          tag: `${runtime.prefix}-rs-${slot}`,
          type: 'local',
          format: 'source',
          path: await Plugins.AbsolutePath(slotFilePath(Number(slot))),
        })
      }
      for (const slot of okFallbackSlots) {
        config.route.rule_set.push({
          tag: `${runtime.prefix}-rs-fb-${slot}`,
          type: 'local',
          format: 'source',
          path: await Plugins.AbsolutePath(fallbackFilePath(Number(slot))),
        })
      }
      if (runtime.directInjected) {
        config.route.rule_set.push({
          tag: `${runtime.prefix}${DAO_DIRECT_RULESET_SUFFIX}`,
          type: 'local',
          format: 'source',
          path: await Plugins.AbsolutePath(directFilePath()),
        })
      }

      // 测速路由：auth_user 直接指向节点，必须位于所有业务规则之前
      const testRules = Object.keys(runtime.slotNodes).map((slot) => ({
        action: 'route',
        auth_user: `${runtime.prefix}u${slot}`,
        outbound: runtime.slotNodes[slot],
      }))
      if (runtime.directInjected) {
        // 直连探测用户名固定走内置 direct，绕过所有业务分流
        testRules.unshift({
          action: 'route',
          auth_user: runtime.directUser,
          outbound: DAO_DIRECT_OUTBOUND,
        })
      }

      // 节点路由：按规则目标的闭包给域名指定节点
      const nodeRules = okSlots.map((slot) => {
        const rule = {
          action: 'route',
          clash_mode: 'rule',
          rule_set: [`${runtime.prefix}-rs-${slot}`],
          outbound: runtime.slotNodes[slot],
        }
        if (!settings.includeUDP) rule.network = 'tcp'
        return rule
      })

      // 直连路由：排在节点规则之前，直连判定优先于代理节点映射
      const directRules = []
      if (runtime.directInjected) {
        const rule = {
          action: 'route',
          clash_mode: 'rule',
          rule_set: [`${runtime.prefix}${DAO_DIRECT_RULESET_SUFFIX}`],
          outbound: DAO_DIRECT_OUTBOUND,
        }
        if (!settings.includeUDP) rule.network = 'tcp'
        directRules.push(rule)
      }

      // 先行路由：尚未算出结果的域名先走规则目标闭包里的 urltest 子组；排在节点规则之后
      const fallbackRules = okFallbackSlots.map((slot) => {
        const rule = {
          action: 'route',
          clash_mode: 'rule',
          rule_set: [`${runtime.prefix}-rs-fb-${slot}`],
          outbound: runtime.fallbackNodes[slot],
        }
        if (!settings.includeUDP) rule.network = 'tcp'
        return rule
      })

      const originalRules = config.route.rules.slice()
      const needsSniff = originalRules.some((rule) => rule && rule.protocol)
      const hasSniff = originalRules.some((rule) => rule && rule.action === 'sniff')
      const profileIndex = profileInsertIndex(profile)
      let insertIndex = computeInsertIndex(originalRules)
      if (Number.isInteger(profileIndex) && profileIndex >= 0 && profileIndex <= originalRules.length) {
        insertIndex = profileIndex
      }
      const sniffRules = needsSniff && !hasSniff ? [{ action: 'sniff' }] : []
      if (sniffRules.length) {
        log('info', '配置中存在 protocol 规则但缺少 sniff 规则，已自动注入 sniff')
      }
      config.route.rules = [
        ...testRules,
        ...sniffRules,
        ...originalRules.slice(0, insertIndex),
        ...directRules,
        ...nodeRules,
        ...fallbackRules,
        ...originalRules.slice(insertIndex),
      ]

      runtime.injected = true
      runtime.injectedAt = Date.now()
      runtime.lastInjectionError = ''
      log(
        'info',
        `已注入：${leaves.length} 个节点，${okSlots.length} 个本地规则集${okFallbackSlots.length ? ` + ${okFallbackSlots.length} 个先行规则集` : ''}${runtime.directInjected ? ' + 1 个直连规则集' : ''}，测速入口 127.0.0.1:${testPort}（${runtime.slotDomains ? Object.values(runtime.slotDomains).reduce((n, list) => n + list.length, 0) : 0} 个域名映射，${runtime.directDomains.length} 个直连域名，${runtime.fallbackDomains ? Object.values(runtime.fallbackDomains).reduce((n, list) => n + list.length, 0) : 0} 个先行域名）`,
      )
      return config
    } catch (error) {
      resetRuntimeMapping()
      runtime.lastInjectionError = String(error?.message || error)
      log('error', `注入失败，已回退原配置：${runtime.lastInjectionError}`)
      return original
    }
  }

