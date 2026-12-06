  // ---------------------------------------------------------------------------
  // Clash API
  // ---------------------------------------------------------------------------

  const getClashApi = () => {
    try {
      const profiles = Plugins.useProfilesStore()
      const appSettings = Plugins.useAppSettingsStore()
      const profile =
        profiles.currentProfile ||
        (appSettings?.app?.kernel?.profile ? profiles.getProfileById(appSettings.app.kernel.profile) : null)
      if (!profile) return null
      let controller = ''
      let secret = ''
      if (Plugins.APP_TITLE.includes('SingBox')) {
        controller = profile?.experimental?.clash_api?.external_controller || '127.0.0.1:20123'
        secret = profile?.experimental?.clash_api?.secret || ''
      } else {
        controller = profile?.advancedConfig?.['external-controller'] || '127.0.0.1:20113'
        secret = profile?.advancedConfig?.secret || ''
      }
      let address = String(controller || '').trim().replace(/^https?:\/\//i, '')
      if (!address) address = '127.0.0.1:20123'
      if (address.startsWith(':')) address = '127.0.0.1' + address
      address = address.replace(/^0\.0\.0\.0(?=:)/, '127.0.0.1').replace(/^\[::\](?=:)/, '127.0.0.1')
      if (!address.includes(':')) address += ':20123'
      return { base: `http://${address}`, secret }
    } catch (error) {
      console.warn(`[${Plugin.name}]`, '读取 Clash API 配置失败', error)
      return null
    }
  }

  const apiFetch = async (path, init = {}) => {
    const api = getClashApi()
    if (!api) throw new Error('未找到 Clash API 配置')
    const headers = { ...(init.headers || {}) }
    if (api.secret) headers.Authorization = `Bearer ${api.secret}`
    return fetch(api.base + path, { ...init, headers })
  }

  const closeAllConnections = async () => {
    try {
      const res = await apiFetch('/connections', { method: 'DELETE' })
      if (!res.ok) log('warn', `断开全部连接失败：HTTP ${res.status}`)
      else log('info', '已断开全部连接，等待客户端重连')
    } catch (error) {
      log('warn', `断开全部连接失败：${error?.message || error}`)
    }
  }

  /** 只断开某个域名的现有连接，让新映射对下一次连接立即生效 */
  const closeConnectionsForDomain = async (domain) => {
    if (!runtime.coreRunning || !runtime.injected || !domain) return 0
    try {
      const api = getClashApi()
      if (!api) return 0
      const res = await apiFetch('/connections')
      if (!res.ok) return 0
      const data = await res.json().catch(() => ({}))
      const list = Array.isArray(data?.connections) ? data.connections : []
      let closed = 0
      for (const conn of list) {
        if (normalizeHost(conn?.metadata?.host) !== domain) continue
        const id = conn?.id
        if (!id) continue
        const deleted = await apiFetch(`/connections/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(
          () => null,
        )
        if (deleted && deleted.ok) closed++
      }
      if (closed) log('info', `已断开 ${domain} 的 ${closed} 条旧连接，等待客户端按新映射重连`)
      return closed
    } catch (error) {
      log('debug', `断开 ${domain} 旧连接失败：${error?.message || error}`)
      return 0
    }
  }

  const clearCloseTimers = () => {
    for (const timer of runtime.closeTimers.values()) clearTimeout(timer)
    runtime.closeTimers.clear()
  }

  const closeDomainConnectionsSoon = (domain, delay = 700) => {
    if (!runtime.coreRunning || !runtime.injected || !domain) return
    const existing = runtime.closeTimers.get(domain)
    if (existing) clearTimeout(existing)
    const timer = setTimeout(() => {
      runtime.closeTimers.delete(domain)
      closeConnectionsForDomain(domain).catch(() => {})
    }, delay)
    runtime.closeTimers.set(domain, timer)
  }

  /** 读取 Clash API 当前连接的真实链路：host -> { route, chain, chains, rule, network, start } */
  const getConnectionRoutes = async () => {
    // 只依赖内核是否运行：实际链路查询不要求本插件已完成注入，
    // 热重载/恢复 runtime 的短窗口内也能给扩展返回真实节点。
    try {
      const kernel = Plugins.useKernelApiStore()
      if (!kernel?.running) return {}
      const api = getClashApi()
      if (!api) return {}
      // 本地 Clash API 正常应在毫秒级返回；加超时避免 /page 或上报被挂住
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 2500)
      try {
        const res = await apiFetch('/connections', { signal: controller.signal })
        if (!res.ok) return {}
        const data = await res.json().catch(() => ({}))
        const list = Array.isArray(data?.connections) ? data.connections : []
        const map = {}
        for (const conn of list) {
          // 插件自己的测速连接（auth_user → 节点）不能当成用户实际链路
          const connType = String(conn?.metadata?.type || '')
          const testTag = runtime.testInboundTag
          const isTestConn =
            (testTag && (connType === testTag || connType.endsWith('/' + testTag))) ||
            /\/?dao\d*-test-in$/.test(connType)
          if (isTestConn) continue
          const host = normalizeHost(conn?.metadata?.host)
          if (!host) continue
          const chains = Array.isArray(conn?.chains) ? conn.chains.filter(Boolean) : []
          const leaf = String(chains[0] || '')
          if (!leaf) continue
          const start = String(conn?.start || '')
          const prev = map[host]
          if (prev && prev.start > start) continue
          map[host] = {
            route: leaf === 'direct' ? 'direct' : leaf === 'block' ? 'block' : leaf === 'dns' ? 'dns' : 'proxy',
            chain: leaf,
            chains: chains.slice(0, 10),
            rule: String(conn?.rule || ''),
            network: String(conn?.metadata?.network || 'tcp'),
            start,
          }
        }
        return map
      } finally {
        clearTimeout(timer)
      }
    } catch {
      return {}
    }
  }

  const delayTest = async (node, url, timeoutMs) => {
    const api = getClashApi()
    if (!api) return { ok: false, error: '无 Clash API' }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs + 3000)
    try {
      const query = new URLSearchParams({ url, timeout: String(timeoutMs) })
      const res = await fetch(
        `${api.base}/proxies/${encodeURIComponent(node)}/delay?${query.toString()}`,
        {
          headers: api.secret ? { Authorization: `Bearer ${api.secret}` } : {},
          signal: controller.signal,
        },
      )
      const body = await res.json().catch(() => ({}))
      if (res.ok && Number.isFinite(Number(body.delay))) {
        return { ok: true, delay: Number(body.delay) }
      }
      return { ok: false, error: body?.message || `HTTP ${res.status}` }
    } catch (error) {
      return { ok: false, error: error?.name === 'AbortError' ? 'timeout' : String(error?.message || error) }
    } finally {
      clearTimeout(timer)
    }
  }

