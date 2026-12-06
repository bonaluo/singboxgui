  /** 通过读取内核实际使用的 config.json 判断插件是否已注入 */
  const coreConfigHasInjection = async () => {
    try {
      if (!Plugins.APP_TITLE.includes('SingBox')) return runtime.injected
      const text = await Plugins.ReadFile('data/sing-box/config.json')
      const config = JSON.parse(text)
      const rules = Array.isArray(config?.route?.rules) ? config.route.rules : []
      const testInbound = (config?.inbounds || []).find((item) =>
        /^dao\d*-test-in$/.test(String(item?.tag || '')),
      )
      if (!testInbound) return false
      if (!readConfig().directFirst) return true
      // 直连优先开启时，旧内核缺少直连用户名/直连 auth 路由/直连规则集都算未注入，需要重启内核补齐。
      // 必须同时校验 auth_user → direct 的测速路由，否则直连探测会被普通分流接管，可能把代理响应误判为直连。
      const prefix = String(testInbound.tag).replace(/-test-in$/, '')
      const directUser = (Array.isArray(testInbound.users) ? testInbound.users : []).find((user) =>
        /^dao\d*ud$/.test(String(user?.username || '')),
      )
      if (!directUser) return false
      const directTag = `${prefix}${DAO_DIRECT_RULESET_SUFFIX}`
      const hasDirectAuth = rules.some(
        (rule) => rule && rule.auth_user === directUser.username && rule.outbound === DAO_DIRECT_OUTBOUND,
      )
      const hasDirectRule = rules.some(
        (rule) =>
          rule &&
          Array.isArray(rule.rule_set) &&
          rule.rule_set.length === 1 &&
          String(rule.rule_set[0]) === directTag &&
          rule.outbound === DAO_DIRECT_OUTBOUND,
      )
      return hasDirectAuth && hasDirectRule
    } catch {
      return runtime.injected
    }
  }

  /** 当前插件实例是否持有可用的槽位/测速入口映射 */
  const hasRuntimeMapping = () => Object.keys(runtime.slots).length > 0 && runtime.testPort > 0

  /** 清空运行时注入映射（停止状态使用） */
  const resetRuntimeMapping = () => {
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
    runtime.recentRoutes.clear()
    clearCloseTimers()
    runtime.testPort = 0
    runtime.testInboundTag = ''
    runtime.requireAuth = false
    runtime.closureCache = {}
    runtime.injected = false
  }

  /**
   * 从内核正在使用的 config.json 反向恢复运行时映射。
   * 适用于插件热重载、附着到已在运行的内核等场景。
   */
  const reconstructRuntimeFromConfig = async () => {
    try {
      if (hasRuntimeMapping()) return true
      if (!Plugins.APP_TITLE.includes('SingBox')) return false
      await loadState()
      const text = await Plugins.ReadFile('data/sing-box/config.json')
      const config = JSON.parse(text)
      if (!config || typeof config !== 'object') return false

      const rules = Array.isArray(config.route?.rules) ? config.route.rules : []
      const nodeRules = rules.filter(
        (rule) =>
          rule &&
          rule.clash_mode === 'rule' &&
          Array.isArray(rule.rule_set) &&
          rule.rule_set.length === 1 &&
          /^dao\d*-rs-\d+$/.test(String(rule.rule_set[0])) &&
          rule.outbound,
      )
      if (!nodeRules.length) return false

      const prefix = String(nodeRules[0].rule_set[0]).replace(/-rs-\d+$/, '')
      if (!prefix) return false

      const fallbackRules = rules.filter(
        (rule) =>
          rule &&
          rule.clash_mode === 'rule' &&
          Array.isArray(rule.rule_set) &&
          rule.rule_set.length === 1 &&
          /^dao\d*-rs-fb-\d+$/.test(String(rule.rule_set[0])) &&
          rule.outbound,
      )

      const slots = {}
      const slotNodes = {}
      const slotDomains = {}
      const fallbackSlots = {}
      const fallbackNodes = {}
      const fallbackDomains = {}
      const ruleRe = new RegExp(`^${escapeRegExp(prefix)}-rs-(\\d+)$`)
      for (const rule of nodeRules) {
        const matched = String(rule.rule_set[0]).match(ruleRe)
        if (!matched) continue
        const slot = Number(matched[1])
        slots[rule.outbound] = slot
        slotNodes[slot] = rule.outbound
        slotDomains[slot] = []
      }
      if (!Object.keys(slotNodes).length) return false
      const fallbackRe = new RegExp(`^${escapeRegExp(prefix)}-rs-fb-(\\d+)$`)
      for (const rule of fallbackRules) {
        const matched = String(rule.rule_set[0]).match(fallbackRe)
        if (!matched) continue
        const slot = Number(matched[1])
        fallbackSlots[rule.outbound] = slot
        fallbackNodes[slot] = rule.outbound
        fallbackDomains[slot] = []
      }

      const inbound = (config.inbounds || []).find(
        (item) => String(item?.tag || '') === `${prefix}-test-in`,
      )
      const testPort = Number(inbound?.listen_port)
      if (!testPort) return false
      const users = Array.isArray(inbound.users) ? inbound.users : []
      const firstUser = users[0]
      const directUserTag = `${prefix}${DAO_DIRECT_USER_SUFFIX}`
      const directUser = users.find((item) => String(item?.username || '') === directUserTag)
      const directRuleTag = `${prefix}${DAO_DIRECT_RULESET_SUFFIX}`
      const hasDirectRule = rules.some(
        (rule) =>
          rule &&
          Array.isArray(rule.rule_set) &&
          rule.rule_set.length === 1 &&
          String(rule.rule_set[0]) === directRuleTag &&
          String(rule.outbound || '') === DAO_DIRECT_OUTBOUND,
      )
      const hasDirectAuth = rules.some(
        (rule) => rule && rule.auth_user === directUserTag && rule.outbound === DAO_DIRECT_OUTBOUND,
      )

      runtime.prefix = prefix
      runtime.slots = slots
      runtime.slotNodes = slotNodes
      runtime.slotDomains = slotDomains
      runtime.lastWritten = {}
      runtime.fallbackSlots = fallbackSlots
      runtime.fallbackNodes = fallbackNodes
      runtime.fallbackDomains = fallbackDomains
      runtime.lastFallbackWritten = {}
      runtime.fallbackWriteDirty.clear()
      runtime.fallbackInjected = Object.keys(fallbackNodes).length > 0
      runtime.directDomains = []
      runtime.lastDirectWritten = ''
      runtime.directWriteDirty = false
      if (runtime.directWriteTimer) clearTimeout(runtime.directWriteTimer)
      runtime.directWriteTimer = 0
      runtime.directInjected = hasDirectRule
      runtime.directUser = directUserTag
      // 缺少 auth_user → direct 的测速路由时不能探测：请求会被普通分流接管，可能把代理响应当成直连
      runtime.directUserAvailable = !!directUser && hasDirectAuth
      runtime.testPort = testPort
      runtime.testInboundTag = `${prefix}-test-in`
      runtime.requireAuth = users.length > 0
      runtime.authPass = firstUser?.password || ''
      runtime.closureCache = {}
      runtime.injected = true
      runtime.injectedAt = Date.now()
      runtime.lastInjectionError = ''

      const { dropped, provisional } = validateCachedEntries(config, {
        directAvailable: readConfig().directFirst && runtime.directInjected,
      })
      if (dropped.length) {
        log('warn', `恢复注入状态时已失效 ${dropped.length} 个域名缓存`, dropped.slice(0, 20))
      }
      if (provisional) {
        log('info', `${provisional} 个域名转为临时映射（沿用上次选中节点）`)
      }

      await Plugins.MakeDir(RULESET_DIR).catch(() => {})
      rebuildMappings()
      await writeRuleSetFiles(Object.keys(slotNodes).map(Number), true)
      if (runtime.fallbackInjected) {
        await writeFallbackFiles(Object.keys(fallbackNodes).map(Number), true)
      }
      if (runtime.directInjected) await writeDirectFile(true)
      log(
        'info',
        `已从当前内核配置恢复注入状态：${Object.keys(slotNodes).length} 个节点槽位，${fallbackRules.length} 个先行规则集${runtime.directInjected ? '，1 个直连规则集' : ''}，测速入口 127.0.0.1:${testPort}`,
      )
      return true
    } catch (error) {
      log('warn', `恢复注入状态失败：${error?.message || error}`)
      return false
    }
  }

